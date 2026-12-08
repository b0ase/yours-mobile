// Exchange › Contracts catalogue (lib/contracts.js; chain checks shared with strategies in lib/strategyKeys.js).
//   GET  /api/contracts                    → { contracts: [{ origin, envelope, sold, createdAt }] }
//   GET  /api/contracts?origin=<origin>    → { contract: { origin, envelope, sold, createdAt } }, or 404 with `reason`
//        when the listing exists but isn't served (refused, or an earlier listing of it by another author)
//   POST { action:'publish', outpoint, message, pubkey_hex, signature }   the author's freshly minted copy
//        A paid contract must be signed by its author (lib/contracts.js envelopeRefusal), and a contract listed
//        earlier on chain by another author is refused (servedListings).
//   POST { action:'claim',   outpoint, message, pubkey_hex, signature }   a buyer's copy: checked as paid, counted
// Contracts are public (not encrypted): the catalogue only vouches that a copy is genuine and paid for.
// GET and claim serve only listings servedListings keeps: an older paid listing that isn't signed by its author, or a
// later copy of an earlier author's contract, is never shown or counted (fail closed).
// Env (Vercel only): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
const K = require('../lib/strategyKeys');
const {
  CONTRACT_TYPE,
  envelopeRefusal,
  formProblem,
  judgeListings,
  normaliseSource,
  parseContractEnvelope,
} = require('../lib/contracts');

const WINDOW_MS = 10 * 60 * 1000;
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > 30;
}
const send = (res, status, body) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
};
async function db(path, init = {}) {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error('unconfigured');
  return fetch(`${base.replace(/\/$/, '')}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
}
const rows = async (path) => {
  const r = await db(path);
  if (!r.ok) throw new Error(`db ${r.status}`);
  return r.json();
};
async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  let raw = typeof req.body === 'string' ? req.body : '';
  if (!raw) for await (const c of req) raw += c;
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return {};
  }
}
const at = (origin) => K.envelopeAt(origin, K.chain, CONTRACT_TYPE, parseContractEnvelope);

// Where each origin sits on chain (K.chain.position), asked only when listings of one contract disagree about the
// author. A confirmed position never changes and is kept; "unconfirmed" is asked again after a minute; a lookup that
// failed throws and is never kept as a position.
const positions = new Map();
async function position(origin) {
  const txid = String(origin).split('_')[0];
  const hit = positions.get(txid);
  if (hit && (hit.pos || Date.now() - hit.at < 60_000)) return hit.pos;
  const pos = await K.chain.position(txid);
  if (positions.size > 5000) positions.clear();
  positions.set(txid, { pos, at: Date.now() });
  return pos;
}
const NO_CHAIN = 'Couldn’t check the chain just now. Try again shortly.';
const LISTING = 'bwallet_contracts?select=origin,envelope,created_at';
/** encodeURIComponent that never throws (a lone surrogate in an older row's name would fail the whole catalogue). */
const enc = (s) => {
  try {
    return encodeURIComponent(s);
  } catch {
    return encodeURIComponent(s.replace(/[\ud800-\udfff]/g, '\ufffd'));
  }
};
const quote = (v) => `"${String(v).replace(/["\\]/g, '\\$&')}"`;
/**
 * Every listing that may be the same contract as these (lib/contracts.js contractKeys): by name, and by source, since
 * the identity leaves the name out and a copier can rename. The source is asked in its normalised form only: since the
 * final review of row 352 (F1) a new listing must be stored in that form (formProblem), so a copy that only re-spaces
 * or re-cases the code meets the original. Rows listed before that check whose source isn't normalised can be missed
 * (scripts/contractsUnnormalised.js lists them; migrations-proposed/ has the identity-key column that ends this). A
 * listing with no source (free only) is found by name. Earliest first, so if there are ever more rows than the limit,
 * the ones cut are the latest, never an original.
 */
