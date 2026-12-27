import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { P2PKH, PrivateKey, Script, Transaction, Utils } from '@bsv/sdk';
import {
  NO_AUTO_PAY,
  chargeUnit,
  commitmentFor,
  commitmentScript,
  costLine,
  loadPrefs,
  mustPay,
  needsConfirm,
  parseSpendCharge,
  paymentOutputs,
  payForMessage,
  checkChargeSize,
  countSpendOnce,
  reserveSpend,
  sendRefused,
  sendUnclear,
  recordSpent,
  releasePayment,
  resetSessionSpend,
  savePrefs,
  sha256Hex,
  spendFloorError,
  spentThisSession,
  type MessageCharge,
  type MessageSpend,
  type SpendCharge,
  type SpendPrefs,
  type SpendUnit,
} from './roomSpend';
import { parseLookup, parseSpend, spendEnforced, spendLabel } from './tokenRooms';
import { provenNotSent } from '../../services/notSent';

const TOKEN = `${'ab'.repeat(32)}_0`;
const ISSUER = PrivateKey.fromRandom().toAddress();
const burn: MessageCharge = { unit: 'token', tokenId: TOKEN, amount: '5', to: 'burn' };
const toIssuer: MessageCharge = { unit: 'token', tokenId: TOKEN, amount: '5', to: ISSUER };
const sats: MessageCharge = { unit: 'sats', amount: '100', to: ISSUER };
const charge = (charges: MessageCharge[], exempt = false): SpendCharge => ({
  rule: 'R1',
  charges,
  unenforced: null,
  exempt,
});

/** Decode a BSV-21 inscription JSON from an output script, if any. */
const bsv21Of = (hex: string): { op?: string; id?: string; amt?: string } | null => {
  const c = Script.fromHex(hex).chunks;
  for (let i = 0; i + 2 < c.length; i++) {
    if (c[i + 2].data && Utils.toUTF8(c[i + 2].data!) === 'ord') {
      for (let j = i + 3; j + 1 < c.length; j += 2) {
        if (c[j].op === 0 && c[j + 1].data) return JSON.parse(Utils.toUTF8(c[j + 1].data!));
      }
    }
  }
  return null;
};

describe('room spend: commitment', () => {
  test('bytes match bit-sign (room-spend.ts commitmentScript)', () => {
    // Reference produced by bit-sign's commitmentScript for the same input (8 Oct 2026).
    expect(sha256Hex('gm')).toBe('a474219e5e9503c84d59500bb1bda3d9ade81e52d9fa1c234278770892a6dd74');
    expect(
      commitmentScript({
        room: 'CHAT',
        author: 'alice',
        body: sha256Hex('gm'),
        rule: '2026-10-08T10:00:00.000Z',
      }).toHex(),
    ).toBe(
      '006a223150755161374b36324d694b43747373534c4b79316b683536575755374d745552350353455403617070056243686174047479706508726f6f6d5f70617904726f6f6d044348415406617574686f7205616c69636504626f647940613437343231396535653935303363383464353935303062623162646133643961646538316535326439666131633233343237383737303839326136646437340472756c6518323032362d31302d30385431303a30303a30302e3030305a',
    );
  });
  test('commitmentFor normalises ticker, handle and trims the text', () => {
    expect(commitmentFor('$CHAT', '$Alice', '  gm  ', 'R1')).toEqual({
      room: 'CHAT',
      author: 'alice',
      body: sha256Hex('gm'),
      rule: 'R1',
    });
  });
});

