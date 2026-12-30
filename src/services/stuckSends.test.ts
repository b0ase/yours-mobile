import { describe, expect, test } from 'bun:test';
import { captureConsole, msgOf } from '../testing/captureConsole';
import {
  GIVE_UP_MS,
  MIN_ATTEMPTS,
  NOSEND_COPY_GIVE_UP_MS,
  releaseStuckSends,
  releasedMessage,
  releasedTitle,
  stuckVerdict,
  type QueuedSend,
} from './stuckSends';

const T = (c: string) => c.repeat(64);
const NOW = 1_800_000_000_000;
const q = (over: Partial<QueuedSend> = {}): QueuedSend => ({
  transactionId: 1,
  txid: T('a'),
  createdAt: NOW - GIVE_UP_MS - 1,
  attempts: MIN_ATTEMPTS,
  description: 'Mint VexVoid Clip',
  ...over,
});

describe('stuckVerdict', () => {
  test('waits while young or barely tried', () => {
    expect(stuckVerdict({ createdAt: NOW - 60_000, attempts: 50 }, NOW)).toBe('wait');
    expect(stuckVerdict({ createdAt: NOW - GIVE_UP_MS * 3, attempts: MIN_ATTEMPTS - 1 }, NOW)).toBe('wait');
    expect(stuckVerdict({ createdAt: NaN, attempts: 99 }, NOW)).toBe('wait');
  });
  test('gives up when old and retried enough', () => {
    expect(stuckVerdict({ createdAt: NOW - GIVE_UP_MS, attempts: MIN_ATTEMPTS }, NOW)).toBe('give-up');
  });
  test("another device's payment kept here as 'nosend' (never sent from here, no attempts counted): a week, by age alone", () => {
    expect(NOSEND_COPY_GIVE_UP_MS).toBe(7 * 24 * 3_600_000);
    expect(stuckVerdict({ createdAt: NOW - NOSEND_COPY_GIVE_UP_MS, attempts: 0, reqStatus: 'nosend' }, NOW)).toBe(
      'give-up',
    );
    expect(stuckVerdict({ createdAt: NOW - NOSEND_COPY_GIVE_UP_MS + 1, attempts: 0, reqStatus: 'nosend' }, NOW)).toBe(
      'wait',
    );
    // Not at the sending device's own 24 h, however many attempts are recorded: that device may still be sending it.
    expect(stuckVerdict({ createdAt: NOW - GIVE_UP_MS * 2, attempts: 99, reqStatus: 'nosend' }, NOW)).toBe('wait');
    expect(stuckVerdict({ createdAt: NaN, attempts: 0, reqStatus: 'nosend' }, NOW)).toBe('wait');
    // Any other request still needs its attempts.
    expect(stuckVerdict({ createdAt: NOW - GIVE_UP_MS * 3, attempts: 0, reqStatus: 'sending' }, NOW)).toBe('wait');
  });
});

