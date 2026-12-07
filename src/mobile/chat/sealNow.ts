/**
 * "SEAL IT NOW" on a room document card (owner, 7 Dec 2026). PURE: no wallet, no network, no clock (sealNow.test.ts).
 * The flow that seals is sealNowFlow.ts; the card's button is SealItNow.tsx.
 *
 * ⚠ WHY. Signing is sealing: a signature counts only once it is sealed on chain. A card that is fully signed but has no
 * transaction on record says "Not sealed yet: seal it now" (roomDocState NOT_SEALED_YET_LABEL), and until now had no
 * button. bChatX has one (bit-sign #855: lib/seal-now-rules.ts, lib/seal-now-client.ts); this is the phone's side of
 * the same server contract.
 *
 * ⚠ THE BUTTON LOOKS BEFORE IT SEALS, by hash only. The card asks bit-sign POST /api/bitsign/seal-now with hashes
 * computed from the upload's own bytes; the server answers whether a seal is already on chain ('sealed': the card shows
 * it and nobody pays), whether the viewer's own record can be sealed now ('reseal'), or who can ('not_yours').
 *
 * The hashing is bit-sign's, byte for byte, and must stay so (a different hash is a document the server can't find):
 *   - stripLastSealStamp / strip*BodyAttestations / hashedFormCandidates: lib/nds-seal-verify.ts;
 *   - readSealStamps: lib/records-sync.ts;
 *   - decodeExact: lib/nds-seal-verify.ts (a BOM is kept);
 *   - sealNowLockingScriptHex: lib/seal-inscription.ts sealLockingScriptHex (what brc100-inscribe pays for).
 */
import { Hash, Utils } from '@bsv/sdk';
import { NOT_SIGNED_PREFIX, sealedLabel, type CardState } from './roomDocState';

const HEX64 = /^[0-9a-f]{64}$/;
const norm = (h: unknown): string =>
  typeof h === 'string'
    ? h
        .trim()
        .replace(/^[$@]+/, '')
        .toLowerCase()
    : '';

// ─── bit-sign lib/nds-seal-verify.ts, ported exactly ───────────────────────────────────────────────────────────────

const STAMP_RE = /<div class="nds-seal"[^>]*>[\s\S]*?<\/div>/g;
/** Where `injectSealStamp`'s "On-chain seals" container starts, and how it ends. */
const SEALS_OPEN = '<div id="nds-seals"';
const SLOT_CLOSE = '<!--nds-seal-slot--></div>';
/** An opening tag, quote-aware (a `>` inside an attribute value does not end it). */
const OPEN_TAG_RE = /<[a-zA-Z][a-zA-Z0-9-]*(?:[^>"']|"[^"]*"|'[^']*')*>/g;

/**
 * Undo the last `injectSealStamp`. ONE stamp: the "On-chain seals" container it created goes, whole, cut by position.
 * SEVERAL: only the last stamp goes. No stamp: the input unchanged. Nothing else is touched (no whitespace changes).
 */
export function stripLastSealStamp(html: string): string {
  const stamps = [...html.matchAll(STAMP_RE)];
  const last = stamps[stamps.length - 1];
  if (!last || last.index === undefined) return html;
  if (stamps.length === 1) {
    const open = html.lastIndexOf(SEALS_OPEN, last.index);
    const slot = html.indexOf(SLOT_CLOSE, last.index + last[0].length);
    if (open >= 0 && slot >= 0) return html.slice(0, open) + html.slice(slot + SLOT_CLOSE.length);
  }
  return html.slice(0, last.index) + html.slice(last.index + last[0].length);
}

/** Every ` data-sig-attestation="…"` removed. */
export function stripAllBodyAttestations(html: string): string {
  return html.replace(/ data-sig-attestation="[0-9a-f]*"/g, '');
}

/** ` data-sig-attestation="…"` removed from the blocks signed at the latest `data-signed-at` instant only. */
export function stripLatestBodyAttestations(html: string): string {
  let latest = '';
  for (const m of html.matchAll(OPEN_TAG_RE)) {
    const at = /\sdata-signed-at="([^"]*)"/.exec(m[0])?.[1];
    if (at && /\sdata-sig-anchor=/.test(m[0]) && at > latest) latest = at;
  }
  if (!latest) return html;
  return html.replace(OPEN_TAG_RE, (tag) => {
    if (!tag.includes(' data-sig-attestation="')) return tag;
    const at = /\sdata-signed-at="([^"]*)"/.exec(tag)?.[1];
    return at === latest ? tag.replace(/ data-sig-attestation="[0-9a-f]*"/, '') : tag;
  });
}

const sha256HexBytes = (bytes: Uint8Array): string => Utils.toHex(Hash.sha256(Array.from(bytes)));
const utf8 = (s: string) => new TextEncoder().encode(s);

