import { Script, type WalletInterface } from '@bsv/sdk';
import {
  MEDIA_LABEL,
  PRIVATE_BASKET,
  readMediaHead,
  readMediaAction,
  REVEAL_LABEL,
  type PrivateItem,
} from '../../private/privateMint';
import { isKid, type MediaKind } from '../../private/records';
import { getTagValue } from '../../../utils/format';
import { listAll, offChain, stillGoing, timeOf } from '../actionLog';
import { drawable, THUMB_MAX_BYTES } from '../thumb';
import type { MintedItem, MintedKind, Reader, ReadWallet } from '../types';
import { plain, txidOf } from './text';

/**
 * Media minted privately in this wallet (private/privateMint.ts). The list is built from the wallet's own notes: what
 * sort of thing it is, and when. The name is inside the encrypted file, so it is opened row by row, on screen only.
 */
const KINDS: Record<MediaKind, MintedKind> = {
  picture: 'picture',
  bavatar: 'picture',
  music: 'music',
  video: 'video',
  document: 'document',
  '3d': 'other',
};
const PAGE = 500;
const MAX = 50_000;

async function revealedRecords(wallet: ReadWallet): Promise<Set<string>> {
  const out = new Set<string>();
  const { actions } = await wallet.listActions({ labels: [REVEAL_LABEL], includeOutputs: true, limit: 500 });
  for (const a of actions)
    for (const o of a.outputs ?? [])
      for (const t of o.tags ?? []) if (t.startsWith('reveal:')) out.add(t.slice(7).replace(':', '.'));
  return out;
}

/** The first record of an item, opened. Null when the wallet's list has moved on, or it isn't this wallet's. */
async function openHead(wallet: ReadWallet, item: MintedItem) {
  const { outputs } = await wallet.listOutputs({
    basket: PRIVATE_BASKET,
    include: 'locking scripts',
    limit: 1,
    offset: item.ref?.index ?? 0,
  });
  const o = outputs[0];
  if (!o?.lockingScript || o.outpoint !== item.outpoint) return null;
  return readMediaHead(wallet as WalletInterface, Script.fromHex(o.lockingScript));
}

export const privateReader: Reader = {
  id: 'private',
  label: 'private mints',
  list: async (wallet) => {
    const heads: { index: number; outpoint: string; kind: MintedKind; id: string }[] = [];
    let index = 0;
    for (let offset = 0; offset < MAX; offset += PAGE) {
      const { outputs } = await wallet.listOutputs({ basket: PRIVATE_BASKET, includeTags: true, limit: PAGE, offset });
      for (const o of outputs) {
        const id = getTagValue(o.tags, 'kid') ?? '';
        if ((o.tags ?? []).includes('part:head') && isKid(id))
          heads.push({
            index,
            outpoint: o.outpoint,
            id,
            kind: KINDS[getTagValue(o.tags, 'kind') as MediaKind] ?? 'other',
          });
        index++;
      }
      if (outputs.length < PAGE) break;
    }
    if (!heads.length) return [];
    const [actions, revealed] = await Promise.all([listAll(wallet, [MEDIA_LABEL]), revealedRecords(wallet)]);
    const times = new Map(actions.map((a) => [a.txid, a]));
    return heads.flatMap((h): MintedItem[] => {
      const txid = txidOf(h.outpoint);
      const a = times.get(txid);
      if (offChain(a?.status)) return [];
      const open = revealed.has(h.outpoint.replace('_', '.'));
      return [
        {
          key: `private:${h.outpoint}`,
          source: 'private',
          kind: h.kind,
          txid,
          outpoint: h.outpoint,
          at: timeOf(a?.labels),
          versions: 1,
          copies: 1,
          seen: open ? 'public' : 'private',
          revealed: open,
          ...(stillGoing(a?.status) ? { pending: true } : {}),
          ref: { index: h.index, id: h.id },
        },
      ];
    });
  },
  detail: async (wallet, item) => {
    const head = await openHead(wallet, item);
    if (!head) return {};
    const { header, body } = head;
    // A video's cover sits near its start, and a small picture is all in the first record: read once for both.
    const small = item.kind === 'video' || header.chunks === 1 ? drawable(item, body, header.mime) : undefined;
    return { title: plain(header.name) || undefined, bytes: header.bytes, small };
  },
  /** A picture in several parts. */
  small: async (wallet, item, log, detail) => {
    if (item.kind !== 'picture' || !detail?.bytes || detail.bytes > THUMB_MAX_BYTES) return null;
    const outputs = ((await log.scripts(item.txid)) ?? []).map((s) => ({ outputIndex: s.vout, lockingScript: s.hex }));
    const files = await readMediaAction(wallet as WalletInterface, { txid: item.txid, outputs });
    const found = files.find((f) => f.kid === item.ref?.id);
    return found ? drawable(item, found.file, found.header.mime) : null;
  },
};

/** The whole file, opened in memory for the viewer. Null when it isn't this wallet's, or part of it is missing. */
export async function openPrivate(wallet: ReadWallet, item: MintedItem): Promise<PrivateItem | null> {
  const actions = await listAll(wallet, [MEDIA_LABEL]);
  const offset = actions.findIndex((a) => a.txid === item.txid);
  if (offset < 0) return null;
  const { actions: one } = await wallet.listActions({
    labels: [MEDIA_LABEL],
    includeOutputs: true,
    includeOutputLockingScripts: true,
    limit: 1,
    offset,
  });
  if (one[0]?.txid !== item.txid) return null;
  const found = await readMediaAction(wallet as WalletInterface, one[0]);
  return found.find((f) => f.kid === item.ref?.id) ?? null;
}
