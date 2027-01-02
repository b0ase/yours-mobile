/**
 * Output baskets that belong to the wallet itself (b-Aware report, 23 Oct 2026). Their outputs are the user's
 * coins, ordinals, tokens, locks and names, with tags and decrypted custom instructions. No outside site or app
 * may list, insert into or relinquish from them: a call from any originator other than the wallet's own is
 * refused before any permission prompt, and no grant for them is ever stored or honoured.
 *
 * The permissions manager upstream reserves only 'default' and names starting 'admin'.
 *
 * BRC-147 read via the collectibles grant (12 Dec 2026, Pixel Reef): a site's listOutputs({ basket: '1sat' }) is answered
 * by the background before it reaches the permissions manager (services/ordinalsBasketRead.ts), behind the same
 * read-only "See your collectibles (read-only)" grant as getCollectiblesSummary, with rows rebuilt to BRC-147's public
 * fields (current outpoint, origin, type, collection, name, content). The basket stays reserved here: a direct
 * listOutputs, relinquishOutput or grant for it is still refused, and its coins still can't be named as inputs.
 */
import { DEPOSIT_BASKET } from '@1sat/types';
import { canonicalInputs, canonicalOutpoint, hasNoTxid } from './canonicalOutpoint';
import { everyOutput } from './everyOutput';
import { takeTokenInsertionTicket } from './siteTokens';
import { APP_NAME } from '../mobile/storeBuild';

/** Same value as permissionBundle.TRUST_SITE_BASKET (not imported: permissionBundle imports this file). */
const TRUST_SITE_BASKET = 'bwalletx.trust-site';
/**
 * Same value as privateMint.PRIVATE_BASKET: the user's private media (not imported: privateMint reaches this file
 * through feedApi → … → balanceSummary, a cycle; reservedBaskets.test.ts pins the two equal).
 */
export const PRIVATE_MEDIA_BASKET = 'bmintx private';
/** The "Block this site" record: kept in the same store so "Forget site" in Settings removes it (unblocks). */
export const BLOCK_SITE_BASKET = 'bwalletx.block-site';
/** One site's "See your balance (read-only)" grant (services/balanceSummary.ts): a record, never a basket a site can read. */
export const BALANCE_READ_BASKET = 'bwalletx.balance-read';
/** One site's "See your collectibles (read-only)" grant (services/collectiblesSummary.ts): a record, never a basket. */
export const COLLECTIBLES_READ_BASKET = 'bwalletx.collectibles-read';
/** One site's "Prove a collectible is yours" grant (services/collectibleProof.ts): a record, never a basket. */
export const COLLECTIBLE_PROOF_BASKET = 'bwalletx.collectible-proof';
/** bMailX's "Read your mail" grant (services/mailRead.ts): a record, never a basket. */
export const MAIL_READ_BASKET = 'bwalletx.mail-read';
/** Our own apps' "Use your contacts" grant (services/contactsRead.ts): a record, never a basket. */
export const CONTACTS_READ_BASKET = 'bwalletx.contacts-read';
/** bPhoneX's "Make and answer calls as you" grant (services/callSession.ts): a record, never a basket. */
export const CALL_SESSION_BASKET = 'bwalletx.call-session';

/** Old names of the ordinals and token baskets: an account not yet re-filed (services/legacyBaskets.ts) keeps coins there. */
const OLD_NAMES = ['ordinals', 'bsv20'];

const RESERVED = new Set([
  'default',
  ...OLD_NAMES,
  '1sat',
  'bsv21',
  // The legacy name of 'bsv21' (services/legacyBaskets.ts): an account not yet re-filed keeps its tokens there.
  'p 1sat bsv21',
  'lock',
  'opns',
  'fund',
  'funding',
  'vesting',
  // Deposit coins ('1sat-deposit'): the wallet's own BSV, held for deposits (b-Aware 28 Oct 2026, fdbayu5). Without
  // it a site could name a deposit coin as an input and, under a fee-covering envelope, take it with no sheet.
  DEPOSIT_BASKET,
  // Private media ('bmintx private'): the encrypted 1-sat records of the user's private mints (b-Aware 8 Dec 2026).
  // Only the wallet's own vault and mint flows (admin originator) list or fill it; a site's wallet.mintPrivate
  // runs as the wallet itself (background handleMintPrivateSite).
  PRIVATE_MEDIA_BASKET,
  TRUST_SITE_BASKET,
]);

