// Exchange › Contracts catalogue: a paid listing must be signed by its author (owner, 14 Nov 2026, b-Aware row 115;
// the wallet side is src/mobile/contracts/contractNft.ts). These drive the real publish route (api/contracts.js)
// with the chain and the database answered in memory; every key is a throwaway made here.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { LockingScript, MerklePath, OP, P2PKH, PrivateKey, ProtoWallet, Transaction, Utils } from '@bsv/sdk';
import K from '../lib/strategyKeys.js';
import C from '../lib/contracts.js';
import api from '../api/contracts.js';
import * as F from './fixtures/contractIdentity.js';

// ---- the signature, written out from the spec (not the module under test) ----
const sorted = (v) =>
  Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, sorted(v[k])]),
        )
      : v;
const bytesToSign = (env) => {
  const { authorSig: _s, ...rest } = env;
  return Utils.toArray(JSON.stringify(sorted(rest)), 'utf8');
};
const person = (n) => {
  const priv = new PrivateKey(n);
  return { wallet: new ProtoWallet(priv), key: priv.toPublicKey().toString(), address: priv.toAddress() };
};
const ann = person(11);
const mallory = person(12);
/** The wallet's own publish: the author's key and handle, then the signature over the rest. */
const signAs = async (who, env, over = {}) => {
  const unsigned = { ...env, author: { ...env.author, identityKey: who.key, handle: 'ann@bwallet.space', ...over } };
  const { signature } = await who.wallet.createSignature({
    data: bytesToSign(unsigned),
    protocolID: [2, 'bwallet contract'],
    keyID: '1',
    counterparty: 'anyone',
  });
  return { ...unsigned, authorSig: Utils.toHex(signature) };
};
/** A different contract (own name and source) from the default NDA. */
const variant = (name) => ({ ...listing(ann).contract, name, source: `${name} source` });
const listing = (who, priceUsd = 5, over = {}) => ({
  format: 'bwalletx.contract-nft/1',
  contract: {
    format: 'bwalletx.contract/1',
    name: 'NDA',
    version: '1',
    network: 'mainnet',
    summary: 's',
    source: 'NDA source',
  },
  description: 'A plain NDA',
  author: { name: 'Ann Lawyer', address: who.address },
  sale: { priceUsd, copies: 10, payTo: who.address },
  ...over,
});

// ---- the chain and the catalogue tables, in memory ----
const txs = new Map();
/** txid → { height, index } once "mined"; anything else is unconfirmed. */
const positions = new Map();
let table = [];
/** bwallet_contract_copies rows (claim). */
let copies = [];
/** The catalogue saw older rows an hour ago, a millisecond apart (the route stamps a new listing with now). */
const BASE = Date.now() - 3_600_000;
let clock = 0;
const queries = [];
const urls = [];
/** txids whose chain lookup fails (the API is down for them). */
const down = new Set();
/** PostgREST's `in.("a","b")` list, as the route quotes it. */
const inList = (v) => [...v.slice(4, -1).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, '$1'));
const fakeDb = async (url, init = {}) => {
  const u = new URL(url);
  const q = u.searchParams;
  if (u.pathname === '/rest/v1/bwallet_contract_copies') {
    if (init.method === 'POST') {
      copies.push(JSON.parse(init.body));
      return new Response('', { status: 201 });
    }
    const out = copies.filter((c) =>
      ['origin', 'contract_origin'].every((f) => !q.get(f) || q.get(f) === `eq.${c[f]}`),
    );
    return new Response(JSON.stringify(out), { status: 200 });
  }
  if (u.pathname !== '/rest/v1/bwallet_contracts') throw new Error(`unexpected fetch ${u.pathname}`);
  if (init.method === 'POST') {
    const row = JSON.parse(init.body);
    if (table.some((r) => r.origin === row.origin)) return new Response('{}', { status: 409 });
    table.push({ ...row, created_at: new Date(BASE + clock++).toISOString() });
    return new Response('', { status: 201 });
  }
  const by = ['name', 'codeHash', 'source'].find((f) => q.get(`envelope->contract->>${f}`));
  const name = by && q.get(`envelope->contract->>${by}`);
  if (name) queries.push(`${by}:${name}`);
  if (name) urls.push(u.search);
  const names = name?.startsWith('in.') ? inList(name) : name ? [name.slice(3)] : null;
  const out = table
    .filter((r) => !names || names.includes(r.envelope.contract[by]))
    .filter((r) => !q.get('origin') || q.get('origin') === `eq.${r.origin}`)
    .filter((r) => !q.get('body_hash') || q.get('body_hash') === `eq.${r.body_hash}`)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) * (q.get('order')?.endsWith('desc') ? -1 : 1));
  return new Response(JSON.stringify(out), { status: 200 });
};
const ENV_KEYS = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
let saved;
beforeAll(() => {
  saved = { chain: { ...K.chain }, fetch: globalThis.fetch, env: ENV_KEYS.map((k) => process.env[k]) };
  K.chain.tx = async (txid) => txs.get(txid) ?? null;
  K.chain.spent = async () => false;
  K.chain.origin = async () => null;
  K.chain.position = async (txid) => {
    if (down.has(txid)) throw new Error('Chain position unavailable');
    return positions.get(txid) ?? null;
  };
  process.env.SUPABASE_URL = 'https://db.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only';
  globalThis.fetch = fakeDb;
});
afterAll(() => {
  Object.assign(K.chain, saved.chain);
  globalThis.fetch = saved.fetch;
  ENV_KEYS.forEach((k, i) => {
    if (saved.env[i] === undefined) delete process.env[k];
    else process.env[k] = saved.env[i];
  });
});
beforeEach(() => {
  table = [];
  copies = [];
  queries.length = 0;
  urls.length = 0;
  down.clear();
});

