import { LockingScript, P2PKH, PrivateKey, ProtoWallet, Random, Script, Utils, type WalletInterface } from '@bsv/sdk';
import { sdk as toolboxSdk } from '@bsv/wallet-toolbox-client';
import { MEDIA_LABEL, planPrivateMedia, REVEAL_LABEL } from '../private/privateMint';
import type { MediaKind } from '../private/records';
import { TITLES } from './readers/office';
import type { ReadWallet } from './types';

/**
 * A stand-in for the wallet's own records, for tests and pictures: the outputs, tags, labels and notes each app really
 * writes, with real encryption under a throwaway key. It answers reads the way the wallet's storage does (oldest
 * first, paged, `action time` labels on request).
 */
const hex = (n: number) => Utils.toHex(Random(n));
const push = (parts: (string | number[])[]) => {
  const s = new Script().writeOpCode(0).writeOpCode(0x6a);
  for (const p of parts) s.writeBin(typeof p === 'string' ? Utils.toArray(p, 'utf8') : p);
  return s.toHex();
};
const B = '19HxigV4QyBv3tHpQVcUEQyq1pzZVdoAut';
const MAP = '1PuQa7K62MiKCtssSLKy1kh56WWU7MtUR5';

type Out = { hex: string; basket?: string; tags?: string[]; note?: string };
type Act = { txid: string; at: number; status: string; made: boolean; labels: string[]; outs: Out[] };

