import { NotInRegion } from '../region/RegionGate';
import { TipButton } from '../tip/TipButton';
import { showPublicBHint, toPrivateB, PUBLIC_B_HINT, PRIVATE_B_ACTION } from '../chat/askBHint';
import { mergeChatRooms } from './tabBadges';
import { claimIssuerAdmin } from '../chat/autoClaim';
import { WIDE_ON } from '../wide/flag';
import { RoomDetails } from '../wide/RoomDetails';
import { heldBsv21Balances } from '../airdrops/heldBalances';
import { claimDepsFor } from '../chat/claimDeps';
import { IssuerBadge } from '../issuer/IssuerBadge';
import { HISTORY_HIDDEN_NOTE, showHistoryNote } from '../chat/history';
import {
  type CSSProperties,
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useBackClose } from '../backStack';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  Check,
  Coins,
  Info,
  Link2,
  Lock,
  Plus,
  ShieldCheck,
  Search,
  Settings,
  ShoppingCart,
  Trophy,
  UserPlus,
  Copy,
  Share2,
  WifiOff,
  X,
  Store,
} from 'lucide-react';
import { type Bsv21Balance } from '@1sat/actions';
import { sendBsv } from '../../utils/guardedSendBsv';
import { SendBsv21View } from '../../components/SendBsv21View';
import { NameInput } from '../names/NameInput';
import { useTheme } from '../../hooks/useTheme';
import { InviteLinksPanel } from '../chat/InviteLinksPanel';
import { copyLink, shareLink } from '../chat/shareLink';
import { DEFAULT_EXPIRY, parsePage, parseSpaceInvite } from '../spaces/invite';
import { hasInvitePrefill, onXInvite, takeXInvite, type XInviteLink } from '../chat/xInvites';
import { InvitesApi } from '../chat/invitesApi';
import { BuyTokenButton } from '../chat/OpenTokenRoomButton';
import { isDirectoryOnly } from '../exchange/directoryOnly';
import { LinkedTokenChip } from '../chat/LinkedTokenChip';
import { ChannelScreen } from '../chat/ChannelScreen';
import { ChannelChip, FollowedChannels } from '../chat/ChannelLinks';
import { channelsApiFor, channelsEnabled, useFollowedChannels } from '../chat/channels';
import { TopNav } from '../../components/TopNav';
import { useInPeek } from '../phone/pageEl';
import { readListCache, writeListCache } from '../ui/listCache';
import { afterPaint } from '../ui/afterPaint';
import { stableOrder } from '../chat/listOrder';
import { SkeletonRows } from '../chat/SkeletonRows';
import {
  ArchivedGroup,
  ChatSwipeRow,
  MutedMark,
  RowBadge,
  type ChatRowInfo,
  type RowCommands,
} from '../chat/ChatRowActions';
import {
  arrange,
  isMarked,
  isMuted,
  isPinned,
  roomKeyOf,
  setMarked,
  setPinned as setPrefPinned,
  settle,
  useListPrefs,
} from '../chat/listPrefs';
import { UndoToastHost } from '../swipe/undo';
import { fetchRooms, onRooms, roomsCacheKey, sharedChatClient } from '../chat/sharedRooms';
import { peekThread, readThread, warmThreadCache, writeThread } from '../chat/threadCache';
import { useServiceContext } from '../../hooks/useServiceContext';
import { isNative } from '../native';
import { BchatClient, ChatApiError } from '../chat/api';
import { ChatSessionPlaceholder } from '../chat/ChatSessionViews';
import {
  ensureChatSession,
  finishHandleClaim,
  noteChatAuthLost,
  turnChatOn,
  useChatSession,
} from '../chat/chatSession';
import { avatarFor, B_AVATAR, pendingBQuestions, rememberAvatar, useAvatars } from '../chat/avatars';
import { ChatAvatar as Avatar } from '../chat/ChatAvatar';
import { roomEmoji, roomHeaderBackground, roomListBackdrop, roomOwnerOrigin, useRoomLook } from '../chat/roomLook';
import { roomBubbles } from '../chat/roomTheme';
import { AGENT_ACCOUNT_SHADE, assignShades, shadeFor, shadeVars, type BubbleShade } from '../chat/bubbleShades';
import { GameRoomPlayer } from '../chat/GameRoomPlayer';
import { gateIconUrl, lockedForMe, lockedLine, roomBsv21Token, roomTokenGate, withSavedGate } from '../chat/roomGate';
import { roomSetupState, shouldOfferRoomSetup } from '../chat/roomSetupPrompt';
import type { ReplyRef } from '../chat/api';
import {
  applyMention,
  isPrivateB,
  isReactionEvent,
  isShared,
  mentionQuery,
  mentionSuggestions,
  optimisticReaction,
  reactionsByMessage,
  replyOf,
  replyRefFor,
  typingLabel,
} from '../chat/social';
import { messageGestures } from '../chat/messageGestures';
import { haptic } from '../swipe/haptics';
import {
  MentionPicker,
  MessageBody,
  MessageText,
  ReactionBar,
  ReactionChips,
  ReplyPreview,
  ReplyQuote,
  TypingRow,
} from '../chat/BubbleExtras';
import { BDraftCard, BDraftSheet } from '../chat/BDraftCard';
import { CommissionCard, CommissionComposer } from '../chat/CommissionCard';
import { commissionCardNo, parseCommissionCommand } from '../chat/commissions';
import { AiLabel, BusinessSheet, OrderCard } from '../chat/BusinessAgentViews';
import { isBusinessAgentMessage, orderCardInfo, orderStatuses, useBusinessPresence } from '../chat/businessAgent';
import { bDraftInfo, canAskBDraft } from '../chat/bDraft';
import { RoomMediaBubble } from '../chat/RoomMedia';
import { ComposerBar } from '../chat/ComposerBar';
import type { CallKind } from '../chat/composerOptions';
import { roomIsEncrypted } from '../chat/linkify';
import { callsReady, dial } from '../calls/store';
import { resolveCallee } from '../calls/peer';
import { mediaPayload } from '../chat/roomMediaInfo';
import { walletSigner } from '../chat/signer';
import { proveHoldings, walletHoldings } from '../chat/holdings';
import {
  onTokenNav,
  requestChatRoom,
  requestMarketToken,
  takeChatChannel,
  takeChatRoom,
  takePublicRoom,
} from '../chat/nav';
import { onRoomTicker, requestRoomByTicker, takeDmDraft, takeRoomTicker } from '../chat/segmentNav';
import {
  findLinkedRoom,
  linkedRoomAction,
  nonMemberAction,
  roomDoorPath,
  onRoomLink,
  takeRoomLink,
  type RoomLinkRequest,
} from '../chat/roomLink';
import {
  CHAT_ROUTE,
  gatedRoomTarget,
  isPrivateRef,
  isValidRoomRef,
  parseChatPath,
  roomMatchesRef,
  roomRefFromPath,
  roomRoute,
  roomShareUrl,
  roomUrlAction,
  shownRef,
  type GatedRoomAction,
} from '../chat/roomUrl';
import { openBchatxDoor } from '../spaces/inviteLinks';
import { RoomBell } from '../push/RoomBell';
import {
  APP_NAME,
  BSPACES_ENABLED,
  BUREAU_ENABLED,
  INDEXING_ENABLED,
  XINVITES_ENABLED,
  roomSpacesAllowed,
  MARKET_ENABLED,
  STORE_BUILD,
  TOKENBLASTER_ENABLED,
  STORE_ROOM_NOTE,
  marketLabel,
  tokenRoomsEnabled,
  TOKEN_ROOMS_ENABLED,
  ROOM_PASS_SALES_ENABLED,
} from '../storeBuild';
import { LiveBanner } from '../spaces/LiveBanner';
import { LoungeCard } from '../chat/LoungeCard';
import { HELP_DESK_NAME, isLounge, LOUNGE_TICKER } from '../chat/loungeInfo';
import {
  classifyRoom,
  gatedRoomTitle,
  holdersLabel,
  titleNamesToken,
  inFilter,
  plainRoomName,
  type ListFilter,
  type RoomClassInfo,
} from '../chat/roomClass';
import { setHelpDeskUnpinned, useHelpDeskPinned } from '../chat/helpDeskPin';
import { roomSpaceOpen } from '../spaces/model';
import { RoomFilterChips, SpacesRoomList } from '../spaces/SpacesFilter';
import { loadRoomFilter, saveRoomFilter, type RoomFilter } from '../spaces/roomFilterPref';
import { bappForTicker, isBappRoom, type Bapp } from '../chat/bappRooms';
import { BappRoomCards } from '../chat/BappRoomCards';
import { SiteRoomBalance } from '../chat/SiteRoomViews';
import { useLocation, useNavigate } from 'react-router-dom';
import { guardedSendBsv21 } from '../../services/tokenSpendGuard';

/** Store build: token rooms are listed but never opened, joined or bought into (storeBuild.ts). */
const ROOMS = tokenRoomsEnabled();
/** A room that charges, and this account has no running pass. Plain in every build: no price, nowhere to pay. */
const PASS_LOCKED_NOTE = 'You need a pass for this room.';
// New Space picks any of your rooms and can open paid entry: bWalletX only, a lazy chunk behind the inlined
// flag so a store build never contains it (the store starts a free Space from an open room's banner).
// Room X invites (host Invites sheet + the claim screen): bWalletX only, lazy chunks behind the inlined flag.
const XInvitesSheet = XINVITES_ENABLED
  ? lazy(() => import('../chat/XInvitesSheet').then((m) => ({ default: m.XInvitesSheet })))
  : null;
const XInviteClaim = XINVITES_ENABLED
  ? lazy(() => import('../chat/XInviteClaim').then((m) => ({ default: m.XInviteClaim })))
  : null;
// Room settings › Who can enter (RB, 6 Dec 2026): token gates are bWalletX only, so a store bundle has no picker.
const RoomGatePicker = TOKEN_ROOMS_ENABLED
  ? lazy(() => import('../chat/RoomGatePicker').then((m) => ({ default: m.RoomGatePicker })))
  : null;
// Room passes: buying one, and an owner's price, are bWalletX only (storeBuild.ts ROOM_PASS_SALES_ENABLED).
const RoomPassSheet = ROOM_PASS_SALES_ENABLED ? lazy(() => import('../chat/RoomPassSheet')) : null;
const RoomPassPicker = ROOM_PASS_SALES_ENABLED
  ? lazy(() => import('../chat/RoomPassPicker').then((m) => ({ default: m.RoomPassPicker })))
  : null;
const NewSpaceSheet = BSPACES_ENABLED
  ? lazy(() => import('../spaces/NewSpaceSheet').then((m) => ({ default: m.NewSpaceSheet })))
  : null;
import {
  amountLabel,
  roomHoldLine,
  buildTokenRoomList,
  holdingFromLookup,
  holdingsFromRooms,
  holdLine,
  whoCanEnterLine,
  parseGateRefusal,
  parseInvitee,
  lookupForRoom,
  parseLookup,
  parseTokenKey,
  personalOfRoom,
  type GateRefusal,
  type Holding,
  type TokenGate,
  type TokenRoomEntry,
  type TokenRoomLookup,
} from '../chat/tokenRooms';
import {
  NO_AUTO_PAY,
  chargeUnit,
  costLine,
  loadPrefs,
  mustPay,
  needsConfirm,
  payForMessage,
  countSpendOnce,
  reserveSpend,
  sendRefused,
  sendUnclear,
  sameUnit,
  savePrefs,
  spentThisSession,
  totalRaw,
  type MessageSpend,
  type SpendCharge,
} from '../chat/roomSpend';
import { provenNotSent } from '../../services/notSent';
import { formatRaw, toRawAmount } from '../chat/tokenRooms';
import { addToInviteList, inviteLine, inviteState, loadInviteList } from '../chat/invites';
import { knownPersonal, rememberPersonal, tickerLabel } from '../names/personalToken';
import { retryPersonalRoom } from '../names/claimPersonal';
import { indexingMessage, indexingRetryDelay, isOwnTokenKey } from '../chat/roomIndexing';
import { openTokenRoom, PROVE_WAIT_MS } from '../chat/roomOpen';
import { withTimeout } from '../withTimeout';
import { listOwnTokens } from '../tokens/indexFund';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { useSnackbar } from '../../hooks/useSnackbar';
import { getErrorMessage } from '../../utils/tools';
import { asMenuItem, TAB_TAP } from './tabs';
import { NativeChatMount } from '../nativeChat/NativeChatMount';
import { ChatTabs, SegmentRow, SegmentTitle } from '../feed/ChatSegments';
import { useChatDisplayName } from '../feed/chatDisplayName';
import {
  avatarHue,
  latestCursor,
  listTimeLabel,
  isBotMessage,
  isEphemeral,
  mergeMessages,
  settleEphemeral,
  normHandle,
  oldestCursor,
  previewText,
  roomActivity,
  dmPeer,
  roomTitle,
  threadItems,
  timeLabel,
  visibleMessages,
  type ChatMessage,
  type ChatRoom,
} from '../chat/messages';
import {
  claimCheck,
  loadSeen,
  markSeen,
  parseBounties,
  payoutBlocked,
  preparePayout,
  type Payout,
  rewardLabel,
  saveSeen,
  showPay,
  sortBounties,
  transferLabel,
  unseenForMe,
  type Bounty,
} from '../chat/bounties';
import { PullToRefresh } from '../ui/PullToRefresh';
import { DmsPage, type DmConversationProps } from '../chat/DmsPage';
import { UserSafetyButton } from '../ugc/UserSafety';
import { setBlocked, syncBlocks } from '../ugc/blocks';
import { blockedHandles, onUgcChange } from '../ugc/ugc';
import {
  browseList,
  byActivity,
  isOpenRoom,
  isStaff,
  isTextOnlyRoom,
  openInfo,
  parsePublicRooms,
  withoutBlocked,
  type PublicRoom,
} from '../chat/openRooms';
import { memberRooms } from '../chat/memberRooms';
import { oneRowPerRoom } from '../chat/roomRows';
import PendingDocBanner from '../chat/PendingDocBanner';
import StoreSignNotice from '../chat/StoreSignNotice';
import RoomEventLine from '../chat/RoomEventLine';
import { useRoomDocCards } from '../chat/useRoomDocCards';
import { MessageMenu, NewRoomSheet, OpenRoomSheet } from '../chat/OpenRoomSheets';
import type { SavedGate } from '../chat/RoomGatePicker';
import {
  agentOwnerOf,
  isPaidRoom,
  parsePassView,
  passNeededOf,
  passNotice,
  type PassNeeded,
  type PassView,
} from '../chat/roomPass';
import { useRoomCard } from '../chat/roomCard';
import { RoomSettingsSheet } from '../chat/RoomSettingsSheet';
import { WelcomeCard } from '../chat/WelcomeCard';
import { RoomIndexCard } from '../chat/RoomIndexCard';
import { AGREEMENT_DRAFT, dismissWelcome, shouldShowWelcome } from '../chat/roomWelcome';
import { celebrateSend } from '../../components/sent/sent';
import { ErrorActions } from '../errors/ErrorActions';
import { LIST_TYPES, THREAD_TYPES, useLive, useLiveHealth, useLiveTyping } from '../chat/live';
import { useRoomFeed } from '../chat/roomFeed';
import { useMarketAllowed } from '../region/useRegion';
import { BPulse } from '../../components/BPulse';

/**
 * Chat › Chatrooms: open rooms (no token, every build) + token rooms (docs/TOKEN-ROOMS.md); 1:1 DMs + contacts live in the DMs
 * segment (chat/DmsPage.tsx, owner reversal of the earlier no-DMs rule). The list is one room per
 * BSV-21 token / 1Sat collection this wallet holds at or above the room minimum — buy a token
 * and its room appears; sell it and the room goes.
 * Rooms list → conversation → back, all inside this tab; the conversation covers the bottom bar.
 * Talks to bitcoinchat.online's API with a session the wallet gets by signing
 * bChat's wallet-login challenge (../chat/api.ts). Live updates by polling
 * (4s in an open conversation, 30s on the list) until realtime lands in v2.
 */
const GOLD = 'var(--bw-accent-hi)';
/** How long a room's first paint waits on its local message cache before asking bChat. */
const THREAD_CACHE_WAIT_MS = 2_000;
const BG = '#010101';
const PANEL = '#121316';
const LINE = '#1f2127';
const MUTED = '#8a8f98';
const LIST_POLL_MS = 30_000;
const THREAD_POLL_MS = 4_000;
/** While the live stream is healthy (chat/live.ts) the polls are only a safety net. */
const THREAD_LIVE_MS = 60_000;
const LIST_LIVE_MS = 300_000;
const ELLIPSIS = 'overflow-hidden text-ellipsis whitespace-nowrap';

const useOnline = () => {
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  return online;
};

/** Runs `fn` every `ms` while the page is visible. */
const usePoll = (fn: () => void, ms: number, enabled: boolean) => {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!enabled) return;
    const tick = () => document.visibilityState === 'visible' && ref.current();
    const id = window.setInterval(tick, ms);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [ms, enabled]);
};

/** A room's own picture (metadata.icon, https only), e.g. the bWallet Help Desk's (owner, 6 Oct 2026). */
const roomIcon = (room: ChatRoom): string | null => {
  const icon = (room.metadata as { icon?: unknown } | null | undefined)?.icon;
  if (typeof icon === 'string' && /^https:\/\//.test(icon)) return icon;
  // A token-gated room shows its token's on-chain icon, never the generic gold avatar (owner, 25 Oct 2026).
  return gateIconUrl(roomTokenGate(room.metadata));
};
/** Official rooms (metadata.open.official) show how to ask $b. */
const isOfficialRoom = (room: ChatRoom) =>
  Boolean((room.metadata as { open?: { official?: boolean } } | null | undefined)?.open?.official);

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ───────────────────────────── Conversation ─────────────────────────────

/** Copy this room's link (https://web.bwalletx.com/chat/<room>); the share sheet only where copying isn't allowed. */
const RoomLinkButton = ({ url, title }: { url: string; title: string }) => {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2_000);
    return () => window.clearTimeout(t);
  }, [copied]);
  const copy = async () => {
    const r = await copyLink(url);
    if (r === 'copied') {
      haptic('light');
      return setCopied(true);
    }
    await shareLink({ title, text: title, url });
  };
  return (
    <button
      onClick={() => void copy()}
      className="p-2 rounded-full active:opacity-60"
      aria-label={copied ? 'Room link copied' : 'Copy room link'}
      title={copied ? 'Link copied' : 'Copy link'}
    >
      {copied ? <Check size={19} color={GOLD} /> : <Link2 size={19} color={GOLD} />}
    </button>
  );
};