describe('releaseStuckSends', () => {
  const run = (queued: QueuedSend[], known: (t: string) => Promise<boolean>) => {
    const cancelled: string[] = [];
    const p = releaseStuckSends({
      listQueued: async () => queued,
      knownOnChain: known,
      cancel: async (s) => void cancelled.push(s.txid),
      now: () => NOW,
      log: () => undefined,
    });
    return p.then((r) => ({ r, cancelled }));
  };

  test('cancels an old queued send the network has no copy of', async () => {
    const { r, cancelled } = await run([q()], async () => false);
    expect(cancelled).toEqual([T('a')]);
    expect(r.released.map((s) => s.txid)).toEqual([T('a')]);
  });

  test('never cancels one the network has (it landed, like 36582df1…)', async () => {
    const { r, cancelled } = await run([q()], async () => true);
    expect(cancelled).toEqual([]);
    expect(r.kept).toEqual([T('a')]);
  });

  test("a 'nosend' copy the network has, or may have, is never cancelled; one it has no copy of is", async () => {
    const copy = q({ attempts: 0, reqStatus: 'nosend', createdAt: NOW - NOSEND_COPY_GIVE_UP_MS });
    expect((await run([copy], async () => true)).cancelled).toEqual([]);
    expect(
      (
        await run([copy], async () => {
          throw new Error('offline');
        })
      ).cancelled,
    ).toEqual([]);
    expect((await run([copy], async () => false)).cancelled).toEqual([T('a')]);
  });

  test('fails closed when the chain check throws', async () => {
    const { cancelled } = await run([q()], async () => {
      throw new Error('offline');
    });
    expect(cancelled).toEqual([]);
  });

  test('leaves young sends and non-txids alone, without even checking the chain', async () => {
    let checks = 0;
    const { cancelled } = await run([q({ createdAt: NOW - 1000 }), q({ txid: 'ref-not-a-txid' })], async () => {
      checks++;
      return false;
    });
    expect(cancelled).toEqual([]);
    expect(checks).toBe(0);
  });

  test('a listing error is reported, not thrown', async () => {
    const { result: r, logs } = await captureConsole(() =>
      releaseStuckSends({
        listQueued: async () => {
          throw new Error('db closed');
        },
        knownOnChain: async () => false,
        cancel: async () => undefined,
      }),
    );
    expect(r.error).toBe('db closed');
    expect(r.released).toEqual([]);
    // Logged once, as the error it is.
    expect(logs.warn).toEqual([]);
    expect(logs.error).toHaveLength(1);
    expect(logs.error[0][0]).toBe('[stuckSends] failed:');
    expect(msgOf(logs.error[0][1])).toBe('db closed');
  });

  test('one failing cancel does not stop the rest', async () => {
    const { result: r, logs } = await captureConsole(() =>
      releaseStuckSends({
        listQueued: async () => [q({ txid: T('b') }), q({ txid: T('c') })],
        knownOnChain: async () => false,
        cancel: async (s) => {
          if (s.txid === T('b')) throw new Error('locked');
        },
        now: () => NOW,
        log: () => undefined,
      }),
    );
    expect(r.released.map((s) => s.txid)).toEqual([T('c')]);
    expect(r.error).toBeUndefined();
    // The failed cancel is a warning for that one send only; it stays queued.
    expect(logs.error).toEqual([]);
    expect(logs.warn).toHaveLength(1);
    expect(logs.warn[0].slice(0, 2)).toEqual(['[stuckSends] cancel failed for', T('b')]);
    expect(msgOf(logs.warn[0][2])).toBe('locked');
  });
});

test('releasedMessage is plain', () => {
  expect(releasedMessage([{ description: 'Mint clip' }])).toContain('"Mint clip" never reached the network');
  expect(releasedMessage([{}, {}])).toContain('2 payments');
  expect(releasedMessage([{}])).toContain('spendable again');
  // Another device's: its coins wait for the chain check, so it doesn't say they can be spent yet.
  // and whoever made it may still send it, so never "nothing was paid", also when it is one of several.
  const held = { reqStatus: 'nosend', description: 'Rent' };
  expect(releasedMessage([held])).toBe(
    'Your wallet has stopped waiting for "Rent". It hasn’t reached the network as far as this wallet can see. ' +
      'The money shows again once your wallet has checked it.',
  );
  for (const list of [[held], [held, {}]]) {
    expect(releasedMessage(list)).not.toMatch(/nothing was paid|never reached|spendable again/i);
    expect(releasedTitle(list)).toBe('Payment not seen on the network');
  }
  expect(releasedTitle([{}])).toBe('Payment cancelled');
});

describe('releaseStuckSends with a remote active store', () => {
  test('skips without reading, cancelling or reporting an error', async () => {
    let read = false;
    const r = await releaseStuckSends({
      listQueued: async () => {
        read = true;
        return [q()];
      },
      knownOnChain: async () => false,
      cancel: async () => {
        throw new Error('must not cancel');
      },
      available: () => false,
      now: () => NOW,
    });
    expect(read).toBe(false);
    expect(r.error).toBeUndefined();
    expect(r.skipped).toBeTruthy();
    expect(r.released).toEqual([]);
  });
});

import { resolveUnsent } from './stuckSends';

