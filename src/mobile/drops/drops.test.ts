import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { keepGlobals } from '../../testing/stubGlobals';
import { parsePubKey } from '../names/pubkeyRecipient';
import { signOrdProof } from '../names/paymail';
import { storeBannedWord } from '../storeBuild';

// bun runs every test file in one process: put back the globals this file swaps so they can't leak into the next.
keepGlobals('localStorage');
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};

const V = await import('./voucher');
const S = await import('./store');
const A = await import('./api');
const P = await import('./pay');
const E = await import('./engine');
const Sheet = E;

// Throwaway keys, made fresh for this run. The real game key is only ever the pinned public key.
const GAME = PrivateKey.fromRandom();
const GAME_PUB = GAME.toPublicKey().toString();
const DROPPER = PrivateKey.fromRandom();
const ME = DROPPER.toPublicKey().toString();
const ACCOUNT = DROPPER.toAddress();
const TOKEN = `${'ab'.repeat(32)}_0`;
const NOW = 1_765_000_000_000;
const DAY = 86_400_000;

const picker = () => {
  const k = PrivateKey.fromRandom();
  return { key: k, pub: k.toPublicKey().toString(), address: k.toAddress() };
};
const ALICE = picker();
const BOB = picker();

const drop = (over: Partial<import('./voucher').Drop> = {}): import('./voucher').Drop => ({
  dropId: 'drop-1',
  name: 'Corner shop',
  tokenId: TOKEN,
  sym: 'SCAM',
  dec: 0,
  perPickupRaw: '5',
  cap: 10,
  paidCount: 0,
  pendingCount: 2,
  expiresAt: NOW + 10 * DAY,
  status: 'live',
  ...over,
});

let seq = 0;
const voucher = (
  who = ALICE,
  over: Partial<import('./voucher').Voucher> = {},
  key = GAME,
): import('./voucher').Voucher => {
  const v = {
    voucherId: `v-${++seq}`,
    dropId: 'drop-1',
    dropperKey: ME,
    pickerKey: who.pub,
    pickerHandle: who === ALICE ? 'alice' : 'bob',
    pickerAddress: who.address,
    tokenId: TOKEN,
    amountRaw: '5',
    pickedAt: NOW - 60_000,
    gameSig: '',
    ...over,
  };
  return { ...v, gameSig: over.gameSig ?? key.sign(Utils.toArray(V.voucherMessage(v), 'utf8')).toDER('hex') };
};

beforeEach(() => mem.clear());

describe('the pinned game key', () => {
  test('parses as a valid compressed secp256k1 public key', () => {
    const k = parsePubKey(V.SCAMCITY_DROPS_PUBKEY);
    expect(k).not.toBeNull();
    expect(k!.compressed).toBe(true);
    expect(k!.hex).toBe(V.SCAMCITY_DROPS_PUBKEY);
  });
  test('a voucher signed by any other key fails against the pinned key; an empty key accepts nothing', () => {
    const v = voucher();
    expect(V.verifyGameSig(v)).toBe(false);
    expect(V.verifyGameSig(v, '')).toBe(false);
    expect(V.verifyGameSig(v, GAME_PUB)).toBe(true);
  });
});

