import { sortedRecipients } from '../../services/permissionBundle';
import { recipientAmountText, recipientsTotalText } from '../../services/spendRecipients';

/** Past this many outputs the list scrolls inside the sheet; every row is still there (0xrard #2). */
export const RECIPIENTS_SHOWN = 12;
const ROW_PX = 17;

/**
 * Where the payment goes (N3-3): every output, largest first, so the biggest payees always lead and none is cut off.
 * The site picks the output order, so a capped list let dust outputs push the real payee out of sight (b-Aware
 * 6 Nov 2026, 0xrard #2). A long list scrolls and says how many outputs and how much in all. A send-all output
 * reads "everything left", not its marker amount (about 2.1e15 sats); it sorts first.
 */
export const PaymentRecipients = ({ recipients }: { recipients?: { to: string; satoshis: number }[] }) => {
  if (!recipients) return null;
  const rows = sortedRecipients(recipients);
  if (rows.length === 0) return <li data-testid="pay-recipient">no outputs: only the network fee</li>;
  const items = rows.map((x, i) => (
    <li key={`to-${i}`} data-testid="pay-recipient">
      to {x.to}: {recipientAmountText(x.satoshis)}
    </li>
  ));
  if (rows.length <= RECIPIENTS_SHOWN) return <>{items}</>;
  // A send-all output's amount is a marker, never added in as sats (spendRecipients.ts isSendAll).
  return (
    <li data-testid="pay-recipients-all">
      {rows.length.toLocaleString()} outputs, {recipientsTotalText(rows)} in all, largest first:
      <ul
        className="m-0 pl-4"
        style={{ maxHeight: RECIPIENTS_SHOWN * ROW_PX, overflowY: 'auto', overscrollBehavior: 'contain' }}
      >
        {items}
      </ul>
    </li>
  );
};
