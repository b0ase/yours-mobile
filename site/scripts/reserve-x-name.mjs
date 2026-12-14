#!/usr/bin/env node
// Reserve a plain paymail name for ONE X account (owner, 3 Dec 2026: hooligan@bwalletx.com for @fthooligan).
// DRY RUN ONLY: it never writes. It resolves the X @name to X's numeric user id, checks the reservation with the
// server's own rules (site/lib/xHolds.js holdRow + paymail validAlias), and PRINTS the SQL and the equivalent admin
// call. The owner reads it and runs one of them.
//
//   node site/scripts/reserve-x-name.mjs <alias> <@xname> [--id <numeric X id>] [--days N] [--no-near]
//                                        [--by <label>] [--note "<text>"]
//
// The X id: --id if given; else the X API (GET /2/users/by/username/<name>) with an app-only bearer from the env:
//   X_BEARER_TOKEN, or X_API_KEY + X_API_SECRET (the app's consumer keys; exchanged for a bearer via client
//   credentials). The OAuth 2.0 user-login client (X_OAUTH_CLIENT_ID / _SECRET) can't make app-only calls.
// No key in the env and no --id: it stops and says how to get the id. Secrets are only ever read from the env.
//
// --days: 0 (the default here) = reserved until it is claimed or released; the admin op's own default is 90.
// --no-near: only the exact name is reserved (by default names that read as it, e.g. kurtt / kurtjr, are too).
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const xHolds = require('../lib/xHolds.js');
const { validAlias } = require('../lib/paymail.js');

const X_API = 'https://api.x.com';
const sqlText = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** argv (after the script) → options. Throws on anything it doesn't know. */
export function parseArgs(argv) {
  const o = { alias: '', handle: '', id: '', days: 0, near: true, by: 'rb', note: '' };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--id') o.id = String(val()).trim();
    else if (a === '--days') o.days = Number(val());
    else if (a === '--no-near') o.near = false;
    else if (a === '--by') o.by = String(val()).trim();
    else if (a === '--note') o.note = String(val());
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else pos.push(a);
  }
  if (pos.length !== 2) throw new Error('usage: reserve-x-name.mjs <alias> <@xname> [--id <numeric id>] [options]');
  o.alias = String(pos[0]).trim().toLowerCase();
  o.handle = String(pos[1]).trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{1,15}$/.test(o.handle)) throw new Error('the X @name must be 1-15 of A-Z, 0-9, _');
  return o;
}

/** An app-only bearer from the env, or null. */
export async function appBearer(env = process.env, f = fetch) {
  if (env.X_BEARER_TOKEN) return String(env.X_BEARER_TOKEN).trim();
  if (!env.X_API_KEY || !env.X_API_SECRET) return null;
  const basic = Buffer.from(`${encodeURIComponent(env.X_API_KEY)}:${encodeURIComponent(env.X_API_SECRET)}`).toString(
    'base64',
  );
  const r = await f(`${X_API}/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: 'grant_type=client_credentials',
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`X client credentials failed (HTTP ${r.status})`);
  return j.access_token;
}

/** X @name → { id, username } from the X API. */
export async function lookupX(handle, bearer, f = fetch) {
  const r = await f(`${X_API}/2/users/by/username/${encodeURIComponent(handle)}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.data || !/^[0-9]{1,25}$/.test(String(j.data.id)))
    throw new Error(
      `X lookup for @${handle} failed (HTTP ${r.status}${j?.errors?.[0]?.detail ? `: ${j.errors[0].detail}` : ''})`,
    );
  return { id: String(j.data.id), username: String(j.data.username) };
}

/**
 * The reservation, checked by the server's own rules, as SQL and as the admin call. Returns { row, sql, curl } or
 * { error }. Pure: no network, no database.
 */
