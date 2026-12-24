import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BadgeCheck, MessageCircle, MessagesSquare } from 'lucide-react';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { useServiceContext } from '../../hooks/useServiceContext';
import { openDappBrowser } from '../dappBrowser';
import { directoryEntry } from '../exchange/directoryOnly';
import {
  CONTACT_ISSUER_LABEL,
  UNKNOWN_ISSUER_LINE,
  VERIFY_ID_LABEL,
  VERIFY_ID_NOTE,
  issuerHandle,
  type IssuerContact,
} from '../exchange/ukShape';
import type { IssuerInfo } from '../issuer/issuerVerify';
import { useIssuer } from '../issuer/useIssuer';
import { tokenRoomsEnabled } from '../storeBuild';
import { asMenuItem } from '../tabs/tabs';
import { heldBsv21Balances } from '../airdrops/heldBalances';
import { requestPublicRoom } from './nav';
import { OpenTokenRoomButton } from './OpenTokenRoomButton';
import { requestDm } from './segmentNav';
import { normOutpoint } from './tokenRooms';

/**
 * Ways to talk about a token, from its row and its page (RB, 24 Dec 2026: "why can't we message issuers directly in
 * the token rows? Why can't we go to their public rooms?").
 *
 * The public room is one open room per exact token id, on bit-sign (api.ts openTokenPublicRoom): anyone signed in to
 * Chat may enter, with no token to hold, and nobody owns it by being first. It is never called the issuer's room: any
 * number of tokens can share a symbol. A tap opens it, and only a tap creates it. Nothing here reads a price.
 */

export const PUBLIC_ROOM_LABEL = 'Open the public room';
const MUTED = '#98A2B3';
const WIDE =
  'flex w-full min-h-11 items-center justify-center gap-2 rounded-xl px-3 py-2 text-sm font-bold leading-tight text-center border cursor-pointer';
const OUTLINE = { background: 'transparent', borderColor: '#2b2f36', color: 'var(--bw-accent)' };

/** Open a token's public room in Chat. A directory-only token already has its own public room, so that one opens. */
export const useOpenPublicRoom = () => {
  const { handleSelect } = useBottomMenu();
  return (tokenId: string) => {
    const own = directoryEntry(tokenId);
    if (own) return void openDappBrowser(own.roomUrl);
    requestPublicRoom(tokenId);
    handleSelect(asMenuItem('chat'));
  };
};

export const useMessageIssuer = () => {
  const { handleSelect } = useBottomMenu();
  return (handle: string) => {
    requestDm(handle);
    handleSelect(asMenuItem('chat'));
  };
};

const RowIcon = ({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) => (
  <button
    type="button"
    onClick={onClick}
    aria-label={label}
    title={label}
    className="relative z-10 grid h-11 w-11 shrink-0 place-items-center rounded-xl border-0 bg-transparent cursor-pointer"
    style={{ color: 'var(--bw-accent)' }}
  >
    {children}
  </button>
);

/** The chat icon on a token row: its own 44px button beside the row's button, never inside it. */
export const PublicRoomIcon = ({ name, onClick }: { name: string; onClick: () => void }) => (
  <RowIcon label={`Public room about $${name.replace(/^\$/, '')}`} onClick={onClick}>
    <MessagesSquare size={19} aria-hidden />
  </RowIcon>
);

/** True once the element has been on screen, so a long list checks issuers only for the rows somebody reaches. */
const useSeen = () => {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (seen || !ref.current) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setSeen(true));
    io.observe(ref.current);
    return () => io.disconnect();
  }, [seen]);
  return { ref, seen };
};

/**
 * "Contact the issuer" on a token row: only for an issuer verified for this exact token id with a $name. The list shows
 * it only to visitors who may use it (in the UK, a verified over-18; the token's page explains that to everyone else).
 */
