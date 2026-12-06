import { FileSignature } from 'lucide-react';
import { signDocUrl } from './pendingDoc';
import { bchatxFrameRoute, docHashFor } from './signLink';
import { docButtonLabel, type SignableDoc } from './signableDocs';
import { openDappBrowser } from '../dappBrowser';
import { nativeSealRoute } from './nativeSeal';
import { FINISHING_SEAL_LINE, PAID_REFUSED_CARD_LINE, heldSealStateFor } from './sealStore';
import { useRoomSign } from './useRoomSign';
import { useNavigate } from 'react-router-dom';

/**
 * One document's own button under its card in the chat (chat/signableDocs.ts). Unsigned: the bChatX vault on THAT
 * document (its signature id, chat/vaultSign.ts), the same place the room's banner opens. Signed or sealed documents
 * open the room's page to read. `label` replaces the usual words (the document viewer's "Sign & seal").
 */
const DocSignButton = ({ ticker, doc, label: wording }: { ticker: string; doc: SignableDoc; label?: string }) => {
  const navigate = useNavigate();
  const openSign = useRoomSign();
  const href = signDocUrl(ticker, doc.id, docHashFor(ticker, doc.id));
  if (!href) return null;
  const sign = doc.state === 'sign';
  // A seal of it held on this phone (it may have been paid): "Finishing your seal…", never a fresh Sign button. The
  // native page shows what is happening and finishes it (owner, 23 Nov 2026: never sign the same document twice).
  const held = sign && !!nativeSealRoute(ticker, doc.id) ? heldSealStateFor(doc.id) : null;
  const finishing = held !== null;
  // Paid but refused by bit-sign (review of #560 N2): the card points to support, never "Finishing" forever.
  const label =
    held === 'refused'
      ? PAID_REFUSED_CARD_LINE
      : finishing
        ? FINISHING_SEAL_LINE
        : (wording ?? docButtonLabel(doc.state));
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        // ⚠ An unsigned document opens the bChatX VAULT on it in the frame (owner, 1 Dec 2026), never a new native
        // seal; a seal of it held on this device goes to the native screen to finish (useRoomSign / vaultSign).
        if (sign) return void openSign(ticker, doc.id, 'card', docHashFor(ticker, doc.id));
        // Signed or sealed: the room's page to read, in the bApp frame (signLink.bchatxFrameRoute).
        const route = bchatxFrameRoute(href);
        if (route) return navigate(route);
        openDappBrowser(href).catch((err) => console.error('[review & sign]', err));
      }}
      onPointerDown={(e) => e.stopPropagation()}
      className="mt-1 mb-1 inline-flex items-center gap-2 rounded-xl px-3 py-2 text-[13px] font-bold border-0"
      style={
        sign && !finishing
          ? { background: 'var(--bw-accent-hi)', color: '#1a1300' }
          : { background: 'rgba(0,0,0,0.3)', color: 'var(--bw-accent-hi)' }
      }
      aria-label={`${label}: ${doc.fileName || 'document'}`}
      data-testid={finishing ? 'doc-seal-finishing' : undefined}
    >
      <FileSignature size={15} />
      {label}
    </button>
  );
};

export default DocSignButton;
