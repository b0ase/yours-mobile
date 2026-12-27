import { CARD } from '../../components/approval/cardTheme';
import { isSendAll, recipientAmountText } from '../../services/spendRecipients';
import type { Payee } from './payeeRows';

/**
 * One payee of a payment: how much, and to whom. Every payee has a row on the card (payeeRows), and Allow waits until
 * each has been on screen. A send-all output reads "Everything left", never its marker amount.
 */
export const PayeeRow = (props: { payee: Payee; amount?: (sats: number) => string; px?: (px: number) => number }) => {
  const { payee: p, amount = (n: number) => recipientAmountText(n), px = (n: number) => n } = props;
  return (
    <div
      data-testid="pay-recipient"
      style={{ padding: '6px 12px', lineHeight: 1.3, overflowWrap: 'anywhere', fontSize: px(12.5), color: CARD.soft }}
    >
      {p.satoshis === undefined ? (
        p.to
      ) : (
        <>
          <span style={{ fontSize: px(14), fontWeight: 700, color: CARD.gold }}>
            {isSendAll(p.satoshis) ? 'Everything left' : amount(p.satoshis)}
          </span>
          {` to ${p.to}${p.outputs > 1 ? ` (${p.outputs} outputs)` : ''}`}
        </>
      )}
    </div>
  );
};
