// Owner, 16 Dec 2026: two Store payment gaps.
//  1. A refused extra payment left only a log line. Now a refused claim whose payment is proven to pay the quote is
//     recorded in store_surplus (site/lib/storeSurplus.js) with an ops event, and the refusal says so.
//  2. A $99 Edition could be paid twice (a second quote on another device; two renewal quotes for one year), and a
//     paid write raced a re-check (two notices). Editions now have a conflict check, renewals wait for each other, and
//     the paid write only goes from 'quoted'.
import { describe, expect, test } from 'bun:test';
import { Beef, MerklePath, P2PKH, PrivateKey, ProtoWallet, Script, Transaction, Utils } from '@bsv/sdk';
import pm from '../lib/paymail.js';
import ptx from '../lib/paidTxids.js';
import pms from '../lib/paymailStore.js';
import ss from '../lib/storeSurplus.js';
import tb from '../lib/themeBuys.js';
import to from '../lib/themeOrders.js';
import td from '../lib/themeDeposits.js';

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60_000;
const YEAR = to.TERM_DAYS * 24 * HOUR;
const PAY = new PrivateKey(7).toPublicKey().toAddress();
const SIGN_AT = { t: NOW };

const user = (n = 42) => {
  const priv = new PrivateKey(n);
  const wallet = new ProtoWallet(priv);
  const identityKey = priv.toPublicKey().toString();
  const sign = async (action, fields = {}, extra = {}) => {
    const all = { ...fields, identityKey, timestamp: String(SIGN_AT.t) };
    const { signature } = await wallet.createSignature({
      data: Utils.toArray(pm.signedMessage(action, all), 'utf8'),
      protocolID: pm.SIGN_PROTOCOL,
      keyID: pm.SIGN_KEY_ID,
      counterparty: 'anyone',
    });
    return { identityKey, timestamp: SIGN_AT.t, fields, signature: Utils.toHex(signature), ...extra };
  };
  return { identityKey, sign };
};

/**
 * A table store shaped like the Supabase ones: snapshots on read (PostgREST), the conditional txid write, and the
 * conditional paid write (status=eq.quoted). `paidWrites` lists the paid writes that took effect.
 */
const memStore = (names = { insert: 'insert', update: 'update' }) => {
  const rows = [];
  const events = [];
  const paidWrites = [];
  const s = {
    rows,
    events,
    paidWrites,
    getByQuote: async (q) => {
      const r = rows.find((x) => x.quote_id === q);
      return r ? { ...r } : null;
    },
    getByTxid: async (t) => {
      const r = rows.find((x) => x.txid === t);
      return r ? { ...r } : null;
    },
    setTxidIfEmpty: async (id, txid) => {
      const r = rows.find((x) => x.id === id);
      if (!r || r.txid) return false;
      r.txid = txid;
      return true;
    },
    markPaidIfQuoted: async (id, p) => {
      const r = rows.find((x) => x.id === id);
      if (!r || r.status !== 'quoted') return false;
      Object.assign(r, p);
      paidWrites.push(p);
      return true;
    },
    owned: async (k) => rows.filter((r) => r.identity_key === k && r.status === 'paid').map((r) => ({ ...r })),
    pending: async (k) =>
      rows.filter((r) => r.identity_key === k && r.status === 'quoted' && r.txid).map((r) => ({ ...r })),
    pendingMine: async (k) =>
      rows.filter((r) => r.identity_key === k && r.status === 'quoted' && r.txid).map((r) => ({ ...r })),
    listMine: async (k) => rows.filter((r) => r.identity_key === k && r.status !== 'quoted').map((r) => ({ ...r })),
    slugRows: async (slug) => rows.filter((r) => r.slug === slug && r.status !== 'declined').map((r) => ({ ...r })),
    aliasOwner: async () => null,
    notify: async (kind, payload) => void events.push({ kind, payload }),
  };
  s[names.insert] = async (r) => (rows.push({ id: `id${rows.length}`, created_at: 'now', ...r }), rows.at(-1));
  s[names.update] = async (id, p) => {
    const r = rows.find((x) => x.id === id);
    if (p && p.status && p.status !== 'quoted') paidWrites.push(p);
    return Object.assign(r, p);
  };
  return s;
};
const ORDER_NAMES = { insert: 'insertOrder', update: 'updateOrder' };
const DEPOSIT_NAMES = { insert: 'insertDeposit', update: 'updateDeposit' };

