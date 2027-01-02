import { useEffect, useState } from 'react';
import { FileSignature } from 'lucide-react';
import type { ChatRoom } from './messages';
import type { BchatClient } from './api';
import {
  PLAIN_BANNER,
  bannerViewFor,
  docToOffer,
  pendingOfferOf,
  pendingOfferRef,
  signDocUrl,
  type BannerAction,
} from './pendingDoc';
import { onRoomTicker, takeRoomDoc } from './segmentNav';
import { bchatxFrameRoute, docHashFor } from './signLink';
import { openDappBrowser } from '../dappBrowser';
import { nativeSealRoute } from './nativeSeal';
import { FINISHING_SEAL_LINE, PAID_REFUSED_CARD_LINE, heldSealStateFor } from './sealStore';
import { useRoomSign } from './useRoomSign';
import { useNavigate } from 'react-router-dom';
import { PRIVATE_OFFERS_ENABLED } from '../storeBuild';
import WithdrawOffer from './WithdrawOffer';

/**
 * "A document is waiting for your signature" at the top of a room: the room's pinned pending_doc, or the one a tapped
 * notification named (owner, 28 Oct 2026: a signable minute posted to $BCORPBOARD rang the phone, and the tap had
 * nowhere to land). Review & sign (and Accept) opens the bChatX vault on that document in the frame (owner, 1 Dec 2026,
 * chat/vaultSign.ts); a seal of it held on this device opens the native screen to finish. An offer or an agreed draft
 * says so (pendingDoc.bannerViewFor); Open and Counter open the room's bChatX page.
 */
const PendingDocBanner = ({
  room,
  me,
  inChat,
  client,
}: {
  room: ChatRoom;
  me: string;
  inChat?: (docId: string) => boolean;
  /** Tells the room about a withdrawn offer (WithdrawOffer). */
  client?: Pick<BchatClient, 'offerWithdrawn'>;
}) => {
  // A tap for this room (and this document) highlights the banner: taken when the room opens, or while it is open.
  const navigate = useNavigate();
  const openSign = useRoomSign();
  const [fromPush, setFromPush] = useState(() => takeRoomDoc(room.ticker));
  useEffect(
    () =>
      onRoomTicker(() => {
        const d = takeRoomDoc(room.ticker);
        if (d) setFromPush(d);
      }),
    [room.ticker],
  );
  const doc = docToOffer(room, fromPush);
  const href = doc ? signDocUrl(room.ticker, doc, docHashFor(room.ticker, doc)) : null;
  if (!href || !doc) return null;
  // A seal of it held on this phone (it may have been paid): "Finishing your seal…", never a fresh Sign button.
  const held = nativeSealRoute(room.ticker, doc) ? heldSealStateFor(doc) : null;
  const finishing = held !== null;
  const view = finishing ? PLAIN_BANNER : bannerViewFor(room, doc, me);
  // A document whose card in the chat already has its own button needs no second, unnamed one up here. An offer or an
  // agreed draft is named, so it stays.
  if (view.kind === 'plain' && inChat?.(doc)) return null;

  // bChatX in the bApp frame, where the seal's approval reaches the wallet (signLink.bchatxFrameRoute); the dApp
  // browser / a tab only when bChatX can't be framed.
  const openPage = () => {
    const route = bchatxFrameRoute(href);
    if (route) return navigate(route);
    openDappBrowser(href).catch((e) => console.error('[review & sign]', e));
  };
  // The bChatX vault (chat/useRoomSign.ts); a seal held on this phone still finishes on the native screen.
  const review = () => void openSign(room.ticker, doc, 'banner', docHashFor(room.ticker, doc));
  const actions: BannerAction[] = finishing ? [{ label: 'Open', opens: 'review' }] : view.actions;
  // The seller of an open private offer may withdraw it from here, when this device holds its tokens (WithdrawOffer).
  const offerRef = pendingOfferRef(room);
  const seller = pendingOfferOf(room)?.from;
  const withdrawable =
    PRIVATE_OFFERS_ENABLED &&
    !finishing &&
    view.kind === 'offer' &&
    !!offerRef &&
    !!seller &&
    seller === me.trim().replace(/^\$/, '').toLowerCase();
  const banner = (
    <div
      className="mx-3 mt-2 rounded-2xl px-3 py-2.5 flex items-center gap-3"
      style={{
        background: '#141414',
        border: `1px solid ${fromPush ? 'var(--bw-accent-hi)' : '#1f2127'}`,
      }}
      role="status"
    >
      <FileSignature size={20} color="var(--bw-accent-hi)" className="shrink-0" />
      <div className="flex-1 min-w-0">
        <div className="text-[13px] font-semibold text-white">
          {held === 'refused' ? PAID_REFUSED_CARD_LINE : finishing ? FINISHING_SEAL_LINE : view.title}
        </div>
        <div className="text-[11px]" style={{ color: '#8a8f98' }}>
          {held === 'refused'
            ? "Paid, but bChatX wouldn't record it. Open it for the support reference."
            : finishing
              ? "Your signature is saved. Don't sign it again."
              : view.line}
        </div>
        {view.youAre && (
          <div className="text-[11px]" style={{ color: '#8a8f98' }}>
            {view.youAre}.
          </div>
        )}
      </div>
      <div className="shrink-0 flex flex-col gap-1.5">
        {actions.map((a, i) => (
          <button
            key={a.label}
            type="button"
            onClick={a.opens === 'review' ? review : openPage}
            className="rounded-xl px-3 py-2 text-[13px] font-bold border-0"
            style={
              finishing || i > 0
                ? { background: 'rgba(0,0,0,0.3)', color: 'var(--bw-accent-hi)' }
                : { background: 'var(--bw-accent-hi)', color: '#1a1300' }
            }
            data-testid={finishing ? 'banner-seal-finishing' : undefined}
          >
            {a.label}
          </button>
        ))}
      </div>
    </div>
  );
  if (!withdrawable || !offerRef) return banner;
  return (
    <>
      {banner}
      <WithdrawOffer
        offerRef={offerRef}
        ticker={room.ticker}
        send={client ? (t, n) => client.offerWithdrawn(t, n) : undefined}
      />
    </>
  );
};

export default PendingDocBanner;
