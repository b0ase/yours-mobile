import { isSafeImageType, type Pic } from './bpics';
import type { MediaItem } from '../media/useWalletMedia';
import type { PrivatePiece } from '../private/PrivateVault';

/** One picture as the grid and the lightbox see it, from any tab. */
export type Item = {
  key: string;
  origin: string;
  urls: string[];
  name: string;
  description: string;
  contentType: string;
  /** Block height; 0 = not yet mined (Pending). Undefined = unknown (wallet items). */
  height?: number;
  owner?: string;
  who?: string;
  avatar?: string;
  shared?: boolean;
  /** My pics only. 'you' = really encrypted, not revealed. The Private badge shows for nothing else.
   *  'unknown' = encrypted, but whether it was revealed couldn't be found out. */
  opens?: 'you' | 'anyone' | 'revealed' | 'unknown';
  pending?: boolean;
  pic?: Pic;
  walletUrl?: string;
  /** An encrypted picture, opened in memory: what is on chain can't be linked to or downloaded as a picture. */
  file?: Blob;
  /** On-chain collection items: collection name, item number, listing price (sats; 0 = not listed). */
  collection?: string;
  number?: string;
  price?: number;
};

export const txidOf = (origin: string) => origin.slice(0, 64);

/** Pictures minted in this session that the wallet list hasn't returned yet. `sealed` = it went out encrypted. */
export type JustMinted = { txid: string; uri: string; title: string; sealed: boolean };

type Held = Pick<MediaItem, 'origin' | 'name' | 'type' | 'url'> & { output: { outpoint: string } };

/**
 * My pics: just minted, then the encrypted ones, then the wallet's ordinary picture ordinals. An ordinary one is on
 * chain as it is, whatever it was called when it was added, so anyone can open it.
 */
export function myPics(held: Held[], sealed: PrivatePiece[], justMinted: JustMinted[]): Item[] {
  const plain = held.filter((i) => isSafeImageType(i.type));
  const opened = sealed.filter((i) => isSafeImageType(i.header.mime));
  const listed = new Set([...plain.map((i) => txidOf(i.origin)), ...opened.map((i) => txidOf(i.outpoint))]);
  const shared = new Set(justMinted.filter((m) => !m.sealed).map((m) => m.txid));
  return [
    ...justMinted
      .filter((m) => !listed.has(m.txid))
      .map(
        (m): Item => ({
          key: `pending-${m.txid}`,
          origin: `${m.txid}_0`,
          urls: [m.uri],
          name: m.title,
          description: '',
          contentType: 'image/jpeg',
          pending: true,
          shared: !m.sealed,
          opens: m.sealed ? 'you' : 'anyone',
        }),
      ),
    ...opened.map(
      (p): Item => ({
        key: `private:${p.outpoint}`,
        origin: p.outpoint.replace(':', '_'),
        urls: [p.url],
        name: p.header.name,
        description: '',
        contentType: p.header.mime,
        opens: p.revealed === null ? 'unknown' : p.revealed ? 'revealed' : 'you',
        file: new Blob([p.file], { type: p.header.mime }),
      }),
    ),
    ...plain.map(
      (p): Item => ({
        key: p.output.outpoint,
        origin: p.origin,
        urls: [p.url],
        name: p.name,
        description: '',
        contentType: p.type ?? '',
        shared: shared.has(txidOf(p.origin)) || undefined,
        opens: 'anyone',
        walletUrl: p.url,
      }),
    ),
  ];
}
