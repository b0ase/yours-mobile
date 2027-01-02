/** A name fee is paid once: kept until it has bought the name, and found again in the wallet's own history. */
import { beforeEach, describe, expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import { stubGlobals } from '../../testing/stubGlobals';

const mem = new Map<string, string>();
stubGlobals({
  localStorage: {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  },
});

const { addExtraName } = await import('./extraNames');
const nameFee = await import('./nameFee');

const TO = '1BitcoinEaterAddressDontSendf59kuE';
type Action = { txid: string; status: string; isOutgoing: boolean; outputs: { lockingScript: string }[] };

/** A wallet that keeps what it sent, as listActions tells it, and a name server that answers what `server` says. */
const setup = (
  server: (n: number) => { status: number; body: unknown },
  tiers: Record<string, number> = { '4': 10 },
) => {
  const history: Action[] = [];
  let listing = true;
  const claims: string[] = [];
  const ctx = {
    wallet: Object.assign(new ProtoWallet(PrivateKey.fromRandom()), {
      createAction: async (a: { outputs: { lockingScript: string }[] }) => {
        const txid = (history.length + 1).toString(16).padStart(64, 'a');
        history.push({ txid, status: 'unproven', isOutgoing: true, outputs: a.outputs });
        return { txid };
      },
      listActions: async ({ limit, offset }: { limit: number; offset: number }) => {
        if (!listing) throw new Error('down');
        return { totalActions: history.length, actions: history.slice(offset, offset + limit) };
      },
    }),
  } as never;
  const f = (async (_u: string, i?: RequestInit) => {
    if (i?.method !== 'POST') return new Response(JSON.stringify({ namePrices: { address: TO, tiers } }));
    claims.push((JSON.parse(String(i.body)) as { fields: { feeTxid: string } }).fields.feeTxid);
    const r = server(claims.length);
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as never;
  const fee = { pence: 0, sats: 20_000_000, to: TO, usd: 10, direct: true };
  return {
    history,
    claims,
    ctx,
    add: (name = 'abcd') => addExtraName(ctx, f, name, fee, false),
    stopListing: (stop = true) => void (listing = !stop),
  };
};
const unseen = { status: 402, body: { error: "We can't see your $10 payment yet. Try again in a moment." } };
const added = { status: 200, body: { added: 'abcd@bwalletx.com' } };

beforeEach(() => mem.clear());

describe('a name fee is paid once', () => {
  test('a claim that failed is tried again with the same payment', async () => {
    const w = setup((n) => (n < 3 ? unseen : added));
    await expect(w.add()).rejects.toThrow("can't see");
    await expect(w.add()).rejects.toThrow("can't see");
    expect(await w.add()).toBe('abcd@bwalletx.com');
    expect(w.history).toHaveLength(1);
    expect(new Set(w.claims)).toEqual(new Set([w.history[0].txid]));
  });

  test('a payment this device kept nothing about is found in the wallet’s history', async () => {
    const w = setup((n) => (n < 2 ? unseen : added));
    await expect(w.add()).rejects.toThrow();
    mem.clear();
    await w.add();
    expect(w.history).toHaveLength(1);
    expect(w.claims).toEqual([w.history[0].txid, w.history[0].txid]);
  });

  test('two taps at once pay once', async () => {
    const w = setup(() => unseen);
    await Promise.allSettled([w.add(), w.add()]);
    expect(w.history).toHaveLength(1);
  });

  test('when the history can’t be read, nothing is paid', async () => {
    const w = setup(() => added);
    w.stopListing();
    await expect(w.add()).rejects.toThrow('nothing was paid');
    expect(w.history).toHaveLength(0);
  });

  test('a payment that never left, one for another name, and one that bought the name already are not it', async () => {
    const w = setup(() => added);
    await w.add('wxyz');
    await w.add();
    w.history.push({ ...w.history[1], txid: 'f'.repeat(64), status: 'failed' });
    expect(await nameFee.findPaidNameFee(w.ctx, 'abcd')).toBeNull();
    await w.add();
    expect(w.history.filter((a) => a.status !== 'failed')).toHaveLength(3);
  });

  test('one the server says was used already isn’t offered again', async () => {
    const w = setup((n) =>
      n === 1 ? { status: 409, body: { error: 'That payment already paid for a name' } } : added,
    );
    await expect(w.add()).rejects.toThrow('already paid');
    expect(await nameFee.findPaidNameFee(w.ctx, 'abcd')).toBeNull();
  });

  test('a kept payment that surely failed is dropped; while that isn’t sure, nothing more is paid', async () => {
    const w = setup((n) => (n < 2 ? unseen : added));
    await expect(w.add()).rejects.toThrow("can't see");
    const first = w.history[0];
    const find = (chain: boolean | null) => nameFee.findPaidNameFee(w.ctx, 'abcd', async () => chain);
    // Still on its way, or marked failed while the network has it, or can't be asked: kept.
    expect(await find(false)).toEqual({ feeTxid: first.txid });
    first.status = 'failed';
    expect(await find(true)).toEqual({ feeTxid: first.txid });
    expect(await find(null)).toEqual({ feeTxid: first.txid });
    w.stopListing();
    expect(await find(false)).toEqual({ feeTxid: first.txid });
    w.stopListing(false);
    expect(await find(false)).toBeNull();
    // Now a new one is paid, and buys the name.
    expect(await w.add()).toBe('abcd@bwalletx.com');
    expect(w.history).toHaveLength(2);
    expect(w.claims[1]).toBe(w.history[1].txid);
  });

  test('BSV’s price moved after paying: said plainly with the payment number, and never charged again', async () => {
    const w = setup(() => ({ status: 402, body: { error: 'That payment is less than the $10 name fee' } }));
    for (let i = 0; i < 2; i++) {
      const e = await w.add().catch((x: Error) => x.message);
      expect(e).toContain('already paid for abcd');
      expect(e).toContain('support@bwalletx.com');
      expect(e).toContain(w.history[0].txid);
    }
    expect(w.history).toHaveLength(1);
  });

  test('a price above what the app pays for any name is refused before paying', async () => {
    const w = setup(() => added);
    await expect(nameFee.payNameFee(w.ctx, { address: TO, usd: 5_000 }, 'abcd', false)).rejects.toThrow(
      'Nothing was paid',
    );
    expect(w.history).toHaveLength(0);
  });
});
