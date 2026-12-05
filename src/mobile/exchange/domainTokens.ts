/**
 * Exchange › Domains: the BSV-21 tokens minted with Mint › "A domain" (domains/DomainMint.tsx).
 *
 * How a domain token is recognised, with nothing taken from a server's word:
 *  1. its deploy transaction (fetched by the token id's txid, bytes hashed and compared) carries DomainMint's tag,
 *     a data output `MAP SET app bWallet type domain domain <d>` (dnsdex.ts domainMapScript), where <d> is a clean
 *     domain name, AND a valid issuer statement for the token (issuer/issuer.ts verifyIssueTx) naming the identity
 *     key that minted it. The deploy never changes, so the answer is remembered on this device;
 *  2. the domain still publishes a valid bDNSx link record (`_bdnsx.<d>` TXT, bdnsx.ts) BY THAT SAME KEY. So nobody
 *     can list a token under Domains by writing google.com in its tag, nor by minting one for a domain whose owner
 *     has a link record: only the key the domain's own DNS names. Rechecked each session; removing the record drops it.
 */
import { Transaction } from '@bsv/sdk';
import { cached } from '../market/indexer';
import { fetchVerifiedTx, mapFields } from '../market/chainTx';
import { MINT_APP } from '../mint/mint';
import { verifyIssueTx } from '../issuer/issuer';
import { parseLinkValue, verifyLink, linkTxtHost } from '../domains/bdnsx';
import { lookupTxt, normaliseDomain, txtText } from '../domains/dnsdex';

/** The `?filter=` value that opens Exchange › Markets on Domains (https://web.bwalletx.com/exchange?filter=domains). */
export const DOMAINS_FILTER = 'domains';

/** A domain token's deploy facts: the domain its tag names and the identity key whose issuer statement signs it. */
export type DomainTag = { domain: string; issuer: string };

/**
 * DomainMint's tag on token `tokenId`'s deploy tx, with the key that issued it; null without a clean domain tag or a
 * valid issuer statement for that token.
 */
export const domainOfTx = (tx: Transaction, tokenId: string): DomainTag | null => {
  const issued = verifyIssueTx(tx, tokenId);
  if (!issued.ok) return null;
  for (const o of tx.outputs) {
    if ((o.satoshis ?? 0) !== 0) continue;
    const m = mapFields(o.lockingScript);
    if (!m || m.app !== MINT_APP || m.type !== 'domain' || !m.domain) continue;
    const n = normaliseDomain(m.domain);
    if (n.ok && n.domain === m.domain) return { domain: n.domain, issuer: issued.identityKey };
  }
  return null;
};

/** Does any TXT answer (DoH `data` strings) hold a valid bDNSx link for `domain` by `issuer`'s key? */
export const hasLiveLink = async (answers: readonly string[], domain: string, issuer: string): Promise<boolean> => {
  for (const a of answers) {
    const p = parseLinkValue(txtText(a));
    if (p && p.identityKey.toLowerCase() === issuer && (await verifyLink(domain, p.identityKey, p.signature)))
      return true;
  }
  return false;
};

// ── the deploy tag, remembered per token (it never changes) ──

// v2: values are `<domain> <issuer key>` (v1 held the domain alone, without the minter's key).
const TAGS_KEY = 'bwallet.exchange.domainTags.v2';
type Store = Pick<Storage, 'getItem' | 'setItem'>;
const local = (): Store | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

/** Token id → `<domain> <issuer key>`, '' for a token known to be no domain token. */
export const loadTags = (store: Store | null = local()): Record<string, string> => {
  try {
    const v = JSON.parse(store?.getItem(TAGS_KEY) || '{}') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, d]) => typeof d === 'string')) as Record<string, string>;
  } catch {
    return {};
  }
};

const saveTags = (tags: Record<string, string>, store: Store | null) => {
  try {
    store?.setItem(TAGS_KEY, JSON.stringify(tags));
  } catch {
    /* storage full or blocked: rescanned next time */
  }
};

export type ScanDeps = {
  fetchTx?: (txid: string) => Promise<Transaction | 'error'>;
  /** TXT answers at a name (DoH). */
  txt?: (name: string) => Promise<string[]>;
  store?: Store | null;
};

const TOKEN_ID = /^([0-9a-f]{64})_\d{1,6}$/;

/** Each token's deploy tag: from this device's memory, else read from its deploy tx (4 at a time). */
export const deployTags = async (ids: readonly string[], deps: ScanDeps = {}): Promise<Map<string, DomainTag>> => {
  const store = deps.store === undefined ? local() : deps.store;
  const fetchTx = deps.fetchTx ?? ((txid: string) => fetchVerifiedTx(txid));
  const tags = loadTags(store);
  const todo = [...new Set(ids.map((i) => i.toLowerCase()))].filter((id) => TOKEN_ID.test(id) && !(id in tags));
  let changed = false;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, todo.length) }, async () => {
      while (next < todo.length) {
        const id = todo[next++];
        const tx = await fetchTx(id.split('_')[0]);
        if (tx === 'error') continue; // unknown: try again another time
        const t = domainOfTx(tx, id);
        tags[id] = t ? `${t.domain} ${t.issuer}` : '';
        changed = true;
      }
    }),
  );
  if (changed) saveTags(tags, store);
  const out = new Map<string, DomainTag>();
  for (const id of ids) {
    const [domain, issuer] = (tags[id.toLowerCase()] ?? '').split(' ');
    if (domain && issuer) out.set(id, { domain, issuer });
  }
  return out;
};

/** Is `domain`'s bDNSx link record by `issuer` live right now? Cached 10 minutes; a failed lookup counts as no. */
const linkLive = (domain: string, issuer: string, txt: (name: string) => Promise<string[]>): Promise<boolean> =>
  cached(
    `bdnsx-live:${domain}:${issuer}`,
    async () => hasLiveLink(await txt(linkTxtHost(domain)).catch(() => []), domain, issuer),
    10 * 60_000,
  );

/** Domain tokens among `ids`: token id → domain (tagged at deploy, and the domain's live link record is the minter's). */
export const domainTokens = async (ids: readonly string[], deps: ScanDeps = {}): Promise<Map<string, string>> => {
  const tagged = await deployTags(ids, deps);
  const txt = deps.txt ?? ((name: string) => lookupTxt(name));
  const out = new Map<string, string>();
  await Promise.all(
    [...tagged].map(async ([id, { domain, issuer }]) => {
      if (await linkLive(domain, issuer, txt)) out.set(id, domain);
    }),
  );
  return out;
};
