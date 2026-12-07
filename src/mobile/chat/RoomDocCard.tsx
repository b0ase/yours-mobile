import { Suspense, lazy, useCallback, useState } from 'react';
import { ExternalLink, FileSignature, FileText, RotateCw } from 'lucide-react';
import type { BchatClient } from './api';
import DocSignButton from './DocSignButton';
import { nativeSealRoute } from './nativeSeal';
import RoomDocViewer from './RoomDocViewer';
import {
  cardAction,
  docCardState,
  docParties,
  docTitle,
  sealTxUrl,
  shortTxid,
  type CardState,
  type RoomSeal,
} from './roomDocState';
import { heldSealStateFor } from './sealStore';
import { useRoomDoc, type RoomDocRef } from './useRoomDoc';
import { NATIVE_SEAL_ENABLED } from '../storeBuild';

const GOLD = 'var(--bw-accent-hi)';

/**
 * "Seal it now" (SealItNow.tsx): sealing from this wallet, so bWalletX only, exactly as native sealing is gated
 * (storeBuild.ts NATIVE_SEAL_ENABLED): a lazy chunk behind the literal store check, absent from a store bundle.
 */
const SealItNow = NATIVE_SEAL_ENABLED ? lazy(() => import('./SealItNow')) : null;

/**
 * A signable document in a room, as one card that fits a phone (owner, 6 Dec 2026, BCORPBOARD): the document's own
 * title (wrapping, up to three lines), its ref, who signs, then ONE state (chat/roomDocState.docCardState):
 * "Review & sign", "1 of 2 sealed", "Sealed · 1 Dec 2026" with the tx, "Not sealed yet: seal it now", or
 * "Couldn't check the seal" with a retry. The state comes from the seal record (the room's `doc_seals`, else bit-sign
 * seal-status), never from room events.
 *
 * Tapping the card or its button opens the document in the wallet (RoomDocViewer.tsx), which always shows it; signing
 * starts from there. A seal of it held on this phone shows "Finishing your seal…" (DocSignButton) instead.
 *
 * "Not sealed yet: seal it now" (owner, 7 Dec 2026) looks the document up by hash (SealItNow.tsx): a seal already on
 * chain shows as Sealed with its tx; the viewer's own record gets a gold "Seal it now" (Open stays on the card itself);
 * someone else's says "Only $x can seal it.".
 */
const RoomDocCard = ({
  client,
  ticker,
  doc,
  me,
  seal,
  signedNoTx,
}: {
  client: BchatClient;
  ticker: string;
  doc: RoomDocRef;
  me: string;
  /** This card's room seal record; undefined while the room's records are read. */
  seal: RoomSeal | null | undefined;
  signedNoTx: boolean;
}) => {
  const { info, status, statusError, retry } = useRoomDoc(client, ticker, doc, seal);
  const [open, setOpen] = useState(false);
  const base = docCardState({ status, statusError, info, me: [me], signedNoTx });
  // "Seal it now": a seal on chain found by the lookup, or just made from this wallet.
  const [sealedNow, setSealedNow] = useState<{ state: CardState; warning: string | null } | null>(null);
  const [offering, setOffering] = useState(false);
  const onSealed = useCallback((s: CardState, warning: string | null) => setSealedNow({ state: s, warning }), []);
  const state = base.kind === 'unsealed' && sealedNow ? sealedNow.state : base;
  const sealNowShown = !!SealItNow && base.kind === 'unsealed' && !sealedNow;
  const title = docTitle(info, doc.fileName);
  const parties = docParties(info);
  const txUrl = state.kind === 'sealed' ? sealTxUrl(state.txid) : null;
  const signable = state.kind === 'sign' || (state.kind === 'waiting' && state.youSign);
  // A seal of it held on this phone (it may have been paid): never a fresh Review & sign (DocSignButton finishes it).
  const held = signable && !!nativeSealRoute(ticker, doc.id) && heldSealStateFor(doc.id) !== null;
  const primary = cardAction(state);

  return (
    <div
      className="w-[16.5rem] max-w-full min-w-0 rounded-xl p-3 mb-1"
      style={{ background: 'rgba(0,0,0,0.3)' }}
      data-testid="room-doc-card"
      data-doc-state={state.kind}
    >
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full min-w-0 items-start gap-3 text-left"
        aria-label={`Open ${title}`}
      >
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
          style={{ background: '#000', border: `1px solid color-mix(in srgb, ${GOLD} 40%, transparent)` }}
        >
          {state.kind === 'sealed' ? <FileSignature size={17} color={GOLD} /> : <FileText size={17} color={GOLD} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-3 break-words text-[14px] font-semibold leading-snug">{title}</span>
          {info?.ref && <span className="block break-all text-[11px] opacity-70">{info.ref}</span>}
          {parties.length > 0 && (
            <span className="block break-words text-[11px] opacity-80">{parties.join(' · ')}</span>
          )}
        </span>
      </button>

      <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] font-semibold">
        <span
          style={{
            color: state.kind === 'sealed' ? GOLD : state.kind === 'error' ? '#ff8a80' : undefined,
            opacity: state.kind === 'loading' ? 0.6 : 1,
          }}
          data-testid="room-doc-state"
        >
          {state.kind === 'loading' ? 'Checking the seal…' : state.label}
        </span>
        {txUrl && state.kind === 'sealed' && (
          <a
            href={txUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 underline"
            style={{ color: GOLD }}
            onClick={(e) => e.stopPropagation()}
          >
            tx {shortTxid(state.txid)} <ExternalLink size={11} />
          </a>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        {held ? (
          <DocSignButton ticker={ticker} doc={{ id: doc.id, fileName: doc.fileName, state: 'sign' }} />
        ) : sealNowShown && offering ? null : (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="inline-flex items-center gap-2 rounded-xl px-3 py-2 text-[13px] font-bold"
            style={
              signable
                ? { background: GOLD, color: '#1a1300' }
                : {
                    background: 'rgba(0,0,0,0.3)',
                    color: GOLD,
                    border: `1px solid color-mix(in srgb, ${GOLD} 45%, transparent)`,
                  }
            }
            data-testid="room-doc-open"
          >
            <FileSignature size={15} />
            {primary}
          </button>
        )}
        {state.kind === 'error' && (
          <button
            type="button"
            onClick={retry}
            className="inline-flex items-center gap-1 rounded-xl px-3 py-2 text-[13px] font-bold"
            style={{ background: 'rgba(255,255,255,0.08)' }}
          >
            <RotateCw size={14} /> Retry
          </button>
        )}
        {SealItNow && sealNowShown && (
          <Suspense fallback={null}>
            <SealItNow
              client={client}
              ticker={ticker}
              doc={doc}
              info={info}
              title={title}
              onSealed={onSealed}
              onOffer={setOffering}
            />
          </Suspense>
        )}
      </div>
      {sealedNow?.warning && state.kind === 'sealed' && (
        <p role="alert" className="mt-1 break-words text-[11px]" style={{ color: '#fcd34d' }}>
          {sealedNow.warning}
        </p>
      )}

      {open && (
        <RoomDocViewer
          client={client}
          ticker={ticker}
          doc={doc}
          info={info}
          state={state}
          onClose={() => setOpen(false)}
          onRetryStatus={retry}
        />
      )}
    </div>
  );
};

export default RoomDocCard;
