import { describe, expect, test } from 'bun:test';
import { KeyDeriver, P2PKH, PrivateKey, ProtoWallet, Script, Transaction, Utils } from '@bsv/sdk';
import pm from '../lib/paymail.js';
import nameFee from '../lib/nameFee.js';
import ps from '../lib/paymailStore.js';
import { aliasWrites } from './fixtures/aliasWrites.js';

const ENV = { PAYMAIL_DOMAIN: 'pay.test' };

const memStore = () => {
  const aliases = new Map();
  const pays = new Map();
  return {
    aliases,
    pays,
    getAlias: async (a) => aliases.get(a) ?? null,
    getAliasByKey: async (k) =>
      [...aliases.values()].find((r) => r.identity_key === k && (r.kind ?? 'plain') === 'plain') ??
      [...aliases.values()].find((r) => r.identity_key === k) ??
      null,
    appsStore: new Map(),
    getApps: async function (k) {
      return this.appsStore.get(k) ?? [];
    },
    setApps: async function (k, a) {
      this.appsStore.set(k, a);
    },
    listSocial: async (kind) =>
      [...aliases.values()]
        .filter((r) => (r.kind ?? 'plain') === kind)
        .map((r) => ({ alias: r.alias, display_name: r.display_name ?? null })),
    listByKey: async (k) => [...aliases.values()].filter((r) => r.identity_key === k),
    getAliasByKeyKind: async (k, kind) =>
      [...aliases.values()].find((r) => r.identity_key === k && (r.kind ?? 'plain') === kind) ?? null,
    // Test seeding only: the production store has no upsert on names (b-Aware #F-237).
    upsertAlias: async (r) => (aliases.set(r.alias, { ...r }), r),
    ...aliasWrites(aliases, { pays }),
    forwards: new Map(),
    getForward: async function (a) {
      return this.forwards.get(a) ?? null;
    },
    putForward: async function (r) {
      this.forwards.set(r.from_alias, { ...r });
    },
    deleteForward: async function (a) {
      this.forwards.delete(a);
    },
    retargetForwards: async function (from, to) {
      for (const r of this.forwards.values()) if (r.to_alias === from) r.to_alias = to;
    },
    insertPayment: async (r) => void pays.set(r.reference, { created_at: new Date().toISOString(), ...r }),
    getPayment: async (ref) => pays.get(ref) ?? null,
    updatePayment: async (ref, patch) => void Object.assign(pays.get(ref), patch),
    listInbox: async (k) => [...pays.values()].filter((p) => p.identity_key === k && p.status === 'received'),
    listUnseen: async (k) => [...pays.values()].filter((p) => p.identity_key === k && p.status === 'pending' && p.txid),
    listHistory: async function (k) {
      return [...pays.values(), ...this.setAside.values()].filter(
        (p) => p.identity_key === k && ['received', 'collected'].includes(p.status),
      );
    },
    countRecentPayments: async () => 0,
  };
};

const user = () => {
  const priv = PrivateKey.fromRandom();
  const wallet = new ProtoWallet(priv);
  const identityKey = priv.toPublicKey().toString();
  const sign = async (action, fields, timestamp = Date.now()) => {
    const all = { ...fields, identityKey, timestamp: String(timestamp) };
    const { signature } = await wallet.createSignature({
      data: Utils.toArray(pm.signedMessage(action, all), 'utf8'),
      protocolID: pm.SIGN_PROTOCOL,
      keyID: pm.SIGN_KEY_ID,
      counterparty: 'anyone',
    });
    return { identityKey, timestamp, fields, signature: Utils.toHex(signature) };
  };
  return { priv, identityKey, sign };
};

describe('capabilities', () => {
  test('lists the bsvalias BRFCs on the configured domain', () => {
    const c = pm.capabilities(ENV).capabilities;
    expect(c.pki).toBe('https://pay.test/api/paymail/id/{alias}@{domain.tld}');
    for (const k of ['f12f968c92d6', 'a9f510c16bde', '2a40af698840', '5f1323cddf31', '5c55a7fdb7bb', 'ordAddress'])
      expect(c[k]).toContain('{alias}@{domain.tld}');
  });
  test('defaults to bwallet-nine.vercel.app', () => expect(pm.domain({})).toBe('bwallet-nine.vercel.app'));
  test('parseHandle only accepts our domain', () => {
    expect(pm.parseHandle('Alice@pay.test', ENV)).toBe('alice');
    expect(pm.parseHandle('alice@other.test', ENV)).toBeNull();
    expect(pm.parseHandle('-x@pay.test', ENV)).toBeNull();
  });
});

describe('register', () => {
  test('signed registration, then pki / verify / profile / ord', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    const ord = PrivateKey.fromRandom().toAddress();
    const [s, r] = await h.register({}, await u.sign('register', { alias: 'alice', ordAddress: ord, name: 'Alice' }));
    expect(s).toBe(200);
    expect(r.paymail).toBe('alice@pay.test');
    expect((await h.pki({ handle: 'alice@pay.test' }))[1].pubkey).toBe(u.identityKey);
    expect((await h.verify({ handle: 'alice@pay.test', pubkey: u.identityKey }))[1].match).toBe(true);
    expect((await h.verify({ handle: 'alice@pay.test', pubkey: '02' + '1'.repeat(64) }))[1].match).toBe(false);
    expect((await h.profile({ handle: 'alice@pay.test' }))[1].name).toBe('Alice');
    // No picture of her own: the profile points at her generated bAvatar, by identity key.
    expect((await h.profile({ handle: 'alice@pay.test' }))[1].avatar).toBe(
      `https://www.bchatx.com/api/bavatar/${u.identityKey}.png`,
    );
    expect((await h.ord({ handle: 'alice@pay.test' }))[1].address).toBe(ord);
    expect((await h.lookup({ key: u.identityKey }))[1].paymail).toBe('alice@pay.test');
  });

  test('rejects a bad signature, an expired one, and someone else taking the alias', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    const body = await u.sign('register', { alias: 'bob' });
    expect((await h.register({}, { ...body, fields: { alias: 'eve' } }))[0]).toBe(401);
    expect((await h.register({}, await u.sign('register', { alias: 'bob' }, Date.now() - 600_000)))[0]).toBe(401);
    expect((await h.register({}, body))[0]).toBe(200);
    const v = user();
    expect((await h.register({}, await v.sign('register', { alias: 'bob' })))[0]).toBe(409);
    expect((await h.register({}, await v.sign('register', { alias: 'admin' })))[0]).toBe(400);
  });

  test('social names (b0asex.x, theirname.gmail) need bit-sign to confirm the key', async () => {
    const store = memStore();
    const allowed = new Map(); // alias → key bit-sign would confirm
    // Stands in for bit-sign's ticket check: the ticket names the X account it proved.
    const socialCheck = async (alias, social) => (social && allowed.get(alias) === social.ticket ? null : 'no');
    const h = pm.makeHandlers({ store, env: ENV, socialCheck });
    const u = user();
    const v = user();
    expect((await h.register({}, await u.sign('register', { alias: 'b0asex.x' })))[0]).toBe(403);
    allowed.set('b0asex.x', 'ticket-b0asex');
    const social = { ticket: 'ticket-b0asex', secret: 's' };
    expect(
      (
        await h.register(
          {},
          { ...(await v.sign('register', { alias: 'b0asex.x' })), social: { ticket: 'other', secret: 's' } },
        )
      )[0],
    ).toBe(403);
    const [s, r] = await h.register({}, { ...(await u.sign('register', { alias: 'b0asex.x' })), social });
    expect(s).toBe(200);
    expect(r.paymail).toBe('b0asex.x@pay.test');
    expect((await h.pki({ handle: 'B0aseX.X@pay.test' }))[1].pubkey).toBe(u.identityKey);
    // Plain names never call bit-sign; a lookalike plain name stays separate.
    expect((await h.register({}, await v.sign('register', { alias: 'b0asex' })))[0]).toBe(200);
    // A wallet with a plain name keeps it when it adds its verified X name.
    const w = user();
    expect((await h.register({}, await w.sign('register', { alias: 'wplain' })))[0]).toBe(200);
    allowed.set('w-xy.x', 'ticket-w');
    expect(
      (
        await h.register(
          {},
          { ...(await w.sign('register', { alias: 'w-xy.x' })), social: { ticket: 'ticket-w', secret: 's' } },
        )
      )[0],
    ).toBe(200);
    expect(store.aliases.has('wplain')).toBe(true);
    expect(store.aliases.get('w-xy.x').kind).toBe('x');
    // Its owner can update the profile (e.g. publish a photo) without a fresh X sign-in; the name is kept.
    expect(
      (await h.register({}, await w.sign('register', { alias: 'w-xy.x', avatar: 'https://img.test/a.png' })))[0],
    ).toBe(200);
    expect(store.aliases.get('w-xy.x').avatar).toBe('https://img.test/a.png');
    // Nobody else can, without proof.
    expect((await h.register({}, await v.sign('register', { alias: 'w-xy.x' })))[0]).toBe(403);
    // The wallet already had a plain name it chose, so that stays its main name; the X name also receives.
    expect((await h.lookup({ key: w.identityKey }))[1].alias).toBe('wplain');
    // Market › Social: every kind of name, tagged with its kind.
    const people = (await h.social({ provider: 'all' }))[1].accounts;
    expect(people.find((a) => a.alias === 'w-xy.x')?.kind).toBe('x');
    expect(people.find((a) => a.alias === 'wplain')?.kind).toBe('plain');
    expect((await h.social({ provider: 'x' }))[1].accounts.every((a) => a.kind === 'x')).toBe(true);
    // Both names are listed, so neither receives invisibly.
    expect((await h.lookup({ key: w.identityKey }))[1].names).toEqual([
      { paymail: 'wplain@pay.test', kind: 'plain', main: true },
      { paymail: 'w-xy.x@pay.test', kind: 'x', main: false },
    ]);
    // Users choose their handle (owner, 9 Oct 2026): a plain rename keeps the X name receiving.
    expect((await h.register({}, await w.sign('register', { alias: 'wother' })))[0]).toBe(200);
    expect(store.aliases.has('wother')).toBe(true);
    expect(store.aliases.has('wplain')).toBe(false);
    expect(store.aliases.get('w-xy.x').kind).toBe('x');
    // A wallet with only a verified X name can still choose a plain handle.
    const x = user();
    allowed.set('xonly.x', 'ticket-x');
    expect(
      (
        await h.register(
          {},
          { ...(await x.sign('register', { alias: 'xonly.x' })), social: { ticket: 'ticket-x', secret: 's' } },
        )
      )[0],
    ).toBe(200);
    expect((await h.register({}, await x.sign('register', { alias: 'chosen' })))[0]).toBe(200);
    expect((await h.lookup({ key: x.identityKey }))[1].alias).toBe('chosen');
    expect((await h.pki({ handle: 'xonly.x@pay.test' }))[1].pubkey).toBe(x.identityKey);
    // Owner, 28 Oct 2026 (provable names): .gmail names are issued again, with a Google sign-in for that address.
    allowed.set('someone.gmail', 'ticket-g');
    expect((await h.register({}, await v.sign('register', { alias: 'someone.gmail' })))[0]).toBe(403);
    expect(
      (
        await h.register(
          {},
          { ...(await x.sign('register', { alias: 'someone.gmail' })), social: { ticket: 'ticket-g', secret: 's' } },
        )
      )[0],
    ).toBe(200);
    // Apps › Add app: signed save and load, https only.
    const apps = JSON.stringify([{ url: 'https://zanaadu.com', name: 'Zanaadu' }]);
    expect((await h.appsPut({}, await w.sign('apps-put', { apps })))[0]).toBe(200);
    expect((await h.appsGet({}, await w.sign('apps-get', {})))[1].apps).toEqual([
      { url: 'https://zanaadu.com/', name: 'Zanaadu' },
    ]);
    expect(
      (await h.appsPut({}, await w.sign('apps-put', { apps: JSON.stringify([{ url: 'http://x.com' }]) })))[0],
    ).toBe(400);
    // Unlink: only the owner can, and the next name becomes main.
    expect((await h.unlink({}, await v.sign('unlink', { alias: 'w-xy.x' })))[0]).toBe(404);
    expect((await h.unlink({}, await w.sign('unlink', { alias: 'w-xy.x' })))[0]).toBe(200);
    expect(store.aliases.has('w-xy.x')).toBe(false);
    expect((await h.lookup({ key: w.identityKey }))[1].alias).toBe('wother');
    // Once taken, the same X name can't be registered to a second wallet.
    expect((await h.register({}, { ...(await v.sign('register', { alias: 'b0asex.x' })), social }))[0]).toBe(409);
    expect(pm.socialAliasFor('x', 'B0ase_X')).toBe('b0ase-x.x');
    expect(pm.socialAliasFor('google', 'their.name+t@gmail.com')).toBe('theirname.gmail');
    expect(pm.socialAliasFor('google', 'a@corp.com')).toBeNull();
    expect((await h.register({}, await v.sign('register', { alias: 'evil.com' })))[0]).toBe(400);
  });

  test('one alias per identity: re-registering renames', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    await h.register({}, await u.sign('register', { alias: 'one' }));
    await h.register({}, await u.sign('register', { alias: 'two' }));
    expect(store.aliases.has('one')).toBe(false);
    expect(store.aliases.get('two').identity_key).toBe(u.identityKey);
  });
});

