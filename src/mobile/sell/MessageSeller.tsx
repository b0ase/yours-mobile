/**
 * "Message the seller" on token listings (Exchange trade screen, the phone Market's token page).
 *
 * Shown only for a listing whose seller note verifies (sellerNote.ts: signed by the seller's identity key, inside the
 * listing's own transaction, over its exact script) AND whose key has a $name on our name server, because Chat opens
 * DMs by $name. Never for your own listings. Everything else gets no button: no guessing from payout addresses.
 * Which listings qualify: useListingSellers.ts.
 */
import { MessageCircle } from 'lucide-react';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { asMenuItem } from '../tabs/tabs';
import { requestDm } from '../chat/segmentNav';

/** Opens Chat on a DM with the seller's $name. `compact`: an icon button for order-book rows. */
export const MessageSellerButton = ({ handle, compact = false }: { handle: string; compact?: boolean }) => {
  const { handleSelect } = useBottomMenu();
  const open = () => {
    requestDm(handle);
    handleSelect(asMenuItem('chat'));
  };
  return compact ? (
    <button
      type="button"
      onClick={open}
      aria-label={`Message the seller, $${handle}`}
      title={`Message the seller, $${handle}`}
      className="w-7 h-7 inline-grid place-items-center rounded-lg border-0 bg-transparent cursor-pointer"
    >
      <MessageCircle size={15} color="var(--bw-accent)" />
    </button>
  ) : (
    <button
      type="button"
      onClick={open}
      className="flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-bold border cursor-pointer bg-transparent"
      style={{ borderColor: '#2b2f36', color: 'var(--bw-accent)' }}
    >
      <MessageCircle size={14} /> Message the seller (${handle})
    </button>
  );
};
