import { useNavigate } from 'react-router-dom';
import { OLDER_AGREEMENTS_ROUTE, olderAgreementsLabel, showOlderAgreements } from '../bmail/documents';
import { useOffers } from '../offer/useOffers';
import { useBureau } from './useBureau';
import { countFolders } from './folders';

/**
 * bMail's "Older agreements" link (owner, 4 Dec 2026): Documents now opens the bChatX vault, so the wallet's own
 * Agreements page (and the company Offers in its header) stays one tap away for anyone who has something there.
 * Hidden for everyone else. bWalletX only (lazy, behind BUREAU_ENABLED), like the Agreements box it replaces.
 */
const OlderAgreementsLink = ({ gold }: { gold: string }) => {
  const navigate = useNavigate();
  const b = useBureau();
  const offers = useOffers();
  if (!showOlderAgreements(b.items.length, offers.visible)) return null;
  const label = olderAgreementsLabel(countFolders(b.items, b.me).needs);
  return (
    <div className="flex justify-end">
      <button
        type="button"
        onClick={() => navigate(OLDER_AGREEMENTS_ROUTE)}
        className="min-h-[32px] rounded-lg px-2 text-[12px] font-semibold underline-offset-2 hover:underline"
        style={{ color: gold }}
        data-bw-older-agreements
      >
        {label}
      </button>
    </div>
  );
};

export default OlderAgreementsLink;