describe('voucher checks (contract §2)', () => {
  test('the signed message is the contract string, pipe-joined', () => {
    const v = voucher();
    expect(V.voucherMessage(v)).toBe(
      `scamcity-drops|v1|voucher|${v.voucherId}|drop-1|${ME}|${ALICE.pub}|${ALICE.address}|${TOKEN}|5|${v.pickedAt}`,
    );
  });
  test('a good voucher passes', () => {
    expect(V.voucherProblem(voucher(), ME, NOW, GAME_PUB)).toBeNull();
  });
  test('any signed field changed after signing: refused (sig)', () => {
    const v = voucher();
    for (const bad of [
      { ...v, amountRaw: '500' },
      { ...v, pickerAddress: BOB.address },
      { ...v, tokenId: `${'cd'.repeat(32)}_0` },
      { ...v, pickedAt: v.pickedAt + 1 },
    ])
      expect(V.voucherProblem(bad, ME, NOW, GAME_PUB)).toBe(V.REFUSE.sig);
    expect(V.voucherProblem(voucher(ALICE, {}, PrivateKey.fromRandom()), ME, NOW, GAME_PUB)).toBe(V.REFUSE.sig);
    expect(V.voucherProblem({ ...v, gameSig: 'zz' }, ME, NOW, GAME_PUB)).toBe(V.REFUSE.sig);
  });
  test('dropperKey is not my identity key: refused', () => {
    const other = PrivateKey.fromRandom().toPublicKey().toString();
    expect(V.voucherProblem(voucher(ALICE, { dropperKey: other }), ME, NOW, GAME_PUB)).toBe(V.REFUSE.notMine);
  });
  test('picker = dropper: refused', () => {
    expect(V.voucherProblem(voucher(ALICE, { pickerKey: ME }), ME, NOW, GAME_PUB)).toBe(V.REFUSE.self);
  });
  test('amountRaw must be a positive integer string', () => {
    for (const amountRaw of ['0', '-5', '1.5', '05', '', 'abc', '1e3'])
      expect(V.voucherProblem(voucher(ALICE, { amountRaw }), ME, NOW, GAME_PUB)).toBe(V.REFUSE.amount);
  });
  test('older than 7 days: refused; exactly 7 days: still payable; far future: refused', () => {
    expect(V.voucherProblem(voucher(ALICE, { pickedAt: NOW - 7 * DAY - 1 }), ME, NOW, GAME_PUB)).toBe(V.REFUSE.old);
    expect(V.voucherProblem(voucher(ALICE, { pickedAt: NOW - 7 * DAY }), ME, NOW, GAME_PUB)).toBeNull();
    expect(V.voucherProblem(voucher(ALICE, { pickedAt: NOW + DAY }), ME, NOW, GAME_PUB)).toBe(V.REFUSE.future);
  });
  test('the picker address must be a plain mainnet P2PKH address', () => {
    const p2sh = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy';
    expect(V.voucherProblem(voucher(ALICE, { pickerAddress: p2sh }), ME, NOW, GAME_PUB)).toBe(V.REFUSE.address);
  });
});

describe('batches (contract §4)', () => {
  test('one batch per drop; the same picker twice in a batch: the second is refused', () => {
    const a1 = voucher(ALICE);
    const a2 = voucher(ALICE);
    const b1 = voucher(BOB);
    const { batches, refused } = V.groupBatches([drop()], [a1, a2, b1]);
    expect(batches).toHaveLength(1);
    expect(batches[0].vouchers.map((v) => v.voucherId)).toEqual([a1.voucherId, b1.voucherId]);
    expect(refused).toEqual([{ voucherId: a2.voucherId, reason: V.REFUSE.duplicate }]);
  });
  test("a voucher whose token or amount differs from its drop, or whose drop isn't listed, is refused", () => {
    const { batches, refused } = V.groupBatches(
      [drop()],
      [voucher(ALICE, { amountRaw: '6' }), voucher(BOB, { dropId: 'drop-9' })],
    );
    expect(batches).toHaveLength(0);
    expect(refused.map((r) => r.reason)).toEqual([V.REFUSE.dropMismatch, V.REFUSE.noDrop]);
  });
  test('the list response drops malformed rows', () => {
    const r = V.parseListResponse({ drops: [drop(), { dropId: 'x' }], vouchers: [voucher(), { voucherId: 1 }] });
    expect(r.drops).toHaveLength(1);
    expect(r.vouchers).toHaveLength(1);
    expect(r.malformed).toBe(2);
  });
});

