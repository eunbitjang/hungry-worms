// Provision client-portal access for client-company contacts.
//
// For each contact: ensures a confirmed Supabase auth user exists (no password —
// they sign in via the magic link), then upserts a `profiles` row linking that
// user to their client (so they land straight on their dashboard instead of the
// "access pending" state).
//
// Contacts (which contain real email addresses / PII) are read from
// `tmp/client-contacts.json` — kept OUT of this file because the repo is public.
// That file is gitignored. Shape:
//   [{ "email": "...", "contactName": "...", "client": "<clients.name to match>" }]
//
// DRY RUN by default — prints the full client list and the planned mapping so
// names can be verified before anything is written. Pass --apply to write.
//
//   node --env-file=.env.local scripts/provision-clients.mjs           # dry run
//   node --env-file=.env.local scripts/provision-clients.mjs --apply   # write
//
// Re-runnable: existing users are reused, profiles are upserted.

import { createClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";

const APPLY = process.argv.includes("--apply");

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY (load with --env-file=.env.local)");
  process.exit(1);
}

let CONTACTS;
try {
  CONTACTS = JSON.parse(readFileSync(new URL("../tmp/client-contacts.json", import.meta.url)));
  if (!Array.isArray(CONTACTS) || CONTACTS.length === 0) throw new Error("empty");
} catch (e) {
  console.error("Couldn't read tmp/client-contacts.json:", e.message);
  console.error('Expected: [{ "email": "...", "contactName": "...", "client": "<clients.name>" }]');
  process.exit(1);
}

const supabase = createClient(url, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const norm = (s) => (s ?? "").toLowerCase().replace(/\s+/g, " ").trim();

function matchClient(target, clients) {
  const t = norm(target);
  const exact = clients.filter((c) => norm(c.name) === t);
  if (exact.length === 1) return { client: exact[0], how: "exact" };
  if (exact.length > 1) return { ambiguous: exact, how: "exact (multiple!)" };
  const sub = clients.filter((c) => norm(c.name).includes(t) || t.includes(norm(c.name)));
  if (sub.length === 1) return { client: sub[0], how: "substring" };
  if (sub.length > 1) return { ambiguous: sub, how: "substring (multiple!)" };
  return { client: null, how: "NO MATCH" };
}

async function findUserByEmail(email) {
  let page = 1;
  for (;;) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const u = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());
    if (u) return u;
    if (data.users.length < 200) return null;
    page++;
  }
}

async function rowCount(clientId) {
  const { count } = await supabase
    .from("waste_log")
    .select("id", { count: "exact", head: true })
    .eq("client_id", clientId);
  return count ?? 0;
}

async function main() {
  const { data: clients, error } = await supabase.from("clients").select("id, name").order("name");
  if (error) throw error;

  console.log(`\nMode: ${APPLY ? "APPLY (writing)" : "DRY RUN (no changes)"}\n`);
  console.log(`Clients in DB (${clients.length}):`);
  for (const c of clients) console.log(`  • ${c.name}   [${c.id}]   ${await rowCount(c.id)} rows`);

  console.log(`\nPlanned mapping:`);
  const plan = [];
  for (const ct of CONTACTS) {
    const m = matchClient(ct.client, clients);
    if (m.client) {
      console.log(`  ✓ ${ct.email}  →  "${m.client.name}"  (${m.how})`);
      plan.push({ ...ct, clientId: m.client.id, clientName: m.client.name });
    } else if (m.ambiguous) {
      console.log(`  ✗ ${ct.email}  →  AMBIGUOUS for "${ct.client}": ${m.ambiguous.map((c) => c.name).join(" | ")}`);
    } else {
      console.log(`  ✗ ${ct.email}  →  NO MATCH for "${ct.client}"`);
    }
  }

  const unresolved = CONTACTS.length - plan.length;
  if (unresolved > 0) {
    console.log(`\n⚠️  ${unresolved} contact(s) unresolved — fix the "client" names in tmp/client-contacts.json to match a DB client above.`);
  }

  if (!APPLY) {
    console.log(`\nDry run only. Re-run with --apply once the mapping looks right.\n`);
    return;
  }
  if (unresolved > 0) {
    console.log(`\nRefusing to apply while contacts are unresolved.\n`);
    process.exit(1);
  }

  console.log(`\nApplying…`);
  for (const p of plan) {
    let userId;
    const { data: created, error: cErr } = await supabase.auth.admin.createUser({
      email: p.email,
      email_confirm: true, // confirmed so the magic link works immediately; no password set
    });
    if (cErr) {
      if (/already|exist|registered/i.test(cErr.message)) {
        const existing = await findUserByEmail(p.email);
        if (!existing) throw new Error(`Reported existing but not found: ${p.email}`);
        userId = existing.id;
      } else {
        throw cErr;
      }
    } else {
      userId = created.user.id;
    }

    const { error: pErr } = await supabase.from("profiles").upsert(
      { id: userId, client_id: p.clientId, contact_name: p.contactName, email: p.email, is_staff: false },
      { onConflict: "id" }
    );
    if (pErr) throw pErr;
    console.log(`  ✓ ${p.email}  →  ${p.clientName}`);
  }
  console.log(`\n✅ Provisioned ${plan.length} client contacts.\n`);
}

main().catch((e) => {
  console.error("\n❌ Failed:", e.message || e);
  process.exit(1);
});