export function fixtureWallet(seed = PrivateKey.fromRandom()) {
  const keys = new ProtoWallet(seed);
  const actions: Act[] = [];
  const calls: { method: string; args: unknown }[] = [];
  /** Baskets that can't be read, to try one source failing. */
  const broken = new Set<string>();
  const add = (outs: Out[], at: number, more: Partial<Act> = {}) => {
    const a = { txid: hex(32), at, status: 'completed', made: true, labels: [], outs, ...more };
    actions.push(a);
    return a.txid;
  };
  // A P2PKH to a random key hash: the same script as to a fresh key, without the slow key maths.
  const marker = () => new P2PKH().lock(Random(20)).toHex();
  const seal = async (title: string, keyID: string) =>
    Utils.toBase64(
      (
        await keys.encrypt({
          plaintext: Utils.toArray(title, 'utf8'),
          protocolID: TITLES,
          keyID,
          counterparty: 'self',
        })
      ).ciphertext,
    );

  const wallet = {
    listOutputs: async (args: Parameters<WalletInterface['listOutputs']>[0]) => {
      calls.push({ method: 'listOutputs', args });
      if (broken.has(args.basket)) throw new Error('storage said no');
      const all = actions.flatMap((a) =>
        a.status === 'failed' ? [] : a.outs.flatMap((o, vout) => (o.basket === args.basket ? [{ a, o, vout }] : [])),
      );
      const page = all.slice(args.offset ?? 0, (args.offset ?? 0) + (args.limit ?? 10));
      return {
        totalOutputs: all.length,
        outputs: page.map(({ a, o, vout }) => ({
          outpoint: `${a.txid}.${vout}`,
          satoshis: 1,
          spendable: true,
          ...(args.includeTags ? { tags: o.tags ?? [] } : {}),
          ...(args.includeCustomInstructions ? { customInstructions: o.note } : {}),
          ...(args.include === 'locking scripts' ? { lockingScript: o.hex } : {}),
        })),
      };
    },
    listActions: async (args: Parameters<WalletInterface['listActions']>[0]) => {
      calls.push({ method: 'listActions', args });
      if (broken.has('actions')) throw new Error('storage said no');
      const times = args.labels.some((l) => l.startsWith('action time from '));
      // As the wallet's storage does: failed ones only when asked for by their own label, and then nothing else.
      const failed = args.labels.includes(toolboxSdk.specOpFailedActions);
      const labels = args.labels.filter((l) => !l.startsWith('action time ') && l !== toolboxSdk.specOpFailedActions);
      const all = actions.filter(
        (a) => (a.status === 'failed') === failed && (!labels.length || labels.some((l) => a.labels.includes(l))),
      );
      const page = all.slice(args.offset ?? 0, (args.offset ?? 0) + (args.limit ?? 10));
      return {
        totalActions: all.length,
        actions: page.map((a) => ({
          txid: a.txid,
          satoshis: -1,
          status: a.status,
          isOutgoing: a.made,
          description: 'x',
          version: 1,
          lockTime: 0,
          ...(args.includeLabels ? { labels: [...a.labels, ...(times ? [`action time ${a.at}`] : [])] } : {}),
          ...(args.includeOutputs
            ? {
                outputs: a.outs.map((o, outputIndex) => ({
                  outputIndex,
                  satoshis: 1,
                  spendable: true,
                  outputDescription: '',
                  basket: o.basket ?? '',
                  tags: o.tags ?? [],
                  ...(args.includeOutputLockingScripts ? { lockingScript: o.hex } : {}),
                })),
              }
            : {}),
        })),
      };
    },
    decrypt: async (args: Parameters<WalletInterface['decrypt']>[0]) => {
      calls.push({ method: 'decrypt', args });
      return keys.decrypt(args);
    },
  } as unknown as ReadWallet;

  return {
    wallet,
    keys,
    calls,
    broken,
    actions,
    privateMedia: async (m: { name: string; mime: string; kind: MediaKind; file?: number[]; at: number }) => {
      const plan = await planPrivateMedia(keys as unknown as WalletInterface, { ...m, file: m.file ?? Random(300) });
      return add(
        plan.outputs.map((o) => ({ hex: o.lockingScript, basket: o.basket, tags: o.tags, note: o.customInstructions })),
        m.at,
        { labels: [MEDIA_LABEL] },
      );
    },
    reveal: (txid: string, at: number) =>
      add([{ hex: push(['x']), tags: [`reveal:${txid}:0`] }], at, { labels: [REVEAL_LABEL] }),
    publicMint: (m: { name: string; mime: string; at: number; copies?: number; made?: boolean; body?: number[] }) => {
      const body = m.body ?? Random(200);
      const script = new Script()
        .writeOpCode(0)
        .writeOpCode(0x63)
        .writeBin(Utils.toArray('ord', 'utf8'))
        .writeOpCode(0x51)
        .writeBin(Utils.toArray(m.mime, 'utf8'))
        .writeOpCode(0)
        .writeBin(body)
        .writeOpCode(0x68);
      const lock = LockingScript.fromHex(marker());
      const full = new Script([...script.chunks, ...lock.chunks]).toHex();
      const out = {
        hex: full,
        basket: '1sat',
        tags: [`type:${m.mime}`, `name:${m.name}`, `sha256:${Utils.toHex(body.slice(0, 32))}`],
      };
      return add(
        Array.from({ length: m.copies ?? 1 }, () => out),
        m.at,
        { made: m.made ?? true },
      );
    },
    /** bSheetsX chain/kit.mjs save(). */
    sheet: async (m: { id: string; n: number; at: number; title?: string; bytes?: number }) =>
      add(
        [
          {
            hex: marker(),
            basket: 'bsheetsx',
            tags: [`sheet ${m.id}`],
            note: JSON.stringify({
              protocolID: [1, 'bsheetsx'],
              keyID: `${m.id}/coin`,
              counterparty: 'self',
              n: m.n,
              at: m.at,
              hash: hex(32),
              ...(m.title ? { title: await seal(m.title, m.id) } : {}),
            }),
          },
          {
            hex: push([B, Random(m.bytes ?? 900), 'application/octet-stream', 'binary', `${m.id}.bsenc`, '|', MAP, 'SET', 'app', 'bsheetsx', 'type', 'chainproof', 'version', String(m.n)]), // prettier-ignore
          },
        ],
        m.at,
      ),
    /** bWriterX lib/writer/wallet-chain.ts plan() and lib/writer/edition.ts planEdition(). */
    document: async (m: {
      id: string;
      version?: number;
      at: number;
      title?: string;
      kind?: 'save' | 'fork' | 'edition';
      openTitle?: string;
    }) => {
      const kind = m.kind ?? 'save';
      const mark = {
        hex: marker(),
        basket: 'bitcoin writer',
        tags: [`doc ${m.id}`],
        note: JSON.stringify({
          protocolID: [2, 'bitcoin writer chain'],
          keyID: `${m.id}/chain`,
          counterparty: 'self',
          kind,
          ...(kind === 'edition' ? {} : { version: m.version }),
          ts: m.at,
          content_hash: hex(32),
          ...(m.title ? { title: await seal(m.title, m.id) } : {}),
        }),
      };
      const data =
        kind === 'edition'
          ? push([MAP, 'SET', 'app', 'bitcoin-writer', 'type', 'edition', 'title', m.openTitle ?? '', 'author', 'A. Writer'])
          : push([B, Random(1200), 'application/octet-stream', 'binary', `${m.id}.bwenc`, '|', MAP, 'SET', 'app', 'bitcoin-writer', 'type', 'chainproof', 'word_count', '200']); // prettier-ignore
      return add([mark, ...(kind === 'fork' ? [mark] : []), { hex: data }], m.at);
    },
  };
}
export const newId = () => hex(16);
export const newDocId = () => hex(8);