describe('room spend: the tx builder includes the payment', () => {
  const c = commitmentFor('CHAT', 'alice', 'gm', 'R1');
  test('burn: a BSV-21 burn output for the amount, then the commitment', () => {
    const outs = paymentOutputs([burn], c);
    expect(outs.length).toBe(2);
    expect(bsv21Of(outs[0].lockingScript)).toEqual({ p: 'bsv-20', op: 'burn', id: TOKEN, amt: '5' } as never);
    expect(outs[1].lockingScript).toBe(commitmentScript(c).toHex());
    expect(outs[1].satoshis).toBe(0);
  });
  test('to issuer: a BSV-21 transfer locked to the issuer address', () => {
    const outs = paymentOutputs([toIssuer], c);
    expect(bsv21Of(outs[0].lockingScript)?.op).toBe('transfer');
    expect(outs[0].lockingScript.endsWith(new P2PKH().lock(ISSUER).toHex())).toBe(true);
  });
  test('sats: a P2PKH output to the issuer for the price', () => {
    const outs = paymentOutputs([sats], c);
    expect(outs[0]).toMatchObject({ lockingScript: new P2PKH().lock(ISSUER).toHex(), satoshis: 100 });
  });
  test('message and payment end up in one transaction', () => {
    const tx = new Transaction();
    for (const o of paymentOutputs([burn, sats], c))
      tx.addOutput({ lockingScript: Script.fromHex(o.lockingScript), satoshis: o.satoshis });
    const parsed = Transaction.fromHex(tx.toHex());
    expect(parsed.outputs.length).toBe(3);
    expect(parsed.outputs.some((o) => bsv21Of(o.lockingScript.toHex())?.op === 'burn')).toBe(true);
    expect(
      parsed.outputs.some((o) => o.lockingScript.toHex() === new P2PKH().lock(ISSUER).toHex() && o.satoshis === 100),
    ).toBe(true);
  });
});