describe('allowance (contract §6)', () => {
  const batch = (n: number, over: Partial<import('./voucher').Voucher> = {}) => ({
    drop: drop(),
    vouchers: Array.from({ length: n }, () => voucher(picker(), over)),
  });
  test('a ticked first sheet grants the rest of the cap, to the drop expiry', () => {
    const g = S.makeGrant(drop({ paidCount: 3 }), 2, NOW)!;
    expect(g).toMatchObject({ dropId: 'drop-1', tokenId: TOKEN, perPickupRaw: '5', remainingCount: 5 });
    expect(g.expiresAt).toBe(NOW + 10 * DAY);
    expect(S.makeGrant(drop({ paidCount: 8 }), 2, NOW)).toBeNull();
  });
  test('fit: same drop, token and amount, within the count and before expiry', () => {
    const g = S.makeGrant(drop(), 0, NOW)!;
    expect(S.grantFits(g, batch(3), NOW)).toBe(true);
    expect(S.grantFits(g, batch(10), NOW)).toBe(true);
  });
  test('no fit: over the count, expired, a different amount or token', () => {
    const g = S.makeGrant(drop(), 0, NOW)!;
    expect(S.grantFits(g, batch(11), NOW)).toBe(false);
    expect(S.grantFits(g, batch(1), NOW + 11 * DAY)).toBe(false);
    expect(S.grantFits({ ...g, perPickupRaw: '4' }, batch(1), NOW)).toBe(false);
    expect(
      S.grantFits(g, { drop: drop({ perPickupRaw: '6' }), vouchers: [voucher(ALICE, { amountRaw: '6' })] }, NOW),
    ).toBe(false);
    expect(S.grantFits({ ...g, tokenId: `${'cd'.repeat(32)}_1` }, batch(1), NOW)).toBe(false);
    expect(S.grantFits(null, batch(1), NOW)).toBe(false);
  });
  test('spending counts down and ends the grant at the cap; revoke removes it', () => {
    let s = S.setGrant(S.emptyState(), S.makeGrant(drop({ cap: 3 }), 0, NOW)!);
    const g = s.grants[0];
    s = S.holdGrant(s, g, 2);
    expect(S.liveGrant(s, 'drop-1', NOW)?.remainingCount).toBe(1);
    const used = S.holdGrant(s, g, 1);
    expect(S.liveGrant(used, 'drop-1', NOW)).toBeNull();
    expect(S.pruneGrants(used, NOW).grants).toHaveLength(0);
    expect(S.revokeGrant(s, 'drop-1').grants).toHaveLength(0);
    expect(S.liveGrant(s, 'drop-1', NOW + 11 * DAY)).toBeNull();
  });
});

describe('signed requests (contract §3, §5)', () => {
  test('the paid report signs the ids sorted ascending, and the game-side check passes', async () => {
    let posted: Record<string, unknown> = {};
    const f = async (_u: string, init?: RequestInit) => {
      posted = JSON.parse(String(init?.body));
      return new Response('{}', { status: 200 });
    };
    const ok = await A.reportPaid(f, new ProtoWallet(DROPPER), ME, 'aa'.repeat(32), ['v-9', 'v-10', 'v-2'], NOW);
    expect(ok).toBe(true);
    expect(posted.vouchers).toEqual(['v-10', 'v-2', 'v-9']);
    const msg = `scamcity-drops|v1|paid|key=${ME}|t=${NOW}|txid=${'aa'.repeat(32)}|vouchers=v-10,v-2,v-9`;
    expect(V.paidMessage(ME, NOW, 'aa'.repeat(32), ['v-9', 'v-10', 'v-2'])).toBe(msg);
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      protocolID: [2, 'scamcity drops'],
      keyID: '1',
      counterparty: ME,
      data: Utils.toArray(msg, 'utf8'),
      signature: Utils.toArray(String(posted.sig), 'hex'),
    });
    expect(valid).toBe(true);
  });
  test('the list request is signed over the contract string', async () => {
    let url = '';
    const f = async (u: string) => {
      url = u;
      return new Response(JSON.stringify({ drops: [], vouchers: [] }));
    };
    await A.fetchPending(f, new ProtoWallet(DROPPER), ME, NOW);
    const q = new URL(url).searchParams;
    expect(q.get('key')).toBe(ME);
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      protocolID: [2, 'scamcity drops'],
      keyID: '1',
      counterparty: ME,
      data: Utils.toArray(`scamcity-drops|v1|list|key=${ME}|t=${NOW}`, 'utf8'),
      signature: Utils.toArray(q.get('sig')!, 'hex'),
    });
    expect(valid).toBe(true);
  });
  test('report retry: tries again until recorded, gives up after REPORT_TRIES for this run', async () => {
    let calls = 0;
    const r1 = await A.reportWithRetry(
      async () => ++calls >= 2,
      async () => undefined,
    );
    expect(r1).toEqual({ ok: true, tries: 2 });
    const r2 = await A.reportWithRetry(
      async () => false,
      async () => undefined,
    );
    expect(r2).toEqual({ ok: false, tries: A.REPORT_TRIES });
  });
  test('a non-200 or a network failure is not "recorded"', async () => {
    const w = new ProtoWallet(DROPPER);
    expect(await A.reportPaid(async () => new Response('', { status: 409 }), w, ME, 'aa', ['v'], NOW)).toBe(false);
    expect(
      await A.reportPaid(
        async () => {
          throw new Error('offline');
        },
        w,
        ME,
        'aa',
        ['v'],
        NOW,
      ),
    ).toBe(false);
  });
});

