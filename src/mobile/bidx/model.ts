/** bIDX (/m/bidx): what the screen says, worked out from the ID certificate. Pure, so every state is tested. */
import { kycValid, type KycSummary } from '../kyc/kyc';

export const BIDENTITYX_TRY_URL = 'https://bidentityx.com/#try';

export type BidxState =
  | { kind: 'loading' }
  /** The wallet's certificates couldn't be read (not the same as having none). */
  | { kind: 'unread' }
  | { kind: 'none' }
  | { kind: 'expired'; kyc: KycSummary }
  | { kind: 'verified'; kyc: KycSummary; age: 'over18' | 'under18' | 'unknown' };

export const bidxState = (a: {
  loading: boolean;
  failed: boolean;
  kyc: KycSummary | null;
  /** The last certificate this wallet read (kycWallet.ts cachedKyc): tells "ended" from "never had one". */
  last: KycSummary | null;
  nowMs: number;
}): BidxState => {
  // While the wallet is still reading, the card it read last time shows at once; the read then confirms or removes it.
  const kyc = a.kyc ?? (a.loading ? a.last : null);
  if (kycValid(kyc, a.nowMs))
    return {
      kind: 'verified',
      kyc,
      age: kyc.over18 === 'true' ? 'over18' : kyc.over18 === 'false' ? 'under18' : 'unknown',
    };
  if (a.loading) return { kind: 'loading' };
  if (a.failed) return { kind: 'unread' };
  const old = a.kyc ?? a.last;
  if (old && !kycValid(old, a.nowMs)) return { kind: 'expired', kyc: old };
  return { kind: 'none' };
};

export const longDay = (iso: string): string =>
  new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });

export const countryName = (code: string): string => {
  if (!code) return 'Not recorded';
  try {
    return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
};

export const over18Text = (k: Pick<KycSummary, 'over18'>): string =>
  k.over18 === 'true' ? 'Yes' : k.over18 === 'false' ? 'No' : 'Not recorded';

/** "What's in it": every detail the certificate holds, in the approval sheet's own words (certificateWords.ts). */
export const contentsOf = (k: KycSummary): { label: string; value: string }[] => [
  { label: 'Over 18', value: over18Text(k) },
  { label: 'Country', value: countryName(k.country) },
  { label: 'ID check level', value: k.level ? String(k.level) : 'Not recorded' },
  { label: 'ID was checked', value: 'Yes' },
  { label: 'When it was issued', value: longDay(k.issuedAt) },
  { label: 'When it expires', value: longDay(k.expiresAt) },
];

/** What went wrong adding the certificate, and what to do about it. */
export const addErrorText = (e: unknown, online = true): string => {
  const m = e instanceof Error ? e.message : String(e ?? '');
  if (/verification first|not_verified/i.test(m))
    return 'Your ID check isn’t finished yet. Finish it on bChatX, then add your certificate.';
  if (/different identity key/i.test(m))
    return 'That certificate belongs to another account. Switch to the account you had checked, then try again.';
  if (!online || /certifier key|failed to fetch|network|load failed|timed? ?out|offline/i.test(m))
    return 'Couldn’t reach bChatX. Check your connection and try again.';
  if (
    /not signed by bChatX|signature does not verify|Not a bChatX|is missing|no fields|no certificate|not a valid/i.test(
      m,
    )
  )
    return 'That certificate didn’t pass our checks, so it wasn’t added. Try again, or ask b for help.';
  return m ? `Couldn’t add your certificate: ${m}` : 'Couldn’t add your certificate. Try again.';
};

/** After adding one: what happened and the next step. */
export const addedText = (k: KycSummary, nowMs: number): { text: string; next: 'try' | 'check' | null } => {
  if (!kycValid(k, nowMs))
    return { text: 'That certificate has already ended. Get your ID checked again for a new one.', next: 'check' };
  if (k.over18 === 'true')
    return { text: 'Added. Your certificate is in your wallet. Next, try proving you’re over 18.', next: 'try' };
  if (k.over18 === 'false') return { text: 'Added. It says you’re under 18.', next: null };
  return { text: 'Added, but your age isn’t recorded in it.', next: null };
};