describe('receive when our broadcast fails: received only once the network has it (b-Aware 8 Dec 2026)', () => {
  /** A registered carol, a destination, a tx paying it, and handlers whose broadcast always fails. */
  const setup = async (seen) => {
    const store = memStore();
    const told = [];
    const asked = [];
    const h = pm.makeHandlers({
      store,
      env: ENV,
      broadcast: async () => {
        throw new Error('arc 460');
      },
      network: async (txid) => (asked.push(txid), seen === 'all' || seen.has(txid) ? 'seen' : 'missing'),
      notifyPaid: async (p) => (told.push(p), { live: true, push: true }),
    });
    const u = user();
    await h.register({}, await u.sign('register', { alias: 'carol' }));
    const [, dest] = await h.p2pDestination({ handle: 'carol@pay.test' }, { satoshis: 1234 });
    const tx = new Transaction();
    tx.addOutput({ lockingScript: Script.fromHex(dest.outputs[0].script), satoshis: 1234 });
    const body = { hex: tx.toHex(), reference: dest.reference, metadata: { sender: 'bank@pay.test', note: 'hi' } };
    const inbox = async () => (await h.inbox({}, await u.sign('inbox', {})))[1].payments;
    return { store, h, told, asked, u, dest, tx, txid: tx.id('hex'), body, inbox };
  };
  const receive = (h, body) => h.receive({ handle: 'carol@pay.test' }, body);

  test('a transaction the network never got is not received, shown or pushed', async () => {
    const seen = new Set();
    const t = await setup(seen);
    const [s, out] = await receive(t.h, t.body);
    expect(s).toBe(202);
    expect(out.txid).toBe(t.txid);
    expect(t.asked).toEqual([t.txid]);
    const row = t.store.pays.get(t.dest.reference);
    expect(row.status).toBe('pending');
    expect(row.txid).toBe(t.txid);
    expect(row.received_at).toBeUndefined();
    expect(t.told).toEqual([]);
    expect(await t.inbox()).toEqual([]);
    // Another transaction can't take the reference while the first is held.
    const other = new Transaction();
    other.addOutput({ lockingScript: Script.fromHex(t.dest.outputs[0].script), satoshis: 2000 });
    expect((await receive(t.h, { hex: other.toHex(), reference: t.dest.reference }))[0]).toBe(409);
  });

  test('a failed broadcast of a transaction the network already has is received and pushed', async () => {
    const t2 = await setup('all');
    const [s] = await receive(t2.h, t2.body);
    expect(s).toBe(200);
    expect(t2.store.pays.get(t2.dest.reference).status).toBe('received');
    expect(t2.told).toHaveLength(1);
    expect(t2.told[0].satoshis).toBe(1234);
    expect(await t2.inbox()).toHaveLength(1);
  });

  test('held, then the network gets it: a repeat delivery receives and pushes it once', async () => {
    const seen = new Set();
    const t = await setup(seen);
    expect((await receive(t.h, t.body))[0]).toBe(202);
    seen.add(t.txid);
    expect((await receive(t.h, t.body))[0]).toBe(200);
    expect(t.store.pays.get(t.dest.reference).status).toBe('received');
    expect((await receive(t.h, t.body))[1].note).toBe('already received');
    expect(t.told).toHaveLength(1);
  });

  test('held, then the network gets it: the inbox picks it up (no push)', async () => {
    const seen = new Set();
    const t = await setup(seen);
    expect((await receive(t.h, t.body))[0]).toBe(202);
    expect(await t.inbox()).toEqual([]);
    seen.add(t.txid);
    const payments = await t.inbox();
    expect(payments.map((p) => [p.txid, p.status, p.sender, p.note])).toEqual([
      [t.txid, 'received', 'bank@pay.test', 'hi'],
    ]);
    expect(t.told).toEqual([]);
  });
});

// 8 Dec 2026 (RB): the paymail route posts with arcSubmit, as Store claims do. A receive counts only when ARC's answer
// means the network has it, or networkStatus says 'seen'; ANNOUNCED_TO_NETWORK, a timeout or 'unclear' is held pending
// (promoteSeen picks it up later); REJECTED / DOUBLE_SPEND is refused. Fetch and network are injected: nothing leaves.
describe('receive through arcSubmit: a payment counts only once the network has it', () => {
  /** arcSubmit over a fake ARC: `arc` is the txStatus it answers, or 'timeout' to throw a TimeoutError. */
  const fakeArc = (arc) => {
    const posts = [];
    const f = async (url) => {
      posts.push(url);
      if (arc === 'timeout') throw new DOMException('The operation timed out.', 'TimeoutError');
      return new Response(JSON.stringify({ txStatus: arc }), { status: 200 });
    };
    return { posts, broadcast: ps.arcSubmit({}, f, { waitSeconds: 0, log: () => undefined }) };
  };
  const setup = async (arc, net) => {
    const store = memStore();
    const told = [];
    const asked = [];
    const { posts, broadcast } = fakeArc(arc);
    const h = pm.makeHandlers({
      store,
      env: ENV,
      broadcast,
      network: async (txid) => (asked.push(txid), typeof net === 'function' ? net(txid) : net),
      notifyPaid: async (p) => (told.push(p), { live: true, push: true }),
    });
    const u = user();
    await h.register({}, await u.sign('register', { alias: 'dave' }));
    const [, dest] = await h.p2pDestination({ handle: 'dave@pay.test' }, { satoshis: 4321 });
    const tx = new Transaction();
    tx.addOutput({ lockingScript: Script.fromHex(dest.outputs[0].script), satoshis: 4321 });
    const body = { hex: tx.toHex(), reference: dest.reference };
    const receive = (b = body) => h.receive({ handle: 'dave@pay.test' }, b);
    const inbox = async () => (await h.inbox({}, await u.sign('inbox', {})))[1].payments;
    const row = () => store.pays.get(dest.reference);
    return { h, store, told, asked, posts, dest, tx, txid: tx.id('hex'), receive, inbox, row };
  };

  test('ANNOUNCED_TO_NETWORK with the network "missing" is held pending, not received', async () => {
    const t = await setup('ANNOUNCED_TO_NETWORK', 'missing');
    const [s, out] = await t.receive();
    expect(s).toBe(202);
    expect(out.txid).toBe(t.txid);
    expect(t.posts).toHaveLength(1);
    expect(t.asked).toEqual([t.txid]);
    expect(t.row().status).toBe('pending');
    expect(t.row().txid).toBe(t.txid);
    expect(t.row().received_at).toBeUndefined();
    expect(t.told).toEqual([]);
    expect(await t.inbox()).toEqual([]);
  });

  test('SEEN_ON_NETWORK is received at once, without asking the network', async () => {
    const t = await setup('SEEN_ON_NETWORK', 'missing');
    const [s] = await t.receive();
    expect(s).toBe(200);
    expect(t.asked).toEqual([]);
    expect(t.row().status).toBe('received');
    expect(t.told).toHaveLength(1);
    expect(await t.inbox()).toHaveLength(1);
  });

  test('REJECTED is refused: no payment, no txid kept, the reference stays open', async () => {
    const t = await setup('REJECTED', 'missing');
    const [s, out] = await t.receive();
    expect(s).toBe(400);
    expect(out).toMatchObject({ error: 'transaction-refused', status: 'REJECTED' });
    expect(t.row().status).toBe('pending');
    expect(t.row().txid).toBeFalsy();
    expect(t.told).toEqual([]);
    expect(await t.inbox()).toEqual([]);
  });

  test('DOUBLE_SPEND_ATTEMPTED is refused, and a held txid is let go', async () => {
    const t = await setup('DOUBLE_SPEND_ATTEMPTED', 'missing');
    // Held from an earlier delivery the network didn't have yet.
    await t.store.updatePayment(t.dest.reference, { txid: t.txid });
    const [s, out] = await t.receive();
    expect(s).toBe(400);
    expect(out.error).toBe('transaction-refused');
    expect(t.row().txid).toBeNull();
    expect(t.told).toEqual([]);
  });

  test('REJECTED by ARC but the network already has it: received', async () => {
    const t = await setup('REJECTED', 'seen');
    expect((await t.receive())[0]).toBe(200);
    expect(t.row().status).toBe('received');
  });

  test('a timeout with the network "seen" is received', async () => {
    const t = await setup('timeout', 'seen');
    const [s] = await t.receive();
    expect(s).toBe(200);
    expect(t.asked).toEqual([t.txid]);
    expect(t.row().status).toBe('received');
    expect(t.told).toHaveLength(1);
  });

  test('a timeout with the network "unclear" is held pending, then promoted once the network has it', async () => {
    let net = 'unclear';
    const t = await setup('timeout', () => net);
    const [s] = await t.receive();
    expect(s).toBe(202);
    expect(t.row().status).toBe('pending');
    expect(t.row().txid).toBe(t.txid);
    expect(t.told).toEqual([]);
    expect(await t.inbox()).toEqual([]);
    net = 'seen';
    expect((await t.inbox()).map((p) => [p.txid, p.status])).toEqual([[t.txid, 'received']]);
  });

  test('"out" (ARC holds it, the network has not shown it) is held, never received', async () => {
    const t = await setup('QUEUED', 'out');
    expect((await t.receive())[0]).toBe(202);
    expect(t.row().status).toBe('pending');
    expect(t.told).toEqual([]);
  });
});

describe('P2P receive → inbox → wallet can spend', () => {
  test('end to end with BRC-29 derivation against the anyone key', async () => {
    const store = memStore();
    const broadcasts = [];
    const h = pm.makeHandlers({
      store,
      env: ENV,
      broadcast: async (tx) => (broadcasts.push(tx.id('hex')), { txStatus: 'SEEN_ON_NETWORK', accepted: true }),
    });
    const u = user();
    await h.register({}, await u.sign('register', { alias: 'carol' }));

    const [s, dest] = await h.p2pDestination({ handle: 'carol@pay.test' }, { satoshis: 1234 });
    expect(s).toBe(200);
    expect(dest.outputs).toHaveLength(1);

    // Sender builds a tx paying the destination (no inputs needed for this check).
    const tx = new Transaction();
    tx.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 5 });
    tx.addOutput({ lockingScript: new P2PKH().lock('1BoatSLRHtKNngkdXEeobR76b53LETtpyT'), satoshis: 1 });
    tx.addOutput({ lockingScript: Script.fromHex(dest.outputs[0].script), satoshis: 1234 });

    // Wrong amount is refused.
    const bad = new Transaction();
    bad.addOutput({ lockingScript: Script.fromHex(dest.outputs[0].script), satoshis: 1000 });
    expect((await h.receive({ handle: 'carol@pay.test' }, { hex: bad.toHex(), reference: dest.reference }))[0]).toBe(
      400,
    );

    const [rs, rr] = await h.receive({ handle: 'carol@pay.test' }, { hex: tx.toHex(), reference: dest.reference });
    expect(rs).toBe(200);
    expect(rr.txid).toBe(tx.id('hex'));
    expect(broadcasts).toEqual([tx.id('hex')]);
    // Idempotent re-delivery; a different tx for the same reference is refused.
    expect((await h.receive({ handle: 'carol@pay.test' }, { hex: tx.toHex(), reference: dest.reference }))[0]).toBe(
      200,
    );
    expect((await h.receive({ handle: 'carol@pay.test' }, { hex: bad.toHex(), reference: dest.reference }))[0]).toBe(
      409,
    );

    // Inbox requires the owner's signature.
    expect((await h.inbox({}, await user().sign('inbox', {})))[1].payments).toHaveLength(0);
    const [is, inbox] = await h.inbox({}, await u.sign('inbox', {}));
    expect(is).toBe(200);
    expect(inbox.payments).toHaveLength(1);
    const p = inbox.payments[0];
    expect(p.outputs[0].vout).toBe(2);

    // The wallet derives the matching key: identity priv, counterparty = anyone (BRC-29 wallet payment).
    const child = new KeyDeriver(u.priv).derivePrivateKey(
      pm.BRC29,
      `${p.outputs[0].derivationPrefix} ${p.outputs[0].derivationSuffix}`,
      inbox.senderIdentityKey,
    );
    expect(new P2PKH().lock(child.toAddress()).toHex()).toBe(dest.outputs[0].script);

    const [as, ar] = await h.ack({}, await u.sign('ack', { references: p.reference }));
    expect(as).toBe(200);
    expect(ar.collected).toBe(1);
    expect((await h.inbox({}, await u.sign('inbox', {})))[1].payments).toHaveLength(0);
    // Restore from seed: history still returns the collected payment with its derivation, only to its owner.
    const [hs, hist] = await h.history({}, await u.sign('history', {}));
    expect(hs).toBe(200);
    expect(hist.payments).toHaveLength(1);
    expect(hist.payments[0].status).toBe('collected');
    expect(hist.payments[0].outputs[0].derivationPrefix).toBe(p.outputs[0].derivationPrefix);
    expect((await h.history({}, await user().sign('history', {})))[1].payments).toHaveLength(0);
    expect((await h.history({}, await u.sign('inbox', {})))[0]).toBe(401);
  });

  test('unknown reference / unknown alias', async () => {
    const h = pm.makeHandlers({ store: memStore(), env: ENV });
    expect((await h.p2pDestination({ handle: 'nobody@pay.test' }, { satoshis: 1 }))[0]).toBe(404);
    expect((await h.receive({ handle: 'nobody@pay.test' }, { hex: '00', reference: 'x' }))[0]).toBe(404);
  });
});

