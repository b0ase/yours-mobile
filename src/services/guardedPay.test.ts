/** b-Aware 25 Oct 2026: server-named destinations are checked before anything is signed. */
import { describe, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { checkOutputsMatchShown, checkPayTo, guardedPay, p2pkhScript, PINNED_REVENUE_ADDRESSES } from './guardedPay';
import { checkChargePayees } from '../mobile/chat/roomSpend';
import { quoteShown, MAX_THEME_BUY_SATS } from '../mobile/themeOrder/api';

const ours = PINNED_REVENUE_ADDRESSES[0];
const evil = PrivateKey.fromRandom().toAddress();
const issuer = PrivateKey.fromRandom().toAddress();
const ok = async () => undefined;

describe('guardedPay', () => {
  test('pinned: our address passes, any other is refused', () => {
    expect(() => checkPayTo(ours, { kind: 'pinned' })).not.toThrow();
    expect(() => checkPayTo(evil, { kind: 'pinned' })).toThrow(/Nothing was paid/);
  });
  test('bound: must equal the independently resolved address; unknown refuses', () => {
    expect(() => checkPayTo(issuer, { kind: 'bound', address: issuer, who: 'x' })).not.toThrow();
    expect(() => checkPayTo(evil, { kind: 'bound', address: issuer, who: 'x' })).toThrow(/Nothing was paid/);
    expect(() => checkPayTo(issuer, { kind: 'bound', address: null, who: 'x' })).toThrow(/Nothing was paid/);
  });
  test('outputs must be exactly what was shown: a swapped address, raised amount or extra payee is refused', () => {
    const shown = [{ address: ours, sats: 1000 }];
    expect(() => checkOutputsMatchShown([{ lockingScript: p2pkhScript(ours), satoshis: 1000 }], shown)).not.toThrow();
    expect(() => checkOutputsMatchShown([{ lockingScript: p2pkhScript(evil), satoshis: 1000 }], shown)).toThrow();
    expect(() => checkOutputsMatchShown([{ lockingScript: p2pkhScript(ours), satoshis: 1001 }], shown)).toThrow();
    expect(() =>
      checkOutputsMatchShown(
        [
          { lockingScript: p2pkhScript(ours), satoshis: 1000 },
          { lockingScript: p2pkhScript(evil), satoshis: 500 },
        ],
        shown,
      ),
    ).toThrow();
    expect(() =>
      checkOutputsMatchShown([{ lockingScript: p2pkhScript(ours), satoshis: 1000 }], shown, { maxSats: 999 }),
    ).toThrow();
  });
  test('nothing is signed when refused, or when spending is paused', async () => {
    let signed = 0;
    const sign = async () => ++signed;
    const bad = { outputs: [{ lockingScript: p2pkhScript(evil), satoshis: 5 }], shown: [{ address: evil, sats: 5 }] };
    await expect(guardedPay({ ...bad, trust: { kind: 'pinned' } }, sign, ok)).rejects.toThrow(/Nothing was paid/);
    const good = { outputs: [{ lockingScript: p2pkhScript(ours), satoshis: 5 }], shown: [{ address: ours, sats: 5 }] };
    await expect(
      guardedPay({ ...good, trust: { kind: 'pinned' } }, sign, async () => {
        throw new Error('paused');
      }),
    ).rejects.toThrow('paused');
    expect(signed).toBe(0);
    expect(await guardedPay({ ...good, trust: { kind: 'pinned' } }, sign, ok)).toBe(1);
  });
});

describe('size of what the server sent', () => {
  const shown = [{ address: ours, sats: 20_000 }];
  const pay = { lockingScript: p2pkhScript(ours), satoshis: 20_000 };
  const memo = { lockingScript: '006a' + '04' + 'aabbccdd', satoshis: 0 };

  test('a normal quote with its reference passes', () => {
    expect(() => checkOutputsMatchShown([pay, memo], shown)).not.toThrow();
  });
  test('small outputs count like any other: not shown, not paid', () => {
    const dust = { lockingScript: p2pkhScript(evil), satoshis: 1 };
    expect(() => checkOutputsMatchShown([pay, dust], shown)).toThrow(/Nothing was paid/);
    const script = p2pkhScript(evil); // the same for all of them: worked out once
    const many = Array.from({ length: 20_000 }, () => ({ script, satoshis: 1 }));
    const q = { quote_id: 'q', outputs: many, memo_hex: '006a', usd: 1, sats: 20_000, expires_at: '' };
    const all = quoteShown(q);
    expect(all).toHaveLength(20_000); // every one is on the list that is checked against our address
    const outputs = many.map((o) => ({ lockingScript: o.script, satoshis: 1 }));
    expect(() => checkOutputsMatchShown(outputs, all)).toThrow(/too many parts/);
  });
  test('a 0-sat output must be data, and small', () => {
    expect(() => checkOutputsMatchShown([pay, { ...pay, satoshis: 0 }], shown)).toThrow(/Nothing was paid/);
    const big = { lockingScript: '006a' + '00'.repeat(100_000), satoshis: 0 };
    expect(() => checkOutputsMatchShown([pay, big], shown)).toThrow(/too large/);
  });
  test("the wallet's own receipt may be larger, but not without limit and never with sats of its own", () => {
    const receipt = { lockingScript: '51' + '00'.repeat(80_000), satoshis: 1 };
    expect(() => checkOutputsMatchShown([pay, memo, receipt], shown, { own: [receipt] })).not.toThrow();
    expect(() => checkOutputsMatchShown([pay, memo, receipt], shown)).toThrow(/Nothing was paid/);
    const huge = { lockingScript: '51' + '00'.repeat(1_000_000), satoshis: 1 };
    expect(() => checkOutputsMatchShown([pay, huge], shown, { own: [huge] })).toThrow(/Nothing was paid/);
    const rich = { ...receipt, satoshis: 500 };
    expect(() => checkOutputsMatchShown([pay, rich], shown, { own: [rich] })).toThrow(/Nothing was paid/);
  });
});

describe('server quotes and charges', () => {
  test('a theme quote paying anyone but us, or above the ceiling, is refused', async () => {
    const q = (to: string, sats: number) => ({
      quote_id: 'q',
      outputs: [{ script: p2pkhScript(to), satoshis: sats }],
      memo_hex: '006a',
      usd: 1,
      sats,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    let signed = 0;
    const run = (quote: ReturnType<typeof q>) =>
      guardedPay(
        {
          outputs: quote.outputs.map((o) => ({ lockingScript: o.script, satoshis: o.satoshis })),
          shown: quoteShown(quote),
          trust: { kind: 'pinned' },
          maxSats: MAX_THEME_BUY_SATS,
        },
        async () => ++signed,
        ok,
      );
    await expect(run(q(evil, 3000))).rejects.toThrow(/Nothing was paid/);
    await expect(run(q(ours, MAX_THEME_BUY_SATS + 1))).rejects.toThrow(/Nothing was paid/);
    expect(signed).toBe(0);
    expect(await run(q(ours, 3000))).toBe(1);
  });
  test('a theme quote whose outputs pay more (or less) than the sats on the sheet is refused', () => {
    const q = (outSats: number, sheetSats: number) => ({
      quote_id: 'q',
      outputs: [{ script: p2pkhScript(ours), satoshis: outSats }],
      memo_hex: '006a',
      usd: 1,
      sats: sheetSats,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(() => quoteShown(q(9000, 3000))).toThrow(/Nothing was paid/);
    expect(() => quoteShown(q(2000, 3000))).toThrow(/Nothing was paid/);
    expect(quoteShown(q(3000, 3000))).toEqual([{ address: ours, sats: 3000 }]);
  });
  test("a room message charge may only pay the room's issuer, or burn", () => {
    expect(() => checkChargePayees([{ unit: 'sats', amount: '100', to: issuer }], issuer)).not.toThrow();
    expect(() => checkChargePayees([{ unit: 'token', tokenId: 't', amount: '1', to: 'burn' }], null)).not.toThrow();
    expect(() => checkChargePayees([{ unit: 'sats', amount: '100', to: evil }], issuer)).toThrow(/Nothing was paid/);
    expect(() => checkChargePayees([{ unit: 'token', tokenId: 't', amount: '1', to: evil }], issuer)).toThrow();
    expect(() => checkChargePayees([{ unit: 'sats', amount: '100', to: issuer }], null)).toThrow();
  });
});
