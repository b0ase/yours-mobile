import { readFileSync } from 'node:fs';
import { describe, expect, spyOn, test } from 'bun:test';
import type { WalletInterface } from '@bsv/sdk';
import { sdk as toolboxSdk } from '@bsv/wallet-toolbox-client';
import { buildInscriptionScript } from '@1sat/templates';
import { P2PKH, PrivateKey, ProtoWallet, Script, type CreateActionArgs } from '@bsv/sdk';
import { inscribe, type OneSatContext } from '@1sat/actions';
import { extractInscription } from '../media/nftViewer';
import { mediaRevealInscriptionMap, mediaRevealOf } from './records';
import {
  listPrivateMedia,
  readReveals,
  REVEAL_LABEL,
  revealInscription,
  revealTag,
  stillPrivate,
  type PrivateItem,
} from './privateMint';

const id = (n: number) => `${n.toString(16).padStart(64, '0')}:0`;
/** `of`: marked as revealing it. `script`: a public inscription, with no mark. */
type Rec = { status?: string; of?: string; script?: string; made?: boolean; txid?: string };
const FAILED = toolboxSdk.specOpFailedActions;
let n = 0;
const txid = () => (++n).toString(16).padStart(64, 'a');
/**
 * The wallet's list as its storage answers: oldest first, `limit` at a time. What is marked failed is left out, and
 * comes back only when asked for by the failed label. `breaks`: which list can't be read, and from which page.
 */
const wallet = (recs: Rec[], breaks: { list?: 'ordinary' | 'failed' | 'scripts'; page?: number } = {}) => {
  const asked: string[][] = [];
  const pages = { ordinary: 0, failed: 0, scripts: 0 };
  const all = recs.map((r) => ({ ...r, txid: r.txid ?? txid() }));
  return {
    asked,
    listActions: async (a: Parameters<WalletInterface['listActions']>[0]) => {
      asked.push(a.labels);
      const failed = a.labels.includes(FAILED);
      const list = a.includeOutputLockingScripts ? 'scripts' : failed ? 'failed' : 'ordinary';
      if (breaks.list === list && pages[list]++ >= (breaks.page ?? 0)) throw new Error('storage said no');
      const rows = all.filter(
        (r) => (r.status === 'failed') === failed && (!a.labels.includes(REVEAL_LABEL) || r.of !== undefined),
      );
      const from = a.offset ?? 0;
      return {
        totalActions: rows.length,
        actions: rows.slice(from, from + (a.limit ?? 10)).map((r) => ({
          txid: r.txid,
          status: r.status ?? 'completed',
          isOutgoing: r.made ?? true,
          description: r.script ? 'Create inscription' : 'Reveal (public post)',
          ...(a.includeOutputs && {
            outputs: [
              {
                outputIndex: 0,
                tags: r.of ? [revealTag(r.of)] : [],
                ...(a.includeOutputLockingScripts && { lockingScript: r.script ?? '' }),
              },
            ],
          }),
        })),
      };
    },
  } as unknown as Pick<WalletInterface, 'listActions'> & { asked: string[][] };
};
/** A public copy as it was written before the mark: it says what it reveals, and nothing else does. */
const copyOf = (of: string) =>
  buildInscriptionScript(
    new P2PKH().lock(PrivateKey.fromRandom().toAddress()),
    new Uint8Array(400_000).fill(7),
    'image/jpeg',
    mediaRevealInscriptionMap(of),
  ).toHex();
const many = (n: number): Rec[] => Array.from({ length: n }, (_, i) => ({ of: id(i) }));