describe('multiple domains', () => {
  const MULTI = {
    PAYMAIL_DOMAIN: 'b0ase.com',
    PAYMAIL_DOMAINS: ' bwallet-nine.vercel.app, B0ASE.com ,,old.test',
    PAYMAIL_BASE_URL: 'https://pay.b0ase.com/',
  };

  test('primary first, de-duplicated, lower-cased', () => {
    expect(pm.domains(MULTI)).toEqual(['b0ase.com', 'bwallet-nine.vercel.app', 'old.test']);
    expect(pm.domain(MULTI)).toBe('b0ase.com');
    expect(pm.domain({ PAYMAIL_DOMAINS: 'a.test,b.test' })).toBe('a.test');
  });

  test('capabilities use PAYMAIL_BASE_URL, not the paymail domain', () => {
    const c = pm.capabilities(MULTI).capabilities;
    for (const v of Object.values(c)) expect(v.startsWith('https://pay.b0ase.com/api/paymail/')).toBe(true);
    expect(pm.baseUrl({ PAYMAIL_DOMAIN: 'b0ase.com' })).toBe('https://b0ase.com');
  });

  test('parseHandle accepts every listed domain only', () => {
    expect(pm.parseHandle('alice@b0ase.com', MULTI)).toBe('alice');
    expect(pm.parseHandle('alice@bwallet-nine.vercel.app', MULTI)).toBe('alice');
    expect(pm.parseHandle('alice@old.test', MULTI)).toBe('alice');
    expect(pm.parseHandle('alice@pay.b0ase.com', MULTI)).toBeNull();
  });

  test('one alias resolves to the same record on every domain; register uses the primary', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: MULTI });
    const u = user();
    const [, r] = await h.register({}, await u.sign('register', { alias: 'alice' }));
    expect(r.paymail).toBe('alice@b0ase.com');
    for (const d of ['b0ase.com', 'bwallet-nine.vercel.app', 'old.test']) {
      const [s, pki] = await h.pki({ handle: `alice@${d}` });
      expect(s).toBe(200);
      expect(pki.pubkey).toBe(u.identityKey);
      expect(pki.handle).toBe(`alice@${d}`);
      expect((await h.verify({ handle: `alice@${d}`, pubkey: u.identityKey }))[1].match).toBe(true);
    }
    expect((await h.pki({ handle: 'alice@elsewhere.test' }))[0]).toBe(404);
    expect((await h.lookup({ key: u.identityKey }))[1].paymail).toBe('alice@b0ase.com');
  });

  test('aliases are unique across domains', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: MULTI });
    expect((await h.register({}, await user().sign('register', { alias: 'bob' })))[0]).toBe(200);
    // Same alias under an old domain's env is still the same record → taken.
    const old = pm.makeHandlers({ store, env: { PAYMAIL_DOMAIN: 'old.test', PAYMAIL_DOMAINS: 'b0ase.com' } });
    expect((await old.register({}, await user().sign('register', { alias: 'bob' })))[0]).toBe(409);
  });

  test('P2P destination works through an old domain', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: MULTI });
    await h.register({}, await user().sign('register', { alias: 'carol' }));
    const [s, out] = await h.p2pDestination({ handle: 'carol@bwallet-nine.vercel.app' }, { satoshis: 1000 });
    expect(s).toBe(200);
    expect(store.pays.get(out.reference).alias).toBe('carol');
  });
});

describe('production config: bwallet.space primary, b0ase.com legacy', () => {
  const PROD = {
    PAYMAIL_DOMAIN: 'bwallet.space',
    PAYMAIL_DOMAINS: 'b0ase.com',
    PAYMAIL_BASE_URL: 'https://pay.bwallet.space',
  };

  test('domains, base URL and capabilities', () => {
    expect(pm.domains(PROD)).toEqual(['bwallet.space', 'b0ase.com']);
    expect(pm.domain(PROD)).toBe('bwallet.space');
    expect(pm.baseUrl(PROD)).toBe('https://pay.bwallet.space');
    for (const v of Object.values(pm.capabilities(PROD).capabilities)) {
      expect(v.startsWith('https://pay.bwallet.space/api/paymail/')).toBe(true);
    }
  });

  test('new names register on bwallet.space; legacy b0ase.com addresses still resolve', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: PROD });
    const u = user();
    const [, r] = await h.register({}, await u.sign('register', { alias: 'dave' }));
    expect(r.paymail).toBe('dave@bwallet.space');
    for (const d of ['bwallet.space', 'b0ase.com']) {
      const [s, pki] = await h.pki({ handle: `dave@${d}` });
      expect(s).toBe(200);
      expect(pki.handle).toBe(`dave@${d}`);
    }
    expect(pm.parseHandle('dave@pay.bwallet.space', PROD)).toBeNull();
    expect((await h.lookup({ key: u.identityKey }))[1].paymail).toBe('dave@bwallet.space');
  });

  test('a name claimed under b0ase.com stays the same record on bwallet.space', async () => {
    const store = memStore();
    const old = pm.makeHandlers({ store, env: { PAYMAIL_DOMAIN: 'b0ase.com' } });
    const u = user();
    await old.register({}, await u.sign('register', { alias: 'erin' }));
    const h = pm.makeHandlers({ store, env: PROD });
    expect((await h.pki({ handle: 'erin@bwallet.space' }))[1].pubkey).toBe(u.identityKey);
    const [s] = await h.p2pDestination({ handle: 'erin@b0ase.com' }, { satoshis: 1000 });
    expect(s).toBe(200);
    expect((await h.register({}, await user().sign('register', { alias: 'erin' })))[0]).toBe(409);
  });
});

describe('delete (account deletion)', () => {
  test('a signed delete removes the alias and its inbox; others are untouched', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    const v = user();
    await h.register({}, await u.sign('register', { alias: 'gone' }));
    await h.register({}, await v.sign('register', { alias: 'stays' }));
    store.pays.set('r1', { reference: 'r1', identity_key: u.identityKey, alias: 'gone', status: 'collected' });
    expect((await h.delete({}, await u.sign('delete', { confirm: 'nope' })))[0]).toBe(400);
    const [s, r] = await h.delete({}, await u.sign('delete', { confirm: 'DELETE' }));
    expect(s).toBe(200);
    expect(r).toMatchObject({ deleted: true, alias: 'gone', aliases: 1, payments: 1 });
    expect(store.aliases.has('gone')).toBe(false);
    expect(store.aliases.has('stays')).toBe(true);
    expect((await h.pki({ handle: 'gone@pay.test' }))[0]).toBe(404);
  });

  const ref = (i) => i.toString(16).padStart(32, '0');
  /** What the wallet sends for "delete anyway", from a payments_waiting answer. */
  const agree = (r) => `${r.satoshis};${r.references.join(',')}`;
  /** A wallet named `ann` with these payment records. `net`: what the network says about a txid. */
  const withPayments = async (rows, net = 'unclear') => {
    const store = memStore();
    const told = [];
    const asked = [];
    const h = pm.makeHandlers({
      store,
      env: ENV,
      network: async (txid) => (asked.push(txid), typeof net === 'function' ? net(txid) : net),
      notifyPaid: async (p) => void told.push(p),
    });
    const u = user();
    await h.register({}, await u.sign('register', { alias: 'ann' }));
    rows.forEach((r, i) => {
      const base = { reference: ref(i), identity_key: u.identityKey, alias: 'ann', satoshis: 1000, outputs: [] };
      store.pays.set(ref(i), { ...base, ...r });
    });
    const del = async (extra = {}) => h.delete({}, await u.sign('delete', { confirm: 'DELETE', ...extra }));
    const unlink = async (extra = {}) => h.unlink({}, await u.sign('unlink', { alias: 'ann', ...extra }));
    return { store, h, u, del, unlink, told, asked, row: (i = 0) => store.pays.get(ref(i)) };
  };
  const RECEIVED = { status: 'received', txid: 'aa'.repeat(32) };
  const HELD = { status: 'pending', txid: 'bb'.repeat(32) };
  const OPEN = { status: 'pending', txid: null };

  test('deleting or unlinking stops while a payment waits to be collected: a code, the count, the total, the list', async () => {
    const t = await withPayments([RECEIVED, { ...RECEIVED, satoshis: 500 }, { status: 'collected' }, HELD, OPEN]);
    for (const [go, what] of [
      [t.del, 'this wallet'],
      [t.unlink, 'this name'],
    ]) {
      const [s, r] = await go();
      expect(s).toBe(409);
      expect(r).toEqual({
        code: 'payments_waiting',
        waiting: 2,
        satoshis: 1500,
        references: [ref(0), ref(1)],
        error: `2 payments are still waiting for ${what}, so nothing was deleted here. Keep the wallet open for a few minutes to receive them, then try again.`,
      });
    }
    expect(t.store.aliases.has('ann')).toBe(true);
    expect(t.store.pays.size).toBe(5);
    expect(t.store.setAside.size).toBe(0);
    const one = await withPayments([RECEIVED]);
    expect((await one.del())[1].error).toStartWith('1 payment is still waiting for this wallet, so');
  });

  test('nothing else of the wallet goes when the delete is refused', async () => {
    const t = await withPayments([RECEIVED]);
    const gone = [];
    t.store.deleteBindingsByKey = async () => gone.push('bindings');
    t.store.deleteBphone = async () => gone.push('bphone');
    t.store.deleteBinding = async () => gone.push('binding');
    expect([(await t.del())[0], (await t.unlink())[0]]).toEqual([409, 409]);
    expect(gone).toEqual([]);
  });

  test('what isn’t settled never stops it, and is set aside', async () => {
    for (const net of ['missing', 'out', 'unclear']) {
      for (const go of ['del', 'unlink']) {
        const t = await withPayments([HELD, OPEN, { status: 'collected' }], net);
        expect((await t[go]())[0]).toBe(200);
        expect([...t.store.setAside.keys()]).toEqual([ref(0), ref(1), ref(2)]);
        expect(t.told).toEqual([]);
      }
    }
  });

  test('what was collected is still in the history after the name, or the whole paymail, is gone: only for its owner', async () => {
    for (const go of ['del', 'unlink']) {
      const t = await withPayments([{ status: 'collected', txid: 'cc'.repeat(32) }, OPEN], 'missing');
      const history = async (u) => (await t.h.history({}, await u.sign('history', {})))[1].payments;
      const before = await history(t.u);
      expect(before).toHaveLength(1);
      expect((await t[go]())[0]).toBe(200);
      expect(await history(t.u)).toEqual(before);
      expect(await history(user())).toEqual([]);
      expect((await t.h.inbox({}, await t.u.sign('inbox', {})))[1].payments).toEqual([]); // nothing to collect again
    }
  });

  test('a held delivery the network has by now is received first, with its notice, and so stops it', async () => {
    const t = await withPayments([{ ...HELD, sender_handle: 'bob@pay.test' }, OPEN], 'seen');
    const [s, r] = await t.del();
    expect([s, r.waiting, r.references]).toEqual([409, 1, [ref(0)]]);
    expect(t.row()).toMatchObject({ status: 'received', received_at: expect.any(String) });
    expect(t.told).toEqual([
      { identityKey: t.u.identityKey, aliases: ['ann', 'ann'], satoshis: 1000, sender: 'bob@pay.test' },
    ]);
    expect((await t.h.inbox({}, await t.u.sign('inbox', {})))[1].payments).toHaveLength(1);
    await t.unlink();
    expect(t.told).toHaveLength(1);
  });

  test('if an ordinary delivery receives it first, there is no second notice', async () => {
    const t = await withPayments([HELD], 'seen');
    const receive = t.store.receiveHeld;
    t.store.receiveHeld = async (...args) => {
      t.row().status = 'received';
      return receive(...args);
    };
    expect((await t.del())[0]).toBe(409);
    expect(t.told).toEqual([]);
  });

  test('that look is quick, only at the name in question, and a failure in it changes nothing', async () => {
    const down = await withPayments([HELD], () => {
      throw new Error('offline');
    });
    expect((await down.del())[0]).toBe(200);
    const unlisted = await withPayments([HELD]);
    unlisted.store.listHeld = async () => {
      throw new Error('offline');
    };
    expect((await unlisted.del())[0]).toBe(200);
    const slow = await withPayments([HELD], () => new Promise(() => undefined));
    const before = Date.now();
    expect((await slow.del())[0]).toBe(200);
    expect(Date.now() - before).toBeLessThan(4000);
    const other = await withPayments([HELD, { ...HELD, txid: 'cc'.repeat(32), alias: 'ann-2' }]);
    await other.unlink();
    expect(other.asked).toEqual([HELD.txid]);
  }, 10_000);

  test('delete anyway must name what was shown, inside the signed request', async () => {
    const t = await withPayments([RECEIVED, RECEIVED, HELD]);
    const [, shown] = await t.del();
    const [a, b] = [ref(0), ref(1)];
    const many = Array.from({ length: 501 }, (_, i) => ref(i)).join(',');
    for (const deleteAnyway of [
      'yes',
      '2',
      '2000',
      '2000;',
      `-1;${a},${b}`,
      `02;${a}`,
      '1;x',
      `1;${a},`,
      `9;${many}`,
      `2000|${a},${b}`,
      `1;${a};${b}`,
    ])
      expect([(await t.del({ deleteAnyway }))[0], (await t.unlink({ deleteAnyway }))[0]]).toEqual([400, 400]);
    for (const deleteAnyway of ['', `2000;${a}`, `1999;${a},${b}`, `2000;${a},${ref(2)}`])
      expect([(await t.del({ deleteAnyway }))[0], (await t.unlink({ deleteAnyway }))[0]]).toEqual([409, 409]);
    const signed = await t.u.sign('delete', { confirm: 'DELETE' });
    expect((await t.h.delete({}, { ...signed, deleteAnyway: agree(shown) }))[0]).toBe(409);
    const tampered = await t.u.sign('delete', { confirm: 'DELETE' });
    tampered.fields = { ...tampered.fields, deleteAnyway: agree(shown) };
    expect((await t.h.delete({}, tampered))[0]).toBe(401);
    expect(t.store.pays.size).toBe(3);
    const [s, r] = await t.del({ deleteAnyway: agree(shown) });
    expect([s, r.deleted, r.alias, r.payments]).toEqual([200, true, 'ann', 3]);
    expect(t.store.setAside.size).toBe(3);
    const t2 = await withPayments([RECEIVED]);
    expect((await t2.unlink({ deleteAnyway: agree((await t2.unlink())[1]) }))[0]).toBe(200);
  });

  test('a different payment in its place is asked about again, with the new figures; fewer are fine', async () => {
    const t = await withPayments([RECEIVED, RECEIVED]);
    const [, shown] = await t.del();
    t.row(0).status = 'collected';
    t.store.pays.set(ref(9), { ...t.row(1), reference: ref(9), satoshis: 900_000 });
    const [s, again] = await t.del({ deleteAnyway: agree(shown) });
    expect([s, again.waiting, again.satoshis, again.references]).toEqual([409, 2, 901_000, [ref(1), ref(9)]]);
    t.store.pays.delete(ref(9));
    expect((await t.del({ deleteAnyway: agree(shown) }))[0]).toBe(200);
  });

  test('names with another wallet’s records, and a database without the function, answer clearly', async () => {
    const t = await withPayments([]);
    for (const [reason, status, code] of [
      ['blocked', 409, 'name_blocked'],
      ['unavailable', 503, 'delete_unavailable'],
    ]) {
      t.store.deleteNames = async () => ({ deleted: false, reason });
      for (const go of [t.del, t.unlink]) {
        const [s, r] = await go();
        expect([s, r.code]).toEqual([status, code]);
      }
    }
  });

  test('refuses a delete signed by another key', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    const v = user();
    await h.register({}, await u.sign('register', { alias: 'mine' }));
    const forged = { ...(await v.sign('delete', { confirm: 'DELETE' })), identityKey: u.identityKey };
    expect((await h.delete({}, forged))[0]).toBe(401);
    expect(store.aliases.has('mine')).toBe(true);
  });
});