const Conversation = ({
  client,
  room,
  me,
  online,
  onBack,
  onAuthLost,
  entry,
  onLocked,
  onPassNeeded,
  onInvite,
  onXInvites = null,
  onBans,
  onBounties,
  onMarket,
  peer = null,
  openRoom = null,
  hidden,
  onMessageMenu = null,
  bell = true,
  autoJoinSpace = false,
  initialDraft = '',
  onChannel = null,
  shareUrl = null,
}: {
  client: BchatClient;
  room: ChatRoom;
  me: string;
  online: boolean;
  onBack: () => void;
  onAuthLost: () => void;
  entry: TokenRoomEntry | null;
  /** The server refused: you no longer hold enough (or never did). */
  onLocked: (refusal: GateRefusal) => void;
  /** A room that charges, and my pass has ended or I never had one (chat/roomPass.ts). `renew`: still in, wants more. */
  onPassNeeded: (door: PassNeeded, renew?: boolean) => void;
  onInvite: (() => void) | null;
  /** Room host (bit-sign says can manage): the X Invites sheet. Null hides the button. */
  onXInvites?: (() => void) | null;
  /** Room admin: the ban list. */
  onBans: (() => void) | null;
  /** Token rooms: Buy / sell this token (its Market page). */
  onMarket?: (() => void) | null;
  /** Null hides the Bounties button (1:1 DMs). */
  onBounties: (() => void) | null;
  /** A 1:1's other person: shows Report / Block (Apple 1.2). */
  peer?: string | null;
  /** Open rooms (no token): the info button, and read-only once closed. */
  openRoom?: { closed: boolean; visibility: 'public' | 'invite'; onInfo: () => void } | null;
  /** Message ids removed by a moderator in this session. */
  hidden?: ReadonlySet<string>;
  /** Long-press a message: report / block / delete. */
  onMessageMenu?: ((m: ChatMessage) => void) | null;
  /** Push bell (All / Mentions / Off). Off for DMs, which always notify. */
  bell?: boolean;
  /** Opened from the Lounge card's Join: go straight into the room's always-open Space. */
  autoJoinSpace?: boolean;
  /** Text already in the composer when the room opens (a token channel post's "Discuss"; chat/ChannelScreen.tsx). */
  initialDraft?: string;
  /** A holders room: open its token's channel. The header's "Channel" chip shows only once bit-sign has one. */
  onChannel?: ((ticker: string) => void) | null;
  /** The room's own address (chat/roomUrl.ts roomShareUrl): the header's Copy link. Null for private rooms and DMs. */
  shareUrl?: string | null;
}) => {
  const bountyBadge = useBountyBadge(client, room.ticker, me);
  // Business agent (bit-sign lib/business-agent.ts): the shop button for its customers and the host's setup.
  const hasBusiness = useBusinessPresence(
    client,
    room.ticker,
    String((room as { created_by_handle?: unknown }).created_by_handle ?? '') === me,
  );
  const [bizOpen, setBizOpen] = useState(false);
  const title = entryTitle(entry, room) ?? roomTitle(room, me);
  // The token this room's "List on 1Sat" card is about: its token row's, or the gate its owner chose.
  const indexToken = roomBsv21Token(entry?.holding, room.metadata);
  // Where LiveBanner's Go live goes (the header's button row).
  const [liveSlot, setLiveSlot] = useState<HTMLSpanElement | null>(null);
  useBackClose(true, onBack);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // Admin-only events (event_payload.audience === 'admins') are for the room admin / issuer only.
  const viewerIsAdmin = !!onBans || String((room as { created_by_handle?: unknown }).created_by_handle ?? '') === me;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [hasMore, setHasMore] = useState<boolean | null>(null);
  // Set when bit-sign floored this reader's history (since_join room; chat/history.ts).
  const [hiddenBefore, setHiddenBefore] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // A DM opened with a prefilled reply (Airdrops › Reply, segmentNav.requestDm), or a channel post's Discuss.
  const [draft, setDraft] = useState(() => initialDraft || takeDmDraft(peer));
  const channelsApi = useMemo(() => channelsApiFor(client), [client]);
  // Facebook / WhatsApp parity (chat/social.ts): reply quote, reaction bar, typing, mentions.
  const [replyTo, setReplyTo] = useState<ReplyRef | null>(null);
  const [acting, setActing] = useState<ChatMessage | null>(null);
  /** Hold (or swipe right) on a message: quote it and open the keyboard, no extra Reply tap. */
  const startReply = (m: ChatMessage) => {
    setReplyTo(replyRefFor(m));
    setActing(null);
    requestAnimationFrame(() => composer.current?.focus());
  };
  /** Inline edit of one of your own messages: the bubble becomes a text box (Save / Cancel). */
  const [editing, setEditing] = useState<{ id: string; text: string; busy?: boolean } | null>(null);
  const [commissionDraft, setCommissionDraft] = useState<{ assignee: string | null; draft: string } | null>(null);
  const [polledTyping, setTyping] = useState<string[]>([]);
  // Live (chat/live.ts): typing arrives over the stream and the typing GET poll stops.
  const liveOn = useLiveHealth() === 'live';
  const liveTyping = useLiveTyping(room.ticker, me, liveOn);
  const typing = liveOn ? liveTyping : polledTyping;
  const lastTypingPing = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const prependAnchor = useRef<number | null>(null);
  const localSeq = useRef(0);

  // Priced token rooms (chat/roomSpend.ts): what a message costs me, asked of bit-sign on open.
  // Store builds never open token rooms (ROOMS), so this never runs there.
  const { apiContext } = useServiceContext();
  // Token room issuer: prove the issuer key in the background (once per room per session).
  useEffect(() => {
    if (!entry || !me) return;
    void claimIssuerAdmin(room.ticker, me, claimDepsFor(client, apiContext));
  }, [entry, me, room.ticker, client, apiContext]);
  const [charge, setCharge] = useState<SpendCharge | null>(null);
  /** The room's issuer address, from the room lookup: a message charge may only pay this (or burn). */
  const [issuerAddress, setIssuerAddress] = useState<string | null>(null);
  const [confirmSend, setConfirmSend] = useState<{ text: string; existing?: ChatMessage; keepDraft?: boolean } | null>(
    null,
  );
  /** A payment already made for an optimistic message: a retry reuses it (bit-sign is idempotent per txid). */
  const paidFor = useRef(new Map<string, MessageSpend>());
  const entryKey = entry?.key ?? null;
  const entryTicker = entry?.room?.ticker ?? null;
  const loadCharge = useCallback(() => {
    if (!ROOMS || !entryKey) return;
    void client
      .tokenRoom(entryKey)
      .then(parseLookup)
      // Another room on the same token may be the one looked up: never pay its charge here.
      .then((l) => lookupForRoom(l, entryTicker))
      .then((l) => {
        setCharge(l?.spendCharge ?? null);
        setIssuerAddress(l?.issuer?.address ?? null);
      })
      .catch(() => {});
  }, [client, entryKey, entryTicker]);
  useEffect(loadCharge, [loadCharge]);
  const chargeDec = (c: SpendCharge) => (c.charges.every((x) => x.unit === 'sats') ? 0 : (entry?.gate.dec ?? 0));

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ChatApiError && e.status === 401) return onAuthLost();
      const refusal = e instanceof ChatApiError && e.status === 403 ? parseGateRefusal(e.data) : null;
      if (refusal) return onLocked(refusal);
      const door = passNeededOf(e, room.ticker);
      if (door) return onPassNeeded(door);
      setError(errText(e));
    },
    [onAuthLost, onLocked, onPassNeeded, room.ticker],
  );
  // A room that charges (chat/roomPass.ts): when my time runs out, and which accounts are agents.
  const paidRoom = isPaidRoom(room.metadata);
  const [passView, setPassView] = useState<PassView | null>(null);
  useEffect(() => {
    if (!paidRoom) return setPassView(null);
    let live = true;
    void client
      .roomPass(room.ticker)
      .then((v) => live && setPassView(parsePassView(v)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [client, room.ticker, paidRoom]);
  const passLine = passNotice(passView, Date.now());

  // Instant open (chat/threadCache.ts): show the cached tail at once, then fetch only what is newer.
  // latestPage only when nothing is cached for this room and identity.
  useEffect(() => {
    let live = true;
    const show = (cached: ChatMessage[]) => {
      setMessages(mergeMessages([], visibleMessages(cached, viewerIsAdmin)));
      setHasMore(true);
      setLoading(false);
      const cursor = latestCursor(cached);
      if (!cursor) return;
      client
        .since(room.ticker, cursor)
        .then((fresh) => {
          if (!live) return;
          writeThread(me, room.ticker, fresh);
          const shown = visibleMessages(fresh, viewerIsAdmin);
          if (shown.length) setMessages((cur) => mergeMessages(cur, shown, { dropOrphanEdits: true }));
          setError('');
          void client.markRead(room.ticker).catch(() => {});
        })
        .catch((e) => live && fail(e));
    };
    const fetchLatest = () => {
      setLoading(true);
      client
        .latestPage(room.ticker)
        .then((p) => {
          if (!live) return;
          writeThread(me, room.ticker, p.messages);
          setMessages(mergeMessages([], visibleMessages(p.messages, viewerIsAdmin)));
          setHasMore(p.hasMore);
          setHiddenBefore(p.hiddenBefore ?? null);
          setError('');
          void client.markRead(room.ticker).catch(() => {});
        })
        .catch((e) => live && fail(e))
        .finally(() => live && setLoading(false));
    };
    const peek = peekThread(me, room.ticker);
    if (peek) show(peek);
    else
      // The thread cache is IndexedDB: if it doesn't answer quickly, fetch from bChat rather than wait on it.
      void withTimeout(readThread(me, room.ticker), THREAD_CACHE_WAIT_MS, 'Thread cache')
        .catch(() => null)
        .then((cached) => {
          if (!live) return;
          if (cached) show(cached);
          else fetchLatest();
        });
    return () => {
      live = false;
    };
  }, [client, room.ticker, fail, viewerIsAdmin, me]);

  const poll = useCallback(() => {
    const cursor = latestCursor(messages);
    if (!cursor || !online) return;
    client
      .since(room.ticker, cursor)
      .then((fresh) => {
        if (fresh.length) writeThread(me, room.ticker, fresh);
        const shown = visibleMessages(fresh, viewerIsAdmin);
        if (!shown.length) return;
        setMessages((cur) => mergeMessages(cur, shown, { dropOrphanEdits: true }));
        void client.markRead(room.ticker).catch(() => {});
      })
      .catch(() => {});
    if (!liveOn) void client.whoIsTyping(room.ticker).then(setTyping);
  }, [client, room.ticker, messages, online, viewerIsAdmin, me, liveOn]);
  // Hidden (phone pager peek / display:none): no polling; the list catches up when shown.
  const offScreen = useInPeek();
  // A message event for this room re-reads it through `since`; the poll drops to 60 s while live.
  const threadMs = useLive(poll, THREAD_POLL_MS, {
    liveMs: THREAD_LIVE_MS,
    types: THREAD_TYPES,
    room: room.ticker,
    enabled: !loading && !offScreen,
  });
  usePoll(poll, threadMs, !loading && !offScreen);
  // Realtime inserts for this room (chat/roomFeed.ts): messages and join/leave events re-read now.
  useRoomFeed(room.id, poll, !loading && !offScreen);
  // "I'm typing": at most every 3 s while the draft changes (bit-sign keeps it 6 s).
  const pingTyping = (text: string) => {
    if (!text.trim() || /^\/b(\s|$)/i.test(text.trim()) || Date.now() - lastTypingPing.current < 3_000) return;
    lastTypingPing.current = Date.now();
    void client.typing(room.ticker).catch(() => {});
  };
  // The server appends a new version and returns it; merging replaces the old bubble in place
  // (its supersedes_id), marked "edited". Same text → nothing to do.
  const saveEdit = () => {
    if (!editing || editing.busy) return;
    const text = editing.text.trim();
    const original = messages.find((x) => x.id === editing.id);
    if (!text || !original || text === (original.body || '').trim()) {
      setEditing(null);
      return;
    }
    setEditing({ ...editing, busy: true });
    client
      .editMessage(room.ticker, editing.id, text)
      .then((saved) => {
        // Dated as the original (it is placed there anyway): the edit's own created_at is
        // "now" and would move the `since` cursor past messages the poll has not fetched yet.
        setMessages((cur) => mergeMessages(cur, [{ ...saved, created_at: original.created_at }]));
        setEditing(null);
      })
      .catch((e) => {
        setEditing((cur) => (cur ? { ...cur, busy: false } : cur));
        fail(e);
      });
  };
  const react = (m: ChatMessage, emoji: string) => {
    const mineNow = (reactions.get(m.id) ?? []).some((r) => r.emoji === emoji && r.handles.includes(normHandle(me)));
    setMessages((cur) => cur.concat(optimisticReaction(m.id, emoji, me, mineNow)));
    client.react(room.ticker, m.id, emoji).catch((e) => {
      setMessages((cur) =>
        cur.filter(
          (x) =>
            !(x.pending && x.event_type === 'reaction' && (x.event_payload as { target?: string })?.target === m.id),
        ),
      );
      fail(e);
    });
  };
  const shareB = (m: ChatMessage) => {
    client
      .shareBAnswer(room.ticker, m.id)
      .then((saved) =>
        setMessages((cur) =>
          mergeMessages(
            cur.map((x) => (x.id === m.id ? { ...x, event_payload: { ...(x.event_payload ?? {}), shared: true } } : x)),
            saved ? [saved] : [],
          ),
        ),
      )
      .catch(fail);
  };

  const loadOlder = useCallback(() => {
    const before = oldestCursor(messages);
    if (!before || !hasMore || loadingOlder) return;
    setLoadingOlder(true);
    prependAnchor.current = scroller.current ? scroller.current.scrollHeight - scroller.current.scrollTop : null;
    client
      .page(room.ticker, { before })
      .then((p) => {
        setMessages((cur) => mergeMessages(cur, visibleMessages(p.messages, viewerIsAdmin)));
        setHasMore(p.hasMore);
      })
      .catch(fail)
      .finally(() => setLoadingOlder(false));
  }, [client, room.ticker, messages, hasMore, loadingOlder, fail, viewerIsAdmin]);

  // Keep position when older messages are prepended; otherwise follow the bottom.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (prependAnchor.current !== null) {
      el.scrollTop = el.scrollHeight - prependAnchor.current;
      prependAnchor.current = null;
    } else if (stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, typing.length]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 120) loadOlder();
  };

  /** `keepDraft`: a picked GIF goes out on its own and leaves what you were typing. */
  const send = (text: string, existing?: ChatMessage, keepDraft = false) => {
    const body = text.trim();
    if (!body) return;
    // /commission opens the composer (chat/CommissionCard.tsx); it is never posted as a message.
    const commission = existing ? null : parseCommissionCommand(body);
    if (commission) {
      setCommissionDraft(commission);
      setDraft('');
      return;
    }
    const prior = existing?.localId ? paidFor.current.get(existing.localId) : undefined;
    if (
      !prior &&
      mustPay(charge) &&
      entryKey &&
      needsConfirm(charge, loadPrefs(entryKey), spentThisSession(entryKey, chargeUnit(charge)))
    ) {
      setConfirmSend({ text: body, existing, keepDraft });
      return;
    }
    post(body, existing, prior ? null : mustPay(charge) ? charge : null, keepDraft);
  };

  const post = (body: string, existing: ChatMessage | undefined, pay: SpendCharge | null, keepDraft = false) => {
    const localId = existing?.localId ?? `l${Date.now()}-${++localSeq.current}`;
    const quoting = existing ? replyOf(existing) : replyTo;
    const optimistic: ChatMessage = {
      id: `local:${localId}`,
      localId,
      author_handle: me,
      kind: 'text',
      body,
      created_at: new Date().toISOString(),
      pending: true,
      ...(quoting ? { event_payload: { reply_to: quoting } } : {}),
    };
    stickToBottom.current = true;
    setMessages((cur) => cur.filter((m) => m.localId !== localId).concat(optimistic));
    if (!existing) {
      if (!keepDraft) setDraft('');
      setReplyTo(null);
    }
    // Counted now, in the same turn as send()'s check, so the next message sees it even while this one is on its way.
    const release = pay && entryKey && !paidFor.current.has(localId) ? reserveSpend(entryKey, pay) : undefined;
    const go = async () => {
      let spend = paidFor.current.get(localId);
      if (!spend && pay && entryKey) {
        const p = await payForMessage(apiContext, {
          ticker: room.ticker,
          handle: me,
          text: body,
          charge: pay,
          issuerAddress,
        }).catch((e: unknown) => {
          release?.(provenNotSent({ by: 'unsigned' }));
          throw e;
        });
        spend = { beef: p.beef, rule: pay.rule, txid: p.txid, charge: pay, counted: true, release };
        paidFor.current.set(localId, spend);
      }
      const saved = await client.send(room.ticker, body, spend && { beef: spend.beef, rule: spend.rule }, quoting);
      // Spent now: bit-sign broadcast it and stored the message. A retry reuses the payment (pay is null then), so the
      // count goes by the payment, once (b-Aware 927).
      if (spend && entryKey) countSpendOnce(entryKey, spend);
      return saved;
    };
    go()
      .then((saved) => {
        paidFor.current.delete(localId);
        if (saved) writeThread(me, room.ticker, [saved]);
        // A private bot reply (lounge-bot) settles in place of the never-stored command.
        // Any other unstored reply (/b help, Lounge commands) never matches the optimistic copy: drop it.
        setMessages((cur) => {
          if (saved && isEphemeral(saved)) return settleEphemeral(cur, localId, saved);
          const rest =
            saved && normHandle(saved.author_handle ?? '') !== normHandle(me)
              ? cur.filter((m) => m.localId !== localId)
              : cur;
          return saved ? mergeMessages(rest, [saved]) : rest;
        });
      })
      .catch((e) => {
        setMessages((cur) => cur.map((m) => (m.localId === localId ? { ...m, failed: true } : m)));
        // Priced room: needs payment (402) or the price changed (409). Say so; refresh the price.
        if (e instanceof ChatApiError && (e.status === 402 || e.status === 409)) {
          // Refused: release the signed tx; the next send re-signs. Its amount comes off the session total only once it is
          // certain nothing went out.
          const signed = paidFor.current.get(localId);
          paidFor.current.delete(localId);
          if (signed) void sendRefused(apiContext, signed, e);
          setError(e.message);
          loadCharge();
        } else {
          // Any other failure may come after bit-sign broadcast it: it stays counted, even if a retry is then refused.
          const signed = paidFor.current.get(localId);
          if (signed && entryKey) sendUnclear(entryKey, signed, e);
          if (!(e instanceof ChatApiError) && pay) setError(errText(e));
        }
        if (e instanceof ChatApiError && e.status === 401) onAuthLost();
        const refusal = e instanceof ChatApiError && e.status === 403 ? parseGateRefusal(e.data) : null;
        if (refusal) onLocked(refusal);
        const door = passNeededOf(e, room.ticker);
        if (door) onPassNeeded(door);
        else if (paidRoom && e instanceof ChatApiError && (e.status === 403 || e.status === 429)) setError(e.message);
      });
  };

  // Blocked people's messages are hidden here (ugc/ugc.ts, synced with bit-sign's
  // bchat_user_blocks); re-filter when the block list changes.
  const [blockTick, setBlockTick] = useState(0);
  useEffect(() => onUgcChange(() => setBlockTick((n) => n + 1)), []);
  // Each person's warm bubble shade (chat/bubbleShades.ts, same palette as bChatX rooms): home shade from the
  // handle, spread across the palette in order of first appearance so two people in a room rarely share. $b is out.
  const roomShades = useMemo(
    () => assignShades(messages.map((m) => m.author_handle).filter((h): h is string => !!h && normHandle(h) !== 'b')),
    [messages],
  );
  // Each signable document is one card, its state from the seal record (chat/useRoomDocCards.tsx). Document signing
  // is Agreements (BUREAU_ENABLED): a store build renders neither the cards nor the banner.
  const docCards = useRoomDocCards(client, room.ticker, messages, me, BUREAU_ENABLED);
  const roomDocs = docCards.docs;
  // $b's own replies: an outlined dark card ringed in gold, never a second yellow bubble beside yours.
  const isB = (m: { author_handle?: string | null }) => normHandle(m.author_handle ?? '') === 'b';
  const shadeOf = (h: string | null | undefined): BubbleShade =>
    roomShades.get((h || '').replace(/^\$/, '').toLowerCase()) ?? shadeFor(h);
  const items = useMemo(() => {
    const shown = withoutBlocked(messages, new Set(blockedHandles())).filter((m) => !isReactionEvent(m));
    return threadItems(hidden?.size ? shown.filter((m) => !hidden.has(m.id)) : shown, me);
  }, [messages, me, hidden, blockTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const reactions = useMemo(() => reactionsByMessage(messages), [messages]);
  const orderStatus = useMemo(() => orderStatuses(messages), [messages]);
  const direct = false;
  const members = room.party_count ?? entry?.members ?? 0;
  // Bubble avatars (chat/avatars.ts) and "$b is thinking…" under /b questions not yet answered.
  useAvatars(client, [peer, ...messages.map((m) => m.author_handle)]);
  const waitingForB = pendingBQuestions(messages);
  const mq = mentionQuery(draft);
  const mentions = mq === null ? [] : mentionSuggestions(messages, mq, me);
  const composer = useRef<HTMLTextAreaElement>(null);
  const [drafting, setDrafting] = useState(false);
  const draftable = canAskBDraft(room, !!entry) && !isOfficialRoom(room);
  // A connected game's theme dresses its room (chat/roomLook.ts). Never the Help Desk, official rooms or store builds.
  const look = useRoomLook(room.ticker, !STORE_BUILD && !isLounge(room.ticker) && !isOfficialRoom(room), room.metadata);
  // Dark looks only: a light look keeps the dark room (above), so its art would fade into the wrong colour.
  const backdrop = look?.mode === 'dark' ? roomListBackdrop(look) : null;
  const emoji = look ? roomEmoji(room.metadata) : null;
  // A room's own bubble colours and accent (chat/roomTheme.ts; $TERRORNODE red/pink). Null: the default look.
  const bubbles = roomBubbles(room.ticker);
  const askB = () => {
    setDraft((d) => (/^\/b(\s|$)/i.test(d) ? d : `/b ${d}`));
    requestAnimationFrame(() => composer.current?.focus());
  };
  // An end-to-end encrypted conversation (bChatX E2EE DMs): links get no card fetch (chat/linkify.ts).
  const encrypted = useMemo(() => roomIsEncrypted(room, messages), [room, messages]);
  // "+" › Call: a DM rings the other person (bPhone, by their $handle's identity key); a room joins or starts its
  // Space through the room's LiveBanner, which says which of the two this person can do.
  const [spaceCall, setSpaceCall] = useState<'join' | 'start' | null>(null);
  const [spaceSignal, setSpaceSignal] = useState(0);
  const textOnly = isTextOnlyRoom(room);
  const callKind = useMemo<CallKind>(
    () => (peer ? { kind: 'dm', peer } : spaceCall ? { kind: spaceCall } : null),
    [peer, spaceCall],
  );
  const startCall = async (): Promise<string | void> => {
    if (!peer) {
      setSpaceSignal((n) => n + 1);
      return;
    }
    if (!callsReady()) return 'Calls are still starting. Try again in a moment.';
    try {
      void dial(await resolveCallee((u, i) => fetch(u, i), `$${peer}`));
    } catch (e) {
      return e instanceof Error ? e.message : `Could not call $${peer}`;
    }
  };
  // b's welcome in a new room (chat/roomWelcome.ts, as on bchatx.com). "Just chat" hides it for this room.
  const [welcomeHidden, setWelcomeHidden] = useState(false);
  const welcome =
    !welcomeHidden &&
    !loading &&
    !error &&
    shouldShowWelcome({
      ticker: room.ticker,
      empty: messages.length === 0,
      dm: !!peer,
      special: isLounge(room.ticker) || isOfficialRoom(room),
    });

  // Phone layout: Chat stays mounted off to the side (phone/pager.tsx); the open room hides with it (offScreen).
  // Sits between TopNav (3.5rem) and the tab bar (3.75rem) so both stay usable; sheets (z-[150]) still clear it.
  return createPortal(
    <div
      className="bw-room-view fixed z-[110] flex flex-col"
      style={{
        display: offScreen ? 'none' : undefined,
        // Wide web layout (wide/wide.css) sets these so the room opens beside the room list.
        left: 'var(--ww-conv-left, 0px)',
        right: 'var(--ww-conv-right, 0px)',
        top: 'calc(var(--wallet-inset-top, 0px) + var(--ww-conv-top, 3.5rem))',
        bottom: 'calc(env(safe-area-inset-bottom) + var(--dock-h, 3.75rem) + var(--ww-conv-bottom, 0px))',
        // A room with its own look wears it over the user's app theme (owner, 25 Oct 2026: the $TERRORNODE room
        // came out green from the phone's frog theme). The accent variable is set for the whole room, so every
        // GOLD in it (buttons, links, badges) is the room's. A light look keeps the dark room so messages still read.
        background: look?.mode === 'dark' ? look.bg : BG,
        ...(look ? ({ '--bw-accent-hi': look.accentHi, '--bw-accent': look.accent } as CSSProperties) : {}),
        ...(bubbles ? ({ '--bw-accent-hi': bubbles.accent, '--bw-accent': bubbles.accent } as CSSProperties) : {}),
      }}
    >
      {/* The connected game's room: a short balance card on top (chat/SiteRoomViews.tsx; only for that room).
          Store builds never (like SiteRoomChip in App.tsx). */}
      {!STORE_BUILD && <SiteRoomBalance ticker={room.ticker} />}
      <div
        // Two rows (owner, 17 Oct 2026): back, picture, name and details on the first; the room's buttons on the
        // second. On one row the buttons squeezed the name and details into a one-word column.
        className="bw-room-head flex flex-wrap items-center gap-x-3 gap-y-1 px-2 pb-2 shrink-0"
        data-room-look={look ? look.host : undefined}
        style={
          look
            ? ({
                paddingTop: 8,
                minHeight: look.artData ? 96 : undefined,
                background: roomHeaderBackground(look),
                borderBottom: `2px solid ${look.accent}`,
                // The header's buttons use the accent (GOLD reads this variable).
                '--bw-accent-hi': bubbles?.accent ?? look.accentHi,
              } as CSSProperties)
            : {
                paddingTop: 8,
                background: 'linear-gradient(180deg, #16140c 0%, #0b0b0b 100%)',
                borderBottom: `1px solid ${LINE}`,
              }
        }
      >
        <button onClick={onBack} className="p-2 rounded-full active:opacity-60" aria-label="Back">
          <ArrowLeft size={22} color={GOLD} />
        </button>
        <Avatar
          title={title}
          size={38}
          roomKey={entry?.key}
          src={roomIcon(room)}
          fallback={look?.logoData}
          issuer={peer}
          place="full"
        />
        <div className="flex-1 min-w-0">
          <div
            className={`text-[15px] font-semibold ${look ? '' : 'text-white'} ${ELLIPSIS}`}
            style={look ? { color: look.text } : undefined}
          >
            {title}
            {emoji && (
              <span className="ml-1.5" aria-hidden>
                {emoji}
              </span>
            )}
          </div>
          {look && (
            <div className={`text-[11px] ${ELLIPSIS}`} style={{ color: look.text, opacity: 0.85 }}>
              {look.name} look · from {look.host}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-2 text-[11px] min-w-0">
            <span
              className={`shrink-0 max-w-full ${ELLIPSIS}`}
              style={{ color: look ? look.text : MUTED, opacity: look ? 0.85 : undefined }}
            >
              {!online
                ? 'waiting for network…'
                : entry
                  ? roomHoldLine(members, entry.holding.amountRaw, entry.gate)
                  : openRoom
                    ? `${members} member${members === 1 ? '' : 's'} · ${openRoom.visibility === 'public' ? 'Public' : 'Invite only'}${openRoom.closed ? ' · Closed' : ''}`
                    : `${members} member${members === 1 ? '' : 's'} · $${room.ticker}`}
            </span>
            {entry && entry.key.startsWith('bsv21:') && <IssuerBadge tokenId={entry.holding.id} compact />}
          </div>
          <LinkedTokenChip metadata={room.metadata} color={look?.text} />
          {entry && onChannel && (
            <ChannelChip api={channelsApi} ticker={room.ticker} onOpen={onChannel} color={look?.text} />
          )}
        </div>
        <div className="bw-room-tools flex basis-full items-center justify-end gap-1">
          {/* LiveBanner puts Go live here, so Start a Space doesn't cost its own row. */}
          <span ref={setLiveSlot} className="bw-golive-slot mr-auto flex items-center" />
          {peer && <UserSafetyButton client={client} handle={peer} onBlocked={onBack} />}
          {bell && <RoomBell ticker={room.ticker} />}
          {shareUrl && <RoomLinkButton url={shareUrl} title={title} />}
          {openRoom && (
            <button onClick={openRoom.onInfo} className="p-2 rounded-full active:opacity-60" aria-label="Room info">
              <Info size={20} color={GOLD} />
            </button>
          )}
          {MARKET_ENABLED && onMarket && (
            <button
              onClick={onMarket}
              className="p-2 rounded-full active:opacity-60"
              aria-label="Buy or sell this token"
            >
              <ShoppingCart size={19} color={GOLD} />
            </button>
          )}
          {onBans && (
            <button onClick={onBans} className="p-2 rounded-full active:opacity-60" aria-label="Room settings">
              {/* Gold for the room's issuer (known once set-up was offered), so they can find their controls. */}
              <Settings
                size={18}
                color={['done', 'later'].includes(roomSetupState(room.ticker) ?? '') ? GOLD : MUTED}
              />
            </button>
          )}
          {hasBusiness && (
            <button
              onClick={() => setBizOpen(true)}
              className="p-2 rounded-full active:opacity-60"
              aria-label="Business agent and orders"
            >
              <Store size={19} color={GOLD} />
            </button>
          )}
          {onBounties && (
            <button onClick={onBounties} className="relative p-2 rounded-full active:opacity-60" aria-label="Bounties">
              <Trophy size={20} color={GOLD} />
              {bountyBadge > 0 && (
                <span
                  className="absolute top-1 right-1 min-w-[16px] h-4 px-1 rounded-full text-[10px] font-bold flex items-center justify-center"
                  style={{ background: '#F97066', color: '#fff' }}
                >
                  {bountyBadge}
                </span>
              )}
            </button>
          )}
          {room.created_by_handle && room.created_by_handle !== me && (
            <TipButton
              compact
              to={{ name: `$${room.created_by_handle}`, paymail: `$${room.created_by_handle}` }}
              context={{ kind: 'room', room: room.ticker }}
            />
          )}
          {onXInvites && (
            <button
              onClick={onXInvites}
              className="bw-room-invites px-2.5 py-1 rounded-full text-xs font-semibold active:opacity-60"
              style={{ border: `1px solid ${GOLD}`, color: GOLD }}
            >
              Invites
            </button>
          )}
          {onInvite && (
            <button onClick={onInvite} className="p-2 rounded-full active:opacity-60" aria-label="Invite">
              <UserPlus size={20} color={GOLD} />
            </button>
          )}
        </div>
      </div>

      {passLine && (
        <div
          className="flex items-center gap-3 px-4 py-1.5 shrink-0 text-[13px] text-white"
          style={{ background: PANEL, borderBottom: `1px solid ${LINE}` }}
          role="status"
        >
          <span className="flex-1">{passLine}</span>
          {ROOM_PASS_SALES_ENABLED && passView?.canBuy && (
            <button
              type="button"
              onClick={() => onPassNeeded({ ticker: room.ticker, name: room.name, text: passLine }, true)}
              className="min-h-11 px-3 font-bold"
              style={{ color: GOLD }}
            >
              {passView.you?.as === 'grace' ? 'Get a pass' : 'Add more time'}
            </button>
          )}
        </div>
      )}
      {/* Game rooms (TERRORNODE): the compact live player (chat/GameRoomPlayer.tsx). Capped height, so the message bar
          stays on screen. Not in store builds (TOKENBLASTER_ENABLED), like the Play TERRORNODE action. */}
      {TOKENBLASTER_ENABLED && <GameRoomPlayer client={client} ticker={room.ticker} signedIn={!!client.current} />}
      {/* Spaces: Live now / Join, or Start for the issuer or admin. bWalletX: any room; store: open rooms (free Spaces). */}
      {/* In the wide layout the Space banner sits in the room details column instead. */}
      {!WIDE_ON && !paidRoom && !textOnly && (BSPACES_ENABLED || roomSpacesAllowed(room)) && (
        <LiveBanner
          client={client}
          ctx={apiContext}
          ticker={room.ticker}
          roomName={title}
          me={me}
          createdBy={room.created_by_handle}
          gated={!!entry}
          spaceOpen={roomSpaceOpen(room)}
          autoOpen={autoJoinSpace}
          openSignal={spaceSignal}
          onCallable={setSpaceCall}
          slot={liveSlot}
        />
      )}
      {WIDE_ON && (
        <RoomDetails
          title={title}
          kind={
            peer
              ? 'Direct message'
              : entry
                ? TOKEN_ROOMS_ENABLED
                  ? 'Token room'
                  : 'Room'
                : openRoom
                  ? `${openRoom.visibility === 'public' ? 'Public' : 'Invite-only'} room${openRoom.closed ? ' · closed' : ''}`
                  : `Room · $${room.ticker}`
          }
          members={members}
          voices={[
            ...new Set(
              messages
                .map((m) => m.author_handle)
                .filter((h): h is string => !!h)
                .reverse(),
            ),
          ].slice(0, 24)}
          gate={
            entry
              ? {
                  symbol: entry.gate.key.startsWith('coll:') ? entry.gate.symbol : `$${entry.gate.symbol}`,
                  min: amountLabel(entry.gate.minRaw, entry.gate),
                  hold: amountLabel(entry.holding.amountRaw, entry.gate),
                }
              : null
          }
          space={
            !paidRoom && !textOnly && (BSPACES_ENABLED || roomSpacesAllowed(room)) ? (
              <LiveBanner
                client={client}
                ctx={apiContext}
                ticker={room.ticker}
                roomName={title}
                me={me}
                createdBy={room.created_by_handle}
                gated={!!entry}
                spaceOpen={roomSpaceOpen(room)}
                autoOpen={autoJoinSpace}
                openSignal={spaceSignal}
                onCallable={setSpaceCall}
              />
            ) : null
          }
          actions={null}
        />
      )}
      {BUREAU_ENABLED && !peer && (
        <PendingDocBanner room={room} me={me} client={client} inChat={(id) => roomDocs.byId.has(id)} />
      )}
      {!BUREAU_ENABLED && !peer && <StoreSignNotice room={room} />}
      {/* Not listed by 1Sat yet: the indexing card, pinned above the messages until it is (chat/RoomIndexCard.tsx).
          INDEXING_ENABLED literal, so a store bundle drops it. */}
      {INDEXING_ENABLED && ROOMS && !peer && indexToken && (
        <RoomIndexCard client={client} roomTicker={room.ticker} tokenId={indexToken.id} symbol={indexToken.symbol} />
      )}
      <div
        ref={scroller}
        onScroll={onScroll}
        className="bw-room-list flex-1 overflow-y-auto px-3 py-2"
        data-room-look={look ? look.host : undefined}
        style={{
          background: look
            ? look.mode === 'dark'
              ? look.bg
              : BG
            : 'radial-gradient(120% 60% at 50% 0%, #15130b 0%, #050505 60%)',
          isolation: backdrop ? 'isolate' : undefined,
        }}
      >
        {/* The room's art behind the messages (chat/roomLook.ts roomListBackdrop): fitted to the list's width at 3:1,
            faded into the room's background. Sticky with no height, so it stays at the top while messages scroll
            over it and never moves them. */}
        {backdrop && (
          <div
            aria-hidden
            className="bw-room-art pointer-events-none sticky top-0 h-0 -mx-3 -mt-2"
            style={{ zIndex: -1 }}
          >
            <div className="absolute inset-x-0 top-0" style={{ aspectRatio: '3 / 1', background: backdrop }} />
          </div>
        )}
        {loadingOlder && (
          <div className="text-center text-[11px] py-2" style={{ color: MUTED }}>
            Loading earlier messages…
          </div>
        )}
        {showHistoryNote(hiddenBefore) && hasMore !== true && (
          <div className="text-center text-[11px] py-2" style={{ color: MUTED }}>
            {HISTORY_HIDDEN_NOTE}
          </div>
        )}
        {hasMore === false && messages.length > 0 && (
          <div className="text-center text-[11px] py-2" style={{ color: MUTED }}>
            Beginning of conversation
          </div>
        )}
        {loading && (
          <div className="flex justify-center pt-10">
            <BPulse size={20} />
          </div>
        )}
        {!loading && error && (
          <div className="text-center text-xs pt-10 text-[#F97066]">
            {error}
            <div>
              <button onClick={onBack} className="mt-3 underline" style={{ color: GOLD }}>
                Back to chats
              </button>
            </div>
          </div>
        )}
        {welcome && (
          <WelcomeCard
            onInvite={onInvite}
            onAgreement={
              draftable
                ? () => {
                    setDraft(AGREEMENT_DRAFT);
                    requestAnimationFrame(() => composer.current?.focus());
                  }
                : null
            }
            onInfo={openRoom?.onInfo ?? null}
            onDismiss={() => {
              dismissWelcome(room.ticker);
              setWelcomeHidden(true);
            }}
          />
        )}
        {!welcome && !loading && !error && messages.length === 0 && (
          <div className="text-center text-xs pt-16" style={{ color: MUTED }}>
            No messages yet. Start the first scene.
          </div>
        )}
        {items.map((it) =>
          it.type === 'day' ? (
            <div key={it.key} className="flex justify-center my-3">
              <span
                className="bw-room-day text-[11px] px-3 py-1 rounded-full"
                style={{ background: '#1a1a1a', color: '#c9c3ad' }}
              >
                {it.label}
              </span>
            </div>
          ) : isBotMessage(it.message) ? (
            <div key={it.key} className="flex justify-start my-2">
              <div
                className="text-[13px] px-3 py-2 rounded-2xl max-w-[85%]"
                style={{ background: '#0c2433', color: '#e6f4ff', border: '1px solid #1d4d6b' }}
              >
                <div className="flex items-center gap-1.5 text-[11px] mb-1" style={{ color: '#8fcdf5' }}>
                  <span className="font-semibold">{String(it.message.event_payload?.name || 'Help Desk bot')}</span>
                  <span className="text-[9px] font-bold px-1 rounded" style={{ background: '#1f6d9c', color: '#fff' }}>
                    BOT
                  </span>
                  {isEphemeral(it.message) && <span>· hidden from others in the room</span>}
                </div>
                <div className="whitespace-pre-line break-words">{it.message.body}</div>
              </div>
            </div>
          ) : orderCardInfo(it.message) ? (
            <OrderCard
              key={it.key}
              info={orderCardInfo(it.message)!}
              status={orderStatus.get(orderCardInfo(it.message)!.orderId) ?? 'proposed'}
              client={client}
              ticker={room.ticker}
              me={me}
              onChanged={poll}
            />
          ) : commissionCardNo(it.message) && me ? (
            <CommissionCard
              key={it.key}
              no={commissionCardNo(it.message)!}
              ticker={room.ticker}
              me={me}
              client={client}
              ctx={apiContext}
              onChanged={poll}
            />
          ) : bDraftInfo(it.message) ? (
            <BDraftCard
              key={it.key}
              message={it.message}
              client={client}
              ticker={room.ticker}
              me={me}
              onChanged={poll}
            />
          ) : it.message.kind === 'event' ? (
            <RoomEventLine
              key={it.key}
              message={it.message}
              card={docCards.cardFor(it.message)}
              cardIds={docCards.cardIds}
              hasCards={docCards.hasCards}
            />
          ) : (
            <Fragment key={it.key}>
              <div
                className={`flex items-end gap-2 ${it.mine ? 'justify-end' : 'justify-start'} ${it.firstOfGroup ? 'mt-2' : 'mt-[3px]'}`}
              >
                {/* Avatars on other people's messages, on the first of a run; a spacer keeps the run aligned. */}
                {!it.mine &&
                  (it.firstOfGroup ? (
                    <Avatar
                      title={it.message.author_handle || '?'}
                      size={28}
                      src={avatarFor(it.message.author_handle)}
                      // The room's agent wears the game's logo when it has no picture of its own (chat/roomLook.ts).
                      fallback={look && isBusinessAgentMessage(it.message) ? look.logoData : undefined}
                    />
                  ) : (
                    <div className="shrink-0" style={{ width: 28 }} />
                  ))}
                <div
                  {...(!it.message.pending && !isEphemeral(it.message) && editing?.id !== it.message.id
                    ? messageGestures({
                        onTap: () => setActing(it.message),
                        onHold: isPrivateB(it.message) ? null : () => startReply(it.message),
                        onSwipeLeft: onMessageMenu && !isPrivateB(it.message) ? () => onMessageMenu(it.message) : null,
                        onSwipeRight: isPrivateB(it.message) ? null : () => startReply(it.message),
                        label: `Message from ${it.mine ? 'you' : `$${it.message.author_handle || 'someone'}`}. Tap for reactions, hold to reply, swipe left to report or block`,
                      })
                    : {})}
                  className={`bw-chat-bubble${it.mine ? ' is-mine' : ''}${!it.mine && isB(it.message) ? ' is-b' : ''}${!it.mine && !isB(it.message) && !bubbles ? (isBusinessAgentMessage(it.message) ? ' is-agent' : ' is-shaded') : ''} max-w-[80%] px-3 py-[7px] text-[15px] leading-snug select-none`}
                  style={{
                    ...(it.mine || bubbles
                      ? {}
                      : (shadeVars(
                          isBusinessAgentMessage(it.message) ? AGENT_ACCOUNT_SHADE : shadeOf(it.message.author_handle),
                        ) as CSSProperties)),
                    borderRadius: 18,
                    borderBottomRightRadius: it.mine ? 6 : 18,
                    borderBottomLeftRadius: it.mine ? 18 : 6,
                    // Owner, 28 Oct 2026: never black bubbles on black. Others get a lifted surface in their own warm
                    // shade; $b an outlined dark card ringed in gold; agents a neutral warm grey (themes.css).
                    background: bubbles
                      ? it.mine
                        ? bubbles.mineBg
                        : bubbles.theirsBg
                      : it.mine
                        ? 'linear-gradient(160deg, var(--bw-accent-hi) 0%, #E9B21A 100%)'
                        : isB(it.message)
                          ? 'linear-gradient(180deg, #221D13 0%, #1A1610 100%)'
                          : isBusinessAgentMessage(it.message)
                            ? 'linear-gradient(180deg, #2C2926 0%, #24221F 100%)'
                            : 'linear-gradient(180deg, color-mix(in srgb, var(--bw-shade-tint) 14%, #282522) 0%, color-mix(in srgb, var(--bw-shade-tint) 10%, #211F1D) 100%)',
                    color: bubbles
                      ? it.mine
                        ? bubbles.mineText
                        : bubbles.theirsText
                      : it.mine
                        ? '#1a1300'
                        : isB(it.message)
                          ? '#F6EFE0'
                          : '#f2f2f2',
                    border: it.mine
                      ? 'none'
                      : bubbles
                        ? `1px solid ${bubbles.theirsBorder}`
                        : isB(it.message)
                          ? `1.5px solid ${GOLD}`
                          : isBusinessAgentMessage(it.message)
                            ? '1px solid rgba(214, 200, 180, 0.16)'
                            : '1px solid color-mix(in srgb, var(--bw-shade-tint) 20%, rgba(255, 255, 255, 0.06))',
                    boxShadow:
                      !it.mine && !bubbles && isB(it.message)
                        ? '0 0 16px -6px color-mix(in srgb, var(--bw-accent-hi) 50%, transparent)'
                        : undefined,
                    opacity: it.message.pending && !it.message.failed ? 0.75 : 1,
                  }}
                >
                  {!it.mine && !direct && it.firstOfGroup && it.message.author_handle && (
                    <div
                      className={`text-[12px] font-semibold mb-[2px] flex items-center gap-1.5${bubbles ? '' : ' bw-shade-name'}`}
                      style={bubbles ? { color: `hsl(${avatarHue(it.message.author_handle)} 70% 72%)` } : undefined}
                    >
                      ${it.message.author_handle}
                      <AgentMark owner={agentOwnerOf(it.message, passView?.agents)} />
                      {normHandle(it.message.author_handle) !== 'b' && (
                        <TipButton
                          compact
                          to={{ name: `$${it.message.author_handle}`, paymail: `$${it.message.author_handle}` }}
                          context={{ kind: 'room', room: room.ticker, message: it.message.id }}
                        />
                      )}
                    </div>
                  )}
                  {isBusinessAgentMessage(it.message) && (
                    <div className="mb-[3px]">
                      <AiLabel look={look} />
                    </div>
                  )}
                  {replyOf(it.message) && (
                    <ReplyQuote
                      reply={replyOf(it.message)!}
                      mine={it.mine}
                      shade={bubbles ? undefined : shadeOf(replyOf(it.message)!.author)}
                    />
                  )}
                  {(it.message.event_payload as { shared_by?: string } | null)?.shared_by && (
                    <div className="text-[11px] mb-[2px]" style={{ color: it.mine ? '#5c4800' : MUTED }}>
                      Shared by ${(it.message.event_payload as { shared_by?: string }).shared_by}
                    </div>
                  )}
                  {editing?.id === it.message.id ? (
                    <div className="flex flex-col gap-2 min-w-[220px]">
                      <textarea
                        autoFocus
                        value={editing.text}
                        onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            saveEdit();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setEditing(null);
                          }
                        }}
                        maxLength={4000}
                        rows={Math.min(6, Math.max(2, editing.text.split('\n').length))}
                        aria-label="Edit message"
                        className="w-full resize-none rounded-xl px-3 py-2 text-[15px] outline-none"
                        style={{ background: 'rgba(0,0,0,0.18)', color: 'inherit' }}
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setEditing(null)}
                          className="rounded-full px-3 py-1 text-[13px] font-semibold"
                          style={{ background: 'rgba(0,0,0,0.15)' }}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={saveEdit}
                          disabled={!editing.text.trim() || editing.busy}
                          className="rounded-full px-3 py-1 text-[13px] font-semibold disabled:opacity-50"
                          style={{ background: '#1a1300', color: GOLD }}
                        >
                          {editing.busy ? 'Saving…' : 'Save'}
                        </button>
                      </div>
                    </div>
                  ) : mediaPayload(it.message) ? (
                    <>
                      {docCards.cardFor(it.message) ?? (
                        <RoomMediaBubble client={client} ticker={room.ticker} message={it.message} />
                      )}
                      {it.message.body && mediaPayload(it.message)?.filename !== it.message.body && (
                        <MessageText body={it.message.body} mine={it.mine} me={me} />
                      )}
                    </>
                  ) : (
                    <MessageBody
                      body={it.message.body || ''}
                      mine={it.mine}
                      me={me}
                      encrypted={encrypted}
                      client={client}
                    />
                  )}
                  {isPrivateB(it.message) && (
                    <div
                      className="text-[11px] mt-1 flex items-center gap-2"
                      style={{ color: it.mine ? '#5c4800' : MUTED }}
                    >
                      <Lock size={11} /> Only you can see this
                      {normHandle(it.message.author_handle ?? '') === 'b' &&
                        !isEphemeral(it.message) &&
                        !isShared(it.message) && (
                          <button
                            type="button"
                            onClick={() => shareB(it.message)}
                            className="font-semibold underline"
                            style={{ color: GOLD }}
                          >
                            Share to room
                          </button>
                        )}
                      {isShared(it.message) && <span>· shared</span>}
                    </div>
                  )}
                  <span
                    className="text-[10px] ml-2 float-right mt-[6px]"
                    style={{ color: it.mine ? '#5c4800' : MUTED }}
                  >
                    {it.message.edited ? (
                      <span
                        title={
                          it.message.edited_at ? `Edited ${new Date(it.message.edited_at).toLocaleString()}` : 'Edited'
                        }
                      >
                        edited ·{' '}
                      </span>
                    ) : (
                      ''
                    )}
                    {it.message.failed ? (
                      <button
                        className="underline text-[#b42318]"
                        onClick={() => send(it.message.body || '', it.message)}
                      >
                        failed · retry
                      </button>
                    ) : it.message.pending ? (
                      'sending…'
                    ) : (
                      timeLabel(it.message.created_at)
                    )}
                  </span>
                </div>
              </div>
              {reactions.has(it.message.id) && (
                <ReactionChips
                  list={reactions.get(it.message.id)!}
                  me={me}
                  mine={it.mine}
                  onToggle={(e) => react(it.message, e)}
                />
              )}
              {waitingForB.has(it.message.id) && (
                <div className="flex items-end gap-2 justify-start mt-2" aria-live="polite">
                  <Avatar title="b" size={28} src={B_AVATAR} />
                  <div
                    className="px-3 py-[7px] text-[14px] italic"
                    style={{
                      borderRadius: 18,
                      borderBottomLeftRadius: 6,
                      background: PANEL,
                      color: MUTED,
                      border: `1px solid ${LINE}`,
                    }}
                  >
                    $b is thinking…
                  </div>
                </div>
              )}
            </Fragment>
          ),
        )}
      </div>

      {drafting && (
        <BDraftSheet client={client} ticker={room.ticker} onClose={() => setDrafting(false)} onPosted={poll} />
      )}
      {commissionDraft && (
        <CommissionComposer
          ticker={room.ticker}
          client={client}
          initial={commissionDraft}
          onClose={() => setCommissionDraft(null)}
          onPosted={poll}
        />
      )}
      {bizOpen && <BusinessSheet client={client} ticker={room.ticker} me={me} onClose={() => setBizOpen(false)} />}
      {openRoom?.closed ? (
        <div
          className="px-4 pt-3 text-center text-xs shrink-0"
          style={{
            paddingBottom: 12,
            background: '#0b0b0b',
            color: MUTED,
            borderTop: `1px solid ${LINE}`,
          }}
        >
          This room is closed. You can read it, but no one can post.
        </div>
      ) : (
        <>
          {isOfficialRoom(room) && (
            <div
              className="px-4 pt-2 text-[12px] shrink-0"
              style={{ background: '#0b0b0b', color: MUTED, borderTop: `1px solid ${LINE}` }}
            >
              {/* Two lines (owner, 6 Oct 2026). */}
              <div>
                Questions? Tap the gold <b style={{ color: GOLD }}>b</b> and ask $b, the {APP_NAME} assistant.
              </div>
              <div>Just /b shows what it can do.</div>
            </div>
          )}
          <TypingRow label={typingLabel(typing)} />
          {replyTo && <ReplyPreview reply={replyTo} onCancel={() => setReplyTo(null)} />}
          {mentions.length > 0 && (
            <MentionPicker
              handles={mentions}
              avatar={(h) => <Avatar title={h} size={22} src={avatarFor(h)} />}
              onPick={(h) => {
                setDraft((d) => applyMention(d, h));
                requestAnimationFrame(() => composer.current?.focus());
              }}
            />
          )}
          {/* $b is public (owner, 28 Oct 2026): say so where someone else would see it, and offer /b. */}
          {showPublicBHint(draft, members) && (
            <div
              className="px-4 pt-1 text-[12px] shrink-0 flex items-center gap-2"
              style={{ color: MUTED, background: '#0b0b0b' }}
            >
              <span className="min-w-0">{PUBLIC_B_HINT} ·</span>
              <button
                type="button"
                onClick={() => {
                  setDraft((d) => toPrivateB(d));
                  requestAnimationFrame(() => composer.current?.focus());
                }}
                className="shrink-0 font-semibold"
                style={{ color: GOLD }}
              >
                {PRIVATE_B_ACTION}
              </button>
            </div>
          )}
          {mustPay(charge) && (
            <div className="px-4 pt-1 text-[11px] shrink-0" style={{ color: MUTED, background: '#0b0b0b' }}>
              {costLine(charge, entry?.gate.symbol ?? '', chargeDec(charge))}
            </div>
          )}
          <ComposerBar
            client={client}
            ticker={room.ticker}
            draft={draft}
            setDraft={setDraft}
            onDraftInput={pingTyping}
            onSend={(text) => send(text)}
            onSendGif={(url) => send(url, undefined, true)}
            inputRef={composer}
            online={online}
            // Photos, files and voice notes are free; hidden in rooms that charge per message.
            uploads={!mustPay(charge) && !textOnly}
            enterSends={!isNative}
            onUploaded={poll}
            call={callKind}
            onCall={startCall}
            draftable={draftable}
            onDraft={() => setDrafting(true)}
            onAskB={askB}
            askBLabel={`Ask $b, the ${APP_NAME} assistant`}
          />
        </>
      )}
      {acting && (
        <ReactionBar
          preview={acting.body || ''}
          onReact={
            isPrivateB(acting) || isEphemeral(acting) || textOnly
              ? null
              : (e) => {
                  react(acting, e);
                  setActing(null);
                }
          }
          onReply={isPrivateB(acting) ? null : () => startReply(acting)}
          onCopy={
            acting.body
              ? () => {
                  const text = acting.body || '';
                  setActing(null);
                  void copyLink(text).then((r) => r === 'copied' && haptic('light'));
                }
              : null
          }
          onShare={
            isPrivateB(acting) &&
            normHandle(acting.author_handle ?? '') === 'b' &&
            !isEphemeral(acting) &&
            !isShared(acting)
              ? () => {
                  shareB(acting);
                  setActing(null);
                }
              : null
          }
          onEdit={
            !textOnly &&
            normHandle(acting.author_handle ?? '') === normHandle(me) &&
            acting.kind === 'text' &&
            !acting.pending &&
            !acting.failed &&
            !isPrivateB(acting) &&
            !isEphemeral(acting)
              ? () => {
                  setEditing({ id: acting.id, text: acting.body || '' });
                  setActing(null);
                }
              : null
          }
          onMore={
            onMessageMenu && !isPrivateB(acting)
              ? () => {
                  const m = acting;
                  setActing(null);
                  onMessageMenu(m);
                }
              : null
          }
          onClose={() => setActing(null)}
        />
      )}
      {confirmSend && mustPay(charge) && entryKey && (
        <PayToPostSheet
          // A price change to another coin while the sheet is open starts it over (no limit typed for the old coin).
          key={JSON.stringify(chargeUnit(charge))}
          roomKey={entryKey}
          charge={charge}
          symbol={entry?.gate.symbol ?? ''}
          dec={chargeDec(charge)}
          onCancel={() => setConfirmSend(null)}
          onPay={() => {
            const c = confirmSend;
            setConfirmSend(null);
            post(c.text, c.existing, charge, c.keepDraft);
          }}
        />
      )}
    </div>,
    document.body,
  );
};