const inscribed = (body, to) => {
  const data = Utils.toArray(body, 'utf8');
  return new LockingScript([
    { op: OP.OP_FALSE },
    { op: OP.OP_IF },
    { op: 3, data: Utils.toArray('ord', 'utf8') },
    { op: OP.OP_1 },
    { op: C.CONTRACT_TYPE.length, data: Utils.toArray(C.CONTRACT_TYPE, 'utf8') },
    { op: OP.OP_0 },
    { op: OP.OP_PUSHDATA2, data },
    { op: OP.OP_ENDIF },
    ...new P2PKH().lock(to).chunks,
  ]);
};
let ip = 0;
const call = async (req) => {
  const res = {
    statusCode: 0,
    out: null,
    setHeader() {},
    end(s) {
      this.out = s ? JSON.parse(s) : null;
    },
  };
  await api({ url: '/api/contracts', headers: { 'x-forwarded-for': `10.0.0.${ip++}` }, ...req }, res);
  return [res.statusCode, res.out];
};
const proof = (action, outpoint, key) => {
  const message = K.proofMessage(action, outpoint, Date.now());
  return {
    outpoint,
    message,
    pubkey_hex: key.toPublicKey().toString(),
    signature: Utils.toHex(key.sign(Utils.toArray(message, 'utf8')).toDER()),
  };
};
/** Mint `env` to a fresh key (mined at `pos`, or unconfirmed) and publish it the way the wallet does. */
const mint = (env, pos) => {
  const minter = PrivateKey.fromRandom();
  const tx = new Transaction();
  tx.addOutput({ lockingScript: inscribed(JSON.stringify(env), minter.toAddress()), satoshis: 1 });
  tx.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 2 });
  const txid = tx.id('hex');
  txs.set(txid, tx);
  if (pos) positions.set(txid, pos);
  return { outpoint: `${txid}_0`, minter };
};
const publishMinted = ({ outpoint, minter }) =>
  call({ method: 'POST', body: { action: 'publish', ...proof('publish', outpoint, minter) } });
/** [status, body, { outpoint, minter }] */
const publish = async (env, pos) => {
  const m = mint(env, pos);
  return [...(await publishMinted(m)), m];
};
/** Origins the catalogue serves (GET), and one listing by origin. */
const served = async () => (await call({ method: 'GET' }))[1].contracts.map((c) => c.origin);
const getOne = async (origin) => (await call({ method: 'GET', url: `/api/contracts?origin=${origin}` }))[0];
/** [status, body] of the author-facing GET by origin. */
const getOneFull = (origin) => call({ method: 'GET', url: `/api/contracts?origin=${origin}` });
/** The author's own original, registered as a copy (claim): 200 when the catalogue serves it. */
const claimOriginal = ({ outpoint, minter }) =>
  call({ method: 'POST', body: { action: 'claim', ...proof('unlock', outpoint, minter) } });
/** A row from before this check, put straight into the table (as an older catalogue stored it). */
const oldRow = (env, pos) => {
  const m = mint(env, pos);
  const body = JSON.stringify(env);
  table.push({
    origin: m.outpoint,
    envelope: env,
    body,
    body_hash: createHash('sha256').update(body).digest('hex'),
    created_at: new Date(BASE + clock++).toISOString(),
  });
  return m;
};