describe('picker address recheck (contract §2a)', () => {
  const host =
    (body: unknown, status = 200) =>
    async () =>
      new Response(JSON.stringify(body), { status });
  test('the same address with a proof by the picker key: ok', async () => {
    const ordProof = await signOrdProof(new ProtoWallet(ALICE.key), ALICE.address);
    expect(
      await A.recheckPickerAddress(host({ address: ALICE.address, ordProof }), 'alice', ALICE.pub, ALICE.address),
    ).toBe('ok');
  });
  test('a different address now: changed; no proof or a proof by another key: unproven', async () => {
    const ordProof = await signOrdProof(new ProtoWallet(ALICE.key), ALICE.address);
    expect(
      await A.recheckPickerAddress(host({ address: BOB.address, ordProof }), 'alice', ALICE.pub, ALICE.address),
    ).toBe('changed');
    expect(await A.recheckPickerAddress(host({ address: ALICE.address }), 'alice', ALICE.pub, ALICE.address)).toBe(
      'unproven',
    );
    const forged = await signOrdProof(new ProtoWallet(BOB.key), ALICE.address);
    expect(
      await A.recheckPickerAddress(
        host({ address: ALICE.address, ordProof: forged }),
        'alice',
        ALICE.pub,
        ALICE.address,
      ),
    ).toBe('unproven');
    expect(
      await A.recheckPickerAddress(host({ error: 'no-ord-address' }, 404), 'alice', ALICE.pub, ALICE.address),
    ).toBe('changed');
    expect(await A.recheckPickerAddress(host({}, 503), 'alice', ALICE.pub, ALICE.address)).toBe('unreachable');
  });
});

type Sent = { tokenId: string; recipients: { amount: bigint; destination: { address: string } }[] };
type Wallet = import('./pay').PayDeps['wallet'];
type SendStub = (i: Sent, w: Wallet) => Promise<{ txid?: string; error?: string }>;
/** A send that reached the wallet's own signing before it failed. */
const reached = (w: Wallet) => w.createAction({ description: 'token send' });
const payDeps = (opts: { held?: bigint; send?: SendStub; wallet?: object } = {}) => {
  const sent: Sent[] = [];
  const deps: import('./pay').PayDeps = {
    balances: async () => [{ id: TOKEN, all: { confirmed: opts.held ?? 1000n, pending: 0n } }] as never,
    feeDetails: async () => ({}),
    send: async (w, input) => {
      sent.push(input);
      return opts.send ? opts.send(input, w) : { txid: 'ff'.repeat(32) };
    },
    wallet: (opts.wallet ?? { createAction: async () => ({}) }) as never,
  };
  return { deps, sent };
};

