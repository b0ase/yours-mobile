import type { WalletOutput } from '@bsv/sdk';
import { getOutputName, getTagValue } from '../../../utils/format';
import { documentLabel, isMediaOutput, kindOf } from '../../media/media';
import { extractInscription } from '../../media/nftViewer';
import { Script } from '@bsv/sdk';
import { offChain, stillGoing } from '../actionLog';
import type { ActionLog, MintedItem, MintedKind, Reader } from '../types';
import { drawable, THUMB_MAX_BYTES } from '../thumb';
import { plain, scriptBytes, txidOf } from './text';

/**
 * What this wallet minted in public and still holds: the collectibles whose first transaction is one this wallet made
 * itself. Collectibles that were sent to it belong to Wallet › NFTs, not here.
 */
const PAGE = 500;
const MAX = 50_000;
const SHEETS = new Set(['XLS', 'XLSX']);

const kindFor = (mime: string | undefined): MintedKind => {
  const k = kindOf(mime);
  if (k !== 'other') return k === 'images' ? 'picture' : k;
  if ((mime ?? '').split(';')[0].trim().toLowerCase() === 'text/csv') return 'sheet';
  const doc = documentLabel(mime);
  return doc ? (SHEETS.has(doc) ? 'sheet' : 'document') : 'other';
};

/** Where it was minted: its origin when the wallet knows one, else where it is now (it never moved). */
const originOf = (o: WalletOutput) => getTagValue(o.tags, 'origin') || o.outpoint;

/** The script it was minted in, from the wallet's own copy. */
const mintScript = async (item: MintedItem, log: ActionLog) => {
  const vout = Number((item.ref?.id ?? '').split(/[._]/)[1]) || 0;
  return (await log.scripts(item.txid))?.find((s) => s.vout === vout)?.hex;
};

export const publicReader: Reader = {
  id: 'public',
  label: 'public mints',
  list: async (wallet, log) => {
    const outputs: WalletOutput[] = [];
    for (let offset = 0; offset < MAX; offset += PAGE) {
      const r = await wallet.listOutputs({
        basket: '1sat',
        includeTags: true,
        includeCustomInstructions: true,
        limit: PAGE,
        offset,
      });
      outputs.push(...r.outputs);
      if (r.outputs.length < PAGE) break;
    }
    const media = outputs.filter(isMediaOutput);
    if (!media.length) return [];
    const actions = await log.all();
    const rows = new Map<string, MintedItem & { sha?: string }>();
    for (const o of media) {
      const origin = originOf(o);
      const minted = actions.get(txidOf(origin));
      if (!minted?.made || offChain(minted.status) || offChain(actions.get(txidOf(o.outpoint))?.status)) continue;
      const title = plain(getOutputName(o, '')) || undefined;
      const sha = getTagValue(o.tags, 'sha256');
      // One mint is one row: a run of identical copies says how many, and a video's cover picture isn't an item.
      const k = `${txidOf(origin)}:${title ?? sha ?? origin}`;
      const had = rows.get(k);
      if (had) {
        if (had.sha && had.sha === sha) had.copies++;
        continue;
      }
      const mime = getTagValue(o.tags, 'type');
      rows.set(k, {
        key: `public:${origin}`,
        source: 'public',
        kind: kindFor(mime),
        txid: txidOf(origin),
        outpoint: o.outpoint,
        at: minted.at,
        versions: 1,
        copies: 1,
        seen: 'public',
        title,
        mime,
        ...(stillGoing(minted.status) ? { pending: true } : {}),
        ref: { id: origin },
        sha,
      });
    }
    return [...rows.values()];
  },
  detail: async (_wallet, item, log) => {
    const hex = await mintScript(item, log);
    return hex ? { bytes: extractInscription(Script.fromHex(hex))?.data.length || scriptBytes(hex) } : {};
  },
  // Drawn from the wallet's own copy, so nobody is asked for it.
  small: async (_wallet, item, log) => {
    if (item.kind !== 'picture' && item.kind !== 'video') return null;
    const hex = await mintScript(item, log);
    if (!hex || hex.length > 2 * THUMB_MAX_BYTES) return null;
    const data = extractInscription(Script.fromHex(hex))?.data;
    return data ? drawable(item, data, item.mime) : null;
  },
};