describe('which private items have been made public', () => {
  test('every record is read, however many there are', async () => {
    const at = await readReveals(wallet(many(1203)));
    expect([at(id(0)), at(id(499)), at(id(500)), at(id(1202)), at(id(1203))]).toEqual([true, true, true, true, false]);
    expect((await readReveals(wallet(many(500))))(id(499))).toBe(true);
    expect((await readReveals(wallet([])))(id(0))).toBe(false);
  });
  test('a lookup that fails says nothing is known, not that they are private', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    expect((await readReveals(wallet(many(3), { list: 'ordinary' })))(id(1))).toBeNull();
    // Part of it was read: what was found is public, the rest is not known.
    const at = await readReveals(wallet(many(900), { list: 'ordinary', page: 1 }));
    expect([at(id(10)), at(id(700))]).toEqual([true, null]);
    warn.mockRestore();
  });
  test('one marked failed may still have got out: found in the failed list, and not known', async () => {
    const recs = [...many(3), ...Array.from({ length: 700 }, (_, i) => ({ of: id(1000 + i), status: 'failed' }))];
    const w = wallet(recs);
    const at = await readReveals(w);
    expect([at(id(2)), at(id(1000)), at(id(1699)), at(id(5))]).toEqual([true, null, null, false]);
    // Read only: nothing but these two labels, never the one that rewrites a failed status.
    expect(new Set(w.asked.flat())).toEqual(new Set([REVEAL_LABEL, FAILED]));
  });
  test('the failed list can’t be read, or only in part: the rest is not known', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const failed = Array.from({ length: 700 }, (_, i) => ({ of: id(1000 + i), status: 'failed' }));
    for (const page of [0, 1]) {
      const at = await readReveals(wallet([...many(3), ...failed], { list: 'failed', page }));
      expect([at(id(2)), at(id(5)), at(id(1699))]).toEqual([true, null, null]);
    }
    warn.mockRestore();
  });
  test('still going out counts as public; failed is not known; never sent changes nothing', async () => {
    const at = await readReveals(
      wallet([
        { of: id(1), status: 'sending' },
        { of: id(2), status: 'failed' },
        { of: id(3), status: 'nosend' },
        { of: id(4), status: 'failed' },
        { of: id(4) },
      ]),
    );
    expect([1, 2, 3, 4].map((n) => at(id(n)))).toEqual([true, null, false, true]);
  });
});

describe('a public copy made before reveals were marked', () => {
  const plain = buildInscriptionScript(
    new P2PKH().lock(PrivateKey.fromRandom().toAddress()),
    new Uint8Array(9),
    'image/png',
    { app: 'bWallet', type: 'ord', name: revealTag(id(1)) },
  ).toHex();
  test('is found by what it says it reveals', async () => {
    const at = await readReveals(wallet([...many(2), { script: plain }, { script: copyOf(id(50)) }]));
    expect([at(id(50)), at(id(51)), at(id(1))]).toEqual([true, false, true]);
  });
  test('one marked failed is not known', async () => {
    const at = await readReveals(wallet([{ script: plain }, { script: copyOf(id(50)), status: 'failed' }]));
    expect([at(id(50)), at(id(51))]).toEqual([null, false]);
  });
  test('somebody else’s that names your item changes nothing', async () => {
    expect((await readReveals(wallet([{ script: copyOf(id(50)), made: false }])))(id(50))).toBe(false);
  });
  test('one that can’t be read: nothing is claimed', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const w = wallet([...many(1), { script: copyOf(id(50)) }], { list: 'scripts' });
    const at = await readReveals(w);
    expect([at(id(0)), at(id(50)), at(id(51))]).toEqual([true, null, null]);
    warn.mockRestore();
  });
  test('each is read once', async () => {
    const w = wallet([{ script: copyOf(id(50)) }]);
    await readReveals(w);
    const first = w.asked.length;
    expect((await readReveals(w))(id(50))).toBe(true);
    expect(w.asked.length).toBe(first * 2 - 1);
  });
});

describe('the private list can’t be read', () => {
  const src = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
  test('it fails, rather than answering that there is nothing', async () => {
    await expect(listPrivateMedia(wallet([], { list: 'ordinary' }) as never)).rejects.toThrow('storage said no');
  });
  test('bPics and the vault say so, and don’t show their empty page', () => {
    expect(src('./PrivateVault.tsx')).toContain('setError(PRIVATE_LIST_ERROR);');
    expect(src('../bpics/BPicsPage.tsx')).toContain('{sealed.error}');
    expect(src('../bpics/BPicsPage.tsx')).toMatch(/!error &&\s+!sealed\.error &&/);
    expect(src('../bmint/Studio.tsx')).toContain('{error || priv.error || ');
  });
  test('an item that isn’t known to be private has no Reveal', () => {
    expect(src('../bmint/Studio.tsx')).toContain('disabled={revealed !== false}');
    expect(src('../bmint/Studio.tsx')).toContain('setRevealing(priv.items.filter((p) => p.revealed === false))');
    expect(src('./PrivateVault.tsx')).toContain('items.filter((i) => i.revealed === false)');
    expect(src('./PrivateVault.tsx')).toContain('await stillPrivate(ctx.wallet as WalletInterface, ok)');
  });
});