describe('contract catalogue: paid listings are signed by their author', () => {
  test('a genuine signed paid listing is listed', async () => {
    const [status, out] = await publish(await signAs(ann, listing(ann)));
    expect(status).toBe(200);
    expect(out.ok).toBe(true);
    expect(table).toHaveLength(1);
    expect(table[0].envelope.author.identityKey).toBe(ann.key);
  });

  test('an unsigned paid listing is refused, telling the author to update (owner, 14 Nov 2026)', async () => {
    const [status, out] = await publish(listing(ann));
    expect(status).toBe(400);
    // Older wallets show this text as it is, after minting.
    expect(out.error).toBe(
      "This contract wasn't listed: paid contracts now carry your signature, which needs bWalletX 5.2.57 or later. Update when it's available, then publish it again.",
    );
    expect(table).toHaveLength(0);
  });

  test('a bad signature is refused', async () => {
    const env = await signAs(ann, listing(ann));
    const last = (parseInt(env.authorSig.slice(-2), 16) ^ 1).toString(16).padStart(2, '0');
    expect((await publish({ ...env, authorSig: env.authorSig.slice(0, -2) + last }))[0]).toBe(400);
    expect((await publish({ ...env, authorSig: 'ab'.repeat(35) }))[0]).toBe(400);
    expect((await publish({ ...env, authorSig: 'not hex' }))[0]).toBe(400);
    expect(table).toHaveLength(0);
  });

  test('a field changed after signing is refused (price, copies, payee, text)', async () => {
    const env = await signAs(ann, listing(ann));
    expect((await publish({ ...env, sale: { ...env.sale, priceUsd: 50 } }))[0]).toBe(400);
    expect((await publish({ ...env, sale: { ...env.sale, copies: 1000 } }))[0]).toBe(400);
    expect((await publish({ ...env, description: 'A different NDA' }))[0]).toBe(400);
    // Redirecting the money needs both the payee and the author's address changed: the signature covers both.
    const to = mallory.address;
    expect(
      (await publish({ ...env, author: { ...env.author, address: to }, sale: { ...env.sale, payTo: to } }))[0],
    ).toBe(400);
    expect((await publish({ ...env, author: { ...env.author, handle: 'mallory@bwallet.space' } }))[0]).toBe(400);
    expect(table).toHaveLength(0);
  });

  test("the wrong key is refused: another key's signature, or another author's key claimed", async () => {
    // Mallory signs but claims Ann's key.
    const claimsAnn = await signAs(mallory, listing(ann), { identityKey: ann.key });
    expect((await publish(claimsAnn))[0]).toBe(400);
    // Ann's genuine signature with the key swapped for Mallory's.
    const env = await signAs(ann, listing(ann));
    expect((await publish({ ...env, author: { ...env.author, identityKey: mallory.key } }))[0]).toBe(400);
    expect(table).toHaveLength(0);
  });

  test("a signed paid listing that pays anyone but the author's address is refused", async () => {
    const env = await signAs(ann, listing(ann, 5, { sale: { priceUsd: 5, copies: 10, payTo: mallory.address } }));
    const [status, out] = await publish(env);
    expect(status).toBe(400);
    expect(out.error).toContain('author’s address');
    expect(table).toHaveLength(0);
  });

  test('a malformed identity key is refused', async () => {
    const upper = ann.key.toUpperCase();
    const uncompressed = new PrivateKey(11).toPublicKey().encode(false, 'hex');
    for (const bad of [upper, uncompressed, `04${ann.key.slice(2)}`, ann.key.slice(0, 64), 42]) {
      // Signed over the bad claim by Ann's real key: only the key's shape is wrong.
      const unsigned = { ...listing(ann), author: { ...listing(ann).author, identityKey: bad } };
      const { signature } = await ann.wallet.createSignature({
        data: bytesToSign(unsigned),
        protocolID: [2, 'bwallet contract'],
        keyID: '1',
        counterparty: 'anyone',
      });
      expect((await publish({ ...unsigned, authorSig: Utils.toHex(signature) }))[0]).toBe(400);
    }
    expect(table).toHaveLength(0);
  });

  test('a clone under another key is refused; the earliest listing stays', async () => {
    expect((await publish(await signAs(ann, listing(ann))))[0]).toBe(200);
    // Same contract and description, Mallory's own key, address and payee: a valid signed listing on its own.
    const clone = await signAs(mallory, listing(mallory));
    const [status, out] = await publish(clone);
    expect(status).toBe(409);
    expect(out.error).toContain('Someone listed this text moments before you');
    expect(table).toHaveLength(1);
    expect(table[0].envelope.author.identityKey).toBe(ann.key);
    // The lookup asked for listings of this contract's name and code (as PostgREST reads the encoded query).
    expect(queries).toContain('name:in.("NDA")');
    // Key order in the descriptor doesn't hide a clone.
    const reordered = await signAs(
      mallory,
      listing(mallory, 5, {
        contract: {
          source: 'NDA source',
          summary: 's',
          network: 'mainnet',
          version: '1',
          name: 'NDA',
          format: 'bwalletx.contract/1',
        },
      }),
    );
    expect((await publish(reordered))[0]).toBe(409);
    // Ann listing it again, and Mallory listing a different contract (its own code), are fine.
    expect((await publish(await signAs(ann, listing(ann, 7))))[0]).toBe(200);
    expect(
      (
        await publish(
          await signAs(
            mallory,
            listing(mallory, 5, { contract: { ...listing(mallory).contract, source: 'own code' } }),
          ),
        )
      )[0],
    ).toBe(200);
  });

  test('an unsigned free clone under another address is refused', async () => {
    expect((await publish(listing(ann, 0)))[0]).toBe(200);
    expect((await publish(listing(mallory, 0)))[0]).toBe(409);
    expect(table).toHaveLength(1);
  });

  test('a free unsigned listing is still listed, as before', async () => {
    const [status, out] = await publish(listing(ann, 0));
    expect(status).toBe(200);
    expect(out.ok).toBe(true);
    expect(table[0].envelope.authorSig).toBeUndefined();
  });

  test('a free listing from the wallet (signed) is listed', async () => {
    expect((await publish(await signAs(ann, listing(ann, 0))))[0]).toBe(200);
  });
});