/** net.arc: ARC's answer to a post; net.status(txid) or net.status: the network's verdict; net.now: the clock. */
const netModel = (over = {}) => ({ arc: 'SEEN_ON_NETWORK', status: 'unclear', now: NOW, ...over });
const deps = (net, store, extra = {}) => {
  const broadcasts = [];
  const logs = [];
  const surplus = ss.memoryStoreSurplus(() => net.now);
  return {
    broadcasts,
    logs,
    surplus,
    d: {
      store,
      ledger: ptx.memoryPaidTxids(() => net.now),
      rate: async () => 50,
      broadcast: async (tx) => {
        broadcasts.push(tx.id('hex'));
        const refused = /REJECTED/.test(net.arc);
        return { txStatus: net.arc, accepted: !refused && pms.ARC_ACCEPTED.has(net.arc), refused };
      },
      network: async (t) => (typeof net.status === 'function' ? net.status(t) : net.status),
      env: { THEME_ORDER_PAY_ADDRESS: PAY, THEME_DEPOSIT_USD: '999' },
      now: () => net.now,
      log: (m) => void logs.push(String(m)),
      surplus,
      ...extra,
    },
  };
};
const at = (net, t) => {
  SIGN_AT.t = net.now = t;
};

const payTx = (q, { n = 0, sats = q.sats } = {}) => {
  const tx = new Transaction();
  tx.addInput({
    sourceTXID: '00'.repeat(32),
    sourceOutputIndex: n,
    unlockingScript: new Script(),
    sequence: 0xffffffff,
  });
  tx.addOutput({ lockingScript: new P2PKH().lock(PAY), satoshis: sats });
  tx.addOutput({ lockingScript: Script.fromHex(q.memo_hex), satoshis: 0 });
  return tx;
};

/** A payment with its parent in an AtomicBEEF, signed by `signer` (the coin's own key, or a wrong one). */
const beefPay = async (q, { signer, n = 0 } = {}) => {
  const owner = new PrivateKey(1234);
  const parent = new Transaction();
  parent.addInput({
    sourceTXID: '11'.repeat(32),
    sourceOutputIndex: n,
    unlockingScript: new Script(),
    sequence: 0xffffffff,
  });
  parent.addOutput({ lockingScript: new P2PKH().lock(owner.toAddress()), satoshis: q.sats + 1000 });
  parent.merklePath = new MerklePath(900000, [[{ offset: 0, hash: parent.id('hex'), txid: true }]]);
  const child = new Transaction();
  child.addInput({
    sourceTransaction: parent,
    sourceOutputIndex: 0,
    unlockingScriptTemplate: new P2PKH().unlock(signer ?? owner),
  });
  child.addOutput({ lockingScript: new P2PKH().lock(PAY), satoshis: q.sats });
  child.addOutput({ lockingScript: Script.fromHex(q.memo_hex), satoshis: 0 });
  await child.sign();
  const beef = new Beef();
  beef.mergeTransaction(parent);
  beef.mergeTransaction(child);
  return { child, hex: Buffer.from(beef.toBinaryAtomic(child.id('hex'))).toString('hex') };
};

const buyClaim = (u, q, txid, extra = {}, fields = {}) =>
  u.sign('theme-buy-claim', { quote_id: q.quote_id, txid, ...fields }, extra);
const withTx = (u, q, tx, fields = {}) => buyClaim(u, q, tx.id('hex'), { rawtx: tx.toHex() }, fields);
const buyQuote = async (h, u, pack = 'npg') => (await h.quote(await u.sign('theme-buy-quote', { pack })))[1];

const formFor = (identityKey, over = {}) => ({
  slug: 'vexvoid',
  name: 'Vex Void',
  brand: 'Vex Void',
  isBrand: '0',
  link: 'https://x.com/vexvoid',
  colours: JSON.stringify(['#ff0066', '#111111']),
  files: JSON.stringify([{ path: `${identityKey}/${'a'.repeat(64)}.png`, type: 'image/png', size: 1000 }]),
  ...over,
});
const orderClaim = (u, q, tx, fields = {}) =>
  u.sign('theme-orders-claim', { quote_id: q.quote_id, txid: tx.id('hex'), ...fields }, { rawtx: tx.toHex() });

