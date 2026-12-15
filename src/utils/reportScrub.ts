/**
 * One scrubber for everything the wallet sends off the device as a diagnostic (owner, 14 Dec 2026, after Craig
 * Wright's piece on wallet privacy: crash reports and analytics must never carry payment destinations, derivation
 * details or identity keys). "Report to b", the move-failure report, the seal and vault-sign failure reports, the
 * seal-error log, wallet-core reports (services/reportSink.ts) and the Ask b bug report all pass their MACHINE text
 * through scrubReportText before it leaves.
 *
 * Taken out: txids, outpoints, keys and any hex run of 16+ (also split by spaces or colons), BEEF / raw tx, scripts,
 * BSV addresses, identity and public keys, paymails and e-mail addresses, $handles and @handles, derivation details
 * (protocol IDs, key IDs, derivation prefixes / suffixes, counterparties), base64-ish runs of 40+, JWTs and
 * credentials, URL query strings and fragments, exact amounts and balances. Recovery words, WIF / xprv keys and
 * labelled secrets are hidden by redactSecrets (mobile/errors/errorReport.ts), which this calls last.
 *
 * Kept: the error's words, error codes (WERR_…, HTTP statuses), step names, app version, platform and edition.
 *
 * The person's own words (the note they type under "Report to b", a message they type to b) are NOT passed through
 * this: only the wallet's secret redaction runs over those. Idempotent: scrubbing scrubbed text changes nothing.
 */
import { hidePhrases } from '../mobile/errors/phraseGuard';

/**
 * Labelled secrets, in a person's own words as well as machine text (b-Aware, 15 Dec 2026: the label rule took only
 * "label: one-token", so "my password is …", the rest of a passphrase, `{"password":"…"}` and "pin 4821" got through).
 *
 * A label, then ":" / "=" / "is" / "was" / "'s", then the value: a quoted string, or everything to the end of the
 * sentence or line (a passphrase has spaces; hiding a few words too many is the safe way to be wrong). After "is" /
 * "was" a word that describes the secret's STATE ("password is incorrect", "pin was not set") is not a value, so error
 * wording stays readable. Not over a value already hidden ("seed: [recovery words hidden]" stays whole).
 */
const SECRET_WORDS =
  'password|passphrase|pass\\s?code|pass|pwd|pin(?:\\s?(?:code|number))?|seed(?:\\s?phrase)?|mnemonic|recovery words?|' +
  'private key|priv(?:ate)?key|wif|secret';
// "not", "no", "too" always start a description ("pin was not set", "secret is too short"). Any other state word counts
// only when it ends the clause ("password is incorrect.", "is required for unlock"), so "my password is correct horse
// battery staple" is still hidden.
const SECRET_STATE =
  '(?:(?:not|no|too)\\b|(?:wrong|incorrect|invalid|required|missing|empty|correct|right|set|needed|weak|blank|different|' +
  'same|ok|okay|fine|accepted|rejected|expired|locked|forgotten|changed|reset|unknown|null|undefined|hidden|shown|' +
  'saved|stored|encrypted|case-sensitive)(?=\\s*(?:$|[\\n.!?,;:()\\]\'"])|\\s+(?:for|to|and|or|but|because|when|in|on|after|by|with|now|again)\\b))';