describe('reserved names (owner, 9 Oct 2026)', () => {
  test('company and product names refuse, with or without a social suffix', () => {
    for (const a of [
      'bcorp',
      'bcorp.x',
      'bcorp.gmail',
      'bwallet',
      'bwalletx.x',
      'bchatx',
      'npg.x',
      'admin.gmail',
      'satoshi.x',
      'bsv',
      'craigwright.x',
    ])
      expect(pm.validAlias(a)).toBe('That alias is reserved');
  });
  test('ordinary names, including look-alikes, still pass', () => {
    for (const a of ['b0asex.x', 'alice', 'bcorpfan', 'theirname.gmail', 'craig.x'])
      expect(pm.validAlias(a)).toBeNull();
  });
});

describe('example names shown in our ads (owner, 10 Dec 2026)', () => {
  test('sam, you and yourname are refused plain and as a .x / .gmail social base', () => {
    for (const n of ['sam', 'you', 'yourname'])
      for (const a of [n, `${n}.x`, `${n}.gmail`]) expect([a, pm.validAlias(a)]).toEqual([a, 'That alias is reserved']);
  });
  test('longer names that contain them still pass', () => {
    for (const a of ['samantha', 'youngsam', 'yournames']) expect([a, pm.validAlias(a)]).toEqual([a, null]);
  });
});

describe('identity providers and big platforms (owner, 28 Oct 2026)', () => {
  const PROVIDERS =
    'gmail google x twitter github gitlab bitbucket linkedin reddit facebook meta instagram threads tiktok youtube discord telegram whatsapp signal bluesky nostr apple icloud microsoft outlook hotmail live yahoo proton protonmail ebay paypal amazon stripe coinbase binance metamask phantom handcash twetch treechat relayx yours centbee simply-cash'.split(
      ' ',
    );
  test('each provider name is refused plain and as a .x / .gmail social base', () => {
    for (const n of PROVIDERS)
      for (const a of [n, `${n}.x`, `${n}.gmail`]) expect([a, pm.validAlias(a)]).toEqual([a, 'That alias is reserved']);
  });
  test('look-alikes and ordinary social names still pass', () => {
    for (const a of ['githubber', 'mylinkedin.x', 'alive', 'alice.gmail', 'b0ase.x'])
      expect(pm.validAlias(a)).toBeNull();
  });
  test('b is held for The Bitcoin Corporation: refused for a random key, allowed for BCORP_KEY', async () => {
    const bcorp = user();
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV, reservedOwners: { ...pm.RESERVED_OWNERS, b: bcorp.identityKey } });
    expect(pm.RESERVED_OWNERS.b).toBe(pm.RESERVED_OWNERS.bcorp);
    const other = user();
    expect((await h.available({ alias: 'b', key: other.identityKey }))[1].reason).toBe('reserved');
    expect((await h.register({}, await other.sign('register', { alias: 'b' })))[1].error).toBe(
      'That alias is reserved',
    );
    expect((await h.available({ alias: 'b', key: bcorp.identityKey }))[1].available).toBe(true);
    const [s] = await h.register({}, await bcorp.sign('register', { alias: 'b' }));
    expect(s).toBe(200);
    expect(store.aliases.get('b').identity_key).toBe(bcorp.identityKey);
  });
  test('existing records are untouched: a name already held keeps resolving', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    store.aliases.set('github', { alias: 'github', identity_key: u.identityKey, created_at: new Date().toISOString() });
    const [s, r] = await h.pki({ handle: 'github@pay.test' });
    expect(s).toBe(200);
    expect(r.pubkey).toBe(u.identityKey);
  });
});

describe("everything after a dot is the system's", () => {
  test('people can never claim .agent, .bot or any other dotted name', () => {
    for (const a of [
      'vexvoid.agent',
      'VexVoid.AGENT',
      'someone.bot',
      'alex.1111',
      'shop.com',
      'vexvoid\u2024agent',
      'vexvoid\uFF0Eagent',
      'vex\u200Bvoid.agent',
      'vexvoid\u3002bot',
    ])
      expect(pm.validAlias(a)).toBe(pm.dotRefusal(a) || 'expected a refusal');
  });
  test('the ticket-gated social names still pass the dot rule', () => {
    for (const a of ['b0asex.x', 'theirname.gmail']) expect(pm.dotRefusal(a)).toBeNull();
    expect(pm.SYSTEM_TLDS).toEqual(expect.arrayContaining(['agent', 'bot', 'x', 'gmail']));
  });
  test('plain names are untouched', () => {
    for (const a of ['vexvoid', 'vexvoid-agent', 'bot']) expect(pm.dotRefusal(a)).toBeNull();
  });
});

describe('renamed handles keep receiving', () => {
  test('a bit-sign handle on the same account is NOT served as another name (boase@ -> b0asex@, 28 Oct 2026)', async () => {
    const store = memStore();
    const h0 = pm.makeHandlers({ store, env: ENV });
    const u = user();
    expect((await h0.register({}, await u.sign('register', { alias: 'newname' })))[0]).toBe(200);
    // Even if a caller still passes the old bit-sign lookup, it is never consulted.
    const h = pm.makeHandlers({ store, env: ENV, renamed: async (a) => (a === 'oldname' ? 'newname' : null) });
    for (const fn of ['pki', 'profile', 'p2pDestination', 'ord'])
      expect((await h[fn]({ handle: 'oldname@pay.test' }, { satoshis: 1000 }))[0]).toBe(404);
    const [s, r] = await h.pki({ handle: 'newname@pay.test' });
    expect(s).toBe(200);
    expect(r.forward).toBeUndefined();
  });

  test('a wallet rename forwards the old name for 90 days, then releases it', async () => {
    const store = memStore();
    let t = Date.now();
    const h = pm.makeHandlers({ store, env: ENV, now: () => t });
    const u = user();
    const other = user();
    expect((await h.register({}, await u.sign('register', { alias: 'firstname' })))[0]).toBe(200);
    expect((await h.register({}, await u.sign('register', { alias: 'secondname' })))[0]).toBe(200);
    for (const fn of ['pki', 'profile', 'p2pDestination'].filter((k) => h[k])) {
      const [s] = await h[fn]({ handle: 'firstname@pay.test' }, { satoshis: 1000 });
      expect(s).toBe(200);
    }
    const [s, r] = await h.pki({ handle: 'firstname@pay.test' });
    expect(s).toBe(200);
    expect(r.pubkey).toBe(u.identityKey);
    expect(r.handle).toBe('secondname@pay.test');
    // Nobody else can take it while it forwards.
    expect((await h.register({}, await other.sign('register', { alias: 'firstname' })))[0]).toBe(409);
    // A second rename keeps both old names pointing at the newest.
    expect((await h.register({}, await u.sign('register', { alias: 'thirdname' })))[0]).toBe(200);
    expect((await h.pki({ handle: 'firstname@pay.test' }))[1].handle).toBe('thirdname@pay.test');
    expect((await h.pki({ handle: 'secondname@pay.test' }))[1].handle).toBe('thirdname@pay.test');
    const fw = await store.getForward('firstname');
    expect(Date.parse(fw.expires_at) - t).toBe(pm.FORWARD_MS);
    // After 90 days it's released.
    t += pm.FORWARD_MS + 1000;
    expect((await h.pki({ handle: 'firstname@pay.test' }))[0]).toBe(404);
    expect(await store.getForward('firstname')).toBeNull();
    t = Date.now(); // signatures are checked against real time
    expect((await h.register({}, await other.sign('register', { alias: 'firstname' })))[0]).toBe(200);
  });

  test('a permanent extra name (no expiry) receives for the wallet', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    expect((await h.register({}, await u.sign('register', { alias: 'mainname' })))[0]).toBe(200);
    await store.putForward({
      from_alias: 'extraname',
      to_alias: 'mainname',
      identity_key: u.identityKey,
      expires_at: null,
    });
    const [s, r] = await h.pki({ handle: 'extraname@pay.test' });
    expect(s).toBe(200);
    expect(r.pubkey).toBe(u.identityKey);
    // Said out loud, never a silent swap: the wallet shows "extraname@ forwards to mainname@".
    expect(r.handle).toBe('mainname@pay.test');
    expect(r.forward).toEqual({ from: 'extraname@pay.test', to: 'mainname@pay.test', expiresAt: null });
    // A forward whose key doesn't own the target is ignored.
    await store.putForward({
      from_alias: 'spoof',
      to_alias: 'mainname',
      identity_key: user().identityKey,
      expires_at: null,
    });
    expect((await h.pki({ handle: 'spoof@pay.test' }))[0]).toBe(404);
  });

  test('bitsignRenamed reads the public profile API', async () => {
    const f = async (url) => ({
      ok: true,
      json: async () => ({ handle: url.endsWith('/oldname') ? 'NewName' : 'same' }),
    });
    expect(await pm.bitsignRenamed('oldname', { BITSIGN_PUBLIC_URL: 'https://bs.test/' }, f)).toBe('newname');
    expect(await pm.bitsignRenamed('same', {}, f)).toBeNull();
    expect(await pm.bitsignRenamed('b0asex.x', {}, f)).toBeNull();
    expect(await pm.bitsignRenamed('x', {}, async () => ({ ok: false }))).toBeNull();
  });
});