/**
 * Reserved baskets a site may still put outputs INTO (receive), never list, relinquish or spend from: the ordinals
 * basket ('1sat': a site's mint delivers the new inscription there, tokenblaster /1satordnance) and the deposit
 * basket. Receiving only adds an output to the person's wallet; what the site pays for is still the spend sheet.
 * Listing, relinquishing and naming these coins as inputs stay refused (fdbayu5 stays fixed). TERRORNODE audit,
 * 29 Oct 2026. (A site's BRC-147 read of '1sat' is served by the background behind the collectibles grant, not here:
 * see the header.)
 */
const SITE_INSERTABLE = new Set(['1sat', DEPOSIT_BASKET, ...OLD_NAMES]);

/** Pure: may an outside originator insert outputs into this reserved basket? */
export const siteMayInsertInto = (basket: unknown, usageType: unknown): boolean =>
  usageType === 'insertion' && typeof basket === 'string' && SITE_INSERTABLE.has(basket.trim().toLowerCase());

/**
 * The wallet library's own identity, post and signature records (@1sat/actions BAP_BASKET 'bap' holds the user's BAP
 * ID record, BSOCIAL_BASKET and SIGMA_BASKET their posts and signed inscriptions; b-Aware 909, BW-10). Sites share
 * these by design: a site's first post lists and fills 'bap' (permissionBundle.ts POST_BASKET), so they are not
 * reserved. But they are the person's, not one site's, so:
 *  - every site asks on a sheet for them: "Don't ask again" on a site never covers them (permissionBundle.ts
 *    isAutoGrantable);
 *  - no site may relinquish an output from them (that drops the ID record or a post from the wallet);
 *  - no site may name a coin in 'bap' (the ID record) as an input of its createAction.
 */
const IDENTITY_BASKETS = new Set(['bap', 'bsocial', 'sigma']);
/** The ID basket, whose coins a site can never spend (they carry the person's BAP identity chain). */
const ID_RECORD_BASKETS = ['bap'];

export const isIdentityBasket = (basket: unknown): boolean =>
  typeof basket === 'string' && IDENTITY_BASKETS.has(basket.trim().toLowerCase());

export const IDENTITY_RELINQUISH_REFUSAL = `A site can't remove your identity, posts or signatures from ${APP_NAME}`;

export const RESERVED_BASKET_REFUSAL = `This basket is reserved for ${APP_NAME} itself`;

export const OWN_COIN_REFUSAL = "A site can't spend your wallet's own coins, ordinals or names as its inputs";

/** Baskets whose coins a site's createAction may never name: all reserved ones but the tokens (sold via siteTokens). */
const SITE_SELLABLE = new Set(['bsv21', 'p 1sat bsv21']);
/** Other old basket names an account may still hold coins under. Not reserved by name; their coins still can't be named. */
const LEGACY_COIN_BASKETS = ['p 1sat ordinals', 'p 1sat opns', 'p 1sat lock'];
type ListFn = (a: unknown, o?: string) => Promise<{ outputs?: { outpoint?: string }[]; totalOutputs?: number }>;

/** Canonical outpoints of the wallet's own coins in reserved baskets. null when a listing failed or holds a row it can't read (refuse: can't tell). */
const walletOutpoints = async (list: ListFn, self: unknown, admin: string): Promise<Set<string> | null> => {
  const out = new Set<string>();
  for (const basket of [...RESERVED, ...LEGACY_COIN_BASKETS, ...ID_RECORD_BASKETS]) {
    if (SITE_SELLABLE.has(basket) || basket.startsWith('bwalletx.')) continue;
    try {
      const rows = await everyOutput<{ outpoint?: string }>(
        self as object,
        (a, o) => list.call(self, a, o),
        { basket },
        admin,
      );
      for (const o of rows) {
        if (hasNoTxid(o.outpoint)) continue;
        const op = canonicalOutpoint(o.outpoint);
        if (op === null) return null;
        out.add(op);
      }
    } catch {
      return null;
    }
  }
  return out;
};

/**
 * 64-hex basket names the wallet itself issues. None today. Every other 64-hex name is treated as a toolbox special
 * operation (b-Aware 26 Oct 2026, N2).
 */
const ISSUED_HEX_BASKETS = new Set<string>();