const SECRET_LABEL = new RegExp(
  `\\b(${SECRET_WORDS})(?![a-z])(["']?)\\s*(?:[:=]|\\b(?:is|was)\\b(?!\\s+${SECRET_STATE})|'s\\b(?!\\s+${SECRET_STATE}))\\s*` +
    `(?!\\[(?:recovery words hidden|hidden)\\])(?:"[^"\\n]*"|'[^'\\n]*'|[^\\s,;][^\\n,;]*?(?=[.!?](?:\\s|$)|[\\n,;]|$))`,
  'gi',
);
/** A PIN or passcode written straight after its name, no "is": "pin 4821", "passcode number 135790". */
const SECRET_DIGITS = /\b(pin(?:\s?code)?|passcode|password)\s+(?:number\s+)?\d{4,}\b/gi;
// Base58 / hex lookarounds, not \b: "_" is a word character, so \b missed a key written as key_<wif>_ (audit 25 Oct 2026).
const WIF = /(?<![1-9A-HJ-NP-Za-km-z])[5KL][1-9A-HJ-NP-Za-km-z]{50,51}(?![1-9A-HJ-NP-Za-km-z])/g;
const XPRV = /(?<![1-9A-HJ-NP-Za-km-z])[xt]prv[1-9A-HJ-NP-Za-km-z]{100,112}(?![1-9A-HJ-NP-Za-km-z])/g;
const HEX64 = /(?:0x)?(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
const BALANCE =
  /\b(balance|total|you have|available)\b([^.\n]{0,40}?)\d[\d,]*(?:\.\d+)?\s*(bsv|sats?|satoshis|usd|\$)?/gi;
// Not "1sat" written as one word: that is 1Sat Ordinals (wallet.1sat.app), not an amount.
const MONEY = /(?:\$\s?\d[\d,]*(?:\.\d+)?|\b(?!1sat\b)\d[\d,]*(?:\.\d+)?\s*(?:bsv|sats?|satoshis)\b)/gi;

/** What leaves: at most this many characters of redacted text. */
const REDACTED_MAX = 1200;
/** Text is redacted from its first SCAN_FROM characters, more only when redaction shrinks the text a lot. */
const SCAN_FROM = 20_000;
/**
 * A phrase or key cut in two where the scan stops may not be found. The last SCAN_TAIL characters scanned must
 * therefore land past what is kept, or the scan widens.
 */
const SCAN_TAIL = 4_000;

/**
 * Everything redacted in one piece of text, and how many characters the replacements removed in all. Recovery words are
 * hidden first: "balance", "total", "seed", "pass" and "secret" are BIP39 words, and the label and balance rules ate the
 * numbering or the words after them, so the phrase guard no longer saw a phrase (review of b-Aware row 353).
 */
const redactPiece = (text: string): { out: string; removed: number } => {
  let removed = 0;
  const sub = (t: string, re: RegExp, to: (m: string, ...g: string[]) => string) =>
    t.replace(re, (m: string, ...g: string[]) => {
      const r = to(m, ...g);
      removed += Math.max(0, m.length - r.length);
      return r;
    });
  const hidden = hidePhrases(text);
  // A mask is shorter than the 12+ words it hides, so this is the sum of what each one removed.
  removed += text.length - hidden.length;
  let out = sub(hidden, SECRET_LABEL, (_m, label, quote) => `${label}${quote}: [hidden]`);
  out = sub(out, SECRET_DIGITS, (_m, label) => `${label}: [hidden]`);
  out = sub(out, XPRV, () => '[private key hidden]');
  out = sub(out, WIF, () => '[private key hidden]');
  out = sub(out, HEX64, () => '[key hidden]');
  out = sub(out, BALANCE, (_m, word) => `${word} [amount hidden]`);
  out = sub(out, MONEY, () => '[amount]');
  return { out, removed };
};

/**
 * What leaves through Copy, Ask b and Report. Only the start of a long text is redacted: the phrase guard runs on the
 * main thread, and an error can echo a very long input (review of b-Aware row 353). A character scanned lands earlier
 * by at most all the replacements removed (one that adds characters only moves it later), so one from the last
 * SCAN_TAIL lands at scan - SCAN_TAIL - removed or later; when that is past what is kept, nothing kept was cut.
 */
export const redactSecrets = (text: string): string => {
  const src = String(text ?? '');
  for (let scan = SCAN_FROM; ; scan *= 4) {
    if (src.length <= scan) return redactPiece(src).out.slice(0, REDACTED_MAX);
    const { out, removed } = redactPiece(src.slice(0, scan));
    if (scan - SCAN_TAIL - removed >= REDACTED_MAX) return out.slice(0, REDACTED_MAX);
  }
};

const B58 = '1-9A-HJ-NP-Za-km-z';
/** A BSV / Bitcoin address (Base58, 25-35 characters, starting 1 or 3). */
const ADDRESS = new RegExp(`(?<![${B58}])[13][${B58}]{24,34}(?![${B58}])`, 'g');
/** Hex split by spaces or colons ("ab12cd34 ef56ab78 90cd12ef"): three or more groups with a digit. */
const SPLIT_HEX = /(?<![0-9a-f])[0-9a-f]{4,}(?:[\s:]+[0-9a-f]{4,}){2,}(?![0-9a-f])/gi;
/** Any hex run of 16 or more: txids, outpoints' txids, keys (66 hex), hashes, BEEF, raw transactions, scripts. */
const HEX_RUN = /(?:0x)?[0-9a-f]{16,}/gi;
/**
 * Base64-ish runs of 40+ that look like data (an upper-case letter, + or =): BEEF, keys, signatures. An all-lower-case
 * run is a URL path or a slug ("/api/v1/transactions/broadcast/arc/policy") and stays.
 */
const B64_RUN = /[A-Za-z0-9+/_=-]{40,}/g;
const looksLikeData = (m: string) => /[A-Z+=]/.test(m);

/**
 * Fields that name money or identity. Their value goes, whatever it looks like: `txid: …`, `"identityKey":"…"`,
 * `keyID=…`, `protocolID: [level, "name"]`. Matched case-insensitively, with or without quotes, `_` or spaces.
 */
const FIELD =
  'txid|tx[_ ]?id|outpoints?|address(?:es)?|addr|identity[_ ]?key|pub(?:lic)?[_ ]?key|sender[_ ]?identity[_ ]?key|' +
  'counterparty|key[_ ]?id|protocol[_ ]?id|derivation[_ ]?prefix|derivation[_ ]?suffix|(?:locking|unlocking)?[_ ]?script|' +
  'beef|raw[_ ]?tx|paymail|handle|satoshis|sats|amount|balance|destination|payee|recipient';
const FIELD_VALUE = `"[^"]*"|'[^']*'|\\[[^\\]]*\\]|\\{[^}]*\\}|[^\\s,;)}\\]]+`;
const LABELLED = new RegExp(`(["']?)\\b(${FIELD})\\1\\s*[:=]\\s*(?:${FIELD_VALUE})`, 'gi');
/** "amount 1234", "satoshis 500": an exact number after a money word with no colon. */
const AMOUNT_WORD = /\b(amount|satoshis|sats|fee)\s+(?:of\s+)?\d(?:[\d,]*\d)?(?:\.\d+)?/gi;

const PAYMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
/** $name (a bWalletX handle). Not "$5": a handle starts with a letter. */
const DOLLAR_HANDLE = /\$[A-Za-z][A-Za-z0-9_.-]*/g;
/** @name (a social handle). Not an npm scope like "@bsv/sdk", and not part of an address already taken out. */
const AT_HANDLE = /(?<![\w.@])@[A-Za-z0-9_][A-Za-z0-9_.-]*(?![A-Za-z0-9_./-])/g;
/** A URL's query string or fragment (they carry keys, addresses, tokens): the URL up to it is kept. */
const URL_QUERY = /([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)[?#][^\s"'<>)]*/gi;

/** Machine text as it may leave the device. See the file comment. */
export const scrubReportText = (raw: unknown): string =>
  redactSecrets(
    String(raw ?? '')
      .replace(URL_QUERY, '$1')
      .replace(/eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)*/g, '[token]')
      .replace(/\b(bearer)\s+(?!\[hidden\])\S+/gi, '$1 [hidden]')
      .replace(
        /\b(token|auth(?:orization)?|session|api[_-]?key|jwt|cookie)\s*[=:]\s*(?!\[hidden\])\S+/gi,
        '$1: [hidden]',
      )
      .replace(LABELLED, (_m, _q, label: string) => `${label}: [hidden]`)
      .replace(AMOUNT_WORD, (_m, word: string) => `${word} [amount]`)
      .replace(PAYMAIL, '[paymail]')
      .replace(DOLLAR_HANDLE, '[handle]')
      .replace(AT_HANDLE, '[handle]')
      .replace(SPLIT_HEX, (m) => (/\d/.test(m) ? '…' : m))
      .replace(HEX_RUN, '…')
      .replace(ADDRESS, '[address]')
      .replace(B64_RUN, (m) => (looksLikeData(m) ? '…' : m))
      .replace(/[ \t]+/g, ' ')
      .trim(),
  );

/** Path segments under these are ids (a handle, an outpoint, a ticker, a document): never sent as they are. */
const ID_PARENTS = new Set([
  'u',
  'user',
  'profile',
  'claim',
  'friends',
  'nfts',
  'seal',
  'artists',
  'album',
  'bapp',
  'room',
  'rooms',
  'r',
  's',
  'tx',
  'token',
  'tokens',
  't',
  'name',
  'names',
  'pay',
  'send',
  'item',
]);

/**
 * The screen a report came from, coarse: "/m/claim/alice" → "/m/claim/:id", "/m/seal/BCORP/abc" → "/m/seal/:id/:id".
 * A segment stays only when it is a plain lower-case word and not the value under an id-taking parent. A label that
 * is not a path is scrubbed like any machine text.
 */
export const coarseScreen = (screen: string | undefined): string => {
  const s = String(screen ?? '');
  if (!s) return '';
  // Not a path (a screen's label, "Add account"): its words, scrubbed.
  if (!s.startsWith('/')) return scrubReportText(s).slice(0, 60);
  const [path, ...rest] = s.split(' › ');
  let underId = false;
  const segs = path.split('/').map((seg, i) => {
    if (i === 0 && seg === '') return seg;
    const plain = /^[a-z][a-z-]{0,23}$/.test(seg) && !underId;
    if (!plain) return ':id';
    underId = ID_PARENTS.has(seg);
    return seg;
  });
  const page = rest.join(' › ');
  const coarsePage = page ? (/^[a-z][a-z-]{0,23}$/.test(page) ? page : ':id') : '';
  return coarsePage ? `${segs.join('/')} › ${coarsePage}` : segs.join('/');
};
