import { Utils, type WalletInterface } from '@bsv/sdk';

/**
 * The wallet's half of "Continue with X" (docs/CONTINUE-WITH-X.md). Kept in lockstep with site/lib/xFront.js
 * (xLinkStatement, X_LINK_PROTOCOL): the identity key signs "my key ↔ X user <id> (@name) at <time>" for the one X
 * login auth.bwalletx.com witnessed (`flow`), so the signature can't be replayed into another login.
 *
 * The protocol is reserved (services/reservedProtocolList.ts): no site may get a user's wallet to sign one, or it
 * could link that user's key to the site's own X login.
 *
 * Not wired into the UI yet: the web wallet's `?bwxx=1` landing (passkey unlock / one-step passkey create, then
 * this) is the next PR.
 */
export const X_LINK_PROTOCOL: [2, string] = [2, 'bwalletx x link'];
export const X_LINK_KEY_ID = '1';
export const X_FRONT_SERVER = 'https://auth.bwalletx.com';

export type XPending = {
  flow: string;
  x: { id: string; username: string };
  client: { id: string; name: string; site: string };
  returnOrigin: string;
  /** The key this X account is linked to today, if any. Moving it needs the user's explicit Replace. */
  linkedKey: string | null;
  /** The site's own pairing parameters, to pair the web wallet with the site after the link. */
  pair: string | null;
  expiresAt: string;
};

export type XLinkResult = {
  ok: true;
  attestation: Record<string, unknown>;
  /** The site's return URL with the attestation in the fragment (#bwx_x=…). */
  redirect: string;
  pair: string | null;
};

export const xLinkStatement = (f: {
  identityKey: string;
  xId: string;
  xUsername: string;
  timestamp: number;
  flow: string;
  replaces?: string;
}) =>
  [
    'bWalletX X link v1',
    `My key ${f.identityKey} is linked to X user ${f.xId} (@${f.xUsername}) at ${new Date(f.timestamp).toISOString()}.`,
    `Flow: ${f.flow}`,
    `Replaces: ${f.replaces || 'none'}`,
  ].join('\n');

/** The web wallet's landing after X: https://web.bwalletx.com/m/settings?bwxx=1 */
export const isXFrontLanding = (search: string) => new URLSearchParams(search).get('bwxx') === '1';

/** What the server witnessed. Same site as auth.bwalletx.com, so its HttpOnly flow cookie rides along. */
export const fetchXPending = async (f: typeof fetch = fetch, server = X_FRONT_SERVER): Promise<XPending> => {
  const r = await f(`${server}/x/pending`, { credentials: 'include', cache: 'no-store' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error || 'No X sign-in is waiting. Start again on the site.');
  return j as XPending;
};

export class XLinkError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly linkedKey?: string,
  ) {
    super(message);
  }
}

/** Sign the link for this wallet's identity key and post it. `replace` = the old key, only after the user said so. */
export const postXLink = async (
  wallet: Pick<WalletInterface, 'getPublicKey' | 'createSignature'>,
  pending: Pick<XPending, 'flow' | 'x'>,
  {
    replace,
    now = Date.now(),
    f = fetch,
    server = X_FRONT_SERVER,
  }: {
    replace?: string;
    now?: number;
    f?: typeof fetch;
    server?: string;
  } = {},
): Promise<XLinkResult> => {
  const { publicKey: identityKey } = await wallet.getPublicKey({ identityKey: true });
  const text = xLinkStatement({
    identityKey,
    xId: pending.x.id,
    xUsername: pending.x.username,
    timestamp: now,
    flow: pending.flow,
    replaces: replace,
  });
  const { signature } = await wallet.createSignature({
    data: Utils.toArray(text, 'utf8'),
    protocolID: X_LINK_PROTOCOL,
    keyID: X_LINK_KEY_ID,
    counterparty: 'anyone',
  });
  const r = await f(`${server}/x/link`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      identityKey,
      timestamp: now,
      signature: Utils.toHex(signature),
      ...(replace && { replace }),
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new XLinkError(j?.error || 'Linking X failed. Start again on the site.', j?.code, j?.linkedKey);
  return j as XLinkResult;
};