// ───────────────────────────── Sheets ─────────────────────────────

/** "This message costs 5 $X, burned" — with a per-room "don't ask again under N" and a session cap. */
const PayToPostSheet = ({
  roomKey,
  charge,
  symbol,
  dec,
  onPay,
  onCancel,
}: {
  roomKey: string;
  charge: SpendCharge;
  symbol: string;
  dec: number;
  onPay: () => void;
  onCancel: () => void;
}) => {
  const prefs = loadPrefs(roomKey);
  const unit = dec === 0 && charge.charges.every((x) => x.unit === 'sats') ? 'sats' : `$${symbol}`;
  // The coin this message is paid in. A limit saved in another coin (or before coins were saved) is not shown or
  // reused: the box starts unticked at this message's cost. Mixed coins can't have a limit at all.
  const coin = chargeUnit(charge);
  const kept = sameUnit(coin, prefs.unit);
  const [auto, setAuto] = useState(kept && !!prefs.autoUnderRaw);
  const [under, setUnder] = useState(
    formatRaw(kept && prefs.autoUnderRaw ? prefs.autoUnderRaw : totalRaw(charge).toString(), dec),
  );
  const [cap, setCap] = useState(kept && prefs.sessionCapRaw ? formatRaw(prefs.sessionCapRaw, dec) : '');
  const [err, setErr] = useState('');
  const pay = () => {
    if (auto && coin) {
      const u = toRawAmount(under, dec);
      const c = cap.trim() ? toRawAmount(cap, dec) : '';
      if (!u || c === null) return setErr('Enter positive amounts');
      savePrefs(roomKey, { autoUnderRaw: u, sessionCapRaw: c, unit: coin });
    } else savePrefs(roomKey, NO_AUTO_PAY);
    onPay();
  };
  const spent = spentThisSession(roomKey, coin);
  return (
    <Sheet title="Pay to post" onClose={onCancel}>
      <p className="text-sm text-white mb-2">{costLine(charge, symbol, dec)}.</p>
      <p className="text-xs mb-3" style={{ color: MUTED }}>
        The payment and your message go in one transaction. Spent here this session: {formatRaw(spent.toString(), dec)}{' '}
        {unit}.
      </p>
      {coin && (
        <label className="flex items-center gap-2 text-xs mb-2" style={{ color: MUTED }}>
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
          Don't ask again in this room for messages up to
        </label>
      )}
      {auto && coin && (
        <div className="flex flex-col gap-2 mb-3">
          <input
            value={under}
            onChange={(e) => setUnder(e.target.value)}
            inputMode="decimal"
            aria-label={`Up to (${unit})`}
            className="rounded-xl px-3 py-2 text-sm text-white outline-none"
            style={{ background: PANEL, border: `1px solid ${LINE}` }}
          />
          <input
            value={cap}
            onChange={(e) => setCap(e.target.value)}
            inputMode="decimal"
            placeholder={`Ask again after spending this much this session (${unit}, optional)`}
            className="rounded-xl px-3 py-2 text-sm text-white outline-none"
            style={{ background: PANEL, border: `1px solid ${LINE}` }}
          />
        </div>
      )}
      {err && (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs mb-2" style={{ color: '#f87171' }}>
            {err}
          </p>
          <ErrorActions message={String(err)} />
        </div>
      )}
      <div className="flex gap-2 pb-4">
        <button onClick={onCancel} className="flex-1 rounded-2xl py-3 text-white" style={{ background: PANEL }}>
          Cancel
        </button>
        <button
          onClick={pay}
          className="flex-1 rounded-2xl py-3 font-bold"
          style={{ background: GOLD, color: '#1a1300' }}
        >
          Pay and send
        </button>
      </div>
    </Sheet>
  );
};

