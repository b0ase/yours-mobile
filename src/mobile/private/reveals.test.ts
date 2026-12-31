import { readFileSync } from 'node:fs';
import { describe, expect, spyOn, test } from 'bun:test';
import { inscribe, type OneSatContext } from '@1sat/actions';
import { PrivateKey, ProtoWallet, Script, type CreateActionArgs, type WalletInterface } from '@bsv/sdk';
import { sdk as toolboxSdk } from '@bsv/wallet-toolbox-client';
import { extractInscription } from '../media/nftViewer';
import {
  listPrivateMedia,
  planToReveal,
  readPublicCopies,
  REVEAL_LABEL,
  revealInscription,
  revealTag,
  type PrivateItem,
} from './privateMint';

const FAILED = toolboxSdk.specOpFailedActions;
const id = (n: number) => `${n.toString(16).padStart(64, '0')}:0`;
const tx = (n: number) => n.toString(16).padStart(64, 'a');
const item = (n: number, sha256 = `h${n}`) =>
  ({
    outpoint: id(n),
    header: { mime: 'audio/mpeg', name: 'a.mp3', bytes: 3, sha256 },
    file: new Uint8Array([1, 2, 3]),
  }) as unknown as PrivateItem;

type Rec = { of: string; status?: string };
type List = 'ordinary' | 'failed' | 'basket';
/**
 * The wallet's lists as its storage answers: `limit` at a time. What is marked failed is left out of the ordinary list,
 * and comes back only when asked for by the failed label. `breaks`: the list that can't be read, and from which page.
 */
const wallet = (recs: Rec[], held: string[] = [], breaks: { list?: List; page?: number } = {}) => {
  const asked: string[][] = [];
  const pages = { ordinary: 0, failed: 0, basket: 0 };
  const turn = (list: List) => {
    if (breaks.list === list && pages[list]++ >= (breaks.page ?? 0)) throw new Error('storage said no');
  };
  const w = {
    listActions: async (a: Parameters<WalletInterface['listActions']>[0]) => {
      asked.push(a.labels);
      const failed = a.labels.includes(FAILED);
      turn(failed ? 'failed' : 'ordinary');
      const rows = recs.map((r, i) => ({ ...r, txid: tx(i) })).filter((r) => (r.status === 'failed') === failed);
      const from = a.offset ?? 0;
      return {
        totalActions: rows.length,
        actions: rows
          .slice(from, from + (a.limit ?? 10))
          .map((r) => ({ txid: r.txid, status: r.status ?? 'completed', outputs: [{ tags: [revealTag(r.of)] }] })),
      };
    },
    listOutputs: async (a: Parameters<WalletInterface['listOutputs']>[0]) => {
      turn('basket');
      const from = a.offset ?? 0;
      return {
        totalOutputs: held.length,
        outputs: held
          .slice(from, from + (a.limit ?? 10))
          .map((sha, i) => ({ outpoint: `${tx(5000 + from + i)}.0`, tags: ['type:audio/mpeg', `sha256:${sha}`] })),
      };
    },
  };
  return { asked, w: w as unknown as Pick<WalletInterface, 'listActions' | 'listOutputs'> };
};
const many = (n: number): Rec[] => Array.from({ length: n }, (_, i) => ({ of: id(i) }));

describe('public copies this wallet knows of', () => {
  test('every marked reveal, however many, and the transaction each is in', async () => {
    const { of } = await readPublicCopies(wallet(many(1203)).w);
    expect([0, 499, 500, 1202, 1203].map((n) => of(item(n)))).toEqual([tx(0), tx(499), tx(500), tx(1202), undefined]);
  });
  test('a collectible held with the same file', async () => {
    const held = [...Array.from({ length: 600 }, (_, i) => `x${i}`), 'h7'];
    const { of } = await readPublicCopies(wallet([], held).w);
    expect([of(item(7)), of(item(8))]).toEqual([tx(5600), undefined]);
  });
  test('still going out counts; marked failed is kept apart; never sent is neither', async () => {
    const { w, asked } = wallet([
      { of: id(1), status: 'sending' },
      { of: id(2), status: 'failed' },
      { of: id(3), status: 'nosend' },
    ]);
    const { of, failed } = await readPublicCopies(w);
    expect([1, 2, 3].map((n) => !!of(item(n)))).toEqual([true, false, false]);
    expect([...failed]).toEqual([id(2)]);
    // Read only: never the label that rewrites a failed status.
    expect(new Set(asked.flat())).toEqual(new Set([REVEAL_LABEL, FAILED]));
  });
  test('a list that can’t be read to the end is an error, not an answer', async () => {
    for (const list of ['ordinary', 'failed', 'basket'] as const)
      await expect(readPublicCopies(wallet(many(1), ['x'], { list }).w)).rejects.toThrow('storage said no');
    await expect(readPublicCopies(wallet(many(900), [], { list: 'ordinary', page: 1 }).w)).rejects.toThrow();
  });
});