export const RowIssuerIcon = ({ tokenId }: { tokenId: string }) => {
  const { ref, seen } = useSeen();
  const handle = issuerHandle(useIssuer(seen ? tokenId : null));
  const message = useMessageIssuer();
  return (
    <span ref={ref} className="min-h-px min-w-px shrink-0">
      {handle && (
        <RowIcon label={`${CONTACT_ISSUER_LABEL}, $${handle}`} onClick={() => message(handle)}>
          <MessageCircle size={19} aria-hidden />
        </RowIcon>
      )}
    </span>
  );
};

/** The token page's talk buttons. Hook-free, so it is rendered in tests. */
export const TokenTalkView = ({
  contact,
  issuerUnknown,
  onRoom,
  onContact,
  onVerify,
  holdersRoom,
}: {
  /** null while the visitor's ID check is still loading: no issuer button yet, so nothing flickers. */
  contact: IssuerContact | null;
  /** The issuer check finished and could not say who issued the token. */
  issuerUnknown: boolean;
  onRoom: () => void;
  onContact: (handle: string) => void;
  onVerify: () => void;
  /** The holders room button, for someone who holds the token. */
  holdersRoom?: ReactNode;
}) => (
  <div className="flex w-full flex-col gap-2" data-testid="token-talk">
    {issuerUnknown && (
      <p className="m-0 text-sm" style={{ color: MUTED }}>
        {UNKNOWN_ISSUER_LINE}
      </p>
    )}
    <button
      type="button"
      onClick={onRoom}
      className={WIDE}
      style={{ background: 'var(--bw-accent)', borderColor: 'transparent', color: '#010101' }}
    >
      <MessagesSquare size={16} className="shrink-0" aria-hidden /> {PUBLIC_ROOM_LABEL}
    </button>
    {holdersRoom}
    {contact?.kind === 'contact' && (
      <button type="button" onClick={() => onContact(contact.handle)} className={WIDE} style={OUTLINE}>
        <MessageCircle size={16} className="shrink-0" aria-hidden /> {CONTACT_ISSUER_LABEL}
      </button>
    )}
    {contact?.kind === 'verify' && (
      <>
        <button type="button" onClick={onVerify} className={WIDE} style={OUTLINE}>
          <BadgeCheck size={16} className="shrink-0" aria-hidden /> {VERIFY_ID_LABEL}
        </button>
        <span className="text-[11px]" style={{ color: MUTED }}>
          {VERIFY_ID_NOTE}
        </span>
      </>
    )}
  </div>
);

export const issuerIsUnknown = (issuer: IssuerInfo | null): boolean => !!issuer && issuer.status !== 'verified';

/** The full Market's token page: the public room, and the issuer when we know who they are. The page has its own holders button. */
export const TokenTalk = ({ tokenId }: { tokenId: string }) => {
  const issuer = useIssuer(tokenId);
  const openRoom = useOpenPublicRoom();
  const message = useMessageIssuer();
  const handle = issuerHandle(issuer);
  return (
    <TokenTalkView
      contact={handle ? { kind: 'contact', handle } : { kind: 'none' }}
      issuerUnknown={issuerIsUnknown(issuer)}
      onRoom={() => openRoom(tokenId)}
      onContact={message}
      onVerify={() => undefined}
    />
  );
};

/** The holders room button, only when this wallet holds the token (anyone else would meet a lock). */
export const HoldersRoomIfHeld = ({ tokenId }: { tokenId: string }) => {
  const { apiContext } = useServiceContext();
  const [held, setHeld] = useState(false);
  useEffect(() => {
    setHeld(false);
    if (!apiContext || !tokenRoomsEnabled()) return;
    let live = true;
    const id = normOutpoint(tokenId);
    heldBsv21Balances(apiContext)
      .then((all) => live && setHeld(all.some((t) => normOutpoint(t.id) === id && !!t.all?.confirmed)))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [apiContext, tokenId]);
  return held ? <OpenTokenRoomButton id={tokenId} className={WIDE} style={OUTLINE} /> : null;
};