export function reservation(o, { now = Date.now() } = {}) {
  const { row, error, warning } = xHolds.holdRow(
    {
      alias: o.alias,
      x_user_id: o.id,
      x_handle: o.handle,
      days: o.days,
      near: o.near,
      note: o.note || `Reserved for @${o.handle} on X (owner)`,
      reserved_by: o.by,
    },
    { validAlias, now },
  );
  if (error) return { error };
  const expires = o.days ? `now() + interval '${Number(o.days)} days'` : 'null';
  const cols = [
    'alias',
    'x_user_id',
    'x_handle',
    'note',
    'near',
    'expires_at',
    ...(row.reserved_by ? ['reserved_by'] : []),
  ];
  const vals = [
    sqlText(row.alias),
    sqlText(row.x_user_id),
    sqlText(row.x_handle),
    sqlText(row.note),
    row.near ? 'true' : 'false',
    expires,
    ...(row.reserved_by ? [sqlText(row.reserved_by)] : []),
  ];
  const sql = [
    `-- NOT RUN. Reserve ${row.alias}@ for X user ${row.x_user_id} (@${row.x_handle} when reserved).`,
    '-- Needs site/migrations-proposed/20261203_x_reserved_names.sql (and 20261202_x_links.sql for the claim) first.',
    'begin;',
    '-- A reservation never takes a name away: refuse if it is registered or still forwarding.',
    'do $$',
    'begin',
    `  if exists (select 1 from public.bwallet_paymail_aliases where alias = ${sqlText(row.alias)}) then`,
    `    raise exception '${row.alias} is already registered: no reservation made';`,
    '  end if;',
    `  if exists (select 1 from public.bwallet_paymail_forwards where from_alias = ${sqlText(row.alias)} and (expires_at is null or expires_at > now())) then`,
    `    raise exception '${row.alias} is still forwarding for its old owner: no reservation made';`,
    '  end if;',
    'end $$;',
    `insert into public.bwallet_paymail_x_holds (${cols.join(', ')})`,
    `values (${vals.join(', ')})`,
    'on conflict (alias) do nothing;',
    'commit;',
  ].join('\n');
  const body = JSON.stringify({
    alias: row.alias,
    x_user_id: row.x_user_id,
    x_handle: row.x_handle,
    days: Number(o.days) || 0,
    near: row.near,
    note: row.note,
    reserved_by: row.reserved_by,
  });
  const curl = [
    'curl -sS -X POST https://pay.bwallet.space/api/paymail/x-hold-put \\',
    `  -H 'Content-Type: application/json' -H "x-admin-secret: $PAYMAIL_ADMIN_SECRET" \\`,
    `  -d '${body.replace(/'/g, "'\\''")}'`,
  ].join('\n');
  return { row, sql, curl, ...(warning ? { warning } : {}) };
}

async function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  if (!o.id) {
    const bearer = await appBearer();
    if (!bearer) {
      console.error(
        `No X id for @${o.handle}. Pass --id <numeric id>, or set X_BEARER_TOKEN (or X_API_KEY + X_API_SECRET) in the ` +
          "environment so this script can look it up. The id is also on the account's profile data (e.g. its banner " +
          'URL, profile_banners/<id>/…).',
      );
      process.exit(2);
    }
    const u = await lookupX(o.handle, bearer);
    if (u.username.toLowerCase() !== o.handle.toLowerCase()) {
      console.error(`X answered @${u.username} for @${o.handle}: check the name.`);
      process.exit(1);
    }
    o.id = u.id;
    console.log(`# @${u.username} on X = user id ${u.id} (X API)`);
  } else console.log(`# Using the X id you gave: ${o.id} (not checked against X)`);
  const r = reservation(o);
  if (r.error) {
    console.error(`Refused: ${r.error}`);
    process.exit(1);
  }
  if (r.warning) console.log(`# Warning: ${r.warning} (saved anyway: check it is a deliberate nickname hold)`);
  console.log('\n# Either run this SQL on the Hetzner Supabase:\n');
  console.log(r.sql);
  console.log('\n# Or make it through the admin op (same rules, server side):\n');
  console.log(r.curl);
  console.log(`\n# Check it (public): curl -sS "https://pay.bwallet.space/api/paymail/x-hold?alias=${r.row.alias}"`);
  console.log(`# Claim link: https://web.bwalletx.com/claim/${r.row.alias}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}