describe('paying a batch (contract §4)', () => {
  test('one transaction: one output of amountRaw per voucher, to each pickerAddress', async () => {
    const { deps, sent } = payDeps();
    const b = { drop: drop(), vouchers: [voucher(ALICE), voucher(BOB)] };
    expect(await P.payBatch(deps, b)).toEqual({ kind: 'paid', txid: 'ff'.repeat(32) });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      tokenId: TOKEN,
      recipients: [
        { amount: 5n, destination: { address: ALICE.address } },
        { amount: 5n, destination: { address: BOB.address } },
      ],
    });
  });
  test("can't fund: refused with a clear message, nothing sent", async () => {
    const { deps, sent } = payDeps({ held: 9n });
    const r = await P.payBatch(deps, { drop: drop(), vouchers: [voucher(ALICE), voucher(BOB)] });
    expect(r).toMatchObject({ kind: 'refused', message: P.cantFund('SCAM') });
    expect(sent).toHaveLength(0);
  });
  test('the send itself says insufficient-tokens: refused, not uncertain', async () => {
    const { deps } = payDeps({ send: async () => ({ error: 'insufficient-valid-tokens' }) });
    expect((await P.payBatch(deps, { drop: drop(), vouchers: [voucher(ALICE)] })).kind).toBe('refused');
  });
  test('a throw or an unknown error after signing: uncertain (may have been broadcast)', async () => {
    const thrown = payDeps({
      send: async (_i, w) => {
        await reached(w);
        throw new Error('socket hang up');
      },
    });
    expect((await P.payBatch(thrown.deps, { drop: drop(), vouchers: [voucher(ALICE)] })).kind).toBe('uncertain');
    const odd = payDeps({ send: async (_i, w) => (await reached(w), { error: 'broadcast-timeout' }) });
    expect((await P.payBatch(odd.deps, { drop: drop(), vouchers: [voucher(ALICE)] })).kind).toBe('uncertain');
  });
  test('the wallet itself says nothing went out (locked, declined, short of BSV): refused, whatever the words', async () => {
    const wallet = { createAction: () => Promise.reject(Object.assign(new Error('x'), { notSent: true })) };
    for (const send of [
      async (_i: Sent, w: Wallet) =>
        reached(w).then(
          () => ({}),
          () => ({ error: 'Wallet not available' }),
        ),
      async (_i: Sent, w: Wallet) => (await reached(w), {}),
    ]) {
      const { deps } = payDeps({ wallet, send });
      const r = await P.payBatch(deps, { drop: drop(), vouchers: [voucher(ALICE)] });
      expect(r.kind).toBe('refused');
      expect((r as { message: string }).message).toMatch(/Nothing was sent\.$/);
    }
  });
  test('an unproven failure never says that nothing was sent', async () => {
    const { deps } = payDeps({ send: async (_i, w) => (await reached(w), { error: 'tokens-queued' }) });
    const r = await P.payBatch(deps, { drop: drop(), vouchers: [voucher(ALICE)] });
    expect(r.kind).toBe('uncertain');
    expect((r as { message: string }).message).not.toMatch(/nothing was sent/i);
  });
  test('an indexer fee address that is not the token’s own: refused before anything is signed', async () => {
    const { deps, sent } = payDeps();
    deps.feeDetails = async () => ({ fee_address: BOB.address, fee_per_output: 1000 });
    expect((await P.payBatch(deps, { drop: drop(), vouchers: [voucher(ALICE)] })).kind).toBe('refused');
    expect(sent).toHaveLength(0);
  });
});

/** The game's API and the dropper's wallet, offline. */
const game = (vouchers: import('./voucher').Voucher[], opts: { paidStatus?: number; drops?: unknown[] } = {}) => {
  const reports: Record<string, unknown>[] = [];
  const f = async (u: string, init?: RequestInit) => {
    if (u.includes('/vouchers?')) return new Response(JSON.stringify({ drops: opts.drops ?? [drop()], vouchers }));
    if (u.endsWith('/vouchers/paid') && init?.method === 'POST') {
      reports.push(JSON.parse(String(init.body)));
      return new Response('{}', { status: opts.paidStatus ?? 200 });
    }
    return new Response('{}', { status: 404 });
  };
  return { f, reports };
};

const engine = (
  f: import('./api').Fetch,
  pay: import('./pay').PayDeps | null,
  extra: Partial<import('./engine').EngineDeps> = {},
): import('./engine').EngineDeps => ({
  account: ACCOUNT,
  idKey: ME,
  wallet: new ProtoWallet(DROPPER),
  fetch: f,
  pay,
  live: !!pay,
  now: () => NOW,
  recheck: async () => 'ok',
  pause: async () => undefined,
  gamePubkey: GAME_PUB,
  ...extra,
});