// ---- anti-squatting (owner, 10 Oct 2026) ----
const antiStore = () => {
  const s = memStore();
  s.events = [];
  s.fees = new Set();
  s.lastRename = async (k) =>
    s.events
      .filter((e) => e.identity_key === k && e.kind === 'rename')
      .map((e) => e.created_at)
      .sort()
      .pop() ?? null;
  s.countIpClaims = async (ip, since) => s.events.filter((e) => e.ip_hash === ip && e.created_at >= since).length;
  s.recordNameEvent = async (r) => void s.events.push({ ...r, created_at: new Date(s.clock()).toISOString() });
  s.useFeeTx = async (r) => (s.fees.has(r.txid) ? false : (s.fees.add(r.txid), true));
  s.retireToForward = async (from, to, k, exp) => {
    await s.putForward({ from_alias: from, to_alias: to, identity_key: k, expires_at: exp });
    for (const p of s.pays.values()) if (p.alias === from) p.alias = to;
    s.aliases.delete(from);
  };
  s.clock = () => Date.now();
  return s;
};
const DAY = 86_400_000;

describe('name limits', () => {
  test('first claim is free of the cooldown; one rename per 30 days with a dated message', async () => {
    const store = antiStore();
    let t = Date.now();
    store.clock = () => t;
    const h = pm.makeHandlers({ store, env: ENV, now: () => t });
    const u = user();
    expect((await h.register({}, await u.sign('register', { alias: 'first' }, t), { ip: '1.1.1.1' }))[0]).toBe(200);
    expect((await h.register({}, await u.sign('register', { alias: 'second' }, t), { ip: '1.1.1.1' }))[0]).toBe(200);
    const [s, r] = await h.register({}, await u.sign('register', { alias: 'third' }, t), { ip: '1.1.1.1' });
    expect(s).toBe(429);
    expect(r.error).toMatch(/^You can change your name again on \d+ \w+ \d{4}\.$/);
    // A profile update of its own name is not a change.
    expect((await h.register({}, await u.sign('register', { alias: 'second', name: 'Me' }, t), {}))[0]).toBe(200);
    t += 31 * DAY;
    expect((await h.register({}, await u.sign('register', { alias: 'third' }, t), { ip: '2.2.2.2' }))[0]).toBe(200);
  });

  test('caps new names per IP per day (hashed IP)', async () => {
    const store = antiStore();
    const h = pm.makeHandlers({ store, env: { ...ENV, PAYMAIL_NAMES_PER_IP_DAY: '2' } });
    for (const a of ['ipa', 'ipb'])
      expect((await h.register({}, await user().sign('register', { alias: a }), { ip: '9.9.9.9' }))[0]).toBe(200);
    const [s, r] = await h.register({}, await user().sign('register', { alias: 'ipc' }), { ip: '9.9.9.9' });
    expect(s).toBe(429);
    expect(r.error).toMatch(/Too many new names/);
    expect(store.events[0].ip_hash).not.toContain('9.9.9.9');
    expect((await h.register({}, await user().sign('register', { alias: 'ipc' }), { ip: '8.8.8.8' }))[0]).toBe(200);
  });

  test('an expired forward is released; a live one blocks others', async () => {
    const store = antiStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const owner = user();
    await store.putForward({
      from_alias: 'held',
      to_alias: 'x1',
      identity_key: owner.identityKey,
      expires_at: new Date(Date.now() + DAY).toISOString(),
    });
    await store.putForward({
      from_alias: 'gone',
      to_alias: 'x1',
      identity_key: owner.identityKey,
      expires_at: new Date(Date.now() - 1).toISOString(),
    });
    expect((await h.register({}, await user().sign('register', { alias: 'held' })))[0]).toBe(409);
    expect((await h.register({}, await user().sign('register', { alias: 'gone' })))[0]).toBe(200);
    expect(await store.getForward('gone')).toBeNull();
  });

  test('a .gmail-only wallet that picks a plain name keeps its .gmail name (owner, 28 Oct 2026)', async () => {
    const store = antiStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    await store.upsertAlias({ kind: 'gmail', alias: 'someone.gmail', identity_key: u.identityKey });
    expect((await h.lookup({ key: u.identityKey }))[1].alias).toBe('someone.gmail');
    expect((await h.register({}, await u.sign('register', { alias: 'someone' })))[0]).toBe(200);
    expect(store.aliases.has('someone.gmail')).toBe(true);
    expect((await h.pki({ handle: 'someone.gmail@pay.test' }))[1].pubkey).toBe(u.identityKey);
    expect(store.events[0].kind).toBe('claim');
  });
});

