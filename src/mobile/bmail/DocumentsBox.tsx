import { FileSignature } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { DOCUMENTS_LABEL, DOCUMENTS_ROUTE } from './documents';

/**
 * bMail's sixth box: Documents (owner, 4 Dec 2026; was Agreements). Same look as the five mailbox buttons. Opens the
 * bChatX document vault inside the wallet frame (documents.ts DOCUMENTS_ROUTE), where signing works. bWalletX only
 * (lazy, behind BUREAU_ENABLED), like the Agreements box it replaces.
 */
const DocumentsBox = () => {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      aria-label={DOCUMENTS_LABEL}
      onClick={() => navigate(DOCUMENTS_ROUTE)}
      className="relative h-[60px] w-full flex flex-col items-center justify-center gap-0.5 rounded-xl px-1 py-1.5 text-[10px] font-semibold"
      style={{ border: '1px solid #2b2f36', color: '#fff' }}
      data-bw-documents
    >
      <FileSignature size={18} aria-hidden="true" />
      <span className="max-w-full overflow-hidden text-ellipsis whitespace-nowrap">{DOCUMENTS_LABEL}</span>
    </button>
  );
};

export default DocumentsBox;