describe('resolveUnsent: send now or cancel one queued send by hand', () => {
  const TX = 'b6963e8c3bb87bf0609e607017748fe578ff3b3920811630fdb26d9897ec3a23';
  const q = { transactionId: 7, txid: TX, createdAt: 0, attempts: 0, description: 'bVideoX: 3 private video records' };
  const deps = (known: boolean | 'throw', cancelled: unknown[] = [], sent: number[] = []) => ({
    listQueued: async () => [q],
    knownOnChain: async () => {
      if (known === 'throw') throw new Error('woc down');
      return known;
    },
    cancel: async (s: unknown) => void cancelled.push(s),
    sendWaiting: async () => void sent.push(1),
  });
  test('cancel releases a send the network never got', async () => {
    const c: unknown[] = [];
    expect(await resolveUnsent(deps(false, c), TX, 'cancel')).toEqual({ ok: true, txid: TX, result: 'cancelled' });
    expect(c).toHaveLength(1);
  });
  test('cancel keeps a send the network has, or when the check fails', async () => {
    const c: unknown[] = [];
    expect((await resolveUnsent(deps(true, c), TX, 'cancel')).ok).toBe(false);
    expect((await resolveUnsent(deps('throw', c), TX, 'cancel')).ok).toBe(false);
    expect(c).toHaveLength(0);
  });
  test('send runs SendWaiting and reports', async () => {
    const s: number[] = [];
    expect(await resolveUnsent(deps(false, [], s), TX, 'send')).toEqual({ ok: true, txid: TX, result: 'still-queued' });
    expect(s).toHaveLength(1);
  });
  test('refuses a txid that is not queued', async () => {
    const r = await resolveUnsent(deps(false), 'a'.repeat(64), 'cancel');
    expect(r.ok).toBe(false);
  });
});

describe("task 54 round 2: a held payment (restored as 'nosend') goes out only on the user's Send now", () => {
  const TX = 'c'.repeat(64);
  const held = { transactionId: 9, txid: TX, createdAt: 0, attempts: 0, reqStatus: 'nosend', description: 'Rent' };
  const deps = (o: { paused?: boolean; onChain?: () => boolean; sendThrows?: boolean } = {}) => {
    const calls = { sendWith: [] as string[], sendWaiting: 0 };
    let posted = false;
    return {
      calls,
      d: {
        listQueued: async () => [held],
        knownOnChain: async () => (o.onChain ? o.onChain() : posted),
        cancel: async () => undefined,
        sendWaiting: async () => void calls.sendWaiting++,
        sendWith: async (txid: string) => {
          calls.sendWith.push(txid);
          if (o.sendThrows) throw new Error('broadcast refused');
          posted = true;
        },
        assertSpending: async () => {
          if (o.paused) throw new Error('Payments are paused for now');
        },
      },
    };
  };
  test('Send now posts exactly that payment (sendWith), not SendWaiting', async () => {
    const { d, calls } = deps();
    expect(await resolveUnsent(d, TX, 'send', { confirmed: true })).toEqual({
      ok: true,
      txid: TX,
      result: 'network-may-have-it',
    });
    expect(calls).toEqual({ sendWith: [TX], sendWaiting: 0 });
  });
  test('refused while spending is paused: nothing posted', async () => {
    const { d, calls } = deps({ paused: true });
    expect(await resolveUnsent(d, TX, 'send', { confirmed: true })).toEqual({
      ok: false,
      txid: TX,
      error: 'Payments are paused for now',
    });
    expect(calls).toEqual({ sendWith: [], sendWaiting: 0 });
  });
  test('a refused post is reported as not sent', async () => {
    const { d } = deps({ sendThrows: true });
    expect(await resolveUnsent(d, TX, 'send', { confirmed: true })).toEqual({
      ok: false,
      txid: TX,
      error: 'It was not sent: broadcast refused',
    });
  });
  test('without a way to post it, it is not sent (and SendWaiting, which ignores it, is not pretended)', async () => {
    const { d, calls } = deps();
    const { sendWith: _omit, ...noSend } = d;
    expect((await resolveUnsent(noSend, TX, 'send', { confirmed: true })).ok).toBe(false);
    expect(calls).toEqual({ sendWith: [], sendWaiting: 0 });
  });
  test('Cancel still releases it when the network has no copy', async () => {
    const { d, calls } = deps({ onChain: () => false });
    // Held here and not let go here: whoever made it may still send it, so it is cancelled on this device only.
    expect(await resolveUnsent(d, TX, 'cancel')).toEqual({ ok: true, txid: TX, result: 'cancelled', elsewhere: true });
    expect(calls.sendWith).toEqual([]);
  });
});

import { P2PKH, PrivateKey, Transaction, Utils } from '@bsv/sdk';
import {
  createUnsentVisibility,
  decodePayment,
  listQueuedSends,
  NEEDS_CONFIRMATION,
  NEVER_SEEN,
  unsentOutcomeText,
  NOSEND_COPY_GIVE_UP_MS,
  stuckVerdict,
  visibleUnsent,
} from './stuckSends';