describe('room spend: confirm and caps', () => {
  const inToken: SpendUnit = { unit: 'token', tokenId: TOKEN };
  const prefs = (autoUnderRaw: string, sessionCapRaw = '', unit: SpendUnit | null = inToken): SpendPrefs => ({
    autoUnderRaw,
    sessionCapRaw,
    unit,
  });
  test('always asks by default', () => expect(needsConfirm(charge([burn]), NO_AUTO_PAY, BigInt(0))).toBe(true));
  test("don't ask under N, in the coin it was set in", () =>
    expect(needsConfirm(charge([burn]), prefs('5'), BigInt(0))).toBe(false));
  test('same token in the other outpoint form still matches', () =>
    expect(
      needsConfirm(
        charge([burn]),
        prefs('5', '', { unit: 'token', tokenId: TOKEN.replace('_', '.').toUpperCase() }),
        BigInt(0),
      ),
    ).toBe(false));
  test('above N asks', () => expect(needsConfirm(charge([burn]), prefs('4'), BigInt(0))).toBe(true));
  test('session cap reached asks', () => expect(needsConfirm(charge([burn]), prefs('5', '12'), BigInt(10))).toBe(true));
  test('mixed units always ask', () => expect(needsConfirm(charge([burn, sats]), prefs('1000'), BigInt(0))).toBe(true));

  // b-Aware 15 Dec 2026: a limit set in one coin never covers a charge of the same raw size in another.
  test('a token limit does not cover a sats charge of the same raw size', () => {
    const satsCharge: MessageCharge = { unit: 'sats', amount: '5', to: ISSUER };
    expect(needsConfirm(charge([satsCharge]), prefs('5'), BigInt(0))).toBe(true);
    expect(needsConfirm(charge([satsCharge]), prefs('1000000'), BigInt(0))).toBe(true);
  });
  test('a sats limit does not cover a token charge', () =>
    expect(needsConfirm(charge([burn]), prefs('100', '', { unit: 'sats' }), BigInt(0))).toBe(true));
  test('a sats limit covers sats under it', () =>
    expect(needsConfirm(charge([sats]), prefs('100', '', { unit: 'sats' }), BigInt(0))).toBe(false));
  test('a limit in one token does not cover another token', () => {
    const other: MessageCharge = { unit: 'token', tokenId: `${'cd'.repeat(32)}_0`, amount: '5', to: 'burn' };
    expect(needsConfirm(charge([other]), prefs('5'), BigInt(0))).toBe(true);
  });
  test('two different tokens in one charge always ask', () => {
    const other: MessageCharge = { unit: 'token', tokenId: `${'cd'.repeat(32)}_0`, amount: '1', to: 'burn' };
    expect(chargeUnit(charge([burn, other]))).toBeNull();
    expect(needsConfirm(charge([burn, other]), prefs('1000'), BigInt(0))).toBe(true);
  });
  test('a limit with no coin recorded asks', () =>
    expect(needsConfirm(charge([burn]), prefs('5', '', null), BigInt(0))).toBe(true));

  const memStore = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
  };
  test('prefs saved before coins were recorded load as "always ask"', () => {
    const st = memStore();
    st.m.set('bwx.roomSpend.r1', JSON.stringify({ autoUnderRaw: '5', sessionCapRaw: '20' }));
    const p = loadPrefs('r1', st);
    expect(p).toEqual(NO_AUTO_PAY);
    expect(needsConfirm(charge([burn]), p, BigInt(0))).toBe(true);
  });
  test('a malformed coin loads as "always ask"', () => {
    const st = memStore();
    st.m.set('bwx.roomSpend.r1', JSON.stringify({ autoUnderRaw: '5', sessionCapRaw: '', unit: { unit: 'token' } }));
    expect(loadPrefs('r1', st)).toEqual(NO_AUTO_PAY);
    st.m.set('bwx.roomSpend.r1', JSON.stringify({ autoUnderRaw: '5', sessionCapRaw: '', unit: 'sats' }));
    expect(loadPrefs('r1', st)).toEqual(NO_AUTO_PAY);
  });
  test('saved prefs round-trip with their coin and still auto-pay in it', () => {
    const st = memStore();
    savePrefs('r1', prefs('5', '20'), st);
    const p = loadPrefs('r1', st);
    expect(p).toEqual(prefs('5', '20'));
    expect(needsConfirm(charge([burn]), p, BigInt(0))).toBe(false);
    expect(needsConfirm(charge([{ unit: 'sats', amount: '5', to: ISSUER }]), p, BigInt(0))).toBe(true);
  });
  test('the session total is kept per coin', () => {
    resetSessionSpend();
    recordSpent('r1', charge([burn]));
    recordSpent('r1', charge([burn]));
    recordSpent('r1', charge([sats]));
    expect(spentThisSession('r1', inToken)).toBe(BigInt(10));
    expect(spentThisSession('r1', { unit: 'token', tokenId: TOKEN.replace('_', '.') })).toBe(BigInt(10));
    expect(spentThisSession('r1', { unit: 'sats' })).toBe(BigInt(100));
    expect(spentThisSession('r2', inToken)).toBe(BigInt(0));
    expect(spentThisSession('r1', null)).toBe(BigInt(0));
    // Sats spent never count against (or towards) the token cap, and the token cap still stops auto-pay.
    expect(needsConfirm(charge([burn]), prefs('5', '12'), spentThisSession('r1', inToken))).toBe(true);
    resetSessionSpend();
  });
  test('b-Aware 927: a payment counts once toward the cap, however many sends it takes', () => {
    resetSessionSpend();
    const spend = { beef: 'beef', rule: 'r', txid: 'a'.repeat(64), charge: charge([burn]) };
    // The first send fails after it may have broadcast: counted then.
    countSpendOnce('r1', spend);
    expect(spentThisSession('r1', inToken)).toBe(BigInt(5));
    // The retry reuses the payment (no new charge passed) and succeeds: not counted twice.
    countSpendOnce('r1', spend);
    expect(spentThisSession('r1', inToken)).toBe(BigInt(5));
    // A retry that only succeeds (no earlier failure) still counts, from the charge kept with the payment.
    countSpendOnce('r1', { beef: 'beef2', rule: 'r', txid: 'b'.repeat(64), charge: charge([burn]) });
    expect(spentThisSession('r1', inToken)).toBe(BigInt(10));
    // So the cap stops auto-pay after the retried messages.
    expect(needsConfirm(charge([burn]), prefs('5', '12'), spentThisSession('r1', inToken))).toBe(true);
    resetSessionSpend();
  });
  test('messages sent before the first one is through each see what is already on its way', () => {
    resetSessionSpend();
    // As ChatPage does: check, count, then send without waiting.
    const auto = [1, 2, 3, 4, 5].filter(() => {
      if (needsConfirm(charge([burn]), prefs('5', '12'), spentThisSession('r1', inToken))) return false;
      reserveSpend('r1', charge([burn]));
      return true;
    });
    expect(auto).toHaveLength(2);
    expect(spentThisSession('r1', inToken)).toBe(BigInt(10));
    resetSessionSpend();
  });
  test('a payment that never happened is taken off again, once; a sent one is not counted twice', () => {
    resetSessionSpend();
    const release = reserveSpend('r1', charge([burn]));
    reserveSpend('r1', charge([burn]));
    countSpendOnce('r1', { beef: 'b', rule: 'r', txid: 'a'.repeat(64), charge: charge([burn]), counted: true });
    expect(spentThisSession('r1', inToken)).toBe(BigInt(10));
    const proof = provenNotSent({ by: 'unsigned' });
    release(null);
    expect(spentThisSession('r1', inToken)).toBe(BigInt(10));
    release(proof);
    release(proof);
    expect(spentThisSession('r1', inToken)).toBe(BigInt(5));
    // Counted before the totals were reset: it gives nothing back to the new ones.
    const late = reserveSpend('r1', charge([burn]));
    resetSessionSpend();
    reserveSpend('r1', charge([burn]));
    late(proof);
    expect(spentThisSession('r1', inToken)).toBe(BigInt(5));
    resetSessionSpend();
  });
  describe('giving a counted amount back', () => {
    const TX = 'cd'.repeat(32);
    const run = async (
      seen: 'missing' | 'seen' | 'unclear',
      o: { cause?: unknown; first?: 'unclear'; abort?: () => Promise<unknown> } = {},
    ) => {
      resetSessionSpend();
      const spend: MessageSpend = {
        beef: 'b',
        rule: 'r',
        txid: TX,
        charge: charge([burn]),
        counted: true,
        release: reserveSpend('r1', charge([burn])),
      };
      if (o.first) sendUnclear('r1', spend, o.first === 'busy' ? { status: 429 } : new Error('timeout'));
      const ctx = { wallet: { abortAction: o.abort ?? (async () => ({ aborted: true })) } } as never;
      const fast = { lookups: [async () => seen], delaysMs: [0], settleDelaysMs: [], log: () => {} };
      await sendRefused(ctx, spend, o.cause ?? { status: 402 }, fast);
      const left = spentThisSession('r1', inToken);
      resetSessionSpend();
      return left;
    };
    test('refused, not on the network, dropped by the wallet: given back', async () =>
      expect(await run('missing')).toBe(BigInt(0)));
    test('an earlier try ended without an answer: stays counted, whatever the retry is told', async () =>
      expect(await run('missing', { first: 'unclear' })).toBe(BigInt(5)));
    test('an earlier try was turned away before sending (busy, signed out): a proven refusal still gives it back', async () => {
      expect(await run('missing', { first: 'busy' })).toBe(BigInt(0));
      expect(await run('seen', { first: 'busy' })).toBe(BigInt(5));
    });
    test('the network has it, or may have it: stays counted', async () => {
      expect(await run('seen')).toBe(BigInt(5));
      expect(await run('unclear')).toBe(BigInt(5));
    });
    test('the wallet would not drop it, or the answer was not a refusal: stays counted', async () => {
      const abort = async () => {
        throw new Error('no');
      };
      expect(await run('missing', { abort })).toBe(BigInt(5));
      for (const r of [{ aborted: false }, undefined, {}, { aborted: 'true' }])
        expect(await run('missing', { abort: async () => r })).toBe(BigInt(5));
      expect(await run('missing', { cause: { status: 502 } })).toBe(BigInt(5));
    });
    test('ChatPage never gives it back on its own', () => {
      const src = readFileSync(new URL('../tabs/ChatPage.tsx', import.meta.url), 'utf8');
      expect(src).toContain('sendRefused(apiContext, signed, e)');
      expect(src).toContain('sendUnclear(entryKey, signed, e)');
      expect(src).not.toContain('signed?.release');
    });
  });
  test('ChatPage counts a message in the same turn as the check, before anything waits', () => {
    const src = readFileSync(new URL('../tabs/ChatPage.tsx', import.meta.url), 'utf8');
    const post = src.slice(
      src.indexOf('  const post = (body: string'),
      src.indexOf('client.send(room.ticker, body, spend'),
    );
    expect(post.indexOf('reserveSpend(entryKey, pay)')).toBeGreaterThan(0);
    expect(post.indexOf('reserveSpend(entryKey, pay)')).toBeLessThan(post.indexOf('const go = async'));
    expect(post.slice(0, post.indexOf('reserveSpend(')).includes('await ')).toBe(false);
  });
  test('too many charges, or a very long rule name, is refused before the wallet is touched', async () => {
    let asked = 0;
    const ctx = { wallet: { createAction: async () => (asked++, {}) } } as never;
    const pay = (c: SpendCharge) =>
      payForMessage(ctx, { ticker: 'CHAT', handle: 'alice', text: 'gm', charge: c, issuerAddress: ISSUER });
    const one: MessageCharge = { unit: 'sats', amount: '1', to: ISSUER };
    await expect(pay(charge(Array(5000).fill(one)))).rejects.toThrow(/Nothing was paid/);
    await expect(pay({ ...charge([sats]), rule: 'x'.repeat(100_000) })).rejects.toThrow(/Nothing was paid/);
    expect(asked).toBe(0);
    // A full stage is still paid.
    expect(() =>
      checkChargeSize({ ticker: 'CHAT', handle: 'a', text: 'gm', charge: charge(Array(200).fill(one)) }),
    ).not.toThrow();
  });
  test('issuer is exempt', () => expect(mustPay(charge([burn], true))).toBe(false));
  test('cost line', () => expect(costLine(charge([burn]), 'X', 0)).toBe('This message costs 5 $X, burned'));
});