describe('name pricing (owner, 27 Oct 2026): by length, 5+ free, 4 $10, 3 $100, 1-2 $1000', () => {
  const FEE_ADDR = PrivateKey.fromRandom().toAddress();
  const FENV = { ...ENV, BWALLET_NAME_FEE_ADDRESS: FEE_ADDR, PAYMAIL_ADMIN_SECRET: 'test-admin-secret-0123456789' };
  const RATE = 50; // $50/BSV → $10 = 20,000,000 sats
  // A fee payment committing to [identity key, alias] (OP_RETURN), as the app builds it. `for` = null leaves it out.
  const payTx = (sats, to = FEE_ADDR, forWho = null) => {
    const tx = new Transaction();
    tx.addOutput({ lockingScript: new P2PKH().lock(to), satoshis: sats });
    if (forWho) tx.addOutput({ lockingScript: Script.fromHex(nameFee.feeCommitHex(...forWho)), satoshis: 1 });
    return tx;
  };
  const mockChain = (txs) => ({
    tx: async (id) => txs.find((t) => t.id('hex') === id) ?? null,
    bsvUsd: async () => RATE,
  });
  const priceStore = () => {
    const s = antiStore();
    s.receipts = [];
    s.useFeeTx = async (r) => (s.fees.has(r.txid) ? false : (s.fees.add(r.txid), s.receipts.push(r), true));
    s.insertExtraAlias = async (r) => {
      if (s.aliases.has(r.alias)) throw new Error('supabase 409');
      const row = { ...r, kind: 'plain', is_primary: false };
      s.aliases.set(r.alias, row);
      return row;
    };
    s.listNameFees = async () => s.receipts.map((r) => ({ ...r, created_at: '2026-10-27T00:00:00.000Z' }));
    return s;
  };

  test('fee math: tiers by length; sats at the rate; social names free', () => {
    expect(['alice', 'abcd', 'abc', 'ab', 'a', 'me.x'].map(nameFee.namePriceUsd)).toEqual([0, 10, 100, 1000, 1000, 0]);
    expect(nameFee.requiredSats(RATE, 10)).toBe(20_000_000);
    expect(nameFee.requiredSats(RATE, 100)).toBe(200_000_000);
    expect(nameFee.requiredSats(RATE)).toBe(20_000);
    expect(nameFee.usdLabel(10)).toBe('$10');
    expect(nameFee.usdLabel(0.01)).toBe('1¢');
  });

  test('config: nameFee null; namePrices with the address and tiers when the fee is on', async () => {
    expect((await pm.makeHandlers({ store: memStore(), env: ENV }).config())[1]).toMatchObject({
      nameFee: null,
      namePrices: null,
    });
    expect((await pm.makeHandlers({ store: memStore(), env: FENV }).config())[1]).toMatchObject({
      nameFee: null,
      namePrices: { address: FEE_ADDR, tiers: { 1: 1000, 2: 1000, 3: 100, 4: 10 } },
    });
  });

  test('5+ character names are free, first, extra and renamed, any number per key', async () => {
    const store = priceStore();
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([]) });
    const u = user();
    expect((await h.register({}, await u.sign('register', { alias: 'freeone' })))[0]).toBe(200);
    expect((await h['names-add']({}, await u.sign('names-add', { alias: 'freetwo' })))[0]).toBe(200);
    expect((await h['names-add']({}, await u.sign('names-add', { alias: 'freethree' })))[0]).toBe(200);
    expect(store.receipts).toEqual([]);
  });

  test('a 4-character name needs $10: refuses none, underpaid, wrong address and reuse; writes a receipt', async () => {
    const u = user();
    const good = payTx(16_000_000, FEE_ADDR, [u.identityKey, 'abcd']); // ≥ 80% of 20,000,000
    const low = payTx(15_000_000, FEE_ADDR, [u.identityKey, 'abcd']);
    const wrong = payTx(30_000_000, PrivateKey.fromRandom().toAddress(), [u.identityKey, 'abcd']);
    const store = priceStore();
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([good, low, wrong]) });
    const [s0, r0] = await h.register({}, await u.sign('register', { alias: 'abcd' }));
    expect(s0).toBe(402);
    expect(r0.namePrice).toEqual({ address: FEE_ADDR, usd: 10 });
    for (const t of [low, wrong])
      expect((await h.register({}, await u.sign('register', { alias: 'abcd', feeTxid: t.id('hex') })))[0]).toBe(402);
    expect(store.aliases.has('abcd')).toBe(false);
    expect((await h.register({}, await u.sign('register', { alias: 'abcd', feeTxid: good.id('hex') })))[0]).toBe(200);
    expect(store.receipts).toEqual([
      {
        txid: good.id('hex'),
        identity_key: u.identityKey,
        alias: 'abcd',
        satoshis: 16_000_000,
        usd: 10,
        rate: RATE,
        kind: 'claim',
      },
    ]);
    // The same payment can't pay for another 4-character extra name (it was made for abcd).
    expect((await h['names-add']({}, await u.sign('names-add', { alias: 'wxyz', feeTxid: good.id('hex') })))[0]).toBe(
      402,
    );
    // Nor, re-used for the same name, a second time.
    expect(
      (await h['names-add']({}, await u.sign('names-add', { alias: 'abcd', feeTxid: good.id('hex') })))[0],
    ).not.toBe(200);
  });

  test('3 characters need $100 and 2 need $1000 (a $10 payment is not enough)', async () => {
    const u = user();
    const ten = payTx(20_000_000, FEE_ADDR, [u.identityKey, 'xyz']);
    const hundred = payTx(200_000_000, FEE_ADDR, [u.identityKey, 'xyz']);
    const thousand = payTx(2_000_000_000, FEE_ADDR, [u.identityKey, 'qz']);
    const store = priceStore();
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([ten, hundred, thousand]) });
    await h.register({}, await u.sign('register', { alias: 'mainname' }));
    expect((await h['names-add']({}, await u.sign('names-add', { alias: 'xyz', feeTxid: ten.id('hex') })))[0]).toBe(
      402,
    );
    expect((await h['names-add']({}, await u.sign('names-add', { alias: 'xyz', feeTxid: hundred.id('hex') })))[0]).toBe(
      200,
    );
    // Two-character names are now kept for bCorp and staff (owner, 28 Oct 2026): not for sale at any price.
    expect((await h['names-add']({}, await u.sign('names-add', { alias: 'qz', feeTxid: thousand.id('hex') })))[0]).toBe(
      400,
    );
    expect(store.receipts.map((r) => [r.alias, r.usd, r.kind])).toEqual([['xyz', 100, 'extra']]);
  });

  test('reserved and bCorp-held names are never sellable, even with a big valid payment', async () => {
    const big = payTx(2_000_000_000);
    const store = priceStore();
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([big]) });
    const u = user();
    await h.register({}, await u.sign('register', { alias: 'buyer' }));
    for (const alias of ['money', 'ai', 'gold', 'bwalletx', 'bcorp', 'admin']) {
      expect((await h['names-add']({}, await u.sign('names-add', { alias, feeTxid: big.id('hex') })))[0]).toBe(400);
      expect((await h.register({}, await user().sign('register', { alias, feeTxid: big.id('hex') })))[0]).toBe(400);
    }
    expect(store.receipts).toEqual([]);
  });

  test('available reports status + priceUsd: free / $10 / $100 / $1000 / taken / reserved / held', async () => {
    const store = priceStore();
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([]) });
    const u = user();
    const st = async (alias, key) => {
      const r = (await h.available({ alias, ...(key ? { key } : {}) }))[1];
      return [r.status, r.priceUsd];
    };
    expect(await st('newname')).toEqual(['free', 0]);
    expect(await st('abcd')).toEqual(['priced', 10]);
    expect(await st('abc')).toEqual(['priced', 100]);
    expect(await st('qz')).toEqual(['reserved', null]); // two characters: kept for bCorp (28 Oct 2026)
    await h.register({}, await u.sign('register', { alias: 'owned' }));
    expect(await st('owned')).toEqual(['taken', null]);
    expect(await st('owned', u.identityKey)).toEqual(['mine', 0]);
    expect(await st('admin')).toEqual(['reserved', null]);
    expect(await st('money')).toEqual(['held', null]);
    expect(await st('-bad')).toEqual(['invalid', null]);
    // Fee off: everything available is free.
    expect((await pm.makeHandlers({ store, env: ENV }).available({ alias: 'abc' }))[1].priceUsd).toBe(0);
  });

  test('CSV export: needs the admin secret, lists receipts with documented columns', async () => {
    const u = user();
    const good = payTx(20_000_000, FEE_ADDR, [u.identityKey, 'csvb']);
    const store = priceStore();
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([good]) });
    await h.register({}, await u.sign('register', { alias: 'csvb', feeTxid: good.id('hex') }));
    expect((await h['name-fees-export']({}, {}, {}))[0]).toBe(401);
    expect((await h['name-fees-export']({}, {}, { adminSecret: 'wrong' }))[0]).toBe(401);
    const noSecret = pm.makeHandlers({ store, env: { ...FENV, PAYMAIL_ADMIN_SECRET: '' } });
    expect((await noSecret['name-fees-export']({}, {}, { adminSecret: '' }))[0]).toBe(401);
    const [s, csv, headers] = await h['name-fees-export']({}, {}, { adminSecret: FENV.PAYMAIL_ADMIN_SECRET });
    expect(s).toBe(200);
    expect(headers['Content-Type']).toMatch(/text\/csv/);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('created_at,txid,alias,identity_key,kind,usd,satoshis,rate_usd_per_bsv');
    expect(lines[1]).toBe(`2026-10-27T00:00:00.000Z,${good.id('hex')},csvb,${u.identityKey},claim,10,20000000,${RATE}`);
    expect(pm.nameFeesCsv([{ alias: '=cmd,1' }]).split('\n')[1]).toBe(`,,"'=cmd,1",,,,,`);
  });

  test('a tx the indexers have not seen is accepted from the app once our broadcast takes it', async () => {
    const u = user();
    const tx = payTx(20_000_000, FEE_ADDR, [u.identityKey, 'frsh']);
    const sent = [];
    const h = pm.makeHandlers({
      store: priceStore(),
      env: FENV,
      feeChain: mockChain([]),
      broadcast: async (t) => (sent.push(t.id('hex')), { txStatus: 'SEEN_ON_NETWORK', accepted: true }),
    });
    const body = { ...(await u.sign('register', { alias: 'frsh', feeTxid: tx.id('hex') })), feeTx: tx.toHex() };
    expect((await h.register({}, body))[0]).toBe(200);
    expect(sent).toEqual([tx.id('hex')]);
  });

  test('a name fee ARC only announced (or timed out on) is not taken as paid (8 Dec 2026)', async () => {
    const u = user();
    const tx = payTx(20_000_000, FEE_ADDR, [u.identityKey, 'anno']);
    for (const answer of [
      { txStatus: 'ANNOUNCED_TO_NETWORK', accepted: false, refused: false },
      { txStatus: '', accepted: false, refused: false, error: 'The operation timed out.' },
      { txStatus: 'REJECTED', accepted: false, refused: true },
      undefined,
    ]) {
      const h = pm.makeHandlers({
        store: priceStore(),
        env: FENV,
        feeChain: mockChain([]),
        broadcast: async () => answer,
      });
      const body = { ...(await u.sign('register', { alias: 'anno', feeTxid: tx.id('hex') })), feeTx: tx.toHex() };
      expect((await h.register({}, body))[0]).toBe(402);
    }
  });

  // b-Aware 27 Oct 2026 (hilmiadi677, F-165): the fee txid was a bearer receipt.
  test('F-165: a fee tx seen on chain cannot be used by another key or for another name', async () => {
    const victim = user();
    const thief = user();
    const paid = payTx(20_000_000, FEE_ADDR, [victim.identityKey, 'abcd']);
    const store = priceStore();
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([paid]) });
    // The thief races the victim with the victim's txid, for the same name and for another one.
    expect((await h.register({}, await thief.sign('register', { alias: 'abcd', feeTxid: paid.id('hex') })))[0]).toBe(
      402,
    );
    expect((await h.register({}, await thief.sign('register', { alias: 'wxyz', feeTxid: paid.id('hex') })))[0]).toBe(
      402,
    );
    expect(store.receipts).toEqual([]);
    // The victim still gets the name the payment was made for.
    expect((await h.register({}, await victim.sign('register', { alias: 'abcd', feeTxid: paid.id('hex') })))[0]).toBe(
      200,
    );
  });

  test('F-165: a fee tx with no claimant commitment is refused', async () => {
    const u = user();
    const bare = payTx(20_000_000);
    const h = pm.makeHandlers({ store: priceStore(), env: FENV, feeChain: mockChain([bare]) });
    expect((await h.register({}, await u.sign('register', { alias: 'abcd', feeTxid: bare.id('hex') })))[0]).toBe(402);
  });

  test('#F-237: a paid claim that loses the race gets 409, keeps no name and its payment is not consumed', async () => {
    const victim = user();
    const late = user();
    const latePay = payTx(16_000_000, FEE_ADDR, [late.identityKey, 'abcd']);
    const victimPay = payTx(16_000_000, FEE_ADDR, [victim.identityKey, 'abcd']);
    const store = priceStore();
    store.releaseFeeTx = async (r) => {
      store.fees.delete(r.txid);
      store.receipts = store.receipts.filter((x) => x.txid !== r.txid);
    };
    // The late claimant's request has read "abcd" as free and recorded its fee; the victim's INSERT lands first.
    const insert = store.insertAlias;
    store.insertAlias = async (row) => {
      if (row.identity_key === late.identityKey)
        await insert({ kind: 'plain', alias: 'abcd', identity_key: victim.identityKey });
      return insert(row);
    };
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([latePay, victimPay]) });
    const [s, r] = await h.register({}, await late.sign('register', { alias: 'abcd', feeTxid: latePay.id('hex') }));
    expect(s).toBe(409);
    expect(r.error).toMatch(/^That name was just taken/);
    expect(r.feeTxid).toBe(latePay.id('hex'));
    expect(r.feeUnused).toBe(true);
    expect(store.aliases.get('abcd').identity_key).toBe(victim.identityKey);
    // Not consumed: no receipt, the txid is free again, no claim event counted against the wallet.
    expect(store.receipts).toEqual([]);
    expect(store.fees.has(latePay.id('hex'))).toBe(false);
    expect(store.events).toEqual([]);
  });

  test('#F-237 review: a paid claim whose name write throws puts the payment back', async () => {
    const u = user();
    const pay = payTx(16_000_000, FEE_ADDR, [u.identityKey, 'abcd']);
    const store = priceStore();
    store.releaseFeeTx = async (r) => {
      store.fees.delete(r.txid);
      store.receipts = store.receipts.filter((x) => x.txid !== r.txid);
    };
    store.insertAlias = async () => {
      throw new Error('supabase 500');
    };
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([pay]) });
    await expect(h.register({}, await u.sign('register', { alias: 'abcd', feeTxid: pay.id('hex') }))).rejects.toThrow(
      'supabase 500',
    );
    expect(store.receipts).toEqual([]);
    expect(store.fees.has(pay.id('hex'))).toBe(false);
    expect(store.aliases.has('abcd')).toBe(false);
  });

  test('#F-237 re-review L1: an error AFTER the paid name was written keeps the fee (it paid for the name)', async () => {
    const u = user();
    const pay = payTx(16_000_000, FEE_ADDR, [u.identityKey, 'abcd']);
    const store = priceStore();
    store.releaseFeeTx = async (r) => {
      store.fees.delete(r.txid);
      store.receipts = store.receipts.filter((x) => x.txid !== r.txid);
    };
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([pay]) });
    expect((await h.register({}, await u.sign('register', { alias: 'oldname' })))[0]).toBe(200);
    // The rename commits; the profile write after it fails.
    store.updateOwnAlias = async () => {
      throw new Error('supabase 500');
    };
    await expect(h.register({}, await u.sign('register', { alias: 'abcd', feeTxid: pay.id('hex') }))).rejects.toThrow(
      'supabase 500',
    );
    expect(store.aliases.get('abcd').identity_key).toBe(u.identityKey);
    expect(store.receipts.map((r) => r.txid)).toEqual([pay.id('hex')]);
    expect(store.fees.has(pay.id('hex'))).toBe(true);
  });

  test('#F-237 re-review L1: names-add keeps the fee once the row is in; puts it back when nothing was written', async () => {
    const u = user();
    const pay = payTx(16_000_000, FEE_ADDR, [u.identityKey, 'wxyz']);
    const store = priceStore();
    store.releaseFeeTx = async (r) => {
      store.fees.delete(r.txid);
      store.receipts = store.receipts.filter((x) => x.txid !== r.txid);
    };
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([pay]) });
    expect((await h.register({}, await u.sign('register', { alias: 'mainname' })))[0]).toBe(200);
    // Nothing written (the insert answered no row): 500 and the payment is not consumed.
    const insert = store.insertExtraAlias;
    store.insertExtraAlias = async () => null;
    expect((await h['names-add']({}, await u.sign('names-add', { alias: 'wxyz', feeTxid: pay.id('hex') })))[0]).toBe(
      500,
    );
    expect(store.receipts).toEqual([]);
    // Written, then a later step fails: the fee stays with the name.
    store.insertExtraAlias = insert;
    store.recordNameEvent = async () => {
      throw new Error('supabase 500');
    };
    await expect(
      h['names-add']({}, await u.sign('names-add', { alias: 'wxyz', feeTxid: pay.id('hex') }, Date.now() + 1)),
    ).rejects.toThrow('supabase 500');
    expect(store.aliases.get('wxyz').identity_key).toBe(u.identityKey);
    expect(store.receipts.map((r) => r.txid)).toEqual([pay.id('hex')]);
  });

  test('#F-237: a paid rename into a name just taken gets 409; the old name, its forward state and the fee are untouched', async () => {
    const u = user();
    const other = user();
    const pay = payTx(16_000_000, FEE_ADDR, [u.identityKey, 'abcd']);
    const store = priceStore();
    store.releaseFeeTx = async (r) => {
      store.fees.delete(r.txid);
      store.receipts = store.receipts.filter((x) => x.txid !== r.txid);
    };
    const h = pm.makeHandlers({ store, env: FENV, feeChain: mockChain([pay]) });
    expect((await h.register({}, await u.sign('register', { alias: 'oldname' })))[0]).toBe(200);
    store.events.length = 0;
    const rename = store.renameAlias;
    store.renameAlias = async (from, to, key) => {
      await store.insertAlias({ kind: 'plain', alias: 'abcd', identity_key: other.identityKey });
      return rename(from, to, key);
    };
    const [s, r] = await h.register({}, await u.sign('register', { alias: 'abcd', feeTxid: pay.id('hex') }));
    expect(s).toBe(409);
    expect(r.error).toMatch(/^That name was just taken/);
    expect(store.aliases.get('oldname').identity_key).toBe(u.identityKey);
    expect(store.aliases.get('abcd').identity_key).toBe(other.identityKey);
    expect(await store.getForward('oldname')).toBeNull(); // the forward written before the rename is undone
    expect(store.receipts).toEqual([]);
    expect(store.events).toEqual([]);
  });
});

describe('#F-237: no window in renames, and owner updates are filtered by key', () => {
  test('while a rename is in flight the old name is never claimable (forward first, then rename)', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const owner = user();
    const attacker = user();
    expect((await h.register({}, await owner.sign('register', { alias: 'oldname' })))[0]).toBe(200);
    const order = [];
    const holdForward = store.holdForward;
    store.holdForward = async function (r) {
      order.push(`forward:${r.from_alias}`);
      return holdForward.call(this, r);
    };
    // Pause the owner's rename right after the row moved, and let the attacker try the old name in that moment.
    const rename = store.renameAlias;
    let attempt;
    store.renameAlias = async (from, to, key) => {
      order.push(`rename:${from}`);
      const out = await rename(from, to, key);
      attempt = await h.register({}, await attacker.sign('register', { alias: 'oldname' }));
      return out;
    };
    expect((await h.register({}, await owner.sign('register', { alias: 'newname' })))[0]).toBe(200);
    expect(order).toEqual(['forward:oldname', 'rename:oldname']);
    expect(attempt[0]).toBe(409);
    expect(store.aliases.has('oldname')).toBe(false);
    // The old name still pays the owner (via the forward).
    const [, pki] = await h.pki({ handle: 'oldname@pay.test' });
    expect(pki.pubkey).toBe(owner.identityKey);
    expect(pki.forward).toBeTruthy();
  });

  test("an owner's profile update is a PATCH by alias AND key: a name that moved meanwhile is not taken back", async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const a = user();
    const b = user();
    expect((await h.register({}, await a.sign('register', { alias: 'movingname', name: 'Alice' })))[0]).toBe(200);
    // Between the request's read (it still belongs to A) and its write, the name is handed over to B.
    const update = store.updateOwnAlias;
    store.updateOwnAlias = async (alias, key, patch) => {
      store.aliases.get(alias).identity_key = b.identityKey;
      return update(alias, key, patch);
    };
    const [s, r] = await h.register({}, await a.sign('register', { alias: 'movingname', name: 'Mallory' }));
    expect(s).toBe(409);
    expect(r.error).toBe('That name is no longer on this wallet');
    expect(store.aliases.get('movingname').identity_key).toBe(b.identityKey);
    expect(store.aliases.get('movingname').display_name).toBe('Alice');
  });

  test('an own profile update still works and never touches identity_key', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const a = user();
    expect((await h.register({}, await a.sign('register', { alias: 'mine1' })))[0]).toBe(200);
    const seen = [];
    const update = store.updateOwnAlias;
    store.updateOwnAlias = async (alias, key, patch) => (seen.push([alias, key, patch]), update(alias, key, patch));
    expect((await h.register({}, await a.sign('register', { alias: 'mine1', name: 'New Name' })))[0]).toBe(200);
    expect(seen.length).toBe(1);
    expect(seen[0][1]).toBe(a.identityKey);
    expect(seen[0][2]).not.toHaveProperty('identity_key');
    expect(store.aliases.get('mine1').display_name).toBe('New Name');
  });
});