describe('contract catalogue: who keeps a contract (review of 2e409da3)', () => {
  test('after an unsigned listing only the same address may follow, signed or not (b-Aware row 352)', async () => {
    const [, , first] = await publish(listing(ann, 0));
    // A signed clone from another key and address is refused ...
    expect((await publish(await signAs(mallory, listing(mallory))))[0]).toBe(409);
    // ... and the original's own address publishing it signed is allowed.
    const [status, , anns] = await publish(await signAs(ann, listing(ann)));
    expect(status).toBe(200);
    expect((await served()).sort()).toEqual([first.outpoint, anns.outpoint].sort());
  });

  test("an unsigned free copy under the author's own name and address is refused after a signed listing", async () => {
    expect((await publish(await signAs(ann, listing(ann))))[0]).toBe(200);
    const [status, out] = await publish(listing(ann, 0));
    expect(status).toBe(409);
    expect(out.error).toContain('Someone listed this text moments before you');
    expect(table).toHaveLength(1);
  });

  test('the earliest on chain stays, not the first to reach the catalogue (front-running)', async () => {
    // Ann mints first (block 100); Mallory copies it from the chain, mints later (block 101) and lists first.
    const anns = mint(await signAs(ann, listing(ann)), { height: 100, index: 5 });
    const [first, , mal] = await publish(await signAs(mallory, listing(mallory)), { height: 101, index: 0 });
    expect(first).toBe(200);
    expect((await publishMinted(anns))[0]).toBe(200);
    expect(await served()).toEqual([anns.outpoint]);
    expect(await getOne(mal.outpoint)).toBe(404);
    expect(await getOne(anns.outpoint)).toBe(200);
    expect(await claimOriginal(mal)).toEqual([404, { error: 'This contract isn’t listed' }]);
    expect((await claimOriginal(anns))[0]).toBe(200);
    // And Mallory can't list her copy again.
    expect((await publish(await signAs(mallory, listing(mallory)), { height: 102, index: 0 }))[0]).toBe(409);
  });

  test('in one block, the catalogue saw it first wins, not the position in the block', async () => {
    // A copier who sees the original in the mempool can get an earlier position in the same block.
    const [first, , anns] = await publish(await signAs(ann, listing(ann)), { height: 100, index: 9 });
    expect(first).toBe(200);
    const [status, out] = await publish(await signAs(mallory, listing(mallory)), { height: 100, index: 2 });
    expect(status).toBe(409);
    expect(out.error).toBe('This contract is already listed by another author');
    expect(await served()).toEqual([anns.outpoint]);
  });

  test('an unconfirmed listing ranks after a confirmed one; two unconfirmed: the catalogue saw it first', async () => {
    const [, , anns] = await publish(await signAs(ann, listing(ann)));
    expect((await publish(await signAs(mallory, listing(mallory)), { height: 100, index: 0 }))[0]).toBe(200);
    expect(await served()).not.toContain(anns.outpoint);
    table = [];
    expect((await publish(await signAs(ann, listing(ann))))[0]).toBe(200);
    expect((await publish(await signAs(mallory, listing(mallory))))[0]).toBe(409);
  });

  test('older rows: an unsigned or badly signed paid listing is never served or counted; free ones still are', async () => {
    const unsigned = oldRow(listing(ann, 5, { contract: variant('Old') }));
    const signed = await signAs(ann, listing(ann, 5, { contract: variant('Forged') }));
    const forged = oldRow({ ...signed, sale: { ...signed.sale, priceUsd: 500 } });
    const free = oldRow(listing(ann, 0, { contract: variant('Free') }));
    expect(await served()).toEqual([free.outpoint]);
    expect(await getOne(unsigned.outpoint)).toBe(404);
    expect(await getOne(forged.outpoint)).toBe(404);
    expect(await claimOriginal(unsigned)).toEqual([404, { error: 'This contract isn’t listed' }]);
    expect(await claimOriginal(forged)).toEqual([404, { error: 'This contract isn’t listed' }]);
    expect((await claimOriginal(free))[0]).toBe(200);
  });

  // Round 4 of the row 352 review, F1: a row the catalogue no longer serves still holds its contract, as it did when
  // it was listed. (Before, an older unsigned paid row was dropped and a later different-author copy won.)
  test('an older unsigned paid row still blocks a later copy by another author, though it is never served', async () => {
    const old = oldRow(listing(mallory));
    expect((await publish(await signAs(ann, listing(ann))))[0]).toBe(409);
    expect(await served()).toEqual([]);
    const [status, out] = await getOneFull(old.outpoint);
    expect(status).toBe(404);
    expect(out.reason).toBe(C.UPDATE_TO_SIGN);
  });

  test('names with PostgREST punctuation are quoted in the catalogue lookup', async () => {
    const odd = 'a,b) "c" \\d';
    const [, , m] = await publish(listing(ann, 0, { contract: variant(odd) }));
    expect(await served()).toEqual([m.outpoint]);
  });
});

