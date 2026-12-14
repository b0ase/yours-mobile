/**
 * Key linkage reveals (BRC-69): what a site asks the wallet to show, in plain words, and the record kept of it.
 *
 * BRC-100 lets a site ask the wallet to reveal key linkage to a verifier:
 *  - revealCounterpartyKeyLinkage: the shared secret with one counterparty. With it the verifier can work out EVERY
 *    key the user has ever used, or will use, with that counterparty.
 *  - revealSpecificKeyLinkage: how one key (a protocol, a keyID, a counterparty) links to the user's identity key.
 *
 * Neither can be taken back: "Information already given to an auditor cannot be cryptographically recalled by revoking
 * a permission later" (Craig Wright, wallet privacy, 5 Dec 2026). So a site's reveal asks every time, one approval per
 * reveal, and is never covered by a stored grant (sharedKeySigning.ts guardSharedKeySigning); the sheet says the scope
 * (one key, or everything with a counterparty) and who receives it (permissionBundle.ts); and each approved reveal is
 * recorded in the site's connection log (mobile/wallet/connectionLog.ts recordDisclosure). Public data only: never the
 * linkage itself, never a secret.
 *
 * Pure, no imports: the guard passes counterparties in their one spelling ('anyone', 'self' or a public key in hex).
 */

export type KeyLinkScope = 'counterparty' | 'specific';

/** What a reveal shows, read from the call's own arguments. */
export interface KeyLinkInfo {
  scope: KeyLinkScope;
  /** Who receives the linkage (a public key, hex; or 'anyone'). */
  verifier: string;
  /** Counterparty-wide: whose keys with the user are revealed. Specific: the one key's counterparty. */
  counterparty: string;
  /** Specific only: the key's protocol. */
  protocolID?: [number, string];
  /** Specific only: the key's keyID. */
  keyID?: string;
}

/** One approved reveal, as the site's activity keeps it. Public data only. */
export interface KeyLinkDisclosure extends KeyLinkInfo {
  at: number;
  privileged?: boolean;
}

export const LINKAGE_METHODS = ['revealCounterpartyKeyLinkage', 'revealSpecificKeyLinkage'] as const;
export type LinkageMethod = (typeof LINKAGE_METHODS)[number];

const MAX_TEXT = 400;
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() && v.length <= MAX_TEXT ? v.trim() : undefined;

/**
 * The reveal a call asks for, or null when its arguments are not a reveal the wallet can make (the wallet itself then
 * refuses the call). `canon` gives a counterparty's one spelling (sharedKeySigning.ts canonicalCounterparty).
 */
export const keyLinkInfoOf = (
  method: LinkageMethod,
  args: unknown,
  canon: (cp: unknown) => unknown = (cp) => cp,
): KeyLinkInfo | null => {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const a = args as { verifier?: unknown; counterparty?: unknown; protocolID?: unknown; keyID?: unknown };
  const verifier = str(canon(a.verifier));
  const counterparty = str(canon(a.counterparty));
  if (!verifier || !counterparty) return null;
  if (method === 'revealCounterpartyKeyLinkage') return { scope: 'counterparty', verifier, counterparty };
  const p = a.protocolID;
  if (
    !Array.isArray(p) ||
    p.length !== 2 ||
    (p[0] !== 0 && p[0] !== 1 && p[0] !== 2) ||
    typeof p[1] !== 'string' ||
    !p[1].trim()
  )
    return null;
  if (typeof a.keyID !== 'string' || a.keyID.length > MAX_TEXT) return null;
  return { scope: 'specific', verifier, counterparty, protocolID: [p[0], p[1]], keyID: a.keyID };
};

/**
 * The protocol the permissions manager files a reveal under (toolbox WalletPermissionsManager): level 2, named
 * "counterparty key linkage revelation <counterparty>" or "specific key linkage revelation <name> <keyID or all>",
 * with the verifier as its counterparty. Kept the same so Details shows what the toolbox would have asked.
 */
export const linkageProtocolID = (info: KeyLinkInfo): [2, string] =>
  info.scope === 'counterparty'
    ? [2, `counterparty key linkage revelation ${info.counterparty}`]
    : [
        2,
        `specific key linkage revelation ${info.protocolID?.[1] ?? ''} ${info.protocolID?.[0] === 2 ? info.keyID : 'all'}`,
      ];