describe('b_feedback 67: destinations the payer can check', () => {
  test('each P2P output carries the derivation that re-derives its script from the identity key', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    await h.register({}, await u.sign('register', { alias: 'dora' }));
    const [s, dest] = await h.p2pDestination({ handle: 'dora@pay.test' }, { satoshis: 500 });
    expect(s).toBe(200);
    const o = dest.outputs[0];
    expect(typeof o.derivationPrefix).toBe('string');
    expect(typeof o.derivationSuffix).toBe('string');
    expect(o.senderIdentityKey).toBe(new PrivateKey(1).toPublicKey().toString());
    const pub = new KeyDeriver(new PrivateKey(1)).derivePublicKey(
      [2, '3241645161d8'],
      `${o.derivationPrefix} ${o.derivationSuffix}`,
      u.identityKey,
      false,
    );
    expect(o.script).toBe(new P2PKH().lock(pub.toAddress()).toHex());
  });

  test('ord answers carry the owner-signed proof; a bad proof is refused', async () => {
    const store = memStore();
    store.setOrdProof = async (alias, key, proof) => {
      const r = store.aliases.get(alias);
      if (r && r.identity_key === key) r.ord_proof = proof;
    };
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    const ord = PrivateKey.fromRandom().toAddress();
    const proof = await u.sign('ord', { ordAddress: ord });
    const body = await u.sign('register', { alias: 'eve', ordAddress: ord });
    const bad = {
      timestamp: String(proof.timestamp),
      signature: (await user().sign('ord', { ordAddress: ord })).signature,
    };
    expect((await h.register({}, { ...body, ordProof: bad }))[0]).toBe(400);
    const good = { timestamp: String(proof.timestamp), signature: proof.signature };
    // A signed request is used once (N3-6): the retry is signed afresh, as the wallet does.
    const again = await u.sign('register', { alias: 'eve', ordAddress: ord, nonce: '0'.repeat(32) });
    expect((await h.register({}, { ...again, ordProof: good }))[0]).toBe(200);
    const [, r] = await h.ord({ handle: 'eve@pay.test' });
    expect(r.address).toBe(ord);
    expect(r.ordProof).toEqual(good);
    // The address changed without a new proof: the old proof is not served for it.
    store.aliases.get('eve').ord_address = PrivateKey.fromRandom().toAddress();
    expect((await h.ord({ handle: 'eve@pay.test' }))[1].ordProof).toBeUndefined();
  });
});

describe('reserved alias held for a designated key', () => {
  const setup = () => {
    const owner = user();
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV, reservedOwners: { bwalletx: owner.identityKey } });
    return { owner, store, h };
  };
  test('the real allowlist maps bwalletx, bcorp and touman to their keys', () => {
    expect(pm.RESERVED_OWNERS).toEqual({
      bwalletx: '029c1abd9470d485719c512c0d704e6ccf6c1533461eb5884a5d09a6dc3dca55b7',
      bcorp: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      b: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      terrornode: '030dd811f969987f2f6ec023535cb8839c496fccf4feb7799293ec13ff09d263b7',
      bitchat: '030dd811f969987f2f6ec023535cb8839c496fccf4feb7799293ec13ff09d263b7',
      bitchatx: '030dd811f969987f2f6ec023535cb8839c496fccf4feb7799293ec13ff09d263b7',
      money: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      cash: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      gold: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      news: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      shop: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      store: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      market: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      exchange: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      token: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      tokens: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      ai: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      crypto: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      nft: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      dex: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      bsvex: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      blog: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      features: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      hodlmyb: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      og: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      bads: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      releases: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      support: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      ops: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      bugs: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      partners: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      kintsugi: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      agents: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      swarm: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      ideas: '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880',
      touman: '030f8d4f47ae853abf8adc939520d360213193709fc846989a436add16d0b946e7',
    });
  });
  test('availability shows Reserved for everyone else, and for no key at all', async () => {
    const { h } = setup();
    const other = user();
    for (const key of [undefined, other.identityKey]) {
      const [s, r] = await h.available({ alias: 'bwalletx', key });
      expect(s).toBe(200);
      expect(r.available).toBe(false);
      expect(r.reason).toBe('reserved');
      expect(r.message).toContain('kept for the bWalletX team');
    }
    expect((await h.available({ alias: 'admin', key: other.identityKey }))[1].reason).toBe('reserved');
    expect((await h.available({ alias: 'freename', key: other.identityKey }))[1].available).toBe(true);
    expect((await h.available({ alias: 'a.b', key: other.identityKey }))[1].reason).toBe('invalid');
  });
  test('availability is open for the designated key', async () => {
    const { h, owner } = setup();
    expect((await h.available({ alias: 'bwalletx', key: owner.identityKey }))[1]).toMatchObject({
      alias: 'bwalletx',
      available: true,
      reason: null,
    });
  });
  test('the designated key claims it with a valid signature; others are refused', async () => {
    const { h, owner, store } = setup();
    const other = user();
    expect((await h.register({}, await other.sign('register', { alias: 'bwalletx' })))[1].error).toBe(
      'That alias is reserved',
    );
    const [s, r] = await h.register({}, await owner.sign('register', { alias: 'bwalletx' }));
    expect(s).toBe(200);
    expect(r.paymail).toBe('bwalletx@pay.test');
    expect(store.aliases.get('bwalletx').identity_key).toBe(owner.identityKey);
    expect((await h.available({ alias: 'bwalletx', key: owner.identityKey }))[1].reason).toBe('mine');
    expect((await h.available({ alias: 'bwalletx', key: other.identityKey }))[1].reason).toBe('reserved');
  });
  test('a forged signature for the designated key fails', async () => {
    const { h, owner, store } = setup();
    const forger = user();
    const body = await forger.sign('register', { alias: 'bwalletx' });
    const [s, r] = await h.register({}, { ...body, identityKey: owner.identityKey });
    expect(s).toBe(401);
    expect(r.error).toBe('Bad signature');
    expect(store.aliases.has('bwalletx')).toBe(false);
  });
  test('the social form bwalletx.x stays reserved even for the designated key', async () => {
    const { h, owner } = setup();
    expect((await h.register({}, await owner.sign('register', { alias: 'bwalletx.x' })))[0]).toBe(400);
  });
});

describe('signed requests are used once (b-Aware 26 Oct 2026, N3-6)', () => {
  test('the same signed request is refused the second time; a fresh nonce is accepted', async () => {
    const h = pm.makeHandlers({ store: memStore(), env: ENV });
    const u = user();
    const a = await u.sign('apps-get', { nonce: 'a'.repeat(32) });
    expect((await h.appsGet({}, a))[0]).toBe(200);
    const replay = await h.appsGet({}, a);
    expect(replay[0]).not.toBe(200);
    expect(JSON.stringify(replay[1])).toMatch(/already used/);
    expect((await h.appsGet({}, await u.sign('apps-get', { nonce: 'b'.repeat(32) })))[0]).toBe(200);
  });

  test('an older wallet without a nonce: the exact same signature is refused', async () => {
    const h = pm.makeHandlers({ store: memStore(), env: ENV });
    const a = await user().sign('apps-get', {});
    expect((await h.appsGet({}, a))[0]).toBe(200);
    expect((await h.appsGet({}, a))[0]).not.toBe(200);
  });

  test('a malformed nonce is refused', async () => {
    const h = pm.makeHandlers({ store: memStore(), env: ENV });
    const a = await user().sign('apps-get', { nonce: 'not-a-nonce' });
    expect((await h.appsGet({}, a))[0]).not.toBe(200);
  });
});

describe('P2P destination hourly limits', () => {
  test('business accounts (npg, bcorp) get 20000/h, everyone else 200', () => {
    expect(pm.P2P_HOURLY_LIMITS).toEqual({ npg: 20000, bcorp: 20000, scammers: 20000 });
  });
});

// ---- anti-impersonation (owner, 28 Oct 2026: "the fake and phishing problems are real, fix those first") ----
describe('anti-impersonation handles', () => {
  const BCORP = '03c96b37e69377c8af33b583067f56444c83a656b05014e8f15003e67250943880';
  test('look-alikes of reserved names are refused', () => {
    for (const a of [
      'adrnin',
      'he1p',
      'supp0rt',
      's3curity',
      'b-corp',
      'bc0rp',
      'b_c_o_r_p',
      'm0ney',
      'rnoney',
      'vvallet',
      'touma_n',
    ])
      expect([a, pm.validAlias(a)]).toEqual([a, 'That alias is reserved']);
  });
  test('brand + role word is refused, either way round', () => {
    for (const a of [
      'bwalletsupport',
      'bcorp-help',
      'bchatx_official',
      'kintsugiteam',
      'supportbwallet',
      'bmailrefund',
      'b-support',
      'bsecurity',
      'bwalletx',
      'bitcoincorp',
      'bgitx',
      'bsignx',
    ])
      expect([a, pm.validAlias(a)]).toEqual([a, 'That alias is reserved']);
  });
  test('the social suffixes are refused the same way', () => {
    for (const a of ['bcorpsupport.x', 'bwa11et.x', 'kintsugi.gmail', 'ab.x'])
      expect([a, pm.validAlias(a)]).toEqual([a, 'That alias is reserved']);
  });
  test('every two-character name (00-99 too) is reserved, and anything folding to two', () => {
    for (const a of ['ab', 'zz', '00', '42', '99', 'a1', 'a-b', 'o_0'])
      expect([a, pm.validAlias(a)]).toEqual([a, 'That alias is reserved']);
  });
  test('1 is read as both l and i', () => {
    for (const a of ['adm1n', 'k1ntsugi', 'he1p', 'b1tcoincorp', 'offic1al'])
      expect([a, pm.validAlias(a)]).toEqual([a, 'That alias is reserved']);
  });
  test('both brand keys are one list: bCorp and the bWalletX brand account', () => {
    expect(pm.BRAND_KEYS).toEqual([BCORP, pm.RESERVED_OWNERS.bwalletx]);
  });
  test('the bWalletX brand account may claim a held name; others still cannot', async () => {
    const h = pm.makeHandlers({ store: memStore(), env: ENV });
    expect((await h.available({ alias: 'bwalletsupport', key: pm.RESERVED_OWNERS.bwalletx }))[1].status).toBe('free');
    expect((await h.available({ alias: 'bwalletsupport', key: user().identityKey }))[1].status).toBe('reserved');
  });
  test('false-positive guards: ordinary names still pass', () => {
    for (const a of [
      'bob',
      'bella',
      'ab12cd',
      'bi11y',
      'mi1es',
      'a1autos',
      'abc',
      'bobcorp',
      'barbara',
      'mike_b',
      'helpful',
      'walleted',
      'b0asex',
    ])
      expect([a, pm.validAlias(a)]).toEqual([a, null]);
  });
  test('bCorp may claim a held name; nobody else can; an existing holder keeps theirs', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    expect((await h.register({}, await u.sign('register', { alias: 'bwalletsupport' })))[0]).toBe(400);
    expect((await h.available({ alias: 'bwalletsupport', key: u.identityKey }))[1].status).toBe('reserved');
    expect((await h.available({ alias: 'zz', key: BCORP }))[1].status).toBe('free');
    // Someone who held "ab" before the rule can still update it.
    const old = user();
    store.aliases.set('ab', { alias: 'ab', identity_key: old.identityKey, kind: 'plain', display_name: 'Ab' });
    expect(
      (await h.register({}, await old.sign('register', { alias: 'ab', avatar: 'https://img.test/a.png' })))[0],
    ).toBe(200);
  });
  test('renaming away from a now-reserved name leaves no forward; old forwards stay', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    store.aliases.set('bcorp-help', { alias: 'bcorp-help', identity_key: u.identityKey, kind: 'plain' });
    store.forwards.set('oldfwd', {
      from_alias: 'oldfwd',
      to_alias: 'bcorp-help',
      identity_key: u.identityKey,
      expires_at: new Date(Date.now() + 1e9).toISOString(),
    });
    expect((await h.register({}, await u.sign('register', { alias: 'freshname' })))[0]).toBe(200);
    expect(store.forwards.has('bcorp-help')).toBe(false);
    expect(store.forwards.get('oldfwd').to_alias).toBe('freshname');
    // An ordinary rename still forwards.
    expect((await h.register({}, await u.sign('register', { alias: 'freshname2' })))[0]).toBe(200);
    expect(store.forwards.get('freshname').to_alias).toBe('freshname2');
  });
});