describe('contract catalogue: when the chain can’t be checked (re-review of f3ff8a37)', () => {
  const txidOf = (m) => m.outpoint.split('_')[0];

  test('a failed lookup for the original never serves the copy: none of that contract is served', async () => {
    // Ann earlier on chain, Mallory listed first; both rows are in the catalogue.
    const anns = mint(await signAs(ann, listing(ann)), { height: 100, index: 5 });
    const [, , mal] = await publish(await signAs(mallory, listing(mallory)), { height: 101, index: 0 });
    const annsRow = await signAs(ann, listing(ann));
    table.push({
      origin: anns.outpoint,
      envelope: annsRow,
      body: '',
      body_hash: 'x',
      created_at: new Date().toISOString(),
    });
    // An unrelated contract is still served.
    const [, , other] = await publish(listing(ann, 0, { contract: variant('Other') }));
    down.add(txidOf(anns));
    expect(await served()).toEqual([other.outpoint]);
    expect(await getOne(mal.outpoint)).toBe(503);
    expect(await getOne(anns.outpoint)).toBe(503);
    expect((await claimOriginal(mal))[0]).toBe(503);
    // The failure wasn't kept as a position: once the lookup works, the original is served.
    down.clear();
    expect((await served()).sort()).toEqual([anns.outpoint, other.outpoint].sort());
    // And now that the order is proven, a later failure doesn't hide it.
    down.add(txidOf(anns));
    down.add(txidOf(mal));
    expect((await served()).sort()).toEqual([anns.outpoint, other.outpoint].sort());
  });

  test('publish answers 503 and lists nothing when the chain can’t be checked', async () => {
    const [, , mal] = await publish(await signAs(mallory, listing(mallory)), { height: 101, index: 0 });
    const anns = mint(await signAs(ann, listing(ann)), { height: 100, index: 5 });
    down.add(txidOf(anns));
    expect(await publishMinted(anns)).toEqual([
      503,
      { error: 'Couldn’t check the chain just now. Nothing was listed; try again shortly.' },
    ]);
    expect(table).toHaveLength(1);
    // The same outpoint can be published again once the chain answers.
    down.clear();
    expect((await publishMinted(anns))[0]).toBe(200);
    expect(await served()).toEqual([anns.outpoint]);
    expect(await getOne(mal.outpoint)).toBe(404);
  });

  test('the author beaten while unconfirmed is told to try again, and the same outpoint lists once it confirms first', async () => {
    const [, , mal] = await publish(await signAs(mallory, listing(mallory)));
    const [status, out, anns] = await publish(await signAs(ann, listing(ann)));
    expect(status).toBe(409);
    expect(out.error).toBe(
      'Someone listed this text moments before you. Try again in a few minutes, once your contract has confirmed.',
    );
    positions.set(txidOf(anns), { height: 100, index: 3 });
    positions.set(txidOf(mal), { height: 101, index: 0 });
    // "Unconfirmed" is asked again after a minute.
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      expect((await publishMinted(anns))[0]).toBe(200);
      expect(await served()).toEqual([anns.outpoint]);
      expect(await publishMinted(anns)).toEqual([409, { error: 'Already published' }]);
    } finally {
      Date.now = realNow;
    }
  });

  test('the list judges a page against older listings, earliest first (so a limit never cuts an original)', async () => {
    await publish(listing(ann, 0));
    urls.length = 0;
    await served();
    const q = urls.find((u) => decodeURIComponent(u).includes('name=in.('));
    expect(q).toContain('order=created_at.asc');
  });
});

describe('contract names the catalogue lookup must survive', () => {
  const named = (name) => listing(ann, 0, { contract: variant(name) });
  test('a name with a lone surrogate is not a contract inscription (400, not a crash)', async () => {
    expect((await publish(named('x\ud800')))[0]).toBe(400);
    expect((await publish(named('ok \ud83d\ude00')))[0]).toBe(200);
  });
  test("an older row with such a name doesn't take the catalogue down", async () => {
    // No code, so the lookup can only find it by its name.
    oldRow(listing(ann, 0, { contract: { ...variant('\ud800'), source: undefined } }));
    const [, , good] = await publish(named('Fine'));
    expect(await served()).toEqual([good.outpoint]);
  });
});

describe('where an origin sits on chain (strategyKeys chain.position)', () => {
  const withFetch = async (answer, fn) => {
    const before = globalThis.fetch;
    globalThis.fetch = async (url) => answer(String(url));
    try {
      return await fn();
    } finally {
      globalThis.fetch = before;
    }
  };
  const minedTx = () => {
    const tx = new Transaction();
    tx.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 5 });
    const txid = tx.id('hex');
    // Fourth of four in block 975470: its sibling at level 0, the left pair's hash at level 1.
    tx.merklePath = new MerklePath(975470, [
      [
        { offset: 2, hash: 'aa'.repeat(32) },
        { offset: 3, hash: txid, txid: true },
      ],
      [{ offset: 0, hash: 'bb'.repeat(32) }],
    ]);
    return { tx, txid };
  };

  test('from the 1Sat BEEF: block height and position in the block', async () => {
    const { tx, txid } = minedTx();
    const pos = await withFetch(
      (u) =>
        u.endsWith(`/beef/${txid}`) ? new Response(new Uint8Array(tx.toBEEF())) : new Response('', { status: 404 }),
      () => saved.chain.position(txid),
    );
    expect(pos).toEqual({ height: 975470, index: 3 });
  });

  test('else from JungleBus; unconfirmed is null; "couldn’t check" throws, never null', async () => {
    const txid = 'cd'.repeat(32);
    const at = (answer) => withFetch(answer, () => saved.chain.position(txid));
    const none = new Response('', { status: 404 });
    const jb =
      (body, beef = () => new Response('', { status: 404 })) =>
      (u) =>
        u.includes('junglebus') ? new Response(JSON.stringify(body)) : beef();
    expect(await at(jb({ id: txid, block_height: 975470, block_index: 1 }))).toEqual({ height: 975470, index: 1 });
    // Known and not mined: unconfirmed.
    expect(await at(jb({ id: txid, block_height: 0 }))).toBeNull();
    // A source that fails, with no block from the other: not "unconfirmed".
    await expect(at(jb({ id: txid, block_height: 0 }, () => new Response('', { status: 500 })))).rejects.toThrow();
    await expect(at((u) => (u.includes('junglebus') ? new Response('', { status: 502 }) : none))).rejects.toThrow();
    await expect(at(jb({ id: 'ef'.repeat(32), block_height: 9 }))).rejects.toThrow();
    // No source knows it.
    await expect(at(() => new Response('', { status: 404 }))).rejects.toThrow();
    await expect(
      at(() => {
        throw new Error('offline');
      }),
    ).rejects.toThrow();
    // A block from one source is enough, whatever the other does.
    expect(await at(jb({ id: txid, block_height: 7 }, () => new Response('', { status: 500 })))).toEqual({
      height: 7,
      index: null,
    });
  });
});

