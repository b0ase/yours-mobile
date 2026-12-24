// Account syncing endpoint: POST /api/account-sync (site/lib/accountSync.js, docs/ACCOUNT-SYNC.md).
// Answers 503 until ACCOUNT_SYNC_ENABLED=1. Bodies are never logged.
'use strict';
const { makeAccountSync, supabaseAccountSyncStore, MAX_BUNDLE } = require('../lib/accountSync');

const MAX_BODY = MAX_BUNDLE + 65_536;
const PER_MINUTE = 30;
const hits = new Map();
/** Per address, before any signature work. The per-key limit is in the database (bwallet_account_sync_use). */
function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > PER_MINUTE;
}

/** The JSON body, 'too-big', or null when it isn't JSON. */
async function readJson(req) {
  if (Number(req.headers['content-length']) > MAX_BODY) return 'too-big';
  if (req.body && typeof req.body === 'object') return req.body;
  let raw = typeof req.body === 'string' ? req.body : '';
  if (!raw)
    for await (const c of req) {
      raw += c;
      if (raw.length > MAX_BODY) return 'too-big';
    }
  if (raw.length > MAX_BODY) return 'too-big';
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

let handle;
module.exports = async function handler(req, res) {
  // Wallets call it from the extension, the web wallet and the phone apps; no cookie or other credential is used.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method !== 'POST') return send(res, 405, { error: 'method-not-allowed' });
  if (process.env.ACCOUNT_SYNC_ENABLED !== '1') return send(res, 503, { error: 'not-available' });
  const ip =
    String(req.headers['x-real-ip'] || req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'] || '')
      .split(',')[0]
      .trim() || 'unknown';
  if (limited(ip)) return send(res, 429, { error: 'rate-limited' });
  const body = await readJson(req);
  if (body === 'too-big') return send(res, 413, { error: 'too-big' });
  if (!body) return send(res, 400, { error: 'invalid-json' });
  try {
    handle ??= makeAccountSync({ store: supabaseAccountSyncStore() });
    const [status, out] = await handle(body);
    return send(res, status, out);
  } catch (e) {
    // The message is ours ("supabase 500") or a timeout: never the body.
    console.error('account-sync error', String((e && e.message) || 'error').slice(0, 60));
    return send(res, 500, { error: 'server-error' });
  }
};