/**
 * A toolbox listOutputs special operation (sdk.specOpWalletBalance, specOpInvalidChange, …) or any other 64-hex
 * name the wallet did not issue. The toolbox rewrites these into queries over every basket (b-Aware 26 Oct 2026,
 * N2: specOpInvalidChange with the 'all' tag listed spent outputs across reserved baskets, decrypted custom
 * instructions included), so no outside site may name one.
 */
export const isSpecOpBasket = (basket: unknown): boolean => {
  if (typeof basket !== 'string') return false;
  const b = basket.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(b) && !ISSUED_HEX_BASKETS.has(b);
};

/**
 * Names that aren't baskets but another way to read the wallet's own: 'balance <name>' (BRC-112: the toolbox answers
 * with a total, whatever basket the name goes on to say) and 'p 1sat id' (@1sat/permission-module answers it from the
 * ordinals basket with no sheet). The other 'p 1sat' scopes ask on a sheet and stay as they are.
 */
const READS_OWN = [/^balance\s/, /^p\s+1sat\s+id$/];

export const isReservedBasket = (basket: unknown): boolean => {
  if (typeof basket !== 'string') return false;
  // Not plain ASCII: a database that compares text without accents could read it as one of the names below.
  if (!/^[\x20-\x7e]*$/.test(basket)) return true;
  const b = basket.trim().toLowerCase();
  if (!b) return false;
  return (
    RESERVED.has(b) ||
    b.startsWith('admin') ||
    b.startsWith('bwalletx.') ||
    isSpecOpBasket(b) ||
    READS_OWN.some((r) => r.test(b))
  );
};

/** How a sheet names a basket: names the wallet can't describe (special operations, hex) read "Unknown basket". */
export const basketDisplayName = (basket: unknown): string =>
  typeof basket !== 'string' || !basket.trim() || isSpecOpBasket(basket) || /^[0-9a-f]{32,}$/i.test(basket.trim())
    ? 'Unknown basket'
    : basket;

/** What a site's Disconnect leaves: the person's own records about the site (a block, "don't ask again"). */
export const keptOnDisconnect = (basket: string): boolean =>
  basket === BLOCK_SITE_BASKET || basket === TRUST_SITE_BASKET;

type BasketGrantStore = {
  listGrants(filter?: { type?: 'basket' }): Promise<{ key: { type: string; originator: string; basket?: string } }[]>;
  deleteGrant(key: never): Promise<void>;
};

/**
 * Remove every stored grant an outside originator holds for a reserved basket, special-operation (64-hex) names
 * included (upgrade migration; safe to run on every unlock). The site-trust and block records are kept: they are not basket grants. Returns how many were removed.
 */
export const revokeReservedBasketGrants = async (store: BasketGrantStore, adminOriginator: string) => {
  const grants = await store.listGrants({ type: 'basket' });
  let removed = 0;
  for (const g of grants) {
    const k = g.key;
    if (k.type !== 'basket' || k.originator === adminOriginator) continue;
    if (
      k.basket === TRUST_SITE_BASKET ||
      k.basket === BLOCK_SITE_BASKET ||
      k.basket === BALANCE_READ_BASKET ||
      k.basket === COLLECTIBLES_READ_BASKET ||
      k.basket === COLLECTIBLE_PROOF_BASKET ||
      k.basket === MAIL_READ_BASKET ||
      k.basket === CONTACTS_READ_BASKET ||
      k.basket === CALL_SESSION_BASKET ||
      !isReservedBasket(k.basket)
    )
      continue;
    await store.deleteGrant(k as never);
    removed++;
  }
  return removed;
};

/** Grouped (BRC-73) basket entries an outside app may be granted: reserved ones are dropped. */
export const withoutReservedBaskets = <T extends { basket?: unknown }>(items: T[] | undefined): T[] =>
  (items ?? []).filter((b) => !isReservedBasket(b.basket));

/**
 * Defence in depth inside the permissions manager: refuse reserved baskets for outside originators in
 * ensureBasketAccess (every basket method goes through it), before any stored grant or prompt is consulted, and
 * drop them from grouped grants.
 */