/** A key or id as sheets show it: the first 8 characters and "…" when longer. */
export const shortId = (s: string): string => (s.length > 8 ? `${s.slice(0, 8)}…` : s);

/** A party in words: 'anyone' and 'self' as words, a key shortened. Quotes and control characters dropped. */
export const partyWords = (p: string): string => {
  if (p === 'anyone') return 'anyone';
  if (p === 'self') return 'yourself';
  return shortId(clean(p));
};

const clean = (s: string) =>
  [...s]
    .filter((c) => {
      const code = c.charCodeAt(0);
      return code > 0x1f && !(code >= 0x7f && code <= 0x9f) && !/["'`‘’“”«»]/.test(c);
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();

const NAME_MAX = 40;
const shownName = (name: string) => {
  const c = clean(name);
  return c.length > NAME_MAX ? `${c.slice(0, NAME_MAX - 1)}…` : c;
};

export const CANT_TAKE_BACK = "This can't be taken back.";

/**
 * The sheet line, naming the site that asks, who receives it (the verifier) and the scope:
 *  - counterparty-wide: "Let 03ab12cd… see every key you use with 02ef34ab… (asked by site.com). This can't be taken back."
 *  - specific: 'Let 03ab12cd… see how one key ("chat", key 7f3a9c21…) links to you (asked by site.com). This can't be
 *    taken back.'
 */
export const keyLinkLineText = (info: KeyLinkInfo, site: string): string => {
  const who = partyWords(info.verifier);
  if (info.scope === 'counterparty')
    return `Let ${who} see every key you use with ${partyWords(info.counterparty)} (asked by ${site}). ${CANT_TAKE_BACK}`;
  return `Let ${who} see how one key (${oneKey(info)}) links to you (asked by ${site}). ${CANT_TAKE_BACK}`;
};

/** '"chat", key 7f3a9c21…': the one key's protocol name and keyID (left out when there is none). */
const oneKey = (info: KeyLinkInfo): string => {
  const name = shownName(info.protocolID?.[1] ?? '') || 'unknown';
  const key = shortId(clean(info.keyID ?? ''));
  return key ? `"${name}", key ${key}` : `"${name}"`;
};

/** Details: every public value in full, for a reader who checks keys. */
export const keyLinkDetail = (info: KeyLinkInfo): string =>
  info.scope === 'counterparty'
    ? `every key with counterparty ${info.counterparty} · shown to verifier ${info.verifier}`
    : `one key: protocol "${info.protocolID?.[1] ?? ''}" level ${info.protocolID?.[0] ?? ''} · key id ${info.keyID ?? ''} · counterparty ${info.counterparty} · shown to verifier ${info.verifier}`;

/** One line of a site's activity: what was shown and to whom (ConnectionsView). */
export const disclosureText = (d: KeyLinkInfo): string =>
  d.scope === 'counterparty'
    ? `Every key with ${partyWords(d.counterparty)}, shown to ${partyWords(d.verifier)}`
    : `One key (${oneKey(d)}), shown to ${partyWords(d.verifier)}`;

/**
 * A request the permissions manager raised itself for a reveal (usageType 'linkageRevelation', from a path the guard
 * does not see), read back from its protocol name. The counterparty-wide name carries the counterparty; the specific
 * one carries "<name> <keyID or all>", which can't be split reliably, so it is shown whole as the protocol name.
 */
export const keyLinkInfoFromProtocol = (
  protocolID: readonly unknown[] | undefined,
  verifier: string | undefined,
): KeyLinkInfo | null => {
  const name = typeof protocolID?.[1] === 'string' ? protocolID[1] : '';
  const cpPrefix = 'counterparty key linkage revelation ';
  const spPrefix = 'specific key linkage revelation ';
  const v = verifier || 'unknown';
  if (name.startsWith(cpPrefix))
    return { scope: 'counterparty', verifier: v, counterparty: name.slice(cpPrefix.length) };
  if (name.startsWith(spPrefix))
    return {
      scope: 'specific',
      verifier: v,
      counterparty: 'unknown',
      protocolID: [2, name.slice(spPrefix.length)],
      keyID: '',
    };
  return null;
};