describe('what may be revealed', () => {
  test('only what is known to be private: not what is public, nor what can’t be checked', async () => {
    const items = [0, 1, 2].map((i) => ({ outpoint: id(i) })) as PrivateItem[];
    const w = wallet([{ of: id(0) }, { of: id(1), status: 'failed' }]);
    expect(await stillPrivate(w, items)).toEqual({ items: [items[2]], unchecked: 1 });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    expect(await stillPrivate(wallet([], { list: 'failed' }), items)).toEqual({ items: [], unchecked: 3 });
    warn.mockRestore();
  });
});

describe('the public copy is written', () => {
  const item = (n: number) =>
    ({
      outpoint: id(n),
      header: { mime: 'audio/mpeg', name: 'a.mp3', bytes: 3 },
      file: new Uint8Array([1, 2, 3]),
    }) as unknown as PrivateItem;
  type Call = { args: CreateActionArgs; txid: string };
  /** `txidOf`: what the wallet says it sent. */
  const maker = (over: Record<string, unknown> = {}) => {
    const keys = new ProtoWallet(PrivateKey.fromRandom());
    const calls: Call[] = [];
    const w = {
      getPublicKey: (a: Parameters<WalletInterface['getPublicKey']>[0]) => keys.getPublicKey(a),
      createAction: async (args: CreateActionArgs) => {
        calls.push({ args, txid: txid() });
        return { txid: calls[calls.length - 1].txid };
      },
      listActions: async () => ({ totalActions: 0, actions: [] }),
      ...over,
    };
    return { calls, wallet: w, ctx: { wallet: w } as unknown as OneSatContext };
  };
  test('the one marked is the one that went out, and its output 0 is the copy', async () => {
    const m = maker();
    const sent = await revealInscription(m.ctx, item(60));
    const marked = m.calls.filter((c) => c.args.labels?.includes(REVEAL_LABEL));
    expect(marked.map((c) => c.txid)).toEqual([sent]);
    expect(m.calls.length).toBe(1);
    const [first, ...rest] = marked[0].args.outputs!;
    expect(first.tags).toContain(revealTag(id(60)));
    expect(rest.some((o) => o.tags?.some((t) => t.startsWith('reveal:')))).toBe(false);
    expect(mediaRevealOf(Script.fromHex(first.lockingScript))).toBe(id(60));
    expect(extractInscription(Script.fromHex(first.lockingScript))?.data).toEqual(new Uint8Array([1, 2, 3]));
    expect((await readReveals(m.wallet as never))(id(60))).toBe(false); // this wallet lists nothing: vouched for
  });
  test('signed in a second step: the same check holds', async () => {
    const m = maker();
    const [signed, other] = [txid(), txid()];
    const wallet = {
      ...m.wallet,
      createAction: async () => ({ signableTransaction: { reference: 'r1', tx: [] } }),
      signAction: async () => ({ txid: signed }),
    };
    const run = async (n: number, says: string) => {
      const execute = spyOn(inscribe, 'execute').mockImplementation(async (ctx) => {
        await ctx.wallet.createAction({
          description: 'x',
          outputs: [{ lockingScript: copyOf(id(n)), satoshis: 1, outputDescription: 'x' }],
        });
        await ctx.wallet.signAction({ reference: 'r1', spends: {} });
        return { txid: says };
      });
      await revealInscription({ wallet } as unknown as OneSatContext, item(n)).finally(() => execute.mockRestore());
      return (await readReveals(m.wallet as never))(id(n));
    };
    expect(await run(61, signed)).toBe(false);
    expect(await run(64, other)).toBeNull();
  });
  test('the wallet names another transaction: the item is not known, and is not offered again', async () => {
    const m = maker();
    const answers = [txid(), txid()];
    const ctx = {
      wallet: {
        ...m.wallet,
        // Read once by the check, once by the inscription.
        createAction: async () => ({
          get txid() {
            return answers.length > 1 ? answers.shift() : answers[0];
          },
        }),
      },
    } as unknown as OneSatContext;
    await revealInscription(ctx, item(62));
    expect((await readReveals(m.wallet as never))(id(62))).toBeNull();
    expect((await stillPrivate(m.wallet as never, [item(62)])).unchecked).toBe(1);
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