describe('before a reveal is paid for', () => {
  test('one with a public copy, or whose earlier try may have got out, is left alone', async () => {
    const items = [0, 1, 2, 3].map((n) => item(n));
    const plan = await planToReveal(wallet([{ of: id(0) }, { of: id(1), status: 'failed' }], ['h2']).w, items);
    expect(plan).toEqual({ items: [items[3]], already: 2, unsure: 1 });
  });
  test('the check fails: nothing goes ahead', async () => {
    await expect(planToReveal(wallet([], [], { list: 'failed' }).w, [item(0)])).rejects.toThrow('storage said no');
    const vault = readFileSync(new URL('./PrivateVault.tsx', import.meta.url), 'utf8');
    expect(vault).toMatch(
      /planToReveal\(.*\)\.catch\(\(\) => null\);\s+if \(!now\) return setError\("Couldn't check\. Try again\."\);/,
    );
    expect(vault.indexOf('planToReveal(ctx')).toBeLessThan(vault.indexOf('await revealMany('));
  });
});

describe('the encrypted list can’t be read', () => {
  const src = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
  test('it fails, and bPics and the vault say so instead of looking empty', async () => {
    await expect(listPrivateMedia(wallet([], [], { list: 'ordinary' }).w as never)).rejects.toThrow('storage said no');
    expect(src('./PrivateVault.tsx')).toContain('setError(PRIVATE_LIST_ERROR);');
    expect(src('../bpics/BPicsPage.tsx')).toMatch(/!error &&\s+!sealed\.error &&/);
    expect(src('../bpics/BPicsPage.tsx')).toContain('{sealed.error}');
    expect(src('../bmint/Studio.tsx')).toContain('{error || priv.error || ');
  });
  test('the list never waits for the look-up of public copies', () => {
    const vault = src('./PrivateVault.tsx');
    expect(vault.indexOf('setOpened(')).toBeLessThan(vault.indexOf('await readPublicCopies('));
  });
});

describe('the public copy is written', () => {
  const maker = () => {
    const keys = new ProtoWallet(PrivateKey.fromRandom());
    const calls: { args: CreateActionArgs; txid: string }[] = [];
    const w = {
      getPublicKey: (a: Parameters<WalletInterface['getPublicKey']>[0]) => keys.getPublicKey(a),
      createAction: async (args: CreateActionArgs) => {
        calls.push({ args, txid: tx(calls.length) });
        return { txid: calls[calls.length - 1].txid };
      },
    };
    return { calls, ctx: { wallet: w } as unknown as OneSatContext };
  };
  test('the one marked is the one that went out, and its output 0 is the copy', async () => {
    const m = maker();
    const sent = await revealInscription(m.ctx, item(60));
    expect(m.calls.map((c) => [c.txid, c.args.labels])).toEqual([[sent, [REVEAL_LABEL]]]);
    const [first, ...rest] = m.calls[0].args.outputs!;
    expect(first.tags).toContain(revealTag(id(60)));
    expect(rest.some((o) => o.tags?.some((t) => t.startsWith('reveal:')))).toBe(false);
    expect(extractInscription(Script.fromHex(first.lockingScript))?.data).toEqual(new Uint8Array([1, 2, 3]));
  });
  test('something that isn’t the copy is refused before it is sent', async () => {
    const m = maker();
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const execute = spyOn(inscribe, 'execute').mockImplementation(async (ctx) => {
      try {
        const r = await ctx.wallet.createAction({
          description: 'Something else',
          outputs: [{ lockingScript: '006a0131', satoshis: 0, outputDescription: 'x' }],
        });
        return { txid: r.txid };
      } catch (e) {
        return { error: (e as Error).message };
      }
    });
    await expect(revealInscription(m.ctx, item(63))).rejects.toThrow(/was not sent/);
    expect(m.calls).toEqual([]);
    execute.mockRestore();
    error.mockRestore();
  });
});