describe('gap 1: a refused payment that pays the quote is recorded (store_surplus)', () => {
  test('quote already paid: the second payment is recorded once, with one ops event, and the refusal says so', async () => {
    SIGN_AT.t = NOW;
    const net = netModel();
    const store = memStore();
    const { d, surplus, broadcasts } = deps(net, store);
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const q = await buyQuote(h, u);
    const a = payTx(q);
    expect((await h.claim(await withTx(u, q, a)))[0]).toBe(200);
    const b = payTx(q, { n: 1 });
    const [st, out] = await h.claim(await withTx(u, q, b));
    expect(st).toBe(409);
    expect(out).toEqual({ error: 'quote_used', surplus: { txid: b.id('hex'), sats: q.sats, status: 'open' } });
    expect(surplus.rows.get(b.id('hex'))).toMatchObject({
      kind: 'buy',
      ref_id: store.rows[0].id,
      quote_id: q.quote_id,
      identity_key: u.identityKey,
      sats: q.sats,
      reason: 'quote_used',
      status: 'open',
    });
    expect(surplus.events).toEqual([
      {
        kind: 'store_surplus',
        payload: {
          txid: b.id('hex'),
          kind: 'buy',
          ref_id: store.rows[0].id,
          quote_id: q.quote_id,
          sats: q.sats,
          reason: 'quote_used',
        },
      },
    ]);
    // A retry: same answer, still one row and one event. Nothing was broadcast for it.
    expect((await h.claim(await withTx(u, q, b)))[1].surplus).toEqual({
      txid: b.id('hex'),
      sats: q.sats,
      status: 'open',
    });
    expect(surplus.rows.size).toBe(1);
    expect(surplus.events.length).toBe(1);
    expect(broadcasts).toEqual([a.id('hex')]);
  });

  test('quote already paid, no rawtx: recorded once the network has it and its copy checks out; not before', async () => {
    SIGN_AT.t = NOW;
    const net = netModel();
    const store = memStore();
    const onChain = new Map();
    const { d, surplus } = deps(net, store, { fetchTx: async (t) => onChain.get(t) ?? null });
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const q = await buyQuote(h, u);
    expect((await h.claim(await withTx(u, q, payTx(q))))[0]).toBe(200);
    const b = payTx(q, { n: 1 });
    onChain.set(b.id('hex'), b);
    net.status = 'unclear';
    expect(await h.claim(await buyClaim(u, q, b.id('hex')))).toEqual([409, { error: 'quote_used' }]);
    expect(surplus.rows.size).toBe(0);
    net.status = 'seen';
    expect((await h.claim(await buyClaim(u, q, b.id('hex'))))[1].surplus?.txid).toBe(b.id('hex'));
  });

  test('never recorded unverified: a bad signature, a txid mismatch, a wrong amount, a bare txid', async () => {
    SIGN_AT.t = NOW;
    const net = netModel({ status: 'seen' });
    const store = memStore();
    const { d, surplus, logs } = deps(net, store);
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const q = await buyQuote(h, u);
    expect((await h.claim(await withTx(u, q, payTx(q))))[0]).toBe(200);
    const forged = await beefPay(q, { signer: new PrivateKey(999) });
    const short = payTx(q, { n: 2, sats: q.sats - 1 });
    const other = payTx(q, { n: 3 });
    for (const body of [
      await buyClaim(u, q, forged.child.id('hex'), { rawtx: forged.hex }),
      await buyClaim(u, q, other.id('hex'), { rawtx: payTx(q, { n: 4 }).toHex() }), // rawtx is another tx
      await buyClaim(u, q, short.id('hex'), { rawtx: short.toHex() }),
      await buyClaim(u, q, 'ab'.repeat(32)), // a bare txid (no fetchTx here)
      await buyClaim(u, q, 'cd'.repeat(32), { rawtx: 'zz' }),
    ])
      expect(await h.claim(body)).toEqual([409, { error: 'quote_used' }]);
    expect(surplus.rows.size).toBe(0);
    expect(surplus.events).toEqual([]);
    // Logged as before, for a refund by hand if it was sent.
    expect(logs.filter((l) => /refused \(quote_used\); refund by hand/.test(l)).length).toBe(5);
    // A good BEEF is recorded.
    const good = await beefPay(q, { n: 5 });
    expect((await h.claim(await buyClaim(u, q, good.child.id('hex'), { rawtx: good.hex })))[1].surplus?.txid).toBe(
      good.child.id('hex'),
    );
  });

  test('another payment for the quote on its way: 409 payment_pending, recorded; an intent is never recorded', async () => {
    SIGN_AT.t = NOW;
    const net = netModel({ arc: 'ANNOUNCED_TO_NETWORK', status: 'out' });
    const store = memStore();
    const { d, surplus } = deps(net, store);
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const q = await buyQuote(h, u);
    expect((await h.claim(await withTx(u, q, payTx(q))))[0]).toBe(202);
    const b = payTx(q, { n: 1 });
    // The wallet asks before it broadcasts: refused, so it never sends it. Nothing moved: nothing recorded.
    expect(await h.claim(await withTx(u, q, b, { intent: '1' }))).toEqual([409, { error: 'payment_pending' }]);
    expect(surplus.rows.size).toBe(0);
    const [st, out] = await h.claim(await withTx(u, q, b));
    expect([st, out.error, out.surplus?.txid]).toEqual([409, 'payment_pending', b.id('hex')]);
    expect(surplus.rows.get(b.id('hex')).reason).toBe('payment_pending');
  });

  test('a signed payment the network doesn’t have is noted as that, so nobody refunds money that never came', async () => {
    SIGN_AT.t = NOW;
    const net = netModel({ arc: 'ANNOUNCED_TO_NETWORK', status: 'out' });
    const { d, surplus } = deps(net, memStore());
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const q = await buyQuote(h, u);
    expect((await h.claim(await withTx(u, q, payTx(q))))[0]).toBe(202);
    net.status = 'missing';
    const b = payTx(q, { n: 1 });
    expect((await h.claim(await withTx(u, q, b)))[0]).toBe(409);
    expect(surplus.rows.get(b.id('hex')).reason).toMatch(/^payment_pending \(not on the network when noted/);
  });

  test('the txid is held by another record (table or ledger): 409 tx_used, recorded', async () => {
    SIGN_AT.t = NOW;
    const net = netModel();
    const store = memStore();
    const { d, surplus } = deps(net, store);
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const q1 = await buyQuote(h, u, 'npg');
    const q2 = await buyQuote(h, u, 'npgx');
    const a = payTx(q2);
    store.rows[0].txid = a.id('hex'); // an anomaly: another row holds this payment's txid
    const [st, out] = await h.claim(await withTx(u, q2, a));
    expect([st, out.error, out.surplus?.txid]).toEqual([409, 'tx_used', a.id('hex')]);
    // The shared ledger holds it for another kind (an order or a deposit recorded it first).
    const b = payTx(q2, { n: 1 });
    await d.ledger.reserve(b.id('hex'), 'order', 'x1');
    const [st2, out2] = await h.claim(await withTx(u, q2, b));
    expect([st2, out2.error, out2.surplus?.txid]).toEqual([409, 'tx_used', b.id('hex')]);
    expect([...surplus.rows.values()].map((r) => r.reason)).toEqual(['tx_used', 'tx_used']);
    void q1;
  });

  test('two payments for one quote race: the loser is recorded; once the winner dies the loser is honoured, kept', async () => {
    SIGN_AT.t = NOW;
    const net = netModel({ arc: 'ANNOUNCED_TO_NETWORK', status: 'out' });
    const store = memStore();
    const { d, surplus } = deps(net, store);
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const q = await buyQuote(h, u);
    const a = payTx(q, { n: 1 });
    const b = payTx(q, { n: 2 });
    const answers = await Promise.all([h.claim(await withTx(u, q, a)), h.claim(await withTx(u, q, b))]);
    expect(answers.map(([s]) => s).sort()).toEqual([202, 409]);
    const won = store.rows[0].txid;
    const lost = won === a.id('hex') ? b : a;
    const refused = answers.find(([s]) => s === 409)[1];
    expect(refused).toMatchObject({ error: 'payment_pending', surplus: { txid: lost.id('hex'), status: 'open' } });
    // The winner never reaches the network; the loser does. Two hours on, the loser's claim (no rawtx: proven by the
    // ledger, which an earlier claim for this very quote reserved after checking it) takes the quote.
    net.arc = 'REJECTED';
    net.status = (t) => (t === won ? 'missing' : 'seen');
    at(net, NOW + 2 * HOUR);
    const [st] = await h.claim(await withTx(u, q, lost));
    expect(st).toBe(200);
    expect(store.rows[0]).toMatchObject({ status: 'paid', txid: lost.id('hex') });
    expect(surplus.rows.get(lost.id('hex'))).toMatchObject({
      status: 'kept',
      note: `claimed later for quote ${q.quote_id}`,
    });
  });

  test('already paid, no rawtx, no network copy: proven by the ledger (an earlier claim for this quote checked it)', async () => {
    SIGN_AT.t = NOW;
    const net = netModel();
    const store = memStore();
    const { d, surplus } = deps(net, store);
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const q = await buyQuote(h, u);
    const b = payTx(q, { n: 1 });
    await d.ledger.reserve(b.id('hex'), 'buy', store.rows[0].id); // as a lost race leaves it
    expect((await h.claim(await withTx(u, q, payTx(q))))[0]).toBe(200);
    expect((await h.claim(await buyClaim(u, q, b.id('hex'))))[1].surplus?.txid).toBe(b.id('hex'));
    // Held for another row: not proof for this one.
    const c = 'ef'.repeat(32);
    await d.ledger.reserve(c, 'buy', 'someone-else');
    expect(await h.claim(await buyClaim(u, q, c))).toEqual([409, { error: 'quote_used' }]);
    expect(surplus.rows.size).toBe(1);
  });

  test('rule 9 refusal (already owned) after the broadcast: recorded; as an intent: not', async () => {
    SIGN_AT.t = NOW;
    const net = netModel();
    const store = memStore();
    const { d, surplus } = deps(net, store);
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const qa = await buyQuote(h, u, 'vexvoid');
    const qb = await buyQuote(h, u, 'vexvoid');
    expect((await h.claim(await withTx(u, qb, payTx(qb))))[0]).toBe(200);
    const late = payTx(qa, { n: 1 });
    expect(await h.claim(await withTx(u, qa, late, { intent: '1' }))).toEqual([409, { error: 'already_owned' }]);
    expect(surplus.rows.size).toBe(0);
    const [st, out] = await h.claim(await withTx(u, qa, late));
    expect([st, out.error, out.surplus?.txid]).toEqual([409, 'already_owned', late.id('hex')]);
    expect(store.rows.find((r) => r.quote_id === qa.quote_id)).toMatchObject({ status: 'quoted' });
  });

  test('two claims for one pack at the same moment (no intent): each one refused is recorded', async () => {
    SIGN_AT.t = NOW;
    const net = netModel({ arc: 'ANNOUNCED_TO_NETWORK', status: 'out' });
    const store = memStore();
    // Both txid writes land before either claim reads again (PostgREST: two requests in flight).
    const waiting = [];
    const setTxid = store.setTxidIfEmpty;
    store.setTxidIfEmpty = async (id, txid) => {
      const r = await setTxid(id, txid);
      await new Promise((ok) => {
        waiting.push(ok);
        if (waiting.length === 2) for (const w of waiting.splice(0)) w();
      });
      return r;
    };
    const { d, surplus } = deps(net, store);
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const qa = await buyQuote(h, u, 'tokenblaster');
    const qb = await buyQuote(h, u, 'tokenblaster');
    const ta = payTx(qa);
    const tb2 = payTx(qb, { n: 1 });
    const answers = await Promise.all([h.claim(await withTx(u, qa, ta)), h.claim(await withTx(u, qb, tb2))]);
    const refused = answers.filter(([s]) => s === 409);
    expect(refused.length).toBeGreaterThan(0);
    for (const [, body] of refused) expect(body.surplus?.status).toBe('open');
    expect(surplus.rows.size).toBe(refused.length);
  });

  test('the surplus insert failing still refuses, without a surplus field, and is logged loudly', async () => {
    SIGN_AT.t = NOW;
    const net = netModel();
    const store = memStore();
    const broken = {
      record: async () => {
        throw new Error('supabase 500');
      },
      notify: async () => {
        throw new Error('must not be called');
      },
    };
    const { d, logs } = deps(net, store, { surplus: broken });
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const q = await buyQuote(h, u);
    expect((await h.claim(await withTx(u, q, payTx(q))))[0]).toBe(200);
    const b = payTx(q, { n: 1 });
    expect(await h.claim(await withTx(u, q, b))).toEqual([409, { error: 'quote_used' }]);
    expect(logs.some((l) => l.startsWith(`STORE SURPLUS NOT RECORDED: store buy: payment ${b.id('hex')}`))).toBe(true);
    expect(store.rows[0]).toMatchObject({ status: 'paid', txid: payTx(q).id('hex') });
  });

  test("the buyer sees their own surplus rows: owned (buys), mine (editions), status (deposits); nobody else's", async () => {
    SIGN_AT.t = NOW;
    const net = netModel();
    const u = user();
    const other = user(43);
    // Buys.
    const bs = memStore();
    const b = deps(net, bs);
    const hb = tb.makeThemeBuyHandlers(b.d);
    const q = await buyQuote(hb, u);
    await hb.claim(await withTx(u, q, payTx(q)));
    const extra = payTx(q, { n: 1 });
    await hb.claim(await withTx(u, q, extra));
    const [, owned] = await hb.owned(await u.sign('theme-buy-owned'));
    expect(owned.surplus).toMatchObject([{ txid: extra.id('hex'), kind: 'buy', sats: q.sats, status: 'open' }]);
    expect((await hb.owned(await other.sign('theme-buy-owned')))[1].surplus).toEqual([]);
    // Editions.
    const os = memStore(ORDER_NAMES);
    const o = deps(net, os);
    const ho = to.makeThemeOrderHandlers(o.d);
    const [, oq] = await ho.quote(await u.sign('theme-orders-quote', formFor(u.identityKey)));
    await ho.claim(await orderClaim(u, oq, payTx(oq)));
    const oextra = payTx(oq, { n: 1 });
    expect((await ho.claim(await orderClaim(u, oq, oextra)))[1].surplus?.txid).toBe(oextra.id('hex'));
    const [, mine] = await ho.mine(await u.sign('theme-orders-mine'));
    expect(mine.surplus.map((r) => [r.txid, r.kind, r.status])).toEqual([[oextra.id('hex'), 'order', 'open']]);
    // Deposits.
    const ds = memStore(DEPOSIT_NAMES);
    const dd = deps(net, ds);
    const hd = td.makeThemeDepositHandlers(dd.d);
    const brief = { tier: 'branded', brand: 'Frog Coin', contact: 'team@frog.example.com' };
    const [, dq] = await hd.quote(await u.sign('theme-deposit-quote', brief));
    const dclaim = (tx) =>
      u.sign('theme-deposit-claim', { quote_id: dq.quote_id, txid: tx.id('hex') }, { rawtx: tx.toHex() });
    await hd.claim(await dclaim(payTx(dq)));
    const dextra = payTx(dq, { n: 1 });
    expect((await hd.claim(await dclaim(dextra)))[1].surplus?.txid).toBe(dextra.id('hex'));
    const [, status] = await hd.status(await u.sign('theme-deposit-status'));
    expect(status.surplus.map((r) => [r.txid, r.kind])).toEqual([[dextra.id('hex'), 'deposit']]);
    // A listing failure never fails the answer it rides in.
    b.surplus.listMine = async () => {
      throw new Error('supabase 500');
    };
    const [st, again] = await hb.owned(await u.sign('theme-buy-owned'));
    expect([st, again.surplus]).toEqual([200, []]);
  });
});

describe('gap 2: one $99 Edition, one payment', () => {
  const setup = (net = netModel()) => {
    SIGN_AT.t = net.now;
    const store = memStore(ORDER_NAMES);
    const x = deps(net, store);
    return { ...x, store, net, h: to.makeThemeOrderHandlers(x.d) };
  };
  const quote = async (h, u, over = {}) =>
    (await h.quote(await u.sign('theme-orders-quote', formFor(u.identityKey, over))))[1];
  const renewQuote = async (h, u, slug = 'vexvoid') =>
    h.quote(await u.sign('theme-orders-quote', { slug, renew: slug }));

  test('two quotes on two devices: once one is paid the other is refused (intent: not sent; claim: recorded)', async () => {
    const { h, store, surplus, broadcasts } = setup();
    const u = user();
    const qa = await quote(h, u); // phone
    const qb = await quote(h, u); // laptop, before the phone paid
    const ta = payTx(qa);
    expect((await h.claim(await orderClaim(u, qa, ta)))[0]).toBe(200);
    const tb2 = payTx(qb, { n: 1 });
    expect(await h.claim(await orderClaim(u, qb, tb2, { intent: '1' }))).toEqual([409, { error: 'already_owned' }]);
    const [st, out] = await h.claim(await orderClaim(u, qb, tb2));
    expect([st, out.error, out.surplus?.txid]).toEqual([409, 'already_owned', tb2.id('hex')]);
    expect(store.rows.filter((r) => r.status !== 'quoted').length).toBe(1);
    expect(store.rows.find((r) => r.quote_id === qb.quote_id)).toMatchObject({ status: 'quoted' });
    expect(store.events.map((e) => e.kind)).toEqual(['theme_order_paid']);
    expect(broadcasts).toEqual([ta.id('hex')]);
    expect(surplus.rows.size).toBe(1);
  });

  test("while the first device's payment is on its way, the second is refused payment_pending", async () => {
    const { h, store } = setup(netModel({ arc: 'ANNOUNCED_TO_NETWORK', status: 'out' }));
    const u = user();
    const qa = await quote(h, u);
    const qb = await quote(h, u);
    expect((await h.claim(await orderClaim(u, qa, payTx(qa))))[0]).toBe(202);
    const [st, out] = await h.claim(await orderClaim(u, qb, payTx(qb, { n: 1 })));
    expect([st, out.error]).toEqual([409, 'payment_pending']);
    expect(store.rows.find((r) => r.quote_id === qb.quote_id).txid ?? null).toBeNull();
  });

  test('another buyer who quoted the slug in the same window is refused slug_taken once it is paid', async () => {
    const { h, store } = setup();
    const a = user(1);
    const b = user(2);
    const qa = await quote(h, a);
    // b quoted before a's quote row existed (as two requests in flight): put b's quote straight in.
    const qb = await quote(h, b, { slug: 'other-slug' });
    store.rows.find((r) => r.quote_id === qb.quote_id).slug = 'vexvoid';
    expect((await h.claim(await orderClaim(a, qa, payTx(qa))))[0]).toBe(200);
    expect((await h.claim(await orderClaim(b, qb, payTx(qb, { n: 1 }))))[1].error).toBe('slug_taken');
  });

  test('two renewal quotes for one year: the second quote waits while the first is paying; both quoted first: one year only', async () => {
    const { h, store, surplus, net } = setup();
    const u = user();
    const q0 = await quote(h, u);
    expect((await h.claim(await orderClaim(u, q0, payTx(q0))))[0]).toBe(200);
    const firstExpiry = Date.parse(store.rows[0].expires_at);
    expect(firstExpiry).toBe(NOW + YEAR);
    // Both renewal quotes taken before either is paid (two devices).
    at(net, NOW + 30 * 24 * HOUR);
    const [s1, r1] = await renewQuote(h, u);
    const [s2, r2] = await renewQuote(h, u);
    expect([s1, s2]).toEqual([200, 200]);
    const t1 = payTx(r1, { n: 1 });
    expect((await h.claim(await orderClaim(u, r1, t1)))[0]).toBe(200);
    const t2 = payTx(r2, { n: 2 });
    const [st, out] = await h.claim(await orderClaim(u, r2, t2));
    expect([st, out.error, out.surplus?.txid]).toEqual([409, 'already_renewed', t2.id('hex')]);
    const renewals = store.rows.filter((r) => r.renews && r.status === 'paid');
    expect(renewals.map((r) => Date.parse(r.expires_at))).toEqual([firstExpiry + YEAR]);
    expect(store.events.map((e) => e.kind)).toEqual(['theme_order_paid', 'theme_order_renewed']);
    expect(surplus.rows.get(t2.id('hex')).reason).toBe('already_renewed');
    // A new renewal quote now extends the new expiry: a second year is bought, as it should be.
    const [, r3] = await renewQuote(h, u);
    expect((await h.claim(await orderClaim(u, r3, payTx(r3, { n: 3 }))))[0]).toBe(200);
    expect(
      Math.max(...store.rows.filter((r) => r.renews && r.status === 'paid').map((r) => Date.parse(r.expires_at))),
    ).toBe(firstExpiry + 2 * YEAR);
  });

  test("a renewal quote is refused while that buyer's renewal payment is on its way", async () => {
    const { h, net } = setup();
    const u = user();
    const q0 = await quote(h, u);
    expect((await h.claim(await orderClaim(u, q0, payTx(q0))))[0]).toBe(200);
    net.arc = 'ANNOUNCED_TO_NETWORK';
    net.status = 'out';
    const [, r1] = await renewQuote(h, u);
    expect((await h.claim(await orderClaim(u, r1, payTx(r1, { n: 1 }), { intent: '1' })))[0]).toBe(202);
    expect(await renewQuote(h, u)).toEqual([409, { error: 'payment_pending' }]);
    // And a renewal quote taken before that intent can't be paid while it is out.
    net.status = 'seen';
    expect((await h.claim(await orderClaim(u, r1, payTx(r1, { n: 1 }))))[0]).toBe(200);
  });

  test('the paid write only goes from quoted: a claim retry racing a re-check notifies once', async () => {
    const { h, store, net } = setup(netModel({ arc: 'ANNOUNCED_TO_NETWORK', status: 'out' }));
    const u = user();
    const q = await quote(h, u);
    const t = payTx(q);
    expect((await h.claim(await orderClaim(u, q, t)))[0]).toBe(202);
    net.status = 'seen';
    const [a, b] = await Promise.all([
      h.claim(await orderClaim(u, q, t)),
      h.mine(await u.sign('theme-orders-mine')), // the re-check of pending editions
    ]);
    expect(a[0]).toBe(200);
    expect(a[1].order).toMatchObject({ status: 'paid', txid: t.id('hex') });
    expect(b[0]).toBe(200);
    expect(store.paidWrites.length).toBe(1);
    expect(store.events.map((e) => e.kind)).toEqual(['theme_order_paid']);
  });

  test('the database refusing a second paid edition (unique index) moves the payment to review, as a clash', async () => {
    const { h, store } = setup();
    const u = user();
    const q = await quote(h, u);
    const markPaid = store.markPaidIfQuoted;
    store.markPaidIfQuoted = async (id, p) => {
      if (p.status === 'paid') throw new Error('supabase 409');
      return markPaid(id, p);
    };
    const [st, out] = await h.claim(await orderClaim(u, q, payTx(q)));
    expect(st).toBe(200);
    expect(out.order.status).toBe('review');
    expect(store.events.map((e) => [e.kind, e.payload.clash])).toEqual([['theme_order_paid', true]]);
    // Any other database error is not hidden.
    const q2 = await quote(h, u, { slug: 'second-one' });
    store.markPaidIfQuoted = async () => {
      throw new Error('supabase 500');
    };
    await expect(h.claim(await orderClaim(u, q2, payTx(q2, { n: 1 })))).rejects.toThrow('supabase 500');
  });

  test('the conflict read failing refuses (fail closed)', async () => {
    const { h, store } = setup();
    const u = user();
    const q = await quote(h, u);
    store.slugRows = async () => {
      throw new Error('supabase 500');
    };
    expect(await h.claim(await orderClaim(u, q, payTx(q), { intent: '1' }))).toEqual([
      503,
      { error: 'store_unavailable' },
    ]);
  });
});

describe('gap 2: the paid write only goes from quoted (buys, deposits)', () => {
  test('buys: a claim retry racing owned writes paid once', async () => {
    SIGN_AT.t = NOW;
    const net = netModel({ arc: 'ANNOUNCED_TO_NETWORK', status: 'out' });
    const store = memStore();
    const { d } = deps(net, store);
    const h = tb.makeThemeBuyHandlers(d);
    const u = user();
    const q = await buyQuote(h, u);
    const t = payTx(q);
    expect((await h.claim(await withTx(u, q, t)))[0]).toBe(202);
    net.status = 'seen';
    const [a, b] = await Promise.all([h.claim(await withTx(u, q, t)), h.owned(await u.sign('theme-buy-owned'))]);
    expect(a).toEqual([200, { pack: 'npg', txid: t.id('hex') }]);
    expect(b[1].packs).toEqual(['npg']);
    expect(store.paidWrites.length).toBe(1);
  });

  test('deposits: a claim retry racing the status re-check sends one "deposit paid" notice', async () => {
    SIGN_AT.t = NOW;
    const net = netModel({ arc: 'ANNOUNCED_TO_NETWORK', status: 'out' });
    const store = memStore(DEPOSIT_NAMES);
    const { d } = deps(net, store);
    const h = td.makeThemeDepositHandlers(d);
    const u = user();
    const brief = { tier: 'branded', brand: 'Frog Coin', contact: 'team@frog.example.com' };
    const [, q] = await h.quote(await u.sign('theme-deposit-quote', brief));
    const t = payTx(q);
    const claim = () =>
      u.sign('theme-deposit-claim', { quote_id: q.quote_id, txid: t.id('hex') }, { rawtx: t.toHex() });
    expect((await h.claim(await claim()))[0]).toBe(202);
    net.status = 'seen';
    const [a] = await Promise.all([h.claim(await claim()), h.status(await u.sign('theme-deposit-status'))]);
    expect(a[0]).toBe(200);
    expect(a[1].deposit).toMatchObject({ status: 'paid', txid: t.id('hex') });
    expect(store.paidWrites.length).toBe(1);
    expect(store.events.map((e) => e.kind)).toEqual(['theme_deposit_paid']);
  });
});

describe('Supabase stores (request shapes; no database)', () => {
  const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'test-key' };
  const fake = (answer) => {
    const calls = [];
    const f = async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
      const [status, json] = answer(url, init);
      return new Response(json === undefined ? '' : JSON.stringify(json), { status });
    };
    return { f, calls };
  };
  const T = 'ab'.repeat(32);
  const KEY = user().identityKey;

  test('store_surplus: insert; a txid already there keeps its first row; keep only touches an open row', async () => {
    const row = {
      txid: T,
      kind: 'buy',
      ref_id: 'r1',
      quote_id: 'q',
      identity_key: KEY,
      sats: 10,
      reason: 'quote_used',
    };
    const first = fake(() => [201, [{ ...row, status: 'open' }]]);
    expect(await ss.storeSurplusStore(env, first.f).record(row)).toEqual({
      row: { ...row, status: 'open' },
      created: true,
    });
    expect(first.calls[0]).toMatchObject({ url: 'https://db.example/rest/v1/store_surplus', method: 'POST' });
    expect(first.calls[0].body.status).toBe('open');
    const dup = fake((url, init) =>
      init.method === 'POST' ? [409, { code: '23505' }] : [200, [{ ...row, status: 'refunded' }]],
    );
    expect(await ss.storeSurplusStore(env, dup.f).record(row)).toEqual({
      row: { ...row, status: 'refunded' },
      created: false,
    });
    const down = fake(() => [500, {}]);
    await expect(ss.storeSurplusStore(env, down.f).record(row)).rejects.toThrow('supabase 500');
    await expect(ss.storeSurplusStore(env, down.f).record({ ...row, txid: 'nope' })).rejects.toThrow('txid');
    const keep = fake(() => [204, undefined]);
    await ss.storeSurplusStore(env, keep.f).keep(T, 'claimed later');
    expect(keep.calls[0].url).toBe(`https://db.example/rest/v1/store_surplus?txid=eq.${T}&status=eq.open`);
    expect(keep.calls[0].body).toMatchObject({ status: 'kept', note: 'claimed later' });
    const list = fake(() => [200, [{ ...row, status: 'open', created_at: 'c' }]]);
    expect(await ss.storeSurplusStore(env, list.f).listMine(KEY, 'buy')).toEqual([
      { txid: T, kind: 'buy', sats: 10, status: 'open', refund_txid: null, created_at: 'c', resolved_at: null },
    ]);
    expect(list.calls[0].url).toContain(`identity_key=eq.${KEY}&kind=eq.buy&select=`);
    expect(ss.storeSurplusStore({}, list.f)).toBeNull();
  });

  test('markPaidIfQuoted filters on status=eq.quoted in all three tables and reports who won', async () => {
    for (const [make, table] of [
      [to.themeOrderStore, 'theme_orders'],
      [tb.themeBuyStore, 'theme_purchases'],
      [td.themeDepositStore, 'theme_deposits'],
    ]) {
      const won = fake(() => [200, [{ id: 'x' }]]);
      expect(await make(env, won.f).markPaidIfQuoted('x', { status: 'paid' })).toBe(true);
      expect(won.calls[0]).toMatchObject({
        url: `https://db.example/rest/v1/${table}?id=eq.x&status=eq.quoted`,
        method: 'PATCH',
        body: { status: 'paid' },
      });
      const lost = fake(() => [200, []]);
      expect(await make(env, lost.f).markPaidIfQuoted('x', { status: 'paid' })).toBe(false);
    }
  });

  test('the ledger says who holds a txid', async () => {
    const l = ptx.memoryPaidTxids();
    await l.reserve(T, 'order', 'r9');
    expect(await l.holder(T)).toEqual({ kind: 'order', ref_id: 'r9' });
    expect(await l.holder('cd'.repeat(32))).toBeNull();
    const f = fake(() => [200, [{ kind: 'buy', ref_id: 'r1' }]]);
    expect(await ptx.paidTxidStore(env, f.f).holder(T)).toEqual({ kind: 'buy', ref_id: 'r1' });
  });
});