export function guardReservedBaskets<T extends object>(manager: T, adminOriginator: string): T {
  const m = manager as Record<string, unknown>;
  const ensure = m.ensureBasketAccess;
  if (typeof ensure === 'function') {
    m.ensureBasketAccess = async (args: { originator?: string; basket?: unknown; usageType?: unknown }) => {
      // A token delivery siteTokens.ts checked and rewrote (to a receive key the wallet gave this site): this one
      // insertion only, no grant stored, no sheet (docs/SITE-TOKENS.md). Listing and relinquishing stay refused.
      if (
        args?.originator !== adminOriginator &&
        takeTokenInsertionTicket(args?.originator, args?.basket, args?.usageType)
      )
        return true;
      // Receiving into the ordinals or deposit basket: allowed, no grant stored, no sheet (siteMayInsertInto).
      if (args?.originator !== adminOriginator && siteMayInsertInto(args?.basket, args?.usageType)) return true;
      if (args?.originator !== adminOriginator && isReservedBasket(args?.basket))
        throw new Error(`${RESERVED_BASKET_REFUSAL}: "${String(args.basket)}"`);
      return (ensure as (a: unknown) => Promise<boolean>).call(manager, args);
    };
  }
  // b-Aware 25 Oct 2026: a site naming one of the wallet's own coins (BSV, ordinals, locks, names…) as an input of its
  // createAction. The coin was counted as the site's own money, so the sheet priced only a fee (or none) while the
  // wallet's coin left. Refused before anything is built; the wallet's token coins are sold only behind the sell
  // sheet in siteTokens.ts (outermost), so 'bsv21' coins pass here.
  const create = m.createAction;
  const list = m.listOutputs;
  if (typeof create === 'function' && typeof list === 'function') {
    const forward = create as (a: unknown, o?: string) => Promise<unknown>;
    m.createAction = async (args: { inputs?: unknown }, originator?: string) => {
      if (originator === adminOriginator) return forward.call(manager, args, originator);
      const inputs = canonicalInputs(args?.inputs);
      if (inputs?.length) {
        const own = await walletOutpoints(list as ListFn, manager, adminOriginator);
        if (own === null || inputs.some((i) => own.has(i.outpoint))) throw new Error(OWN_COIN_REFUSAL);
      }
      return forward.call(manager, inputs ? { ...args, inputs } : args, originator);
    };
  }
  // A 'p <scheme> …' basket goes to its permission module, not ensureBasketAccess: refuse a reserved one first.
  for (const method of ['listOutputs', 'relinquishOutput']) {
    const fn = m[method];
    if (typeof fn !== 'function') continue;
    m[method] = async (args: { basket?: unknown }, originator?: string) => {
      if (originator !== adminOriginator && isReservedBasket(args?.basket))
        throw new Error(`${RESERVED_BASKET_REFUSAL}: "${String(args.basket)}"`);
      if (method === 'relinquishOutput' && originator !== adminOriginator && isIdentityBasket(args?.basket))
        throw new Error(IDENTITY_RELINQUISH_REFUSAL);
      return (fn as (a: unknown, o?: string) => Promise<unknown>).call(manager, args, originator);
    };
  }
  const grouped = m.grantGroupedPermission;
  if (typeof grouped === 'function') {
    m.grantGroupedPermission = async (params: { granted?: { basketAccess?: { basket?: unknown }[] } }) => {
      if (params?.granted?.basketAccess)
        params = {
          ...params,
          granted: { ...params.granted, basketAccess: withoutReservedBaskets(params.granted.basketAccess) },
        };
      return (grouped as (p: unknown) => Promise<void>).call(manager, params);
    };
  }
  return manager;
}

/**
 * "Forget site": delete every basket grant (and the site-trust record) the store holds for this site, matched on
 * the raw and the normalized originator so a grant stored under either form goes. Returns how many were removed.
 */
export const revokeBasketGrantsForOriginator = async (
  store: BasketGrantStore,
  originator: string,
  normalize: (o: string) => string,
  /** Baskets left in place (Block keeps its own block record: siteBlockGate.ts revokeGrantsKeepingBlock). */
  keep: (basket: string) => boolean = () => false,
): Promise<number> => {
  const targets = new Set([originator, normalize(originator)].filter(Boolean));
  const grants = await store.listGrants({ type: 'basket' });
  let removed = 0;
  for (const g of grants) {
    const k = g.key;
    if (k.type !== 'basket') continue;
    if (!targets.has(k.originator) && !targets.has(normalize(k.originator))) continue;
    if (keep(k.basket ?? '')) continue;
    await store.deleteGrant(k as never);
    removed++;
  }
  return removed;
};
