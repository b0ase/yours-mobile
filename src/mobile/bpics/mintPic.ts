import type { WalletInterface } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import { mintMedia } from '../mint/mintMedia';
import { estimateCost } from '../mint/mint';
import { mintPrivateMedia, privateMediaBytes } from '../private/privateMint';
import { queuedResult, RepeatGuard, repeatRefusal } from '../../services/repeatGuard';
import { base64ToBytes, buildPicMap, withRepeatGuard } from './bpics';

export type PicToMint = {
  base64: string;
  contentType: string;
  title: string;
  /** Public pictures only: a private one keeps its title, encrypted, and nothing else. */
  description: string;
  share: boolean;
  feeSats: number;
};

/** What the mint costs: a private picture is a little bigger on chain than the file itself. */
export const picCost = (bytes: number, share: boolean, satsPerKb: number, rate: number) =>
  estimateCost(share ? bytes : privateMediaBytes(bytes), satsPerKb, rate);

const privateGuard = new RepeatGuard();

/**
 * The encrypted bytes differ every time, so a repeat is known by the picture itself: this account, this title, this
 * file. A hash, in memory only.
 */
async function privateFingerprint(wallet: WalletInterface, p: PicToMint): Promise<string> {
  const { publicKey } = await wallet.getPublicKey({ identityKey: true });
  const text = JSON.stringify([publicKey, p.title.trim(), p.contentType, p.base64]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Mints one picture. "Share in bPics" ticked: a public inscription, listed in the library. Unticked: encrypted on this
 * device with the wallet's own keys (private/privateMint.ts, the Mint screen's Private), so only this wallet can open
 * it. `sealed` says which one went out.
 */
export async function mintPic(
  ctx: OneSatContext,
  p: PicToMint,
  guard: RepeatGuard = privateGuard,
): Promise<{ txid: string; sealed: boolean }> {
  if (p.share) {
    const { txid } = await mintMedia(withRepeatGuard(ctx), {
      base64Content: p.base64,
      contentType: p.contentType,
      title: p.title,
      description: p.description,
      collection: { kind: 'none' },
      feeSats: p.feeSats,
      map: buildPicMap({ title: p.title, description: p.description }),
    });
    return { txid, sealed: false };
  }
  const print = await privateFingerprint(ctx.wallet as WalletInterface, p);
  const earlier = guard.check(print);
  if (earlier) throw new Error(repeatRefusal(earlier));
  try {
    const { txid } = await mintPrivateMedia(ctx, {
      file: base64ToBytes(p.base64),
      mime: p.contentType,
      name: p.title.trim(),
      kind: 'picture',
      feeSats: p.feeSats,
    });
    guard.record(print, { txid });
    return { txid, sealed: true };
  } catch (e) {
    // Made, and still being sent by the wallet: trying again would pay twice.
    const queued = queuedResult(e);
    if (queued) guard.record(print, { txid: queued.txid });
    throw e;
  }
}
