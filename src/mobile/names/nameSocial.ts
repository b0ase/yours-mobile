/**
 * Sending a social name (owner, 13 Dec 2026: move b0asex.x between his own wallets). A name that comes from an X,
 * Google or GitHub account moves only to a wallet that has just signed in as that exact account: the paymail
 * server checks the sign-in on accept (site/lib/paymail.js handover-accept) and refuses before the offer is
 * used, so a refused accept can be tried again. LinkedIn names can't be sent yet (no public @name to match).
 * Pure: no storage, no network. The sign-in itself is social/socialLogin.ts.
 */
import type { SocialProfile } from '../chat/api';

type Suffix = 'x' | 'gmail' | 'github' | 'linkedin';
export type NameSignIn = {
  provider: 'x' | 'google' | 'github';
  /** "X", "Google", "GitHub" */
  label: string;
  /** Who to sign in as: "@b0asex", "rb@gmail.com", "b0ase" */
  account: string;
};

const SUFFIX_RE = /\.(x|gmail|github|linkedin)$/;
const bare = (alias: string) => alias.split('@')[0].trim().toLowerCase();
const suffixOf = (alias: string): Suffix | null => (SUFFIX_RE.exec(bare(alias))?.[1] as Suffix | undefined) ?? null;

/** Every name can be sent except LinkedIn ones (the server refuses them). */
export const canSendName = (alias: string) => suffixOf(alias) !== 'linkedin';

/** The sign-in accepting this name needs, or null for a plain name. */
export const nameSignIn = (alias: string): NameSignIn | null => {
  const a = bare(alias);
  const s = suffixOf(a);
  if (!s || s === 'linkedin') return null;
  const base = a.slice(0, -(s.length + 1));
  if (s === 'x') return { provider: 'x', label: 'X', account: `@${base.replace(/-/g, '_')}` };
  if (s === 'gmail') return { provider: 'google', label: 'Google', account: `${base}@gmail.com` };
  return { provider: 'github', label: 'GitHub', account: base };
};

/** The accept sheet's line: "You'll sign in with X as @b0asex to accept". */
export const signInLine = (s: NameSignIn) => `You'll sign in with ${s.label} as ${s.account} to accept`;
export const signInButton = (s: NameSignIn) => `Continue with ${s.label}`;
/** The send sheet's line for a social name: the recipient must be that account too. */
export const recipientSignInLine = (s: NameSignIn) => `They'll sign in with ${s.label} as ${s.account} to accept.`;

/** The social name a sign-in proves (mirror of site/lib/social.js socialAliasFor), or null. */
export const aliasForProfile = (p: Pick<SocialProfile, 'provider' | 'name'> | null | undefined): string | null => {
  if (!p) return null;
  const n = String(p.name || '')
    .trim()
    .toLowerCase()
    .replace(/^@/, '');
  if (p.provider === 'x') return /^[a-z0-9_]{1,15}$/.test(n) ? `${n.replace(/_/g, '-')}.x` : null;
  if (p.provider === 'github') return /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/.test(n) ? `${n}.github` : null;
  if (p.provider !== 'google') return null;
  const m = n.match(/^([a-z0-9.+_-]+)@(gmail|googlemail)\.com$/);
  if (!m) return null;
  const local = m[1].split('+')[0].replace(/\./g, '');
  return /^[a-z0-9_-]{1,30}$/.test(local) ? `${local.replace(/_/g, '-')}.gmail` : null;
};

/** The sign-in proof to send with the accept, when it is for exactly this name; else null. */
export const proofForName = (
  alias: string,
  proof: { profile: Pick<SocialProfile, 'provider' | 'name'>; ticket: string; secret: string } | null | undefined,
): { ticket: string; secret: string } | null =>
  proof && aliasForProfile(proof.profile) === bare(alias) ? { ticket: proof.ticket, secret: proof.secret } : null;