describe('contract identity is the code, not the words (b-Aware row 352, UID 630)', () => {
  const edit = (over) => ({ contract: { ...listing(ann).contract, ...over } });
  // Signed before the tests, not inside one: signing is most of its work.
  let signedOriginal;
  const signedCopies = [];
  beforeAll(async () => {
    signedOriginal = await signAs(ann, listing(ann));
    for (const over of [{ name: 'NDA 2' }, { version: '2' }, { summary: 'Same thing, other words' }])
      signedCopies.push(await signAs(mallory, listing(mallory, 5, edit(over))));
  });

  test('a description-only change is the same contract: the later copy is refused (409)', async () => {
    expect((await publish(await signAs(ann, listing(ann))))[0]).toBe(200);
    const [status] = await publish(await signAs(mallory, listing(mallory, 5, { description: 'A plain NDA.' })));
    expect(status).toBe(409);
    expect(table).toHaveLength(1);
  });

  test('a name, version or summary change is the same contract too', async () => {
    expect((await publish(signedOriginal))[0]).toBe(200);
    for (const copy of signedCopies) expect((await publish(copy))[0]).toBe(409);
    expect(table).toHaveLength(1);
  });

  test('a signed clone of an unsigned original is refused; the original address may re-publish signed', async () => {
    const [, , first] = await publish(listing(ann, 0));
    expect((await publish(await signAs(mallory, listing(mallory, 0, { description: 'x' }))))[0]).toBe(409);
    expect((await publish(await signAs(ann, listing(ann, 0))))[0]).toBe(200);
    expect(await served()).toContain(first.outpoint);
  });

  test('the identity is key-order independent and leaves out the free text', () => {
    const a = listing(ann).contract;
    const b = { source: a.source, network: a.network, format: a.format, name: 'z', version: '9', summary: 'z' };
    expect(C.contractId({ contract: a, description: 'x' })).toBe(C.contractId({ contract: b, description: 'y' }));
  });
});

describe('review of row 352, F1: a paid copy that only rewrites text around the same code (shared fixtures)', () => {
  for (const [what, original, copy] of F.sameCode)
    test(`signed paid copy, ${what}: refused (409); the author may re-publish it`, async () => {
      const [first, , anns] = await publish(await signAs(ann, listing(ann, 5, { contract: original })));
      expect(first).toBe(200);
      // Renamed too, so only the code can find the original.
      const renamed = { ...copy, name: 'Escrow (copy)' };
      const [status, out] = await publish(await signAs(mallory, listing(mallory, 5, { contract: renamed })));
      expect([status, out.error]).toEqual([
        409,
        'Someone listed this text moments before you. Try again in a few minutes, once your contract has confirmed.',
      ]);
      expect((await publish(await signAs(ann, listing(ann, 7, { contract: renamed }))))[0]).toBe(200);
      expect(await served()).toContain(anns.outpoint);
    });

  for (const [what, original, other] of F.differentCode)
    test(`${what}: a different contract, listed`, async () => {
      expect((await publish(await signAs(ann, listing(ann, 5, { contract: original }))))[0]).toBe(200);
      expect((await publish(await signAs(mallory, listing(mallory, 5, { contract: other }))))[0]).toBe(200);
    });

  for (const [what, d] of F.paidNoCode)
    test(`a paid listing with ${what} is refused (400)`, async () => {
      const [status, out] = await publish(await signAs(ann, listing(ann, 5, { contract: d })));
      expect(status).toBe(400);
      expect(out.error).toBe(C.codeProblem(d));
      expect(table).toHaveLength(0);
    });

  test('a paid listing with a source, alone or with its own code hash, is listed; a free one needs no code', async () => {
    for (const [, d] of F.paidWithCode)
      expect((await publish(await signAs(ann, listing(ann, 5, { contract: d }))))[0]).toBe(200);
    expect((await publish(listing(ann, 0, { contract: F.freeTipJar })))[0]).toBe(200);
  });
});

describe('final review of row 352, F2: a code hash alone squats nothing', () => {
  const real = F.descriptor({ source: F.SRC, codeHash: F.HASH });

  test("a paid listing of someone's code hash without its source is refused; with another source too", async () => {
    for (const squat of [F.descriptor({ codeHash: F.HASH }), F.descriptor({ codeHash: F.HASH, source: 'junk' })]) {
      const [status, out] = await publish(await signAs(mallory, listing(mallory, 5, { contract: squat })));
      expect(status).toBe(400);
      expect(out.error).toBe(C.codeProblem(squat));
    }
    expect(table).toHaveLength(0);
  });

  test("an earlier free listing carrying the victim's code hash (no source, or another one) doesn't block them", async () => {
    const [a, , bare] = await publish(listing(mallory, 0, { contract: F.descriptor({ codeHash: F.HASH }) }), {
      height: 90,
      index: 0,
    });
    const other = F.descriptor({ codeHash: F.HASH, source: 'junk', name: 'Junk' });
    const [b, , junk] = await publish(listing(mallory, 0, { contract: other }), { height: 91, index: 0 });
    expect([a, b]).toEqual([200, 200]);
    const [status, , anns] = await publish(await signAs(ann, listing(ann, 5, { contract: real })), {
      height: 100,
      index: 0,
    });
    expect(status).toBe(200);
    expect((await served()).sort()).toEqual([bare.outpoint, junk.outpoint, anns.outpoint].sort());
    expect(await getOne(anns.outpoint)).toBe(200);
  });

  test('an older paid row carrying only the code hash is not served and blocks nothing', async () => {
    const squat = oldRow(await signAs(mallory, listing(mallory, 5, { contract: F.descriptor({ codeHash: F.HASH }) })));
    const [status, , anns] = await publish(await signAs(ann, listing(ann, 5, { contract: real })));
    expect(status).toBe(200);
    expect(await served()).toEqual([anns.outpoint]);
    expect(await getOne(squat.outpoint)).toBe(404);
  });

  test('an exact copy of the code, renamed, is still caught (409)', async () => {
    expect((await publish(await signAs(ann, listing(ann, 5, { contract: real }))))[0]).toBe(200);
    const copy = { ...real, name: 'Totally different' };
    expect((await publish(await signAs(mallory, listing(mallory, 5, { contract: copy }))))[0]).toBe(409);
  });
});

