import { useEffect, useState, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { ExternalLink, RotateCw, X } from 'lucide-react';
import type { BchatClient } from './api';
import DocSignButton from './DocSignButton';
import {
  VIEW_SIGNED_COPY_LABEL,
  docParties,
  docTitle,
  fitHtml,
  sealTxUrl,
  shortTxid,
  viewerBody,
  type CardState,
  type DocInfo,
} from './roomDocState';
import type { RoomDocRef } from './useRoomDoc';
import { vaultSignRoute } from './vaultSign';
import { BUREAU_ENABLED } from '../storeBuild';

const GOLD = 'var(--bw-accent-hi)';

const stop = (e: SyntheticEvent) => e.stopPropagation();
const errorText = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Could not load the document.');

/**
 * A room document, opened in the wallet itself (owner, 6 Dec 2026: "Review & sign" opened a blank page with an
 * error). It ALWAYS shows something: the document, or (when it cannot be read) its title, ref, signers and status
 * with the reason and a retry. A sealed document opens on its signed copy when that can be read here; the signed
 * copy is encrypted to its signers, so otherwise the document as signed is shown with the seal and a link to the
 * signed copy in the vault. Signing stays where it was (DocSignButton → the vault on this document).
 *
 * The document is drawn in a sandboxed frame with no scripts; nothing here changes it.
 */
const RoomDocViewer = ({
  client,
  ticker,
  doc,
  info,
  state,
  onClose,
  onRetryStatus,
}: {
  client: BchatClient;
  ticker: string;
  doc: RoomDocRef;
  info: DocInfo | null;
  /** null: a plain file in the room (no signing, no seal), read from its upload only (`doc.id` ''). */
  state: CardState | null;
  onClose: () => void;
  onRetryStatus?: () => void;
}) => {
  const navigate = useNavigate();
  const [content, setContent] = useState<{ text: string; mime: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [signedCopy, setSignedCopy] = useState<'shown' | 'vault-only' | null>(null);
  const [tick, setTick] = useState(0);
  const sealedId = state?.kind === 'sealed' ? state.sealedId : '';
  // Where a party opens the signed copy; '' = not a party (bit-sign #852), so no button.
  const sealedHref = state?.kind === 'sealed' ? state.href : undefined;

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    (async () => {
      // 1. A sealed document: its signed copy, when it is readable here.
      if (sealedId && sealedHref !== '') {
        try {
          const c = await client.documentText(sealedId);
          if (live) {
            setContent(c);
            setSignedCopy('shown');
          }
          return;
        } catch {
          /* encrypted to its signers: the document as signed, below */
        }
      }
      if (sealedId && live) setSignedCopy('vault-only');
      // 2. The document itself; 3. the file it was made from.
      let firstError: unknown = null;
      if (doc.id) {
        try {
          const c = await client.documentText(doc.id);
          if (live) setContent(c);
          return;
        } catch (e) {
          firstError = e;
        }
      }
      if (doc.mediaId) {
        try {
          const blob = await client.mediaBlob(ticker, doc.mediaId, doc.mime || 'text/html');
          const text = await blob.text();
          if (live) setContent({ text, mime: blob.type || doc.mime || 'text/html' });
          return;
        } catch (e) {
          firstError ??= e;
        }
      }
      if (live) setError(errorText(firstError));
    })()
      .catch((e: unknown) => live && setError(errorText(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [client, ticker, doc.id, doc.mediaId, doc.mime, sealedId, sealedHref, tick]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const body = viewerBody({ loading, content, error });
  const title = docTitle(info, doc.fileName);
  const parties = docParties(info);
  const txUrl = state?.kind === 'sealed' ? sealTxUrl(state.txid) : null;
  const vaultRoute = sealedId && signedCopy === 'vault-only' && sealedHref !== '' ? vaultSignRoute(sealedId) : null;
  // A legacy unsealed document has no seal button yet (no re-seal on bit-sign): its state line says so.
  const signable = BUREAU_ENABLED && (state?.kind === 'sign' || (state?.kind === 'waiting' && state.youSign));
  const retry = () => {
    setContent(null);
    setTick((n) => n + 1);
    if (state?.kind === 'error') onRetryStatus?.();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex flex-col"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="room-doc-viewer"
      // A portal still bubbles React events to the chat bubble it was opened from (long-press menu, swipe to reply).
      onClick={stop}
      onPointerDown={stop}
      onTouchStart={stop}
      onContextMenu={stop}
      style={{
        background: '#0b0b0b',
        color: '#f2f2f2',
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: 'env(safe-area-inset-bottom)',
      }}
    >
      <div className="flex items-start gap-3 px-4 pt-3 pb-2 border-b" style={{ borderColor: 'rgba(255,255,255,0.08)' }}>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-bold leading-snug break-words">{title}</div>
          {info?.ref && <div className="text-[11px] opacity-70 break-all">{info.ref}</div>}
          {parties.length > 0 && <div className="text-[11px] opacity-80 break-words">{parties.join(' · ')}</div>}
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] font-semibold">
            {state && (
              <span style={{ color: state.kind === 'sealed' ? GOLD : state.kind === 'error' ? '#ff8a80' : undefined }}>
                {state.label}
              </span>
            )}
            {txUrl && state?.kind === 'sealed' && (
              <a
                href={txUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 underline"
                style={{ color: GOLD }}
              >
                tx {shortTxid(state.txid)} <ExternalLink size={12} />
              </a>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="shrink-0 rounded-full p-2"
          style={{ background: 'rgba(255,255,255,0.08)' }}
        >
          <X size={18} />
        </button>
      </div>

      {(signable || vaultRoute || state?.kind === 'error') && (
        <div className="flex flex-wrap items-center gap-2 px-4 py-2">
          {signable && (
            <DocSignButton
              ticker={ticker}
              doc={{ id: doc.id, fileName: doc.fileName, state: 'sign' }}
              label="Sign & seal"
            />
          )}
          {vaultRoute && (
            <button
              type="button"
              onClick={() => navigate(vaultRoute)}
              className="rounded-xl px-3 py-2 text-[13px] font-bold"
              style={{ background: 'rgba(0,0,0,0.3)', color: GOLD, border: `1px solid ${GOLD}` }}
            >
              {VIEW_SIGNED_COPY_LABEL}
            </button>
          )}
          {state?.kind === 'error' && (
            <button
              type="button"
              onClick={() => onRetryStatus?.()}
              className="inline-flex items-center gap-1 rounded-xl px-3 py-2 text-[13px] font-bold"
              style={{ background: 'rgba(255,255,255,0.08)' }}
            >
              <RotateCw size={14} /> Check the seal again
            </button>
          )}
        </div>
      )}
      {sealedId && signedCopy === 'vault-only' && body.kind !== 'error' && body.kind !== 'loading' && (
        <div className="px-4 pb-2 text-[11px] opacity-70">
          This is the document as it was signed. The signed copy is encrypted to its signers
          {vaultRoute ? ' and opens in your vault.' : '.'}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto" style={{ background: body.kind === 'html' ? '#fff' : undefined }}>
        {body.kind === 'html' ? (
          <iframe
            title={title}
            sandbox=""
            srcDoc={fitHtml(body.html)}
            className="block h-full w-full border-0"
            style={{ minHeight: '100%', background: '#fff' }}
          />
        ) : body.kind === 'text' ? (
          <pre className="whitespace-pre-wrap break-words px-4 py-3 text-[13px]">{body.text}</pre>
        ) : body.kind === 'loading' ? (
          <div className="px-4 py-6 text-[13px] opacity-70">Opening the document…</div>
        ) : (
          <div className="px-4 py-6 text-[13px]" role="alert">
            <p className="mb-1 font-semibold">Could not open this document.</p>
            <p className="mb-3 opacity-80 break-words">{body.text}</p>
            <button
              type="button"
              onClick={retry}
              className="inline-flex items-center gap-1 rounded-xl px-3 py-2 text-[13px] font-bold"
              style={{ background: GOLD, color: '#1a1300' }}
            >
              <RotateCw size={14} /> Try again
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};

export default RoomDocViewer;