async function sameBehaviour(contracts) {
  const by = (f, forms) => [
    ...new Set(
      contracts
        .map((c) => c?.[f])
        .filter((v) => typeof v === 'string' && v !== '')
        .flatMap(forms)
        .filter((v) => v !== ''),
    ),
  ];
  const out = new Map();
  for (const [col, values] of [
    ['name', by('name', (v) => [v, v.normalize('NFKC').trim()])],
    ['source', by('source', (v) => [normaliseSource(v)])],
  ])
    for (let i = 0; i < values.length; i += 25) {
      const list = `(${values
        .slice(i, i + 25)
        .map(quote)
        .join(',')})`;
      for (const r of await rows(
        `${LISTING}&envelope->contract->>${col}=in.${enc(list)}&order=created_at.asc&limit=2000`,
      ))
        out.set(r.origin, r);
    }
  return [...out.values()].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}
/**
 * Is the listing at `origin` (with envelope `env`) one the catalogue serves? `is`: true, false, or 'unchecked'; when
 * false, `reason` says why (judgeListings reasons), so the author asking for it by origin can see it.
 */
async function judgeOne(origin, env) {
  if (typeof env?.contract?.name !== 'string') return { is: false };
  const j = await judgeListings(await sameBehaviour([env.contract]), position);
  return j.unchecked.has(origin) ? { is: 'unchecked' } : { is: j.served.has(origin), reason: j.reasons.get(origin) };
}
const served = async (origin, env) => (await judgeOne(origin, env)).is;

async function list(req, res) {
  const origin = K.normOutpoint(new URL(req.url, 'http://x').searchParams.get('origin'));
  // An outpoint or nothing: anything else would add its own terms to the catalogue query.
  if (origin && !K.OUTPOINT.test(origin)) return send(res, 400, { error: 'Bad origin' });
  const [all, copies] = await Promise.all([
    rows(
      `bwallet_contracts?select=origin,envelope,body,created_at${origin ? `&origin=eq.${enc(origin)}` : ''}&order=created_at.desc&limit=200`,
    ),
    rows('bwallet_contract_copies?select=contract_origin'),
  ]);
  const sold = new Map();
  for (const c of copies) sold.set(c.contract_origin, (sold.get(c.contract_origin) || 0) + 1);
  let ok;
  let reason;
  if (origin) {
    const one = all[0] ? await judgeOne(all[0].origin, all[0].envelope) : { is: false };
    if (one.is === 'unchecked') return send(res, 503, { error: NO_CHAIN });
    ok = new Set(one.is ? [all[0].origin] : []);
    reason = one.reason;
  } else {
    const contracts = all.map((c) => c.envelope?.contract).filter((c) => typeof c?.name === 'string');
    ok = (await judgeListings(await sameBehaviour(contracts), position)).served;
  }
  // `body` = the exact inscribed text: buyers inscribe it byte for byte, so their copy's hash matches.
  const out = all
    .filter((c) => ok.has(c.origin))
    .map((c) => ({
      origin: c.origin,
      envelope: c.envelope,
      body: c.body,
      sold: sold.get(c.origin) || 0,
      createdAt: c.created_at,
    }));
  // A listing that isn't served says why, so its author can see it (round 4 of the row 352 review).
  if (origin)
    return out[0]
      ? send(res, 200, { contract: out[0] })
      : send(res, 404, reason ? { error: `This contract isn’t listed: ${reason}`, reason } : { error: 'Not found' });
  return send(res, 200, { contracts: out });
}

async function proven(b, action) {
  const outpoint = K.normOutpoint(b.outpoint);
  if (!K.OUTPOINT.test(outpoint)) return { error: [400, 'Bad outpoint'] };
  const proof = K.verifyProof(action, outpoint, b);
  if (!proof.ok) return { error: [401, proof.error] };
  const own = await K.owns(outpoint, proof.address);
  if (!own.ok) return { error: [403, own.error] };
  return { outpoint, address: proof.address };
}

