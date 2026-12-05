import type { SwapSheet } from '../../mobile/p2p/swap/swapActions';
import { cleanHandle } from '../../services/swapAction';

const bsv = (sats: number) => `${(sats / 1e8).toFixed(8)} BSV`;
const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * The one fixed line on every private offer sheet (CEO wording, 2 Nov 2026). Verbatim from bit-sign
 * src/lib/private-swap-rules.ts PRIVATE_AGREEMENT_TEMPLATE so the room and the wallet say the same words.
 */
export const PRIVATE_AGREEMENT_TEMPLATE =
  "A private agreement between you and $x. bCorp doesn't arrange, price or recommend it.";

/** The fixed line for this counterparty ("the other party" when the room did not name one). */
export const privateAgreementLine = (counterparty?: string): string => {
  const h = cleanHandle(counterparty);
  return h
    ? PRIVATE_AGREEMENT_TEMPLATE.replace('$x', () => `$${h}`)
    : PRIVATE_AGREEMENT_TEMPLATE.replace('you and $x', 'you and the other party');
};

/** Words and rows for the private offer sheet. Pure (swapSheetText.test.ts). */
export function swapSheetRows(s: SwapSheet & { originator?: string }) {
  const sym = s.symbol ? `$${s.symbol}` : 'tokens';
  const price = `${bsv(s.priceSats)} (${usd(s.usdAtRate)})`;
  const who = cleanHandle(s.counterparty);
  const rows: [string, string][] = [];
  if (who) rows.push([s.side === 'offer' ? 'Offer to' : 'From', `$${who}`]);
  rows.push(
    [s.side === 'offer' ? 'You give' : 'You get', `${s.tokens} ${sym}`],
    [s.side === 'offer' ? 'You get' : 'You pay', price],
    [
      'Contract price',
      s.terms.priceSats !== undefined
        ? `${s.terms.priceSats.toLocaleString('en-US')} sats`
        : usd(s.terms.priceUsd ?? 0),
    ],
    ['Rate', `$${s.rate.toFixed(2)} per BSV (${s.rateSource})`],
  );
  if (s.overlayFeeSats > 0) rows.push(['Indexing fee', bsv(s.overlayFeeSats)]);
  rows.push(['Contract', s.terms.ref], ['Contract hash', `${s.terms.docHash.slice(0, 16)}…`]);
  if (s.terms.sellerKey) rows.push(['Seller wallet', `${s.terms.sellerKey.slice(0, 16)}…`]);
  if (s.terms.expiresAt)
    rows.push(['Offer expires', new Date(s.terms.expiresAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC']);
  const title =
    s.side === 'offer'
      ? `Offer ${s.tokens} ${sym} for ${usd(s.usdAtRate)}`
      : `Swap ${usd(s.usdAtRate)} for ${s.tokens} ${sym}`;
  const note =
    s.side === 'offer'
      ? `${s.split ? `First the wallet sets aside exactly ${s.tokens} ${sym} (a small token send to yourself). ` : ''}Then it signs your half only: your tokens move only in the buyer's transaction, which must pay you ${price}. Nothing is broadcast now.`
      : 'One transaction: the tokens come to you and the price goes to the seller, with the contract hash on chain. If it does not broadcast, nothing moves.';
  return {
    title,
    rows,
    note,
    agreement: privateAgreementLine(who),
    action: s.side === 'offer' ? 'Send offer' : 'Pay and swap',
  };
}