describe('final review of row 352, F1: one stored form, looked up in that form', () => {
  for (const [what, original, copy] of F.sameCodeUnnormalised)
    test(`a listing whose ${what} is refused (400, update and publish again)`, async () => {
      expect((await publish(await signAs(ann, listing(ann, 5, { contract: original }))))[0]).toBe(200);
      for (const [who, by] of [
        [ann, 'its author'],
        [mallory, 'a copier'],
      ]) {
        const [status, out] = await publish(await signAs(who, listing(who, 5, { contract: copy })));
        expect([by, status]).toEqual([by, 400]);
        // A paid upper-case hash also isn't its source's sha256 (lower-case hex): either refusal is plain and final.
        expect([C.formProblem(copy), C.codeProblem(copy)]).toContain(out.error);
        expect(out.error).toBeTruthy();
      }
      expect(table).toHaveLength(1);
    });

  test('free listings must be in the stored form too', async () => {
    const [status] = await publish(listing(ann, 0, { contract: F.descriptor({ source: `${F.SRC}\n` }) }));
    expect(status).toBe(400);
  });

  test('the lookup asks for the normalised source only', async () => {
    // A row listed before the form check, stored with a trailing newline.
    oldRow(await signAs(ann, listing(ann, 5, { contract: F.descriptor({ source: `${F.SRC}\r\n` }) })));
    queries.length = 0;
    await served();
    const asked = queries.filter((q) => q.startsWith('source:'));
    expect(asked).toEqual([`source:in.("${F.SRC}")`]);
  });
});

describe('round 4 of the row 352 review, F1: a refused older row still holds its contract', () => {
  test("Ann's older paid row with a file-style code hash is not beaten by a renamed clone; her correct re-list is served", async () => {
    // Ann listed at height 100 before the code-hash check, with sha256sum's hash (it covers the trailing newline).
    const fileHash = createHash('sha256').update(`${F.SRC}\n`).digest('hex');
    const annsOld = oldRow(
      await signAs(ann, listing(ann, 5, { contract: F.descriptor({ source: F.SRC, codeHash: fileHash }) })),
      { height: 100, index: 0 },
    );
    // Mallory's renamed clone at 200 is refused ...
    const clone = F.descriptor({ source: F.SRC, name: 'Escrow Pro' });
    expect(
      (await publish(await signAs(mallory, listing(mallory, 5, { contract: clone })), { height: 200, index: 0 }))[0],
    ).toBe(409);
    // ... and Ann's correct re-list at 300 is listed and served; her old row isn't (it can't be bought), and says why.
    const fixed = F.descriptor({ source: F.SRC, codeHash: F.HASH });
    const [status, , anns] = await publish(await signAs(ann, listing(ann, 5, { contract: fixed })), {
      height: 300,
      index: 0,
    });
    expect(status).toBe(200);
    expect(await served()).toEqual([anns.outpoint]);
    const [code, out] = await getOneFull(annsOld.outpoint);
    expect(code).toBe(404);
    expect(out.reason).toBe(C.CODE_HASH_RULE);
    expect(out.error).toBe(`This contract isn’t listed: ${C.CODE_HASH_RULE}`);
  });

  test('a clone already in the table after the refused original is not served, and says which listing comes first', async () => {
    const fileHash = createHash('sha256').update(`${F.SRC}\n`).digest('hex');
    const annsOld = oldRow(
      await signAs(ann, listing(ann, 5, { contract: F.descriptor({ source: F.SRC, codeHash: fileHash }) })),
      { height: 100, index: 0 },
    );
    const mals = oldRow(
      await signAs(mallory, listing(mallory, 5, { contract: F.descriptor({ source: F.SRC, name: 'X' }) })),
      {
        height: 200,
        index: 0,
      },
    );
    expect(await served()).toEqual([]);
    const [code, out] = await getOneFull(mals.outpoint);
    expect(code).toBe(404);
    expect(out.reason).toBe(`An earlier listing of this contract by another author comes first (${annsOld.outpoint})`);
  });
});