describe('room spend: parsing the server', () => {
  test('spend_charge parsed; malformed refused', () => {
    expect(
      parseSpendCharge({ rule: 'R1', charges: [burn, sats], unenforced: null, exempt: false })?.charges.length,
    ).toBe(2);
    expect(
      parseSpendCharge({ rule: 'R1', charges: [{ unit: 'token', amount: '0', to: 'burn', tokenId: TOKEN }] }),
    ).toBeNull();
  });
  test('lookup carries spendCharge; older server → null', () => {
    expect(
      parseLookup({ key: `bsv21:${TOKEN}`, spend_charge: { rule: '', charges: [burn] } })?.spendCharge?.charges[0],
    ).toEqual(burn);
    expect(parseLookup({ key: `bsv21:${TOKEN}` })?.spendCharge).toBeNull();
  });
  test('sats rule and version kept; enforcement only per message', () => {
    const s = parseSpend({ amountRaw: '100', per: 'message', to: 'issuer', unit: 'sats', since: 'R1' });
    expect(s).toEqual({ amountRaw: '100', per: 'message', to: 'issuer', unit: 'sats', since: 'R1' });
    expect(spendLabel(s, 'X', 0)).toBe('Spend 100 sats per message, to the issuer');
    expect(spendEnforced(s)).toBe(true);
    expect(spendEnforced({ amountRaw: '1', per: 'hour', to: 'burn' })).toBe(false);
  });
});