async function publish(b, res) {
  const p = await proven(b, 'publish');
  if (p.error) return send(res, p.error[0], { error: p.error[1] });
  if (p.outpoint !== ((await K.chain.origin(p.outpoint)) || p.outpoint))
    return send(res, 400, { error: 'Publish from the newly minted copy' });
  const a = await at(p.outpoint);
  if (!a) return send(res, 400, { error: 'That output isn’t a contract inscription' });
  const refused = await envelopeRefusal(a.env);
  if (refused) return send(res, refused[0], { error: refused[1] });
  const form = formProblem(a.env.contract);
  if (form) return send(res, 400, { error: form });
  // The earliest listing on chain stays: refused if an earlier one of this contract is by another author.
  const others = (await sameBehaviour([a.env.contract])).filter((e) => e.origin !== p.outpoint);
  // Not in the catalogue yet: among unconfirmed (or same-block) listings it ranks last.
  const mine = { origin: p.outpoint, envelope: a.env, created_at: null };
  const j = await judgeListings([...others, mine], position);
  if (j.unchecked.has(p.outpoint))
    return send(res, 503, { error: 'Couldn’t check the chain just now. Nothing was listed; try again shortly.' });
  if (!j.served.has(p.outpoint)) {
    // The wallet mints again on every publish, so say what happened and when trying again can work.
    const confirmed = await position(p.outpoint).catch(() => null);
    return send(res, 409, {
      error: confirmed
        ? 'This contract is already listed by another author'
        : 'Someone listed this text moments before you. Try again in a few minutes, once your contract has confirmed.',
    });
  }
  const r = await db('bwallet_contracts', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      origin: p.outpoint,
      body_hash: a.bodyHash,
      body: a.body,
      envelope: a.env,
      author_address: p.address,
    }),
  });
  if (r.status === 409) return send(res, 409, { error: 'Already published' });
  if (!r.ok) return send(res, 500, { error: 'Could not save' });
  return send(res, 200, { ok: true, origin: p.outpoint });
}

async function claim(b, res) {
  const p = await proven(b, 'unlock');
  if (p.error) return send(res, p.error[0], { error: p.error[1] });
  const origin = (await K.chain.origin(p.outpoint)) || p.outpoint;
  if (!K.OUTPOINT.test(origin)) return send(res, 503, { error: NO_CHAIN }); // goes into the copies queries below
  const a = await at(origin);
  if (!a) return send(res, 400, { error: 'That isn’t a contract NFT' });
  const [c] = await rows(`bwallet_contracts?select=origin,envelope&body_hash=eq.${a.bodyHash}`);
  if (!c) return send(res, 404, { error: 'This contract isn’t published (or the copy was altered)' });
  const is = await served(c.origin, c.envelope);
  if (is === 'unchecked') return send(res, 503, { error: NO_CHAIN });
  if (!is) return send(res, 404, { error: 'This contract isn’t listed' });
  if (origin === c.origin) return send(res, 200, { ok: true, contract: c.origin, original: true });
  const [known] = await rows(`bwallet_contract_copies?select=origin&origin=eq.${origin}`);
  if (!known) {
    const sale = c.envelope.sale;
    const paid = K.paidFor(a.tx, origin, sale.payTo);
    if (sale.priceUsd > 0) {
      const rate = await K.chain.bsvUsd();
      if (!(rate > 0)) return send(res, 503, { error: 'No BSV price right now; try again shortly' });
      if (paid < Math.floor((sale.priceUsd / rate) * 1e8 * K.PRICE_TOLERANCE))
        return send(res, 402, { error: 'This copy wasn’t paid for' });
    }
    const sold = (await rows(`bwallet_contract_copies?select=origin&contract_origin=eq.${c.origin}`)).length;
    if (sold >= sale.copies) return send(res, 410, { error: 'Sold out' });
    const r = await db('bwallet_contract_copies', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ origin, contract_origin: c.origin, owner_address: p.address, paid_sats: paid }),
    });
    if (!r.ok && r.status !== 409) return send(res, 500, { error: 'Could not record the copy' });
  }
  return send(res, 200, { ok: true, contract: c.origin, original: false });
}

module.exports = async function handler(req, res) {
  // The web and Desktop wallets call this from their own origins: without these the browser blocks the reply
  // ("Failed to fetch"). Public catalogue; writes are checked by signature, never by cookie.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    if (req.method === 'GET') return await list(req, res);
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
    const ip =
      String(req.headers['x-forwarded-for'] || '')
        .split(',')[0]
        .trim() || 'unknown';
    if (limited(ip)) return send(res, 429, { error: 'Too many requests' });
    const b = await readBody(req);
    if (b.action === 'publish') return await publish(b, res);
    if (b.action === 'claim') return await claim(b, res);
    return send(res, 400, { error: 'Unknown action' });
  } catch (e) {
    console.error('contracts error', e instanceof Error ? e.message : 'unknown');
    return send(res, 500, { error: 'Something went wrong' });
  }
};