describe('round 4 of the row 352 review, F3: lookalike characters are refused, never rewritten', () => {
  for (const [what, source] of F.lookalikeSources)
    test(`a listing whose source has ${what} is refused (400), paid or free`, async () => {
      for (const env of [
        await signAs(ann, listing(ann, 5, { contract: F.descriptor({ source }) })),
        listing(ann, 0, { contract: F.descriptor({ source }) }),
      ]) {
        const [status, out] = await publish(env);
        expect([status, out.error]).toEqual([400, C.LOOKALIKE]);
      }
      expect(C.normaliseSource(source)).toBe(source);
      expect(table).toHaveLength(0);
    });

  test('a code hash of the file with its trailing newline is refused, saying what the hash covers', async () => {
    const fileHash = createHash('sha256').update(`${F.SRC}\n`).digest('hex');
    const [status, out] = await publish(
      await signAs(ann, listing(ann, 5, { contract: F.descriptor({ source: F.SRC, codeHash: fileHash }) })),
    );
    expect([status, out.error]).toEqual([400, C.CODE_HASH_RULE]);
    expect(out.error).toContain('no blank lines or newline at the end');
  });
});

describe('b-Aware 8 Dec 2026: a copy counts as paid only for a standard payment, one copy per payment', () => {
  const buyer = PrivateKey.fromRandom();
  /** A buyer's mint of the listed contract: `copiesIn` copies, then `payment` (a locking script) paying `sats`. */
  const buy = (env, payment, { copiesIn = 1, sats = 20_000_000 } = {}) => {
    const tx = new Transaction();
    for (let i = 0; i < copiesIn; i++)
      tx.addOutput({ lockingScript: inscribed(JSON.stringify(env), buyer.toAddress()), satoshis: 1 });
    tx.addOutput({ lockingScript: payment, satoshis: sats });
    const txid = tx.id('hex');
    txs.set(txid, tx);
    return txid;
  };
  const claim = (outpoint) => call({ method: 'POST', body: { action: 'claim', ...proof('unlock', outpoint, buyer) } });
  let rate;
  beforeAll(() => {
    rate = K.chain.bsvUsd;
    K.chain.bsvUsd = async () => 50; // $5 → 10,000,000 sats; 85% of that is enough
  });
  afterAll(() => {
    K.chain.bsvUsd = rate;
  });
  const listed = async () => {
    const env = await signAs(ann, listing(ann));
    expect((await publish(env))[0]).toBe(200);
    return env;
  };

  test("a P2PKH to the author inside a branch that never runs doesn't pay for a copy", async () => {
    const env = await listed();
    const hidden = new LockingScript([
      { op: OP.OP_FALSE },
      { op: OP.OP_IF },
      ...new P2PKH().lock(ann.address).chunks,
      { op: OP.OP_ENDIF },
      { op: OP.OP_TRUE },
    ]);
    const txid = buy(env, hidden);
    expect(K.paidTo(txs.get(txid), ann.address)).toBe(0);
    expect(await claim(`${txid}_0`)).toEqual([402, { error: 'This copy wasn’t paid for' }]);
    // A P2PKH with anything after it isn't the author's payment either.
    const tail = new LockingScript([...new P2PKH().lock(ann.address).chunks, { op: OP.OP_TRUE }, { op: OP.OP_DROP }]);
    expect((await claim(`${buy(env, tail)}_0`))[0]).toBe(402);
    expect(copies).toHaveLength(0);
  });

  test('a standard P2PKH to the author pays for the copy', async () => {
    const env = await listed();
    const txid = buy(env, new P2PKH().lock(ann.address));
    expect(await claim(`${txid}_0`)).toEqual([200, { ok: true, contract: table[0].origin, original: false }]);
    expect(copies).toEqual([
      {
        origin: `${txid}_0`,
        contract_origin: table[0].origin,
        owner_address: buyer.toAddress(),
        paid_sats: 20_000_000,
      },
    ]);
    // The same copy asked again is already known.
    expect((await claim(`${txid}_0`))[0]).toBe(200);
    expect(copies).toHaveLength(1);
  });

  test("one payment can't register two copies minted in the same transaction", async () => {
    const env = await listed();
    const txid = buy(env, new P2PKH().lock(ann.address), { copiesIn: 2 });
    expect((await claim(`${txid}_0`))[0]).toBe(200);
    expect(await claim(`${txid}_1`)).toEqual([402, { error: 'This copy wasn’t paid for' }]);
    expect(copies.map((c) => c.origin)).toEqual([`${txid}_0`]);
  });
});

describe('b-Aware 8 Dec 2026: the origin asked for is an outpoint or nothing', () => {
  test('an origin carrying extra query terms is refused before any query is made', async () => {
    const [, , m] = await publish(await signAs(ann, listing(ann)));
    urls.length = 0;
    let asked = 0;
    const before = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      asked++;
      return fakeDb(url, init);
    };
    try {
      for (const bad of [`${m.outpoint}&origin=neq.x`, `${m.outpoint},x`, `${m.outpoint}&limit=1`, 'not-an-outpoint'])
        expect(await getOneFull(encodeURIComponent(bad))).toEqual([400, { error: 'Bad origin' }]);
      expect(asked).toBe(0);
    } finally {
      globalThis.fetch = before;
    }
    // A real origin (either separator, any case) is still served.
    expect(await getOne(m.outpoint)).toBe(200);
    expect(await getOne(m.outpoint.replace('_', '.').toUpperCase())).toBe(200);
  });

  test("a claim whose origin from the indexer isn't an outpoint stops before the copies queries", async () => {
    const [, , m] = await publish(await signAs(ann, listing(ann)));
    const origin = K.chain.origin;
    K.chain.origin = async () => `${m.outpoint}&or=(x)`;
    try {
      expect((await claimOriginal(m))[0]).toBe(503);
    } finally {
      K.chain.origin = origin;
    }
  });
});
