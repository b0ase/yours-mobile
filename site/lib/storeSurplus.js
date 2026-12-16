'use strict';
// Extra Store payments we refused but whose money may have arrived (public.store_surplus; owner, 16 Dec 2026).
// A claim can be refused after the payer broadcast (agents and the wallet broadcast before or while they claim): the
// quote was already paid, another payment for it is on its way, or the item is already owned (storeClaim.js). Before,
// that left only a log line ("refund by hand"). Now the claimer records each refused payment it has VERIFIED pays the
// quote (parsed, txid matches, exact sats to our address with this quote's memo, input scripts verify) here, with an
// ops event, so it is refunded, or kept if it is honoured later. Nothing unverified is ever written (anyone can send a
// txid). Table: migrations/20261216_store_surplus.sql. Written only by the site server with the service role.

const KINDS = new Set(['order', 'buy', 'deposit']);
const TXID_RE = /^[0-9a-f]{64}$/;
/** What a buyer sees of their own rows (the mine / owned / status answers). */
const PUBLIC_FIELDS = 'txid,kind,sats,status,refund_txid,created_at,resolved_at';

const checkRow = (row) => {
  if (!TXID_RE.test(String(row.txid || ''))) throw new Error('txid');
  if (!KINDS.has(row.kind)) throw new Error('kind');
};

const publicSurplus = (r) => ({
  txid: r.txid,
  kind: r.kind,
  sats: Number(r.sats),
  status: r.status,
  refund_txid: r.refund_txid ?? null,
  created_at: r.created_at ?? null,
  resolved_at: r.resolved_at ?? null,
});

/**
 * Supabase (PostgREST) store.
 *  - record(row) → { row, created }: idempotent on txid (the primary key). A txid already recorded keeps its first row;
 *    `created` is false and no second ops event should go out. Throws when the database can't say.
 *  - keep(txid, note): an open row whose payment was honoured after all (claimed later for its quote) → 'kept'.
 *  - listMine(identityKey, kind?): the buyer's own rows, newest first.
 *  - notify(kind, payload): the b ops feed (bwallet_ops_events), best effort, as themeOrders.js does.
 */
function storeSurplusStore(env = process.env, f = fetch) {
  const url = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  const q = encodeURIComponent;
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  const req = async (path, init = {}) => {
    const r = await f(`${url}/rest/v1/${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    if (!r.ok) throw Object.assign(new Error(`supabase ${r.status}`), { status: r.status });
    const t = await r.text();
    return t ? JSON.parse(t) : null;
  };
  const byTxid = async (txid) => (await req(`store_surplus?txid=eq.${q(txid)}&limit=1`))?.[0] ?? null;
  return {
    record: async (row) => {
      checkRow(row);
      try {
        const out = await req('store_surplus', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ ...row, status: 'open' }),
        });
        return { row: out?.[0] ?? { ...row, status: 'open' }, created: true };
      } catch (e) {
        if (e.status !== 409) throw e;
        const had = await byTxid(row.txid);
        if (!had) throw e;
        return { row: had, created: false };
      }
    },
    keep: (txid, note) =>
      req(`store_surplus?txid=eq.${q(txid)}&status=eq.open`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ status: 'kept', note, resolved_at: new Date().toISOString() }),
      }),
    listMine: async (identityKey, kind) =>
      (
        (await req(
          `store_surplus?identity_key=eq.${q(identityKey)}${kind ? `&kind=eq.${q(kind)}` : ''}&select=${PUBLIC_FIELDS}&order=created_at.desc&limit=50`,
        )) || []
      ).map(publicSurplus),
    notify: async (kind, payload) => {
      console.log(`[ops] ${kind}`, JSON.stringify(payload).slice(0, 500));
      try {
        await req('bwallet_ops_events', {
          method: 'POST',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ kind, payload }),
        });
      } catch {
        /* logged above */
      }
    },
  };
}

/** In-memory store with the same contract (tests). */
function memoryStoreSurplus(now = () => Date.now()) {
  const rows = new Map();
  const events = [];
  return {
    rows,
    events,
    record: async (row) => {
      checkRow(row);
      const had = rows.get(row.txid);
      if (had) return { row: { ...had }, created: false };
      const r = { ...row, status: 'open', created_at: new Date(now()).toISOString(), resolved_at: null };
      rows.set(row.txid, r);
      return { row: { ...r }, created: true };
    },
    keep: async (txid, note) => {
      const r = rows.get(txid);
      if (r && r.status === 'open')
        Object.assign(r, { status: 'kept', note, resolved_at: new Date(now()).toISOString() });
    },
    listMine: async (identityKey, kind) =>
      [...rows.values()]
        .filter((r) => r.identity_key === identityKey && (!kind || r.kind === kind))
        .reverse()
        .map(publicSurplus),
    notify: async (kind, payload) => void events.push({ kind, payload }),
  };
}

/** The buyer's own surplus rows for an answer: never fails the answer it rides in. */
async function surplusOf(surplus, identityKey, kind) {
  if (!surplus || typeof surplus.listMine !== 'function') return [];
  try {
    return (await surplus.listMine(identityKey, kind)) ?? [];
  } catch {
    return [];
  }
}

module.exports = { storeSurplusStore, memoryStoreSurplus, publicSurplus, surplusOf };
