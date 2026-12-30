import { Utils, type WalletProtocol } from '@bsv/sdk';
import type { ActionLog, Detail, MintedItem, ReadWallet, Reader } from '../types';
import { mapOf, plain, scriptBytes, TXID, txidOf } from './text';

/**
 * Spreadsheets (bSheetsX) and documents (bWriterX). Both apps leave a small coin in the wallet for each save, in a
 * basket of their own, with a note beside it: which spreadsheet or document, which version, when. The name is in the
 * note too, encrypted by itself; it is never on chain.
 *   bSheetsX: bsheetsx chain/kit.mjs, basket 'bsheetsx', { keyID: '<id>/coin', n, at, hash, title? }
 *   bWriterX: bitcoin-writer lib/writer/wallet-chain.ts, basket 'bitcoin writer',
 *             { keyID: '<id>/chain', kind: 'save' | 'fork' | 'edition', version, ts, prev, content_hash, title? }
 *
 * ⚠ Only TITLES is ever decrypted here. The keys that open a spreadsheet or a document ([1,'bsheetsx'] and
 * [1,'bitcoin writer']) are never used: a list has no business opening what it lists.
 */
export const TITLES: WalletProtocol = [1, 'boffice titles'];
export const SHEETS_BASKET = 'bsheetsx';
export const DOCUMENTS_BASKET = 'bitcoin writer';

const PAGE = 500;
const MAX = 20_000;
const SEALED = /^[A-Za-z0-9+/=]{24,1400}$/;

type Save = { id: string; txid: string; outpoint: string; n: number; at: number; edition: boolean; sealed?: string };

async function saves(wallet: ReadWallet, basket: string, parse: (note: Record<string, unknown>) => Partial<Save>) {
  const out: Save[] = [];
  for (let offset = 0; offset < MAX; offset += PAGE) {
    const { outputs } = await wallet.listOutputs({ basket, includeCustomInstructions: true, limit: PAGE, offset });
    for (const o of outputs) {
      let note: Record<string, unknown>;
      try {
        note = JSON.parse(o.customInstructions ?? '') ?? {};
      } catch {
        continue;
      }
      const id = String(note.keyID ?? '').split('/')[0];
      const txid = txidOf(o.outpoint);
      const s = parse(note);
      if (!TXID.test(txid) || !/^[0-9a-f-]{8,64}$/i.test(id) || !s.n) continue;
      const sealed = typeof note.title === 'string' && SEALED.test(note.title) ? note.title : undefined;
      out.push({ id, txid, outpoint: o.outpoint, n: s.n, at: s.at || 0, edition: !!s.edition, sealed });
    }
    if (outputs.length < PAGE) break;
  }
  return out;
}

/** One row for each spreadsheet or document: its newest save. */
export function group(all: Save[], source: 'sheets' | 'documents'): MintedItem[] {
  const by = new Map<string, Save[]>();
  for (const s of all) {
    const k = `${s.edition ? 'edition:' + s.txid : s.id}`;
    by.set(k, [...(by.get(k) ?? []), s]);
  }
  return [...by.entries()].map(([k, list]) => {
    const newest = [...list].sort((a, b) => b.at - a.at || b.n - a.n)[0];
    // Older bWriterX saves used up the coin of the save before, so the count of coins can be short: the newest save's
    // own number is then the better one.
    const versions = newest.edition ? 1 : Math.max(new Set(list.map((s) => s.txid)).size, newest.n);
    // A save made before names were kept has none; the name of a later or earlier save will do.
    const sealedTitle = newest.sealed ?? [...list].sort((a, b) => b.at - a.at).find((s) => s.sealed)?.sealed;
    return {
      key: `${source}:${k}`,
      source,
      kind: source === 'sheets' ? 'sheet' : 'document',
      txid: newest.txid,
      outpoint: newest.outpoint,
      at: newest.at,
      versions,
      copies: 1,
      seen: newest.edition ? 'public' : source === 'sheets' ? 'private' : 'encrypted',
      ref: { id: newest.id, sealedTitle: newest.edition ? undefined : sealedTitle, edition: newest.edition },
    };
  });
}

const num = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : 0);

async function detail(wallet: ReadWallet, item: MintedItem, log: ActionLog): Promise<Detail> {
  const { sealedTitle, id = '', edition } = item.ref ?? {};
  const title = sealedTitle
    ? wallet
        .decrypt({
          ciphertext: Utils.toArray(sealedTitle, 'base64'),
          protocolID: TITLES,
          keyID: id,
          counterparty: 'self',
        })
        .then((r) => plain(Utils.toUTF8(r.plaintext)) || undefined)
        .catch(() => undefined)
    : undefined;
  const scripts = await log.scripts(item.txid).catch(() => null);
  const data = scripts?.reduce<string>((best, s) => (s.hex.length > best.length ? s.hex : best), '');
  // An edition is a public record: its title is there for anyone to read.
  const open = edition && data ? mapOf(data)?.title : undefined;
  return {
    title: (await title) ?? (open ? plain(open) || undefined : undefined),
    // The book itself isn't on chain, so the size of its record would only mislead.
    bytes: data && !edition ? scriptBytes(data) : undefined,
  };
}

export const sheetsReader: Reader = {
  id: 'sheets',
  label: 'spreadsheets',
  list: async (wallet) => group(await saves(wallet, SHEETS_BASKET, (c) => ({ n: num(c.n), at: num(c.at) })), 'sheets'),
  detail,
};

export const documentsReader: Reader = {
  id: 'documents',
  label: 'documents',
  list: async (wallet) =>
    group(
      await saves(wallet, DOCUMENTS_BASKET, (c) =>
        // A fork splits a document's history in two. It isn't a save, and has nothing to open.
        c.kind === 'fork'
          ? {}
          : c.kind === 'edition'
            ? { n: 1, at: num(c.ts), edition: true }
            : { n: num(c.version), at: num(c.ts) },
      ),
      'documents',
    ),
  detail,
};