/**
 * The sha-256 of each documented form, in order, duplicates dropped: the last stamp removed; then also the latest
 * blocks' attestations; then every attestation (seals made before 2 Nov 2026).
 */
export function hashedFormCandidates(text: string): string[] {
  const stripped = stripLastSealStamp(text);
  const forms = [stripped, stripLatestBodyAttestations(stripped), stripAllBodyAttestations(stripped)];
  return [...new Set(forms)].map((f) => sha256HexBytes(utf8(f)));
}

/** The bytes as text, keeping a BOM if there is one; null when they are not UTF-8. */
export function decodeExact(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

// ─── bit-sign lib/records-sync.ts readSealStamps ───────────────────────────────────────────────────────────────────

export type SealStamp = { handle: string; docHash: string | null };

/** The seal stamps printed in a document, in order: who sealed, and the hash the stamp says was signed. */
export function readSealStamps(html: string): SealStamp[] {
  const out: SealStamp[] = [];
  for (const m of html.matchAll(/<div class="nds-seal"([^>]*)>([\s\S]*?)<\/div>/g)) {
    const handle = m[1].match(/data-seal-handle="([^"]*)"/)?.[1] ?? '';
    const hash = m[2].match(/<code[^>]*>([0-9a-fA-F]+)[^<]*<\/code>/)?.[1]?.toLowerCase() ?? null;
    out.push({ handle, docHash: hash });
  }
  return out;
}

// ─── The lookup ────────────────────────────────────────────────────────────────────────────────────────────────────

export type SealNowQuery = { hashes: string[]; declared: string[]; sha: string | null; signers: string[] };

/** The server reads at most this many of each (seal-now route `list(body.hashes, 8)`, `list(body.signers, 6)`). */
const MAX_HASHES = 8;
const MAX_SIGNERS = 6;

/**
 * What a card asks with, from the upload's raw bytes:
 *   - hashes: sha-256 of the document minus its LAST seal stamp (and the two attestation-stripped forms). A file that
 *     starts with a BOM is also hashed without it (the web card reads the text with the BOM dropped);
 *   - declared: the 64-hex hashes the stamps print (`sha-256 <code>…</code>`);
 *   - sha: sha-256 of the raw bytes (the server finds who uploaded them);
 *   - signers: the manifest's signerHandles, then the stamps' data-seal-handle.
 * Null when there is nothing to ask with (not UTF-8 text, or no signer named anywhere).
 */
export function sealNowQuery(bytes: Uint8Array, manifestSigners: readonly string[]): SealNowQuery | null {
  const text = decodeExact(bytes);
  if (text === null) return null;
  const forms = (text.startsWith('﻿') ? [text, text.slice(1)] : [text]).map(hashedFormCandidates);
  // Interleaved, so each copy's stamp-removed hash comes first (the server keeps only the first 4).
  const longest = Math.max(...forms.map((f) => f.length));
  const ordered: string[] = [];
  for (let i = 0; i < longest; i++) for (const f of forms) if (f[i]) ordered.push(f[i]);
  const hashes = [...new Set(ordered)].slice(0, MAX_HASHES);
  const stamps = readSealStamps(text);
  const declared = [
    ...new Set(stamps.map((s) => s.docHash).filter((h): h is string => !!h && HEX64.test(h) && !hashes.includes(h))),
  ].slice(0, MAX_HASHES);
  const signers = [...new Set([...manifestSigners, ...stamps.map((s) => s.handle)].map(norm).filter(Boolean))].slice(
    0,
    MAX_SIGNERS,
  );
  if (!signers.length) return null;
  return { hashes, declared, sha: sha256HexBytes(bytes), signers };
}

/** bit-sign lib/seal-now-rules.ts SealNowPlan. */
export type SealNowPlan =
  | { kind: 'sealed'; sealedId: string; txid: string; hash: string; by: string; at: string | null }
  | { kind: 'reseal'; sigId: string }
  | { kind: 'not_yours'; signers: string[] }
  | { kind: 'none' };

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** The seal-now response body → a plan, or null for anything that isn't one (then the card offers nothing). */
export function parseSealNowPlan(body: unknown): SealNowPlan | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b.kind === 'sealed') {
    const txid = str(b.txid, 64).toLowerCase();
    if (!HEX64.test(txid)) return null;
    return {
      kind: 'sealed',
      sealedId: str(b.sealedId, 64),
      txid,
      hash: str(b.hash, 64).toLowerCase(),
      by: norm(b.by),
      at: str(b.at, 40) || null,
    };
  }
  if (b.kind === 'reseal') {
    const sigId = str(b.sigId, 64);
    return ID_RE.test(sigId) ? { kind: 'reseal', sigId } : null;
  }
  if (b.kind === 'not_yours') {
    const signers = (Array.isArray(b.signers) ? b.signers : []).map(norm).filter(Boolean).slice(0, 6);
    return signers.length ? { kind: 'not_yours', signers } : { kind: 'none' };
  }
  if (b.kind === 'none') return { kind: 'none' };
  return null;
}

