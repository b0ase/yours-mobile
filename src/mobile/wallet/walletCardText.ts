/** Pure text helpers for WalletCard. */
import { formatFiat, fiatSymbol, usdToFiat } from '../../utils/displayCurrency';

/**
 * The small line under the card's currency figure: "0.0012 BSV", "12,345.5 BSV", "0 BSV". Exact to the satoshi
 * (8 places, trailing zeros dropped), so a balance above zero never reads as 0 BSV. Display only.
 */
export const cardBsvLine = (sats: number): string => {
  // A balance that isn't a number yet (still loading, a bad read) shows a dash, never "NaN BSV".
  if (!Number.isFinite(sats)) return '—';
  const s = Math.max(0, Math.round(sats));
  const whole = Math.floor(s / 1e8).toLocaleString('en-US');
  const frac = String(s % 1e8)
    .padStart(8, '0')
    .replace(/0+$/, '');
  return `${whole}${frac ? `.${frac}` : ''} BSV`;
};

/** cardBsvLine with a sign: "-0.00015 BSV" for money out (History). Display only. */
export const signedBsvLine = (sats: number): string => (sats < 0 ? `-${cardBsvLine(-sats)}` : cardBsvLine(sats));

/**
 * A per-unit price in BSV from a (possibly fractional) sats figure, e.g. a token's price: 3 significant digits and
 * never rounded to 0 ("0.000000000123 BSV"). Display only.
 */
export const bsvPriceLine = (sats: number): string => {
  if (!Number.isFinite(sats)) return '—';
  const v = Math.max(0, sats) / 1e8;
  if (v === 0) return '0 BSV';
  return `${v.toLocaleString('en-US', { maximumSignificantDigits: 3, maximumFractionDigits: 20 })} BSV`;
};

/**
 * The currency amount as a small line under a BSV figure, and the fallback card's figure. An amount worth
 * something but under half a cent (which would round to "$0.00") reads "<$0.01" (or "<£0.01"); from half a cent
 * up it is the app's usual currency format ("$0.0072", "$12.50"). Not a number → a dash. Display only.
 */
export const currencyLine = (usd: number): string => {
  if (!Number.isFinite(usd)) return '—';
  return usd > 0 && usdToFiat(usd) < 0.005 ? `<${fiatSymbol()}0.01` : formatFiat(usd);
};

/** "12,345 sats" (always shown under the dollar amount, never first). */
export const cardSats = (sats: number): string => `${Math.max(0, Math.round(sats)).toLocaleString('en-US')} sats`;

/** "MM/YY" from a stored creation time (ms); '' when none is stored, so the line is omitted. */
export const memberSince = (createdAt?: number): string => {
  if (!createdAt || !Number.isFinite(createdAt) || createdAt <= 0) return '';
  const d = new Date(createdAt);
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getFullYear() % 100).padStart(2, '0')}`;
};

/** "1AbcD…wXyZ" for addresses / key fingerprints. */
export const shortAddr = (a: string): string => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a);

/**
 * The unit label on the main wallet card. Back to the standard "BSV" (owner, 3 Nov 2026: "change it back to the
 * standard BSV (no $BSV either please)"); the 25 Oct "$bsv" card-only label is retired. Same as every other screen.
 */
export const MAIN_CARD_UNIT = 'BSV';

/** "BSV 0.01234567" from sats (8 dp, trailing zeros kept to 2). The main wallet card passes MAIN_CARD_UNIT. */
export const cardBsv = (sats: number, label = 'BSV'): string => {
  const v = (Math.max(0, Math.round(sats)) / 1e8).toFixed(8).replace(/(\.\d{2}\d*?)0+$/, '$1');
  return `${label} ${v}`;
};

const UNIT_KEY = 'bw-card-unit';
export type CardUnit = 'usd' | 'bsv';
export const loadCardUnit = (): CardUnit => {
  try {
    return localStorage.getItem(UNIT_KEY) === 'bsv' ? 'bsv' : 'usd';
  } catch {
    return 'usd';
  }
};
export const saveCardUnit = (u: CardUnit) => {
  try {
    localStorage.setItem(UNIT_KEY, u);
  } catch {
    /* private mode */
  }
};