const Sheet = ({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) => {
  useBackClose(true, onClose);
  // Portal to body + z above BottomMenu (z-[100]): sheets must also clear the room view (z-[110]).
  return createPortal(
    <div className="fixed inset-0 z-[150] flex items-end" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div
        className="w-full rounded-t-3xl px-5 pt-4"
        style={{
          background: '#0e0e0e',
          borderTop: `1px solid ${LINE}`,
          paddingBottom: 'calc(env(safe-area-inset-bottom) + 20px)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-3">
          <span className="text-white font-semibold">{title}</span>
          <button onClick={onClose} aria-label="Close" className="p-1">
            <X size={20} color={MUTED} />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
};

/** A room you can't enter: "Hold 1 $FILM to join" + Buy in Market. */
const LockedRoom = ({
  gate,
  heldRaw,
  members,
  onBuy,
  onClose,
}: {
  gate: TokenGate;
  heldRaw: string | null;
  members: number | null;
  /** Null when the Exchange is off for this visitor (store build or the UK gate). */
  onBuy: (() => void) | null;
  onClose: () => void;
}) => (
  <Sheet title={gate.key.startsWith('coll:') ? gate.symbol : `$${gate.symbol} room`} onClose={onClose}>
    <div className="flex flex-col items-center text-center gap-2 pb-2">
      <div
        className="h-14 w-14 rounded-2xl flex items-center justify-center"
        style={{ background: '#1a1408', border: '1px solid #3a2f0c' }}
      >
        <Lock size={24} color={GOLD} />
      </div>
      <p className="text-base font-bold text-white">{holdLine(gate)}</p>
      <p className="text-xs" style={{ color: MUTED }}>
        {members !== null ? `${members} holder${members === 1 ? '' : 's'} in this room. ` : ''}
        {heldRaw && heldRaw !== '0'
          ? `You hold ${amountLabel(heldRaw, gate)}.`
          : 'Holding the token is your membership.'}
      </p>
      {MARKET_ENABLED && ROOMS && onBuy && (
        <button
          onClick={onBuy}
          className="mt-2 w-full rounded-2xl py-3 font-bold flex items-center justify-center gap-2"
          style={{ background: GOLD, color: '#1a1300' }}
        >
          <ShoppingCart size={16} /> Buy in Market
        </button>
      )}
    </div>
  </Sheet>
);

/** An agent account, and who runs it, beside its name. Nothing for a person. */
const AgentMark = ({ owner }: { owner: string | null }) =>
  owner ? (
    <span
      className="shrink-0 rounded-full px-2 text-[11px] font-bold"
      style={{ border: '1px solid currentColor' }}
      title={`Agent, run by $${owner}`}
    >
      agent · ${owner}
    </span>
  ) : null;

/**
 * Invite to a token room (owner, 8 Oct 2026). Two ways, both behind token rooms (tokenRoomsEnabled):
 *
 * 1. A link. "Copy room page" is the permanent /r/<ticker> page (entry rule, real price, "Buy 1 $X
 *    and enter"); the invite panel makes an ephemeral /i/<code> with expiry and max uses, and lists
 *    yours with their uses and Revoke. Opening either without the token shows the room's existing
 *    get-entry screen; with it, the room.
 * 2. Send the entry token. The recipient box is the Send screen's own NameInput ($handle, paymail,
 *    OpNS or address, with the same address-poisoning warning); Next opens the wallet's existing
 *    BSV-21 send view (SendBsv21View) already filled, whose confirm screen does the send. After a
 *    send, it offers to share the room link with them too.
 */
const InviteSheet = ({
  client,
  ticker,
  roomName,
  entry,
  onClose,
}: {
  client: BchatClient;
  ticker: string;
  roomName: string;
  entry: TokenRoomEntry;
  onClose: () => void;
}) => {
  const { apiContext } = useServiceContext();
  const { theme } = useTheme();
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState(() => formatRaw(entry.gate.minRaw, entry.gate.dec));
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [short, setShort] = useState(false);
  const [sending, setSending] = useState<{
    token: { isConfirmed: boolean; info: Bsv21Balance };
    amountInput: string;
  } | null>(null);
  const [sentTo, setSentTo] = useState('');
  const [note, setNote] = useState('');
  const symbol = entry.gate.symbol;

  const roomPage = async () => {
    const page = parsePage(await client.roomPage(ticker).catch(() => null));
    return page?.url || '';
  };
  const copyRoomPage = async () => {
    const url = await roomPage();
    if (!url) return setNote('The room page isn’t available yet.');
    setNote((await copyLink(url)) === 'copied' ? 'Room link copied.' : url);
  };
  const shareRoom = async () => {
    // An invite link if the server has them on, else the permanent room page.
    const inv = parseSpaceInvite(
      await client.createRoomInvite(ticker, { expires_in: DEFAULT_EXPIRY }).catch(() => null),
    );
    const url = inv?.url || (await roomPage());
    if (!url) return setNote('The room link isn’t available yet.');
    const r = await shareLink({ title: roomName, text: `Join ${roomName}`, url });
    if (r === 'copied') setNote('Room link copied.');
    if (r === 'failed') setNote(url);
  };
  const createInvite = useCallback(
    (opts: { expires_in: string; max_uses?: number }) => client.createRoomInvite(ticker, opts),
    [client, ticker],
  );
  const listInvites = useCallback(() => client.roomInvites(ticker), [client, ticker]);
  const revokeInvite = useCallback((code: string) => client.revokeRoomInvite(ticker, code), [client, ticker]);

  const next = async () => {
    setError('');
    setShort(false);
    if (!to) return setError('Enter a $handle, paymail or address, and confirm the name.');
    const raw = toRawAmount(amount, entry.gate.dec);
    if (!raw || raw === '0') return setError('Enter an amount.');
    setBusy('Checking balance…');
    try {
      const balances = await heldBsv21Balances(apiContext);
      const id = (entry.holding.id || '').toLowerCase().replace('.', '_');
      const info = balances.find((b) => (b.id || '').toLowerCase().replace('.', '_') === id);
      const held = info ? info.all.confirmed : 0n;
      if (!info || held < BigInt(raw)) return setShort(true);
      setSending({ token: { isConfirmed: true, info }, amountInput: amount });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  };

  if (sending) {
    return createPortal(
      <div className="fixed inset-0 z-[160] flex" style={{ background: theme.color.global.walletBackground }}>
        <SendBsv21View
          token={sending.token}
          prefill={{ address: to, amountInput: sending.amountInput }}
          onBack={(sentAtomic) => {
            setSending(null);
            if (sentAtomic && sentAtomic > 0n) setSentTo(to);
          }}
        />
      </div>,
      document.body,
    );
  }

  return (
    <Sheet title="Invite to this room" onClose={onClose}>
      <div className="max-h-[75vh] overflow-y-auto pb-2">
        {sentTo ? (
          <div className="rounded-2xl p-4 mb-4" style={{ background: PANEL, border: `1px solid ${GOLD}` }}>
            <p className="text-sm text-white font-semibold">Sent. Share the room link with them too?</p>
            <div className="flex gap-2 mt-3">
              <button
                onClick={() => void shareRoom()}
                className="flex-1 rounded-2xl py-2.5 font-bold flex items-center justify-center gap-2"
                style={{ background: GOLD, color: '#1a1300' }}
              >
                <Share2 size={15} /> Share link
              </button>
              <button
                onClick={() => setSentTo('')}
                className="flex-1 rounded-2xl py-2.5 font-bold text-white"
                style={{ background: PANEL, border: `1px solid ${LINE}` }}
              >
                Done
              </button>
            </div>
          </div>
        ) : null}

        <div className="text-[11px] font-semibold uppercase tracking-wide mb-2" style={{ color: MUTED }}>
          Room link
        </div>
        <p className="text-xs mb-3" style={{ color: MUTED }}>
          Anyone with the link can see the room and buy {amountLabel(entry.gate.minRaw, entry.gate)} to enter.
        </p>
        <div className="flex gap-2 mb-4">
          <button
            onClick={() => void copyRoomPage()}
            className="flex-1 rounded-2xl py-2.5 font-semibold flex items-center justify-center gap-2"
            style={{ border: `1px solid ${GOLD}`, color: GOLD }}
          >
            <Copy size={15} /> Copy link
          </button>
          <button
            onClick={() => void shareRoom()}
            className="flex-1 rounded-2xl py-2.5 font-semibold flex items-center justify-center gap-2"
            style={{ border: `1px solid ${GOLD}`, color: GOLD }}
          >
            <Share2 size={15} /> Share
          </button>
        </div>
        <InviteLinksPanel
          create={createInvite}
          list={listInvites}
          revoke={revokeInvite}
          title={roomName}
          onNote={setNote}
        />

        <div className="text-[11px] font-semibold uppercase tracking-wide mt-6 mb-2" style={{ color: MUTED }}>
          Send token to
        </div>
        <NameInput
          theme={theme}
          asset="token"
          value={to}
          onChange={setTo}
          placeholder={`$name (${APP_NAME}), paymail or address`}
        />
        <div
          className="mt-2 flex items-center gap-2 rounded-2xl px-3"
          style={{ background: PANEL, border: `1px solid ${LINE}` }}
        >
          <input
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
            inputMode="decimal"
            className="flex-1 bg-transparent py-3 text-white outline-none"
            aria-label="Amount"
          />
          <span className="text-sm font-semibold" style={{ color: GOLD }}>
            ${symbol}
          </span>
        </div>
        {short ? (
          <div className="mt-3">
            <p className="text-sm text-[#F97066]">You don’t hold enough ${symbol}.</p>
            <div className="mt-2 flex gap-2">
              <BuyTokenButton kind={entry.holding.kind === 'coll' ? 'coll' : 'bsv21'} id={entry.holding.id} />
            </div>
          </div>
        ) : null}
        <button
          onClick={() => void next()}
          disabled={!!busy || !to}
          className="w-full mt-3 rounded-2xl py-3 font-bold disabled:opacity-50"
          style={{ background: GOLD, color: '#1a1300' }}
        >
          {busy || 'Next'}
        </button>
        {error && (
          <div className="flex flex-col gap-1.5">
            <p className="text-xs text-[#F97066] mt-2">{error}</p>
            <ErrorActions message={String(error)} />
          </div>
        )}
        {note && (
          <button
            onClick={() => setNote('')}
            className="mt-3 w-full text-left text-xs break-all"
            style={{ color: MUTED }}
          >
            {note}
          </button>
        )}
      </div>
    </Sheet>
  );
};

/**
 * Room admin: ban a $handle or an address. Membership = holds the token AND not banned; the
 * server enforces it on every read/post, so a banned holder is out on their next request.
 */
const BansSheet = ({
  client,
  ticker,
  paid = false,
  onClose,
}: {
  client: BchatClient;
  ticker: string;
  paid?: boolean;
  onClose: () => void;
}) => {
  const [bans, setBans] = useState<{ handle: string | null; address: string | null }[] | null>(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    client
      .bans(ticker)
      .then(setBans)
      .catch((e) => setError(errText(e)));
  }, [client, ticker]);
  useEffect(load, [load]);
  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      setInput('');
      load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const who = parseInvitee(input);
  return (
    <Sheet title="Banned from this room" onClose={onClose}>
      <p className="text-xs mb-3" style={{ color: MUTED }}>
        A banned handle or address can't read or post here, even {paid ? 'with a pass' : 'holding the token'}.
      </p>
      <div
        className="flex items-center gap-2 rounded-2xl px-3"
        style={{ background: PANEL, border: `1px solid ${LINE}` }}
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={`$name (${APP_NAME}) or address`}
          autoCapitalize="none"
          autoCorrect="off"
          className="flex-1 bg-transparent py-3 text-white outline-none"
        />
      </div>
      <button
        onClick={() => who && act(() => client.ban(ticker, 'address' in who ? who.address : `$${who.handle}`))}
        disabled={busy || !who}
        className="w-full mt-3 rounded-2xl py-3 font-bold disabled:opacity-50"
        style={{ background: GOLD, color: '#1a1300' }}
      >
        Ban
      </button>
      <ul className="mt-3 flex flex-col gap-2">
        {bans?.length === 0 && (
          <li className="text-xs" style={{ color: MUTED }}>
            Nobody is banned.
          </li>
        )}
        {bans?.map((b) => {
          const target = b.handle ? `$${b.handle}` : (b.address ?? '');
          return (
            <li key={target} className="flex items-center justify-between text-sm text-white">
              <span className={ELLIPSIS}>{target}</span>
              <button
                onClick={() => act(() => client.unban(ticker, target))}
                disabled={busy}
                className="text-xs underline"
                style={{ color: GOLD }}
              >
                Unban
              </button>
            </li>
          );
        })}
      </ul>
      {error && (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs text-[#F97066] mt-2">{error}</p>
          <ErrorActions message={String(error)} />
        </div>
      )}
    </Sheet>
  );
};

// ───────────────────────────── Bounties ─────────────────────────────

/** Count of my bounties that turned merged / paid since I last opened the Bounties sheet. */
const useBountyBadge = (client: BchatClient, ticker: string, me: string) => {
  const [count, setCount] = useState(0);
  const check = useCallback(() => {
    client
      .bounties(ticker)
      .then((d) => setCount(unseenForMe(ticker, parseBounties(d), me, loadSeen()).length))
      .catch(() => undefined);
  }, [client, ticker, me]);
  useEffect(() => {
    check();
    window.addEventListener('bwallet:bounties-seen', check);
    return () => window.removeEventListener('bwallet:bounties-seen', check);
  }, [check]);
  usePoll(check, LIST_POLL_MS, true);
  return count;
};

const STATUS_COLOR: Record<string, string> = {
  open: '#32D583',
  claimed: 'var(--bw-accent-hi)',
  merged: '#53B1FD',
  paid: '#8a8f98',
};

/**
 * Bounties sheet: open / claimed / merged / paid, with reward. Claim = paste the PR URL. Pay
 * (room admin / treasury holder) = fetch the server's transfer spec, confirm here, and the wallet
 * sends it with its normal approval; the txid is posted back and the bounty becomes paid.
 */
const BountiesSheet = ({
  client,
  room,
  entry,
  me,
  onClose,
}: {
  client: BchatClient;
  room: ChatRoom;
  entry: TokenRoomEntry | null;
  me: string;
  onClose: () => void;
}) => {
  const { apiContext } = useServiceContext();
  const { addSnackbar } = useSnackbar();
  const [bounties, setBounties] = useState<Bounty[] | null>(null);
  const [error, setError] = useState('');
  const [claiming, setClaiming] = useState<Bounty | null>(null);
  const [prUrl, setPrUrl] = useState('');
  const [agent, setAgent] = useState('');
  const [payout, setPayout] = useState<Payout | null>(null);
  const paying = payout?.spec ?? null;
  const [busy, setBusy] = useState('');
  const gateToken = entry ? parseTokenKey(entry.gate.key) : null;
  const token =
    entry && gateToken?.kind === 'bsv21' ? { id: gateToken.id, symbol: entry.gate.symbol, dec: entry.gate.dec } : null;
  const isAdmin = String((room as { created_by_handle?: unknown }).created_by_handle ?? '') === me;

  const load = useCallback(async () => {
    try {
      const list = sortBounties(parseBounties(await client.bounties(room.ticker)));
      setBounties(list);
      saveSeen(markSeen(room.ticker, list, loadSeen()));
      window.dispatchEvent(new Event('bwallet:bounties-seen'));
    } catch (e) {
      setError(errText(e));
      setBounties([]);
    }
  }, [client, room.ticker]);
  useEffect(() => {
    load();
  }, [load]);

  const claim = async () => {
    if (!claiming) return;
    const why = claimCheck(claiming, me, prUrl);
    if (why) return setError(why);
    setBusy('Claiming…');
    setError('');
    try {
      await client.claimBounty(room.ticker, claiming.bounty_no, prUrl, agent);
      addSnackbar(`Claimed #${claiming.bounty_no}`, 'success');
      setClaiming(null);
      setPrUrl('');
      setAgent('');
      await load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  };

  const startPay = async (b: Bounty) => {
    setBusy('Preparing…');
    setError('');
    try {
      // `b` is the row that was tapped: a list refreshed meanwhile changes nothing here.
      setPayout(
        await preparePayout(b, token?.id ?? null, {
          spec: () => client.bountyPayoutSpec(room.ticker, b.bounty_no),
          token: async (id) => apiContext.services?.bsv21.getTokenDetails(id),
        }),
      );
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  };

  const pay = async () => {
    if (!payout || !paying) return;
    // The very payout on the sheet, held once more to the bounty that was tapped, just before the wallet is asked.
    const blocked = payoutBlocked(payout);
    if (blocked) return setError(blocked);
    setBusy('Sending…');
    setError('');
    let confirmed = false;
    let lastTxid = '';
    try {
      for (const t of paying.transfers) {
        const res =
          t.type === 'bsv21'
            ? await guardedSendBsv21.execute(apiContext, {
                tokenId: t.tokenId,
                recipients: [{ amount: BigInt(t.amountRaw), destination: { address: t.address } }],
              })
            : await sendBsv.execute(apiContext, { requests: [{ address: t.address, satoshis: t.sats }] });
        if (!res.txid || res.error) throw new Error(getErrorMessage(res.error));
        lastTxid = res.txid;
        // Record the FIRST broadcast at once, so a failure on a later leg can never lead to paying twice.
        if (!confirmed) {
          await client.confirmBountyPayout(room.ticker, paying.bountyNo, res.txid);
          confirmed = true;
        }
      }
      const shown = celebrateSend(lastTxid, {
        amount: {
          kind: 'token',
          display: paying.transfers.map((t) => transferLabel(t, payout?.token ?? null)).join(' + '),
          ticker: '',
        },
        recipients: [`$${paying.claimant}`],
        title: 'Paid!',
      });
      if (!shown) addSnackbar(`Paid #${paying.bountyNo} to $${paying.claimant}`, 'success');
      setPayout(null);
      await load();
    } catch (e) {
      setError(confirmed ? `Recorded as paid, but a later transfer failed: ${errText(e)}` : errText(e));
      if (confirmed) await load();
    } finally {
      setBusy('');
    }
  };

  if (paying) {
    return (
      <Sheet title={`Pay bounty #${paying.bountyNo}`} onClose={onClose}>
        <div className="rounded-2xl p-4 text-sm" style={{ background: PANEL, border: `1px solid ${LINE}` }}>
          {paying.transfers.map((t, i) => (
            <div key={i} className="flex justify-between mt-1">
              <span style={{ color: MUTED }}>Send</span>
              <span className="text-white font-semibold">{transferLabel(t, payout?.token ?? null)}</span>
            </div>
          ))}
          <div className="flex justify-between mt-2">
            <span style={{ color: MUTED }}>To</span>
            <span className="text-white font-semibold">${paying.claimant}</span>
          </div>
          <div className="text-[11px] mt-2 break-all" style={{ color: MUTED }}>
            {paying.transfers[0].address}
          </div>
        </div>
        <div className="flex gap-2 mt-4">
          <button
            onClick={() => setPayout(null)}
            disabled={!!busy}
            className="flex-1 rounded-2xl py-3 font-bold text-white"
            style={{ background: PANEL }}
          >
            Back
          </button>
          <button
            onClick={pay}
            disabled={!!busy}
            className="flex-1 rounded-2xl py-3 font-bold disabled:opacity-50"
            style={{ background: GOLD, color: '#1a1300' }}
          >
            {busy || 'Pay'}
          </button>
        </div>
        {error && (
          <div className="flex flex-col gap-1.5">
            <p className="text-xs text-[#F97066] mt-2">{error}</p>
            <ErrorActions message={String(error)} />
          </div>
        )}
      </Sheet>
    );
  }

  if (claiming) {
    return (
      <Sheet title={`Claim #${claiming.bounty_no}`} onClose={onClose}>
        <p className="text-xs mb-3" style={{ color: MUTED }}>
          {claiming.title} — {rewardLabel(claiming, token)}. Paid to your proven receive address when the PR merges.
        </p>
        <input
          autoFocus
          value={prUrl}
          onChange={(e) => setPrUrl(e.target.value)}
          placeholder="https://github.com/owner/repo/pull/123"
          autoCapitalize="none"
          autoCorrect="off"
          className="w-full rounded-2xl px-3 py-3 bg-transparent text-white outline-none"
          style={{ background: PANEL, border: `1px solid ${LINE}` }}
        />
        <input
          value={agent}
          onChange={(e) => setAgent(e.target.value)}
          placeholder="Agent (optional, e.g. claude)"
          autoCapitalize="none"
          className="w-full mt-2 rounded-2xl px-3 py-3 bg-transparent text-white outline-none"
          style={{ background: PANEL, border: `1px solid ${LINE}` }}
        />
        <div className="flex gap-2 mt-4">
          <button
            onClick={() => setClaiming(null)}
            disabled={!!busy}
            className="flex-1 rounded-2xl py-3 font-bold text-white"
            style={{ background: PANEL }}
          >
            Back
          </button>
          <button
            onClick={claim}
            disabled={!!busy || !prUrl.trim()}
            className="flex-1 rounded-2xl py-3 font-bold disabled:opacity-50"
            style={{ background: GOLD, color: '#1a1300' }}
          >
            {busy || 'Claim'}
          </button>
        </div>
        {error && (
          <div className="flex flex-col gap-1.5">
            <p className="text-xs text-[#F97066] mt-2">{error}</p>
            <ErrorActions message={String(error)} />
          </div>
        )}
      </Sheet>
    );
  }

  return (
    <Sheet title="Bounties" onClose={onClose}>
      <div className="max-h-[60vh] overflow-y-auto flex flex-col gap-2">
        {bounties === null && <BPulse size={16} label="Loading bounties" />}
        {bounties?.length === 0 && !error && (
          <p className="text-xs" style={{ color: MUTED }}>
            No bounties in this room yet.
          </p>
        )}
        {bounties?.map((b) => (
          <div key={b.bounty_no} className="rounded-2xl p-3" style={{ background: PANEL, border: `1px solid ${LINE}` }}>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-bold uppercase" style={{ color: STATUS_COLOR[b.status] ?? MUTED }}>
                {b.status}
              </span>
              <span className={`flex-1 text-sm text-white ${ELLIPSIS}`}>
                #{b.bounty_no} {b.title}
              </span>
            </div>
            <div className="text-xs mt-1" style={{ color: GOLD }}>
              {rewardLabel(b, token)}
            </div>
            {b.claimed_by && (
              <div className="text-[11px] mt-1" style={{ color: MUTED }}>
                ${b.claimed_by}
                {b.agent_label ? ` via ${b.agent_label}` : ''}
                {b.github_pr_url ? ` · ${b.github_pr_url.replace('https://github.com/', '')}` : ''}
              </div>
            )}
            {b.status === 'open' && b.created_by !== me && (
              <button
                onClick={() => {
                  setError('');
                  setClaiming(b);
                }}
                className="mt-2 w-full rounded-xl py-2 text-sm font-bold"
                style={{ background: GOLD, color: '#1a1300' }}
              >
                Claim with PR
              </button>
            )}
            {showPay(b, me, isAdmin) && (
              <button
                onClick={() => startPay(b)}
                disabled={!!busy}
                className="mt-2 w-full rounded-xl py-2 text-sm font-bold disabled:opacity-50"
                style={{ background: GOLD, color: '#1a1300' }}
              >
                {busy || 'Pay'}
              </button>
            )}
          </div>
        ))}
      </div>
      {error && (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs text-[#F97066] mt-2">{error}</p>
          <ErrorActions message={String(error)} />
        </div>
      )}
    </Sheet>
  );
};

/**
 * A gated room's title (RB, 6 Dec 2026): the room's own name, "$SYM" when it is named after its token, with "✓" for
 * a verified personal token (chat/roomClass.ts gatedRoomTitle). Never "$SYM holders": it is one room, and the row's
 * gold coin mark says it is gated.
 */
const entryTitle = (entry: TokenRoomEntry | null, room: ChatRoom | null): string | null => {
  if (room && isLounge(room.ticker)) return HELP_DESK_NAME;
  if (!entry) return room?.name || null;
  const title = gatedRoomTitle(room?.name, entry.gate.symbol);
  if (entry.key.startsWith('coll:')) return title;
  const label = tickerLabel(entry.gate.symbol, entry.holding.id, knownPersonal());
  return label.endsWith('✓') && titleNamesToken(title, entry.gate.symbol) ? `${title} ✓` : title;
};

/** A listed room's class, as a token row (an entry from the wallet's holdings) or as a room row. */
const tokenEntryClass = (e: TokenRoomEntry): RoomClassInfo =>
  classifyRoom({
    name: e.room?.name ?? null,
    list_kind: e.room?.list_kind ?? null,
    party_count: e.room?.party_count,
    metadata: { tokenGate: { key: e.key, symbol: e.gate.symbol } },
  });

/** The subtle "Public" mark on a room anyone can find and join (owner, 2 Dec 2026). */
const PublicMark = () => (
  <span
    className="shrink-0 rounded px-1 py-[1px] text-[9px] font-semibold uppercase tracking-wide"
    style={{ color: MUTED, border: `1px solid ${LINE}` }}
  >
    Public
  </span>
);

// ───────────────────────────── Token rooms list ─────────────────────────────

const LOOKUP_TTL_MS = 5 * 60_000;

const ListLabel = ({ children }: { children: React.ReactNode }) => (
  <div className="px-4 pt-4 pb-1 text-[11px] font-bold uppercase tracking-wider" style={{ color: MUTED }}>
    {children}
  </div>
);

/** A joined open room (no token) in "Your rooms". */
const OpenRoomRow = ({
  room,
  me,
  onOpen,
  commands,
}: {
  room: ChatRoom;
  me: string;
  onOpen: () => void;
  commands: RowCommands;
}) => {
  const info = openInfo(room);
  const unread = room.unread ?? 0;
  // Public rooms vs holders rooms (chat/roomClass.ts). A store build has no holders rooms, so it keeps the room name.
  const cls = classifyRoom(room);
  const holders = TOKEN_ROOMS_ENABLED && cls.kind === 'holders';
  const holdersName = holders ? holdersLabel(cls.symbol ?? room.ticker) : '';
  const title = isLounge(room.ticker)
    ? HELP_DESK_NAME
    : holders
      ? gatedRoomTitle(room.name, cls.symbol ?? room.ticker)
      : plainRoomName(room.name, room.ticker);
  const key = roomKeyOf(room.ticker);
  const muted = isMuted(commands.prefs, key);
  // A connected game's room shows the game's logo when it has no picture of its own (chat/roomLook.ts).
  const look = useRoomLook(room.ticker, !STORE_BUILD && !isLounge(room.ticker) && !info?.official, room.metadata);
  return (
    <li>
      <ChatSwipeRow
        row={{ key, ticker: room.ticker, title, at: roomActivity(room), unread }}
        commands={commands}
        canLeave={!info?.official && !isLounge(room.ticker)}
      >
        <button
          onClick={onOpen}
          className="w-full flex items-center gap-3 px-4 py-[10px] text-left active:bg-[#111]"
          style={{ background: BG }}
        >
          <Avatar title={title} src={roomIcon(room)} fallback={look?.logoData} />
          <div className="flex-1 min-w-0 pb-[10px] -mb-[10px]" style={{ borderBottom: `1px solid ${LINE}` }}>
            <div className="flex items-baseline gap-2">
              <span className={`flex-1 flex items-center gap-1 text-[15px] font-semibold text-white ${ELLIPSIS}`}>
                <span className={ELLIPSIS}>{title}</span>
                {info?.official && <ShieldCheck size={14} color={GOLD} className="shrink-0" />}
                {holders && <Coins size={12} color={GOLD} className="shrink-0" aria-label="Token holders only" />}
                {cls.kind === 'room' && cls.visibility === 'private' && (
                  <Lock size={12} color={MUTED} className="shrink-0" aria-label="Private" />
                )}
                {cls.kind === 'room' && cls.visibility === 'public' && !isLounge(room.ticker) && <PublicMark />}
                <MutedMark muted={muted} />
              </span>
              <span className="text-[11px] shrink-0" style={{ color: unread && !muted ? GOLD : MUTED }}>
                {listTimeLabel(room.last_message?.created_at ?? room.updated_at)}
              </span>
            </div>
            <div className="flex items-center gap-2 mt-[2px] min-h-5">
              {/* A gated room with a name of its own says who it is for: "Holders of $X". */}
              {holders && !titleNamesToken(title, cls.symbol ?? room.ticker) && (
                <span
                  className="shrink-0 inline-flex items-center gap-1 rounded-full px-2 py-[1px] text-[10px] font-bold"
                  style={{ background: '#2a2208', color: GOLD, border: '1px solid #3a2f0c' }}
                >
                  <Coins size={10} /> {holdersName}
                </span>
              )}
              <span className={`flex-1 text-[13px] ${ELLIPSIS}`} style={{ color: MUTED }}>
                {info?.closed ? 'Closed' : previewText(room, me)}
              </span>
              <RowBadge
                unread={unread}
                marked={isMarked(commands.prefs, key)}
                muted={muted}
                pinned={isPinned(commands.prefs, key)}
              />
            </div>
          </div>
        </button>
      </ChatSwipeRow>
    </li>
  );
};

/**
 * Chat › Chatrooms: "Your rooms" (joined open + token rooms), "Public rooms" (open rooms anyone
 * can join, docs/TOKEN-ROOMS.md › Open rooms), "+ New room", and Token rooms (full build only).
 * `header` is the Chat tab's Chatrooms | DMs | Calls switch.
 */
const RoomsPage = ({ header }: { header: React.ReactNode }) => {
  const myName = useChatDisplayName();
  // UK gate (region/region.ts): no Buy / Sell / Exchange links for a restricted visitor.
  const market = useMarketAllowed();
  const { apiContext } = useServiceContext();
  const { handleSelect } = useBottomMenu();
  const online = useOnline();
  const client = useMemo(() => sharedChatClient(), []);
  // The bChatX session is fetched silently for the active account (chat/chatSession.ts): no sign-in step here.
  const session = useChatSession();
  const handle = session.kind === 'ready' ? session.handle : null;

  const [holdings, setHoldings] = useState<Holding[] | null>(null);
  const [lookups, setLookups] = useState<Record<string, TokenRoomLookup>>({});
  const [listError, setListError] = useState('');
  const [query, setQuery] = useState('');
  // Chat filters (bWalletX only): Rooms | Spaces | bApps, remembered per device (spaces/SpacesFilter.tsx).
  const [roomFilter, setRoomFilterState] = useState<RoomFilter>(loadRoomFilter);
  const setRoomFilter = (f: RoomFilter) => {
    setRoomFilterState(f);
    saveRoomFilter(f);
  };
  // /chat/bapps (Desktop, web, phone deep link) opens straight on the bApps filter.
  const chatLocation = useLocation();
  const chatPath = parseChatPath(chatLocation.pathname);
  const bappsRoute = /\/chat\/bapps\/?$/.test(chatLocation.pathname);
  // /chat/bapps?room=BRADIO (the Desktop sidebar's bApp entries): open that bApp's room once it's known to be mine.
  const bappRoomParam = bappsRoute ? (new URLSearchParams(chatLocation.search).get('room') ?? '') : '';
  useEffect(() => {
    if (bappsRoute && BSPACES_ENABLED) setRoomFilterState('bapps');
  }, [bappsRoute]);
  const [open, setOpen] = useState<{
    room: ChatRoom;
    entry: TokenRoomEntry | null;
    joinSpace?: boolean;
    draft?: string;
  } | null>(null);
  // A token's channel (chat/ChannelScreen.tsx), over the list or a room. Never follows by itself.
  const [channelTicker, setChannelTicker] = useState<string | null>(null);
  const channelsApi = useMemo(() => channelsApiFor(client), [client]);
  const [followReload, setFollowReload] = useState(0);
  const followedChannels = useFollowedChannels(channelsApi, handle, followReload);
  // "Channel" on the Wallet token page (chat/nav.ts requestChatChannel).
  useEffect(() => {
    const take = () => {
      const t = takeChatChannel();
      if (t && channelsEnabled()) setChannelTicker(t);
    };
    take();
    return onTokenNav(take);
  }, []);
  const [locked, setLocked] = useState<{ gate: TokenGate; heldRaw: string | null; members: number | null } | null>(
    null,
  );
  // The door of a room that charges (chat/roomPass.ts). `code`: I came with an invite code.
  const [passDoor, setPassDoor] = useState<(PassNeeded & { code?: string }) | null>(null);
  const [inviting, setInviting] = useState(false);
  // Room X invites: shown only once bit-sign answers that this user manages the open room.
  const [xManage, setXManage] = useState<string | null>(null);
  const [xInvites, setXInvites] = useState(false);
  const [xClaim, setXClaim] = useState<XInviteLink | null>(() => (XINVITES_ENABLED ? takeXInvite() : null));
  useEffect(() => (XINVITES_ENABLED ? onXInvite(() => setXClaim(takeXInvite())) : undefined), []);
  const xTicker = XINVITES_ENABLED && handle && open?.entry?.key.startsWith('bsv21:') ? open.room.ticker : null;
  useEffect(() => {
    setXManage(null);
    if (!xTicker) return;
    let live = true;
    // GET the host list: 200 = this user manages the room; 403 / 404 (not deployed yet) = hide the entry.
    void new InvitesApi((m, p, b, a) => client.request(m, p, b, a))
      .list(xTicker)
      .then((r) => {
        if (!live || r === null) return;
        setXManage(xTicker);
        // Friends › "Invite the rest" queued handles for this room: open Invites on its confirm.
        if (hasInvitePrefill()) setXInvites(true);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [client, xTicker]);
  const [banning, setBanning] = useState(false);
  // Token room settings / rules: only the token's issuer can change them (RoomSettingsSheet).
  const [roomSettings, setRoomSettings] = useState(false);
  const [showBounties, setShowBounties] = useState(false);
  const [opening, setOpening] = useState('');
  // A just-minted token the indexer hasn't reached yet: a neutral wait that retries (chat/roomIndexing.ts).
  const [indexing, setIndexing] = useState<{ entry: TokenRoomEntry; since: number; tries: number } | null>(null);
  const [ignored, setIgnored] = useState<Set<string>>(new Set());
  const [accepted, setAccepted] = useState<Set<string>>(new Set());
  // Open rooms (no token): every build, store build included.
  const [publicRooms, setPublicRooms] = useState<PublicRoom[]>([]);
  const [newRoom, setNewRoom] = useState(false);
  const [newSpace, setNewSpace] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [msgMenu, setMsgMenu] = useState<ChatMessage | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const openTicker = open && isOpenRoom(open.room) ? open.room.ticker : null;
  const { card, reload: reloadCard } = useRoomCard(client, openTicker);
  const { chromeStorageService } = useServiceContext();
  const identityAddress = chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress ?? '';
  // Cache first (owner round 6): the last room list shows at once; the live list replaces it quietly.
  const [rooms, setRooms] = useState<ChatRoom[] | null>(() => readListCache<ChatRoom>(roomsCacheKey(identityAddress)));
  /**
   * The open room's full server metadata. A room opened right after joining or starting it is a stub with no
   * metadata.site / metadata.look, so its look never showed (owner, 25 Oct 2026: $TERRORNODE plain on a new account).
   * Take the list's row for it, else ask the server once.
   */
  const [fetchedMeta, setFetchedMeta] = useState<{ ticker: string; metadata: Record<string, unknown> } | null>(null);
  const stubTicker =
    open && !(open.room.metadata as { site?: unknown } | null | undefined)?.site ? open.room.ticker : null;
  const listedMeta = stubTicker
    ? ((rooms ?? []).find((r) => r.ticker.toUpperCase() === stubTicker.toUpperCase())?.metadata ?? null)
    : null;
  const listedHasSite = !!(listedMeta as { site?: unknown } | null)?.site;
  useEffect(() => {
    if (!stubTicker || listedHasSite || STORE_BUILD) return;
    let live = true;
    void client.roomMetadata(stubTicker).then((m) => {
      if (live && m) setFetchedMeta({ ticker: stubTicker, metadata: m });
    });
    return () => {
      live = false;
    };
  }, [client, stubTicker, listedHasSite]);
  // Who can enter, just saved in Room settings (chat/RoomGatePicker.tsx): shown at once, before the list refetches.
  const [savedGate, setSavedGate] = useState<{ ticker: string; gate: SavedGate } | null>(null);
  const openRoomBase: ChatRoom | null = !open
    ? null
    : !stubTicker
      ? open.room
      : listedHasSite
        ? { ...open.room, metadata: { ...(open.room.metadata ?? {}), ...(listedMeta ?? {}) } }
        : fetchedMeta && fetchedMeta.ticker === stubTicker
          ? { ...open.room, metadata: { ...(open.room.metadata ?? {}), ...fetchedMeta.metadata } }
          : open.room;
  const openRoomView: ChatRoom | null =
    openRoomBase && savedGate && savedGate.ticker === openRoomBase.ticker
      ? { ...openRoomBase, metadata: withSavedGate(openRoomBase.metadata, savedGate.gate) }
      : openRoomBase;
  // Either segment's rooms() fetch updates this list too (chat/sharedRooms.ts).
  useEffect(() => onRooms(setRooms), []);
  // Chat tab badge: this list's unread counts (a room opened or marked read clears at once).
  useEffect(() => {
    if (rooms) mergeChatRooms(rooms);
  }, [rooms]);
  // My X / Google picture (names/socialAvatar.ts) goes to bit-sign once, so other people's bubbles show it
  // instead of my initial; bit-sign keeps a photo chosen there. Remembered per handle + picture.
  const socialAvatar = chromeStorageService.getCurrentAccountObject().account?.settings?.socialProfile?.avatar ?? '';
  useEffect(() => {
    if (!handle || !/^https:\/\//.test(socialAvatar)) return;
    rememberAvatar(handle, socialAvatar);
    const key = `bwallet.chatAvatarPublished.${handle}`;
    try {
      if (localStorage.getItem(key) === socialAvatar) return;
    } catch {
      /* no storage */
    }
    // Not needed for the first paint (chat snappy): after it.
    return afterPaint(() =>
      client
        .publishAvatar(socialAvatar)
        .then(() => {
          try {
            localStorage.setItem(key, socialAvatar);
          } catch {
            /* no storage */
          }
        })
        .catch(() => undefined),
    );
  }, [client, handle, socialAvatar]);
  useEffect(warmThreadCache, []);
  const proved = useRef<Set<string>>(new Set());
  const lookedAt = useRef<Map<string, number>>(new Map());

  const retrySession = useCallback(() => void ensureChatSession(apiContext, { force: true }), [apiContext]);
  // A wallet bChatX hasn't seen, with no name of its own: "Choose your handle" finishes the session.
  const finishClaim = useCallback((paymail: string) => finishHandleClaim(apiContext, paymail), [apiContext]);

  // Tapping the Chat tab inside a room goes back to the room list.
  useEffect(() => {
    const onTap = (e: Event) => {
      if ((e as CustomEvent).detail === 'chat') {
        setOpen(null);
        setChannelTicker(null);
      }
    };
    window.addEventListener(TAB_TAP, onTap);
    return () => window.removeEventListener(TAB_TAP, onTap);
  }, []);

  // The server refused the session: sign in again quietly (chatSession.ts noteChatAuthLost).
  const authLost = useCallback(() => {
    setOpen(null);
    setRooms(null);
    noteChatAuthLost(apiContext);
  }, [apiContext]);

  // Signed out elsewhere (Settings › bChatX off, Delete account): close the room and drop the list.
  const hadHandle = useRef(!!handle);
  useEffect(() => {
    if (hadHandle.current && !handle) {
      setOpen(null);
      setRooms(null);
    }
    hadHandle.current = !!handle;
  }, [handle]);

  useEffect(() => {
    const saved = client.current;
    if (!saved) return;
    walletSigner(apiContext)
      .address()
      .then((a) => a !== saved.address && authLost())
      .catch(() => {});
  }, [client, apiContext, authLost]);

  // Normally ChatSessionWarmer has it already; opening Chat asks too (coalesced, and quiet after a failure).
  useEffect(() => {
    if (!handle && online) void ensureChatSession(apiContext, { recheckHandle: true });
  }, [handle, online, apiContext]);

  /** Prove this wallet's token keys to bChat (once per key per visit; signatures only). */
  const prove = useCallback(
    async (key?: string) => {
      const tag = key ?? '*';
      if (proved.current.has(tag)) return;
      proved.current.add(tag);
      await proveHoldings(apiContext, client, key).catch(() => proved.current.delete(tag));
    },
    [apiContext, client],
  );

  // Once signed in: link the wallet's keys so bChat can see what it holds.
  useEffect(() => {
    if (handle) void prove();
  }, [handle, prove]);

  // Invite lists (local, per handle) and a personal room still waiting for the indexer.
  useEffect(() => {
    if (!handle) return;
    setIgnored(loadInviteList(handle, 'ignored'));
    setAccepted(loadInviteList(handle, 'accepted'));
    return afterPaint(() => {
      void syncBlocks(client);
      // No token rooms in a store build, so no personal room to finish (storeBuild.ts TOKEN_ROOMS_ENABLED).
      if (TOKEN_ROOMS_ENABLED && identityAddress)
        void retryPersonalRoom(apiContext, identityAddress, client).then((t) => t && refresh());
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handle, identityAddress]);

  /** `force` skips the shared rooms() reuse window (leaving a room, Try again). */
  const refresh = useCallback(
    (force?: unknown) => {
      if (!handle || !online) return;
      void walletHoldings(apiContext)
        .then((h) => {
          setHoldings(h);
          writeListCache(`chat:holdings:${identityAddress}`, h, 200);
        })
        .catch(() => setHoldings([]));
      client
        .openRooms()
        .then((d) => setPublicRooms(parsePublicRooms(d)))
        .catch(() => {});
      fetchRooms(client, identityAddress, force === true ? 0 : undefined)
        .then(() => setListError(''))
        .catch((e) => {
          if (e instanceof ChatApiError && e.status === 401) return authLost();
          setListError(errText(e));
        });
    },
    [client, apiContext, handle, online, authLost, identityAddress],
  );

  useEffect(refresh, [refresh]);
  const listHidden = useInPeek();
  // Any room change re-reads the list (fetchRooms is shared and coalesced); 5 min poll while live.
  // Only the rooms list on a live event (not holdings / open rooms, which the poll still covers).
  const listMs = useLive(
    () => {
      if (handle && online) void fetchRooms(client, identityAddress, 0).catch(() => undefined);
    },
    LIST_POLL_MS,
    {
      liveMs: LIST_LIVE_MS,
      types: LIST_TYPES,
      enabled: !!handle && !open && !listHidden,
    },
  );
  usePoll(refresh, listMs, !!handle && !open && !listHidden);

  // Rooms you hold the token for but are not in yet: ask bChat whether they exist.
  useEffect(() => {
    if (!handle || !holdings || !rooms) return;
    const mine = new Set(
      buildTokenRoomList(holdings, rooms)
        .filter((e) => e.status === 'member')
        .map((e) => e.key),
    );
    const now = Date.now();
    const todo = holdings
      .map((h) => `${h.kind}:${h.id}`)
      .filter((k) => !mine.has(k) && now - (lookedAt.current.get(k) ?? 0) > LOOKUP_TTL_MS)
      .slice(0, 20);
    if (!todo.length) return;
    return afterPaint(() => {
      todo.forEach((k) => lookedAt.current.set(k, now));
      void Promise.all(
        todo.map((k) =>
          client
            .tokenRoom(k)
            .then((d) => parseLookup(d))
            .catch(() => null),
        ),
      ).then((found) => {
        const ok = found.filter((l): l is TokenRoomLookup => !!l);
        ok.forEach(
          (l) => l.personal?.tokenId && rememberPersonal({ name: l.personal.name, tokenId: l.personal.tokenId }),
        );
        const add = Object.fromEntries(ok.map((l) => [l.key, l]));
        if (Object.keys(add).length) setLookups((cur) => ({ ...cur, ...add }));
      });
    });
  }, [client, handle, holdings, rooms]);

  // Cold open: token rows render from the cached holdings, or from the cached rooms themselves,
  // before the wallet's holdings arrive (no rows popping in later).
  const cachedHoldings = useMemo(() => readListCache<Holding>(`chat:holdings:${identityAddress}`), [identityAddress]);
  const listHoldings = useMemo(
    () => holdings ?? cachedHoldings ?? (rooms ? holdingsFromRooms(rooms) : null),
    [holdings, cachedHoldings, rooms],
  );
  const entries = useMemo(
    () => (listHoldings && rooms ? buildTokenRoomList(listHoldings, rooms, lookups, handle) : null),
    [listHoldings, rooms, lookups, handle],
  );
  const personalOf = useCallback(
    (e: TokenRoomEntry) => (e.room ? personalOfRoom(e.room) : null) ?? lookups[e.key]?.personal ?? null,
    [lookups],
  );
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/^\$/, '');
    return (entries ?? [])
      .map((e) => ({ e, invite: inviteState(e, personalOf(e), handle || '', { ignored, accepted }) }))
      .filter(({ invite }) => invite !== 'hidden')
      .filter(
        ({ e }) => !q || e.gate.symbol.toLowerCase().includes(q) || (e.room?.name ?? '').toLowerCase().includes(q),
      );
  }, [entries, query, personalOf, handle, ignored, accepted]);

  const ignoreInvite = (key: string) => handle && setIgnored(addToInviteList(handle, 'ignored', key));
  const acceptInvite = (e: TokenRoomEntry) => {
    if (handle) setAccepted(addToInviteList(handle, 'accepted', e.key));
    void openEntry(e);
  };

  const q = query.trim().toLowerCase().replace(/^\$/, '');
  // Open rooms that also carry a token gate (chat/roomGate.ts): bit-sign's count of what I hold, per gate key.
  // A room I don't qualify for leaves "Your rooms" and shows only as a locked card under Public rooms.
  const [gateHeld, setGateHeld] = useState<Record<string, string | null>>({});
  // bit-sign's issuer answer per gate key: the creator / claimed issuer always gets in (chat/roomGate.ts).
  const [gateLook, setGateLook] = useState<Record<string, TokenRoomLookup | null>>({});
  useEffect(() => {
    const keys = [
      ...new Set((rooms ?? []).map((r) => roomTokenGate(r.metadata)?.key).filter((k): k is string => !!k)),
    ].filter((k) => !(k in gateHeld));
    if (!handle || !keys.length) return;
    let live = true;
    void Promise.all(
      keys.map(async (k) => [k, parseLookup(await client.tokenRoom(k).catch(() => null))] as const),
    ).then((r) => {
      if (!live) return;
      setGateLook((cur) => ({ ...cur, ...Object.fromEntries(r) }));
      setGateHeld((cur) => ({ ...cur, ...Object.fromEntries(r.map(([k, l]) => [k, l?.heldRaw ?? null])) }));
    });
    return () => {
      live = false;
    };
  }, [rooms, handle, client]); // eslint-disable-line react-hooks/exhaustive-deps
  const gateLacking = useCallback(
    (r: ChatRoom) => {
      const k = roomTokenGate(r.metadata)?.key;
      return !!k && !!lockedForMe(r, handle, gateHeld[k], gateLook[k]);
    },
    [gateHeld, gateLook, handle],
  );
  // Open rooms, plus the private member rooms no other list shows (board / deal / group rooms; chat/memberRooms.ts).
  const myOpenAll = useMemo(
    () =>
      [...(rooms ?? []).filter(isOpenRoom).filter((r) => !gateLacking(r)), ...memberRooms(rooms ?? [])].filter(
        (r) => !q || `${r.name ?? ''} ${r.ticker}`.toLowerCase().includes(q),
      ),
    [rooms, q, gateLacking],
  );
  const lockedOpenAll = useMemo(
    () =>
      (rooms ?? [])
        .filter(isOpenRoom)
        .filter(gateLacking)
        .filter((r) => !q || `${r.name ?? ''} ${r.ticker}`.toLowerCase().includes(q)),
    [rooms, q, gateLacking],
  );
  const browseAll = useMemo(
    () => browseList(publicRooms, new Set((rooms ?? []).map((r) => r.ticker.toUpperCase())), query),
    [publicRooms, rooms, query],
  );
  // One row per room (RB, 6 Dec 2026): a gated open room is also found through its token, so each room shows once,
  // in the first list that has it (chat/roomRows.ts).
  const {
    open: myOpen,
    locked: lockedOpen,
    mine: tokenMine,
    other: tokenOther,
    browse,
  } = useMemo(
    () =>
      oneRowPerRoom(
        {
          open: myOpenAll,
          locked: lockedOpenAll,
          mine: shown.filter(({ e }) => e.status === 'member'),
          other: shown.filter(({ e }) => e.status !== 'member'),
          browse: browseAll,
        },
        { room: (r) => r.ticker, token: ({ e }) => e.room?.ticker, browse: (r) => r.ticker },
      ),
    [myOpenAll, lockedOpenAll, shown, browseAll],
  );
  // Telegram-style list (chat/listPrefs.ts): pinned first, then newest activity; archived in one group.
  const [prefs, updatePrefs] = useListPrefs(handle);
  const helpDeskPinned = useHelpDeskPinned();
  // Pinning the unpinned Help Desk row brings back its card (and drops the ordinary pin).
  useEffect(() => {
    const k = roomKeyOf(LOUNGE_TICKER);
    if (helpDeskPinned || !isPinned(prefs, k)) return;
    updatePrefs((p) => setPrefPinned(p, k, false));
    setHelpDeskUnpinned(false);
  }, [helpDeskPinned, prefs, updatePrefs]);
  const arranged = useMemo(() => {
    const roomOf = (x: { kind: 'open'; room: ChatRoom } | { kind: 'token'; item: (typeof shown)[number] }) =>
      x.kind === 'open' ? x.room : x.item.e.room;
    const list: ({ kind: 'open'; room: ChatRoom } | { kind: 'token'; item: (typeof shown)[number] })[] = [
      ...[...myOpen].sort(byActivity).map((room) => ({ kind: 'open' as const, room })),
      ...(ROOMS ? tokenMine.map((item) => ({ kind: 'token' as const, item })) : []),
    ];
    // The bWallet Help Desk is the yellow card above this list (LoungeCard) while pinned, so it isn't a row
    // here. Unpinned on this device, it's an ordinary row (helpDeskPin.ts).
    return arrange(
      helpDeskPinned ? list.filter((x) => !(x.kind === 'open' && isLounge(x.room.ticker))) : list,
      prefs,
      (x) => roomKeyOf(roomOf(x)?.ticker ?? (x.kind === 'token' ? x.item.e.key : '')),
      (x) => {
        const r = roomOf(x);
        return r ? roomActivity(r) : 0;
      },
    );
  }, [myOpen, tokenMine, prefs, helpDeskPinned]);
  // bApp rooms show only under bApps. The store build has no chips, so nothing is filtered there.
  // A search looks in every list, whichever chip is on (owner, 6 Dec 2026: "it can't find the BWXTEST room").
  const searching = !!q;
  const bappsView = BSPACES_ENABLED && roomFilter === 'bapps' && !searching;
  const keepTicker = (t: string | null | undefined) => !BSPACES_ENABLED || searching || isBappRoom(t) === bappsView;
  // All · Rooms · Holders · Companies (owner, 2 Dec 2026): public / private rooms apart from token-holder rooms.
  // Which room is which is decided in one place, chat/roomClass.ts. Null = no split (store build, Spaces, bApps).
  const listFilter: ListFilter | null = !(BSPACES_ENABLED && ROOMS)
    ? null
    : searching
      ? 'all'
      : roomFilter !== 'spaces' && roomFilter !== 'bapps'
        ? roomFilter
        : null;
  const showsList = (f: ListFilter) => !listFilter || listFilter === 'all' || listFilter === f;
  const classOfYour = (y: (typeof arranged.main)[number]) =>
    y.kind === 'open' ? classifyRoom(y.room) : tokenEntryClass(y.item.e);
  const keepYour = (y: (typeof arranged.main)[number]) =>
    keepTicker(y.kind === 'open' ? y.room.ticker : (y.item.e.room?.ticker ?? y.item.e.gate.symbol)) &&
    (!listFilter || inFilter(classOfYour(y), listFilter));
  const yours = arranged.main.filter(keepYour);
  const archivedShown = arranged.archived.filter(keepYour);
  // Listed rooms to join: plain ones under Rooms; token-gated ones under Holders (once split).
  const browseShown = browse.filter((r) => keepTicker(r.ticker) && (!listFilter || !r.gateSymbol));
  const browseHolders = listFilter ? browse.filter((r) => keepTicker(r.ticker) && !!r.gateSymbol) : [];
  const tokenOtherShown = tokenOther.filter(({ e }) => keepTicker(e.room?.ticker ?? e.gate.symbol));
  const showPublic = !bappsView && showsList('rooms');
  const showHolders = TOKEN_ROOMS_ENABLED && ROOMS && !bappsView && showsList('holders');
  // Companies is a chip only for someone who belongs to a registered company's room.
  const hasCompanies = useMemo(() => (rooms ?? []).some((r) => classifyRoom(r).kind === 'company'), [rooms]);
  // A new message brings an archived (not muted) or deleted chat back: record that.
  useEffect(() => {
    if (arranged.unarchive.length || arranged.unhide.length) updatePrefs((p) => settle(p, arranged));
  }, [arranged, updatePrefs]);
  // Opening a chat clears a hand-set "unread" mark.
  const openTickerKey = open ? roomKeyOf(open.room.ticker) : null;
  useEffect(() => {
    if (openTickerKey) updatePrefs((p) => (isMarked(p, openTickerKey) ? setMarked(p, openTickerKey, false) : p));
  }, [openTickerKey, updatePrefs]);
  const rowCommands: RowCommands = {
    prefs,
    update: updatePrefs,
    markRead: (key) => {
      const r = (rooms ?? []).find((x) => roomKeyOf(x.ticker) === key);
      if (!r) return;
      setRooms((cur) => cur?.map((x) => (x.ticker === r.ticker ? { ...x, unread: 0 } : x)) ?? cur);
      void client.markRead(r.ticker).catch(() => {});
    },
    leave: async (key) => {
      const r = (rooms ?? []).find((x) => roomKeyOf(x.ticker) === key);
      if (!r) return;
      await client.openRoomAction(r.ticker, 'leave');
      refresh(true);
    },
  };
  const wrapRow = (row: ChatRowInfo | null, face: React.ReactNode) =>
    row ? (
      <ChatSwipeRow row={row} commands={rowCommands}>
        {face}
      </ChatSwipeRow>
    ) : (
      face
    );
  const renderYour = (y: (typeof yours)[number]) =>
    y.kind === 'open' ? (
      <OpenRoomRow
        key={y.room.ticker}
        room={y.room}
        me={handle ?? ''}
        onOpen={() => openOpenRoom(y.room)}
        commands={rowCommands}
      />
    ) : (
      renderTokenRow(y.item)
    );

  // Keep the order stable while the list is being scrolled; apply the fresh order once it stops.
  const [scrolling, setScrolling] = useState(false);
  const scrollIdle = useRef<number | null>(null);
  const onListScroll = () => {
    if (!scrolling) setScrolling(true);
    if (scrollIdle.current) window.clearTimeout(scrollIdle.current);
    scrollIdle.current = window.setTimeout(() => setScrolling(false), 250);
  };
  const shownKeys = useRef<string[]>([]);
  const yourKey = (x: (typeof yours)[number]) => (x.kind === 'open' ? `o:${x.room.ticker}` : `t:${x.item.e.key}`);
  const yoursShown = scrolling ? stableOrder(shownKeys.current, yours, yourKey) : yours;
  shownKeys.current = yoursShown.map(yourKey);

  const openOpenRoom = (room: ChatRoom, joinSpace = false, draft?: string) => {
    // A token-gated room I don't qualify for never opens: show its lock with the real terms instead.
    const k = roomTokenGate(room.metadata)?.key ?? '';
    const gate = lockedForMe(room, handle, gateHeld[k], gateLook[k]);
    if (gate) {
      setLocked({ gate, heldRaw: gateHeld[gate.key] ?? null, members: room.party_count ?? null });
      return;
    }
    // No running pass: the door, not the last messages this phone remembers.
    if (room.pass_locked) return setPassDoor({ ticker: room.ticker, name: room.name, text: PASS_LOCKED_NOTE });
    setRooms((cur) => cur?.map((r) => (r.ticker === room.ticker ? { ...r, unread: 0 } : r)) ?? cur);
    setHidden(new Set());
    setOpen({ room, entry: null, joinSpace, draft });
  };
  /** The pinned Help Desk card: open (or first join) the Help Desk, optionally straight into its Space. */
  const openLounge = async (joinSpace: boolean) => {
    const mine = (rooms ?? []).find((r) => isLounge(r.ticker));
    if (mine) return openOpenRoom(mine, joinSpace);
    try {
      await client.joinOpenRoom({ ticker: LOUNGE_TICKER });
      openOpenRoom(
        stubRoom(LOUNGE_TICKER, HELP_DESK_NAME, {
          metadata: { kind: 'open', open: { visibility: 'public', official: true } },
        }),
        joinSpace,
      );
      refresh();
    } catch (e) {
      if (e instanceof ChatApiError && e.status === 401) return authLost();
      setListError(errText(e));
    }
  };
  const stubRoom = (ticker: string, name: string, extra: Partial<ChatRoom> = {}): ChatRoom => ({
    id: ticker,
    ticker,
    name,
    party_count: 1,
    metadata: { kind: 'open', open: {} },
    ...extra,
  });
  const joinPublic = async (r: PublicRoom) => {
    setOpening(r.ticker);
    try {
      await client.joinOpenRoom({ ticker: r.ticker });
      openOpenRoom(
        stubRoom(r.ticker, r.name, {
          party_count: r.memberCount + 1,
          metadata: { kind: 'open', open: { visibility: 'public', description: r.description, official: r.official } },
        }),
      );
      refresh();
    } catch (e) {
      if (e instanceof ChatApiError && e.status === 401) return authLost();
      const door = passNeededOf(e, r.ticker);
      if (door) return setPassDoor(door);
      setListError(errText(e));
    } finally {
      setOpening('');
    }
  };
  /**
   * A channel post's "Discuss": the token's public room, the post quoted in its composer. A public room I'm not in yet
   * is joined first, as its Join button does (my tap on Discuss). The channel itself is not followed.
   */
  const discussInRoom = async (target: { ticker: string; name: string }, draft: string) => {
    if (!handle) return;
    const mine = (rooms ?? []).find((r) => r.ticker.toUpperCase() === target.ticker.toUpperCase());
    if (!mine) {
      try {
        await client.joinOpenRoom({ ticker: target.ticker });
      } catch (e) {
        setChannelTicker(null);
        if (e instanceof ChatApiError && e.status === 401) return authLost();
        return setListError(errText(e));
      }
    }
    setChannelTicker(null);
    openOpenRoom(
      mine ?? stubRoom(target.ticker, target.name, { metadata: { kind: 'open', open: { visibility: 'public' } } }),
      false,
      draft,
    );
    if (!mine) refresh();
  };
  // bApp room cards (chat/BappRoomCards.tsx): open a room I'm in, or walk into a free one.
  const openBapp = (b: Bapp) => {
    const mine = (rooms ?? []).find((r) => r.ticker.toUpperCase() === b.ticker);
    openOpenRoom(mine ?? stubRoom(b.ticker, b.name, { metadata: { kind: 'open', open: { official: true } } }));
    if (!mine) refresh();
  };
  const joinFreeBapp = async (b: Bapp) => {
    await client.joinOpenRoom({ ticker: b.ticker });
    openBapp(b);
  };
  const bappMembers = useMemo(() => new Set((rooms ?? []).map((r) => r.ticker.toUpperCase())), [rooms]);
  const bappRoomOpened = useRef('');
  useEffect(() => {
    if (!bappRoomParam) bappRoomOpened.current = '';
    if (!BSPACES_ENABLED || !bappRoomParam || bappRoomOpened.current === bappRoomParam || rooms === null) return;
    const b = bappForTicker(bappRoomParam);
    // Not a member: stay on the list, where the room's card offers its ticket.
    if (!b || !bappMembers.has(b.ticker)) return;
    bappRoomOpened.current = bappRoomParam;
    openBapp(b);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- openBapp is recreated each render; run on param/rooms only
  }, [bappRoomParam, rooms, bappMembers]);
  const bappsWide = typeof window !== 'undefined' && window.matchMedia?.('(min-width: 900px)').matches;
  const blockUser = (target: string) => void setBlocked(client, target, true);

  // Free "Room settings": offered once when the issuer opens their own room (chat/roomSetupPrompt.ts).
  const [roomSetupOffer, setRoomSetupOffer] = useState(false);
  const openRoomKey = open?.entry && !openTicker ? open.room.ticker : null;
  useEffect(() => {
    setRoomSetupOffer(!!openRoomKey && ROOMS && shouldOfferRoomSetup(openRoomKey, true));
  }, [openRoomKey]);
  const closeRoomSettings = useCallback(() => {
    setRoomSettings(false);
    setRoomSetupOffer(false);
  }, []);
  // List tickets for sale: the token's market page and its own Sell flow (no money code here).
  const sellTickets = (key: string) => {
    const ref = parseTokenKey(key);
    if (!ref) return;
    closeRoomSettings();
    requestMarketToken(ref);
    handleSelect(asMenuItem('market'));
  };

  const buy = (key: string) => {
    const ref = parseTokenKey(key);
    setLocked(null);
    if (!ref || !MARKET_ENABLED || !market) return;
    requestMarketToken(ref);
    handleSelect(asMenuItem('market'));
  };

  const openEntry = useCallback(
    async (entry: TokenRoomEntry) => {
      if (!ROOMS) return setListError(STORE_ROOM_NOTE);
      setOpening(entry.key);
      try {
        // chat/roomOpen.ts: a room I'm in (or own) opens at once; proving never holds the row for long.
        const res = await openTokenRoom(entry, {
          prove,
          startRoom: (key) => client.startTokenRoom(key),
          me: handle,
          ownToken: isOwnTokenKey(entry.key, listOwnTokens()),
        });
        if (res.kind === 'open') {
          const room = res.room;
          setRooms((cur) => cur?.map((r) => (r.ticker === room.ticker ? { ...r, unread: 0 } : r)) ?? cur);
          setIndexing(null);
          setOpen({ room, entry });
          return;
        }
        if (res.kind === 'indexing') {
          // Not an error: the indexer hasn't caught up with this token yet. Wait and retry.
          proved.current.delete(entry.key);
          setListError('');
          setIndexing((cur) =>
            cur && cur.entry.key === entry.key
              ? { ...cur, tries: cur.tries + 1 }
              : { entry, since: Date.now(), tries: 1 },
          );
          return;
        }
        const e = res.error;
        if (e instanceof ChatApiError && e.status === 401) return authLost();
        setIndexing(null);
        const refusal = e instanceof ChatApiError ? parseGateRefusal(e.data) : null;
        if (refusal)
          setLocked({ gate: refusal.gate, heldRaw: refusal.heldRaw, members: refusal.room?.members ?? null });
        else setListError(errText(e));
      } finally {
        setOpening('');
      }
    },
    [client, prove, authLost, handle],
  );

  // Still indexing: retry every 5s for ~3 minutes, then every 30s while this screen is open.
  useEffect(() => {
    if (!indexing) return;
    const t = window.setTimeout(() => void openEntry(indexing.entry), indexingRetryDelay(Date.now() - indexing.since));
    return () => window.clearTimeout(t);
  }, [indexing, openEntry]);

  // "Open room" from a Wallet / Market token page.
  useEffect(() => {
    if (!handle) return;
    const take = async () => {
      const key = takeChatRoom();
      if (!key) return;
      // A stalled wallet read must not hold the open (chat/roomOpen.ts PROVE_WAIT_MS).
      const held = (
        holdings ?? (await withTimeout(walletHoldings(apiContext), PROVE_WAIT_MS, 'Holdings').catch(() => []))
      ).filter((h) => `${h.kind}:${h.id}` === key);
      await withTimeout(prove(key), PROVE_WAIT_MS, 'Proving holdings').catch(() => undefined);
      const look = parseLookup(await client.tokenRoom(key).catch(() => null));
      // MNEE isn't in the 1Sat index: when the wallet sees nothing, trust bit-sign's own check.
      const fromServer = held.length ? null : holdingFromLookup(look);
      const list = buildTokenRoomList(fromServer ? [fromServer] : held, rooms ?? [], look ? { [key]: look } : {});
      if (list[0]) return void openEntry(list[0]);
      // Not held (or below the minimum): show the lock with the room's real terms.
      const gate = look?.gate ?? { key, symbol: held[0]?.symbol ?? 'TOKEN', dec: held[0]?.dec ?? 0, minRaw: '1' };
      setLocked({ gate, heldRaw: look?.heldRaw ?? held[0]?.amountRaw ?? null, members: look?.room?.members ?? null });
    };
    void take();
    return onTokenNav(() => void take());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handle]);

  // The public room about a token, from its row or page (chat/TokenTalk.tsx). By exact token id; the server enters me and
  // starts the room if nobody has. Only the latest tap opens.
  const [openingPublic, setOpeningPublic] = useState(false);
  const publicAsked = useRef('');
  useEffect(() => {
    if (!handle) return;
    const take = async () => {
      const id = takePublicRoom();
      if (!id) return;
      publicAsked.current = id;
      setListError('');
      setLocked(null);
      setOpen(null);
      setOpeningPublic(true);
      try {
        const r = await client.openTokenPublicRoom(id);
        if (publicAsked.current !== id) return;
        const metadata = { kind: 'open', open: { visibility: 'public' }, publicToken: { key: `bsv21:${id}` } };
        openOpenRoom(stubRoom(r.ticker, r.name, { metadata }));
        refresh();
      } catch (e) {
        if (publicAsked.current !== id) return;
        if (e instanceof ChatApiError && e.status === 401) return authLost();
        setListError(errText(e));
      } finally {
        if (publicAsked.current === id) setOpeningPublic(false);
      }
    };
    void take();
    return onTokenNav(() => void take());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handle]);

  // A tapped push notification (src/mobile/push): open the room by ticker once the lists have loaded.
  const [pushTicker, setPushTicker] = useState<string | null>(null);
  useEffect(() => {
    if (!handle) return;
    const take = () => {
      const t = takeRoomTicker(false);
      if (t) setPushTicker(t);
    };
    take();
    return onRoomTicker(take);
  }, [handle]);
  // The list may be the cached one, older than the room the push is about: fetch it fresh once before giving up, and
  // then open the room by its ticker anyway (the server checks membership). Dropping the tap silently is what the owner
  // hit on 28 Oct 2026.
  const pushRefetched = useRef<string | null>(null);
  useEffect(() => {
    if (!pushTicker || !rooms) return;
    const room = rooms.find((r) => r.ticker.toUpperCase() === pushTicker);
    if (!room) {
      if (pushRefetched.current !== pushTicker) {
        pushRefetched.current = pushTicker;
        void fetchRooms(client, identityAddress, 0).catch(() => {
          setPushTicker(null);
          openOpenRoom(stubRoom(pushTicker, `$${pushTicker}`, { metadata: {} }));
        });
        return;
      }
      setPushTicker(null);
      return openOpenRoom(stubRoom(pushTicker, `$${pushTicker}`, { metadata: {} }));
    }
    // Open rooms and private member rooms (a board room with a document to sign) open directly.
    if (isOpenRoom(room) || memberRooms([room]).length) {
      setPushTicker(null);
      return openOpenRoom(room);
    }
    const e = entries?.find((x) => x.room?.ticker.toUpperCase() === pushTicker);
    if (e) {
      setPushTicker(null);
      void openEntry(e);
    } else if (entries) {
      setPushTicker(null);
      setOpen({ room, entry: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pushTicker, rooms, entries]);

  /*
   * A link (/chat/<room>, a tapped room link) opens exactly the room it names, never another room gated on the same
   * token (RB, 6 Dec 2026: a project may have a public room AND a holders' room, each with its own address). The gate
   * checked is the room's own (metadata.tokenGate, or its public page), and bit-sign's gate for that room has the last
   * word (a refusal shows its lock). Unlike "Open room" from a token page, nothing here goes through pickRoomForToken.
   */
  /** A holders' room I'm in. */
  const openTokenRoomHere = (room: ChatRoom, gate: TokenGate) => {
    const t = room.ticker.toUpperCase();
    const listed = entries?.find((x) => x.room?.ticker.toUpperCase() === t);
    if (listed) return void openEntry(listed);
    const held = gateHeld[gate.key];
    const lock = lockedForMe(room, handle, held, gateLook[gate.key]);
    if (lock) return setLocked({ gate: lock, heldRaw: held ?? null, members: room.party_count ?? null });
    const k = parseTokenKey(gate.key);
    if (!k) return setOpen({ room, entry: null });
    const holding: Holding = { kind: k.kind, id: k.id, symbol: gate.symbol, dec: gate.dec, amountRaw: held ?? '0' };
    void openEntry({ key: gate.key, holding, status: 'member', room, gate, members: room.party_count ?? null });
  };
  /** A holders' room I'm not in. `still`: false once the visitor has moved on. */
  const openGatedRoom = async (act: GatedRoomAction, still: () => boolean = () => true) => {
    await withTimeout(prove(act.key), PROVE_WAIT_MS, 'Proving holdings').catch(() => undefined);
    const look = parseLookup(
      await withTimeout(client.tokenRoom(act.key), PROVE_WAIT_MS, 'Room lookup').catch(() => null),
    );
    if (!still()) return;
    const { room, gate } = gatedRoomTarget(act, look?.gate);
    const heldRaw = look?.heldRaw ?? null;
    // Its own minimum against bit-sign's count of what I hold; the issuer facts only if the lookup is about this room.
    const lock = lockedForMe(room, handle, heldRaw, lookupForRoom(look, act.ticker));
    if (lock) return setLocked({ gate: lock, heldRaw, members: act.members });
    try {
      // A gated open room: join it (bit-sign checks its gate when the room is read).
      await client.joinOpenRoom({ ticker: act.ticker });
      if (!still()) return;
      openOpenRoom({ ...room, metadata: { ...room.metadata, kind: 'open', open: { visibility: 'public' } } });
      return refresh();
    } catch (e) {
      if (e instanceof ChatApiError && e.status === 401) return authLost();
      const refusal = e instanceof ChatApiError ? parseGateRefusal(e.data) : null;
      if (refusal) return setLocked({ gate: refusal.gate, heldRaw: refusal.heldRaw, members: act.members });
      // Not an open room (404): a token's own holders' room. Open it by its own ticker.
      if (!(e instanceof ChatApiError && e.status === 404)) {
        leaveRoomPath();
        return setListError(errText(e));
      }
    }
    if (!still()) return;
    const k = parseTokenKey(act.key);
    if (!k) return setLocked({ gate, heldRaw, members: act.members });
    const holding: Holding = { kind: k.kind, id: k.id, symbol: gate.symbol, dec: gate.dec, amountRaw: heldRaw ?? '0' };
    void openEntry({ key: act.key, holding, status: 'join', room, gate, members: act.members });
  };

  // A tapped room or invite link (spaces/inviteLinks.ts → chat/roomLink.ts), like Telegram: an invite link is claimed
  // first (it is the key), then a room I'm in opens; otherwise the token room's lock, the store note, or bChatX's own
  // door in the bChatX frame. Never silently back to this list. Waits here until signed in (handle).
  const navigate = useNavigate();
  const routeRoomLink = async (req: RoomLinkRequest) => {
    let claimError = '';
    if (req.invite) {
      try {
        await client.claimRoomInvite(req.ref, req.invite);
      } catch (e) {
        if (e instanceof ChatApiError && e.status === 401) return authLost();
        claimError = errText(e);
      }
    }
    // Fresh: the room may be new to me (just claimed, or newer than the cached list).
    const all = await fetchRooms(client, identityAddress, 0).catch(() => rooms ?? []);
    const room = findLinkedRoom(all, req.ref);
    if (room) {
      const act = linkedRoomAction(room, ROOMS);
      if (act.kind === 'dm') return requestRoomByTicker(act.ticker, true);
      if (act.kind === 'open') return openOpenRoom(room);
      if (act.kind === 'token') {
        const gate = roomTokenGate(room.metadata);
        return gate ? openTokenRoomHere(room, gate) : setOpen({ room, entry: null });
      }
      if (act.kind === 'note') return setListError(STORE_ROOM_NOTE);
      return setOpen({ room, entry: null });
    }
    // Not mine. A private room has no public page (404): that's bChatX's door too.
    const page = parsePage(await client.roomPage(req.ref).catch(() => null));
    const act = nonMemberAction(req, page?.kind === 'room' ? page : null, ROOMS);
    if (act.kind === 'token') {
      // That room, by its own name and gate; never the token's other rooms.
      const named = page?.kind === 'room' ? roomUrlAction(req.ref, null, page, ROOMS) : null;
      if (named?.kind === 'gated') return openGatedRoom(named);
      return openBchatxDoor(roomDoorPath(req.ref, null, !!page), navigate);
    }
    if (act.kind === 'note') return setListError(STORE_ROOM_NOTE);
    if (claimError) setListError(claimError);
    openBchatxDoor(act.path, navigate);
  };
  const routeRoomLinkRef = useRef(routeRoomLink);
  routeRoomLinkRef.current = routeRoomLink;
  useEffect(() => {
    if (!handle) return;
    const take = () => {
      const r = takeRoomLink();
      if (r) void routeRoomLinkRef.current(r).catch((e) => setListError(errText(e)));
    };
    take();
    return onRoomLink(take);
  }, [handle]);

  /*
   * Every room has its own address (chat/roomUrl.ts; RB, 6 Dec 2026): /m/chat/<room> in the app, /chat/<room> in the
   * address bar. Opening a room moves to it, closing goes back to /m/chat, and arriving on one (a pasted link, a
   * reload, the browser's Back/Forward) opens or closes the room to match. This page stays mounted while other pages
   * show (phone/pager.tsx), so it only acts while the path is one of Chat's.
   */
  const urlRoomRef = chatPath?.kind === 'room' ? chatPath.ref : null;
  const onChat = !!chatPath;
  /** /chat/<x> that names no room I can open: "No room called X". */
  const [missingRoom, setMissingRoom] = useState<string | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const urlRoomNow = useRef(urlRoomRef);
  urlRoomNow.current = urlRoomRef;
  const leaveRoomPath = useCallback(() => {
    if (roomRefFromPath(chatLocation.pathname)) navigate(CHAT_ROUTE, { replace: true });
  }, [chatLocation.pathname, navigate]);
  const routeRoomUrl = async (ref: string) => {
    if (!isValidRoomRef(ref)) return setMissingRoom(ref);
    // The cached list first (instant for my own rooms); a fresh one only when the room isn't in it.
    const cached = findLinkedRoom(rooms ?? [], ref);
    const mine =
      cached ??
      findLinkedRoom(
        await withTimeout(fetchRooms(client, identityAddress, 0), PROVE_WAIT_MS, 'Rooms').catch(() => rooms ?? []),
        ref,
      );
    // A private address is never looked up for someone outside the room.
    const page =
      mine || isPrivateRef(ref)
        ? null
        : parsePage(await withTimeout(client.roomPage(ref), PROVE_WAIT_MS, 'Room page').catch(() => null));
    // Moved on while this was looked up (Back, another room): leave it.
    if (urlRoomNow.current !== ref) return;
    const act = roomUrlAction(ref, mine, page?.kind === 'room' ? page : null, ROOMS);
    switch (act.kind) {
      case 'dm':
        // 1:1s have no address: the list's URL, and the DMs page opens it.
        navigate(CHAT_ROUTE, { replace: true });
        return requestRoomByTicker(act.ticker, true);
      case 'open':
        return openOpenRoom(mine!);
      case 'plain':
        return setOpen({ room: mine!, entry: null });
      // This room and its own gate (chat/roomOpen.ts openTokenRoom via openEntry: never hangs on "opening").
      case 'token-room':
        return openTokenRoomHere(act.room, act.gate);
      case 'gated':
        return openGatedRoom(act, () => urlRoomNow.current === ref);
      case 'note':
      case 'gated-note':
        leaveRoomPath();
        return setListError(STORE_ROOM_NOTE);
      case 'join':
        try {
          await client.joinOpenRoom({ ticker: act.ticker });
        } catch (e) {
          if (e instanceof ChatApiError && e.status === 401) return authLost();
          const refusal = e instanceof ChatApiError ? parseGateRefusal(e.data) : null;
          if (refusal)
            return setLocked({ gate: refusal.gate, heldRaw: refusal.heldRaw, members: refusal.room?.members ?? null });
          const door = passNeededOf(e, act.ticker);
          leaveRoomPath();
          if (door) return setPassDoor(door);
          return setListError(errText(e));
        }
        openOpenRoom(
          stubRoom(act.ticker, act.name, {
            party_count: (act.members ?? 0) + 1,
            metadata: { kind: 'open', open: { visibility: 'public' } },
          }),
        );
        return refresh();
      case 'door':
        return openBchatxDoor(act.path, navigate);
      default:
        return setMissingRoom(ref);
    }
  };
  const routeRoomUrlRef = useRef(routeRoomUrl);
  routeRoomUrlRef.current = routeRoomUrl;
  // The address → the room on show.
  const lastUrlRoom = useRef<string | null>(null);
  useEffect(() => {
    if (!onChat) {
      lastUrlRoom.current = null;
      return;
    }
    const was = lastUrlRoom.current;
    lastUrlRoom.current = urlRoomRef;
    if (!urlRoomRef) {
      setMissingRoom(null);
      // Back to the list (the browser's Back, or anything else that moved the address): close the room it named.
      const cur = openRef.current;
      if (was && cur && roomMatchesRef(cur.room, was)) setOpen(null);
      return;
    }
    // Not signed in to chat yet: tried again once the session is ready (ChatSessionViews shows that step).
    if (!handle) {
      lastUrlRoom.current = null;
      return;
    }
    const cur = openRef.current;
    if (cur && roomMatchesRef(cur.room, urlRoomRef)) return;
    setMissingRoom(null);
    void routeRoomUrlRef.current(urlRoomRef).catch((e) => setListError(errText(e)));
  }, [onChat, urlRoomRef, handle]);
  // The room on show → the address.
  const openRoute = open ? roomRoute(open.room, !!open.entry) : null;
  const shownRoute = useRef<string | null>(null);
  useEffect(() => {
    const prev = shownRoute.current;
    shownRoute.current = openRoute;
    if (!onChat) return;
    const cur = openRef.current;
    if (openRoute && cur) {
      if (!roomMatchesRef(cur.room, urlRoomRef)) navigate(openRoute, { replace: !!urlRoomRef });
      return;
    }
    if (!cur && prev && urlRoomRef) navigate(CHAT_ROUTE);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the room on show (or Chat itself) changes
  }, [openRoute, onChat]);

  /** One token room row (unchanged from the token-only list). */
  const renderTokenRow = ({ e, invite }: (typeof shown)[number]) => {
    const title = entryTitle(e, e.room) ?? `$${e.gate.symbol}`;
    const personal = personalOf(e);
    if (invite === 'invite' && personal && ROOMS) {
      return (
        <li key={e.key} className="flex items-center gap-3 px-4 py-[10px]">
          <Avatar title={e.gate.symbol} roomKey={e.key} />
          <div className="flex-1 min-w-0">
            <div className={`text-[15px] font-semibold text-white ${ELLIPSIS}`}>{inviteLine(personal)}</div>
            <div className={`text-[12px] ${ELLIPSIS}`} style={{ color: MUTED }}>
              {title} · {e.members ?? 0} holder{e.members === 1 ? '' : 's'}
            </div>
          </div>
          <button
            onClick={() => acceptInvite(e)}
            disabled={!!opening}
            className="rounded-xl px-3 py-1 text-xs font-bold"
            style={{ background: GOLD, color: '#1a1300' }}
          >
            Join
          </button>
          <button
            onClick={() => ignoreInvite(e.key)}
            className="rounded-xl px-3 py-1 text-xs font-bold text-white"
            style={{ background: PANEL }}
          >
            Ignore
          </button>
        </li>
      );
    }
    const unread = e.status === 'member' ? (e.room?.unread ?? 0) : 0;
    const rowKey = e.status === 'member' && e.room ? roomKeyOf(e.room.ticker) : null;
    const muted = !!rowKey && isMuted(prefs, rowKey);
    const sub = !ROOMS
      ? STORE_ROOM_NOTE
      : e.status === 'start'
        ? 'Tap to open the room'
        : e.status === 'join'
          ? `${e.members ?? 0} holder${e.members === 1 ? '' : 's'} · tap to join`
          : e.room
            ? previewText(e.room, handle || '')
            : '';
    return (
      <li key={e.key}>
        {wrapRow(
          rowKey && e.room ? { key: rowKey, ticker: e.room.ticker, title, at: roomActivity(e.room), unread } : null,
          <button
            onClick={() => void openEntry(e)}
            disabled={!!opening || !ROOMS}
            className="w-full flex items-center gap-3 px-4 py-[10px] text-left active:bg-[#111]"
            style={{ background: BG }}
          >
            <Avatar title={e.gate.symbol} roomKey={e.key} />
            <div className="flex-1 min-w-0 pb-[10px] -mb-[10px]" style={{ borderBottom: `1px solid ${LINE}` }}>
              <div className="flex items-baseline gap-2">
                <span className={`flex-1 flex items-center gap-1 text-[15px] font-semibold text-white ${ELLIPSIS}`}>
                  <span className={ELLIPSIS}>{title}</span>
                  <Coins size={12} color={GOLD} className="shrink-0" aria-label="Token holders only" />
                  <MutedMark muted={muted} />
                </span>
                <span className="text-[11px] shrink-0" style={{ color: unread && !muted ? GOLD : MUTED }}>
                  {opening === e.key
                    ? 'opening…'
                    : e.room
                      ? listTimeLabel(e.room.last_message?.created_at ?? e.room.updated_at)
                      : ''}
                </span>
              </div>
              <div className="flex items-center gap-2 mt-[2px]">
                {e.holding.amountRaw !== '0' && (
                  <span
                    className="shrink-0 inline-flex items-center gap-1 rounded-full px-2 py-[1px] text-[10px] font-bold"
                    style={{ background: '#2a2208', color: GOLD, border: '1px solid #3a2f0c' }}
                  >
                    <Coins size={10} /> {amountLabel(e.holding.amountRaw, e.gate)}
                  </span>
                )}
                <span className={`flex-1 text-[13px] ${ELLIPSIS}`} style={{ color: MUTED }}>
                  {sub}
                </span>
                <RowBadge
                  unread={unread}
                  marked={!!rowKey && isMarked(prefs, rowKey)}
                  muted={muted}
                  pinned={!!rowKey && isPinned(prefs, rowKey)}
                />
              </div>
            </div>
          </button>,
        )}
      </li>
    );
  };

  /**
   * Rooms I'm in but lack the token for: never opened, shown as a locked card with the terms. Under Public rooms in
   * a store build (unsplit, as before); under Holders once split, titled "$X holders".
   */
  const lockedOpenList = lockedOpen.length > 0 && (
    <ul className="w-full">
      {lockedOpen.map((r) => {
        const g = roomTokenGate(r.metadata);
        const name = listFilter && g ? gatedRoomTitle(r.name, g.symbol) : r.name || `$${r.ticker}`;
        return (
          <li key={`locked:${r.ticker}`}>
            <button
              onClick={() => openOpenRoom(r)}
              className="w-full flex items-center gap-3 px-4 py-[10px] text-left active:bg-[#111]"
              data-locked-room={r.ticker}
            >
              <Avatar title={name} src={roomIcon(r)} />
              <div className="flex-1 min-w-0">
                <div className={`flex items-center gap-1 text-[15px] font-semibold text-white ${ELLIPSIS}`}>
                  <span className={ELLIPSIS}>{name}</span>
                  <Lock size={12} color={MUTED} className="shrink-0" />
                </div>
                <div className={`text-[12px] ${ELLIPSIS}`} style={{ color: MUTED }}>
                  {g ? lockedLine(g, !!roomOwnerOrigin(r.metadata)) : ''}
                </div>
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );

  return (
    <div
      className="bw-chatlist flex w-full flex-col items-center overflow-x-hidden overflow-y-auto pb-36"
      style={{ height: '100%', background: BG }}
      onScroll={onListScroll}
    >
      <PullToRefresh onRefresh={refresh} disabled={!handle} />
      <TopNav />
      <div className="w-full pt-16 flex flex-col">
        <SegmentRow>{header}</SegmentRow>
        <SegmentTitle title="Chatrooms">
          {handle && (
            <span className="mr-1 flex flex-col items-end leading-tight">
              <span className="text-[12px] font-semibold text-white">{myName || `$${handle}`}</span>
              {myName && (
                <span className="text-[10px]" style={{ color: MUTED }}>
                  ${handle}
                </span>
              )}
            </span>
          )}
        </SegmentTitle>

        {!online && (
          <div
            className="mx-4 mb-2 flex items-center gap-2 rounded-xl px-3 py-2 text-xs"
            style={{ background: '#1a1408', color: '#e6c76a' }}
          >
            <WifiOff size={14} /> You're offline. Chatrooms will refresh when you reconnect.
          </div>
        )}

        {handle && (rooms?.length ?? 0) + publicRooms.length > 4 && (
          <div
            className="mx-4 mb-2 flex items-center gap-2 rounded-xl px-3"
            style={{ background: PANEL, border: `1px solid ${LINE}` }}
          >
            <Search size={15} color={MUTED} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search chatrooms"
              className="flex-1 bg-transparent py-2 text-sm text-white outline-none"
            />
            {query && (
              <button onClick={() => setQuery('')} aria-label="Clear">
                <X size={14} color={MUTED} />
              </button>
            )}
          </div>
        )}

        {!handle && (
          <ChatSessionPlaceholder
            state={session}
            label="Loading chatrooms"
            onRetry={retrySession}
            onClaimed={finishClaim}
            onTurnOn={() => void turnChatOn(apiContext)}
          />
        )}

        {handle && (
          <div className="px-4 pb-1 flex gap-2">
            <button
              onClick={() => setNewRoom(true)}
              className="flex-1 rounded-2xl px-4 py-2 text-sm font-bold inline-flex items-center justify-center gap-1"
              style={{ background: GOLD, color: '#1a1300' }}
            >
              <Plus size={16} strokeWidth={2.6} /> New Room
            </button>
            {BSPACES_ENABLED && (
              <button
                onClick={() => setNewSpace(true)}
                className="flex-1 rounded-2xl px-4 py-2 text-sm font-bold inline-flex items-center justify-center gap-1"
                style={{ border: `1px solid ${GOLD}`, color: GOLD }}
              >
                <Plus size={16} strokeWidth={2.6} /> New Space
              </button>
            )}
          </div>
        )}
        {handle && rooms === null && !listError && <SkeletonRows label="Loading chatrooms" />}
        {handle && openingPublic && (
          <div className="flex justify-center py-3">
            <BPulse size={20} label="Opening the public room" />
          </div>
        )}
        {handle && indexing && (
          <div
            className="mx-4 mt-3 mb-1 flex items-center gap-3 rounded-xl px-3 py-3 text-xs"
            style={{ background: PANEL, border: `1px solid ${LINE}`, color: MUTED }}
          >
            <BPulse size={16} />
            <span className="flex-1">{indexingMessage(Date.now() - indexing.since)}</span>
            <button onClick={() => setIndexing(null)} aria-label="Stop waiting">
              <X size={14} color={MUTED} />
            </button>
          </div>
        )}
        {handle && listError && (
          <div className="text-center text-xs pt-4 px-6 text-[#F97066]">
            {listError}
            <div>
              <button onClick={refresh} className="mt-2 underline" style={{ color: GOLD }}>
                Try again
              </button>
            </div>
          </div>
        )}

        {/* The Help Desk card stays pinned above the filters, whichever is picked. */}
        {handle && rooms && (
          <>
            {helpDeskPinned && (
              <LoungeCard
                client={client}
                room={(rooms ?? []).find((r) => isLounge(r.ticker)) ?? null}
                me={handle}
                preview={(() => {
                  const r = (rooms ?? []).find((x) => isLounge(x.ticker));
                  return r ? previewText(r, handle) : '';
                })()}
                onOpen={() => void openLounge(false)}
                onJoin={() => void openLounge(true)}
                onUnpin={() => setHelpDeskUnpinned(true)}
              />
            )}
          </>
        )}
        {BSPACES_ENABLED && ROOMS && handle && rooms && (
          <RoomFilterChips value={roomFilter} onChange={setRoomFilter} companies={hasCompanies} />
        )}
        {BSPACES_ENABLED && ROOMS && handle && rooms && roomFilter === 'spaces' && !searching && (
          <SpacesRoomList
            client={client}
            me={handle}
            items={tokenMine.flatMap(({ e }) =>
              e.room
                ? [{ key: e.key, ticker: e.room.ticker, title: entryTitle(e, e.room) ?? `$${e.gate.symbol}` }]
                : [],
            )}
            onOpen={(key) => {
              const hit = tokenMine.find(({ e }) => e.key === key);
              if (hit) void openEntry(hit.e);
            }}
          />
        )}

        {handle && rooms && (!BSPACES_ENABLED || roomFilter !== 'spaces' || searching) && (
          <>
            <ListLabel>
              {bappsView
                ? 'Your bApp rooms'
                : listFilter === 'holders'
                  ? 'Your rooms for token holders'
                  : listFilter === 'companies'
                    ? 'Your companies'
                    : 'Your rooms'}
            </ListLabel>
            {yours.length === 0 && archivedShown.length === 0 && (
              <p className="px-4 pb-2 text-xs" style={{ color: MUTED }}>
                {bappsView
                  ? 'No bApp rooms yet. Every bApp’s room is below.'
                  : listFilter === 'holders'
                    ? 'You’re not in a room for token holders yet.'
                    : listFilter === 'companies'
                      ? 'You’re not in a company’s room yet.'
                      : 'You haven’t joined any rooms yet. Pick a public room below or start your own.'}
              </p>
            )}
            <ul className="w-full">
              {/* No paid room rows (RB, 6 Dec 2026): rooms are free; listing a token on 1Sat is paid inside
                  its room (RoomIndexCard) and on the token page, never as a row here. */}
              <ArchivedGroup
                identity={handle}
                count={archivedShown.length}
                unread={archivedShown.reduce(
                  (n, y) => n + ((y.kind === 'open' ? y.room.unread : y.item.e.room?.unread) ?? 0),
                  0,
                )}
              >
                {archivedShown.map(renderYour)}
              </ArchivedGroup>
              {yoursShown.map(renderYour)}
            </ul>
            {!bappsView && (!listFilter || listFilter === 'all') && (
              <FollowedChannels channels={followedChannels} onOpen={setChannelTicker} Label={ListLabel} />
            )}

            {bappsView && (
              <>
                <ListLabel>Every bApp room</ListLabel>
                <BappRoomCards
                  me={handle ?? null}
                  memberTickers={bappMembers}
                  onOpen={openBapp}
                  onJoinFree={joinFreeBapp}
                  wide={bappsWide}
                />
              </>
            )}
            {showPublic && <ListLabel>Public rooms</ListLabel>}
            {showPublic && browseShown.length === 0 && (listFilter || lockedOpen.length === 0) && (
              <p className="px-4 pb-2 text-xs" style={{ color: MUTED }}>
                {query ? 'No public rooms match.' : 'No other public rooms right now. Start one.'}
              </p>
            )}
            {/* Split (bWalletX): a room I lack the token for is a holders room, listed under Holders below. */}
            {showPublic && !listFilter && lockedOpenList}
            <ul className="w-full">
              {(showPublic ? browseShown : []).map((r) => (
                <li key={r.ticker} className="flex items-center gap-3 px-4 py-[10px]">
                  <Avatar title={r.name} />
                  <div className="flex-1 min-w-0">
                    <div className={`flex items-center gap-1 text-[15px] font-semibold text-white ${ELLIPSIS}`}>
                      <span className={ELLIPSIS}>{listFilter ? plainRoomName(r.name, r.ticker) : r.name}</span>
                      {r.official && <ShieldCheck size={14} color={GOLD} className="shrink-0" />}
                      {listFilter && !isLounge(r.ticker) && <PublicMark />}
                    </div>
                    <div className={`text-[12px] ${ELLIPSIS}`} style={{ color: MUTED }}>
                      {r.memberCount} member{r.memberCount === 1 ? '' : 's'}
                      {r.description ? ` · ${r.description}` : ''}
                    </div>
                  </div>
                  <button
                    onClick={() => void joinPublic(r)}
                    disabled={!!opening}
                    className="rounded-xl px-3 py-1 text-xs font-bold disabled:opacity-50"
                    style={{ background: GOLD, color: '#1a1300' }}
                  >
                    {opening === r.ticker ? '…' : 'Join'}
                  </button>
                </li>
              ))}
            </ul>

            {/* Holders rooms: full build only. The store build hides the section entirely (storeBuild.ts). */}
            {showHolders && (
              <>
                <ListLabel>Rooms for token holders</ListLabel>
                {listFilter && lockedOpenList}
                <ul className="w-full">
                  {browseHolders.map((r) => (
                    <li key={r.ticker} className="flex items-center gap-3 px-4 py-[10px]">
                      <Avatar title={r.name} />
                      <div className="flex-1 min-w-0">
                        <div className={`flex items-center gap-1 text-[15px] font-semibold text-white ${ELLIPSIS}`}>
                          <span className={ELLIPSIS}>{gatedRoomTitle(r.name, r.gateSymbol ?? r.ticker)}</span>
                          <Coins size={12} color={GOLD} className="shrink-0" aria-label="Token holders only" />
                        </div>
                        <div className={`text-[12px] ${ELLIPSIS}`} style={{ color: MUTED }}>
                          {holdersLabel(r.gateSymbol ?? r.ticker)} · {r.memberCount} member
                          {r.memberCount === 1 ? '' : 's'}
                        </div>
                      </div>
                      <button
                        onClick={() => void joinPublic(r)}
                        disabled={!!opening}
                        className="rounded-xl px-3 py-1 text-xs font-bold disabled:opacity-50"
                        style={{ background: GOLD, color: '#1a1300' }}
                      >
                        {opening === r.ticker ? '…' : 'Join'}
                      </button>
                    </li>
                  ))}
                </ul>
                {entries === null && <SkeletonRows count={3} label="Loading rooms" />}
                {entries &&
                  entries.length === 0 &&
                  browseHolders.length === 0 &&
                  (!listFilter || lockedOpen.length === 0) && (
                    <div className="px-8 pt-4 pb-6 text-center">
                      <p className="text-sm text-white font-semibold">No rooms for token holders yet</p>
                      <p className="text-xs mt-1" style={{ color: MUTED }}>
                        Rooms that let in holders of a token you have appear here.
                      </p>
                      <NotInRegion className="mt-3" />
                      {MARKET_ENABLED && market && (
                        <button
                          onClick={() => handleSelect(asMenuItem('market'))}
                          className="mt-4 rounded-2xl px-5 py-2 text-sm font-bold inline-flex items-center gap-2"
                          style={{ background: GOLD, color: '#1a1300' }}
                        >
                          <ShoppingCart size={15} /> {marketLabel()}
                        </button>
                      )}
                    </div>
                  )}
                {entries && entries.length > 0 && tokenOtherShown.length === 0 && browseHolders.length === 0 && (
                  <p className="px-4 pb-2 text-xs" style={{ color: MUTED }}>
                    You’re in the holders room of every token you hold. They’re under Your rooms.
                  </p>
                )}
                <ul className="w-full">{tokenOtherShown.map(renderTokenRow)}</ul>
              </>
            )}
          </>
        )}
      </div>

      {locked && (
        <LockedRoom
          gate={locked.gate}
          heldRaw={locked.heldRaw}
          members={locked.members}
          onBuy={market && !isDirectoryOnly(locked.gate.key) ? () => buy(locked.gate.key) : null}
          onClose={() => {
            setLocked(null);
            leaveRoomPath();
          }}
        />
      )}
      {passDoor &&
        (RoomPassSheet ? (
          <Suspense fallback={null}>
            <RoomPassSheet
              key={passDoor.ticker}
              client={client}
              door={passDoor}
              code={passDoor.code}
              onIn={() => {
                const d = passDoor;
                setPassDoor(null);
                setOpen({
                  room: {
                    ...stubRoom(d.ticker, d.name ?? d.ticker, {
                      metadata: { kind: 'open', open: { visibility: 'public' }, roomPass: true },
                    }),
                    ...(rooms ?? []).find((r) => r.ticker === d.ticker),
                    pass_locked: false,
                  },
                  entry: null,
                });
                refresh();
              }}
              onClose={() => setPassDoor(null)}
            />
          </Suspense>
        ) : (
          <Sheet title={passDoor.name || `$${passDoor.ticker}`} onClose={() => setPassDoor(null)}>
            <p className="text-sm text-white text-center pb-2 m-0">{passDoor.text}</p>
          </Sheet>
        ))}
      {missingRoom !== null && (
        <Sheet
          title="Room not found"
          onClose={() => {
            setMissingRoom(null);
            leaveRoomPath();
          }}
        >
          <div className="flex flex-col items-center text-center gap-2 pb-2">
            <p className="text-base font-bold text-white break-all">No room called {shownRef(missingRoom) || 'that'}</p>
            <p className="text-xs" style={{ color: MUTED }}>
              Check the link with whoever sent it.
            </p>
            <button
              onClick={() => {
                setMissingRoom(null);
                leaveRoomPath();
              }}
              className="mt-2 w-full rounded-2xl py-3 font-bold"
              style={{ background: GOLD, color: '#1a1300' }}
            >
              Back to Chat
            </button>
          </div>
        </Sheet>
      )}
      {open && handle && (
        <Conversation
          key={open.room.ticker}
          shareUrl={roomShareUrl(openRoomView ?? open.room, !!open.entry)}
          client={client}
          room={openRoomView ?? open.room}
          entry={open.entry}
          autoJoinSpace={!!open.joinSpace}
          initialDraft={open.draft}
          onChannel={open.entry && channelsEnabled() ? setChannelTicker : null}
          me={handle}
          online={online}
          onAuthLost={authLost}
          onInvite={open.entry && open.entry.key.startsWith('bsv21:') ? () => setInviting(true) : null}
          onXInvites={xManage && xManage === open.room.ticker ? () => setXInvites(true) : null}
          onBans={!openTicker && open.entry ? () => setRoomSettings(true) : null}
          onMarket={
            MARKET_ENABLED && market && open.entry?.key.startsWith('bsv21:') ? () => buy(open.entry!.key) : null
          }
          onBounties={openTicker ? null : () => setShowBounties(true)}
          openRoom={
            openTicker
              ? {
                  closed: card?.closed ?? openInfo(open.room)?.closed ?? false,
                  visibility: card?.visibility ?? openInfo(open.room)?.visibility ?? 'public',
                  onInfo: () => setShowInfo(true),
                }
              : null
          }
          hidden={hidden}
          onMessageMenu={setMsgMenu}
          onPassNeeded={(door, renew) => {
            if (!renew) setOpen(null);
            setPassDoor(door);
            if (!renew) refresh();
          }}
          onLocked={(r) => {
            setOpen(null);
            setLocked({ gate: r.gate, heldRaw: r.heldRaw, members: r.room?.members ?? null });
            refresh();
          }}
          onBack={() => {
            setOpen(null);
            refresh(true);
          }}
        />
      )}
      {channelTicker && channelsEnabled() && (
        <ChannelScreen
          key={channelTicker}
          api={channelsApi}
          ticker={channelTicker}
          myHandle={handle}
          onBack={() => setChannelTicker(null)}
          onHidden={() => setChannelTicker(null)}
          onDiscuss={(room, draft) => void discussInRoom(room, draft)}
          onFollowChange={() => setFollowReload((n) => n + 1)}
        />
      )}
      {NewSpaceSheet && newSpace && handle && (
        <Suspense fallback={null}>
          <NewSpaceSheet
            client={client}
            me={handle}
            rooms={rooms ?? []}
            onClose={() => setNewSpace(false)}
            onNewRoom={() => {
              setNewSpace(false);
              setNewRoom(true);
            }}
          />
        </Suspense>
      )}
      {newRoom && handle && (
        <NewRoomSheet
          client={client}
          onClose={() => setNewRoom(false)}
          onDone={(r) => {
            setNewRoom(false);
            // The creator is the room's admin: say so, or the room's "Start a Space" bar stays hidden.
            openOpenRoom(stubRoom(r.ticker, r.name, { created_by_handle: handle }));
            refresh();
          }}
          onPassNeeded={(door) => {
            setNewRoom(false);
            setPassDoor(door);
          }}
        />
      )}
      {showInfo && open && card && handle && (
        <OpenRoomSheet
          client={client}
          card={card}
          me={handle}
          whoCanEnter={
            !TOKEN_ROOMS_ENABLED || !RoomGatePicker || card.official ? null : card.role === 'owner' && !card.closed ? (
              <Suspense fallback={null}>
                {/* One door or the other: a room is entered with a token, or with a pass, never both. */}
                {RoomPassPicker && !roomTokenGate(openRoomView?.metadata) && (
                  <RoomPassPicker client={client} ticker={card.ticker} onSaved={() => (reloadCard(), refresh())} />
                )}
                {!isPaidRoom(openRoomView?.metadata) && (
                  <RoomGatePicker
                    client={client}
                    ticker={card.ticker}
                    gate={roomTokenGate(openRoomView?.metadata)}
                    holdings={listHoldings}
                    ownTokens={listOwnTokens()}
                    onSaved={(gate) => {
                      setSavedGate({ ticker: card.ticker, gate });
                      reloadCard();
                      refresh();
                    }}
                  />
                )}
              </Suspense>
            ) : (
              (() => {
                const g = roomTokenGate(openRoomView?.metadata);
                return g ? (
                  <p className="text-xs mb-3 inline-flex items-center gap-1.5" style={{ color: GOLD }}>
                    <Coins size={12} /> {whoCanEnterLine(g)}
                  </p>
                ) : null;
              })()
            )
          }
          paid={isPaidRoom(openRoomView?.metadata)}
          onBans={() => setBanning(true)}
          onClose={() => setShowInfo(false)}
          onChanged={reloadCard}
          onLeft={() => {
            setShowInfo(false);
            setOpen(null);
            refresh();
          }}
        />
      )}
      {msgMenu && open && handle && (
        <MessageMenu
          client={client}
          ticker={open.room.ticker}
          message={msgMenu}
          me={handle}
          canDelete={!!openTicker && isStaff(card) && !card?.closed}
          onDeleted={() => setHidden((cur) => new Set(cur).add(msgMenu.id))}
          onBlock={blockUser}
          onClose={() => setMsgMenu(null)}
        />
      )}
      {(roomSettings || roomSetupOffer) && open?.entry && (
        <RoomSettingsSheet
          client={client}
          ctx={apiContext}
          me={handle ?? ''}
          ticker={open.room.ticker}
          entry={open.entry}
          setup={!roomSettings && roomSetupOffer}
          onSell={MARKET_ENABLED && market ? () => sellTickets(open.entry!.key) : null}
          onBans={() => {
            setRoomSettings(false);
            setRoomSetupOffer(false);
            setBanning(true);
          }}
          onClose={closeRoomSettings}
        />
      )}
      {banning && open && (
        <BansSheet
          client={client}
          ticker={open.room.ticker}
          paid={isPaidRoom(openRoomView?.metadata)}
          onClose={() => setBanning(false)}
        />
      )}
      {showBounties && open && handle && (
        <BountiesSheet
          client={client}
          room={open.room}
          entry={open.entry}
          me={handle}
          onClose={() => setShowBounties(false)}
        />
      )}
      {XInvitesSheet && xInvites && open?.entry && xManage === open.room.ticker && (
        <Suspense fallback={null}>
          <XInvitesSheet
            client={client}
            ctx={apiContext}
            ticker={open.room.ticker}
            roomName={roomTitle(open.room, handle ?? '')}
            gate={open.entry.gate}
            onClose={() => setXInvites(false)}
          />
        </Suspense>
      )}
      {XInviteClaim && xClaim && (
        <Suspense fallback={null}>
          <XInviteClaim
            client={client}
            ctx={apiContext}
            link={xClaim}
            identityAddress={identityAddress ?? ''}
            onClose={() => setXClaim(null)}
            onOpenRoom={(ticker) => {
              setXClaim(null);
              refresh();
              void client
                .roomPage(ticker)
                .then(parsePage)
                .then((p) => {
                  const key = p?.kind === 'room' ? p.gate?.key : null;
                  if (key) requestChatRoom(key);
                })
                .catch(() => undefined);
            }}
          />
        </Suspense>
      )}
      {inviting && open?.entry && (
        <InviteSheet
          client={client}
          ticker={open.room.ticker}
          roomName={roomTitle(open.room, handle ?? '')}
          entry={open.entry}
          onClose={() => setInviting(false)}
        />
      )}
    </div>
  );
};

/** A 1:1 conversation for the DMs segment: the same view, without token-room extras. */
const DmConversation = (p: DmConversationProps) => (
  <Conversation
    {...p}
    entry={null}
    onLocked={() => p.onBack()}
    onPassNeeded={() => p.onBack()}
    onInvite={null}
    onBans={null}
    onBounties={null}
    bell={false}
    peer={dmPeer(p.room, p.me)}
  />
);

const ChatPage = () => (
  <>
    <ChatTabs
      rooms={(header) => <RoomsPage header={header} />}
      dms={(header) => <DmsPage header={header} Conversation={DmConversation} />}
    />
    <UndoToastHost />
    <NativeChatMount />
  </>
);

export default ChatPage;
/** For the dev-only sample-data preview (screenshots); not used by the app. */
export { Conversation as ChatConversation };