describe('task 54 round 3 (d): a held payment shows what its own bytes pay, and goes out only once confirmed', () => {
  const TX = 'e'.repeat(64);
  const held = { transactionId: 3, txid: TX, createdAt: 0, attempts: 0, reqStatus: 'nosend' };
  test('Send now without confirmation: refused, nothing posted (a row a backup made look like ours included)', async () => {
    const sent: string[] = [];
    const d = {
      listQueued: async () => [{ ...held, queuedHere: true, description: 'Rent (from the backup)' }],
      knownOnChain: async () => false,
      cancel: async () => undefined,
      sendWaiting: async () => undefined,
      sendWith: async (t: string) => void sent.push(t),
    };
    expect(await resolveUnsent(d, TX, 'send')).toEqual({ ok: false, txid: TX, error: NEEDS_CONFIRMATION });
    expect(sent).toEqual([]);
    expect((await resolveUnsent(d, TX, 'send', { confirmed: true })).ok).toBe(true);
    expect(sent).toEqual([TX]);
  });

  const stranger = new P2PKH().lock(PrivateKey.fromRandom().toAddress());
  const change = new P2PKH().lock(PrivateKey.fromRandom().toAddress());
  const pay = () => {
    const t = new Transaction();
    t.addInput({ sourceTXID: 'f'.repeat(64), sourceOutputIndex: 0, unlockingScript: change, sequence: 0xffffffff });
    t.addOutput({ lockingScript: stranger, satoshis: 20_000 });
    t.addOutput({ lockingScript: change, satoshis: 79_000 });
    return t;
  };
  test("decodePayment: the recipients are the outputs that aren't the wallet's, with their address and amount", async () => {
    const t = pay();
    const r = await decodePayment(t.toBinary(), (_vout, script) => script === change.toHex());
    expect(r).toEqual({
      recipients: [{ to: Utils.toBase58Check(stranger.chunks[2].data!, [0]), sats: 20_000 }],
      amountSats: 20_000,
    });
    expect(await decodePayment([1, 2, 3], () => false)).toBeUndefined();
  });
  const queueStore = (t: Transaction, rows: { vout: number; change: boolean; basketId: number | null }[]) => ({
    findTransactions: async () => [
      { transactionId: 1, txid: t.id('hex'), created_at: new Date(0), description: 'Coffee', satoshis: -5 },
    ],
    findProvenTxReqs: async () => [{ status: 'nosend', attempts: 0, rawTx: t.toBinary() }],
    findOutputs: async () => rows,
  });
  /** This wallet's keys derive only the change script (inboundSync walletOwnership in the app). */
  const owns = async (_row: never, script: string) => script === change.toHex();
  test("listQueuedSends: amount and recipients from the request's bytes (not the row's), and queuedHere from this device's marks", async () => {
    const t = pay();
    const sp = queueStore(t, [
      { vout: 1, change: true, basketId: 1 },
      { vout: 0, change: false, basketId: null },
    ]);
    const [q] = await listQueuedSends(sp, () => false, owns);
    expect([q.amountSats, q.recipients?.length, q.queuedHere, q.satoshis]).toEqual([20_000, 1, false, -5]);
    expect((await listQueuedSends(sp, (x) => x === t.id('hex'), owns))[0].queuedHere).toBe(true);
  });
  test("round 4 (4): a backup that marks the recipient's output as the wallet's change doesn't hide it: our keys decide", async () => {
    const t = pay();
    const sp = queueStore(t, [
      { vout: 0, change: true, basketId: 1 }, // the stranger's output, flagged as change by the backup
      { vout: 1, change: true, basketId: 1 },
    ]);
    const [q] = await listQueuedSends(sp, () => false, owns);
    expect([q.amountSats, q.recipients?.map((r) => r.sats)]).toEqual([20_000, [20_000]]);
    // Without a way to tell, nothing counts as ours: every output is shown as paid out.
    expect((await listQueuedSends(sp))[0].amountSats).toBe(99_000);
  });

  test("round 5 (4): another device's sent-but-unconfirmed copy ('unproven' + request 'nosend') is listed as elsewhere; this device's own sent one is not", async () => {
    const t = pay();
    const mk = (status: string, req: string) => ({
      findTransactions: async (a: { partial: Record<string, unknown> }) =>
        a.partial.status === status
          ? [{ transactionId: 1, txid: t.id('hex'), created_at: new Date(0), description: 'Coffee', satoshis: -5 }]
          : [],
      findProvenTxReqs: async () => [{ status: req, attempts: 0, rawTx: t.toBinary() }],
      findOutputs: async () => [{ vout: 1, change: true, basketId: 1 }],
    });
    const [q] = await listQueuedSends(mk('unproven', 'nosend'), () => false, owns);
    expect([q.elsewhere, q.amountSats, q.reqStatus]).toEqual([true, 20_000, 'nosend']);
    expect(await listQueuedSends(mk('unproven', 'unmined'), () => false, owns)).toEqual([]);
    // Shown to the user only once the network has no copy (a failed check keeps it off the list).
    expect(await visibleUnsent([q], async () => true)).toEqual([]);
    expect(await visibleUnsent([q], async () => false)).toEqual([q]);
    expect(
      await visibleUnsent([q], async () => {
        throw new Error('woc down');
      }),
    ).toEqual([]);
    // Given up on after the held-copy window like any other, by the same review.
    expect(stuckVerdict({ ...q, createdAt: 0 }, NOSEND_COPY_GIVE_UP_MS + 1)).toBe('give-up');
  });

  const elsewhereStore = (t: Transaction) => ({
    findTransactions: async (a: { partial: Record<string, unknown> }) =>
      a.partial.status === 'unproven'
        ? [{ transactionId: 1, txid: t.id('hex'), created_at: new Date(0), description: 'x', satoshis: -5 }]
        : [],
    findProvenTxReqs: async () => [{ status: 'nosend', attempts: 0, rawTx: t.toBinary() }],
    findOutputs: async () => [{ vout: 1, change: true, basketId: 1 }],
  });
  test("round 6 (d): this device's own withheld payment a backup marks as sent is not listed as another device's", async () => {
    const t = pay();
    expect(await listQueuedSends(elsewhereStore(t), () => false, owns, { heldHere: (x) => x === t.id('hex') })).toEqual(
      [],
    );
    const [q] = await listQueuedSends(elsewhereStore(t), () => false, owns, { heldHere: () => false });
    expect(q.elsewhere).toBe(true);
  });
  test('round 6 (d): Send now only for one this device saw on the network; Cancel always (released here only)', async () => {
    const t = pay();
    const deps = (seen: boolean) => {
      const sent: string[] = [];
      return {
        sent,
        d: {
          listQueued: () => listQueuedSends(elsewhereStore(t), () => false, owns, { seen: () => seen }),
          knownOnChain: async () => false,
          cancel: async () => undefined,
          sendWaiting: async () => undefined,
          sendWith: async (x: string) => void sent.push(x),
        },
      };
    };
    const never = deps(false);
    expect(await resolveUnsent(never.d, t.id('hex'), 'send', { confirmed: true })).toEqual({
      ok: false,
      txid: t.id('hex'),
      error: NEVER_SEEN,
    });
    expect(never.sent).toEqual([]);
    const cancelled = await resolveUnsent(never.d, t.id('hex'), 'cancel');
    expect(cancelled).toEqual({ ok: true, txid: t.id('hex'), result: 'cancelled', elsewhere: true });
    expect(unsentOutcomeText(cancelled)).toBe('Released here. If the other device sends it, it will still go through.');
    const seen = deps(true);
    expect((await resolveUnsent(seen.d, t.id('hex'), 'send', { confirmed: true })).ok).toBe(true);
    expect(seen.sent).toEqual([t.id('hex')]);
  });
  test('round 6 (e): the network answer is reused for a few minutes, and only a few are asked per read', async () => {
    const rows = ['1', '2', '3'].map((d) => ({
      transactionId: Number(d),
      txid: d.repeat(64),
      createdAt: 0,
      attempts: 0,
      reqStatus: 'nosend',
      elsewhere: true,
    }));
    let clock = 0;
    const asked: string[] = [];
    const seen: string[] = [];
    const read = createUnsentVisibility({
      knownOnChain: async (x) => {
        asked.push(x);
        return x === rows[0].txid; // the first is on the network
      },
      onSeen: (x) => void seen.push(x),
      ttlMs: 60_000,
      maxLookups: 2,
      now: () => clock,
    });
    expect((await read(rows)).map((q) => q.txid)).toEqual([rows[1].txid]); // the third waits for a later read
    expect(asked).toEqual([rows[0].txid, rows[1].txid]);
    expect(seen).toEqual([rows[0].txid]);
    expect((await read(rows)).map((q) => q.txid)).toEqual([rows[1].txid, rows[2].txid]); // cached two, asked one
    expect(asked).toHaveLength(3);
    clock = 60_000; // reuse over: asked again
    await read(rows);
    expect(asked).toHaveLength(5);
  });
});