describe('a drops check (contract §6, §7, §8)', () => {
  test('TEST mode: the sheet is offered, nothing is paid, granted or reported', async () => {
    const { f, reports } = game([voucher(ALICE), voucher(BOB)]);
    const r = await E.runDrops(engine(f, null));
    expect(r.sheets).toHaveLength(1);
    expect(r.sheets[0].offerGrant).toBe(true);
    expect(r.sheets[0].batch.vouchers).toHaveLength(2);
    const paid = await E.payFromSheet(engine(f, null), r.sheets[0].batch, { grant: true, blocked: [] });
    expect(paid).toEqual({ notice: E.TEST_NOTICE, paid: false });
    expect(S.loadDrops(ACCOUNT).grants).toHaveLength(0);
    expect(reports).toHaveLength(0);
  });

  test('sheet → pay with the tick: paid, reported, and the next batch pays with no sheet', async () => {
    const first = [voucher(ALICE), voucher(BOB)];
    const g1 = game(first);
    const { deps, sent } = payDeps();
    const r = await E.runDrops(engine(g1.f, deps));
    const res = await E.payFromSheet(engine(g1.f, deps), r.sheets[0].batch, { grant: true, blocked: [] });
    expect(res.paid).toBe(true);
    expect(g1.reports).toHaveLength(1);
    expect(S.loadDrops(ACCOUNT).reports).toHaveLength(0);
    expect(S.liveGrant(S.loadDrops(ACCOUNT), 'drop-1', NOW)?.remainingCount).toBe(8);

    const carol = picker();
    const g2 = game([...first, voucher(carol)]);
    const r2 = await E.runDrops(engine(g2.f, deps));
    expect(r2.sheets).toHaveLength(0);
    expect(r2.notices[0]).toContain("Paid 1 pickup from your drop 'Corner shop'");
    expect(sent).toHaveLength(2);
    expect(sent[1].recipients.map((x) => x.destination.address)).toEqual([carol.address]);
    expect(S.liveGrant(S.loadDrops(ACCOUNT), 'drop-1', NOW)?.remainingCount).toBe(7);
  });

  test('a batch the grant does not cover (amount changed) shows the sheet', async () => {
    mem.clear();
    let s = S.setGrant(S.emptyState(), S.makeGrant(drop(), 0, NOW)!);
    S.saveDrops(ACCOUNT, s);
    const { f } = game([voucher(ALICE, { amountRaw: '7' })], { drops: [drop({ perPickupRaw: '7' })] });
    const { deps, sent } = payDeps();
    const r = await E.runDrops(engine(f, deps));
    expect(r.sheets).toHaveLength(1);
    expect(r.sheets[0].offerGrant).toBe(false);
    expect(sent).toHaveLength(0);
    s = S.loadDrops(ACCOUNT);
    expect(s.grants).toHaveLength(1);
  });

  test("can't fund under a grant: refused with a notice, nothing reported, still pending", async () => {
    S.saveDrops(ACCOUNT, S.setGrant(S.emptyState(), S.makeGrant(drop(), 0, NOW)!));
    const { f, reports } = game([voucher(ALICE), voucher(BOB)]);
    const { deps, sent } = payDeps({ held: 5n });
    const r = await E.runDrops(engine(f, deps));
    expect(r.notices[0]).toContain(P.cantFund('SCAM'));
    expect(sent).toHaveLength(0);
    expect(reports).toHaveLength(0);
    expect(S.loadDrops(ACCOUNT).paid).toEqual({});
    expect(S.liveGrant(S.loadDrops(ACCOUNT), 'drop-1', NOW)?.remainingCount).toBe(10);
  });

  test('a batch that may have gone out counts against the grant, from before it is sent', async () => {
    S.saveDrops(ACCOUNT, S.setGrant(S.emptyState(), S.makeGrant(drop(), 0, NOW)!));
    const left = () => S.liveGrant(S.loadDrops(ACCOUNT), 'drop-1', NOW)?.remainingCount;
    let during: number | undefined;
    const { deps } = payDeps({
      send: async (_i, w) => {
        during = left();
        await reached(w);
        throw new Error('timed out');
      },
    });
    await E.runDrops(engine(game([voucher(ALICE), voucher(BOB)]).f, deps));
    expect(during).toBe(8);
    expect(left()).toBe(8);
    expect(S.loadDrops(ACCOUNT).uncertain).toHaveLength(1);
  });

  test('a batch the wallet never sent goes back on the grant and stays payable', async () => {
    S.saveDrops(ACCOUNT, S.setGrant(S.emptyState(), S.makeGrant(drop(), 0, NOW)!));
    const wallet = { createAction: () => Promise.reject(Object.assign(new Error('locked'), { notSent: true })) };
    const { deps } = payDeps({ wallet, send: async (_i, w) => (await reached(w), {}) });
    await E.runDrops(engine(game([voucher(ALICE), voucher(BOB)]).f, deps));
    expect(S.liveGrant(S.loadDrops(ACCOUNT), 'drop-1', NOW)?.remainingCount).toBe(10);
    expect(S.loadDrops(ACCOUNT).uncertain).toEqual([]);
  });

  test('a grant stopped, or stopped and ticked again, while a batch is being paid stays as the person left it', async () => {
    const run = async (after: 'none' | 'new', send: () => Promise<{ error?: string; txid?: string }>) => {
      S.saveDrops(ACCOUNT, S.setGrant(S.emptyState(), S.makeGrant(drop(), 0, NOW)!));
      const { deps } = payDeps({
        send: async (_i, w) => {
          await reached(w);
          S.updateDrops(ACCOUNT, (s) => S.revokeGrant(s, 'drop-1'));
          if (after === 'new') S.updateDrops(ACCOUNT, (s) => S.setGrant(s, S.makeGrant(drop({ cap: 4 }), 0, NOW + 1)!));
          return send();
        },
      });
      await E.runDrops(engine(game([voucher(ALICE), voucher(BOB)]).f, deps));
      return S.loadDrops(ACCOUNT).grants.map((g) => g.remainingCount);
    };
    const refused = async () => ({ error: 'insufficient-tokens' });
    expect(await run('none', refused)).toEqual([]);
    expect(await run('none', async () => ({ txid: 'ff'.repeat(32) }))).toEqual([]);
    expect(await run('new', refused)).toEqual([4]);
  });

  describe('a standing grant is checked and held in one step, on what is stored at that moment', () => {
    const grantNow = (at = NOW) => S.setGrant(S.emptyState(), S.makeGrant(drop(), 0, at)!);
    const revoke = () => void S.updateDrops(ACCOUNT, (s) => S.revokeGrant(s, 'drop-1'));
    /** One run with something done while the list is fetched, or while a picker is looked up again. */
    const run = async (when: 'fetch' | 'recheck', act: () => void) => {
      S.saveDrops(ACCOUNT, grantNow());
      const g = game([voucher(ALICE), voucher(BOB)]);
      const { deps, sent } = payDeps();
      const f = async (u: string, init?: RequestInit) => {
        if (when === 'fetch' && u.includes('/vouchers?')) act();
        return g.f(u, init);
      };
      const recheck = async () => {
        if (when === 'recheck') act();
        return 'ok' as const;
      };
      return { r: await E.runDrops(engine(f, deps, { recheck })), sent };
    };

    test('stopped while the list is fetched, or during the look-up: nothing is paid, the sheet asks', async () => {
      for (const when of ['fetch', 'recheck'] as const) {
        const { r, sent } = await run(when, revoke);
        expect(sent).toHaveLength(0);
        expect(r.sheets).toHaveLength(1);
        expect(r.sheets[0].offerGrant).toBe(true);
        expect(S.loadDrops(ACCOUNT).uncertain).toEqual([]);
      }
    });

    test('stopped and ticked again meanwhile: not the grant this run began with, so it asks', async () => {
      const again = () => void S.updateDrops(ACCOUNT, (s) => S.setGrant(s, S.makeGrant(drop(), 0, NOW + 5)!));
      const { r, sent } = await run('recheck', again);
      expect(sent).toHaveLength(0);
      expect(r.sheets).toHaveLength(1);
    });

    test('a picker blocked mid-run is left out; the rest is paid and counted', async () => {
      const { r, sent } = await run('recheck', () => void S.updateDrops(ACCOUNT, (s) => S.block(s, BOB.pub)));
      expect(sent.map((x) => x.recipients.map((y) => y.destination.address))).toEqual([[ALICE.address]]);
      expect(r.sheets).toHaveLength(0);
      expect(S.liveGrant(S.loadDrops(ACCOUNT), 'drop-1', NOW)?.remainingCount).toBe(9);
    });

    test('two runs at once pay each pickup once', async () => {
      S.saveDrops(ACCOUNT, grantNow());
      const g = game([voucher(ALICE), voucher(BOB)]);
      const { deps, sent } = payDeps({
        send: async () => {
          await new Promise((r) => setTimeout(r, 5));
          return { txid: 'ff'.repeat(32) };
        },
      });
      const [a, b] = await Promise.all([E.runDrops(engine(g.f, deps)), E.runDrops(engine(g.f, deps))]);
      expect(sent).toHaveLength(1);
      expect([...a.sheets, ...b.sheets]).toHaveLength(0);
      expect(S.liveGrant(S.loadDrops(ACCOUNT), 'drop-1', NOW)?.remainingCount).toBe(8);
      expect(S.loadDrops(ACCOUNT).uncertain).toEqual([]);
    });

    test('while a batch is being paid its pickups are held; a crash there leaves them held', async () => {
      S.saveDrops(ACCOUNT, grantNow());
      const v = voucher(ALICE);
      let during: string[] = [];
      const { deps } = payDeps({
        send: async () => {
          during = [...S.heldVoucherIds(S.loadDrops(ACCOUNT))];
          return { txid: 'ff'.repeat(32) };
        },
      });
      await E.runDrops(engine(game([v]).f, deps));
      expect(during).toEqual([v.voucherId]);
    });

    test('a hold that cannot be stored pays nothing by itself', async () => {
      S.saveDrops(ACCOUNT, grantNow());
      const { deps, sent } = payDeps();
      const ls = globalThis.localStorage;
      const setItem = ls.setItem;
      ls.setItem = () => {
        throw new Error('full');
      };
      const r = await E.runDrops(engine(game([voucher(ALICE)]).f, deps)).finally(() => (ls.setItem = setItem));
      expect(sent).toHaveLength(0);
      expect(r.sheets).toHaveLength(1);
    });
  });

  test('a lost report stays queued and is retried on the next check until the game records it', async () => {
    const vs = [voucher(ALICE)];
    const down = game(vs, { paidStatus: 503 });
    const { deps } = payDeps();
    const r = await E.runDrops(engine(down.f, deps));
    await E.payFromSheet(engine(down.f, deps), r.sheets[0].batch, { grant: false, blocked: [] });
    expect(down.reports).toHaveLength(A.REPORT_TRIES);
    expect(S.loadDrops(ACCOUNT).reports).toHaveLength(1);
    // Paid locally, so the still-pending voucher is never paid twice.
    const again = await E.runDrops(engine(down.f, deps));
    expect(again.sheets).toHaveLength(0);
    const up = game(vs);
    await E.runDrops(engine(up.f, deps));
    expect(up.reports).toHaveLength(1);
    expect(up.reports[0].vouchers).toEqual([vs[0].voucherId]);
    expect(S.loadDrops(ACCOUNT).reports).toHaveLength(0);
  });

  test('a picker whose signed address changed is refused; a blocked picker is skipped', async () => {
    const a = voucher(ALICE);
    const b = voucher(BOB);
    S.saveDrops(ACCOUNT, S.block(S.emptyState(), BOB.pub));
    const { f } = game([a, b]);
    const r = await E.runDrops(engine(f, null, { recheck: async () => 'changed' }));
    expect(r.sheets).toHaveLength(0);
    expect(r.refused).toEqual([{ voucherId: a.voucherId, reason: V.REFUSE.ordMismatch }]);
  });

  test('a voucher not signed by the game key is refused, never offered', async () => {
    const { f } = game([voucher(ALICE, {}, PrivateKey.fromRandom())]);
    const r = await E.runDrops(engine(f, null));
    expect(r.sheets).toHaveLength(0);
    expect(r.refused[0].reason).toBe(V.REFUSE.sig);
  });

  test('checks only for an account with a $handle that has connected Scam City', () => {
    expect(E.eligible('alice', ['https://scammerscartel.com'])).toBe(true);
    expect(E.eligible('alice', ['www.scammerscartel.com'])).toBe(true);
    expect(E.eligible('', ['scammerscartel.com'])).toBe(false);
    expect(E.eligible('alice', ['scammerscartel.com.evil.example', 'bchatx.com'])).toBe(false);
  });
});