export const SEAL_NOW_LABEL = 'Seal it now';
export const SEAL_NOW_BUSY_LABEL = 'Waiting for your wallet…';

/** The line under a card this viewer can't seal: "Only $boase can seal it." */
export const sealNowLine = (plan: SealNowPlan | null): string | null =>
  plan?.kind === 'not_yours' ? `Only ${plan.signers.map((h) => `$${h}`).join(' or ')} can seal it.` : null;

/** A seal on chain (found by the lookup, or just made here) as the card's 'sealed' state. */
export const sealedNowState = (s: { txid: string; at: string | null; sealedId: string }): CardState => ({
  kind: 'sealed',
  label: sealedLabel(s.at),
  at: s.at ?? '',
  txid: s.txid,
  sealedId: s.sealedId,
});

/**
 * What an 'unsealed' card shows for a plan: 'sealed' (the card's sealed state), 'button' (gold "Seal it now"),
 * 'line' ("Only $x can seal it.") or 'nothing' (no plan yet, a failed lookup, or nothing to seal: the label stays).
 * `held`: this phone already sent a seal for that record that wasn't recorded; never a second button for it.
 */
export type SealNowView =
  | { kind: 'sealed'; state: CardState }
  | { kind: 'button'; sigId: string }
  | { kind: 'line'; text: string }
  | { kind: 'nothing' };

export const sealNowView = (plan: SealNowPlan | null, held?: (sigId: string) => string | null): SealNowView => {
  if (!plan) return { kind: 'nothing' };
  if (plan.kind === 'sealed') return { kind: 'sealed', state: sealedNowState(plan) };
  if (plan.kind === 'reseal') {
    const h = held?.(plan.sigId);
    return h ? { kind: 'line', text: h } : { kind: 'button', sigId: plan.sigId };
  }
  const line = sealNowLine(plan);
  return line ? { kind: 'line', text: line } : { kind: 'nothing' };
};

// ─── The seal's words ──────────────────────────────────────────────────────────────────────────────────────────────

/** Nothing went out (the wallet refused, the sheet was cancelled, a prompt didn't complete, the server said no). */
export const SEAL_NOW_FAILED = `${NOT_SIGNED_PREFIX} Nothing was sent.`;
/** The wallet sent the seal but bit-sign did not record it: say so, and never invite a second press. */
export const sentNotRecordedText = (txid: string) =>
  `Your wallet sent tx ${txid.slice(0, 12)}…, but it was not recorded. Don't press again.`;
/** createAction failed in a way that doesn't prove nothing went out. */
export const SEAL_NOW_UNSURE = "Your wallet may have sent this seal. Don't press again; it is being checked.";
/** On chain, but bit-sign's record didn't update (reinscribe `recorded: false`). */
export const SEAL_NOW_UNRECORDED_WARNING = "It's on chain, but the record didn't update. Don't press again.";

// ─── The output the wallet seals with ──────────────────────────────────────────────────────────────────────────────

/** bit-sign seal-inscription.ts pushdata (direct, PUSHDATA1, 2 and 4). */
function pushdata(len: number): string {
  const h = (n: number) => n.toString(16).padStart(2, '0');
  if (len < 0x4c) return h(len);
  if (len <= 0xff) return `4c${h(len)}`;
  if (len <= 0xffff) return `4d${h(len & 0xff)}${h((len >> 8) & 0xff)}`;
  return `4e${[len & 0xff, (len >> 8) & 0xff, (len >> 16) & 0xff, (len >> 24) & 0xff].map(h).join('')}`;
}

/**
 * `OP_FALSE OP_RETURN <JSON of the payload>`: bit-sign seal-inscription.ts sealLockingScriptHex, the one output
 * brc100-inscribe hands a BRC-100 wallet. The payload is the server's (reinscribe GET `sealPayload`), key order kept.
 */
export function sealNowLockingScriptHex(payload: Record<string, unknown>): string {
  const bytes = utf8(JSON.stringify(payload));
  return `006a${pushdata(bytes.length)}${Utils.toHex(Array.from(bytes))}`;
}

/** The reinscribe GET body's `sealPayload`, when it is one the wallet may seal (an object naming a 64-hex hash). */
export function sealPayloadOf(body: unknown): Record<string, unknown> | null {
  const p = (body as { sealPayload?: unknown } | null)?.sealPayload;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const hash = (p as { documentHash?: unknown }).documentHash;
  return typeof hash === 'string' && HEX64.test(hash.toLowerCase()) ? (p as Record<string, unknown>) : null;
}