describe('anti-impersonation display names', () => {
  test('a brand in the display name is refused at register and set-name', async () => {
    const store = memStore();
    store.setDisplayNameByKey = async (k, n) => {
      for (const r of store.aliases.values()) if (r.identity_key === k) r.display_name = n;
    };
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    for (const name of [
      'bCorp Support',
      'B Wallet',
      'Bitcoin Corp',
      'Kintsugi',
      'bChat0fficial',
      'b support',
      'BWALLETX2',
      'Official B',
    ])
      expect([name, (await h.register({}, await u.sign('register', { alias: 'mikename', name })))[0]]).toEqual([
        name,
        400,
      ]);
    expect((await h.register({}, await u.sign('register', { alias: 'mikename', name: 'Mike B' })))[0]).toBe(200);
    expect((await h['set-name']({}, await u.sign('set-name', { name: 'bCorp Staff' })))[0]).toBe(400);
    for (const name of ['Bob', 'Bella Corp', 'Bob Corp', 'Barbara Wallet']) {
      const [s, r] = await h['set-name']({}, await u.sign('set-name', { name }));
      expect([name, s, r.name]).toEqual([name, 200, name]);
    }
  });
  test('the guard itself: brand words, spacing and look-alikes; ordinary names pass', async () => {
    const { brandInDisplayName } = await import('../lib/brandGuard.js');
    for (const n of [
      'The Bitcoin Corporation',
      'bCorp',
      'b-wallet x',
      'B C0RP',
      'K1ntsugi',
      'Adm1n bCorp',
      'bmail help desk',
    ])
      expect([n, brandInDisplayName(n)]).toEqual([n, true]);
    for (const n of ['Bob', 'Bella', 'Mike B', 'B. B. King', 'Bob Corp', 'Ab12cd'])
      expect([n, brandInDisplayName(n)]).toEqual([n, false]);
  });
});

describe('daily new-name cap per wallet', () => {
  test('a 4th new name from one key in 24h is refused with a clear message', async () => {
    const s = antiStore();
    s.countKeyClaims = async (k, since) => s.events.filter((e) => e.identity_key === k && e.created_at >= since).length;
    s.insertExtraAlias = async (r) => {
      const row = { ...r, kind: 'plain', is_primary: false };
      s.aliases.set(r.alias, row);
      return row;
    };
    const h = pm.makeHandlers({ store: s, env: ENV });
    const u = user();
    expect((await h.register({}, await u.sign('register', { alias: 'mainname' })))[0]).toBe(200);
    expect((await h['names-add']({}, await u.sign('names-add', { alias: 'extraone' })))[0]).toBe(200);
    expect((await h['names-add']({}, await u.sign('names-add', { alias: 'extratwo' })))[0]).toBe(200);
    const [st, r] = await h['names-add']({}, await u.sign('names-add', { alias: 'extrathree' }));
    expect(st).toBe(429);
    expect(r.error).toBe('This wallet has taken 3 new names today. Try again tomorrow.');
  });
  test('three new names per network per day by default', async () => {
    const s = antiStore();
    const h = pm.makeHandlers({ store: s, env: ENV });
    const ctx = { ip: '203.0.113.9' };
    for (const a of ['netone', 'nettwo', 'netthree'])
      expect((await h.register({}, await user().sign('register', { alias: a }), ctx))[0]).toBe(200);
    expect((await h.register({}, await user().sign('register', { alias: 'netfour' }), ctx))[0]).toBe(429);
  });
});

describe('available: forwards are taken except to their own key (28 Oct 2026)', () => {
  test('a live forward reads taken to anyone else and "yours (forward)" to its key, which can claim it', async () => {
    const store = memStore();
    store.insertExtraAlias = async (r) => {
      if (await store.getAlias(r.alias)) throw new Error('supabase 409');
      const row = { ...r, kind: 'plain', is_primary: false };
      store.aliases.set(r.alias, row);
      return row;
    };
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    const other = user();
    expect((await h.register({}, await u.sign('register', { alias: 'mainname' })))[0]).toBe(200);
    await store.putForward({ from_alias: 'oldname', to_alias: 'mainname', identity_key: u.identityKey });
    const noKey = (await h.available({ alias: 'oldname' }))[1];
    expect([noKey.status, noKey.available, noKey.reason]).toEqual(['taken', false, 'taken']);
    expect((await h.available({ alias: 'oldname', key: other.identityKey }))[1].status).toBe('taken');
    const mine = (await h.available({ alias: 'oldname', key: u.identityKey }))[1];
    expect([mine.status, mine.available, mine.reason]).toEqual(['mine-forward', true, 'forward']);
    expect(mine.message).toBe('Yours (forwards to mainname@pay.test)');
    // Another key can't take it; its own key can claim it back.
    expect((await h['names-add']({}, await other.sign('names-add', { alias: 'oldname' })))[0]).not.toBe(200);
    expect((await h['names-add']({}, await u.sign('names-add', { alias: 'oldname' })))[0]).toBe(200);
    expect((await h.available({ alias: 'oldname' }))[1].status).toBe('taken');
    expect((await h.available({ alias: 'oldname', key: u.identityKey }))[1].status).toBe('mine');
  });
  test('an existing alias row is taken to anyone but its key', async () => {
    const store = memStore();
    const h = pm.makeHandlers({ store, env: ENV });
    const u = user();
    await h.register({}, await u.sign('register', { alias: 'rowname' }));
    expect((await h.available({ alias: 'rowname' }))[1].status).toBe('taken');
    expect((await h.available({ alias: 'rowname', key: user().identityKey }))[1].status).toBe('taken');
    expect((await h.available({ alias: 'rowname', key: u.identityKey }))[1].status).toBe('mine');
  });
});

describe('when a payment was first received', () => {
  const [T1, T2, T3] = ['2026-12-01T10:00:00.000Z', '2026-12-02T10:00:00.000Z', '2026-12-03T10:00:00.000Z'];
  const [A, B] = ['a'.repeat(64), 'b'.repeat(64)];
  const row = (reference, txid, received_at, status = 'received') => ({
    reference,
    txid,
    received_at,
    status,
    outputs: [],
  });
  /** PostgREST's side: answers by table, and keeps what was asked. */
  const db = (tables) => {
    const asked = [];
    const f = async (url) => {
      asked.push(decodeURIComponent(String(url)));
      const answer = tables[new URL(url).pathname.split('/').pop()];
      return typeof answer === 'number'
        ? new Response('{"code":"XX000"}', { status: answer })
        : new Response(JSON.stringify(answer ?? { code: 'PGRST205' }), { status: answer ? 200 : 404 });
    };
    return { asked, store: ps.supabaseStore({ SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'x' }, f) };
  };
  test('the earliest over all their rows, whatever order they come in', async () => {
    const { store, asked } = db({
      bwallet_paymail_payments: [row('2', A, T3), row('1', A, T2, 'collected'), row('3', B, T3)],
      bwallet_paymail_set_aside: [row('0', A, T1, 'collected')],
    });
    expect([...(await store.firstReceived('02ab', [A, B]))]).toEqual([
      [A, T1],
      [B, T3],
    ]);
    for (const url of asked) {
      expect(url).toContain('identity_key=eq.02ab');
      expect(url).toContain(`txid=in.(${A},${B})`);
      expect(url).not.toContain('status='); // collected ones too
    }
    expect((await db({ bwallet_paymail_payments: [row('1', A, T2)] }).store.firstReceived('02ab', [A])).get(A)).toBe(
      T2,
    );
    await expect(
      db({ bwallet_paymail_payments: [], bwallet_paymail_set_aside: 500 }).store.firstReceived('02ab', [A]),
    ).rejects.toThrow();
  });
  test('the inbox: sent in again under a new reference, it still shows its first time; not known, it says nothing', async () => {
    const u = user();
    const store = memStore();
    store.setAside = new Map();
    for (const r of [row('old', A, T1, 'collected'), row('again', A, T3), row('new', B, T2)])
      store.pays.set(r.reference, { ...r, identity_key: u.identityKey });
    store.pays.set('theirs', { ...row('theirs', B, T1), identity_key: user().identityKey });
    const inbox = async () => {
      const h = pm.makeHandlers({ store, env: ENV });
      const [, r] = await h.inbox({}, await u.sign('inbox', {}));
      return r.payments.map((p) => [p.reference, p.receivedAt]);
    };
    expect(await inbox()).toEqual([
      ['again', undefined],
      ['new', undefined],
    ]);
    store.firstReceived = async (k, txids) =>
      new Map(
        txids.map((t) => [
          t,
          [...store.pays.values()]
            .filter((p) => p.identity_key === k && p.txid === t)
            .map((p) => p.received_at)
            .sort()[0],
        ]),
      );
    expect(await inbox()).toEqual([
      ['again', T1],
      ['new', T2],
    ]);
    // The whole record says the same, for each reference.
    const [, all] = await pm.makeHandlers({ store, env: ENV }).history({}, await u.sign('history', {}));
    expect(all.payments.map((p) => [p.reference, p.receivedAt])).toEqual([
      ['old', T1],
      ['again', T1],
      ['new', T2],
    ]);
    store.firstReceived = async () => Promise.reject(new Error('down'));
    expect(await inbox()).toEqual([
      ['again', undefined],
      ['new', undefined],
    ]);
  });
});

describe('a name that has had its stored destinations for the hour', () => {
  const setUp = async (over = {}) => {
    const store = memStore();
    let recent = 201;
    store.countRecentPayments = async () => recent;
    let t = Date.now();
    const seen = { accepted: true, txStatus: 'SEEN_ON_NETWORK' };
    const h = pm.makeHandlers({
      store,
      env: { ...ENV, SUPABASE_SERVICE_ROLE_KEY: 'made-up', ...over.env },
      now: () => t,
      broadcast: async () => over.sent ?? seen,
      network: async () => 'unclear',
    });
    const u = user();
    await h.register({}, await u.sign('register', { alias: 'busy' }));
    const at = { handle: 'busy@pay.test' };
    const pay = (dest, satoshis, script = dest.outputs[0].script) => {
      const tx = new Transaction();
      tx.addOutput({ lockingScript: Script.fromHex(script), satoshis });
      return { hex: tx.toHex(), reference: dest.reference };
    };
    return { store, h, u, at, pay, later: (ms) => (t += ms), recent: (n) => (recent = n) };
  };
  test('can still be paid: nothing is stored until the payment comes, and its owner can spend it', async () => {
    const { store, h, u, at, pay } = await setUp();
    const [s, dest] = await h.p2pDestination(at, { satoshis: 700 });
    expect(s).toBe(200);
    expect(dest.reference).toMatch(/^[0-9a-f]{32}$/);
    expect(store.pays.size).toBe(0);
    const again = (await h.p2pDestination(at, { satoshis: 700 }))[1];
    expect(again.outputs[0].script).not.toBe(dest.outputs[0].script);
    const body = pay(dest, 700);
    expect((await h.receive(at, body))[0]).toBe(200);
    expect((await h.receive(at, body))[1].note).toBe('already received');
    const [p] = (await h.inbox({}, await u.sign('inbox', {})))[1].payments;
    expect(p.outputs[0].satoshis).toBe(700);
    const { derivationPrefix: a, derivationSuffix: b } = p.outputs[0];
    const child = new KeyDeriver(u.priv).derivePrivateKey(pm.BRC29, `${a} ${b}`, dest.outputs[0].senderIdentityKey);
    expect(new P2PKH().lock(child.toAddress()).toHex()).toBe(dest.outputs[0].script);
  });
  test("a made-up, changed or old reference, another name's, or a payment elsewhere is unknown", async () => {
    const { store, h, at, pay, later } = await setUp();
    const o = user();
    await h.register({}, await o.sign('register', { alias: 'other' }));
    const dest = (await h.p2pDestination(at, { satoshis: 700 }))[1];
    const no = async (who, body) => expect((await h.receive(who, body))[0]).toBe(404);
    await no(at, { ...pay(dest, 700), reference: 'ab'.repeat(16) });
    await no(at, { ...pay(dest, 700), reference: dest.reference.replace(/.$/, (c) => (c === '0' ? '1' : '0')) });
    await no({ handle: 'other@pay.test' }, pay(dest, 700));
    await no(at, pay(dest, 700, new P2PKH().lock('1BoatSLRHtKNngkdXEeobR76b53LETtpyT').toHex()));
    later(8 * 24 * 3600_000);
    await no(at, pay(dest, 700));
    expect(store.pays.size).toBe(0);
  });
  test('one the network has not seen is kept while there is room; a refused one never is', async () => {
    const a = await setUp({ sent: { accepted: false } });
    const dest = (await a.h.p2pDestination(a.at, { satoshis: 700 }))[1];
    a.recent(1001);
    expect((await a.h.receive(a.at, a.pay(dest, 700)))[0]).toBe(503);
    expect(a.store.pays.size).toBe(0);
    a.recent(900);
    expect((await a.h.receive(a.at, a.pay(dest, 700)))[0]).toBe(202);
    expect(a.store.pays.size).toBe(1);
    const b = await setUp({ sent: { accepted: false, refused: true, txStatus: 'REJECTED' } });
    const d2 = (await b.h.p2pDestination(b.at, { satoshis: 700 }))[1];
    expect((await b.h.receive(b.at, b.pay(d2, 700)))[0]).toBe(400);
    expect(b.store.pays.size).toBe(0);
  });
  test('without the server key it asks the caller to wait, as before', async () => {
    const { h, at } = await setUp({ env: { SUPABASE_SERVICE_ROLE_KEY: '' } });
    expect((await h.p2pDestination(at, { satoshis: 700 }))[0]).toBe(429);
  });
});