describe('room spend: the wallet never broadcasts', () => {
  test('sats payment is signed with noSend and returned for bit-sign to broadcast', async () => {
    const calls: Array<{ options?: { noSend?: boolean } }> = [];
    const ctx = {
      wallet: {
        createAction: async (a: { options?: { noSend?: boolean } }) => {
          calls.push(a);
          return { txid: 'ab'.repeat(32), tx: [1, 2, 3] };
        },
      },
    } as never;
    const r = await payForMessage(ctx, {
      ticker: 'CHAT',
      handle: 'alice',
      text: 'gm',
      charge: charge([sats]),
      issuerAddress: ISSUER,
    });
    expect(calls.length).toBe(1);
    expect(calls[0].options?.noSend).toBe(true);
    expect(r).toEqual({ beef: '010203', txid: 'ab'.repeat(32) });
  });
  test('a server refusal (4xx) the chain confirms releases the signed tx (abortAction)', async () => {
    const aborted: string[] = [];
    const ctx = {
      wallet: { abortAction: async (a: { reference: string }) => void aborted.push(a.reference) },
    } as never;
    const fast = { lookups: [async () => 'missing' as const], delaysMs: [0, 1], sleep: async () => {}, log: () => {} };
    await releasePayment(ctx, 'cd'.repeat(32), { status: 402 }, fast);
    expect(aborted).toEqual(['cd'.repeat(32)]);
  });
  test('a 5xx / network error never aborts: the server may have broadcast', async () => {
    const aborted: string[] = [];
    const ctx = {
      wallet: { abortAction: async (a: { reference: string }) => void aborted.push(a.reference) },
    } as never;
    const fast = {
      lookups: [async () => 'missing' as const],
      sleep: async () => {},
      log: () => {},
      background: false,
      settleDelaysMs: [],
    };
    await releasePayment(ctx, 'cd'.repeat(32), { status: 502 }, fast);
    await releasePayment(ctx, 'cd'.repeat(32), new TypeError('Failed to fetch'), fast);
    expect(aborted).toEqual([]);
  });
  test('floors: 50 sats minimum, token rules any positive unit', () => {
    expect(spendFloorError('sats', '49')).not.toBeNull();
    expect(spendFloorError('sats', '50')).toBeNull();
    expect(spendFloorError('token', '1')).toBeNull();
  });
});