describe('copy: no prices, no wagering or investment words', () => {
  const words =
    /\b(prizes?|win|wins|winner|winning|stakes?|staking|payouts?|buy|buying|sell|selling|value|returns?)\b/i;
  const strings = (path: string) => {
    const src = readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    const out: string[] = [];
    for (const m of src.matchAll(/'([^'\n]*)'|`([^`\n]*)`|"([^"\n]*)"|>([^<>{}\n]+)</g))
      out.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
    // Module paths ('../airdrops/heldBalances') are not copy.
    return out.filter((s) => !/^[.@][\w./@-]*$/.test(s));
  };
  test.each(['./DropPaySheet.tsx', './DropsScreen.tsx', './DropsHost.tsx', './engine.ts', './pay.ts', './voucher.ts'])(
    '%s',
    (file) => {
      for (const s of strings(file)) {
        expect([s, words.exec(s)?.[0] ?? null]).toEqual([s, null]);
        expect([s, storeBannedWord(s)]).toEqual([s, null]);
        expect(s).not.toMatch(/[$£€]\s?\d/);
      }
    },
  );
  test('the sheet title and the tick read as the contract says', () => {
    expect(Sheet.sheetTitle(2, 'Corner shop', '5', 0, 'SCAM')).toBe(
      "Pay 2 pickups from your drop 'Corner shop': 2 × 5 SCAM",
    );
    expect(Sheet.grantLabel(10)).toBe('Pay pickups from this drop without asking, up to 10');
  });
});
