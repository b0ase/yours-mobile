/**
 * bSpaces: the full-screen Space view (docs/BSPACES-PLAN.md). Stage on top (video tiles or avatars
 * with speaking rings), audience count, the hand queue for the host, controls at the bottom, and the
 * room chat as a slide-up panel (a side panel in landscape).
 *
 * The state half is bit-sign's rooms/[ticker]/space (polled; member-gated, so a token room's holding
 * check is the gate) and the media half is LiveKit via /space/token, which bit-sign mints only for a
 * member who has joined, with publish rights read from their participant row.
 */
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Camera,
  CameraOff,
  ChevronDown,
  Hand,
  Maximize2,
  MessageSquare,
  Monitor,
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  PhoneOff,
  Radio,
  RefreshCw,
  Send,
  Share2,
  Smartphone,
  QrCode,
  Users,
  X,
} from 'lucide-react';
import { useBackClose } from '../backStack';
import { isAdminRefusal as adminRefusal } from '../chat/autoClaim';
import { ChatApiError, type BchatClient } from '../chat/api';
import { latestCursor, mergeMessages, type ChatMessage } from '../chat/messages';
import { canBroadcastScreen, SpaceMedia, type Facing } from './media';
import { BroadcastSheet } from './BroadcastSheet';
import { profileUrlOf } from './broadcast';
import { rejoinWithBackoff, SpaceOverError } from './reconnect';
import { useOnResume } from '../permissions/useOnResume';
import { MediaPermissionNote } from '../permissions/MediaPermissionNote';
import { SpeakerGrid } from './SpeakerGrid';
import { offStageCameras, type ScreenFeed } from './stageTiles';
import { isPermissionDenied, type MediaKind } from '../permissions/mediaPermission';
import {
  audienceCount,
  audienceLine,
  elapsed,
  handQueue,
  isOnStage,
  myChange,
  parseSpaceState,
  parseSpaceToken,
  stageOf,
  supportedTransport,
  type Participant,
  type SpaceState,
} from './model';
import { inviteShareText, parsePage } from './invite';
import { GreenRoomSheet, RecordingBadge, TranscribingBadge } from './GreenRoom';
import { ConsentSheet } from './ConsentSheet';
import {
  NOT_TRANSCRIBED,
  OFF as TRANSCRIPTION_OFF,
  TRANSCRIPTION_MODES,
  needsListenNotice,
  needsSpeakChoice,
  type TranscriptionMode,
} from './transcription';
import { APP_NAME, TRANSCRIPTION_ENABLED } from '../storeBuild';
import {
  applyParticipantsReply,
  defaultJoinAs,
  joinAsSpeakerOutcome,
  mayModerate,
  mayRaiseHand,
  moderatable,
  reportable,
  parseGreenRoom,
  takeStageNote,
  wantsWakeLock,
  type GreenRoom,
} from './model';
import { ModeratorsSheet } from './ModeratorsSheet';
import { SpaceVideoPlayer } from './SpaceVideoPlayer';
import { ScreenAwake, wakeLockSupported } from './wakeLock';
import {
  alwaysHereCaption,
  isAlwaysOpenTicker,
  mayEndSpace,
  parseRoomSpaceMeta,
  type AlwaysHere,
  type RoomSpaceMeta,
} from './model';
import { B_AVATAR, B_HANDLE } from '../chat/avatars';
import { BATTERY_TEXT, BATTERY_TITLE, markBatteryAsked, needsBatteryAsk, requestIgnoreBattery } from './battery';
import { SpaceBackground, pipFocus } from './background';
import { InviteLinksPanel } from '../chat/InviteLinksPanel';
import { shareText } from '../chat/shareLink';
import { ErrorActions } from '../errors/ErrorActions';
import { UserSafetyButton } from '../ugc/UserSafety';
import { PAID_LISTENING_ENABLED } from './paidListen';

/** Paid listening: bWalletX only. A literal-false constant in store builds, so Vite drops the chunk. */
const PaidListening = PAID_LISTENING_ENABLED ? lazy(() => import('./PaidListening')) : null;
/** bWalletX only (TRANSCRIPTION_ENABLED): a store bundle has no transcript view. */
const TranscriptSheet = TRANSCRIPTION_ENABLED
  ? lazy(() => import('./TranscriptSheet').then((m) => ({ default: m.TranscriptSheet })))
  : null;
import { isBlocked, TERMS_URL } from '../ugc/ugc';

const GOLD = 'var(--bw-accent-hi)';
const MUTED = '#8a8f98';
const LINE = '#1f2127';
const POLL_MS = 4_000;
const HEARTBEAT_MS = 15_000;
const CHAT_POLL_MS = 4_000;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const hueOf = (s: string) => {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
};

/** Landscape: the stage takes the screen and chat sits beside it. */
const useLandscape = () => {
  const q = '(orientation: landscape) and (max-height: 600px)';
  const [on, setOn] = useState(() => typeof window !== 'undefined' && window.matchMedia?.(q).matches);
  useEffect(() => {
    const m = window.matchMedia?.(q);
    if (!m) return;
    const f = () => setOn(m.matches);
    m.addEventListener('change', f);
    return () => m.removeEventListener('change', f);
  }, []);
  return !!on;
};

/**
 * A shared screen (live coding): the big tile. `object-contain` so lines of code are not
 * cropped; `muted playsInline autoPlay` so WKWebView / Android WebView start it without a tap
 * (the audio arrives on its own elements). Fullscreen is the zoom: native fullscreen allows
 * pinch-zoom, and iOS only fullscreens the <video> itself (`webkitEnterFullscreen`).
 */
const ScreenTile = ({
  feed,
  media,
  small = false,
  deaf,
  onSound,
  onStop,
}: {
  feed: ScreenFeed;
  media: SpaceMedia;
  /** A second (or later) share: a grid cell, not the lead tile. */
  small?: boolean;
  deaf: boolean;
  onSound: () => void;
  onStop?: () => void;
}) => (
  <ScreenTileInner
    owner={feed.owner}
    screenKey={feed.key}
    label={feed.label}
    small={small}
    media={media}
    mine={feed.mine}
    deaf={deaf}
    onSound={onSound}
    onStop={onStop}
  />
);

const ScreenTileInner = ({
  owner,
  screenKey,
  label,
  small,
  media,
  mine = false,
  deaf,
  onSound,
  onStop,
}: {
  owner: string;
  screenKey: string;
  label: string;
  small: boolean;
  media: SpaceMedia;
  /** My own broadcast: LIVE badge, Stop, and where it plays. */
  mine?: boolean;
  deaf: boolean;
  onSound: () => void;
  onStop?: () => void;
}) => {
  const ref = useRef<HTMLVideoElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    media.bindScreen(screenKey, ref.current);
    return () => media.bindScreen(screenKey, null);
  }, [media, screenKey]);
  const full = () => {
    const v = ref.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    const b = box.current;
    if (b?.requestFullscreen) b.requestFullscreen().catch(() => v?.webkitEnterFullscreen?.());
    else v?.webkitEnterFullscreen?.();
  };
  return (
    <div
      ref={box}
      className={`relative overflow-hidden rounded-2xl bg-black ${small ? '' : 'mb-3'}`}
      style={{ boxShadow: `0 0 0 1px ${LINE}`, ...(small ? { aspectRatio: '16 / 9' } : {}) }}
      data-space-screen={screenKey}
    >
      <video
        ref={ref}
        autoPlay
        playsInline
        muted
        onDoubleClick={full}
        className={`block w-full object-contain ${small ? 'h-full' : ''}`}
        style={small ? undefined : { maxHeight: '70vh' }}
      />
      {mine ? (
        <span
          className="absolute left-2 top-2 flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
          style={{ background: '#D92D20' }}
          data-broadcast-live=""
        >
          <Radio size={12} /> LIVE broadcast
        </span>
      ) : (
        <span className="absolute left-2 top-2 flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 text-[11px] text-white">
          <Monitor size={12} /> {label}
        </span>
      )}
      {mine && onStop && (
        <button
          onClick={onStop}
          className="absolute right-2 top-2 rounded-full px-3 py-1 text-[11px] font-bold text-white"
          style={{ background: '#D92D20' }}
        >
          Stop
        </button>
      )}
      {!mine && (
        <button
          onClick={onSound}
          aria-label={deaf ? 'Sound on' : 'Sound off'}
          aria-pressed={!deaf}
          className="absolute bottom-2 left-2 flex items-center gap-1 rounded-full bg-black/70 px-2 py-1 text-[11px] text-white"
        >
          {deaf ? <VolumeX size={14} /> : <Volume2 size={14} />} {deaf ? 'Sound off' : 'Sound on'}
        </button>
      )}
      {mine && (
        <a
          href={profileUrlOf(owner)}
          target="_blank"
          rel="noopener noreferrer"
          className="absolute bottom-2 left-2 rounded-full bg-black/70 px-2 py-1 text-[11px] text-white underline"
        >
          Plays on bchatx.com/u/{owner}
        </a>
      )}
      <button
        onClick={full}
        aria-label="Fullscreen"
        className="absolute bottom-2 right-2 rounded-full bg-black/70 p-2 text-white"
      >
        <Maximize2 size={16} />
      </button>
    </div>
  );
};

/** Room chat beside the stage. Plain text; paid-message rooms send from the room itself. */
const SpaceChat = ({
  client,
  ticker,
  onClose,
  side,
}: {
  client: BchatClient;
  ticker: string;
  onClose: () => void;
  side: boolean;
}) => {
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    client
      .latestPage(ticker, 40)
      .then((p) => live && setMessages(mergeMessages([], p.messages)))
      .catch((e) => {
        if (!live) return;
        setMessages([]);
        setError(errText(e));
      });
    return () => {
      live = false;
    };
  }, [client, ticker]);
  useEffect(() => {
    const id = setInterval(() => {
      const c = messages && latestCursor(messages);
      if (!c) return;
      client
        .since(ticker, c)
        .then((fresh) => fresh.length && setMessages((cur) => mergeMessages(cur ?? [], fresh)))
        .catch(() => undefined);
    }, CHAT_POLL_MS);
    return () => clearInterval(id);
  }, [client, ticker, messages]);
  useEffect(() => end.current?.scrollIntoView({ block: 'end' }), [messages?.length]);
  const send = () => {
    const body = draft.trim();
    if (!body) return;
    setDraft('');
    client
      .send(ticker, body)
      .then((m) => m && setMessages((cur) => mergeMessages(cur ?? [], [m])))
      .catch((e) => {
        setDraft(body);
        setError(
          e instanceof ChatApiError && e.status === 402
            ? 'This room charges per message. Send from the room.'
            : errText(e),
        );
      });
  };
  return (
    <div
      className={side ? 'h-full flex flex-col' : 'absolute inset-x-0 bottom-0 flex flex-col rounded-t-2xl'}
      style={{
        background: 'rgba(12,12,14,.97)',
        borderLeft: side ? `1px solid ${LINE}` : undefined,
        borderTop: side ? undefined : `1px solid ${LINE}`,
        height: side ? undefined : '55%',
        zIndex: 5,
      }}
    >
      <div className="flex items-center px-3 py-2" style={{ borderBottom: `1px solid ${LINE}` }}>
        <span className="flex-1 text-sm font-semibold text-white">Chat</span>
        <button onClick={onClose} className="p-1" aria-label="Close chat">
          {side ? <X size={18} color={MUTED} /> : <ChevronDown size={20} color={MUTED} />}
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-3 py-2 space-y-2">
        {messages === null && (
          <p className="pt-4 text-center text-xs" style={{ color: MUTED }}>
            Loading chat…
          </p>
        )}
        {messages?.length === 0 && !error && (
          <p className="pt-4 text-center text-xs" style={{ color: MUTED }}>
            No messages yet. Say hello.
          </p>
        )}
        {(messages ?? [])
          .filter((m) => m.kind === 'text' && m.body && !isBlocked(m.author_handle))
          .map((m) => (
            <div key={m.id} className="group flex items-start gap-1 text-[13px] leading-snug">
              <span className="flex-1 min-w-0 break-words">
                <span className="font-semibold" style={{ color: `hsl(${hueOf(m.author_handle ?? '')} 70% 70%)` }}>
                  ${m.author_handle}
                </span>{' '}
                <span className="text-white">{m.body}</span>
              </span>
              {/* Report or block the writer (Apple 1.2 / Play UGC). */}
              {m.author_handle && m.author_handle !== client.handle && (
                <UserSafetyButton
                  client={client}
                  handle={m.author_handle}
                  kind="room_message"
                  target={m.id}
                  content={m.body ?? undefined}
                  size={12}
                />
              )}
            </div>
          ))}
        <div ref={end} />
      </div>
      {error && (
        <div className="flex flex-col gap-1.5">
          <p className="px-3 text-[11px]" style={{ color: '#F97066' }}>
            {error}
          </p>
          <ErrorActions message={String(error)} />
        </div>
      )}
      <form
        className="flex items-center gap-2 p-2"
        style={{ paddingBottom: side ? 8 : 'max(8px, env(safe-area-inset-bottom))' }}
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Say something"
          className="flex-1 rounded-full px-3 py-2 text-sm text-white outline-none"
          style={{ background: '#1a1b1f' }}
        />
        <button type="submit" className="p-2 rounded-full" style={{ background: GOLD }} aria-label="Send">
          <Send size={16} color="#010101" />
        </button>
      </form>
      <a
        href={TERMS_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="block px-3 pb-2 text-center text-[11px]"
        style={{ color: MUTED }}
      >
        Community rules · report anything that breaks them
      </a>
    </div>
  );
};

const CtlButton = ({
  label,
  onClick,
  children,
  active = false,
  danger = false,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  active?: boolean;
  danger?: boolean;
}) => (
  <button onClick={onClick} className="flex flex-col items-center gap-1 min-w-[52px]" aria-label={label}>
    <span
      className="h-12 w-12 rounded-full flex items-center justify-center"
      style={{ background: danger ? '#D92D20' : active ? GOLD : '#1d1e23' }}
    >
      {children}
    </span>
    <span className="text-[10px]" style={{ color: MUTED }}>
      {label}
    </span>
  </button>
);

/** The one tile shown inside the Android PiP window. */
const PipVideo = ({ media, handle }: { media: SpaceMedia; handle: string }) => {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    media.bindVideo(handle, ref.current);
    media.setVideoLive(handle, true);
    return () => media.bindVideo(handle, null);
  }, [media, handle]);
  return (
    <video ref={ref} data-space-handle={handle} autoPlay playsInline muted className="h-full w-full object-cover" />
  );
};

/**
 * b on an always-open stage: the bWalletX mark, no mic, no speaking ring, never counted as a
 * listener (bit-sign `always_here`).
 */
const AlwaysHereTile = ({ agent }: { agent: AlwaysHere }) => (
  <div
    className="mt-3 mx-auto flex items-center gap-3 rounded-2xl px-3 py-2"
    style={{ maxWidth: 480, boxShadow: `0 0 0 1px ${LINE}`, background: '#0b0b0d' }}
    aria-label={alwaysHereCaption(agent)}
  >
    <img src={B_AVATAR} alt="" className="h-10 w-10 rounded-full object-cover" />
    <div className="min-w-0">
      <div className="text-sm font-semibold text-white truncate">{agent.handle === B_HANDLE ? 'b' : agent.label}</div>
      <div className="text-[11px]" style={{ color: MUTED }}>
        {alwaysHereCaption(agent)}
      </div>
    </div>
  </div>
);

export interface SpaceScreenProps {
  client: BchatClient;
  ticker: string;
  /** The room's name, shown when the space has no title. */
  roomName: string;
  me: string;
  /** Host starting a new space: its title. Omit to join the live one. */
  startTitle?: string;
  /** Host starting a new space: the transcription mode picked in New Space (default off). */
  startTranscription?: TranscriptionMode;
  /** Shown as an inline "Claim admin" when an admin-only start is refused; true = claimed. */
  onClaimAdmin?: () => Promise<boolean>;
  /** Room admin (issuer / creator): may share an invite even when someone else hosts. */
  canInvite?: boolean;
  /** Open-stage room (model.ts roomSpaceOpen): "Join as speaker" goes straight on stage. */
  spaceOpen?: boolean;
  /** The host's display name if the caller already has it (Space page `host_name`). */
  hostName?: string | null;
  /**
   * An always-open room (the Lounge; model.ts parseRoomSpaceMeta): join straight in with the mic off,
   * no green room, Leave only. The server's `always_open` turns this on too.
   */
  alwaysOpen?: boolean;
  onClose: () => void;
}

/** 'green': the green room, before entering a live Space someone else started. */
type Phase = 'green' | 'joining' | 'live' | 'ended' | 'error';

/**
 * The Space screen behind an error boundary: a render error shows "Something went wrong" with Back
 * and Reload instead of a black screen (owner, 9 Oct 2026: raising a hand blanked the app).
 */
export const SpaceScreen = (props: SpaceScreenProps) => (
  // Another Space is another screen: its stage, its call and its paid listening, never the last one's.
  <SpaceBoundary key={props.ticker} onClose={props.onClose}>
    <SpaceScreenInner {...props} />
  </SpaceBoundary>
);

export class SpaceBoundary extends Component<{ onClose: () => void; children?: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };

  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('[bwallet] Space screen failed to render', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children ?? null;
    return createPortal(
      <div
        role="alert"
        className="fixed inset-0 flex flex-col items-center justify-center gap-3 px-8 text-center"
        style={{ zIndex: 1000, background: '#050505' }}
      >
        <p className="text-white text-base font-semibold m-0">Something went wrong</p>
        <p className="text-xs m-0 break-words" style={{ color: MUTED }}>
          {this.state.error}
        </p>
        <div className="mt-2 flex gap-3">
          <button
            onClick={() => this.props.onClose()}
            className="rounded-full px-5 py-2 font-semibold text-white"
            style={{ background: '#1d1e23' }}
          >
            Back
          </button>
          <button
            onClick={() => window.location.reload()}
            className="rounded-full px-5 py-2 font-semibold"
            style={{ background: GOLD, color: '#010101' }}
          >
            Reload
          </button>
        </div>
      </div>,
      document.body,
    );
  }
}

const SpaceScreenInner = ({
  client,
  ticker,
  roomName,
  me,
  startTitle,
  startTranscription,
  canInvite,
  spaceOpen = false,
  hostName: hostNameProp,
  alwaysOpen: alwaysOpenProp = false,
  onClaimAdmin,
  onClose,
}: SpaceScreenProps) => {
  const [needsClaim, setNeedsClaim] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const media = useMemo(() => new SpaceMedia(), []);
  const [phase, setPhase] = useState<Phase>(startTitle ? 'joining' : 'green');
  /** The green room's data; null until loaded (or if the server has no green room yet). */
  const [green, setGreen] = useState<GreenRoom | null>(null);
  const [greenAnon, setGreenAnon] = useState(false);
  /**
   * Listening anonymously: hidden listen-only token, NO participant row. So no heartbeat, no
   * hand, and leaving never calls the space route (there is nothing of mine to remove).
   */
  const [anon, setAnon] = useState(false);
  const anonRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [error, setError] = useState('');
  const [state, setState] = useState<SpaceState>({ space: null, participants: [], me: null });
  const prev = useRef<SpaceState | null>(null);
  const [videos, setVideos] = useState<string[]>([]);
  const [screens, setScreens] = useState<ScreenFeed[]>([]);
  /** My own tab/screen broadcast is live (Broadcast button). */
  const [broadcasting, setBroadcasting] = useState(false);
  const [broadcastSheet, setBroadcastSheet] = useState(false);
  const [speakers, setSpeakers] = useState<string[]>([]);
  const [micOn, setMicOn] = useState(false);
  const [camOn, setCamOn] = useState(false);
  const [facing, setFacing] = useState<Facing>('user');
  const [invited, setInvited] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [menuFor, setMenuFor] = useState<Participant | null>(null);
  /** "Mute the room": all incoming audio silenced on this phone (my mic is separate). */
  const [deaf, setDeaf] = useState(false);
  /** Keep the screen on in this Space (screen icon, top right). */
  const [awakeOn, setAwakeOn] = useState(true);
  const [hostName, setHostName] = useState<string | null>(hostNameProp ?? null);
  /** always_open / host_label / always_here, from any space reply that carries them. */
  const [roomMeta, setRoomMeta] = useState<RoomSpaceMeta>(() => ({
    alwaysOpen: alwaysOpenProp,
    hostLabel: alwaysOpenProp && isAlwaysOpenTicker(ticker) ? `${APP_NAME}` : null,
    alwaysHere: [],
  }));
  const noteMeta = useCallback(
    (raw: unknown) => {
      const m = parseRoomSpaceMeta(raw, ticker);
      if (m.alwaysOpen) setRoomMeta(m);
    },
    [ticker],
  );
  const open24 = alwaysOpenProp || roomMeta.alwaysOpen;
  const awake = useMemo(() => new ScreenAwake(), []);
  const [note, setNote] = useState('');
  const [modsOpen, setModsOpen] = useState(false);
  // A denied mic/camera stays on screen (with Open Settings) until fixed or dismissed.
  const [denied, setDenied] = useState<MediaKind | null>(null);
  const refused = (kind: MediaKind, e: unknown, other: string) =>
    isPermissionDenied(e) ? setDenied(kind) : setNote(`${other} (${e instanceof Error ? e.message : String(e)})`);
  const [, tick] = useState(0);
  const landscape = useLandscape();
  const left = useRef(false);
  /** "Reconnecting…": LiveKit resuming by itself, or our own rejoin loop (reconnect.ts). */
  const [reconnecting, setReconnecting] = useState(false);
  const recovering = useRef(false);
  const recoverRef = useRef<() => Promise<void>>(async () => undefined);
  // Mirrors for the rejoin loop, which outlives a render: republish exactly what was on.
  const micRef = useRef(false);
  const camRef = useRef(false);
  const facingRef = useRef<Facing>('user');

  const leave = useCallback(
    async (end = false) => {
      if (left.current) return;
      left.current = true;
      if (!anonRef.current) await client.spaceAction(ticker, { action: end ? 'end' : 'leave' }).catch(() => undefined);
      await media.close();
      onClose();
    },
    [client, ticker, media, onClose],
  );
  useBackClose(true, () => void leave(false));

  // Notes are short status lines; they clear themselves.
  useEffect(() => {
    if (!note) return;
    const id = setTimeout(() => setNote(''), 5_000);
    return () => clearTimeout(id);
  }, [note]);

  const apply = useCallback(
    (next: SpaceState) => {
      const change = myChange(prev.current, next);
      prev.current = next;
      setState(next);
      if (change === 'invited') setInvited(true);
      if (change === 'demoted') {
        setInvited(false);
        setMicOn(false);
        setCamOn(false);
        setNote('You’re back in the audience.');
      }
      if (change === 'ended') {
        setPhase('ended');
        void media.close();
      }
    },
    [media],
  );

  /**
   * Enter: named (join → token → connect) or anonymous (anon token → connect, no row).
   * Starting a space goes straight here; joining someone else's goes through the green room.
   */
  const enter = async (anonymous: boolean, asSpeaker = false) => {
    setPhase('joining');
    if (anonymous) {
      try {
        const tok = parseSpaceToken(await client.spaceAnonToken(ticker));
        if (!tok) throw new Error('Could not get into the space.');
        await media.connect(tok.url, tok.token, {
          onVideos: (v) => mounted.current && setVideos(v),
          onScreens: (f) => mounted.current && setScreens(f),
          onBroadcast: (on) => mounted.current && setBroadcasting(on),
          onSpeakers: (s) => mounted.current && setSpeakers(s),
          onCanPublish: () => undefined,
          onDisconnected: () => mounted.current && !left.current && void recoverRef.current(),
          onReconnecting: () => mounted.current && setReconnecting(true),
          onReconnected: () => mounted.current && !recovering.current && setReconnecting(false),
        });
        if (!mounted.current) return void media.close();
        anonRef.current = true;
        setAnon(true);
        prev.current = null;
        apply(parseSpaceState(await client.space(ticker), me));
        setPhase('live');
      } catch (e) {
        if (!mounted.current) return;
        setError(errText(e));
        setPhase('error');
        void media.close();
      }
      return;
    }
    try {
      const title = startTitle ?? (open24 ? roomName : undefined);
      const raw = await client.spaceAction(ticker, {
        action: 'join',
        ...(title ? { title } : {}),
        ...(asSpeaker ? { as: 'speaker' } : {}),
        ...(TRANSCRIPTION_ENABLED && startTitle !== undefined && startTranscription && startTranscription !== 'off'
          ? { transcription: startTranscription }
          : {}),
      });
      noteMeta(raw);
      const joined = parseSpaceState(raw, me);
      if (!joined.space) throw new Error('This space has ended.');
      if (!supportedTransport(joined.space)) {
        throw new Error('This space is running peer-to-peer. Join it from bChat on the web.');
      }
      const tok = parseSpaceToken(await client.spaceToken(ticker));
      if (!tok) throw new Error('Could not get into the space.');
      await media.connect(tok.url, tok.token, {
        onVideos: (v) => mounted.current && setVideos(v),
        onScreens: (f) => mounted.current && setScreens(f),
        onBroadcast: (on) => mounted.current && setBroadcasting(on),
        onSpeakers: (s) => mounted.current && setSpeakers(s),
        onCanPublish: (can) => {
          if (!mounted.current) return;
          if (!can) {
            setMicOn(false);
            setCamOn(false);
          }
        },
        onDisconnected: () => mounted.current && !left.current && void recoverRef.current(),
        onReconnecting: () => mounted.current && setReconnecting(true),
        onReconnected: () => mounted.current && !recovering.current && setReconnecting(false),
      });
      if (!mounted.current) return void media.close();
      prev.current = null;
      apply(joined);
      setPhase('live');
      if (asSpeaker && joined.me?.role === 'speaker') setNote('You’re on stage, muted. Tap Unmute to talk.');
      else if (asSpeaker && joined.me?.handRaisedAt) setNote('Hand raised. The host can bring you on stage.');
      // The host starts speaking straight away (they started the space); the OS asks for the mic.
      // Always-open rooms (the Lounge): everyone comes in with the mic off, whoever opened it.
      if (joined.me?.role === 'host' && !open24) {
        await media
          .setMic(true)
          .then(() => setMicOn(true))
          .catch((e) => refused('mic', e, 'Couldn’t start the microphone.'));
      }
    } catch (e) {
      if (!mounted.current) return;
      const msg =
        // 403 not_host: bit-sign lets only the token issuer or a room admin start a space.
        e instanceof ChatApiError && e.status === 403 && (e.data as { code?: unknown } | null)?.code === 'not_host'
          ? errText(e)
          : e instanceof ChatApiError && e.status === 403
            ? 'You need to hold this room’s token to join its space.'
            : errText(e);
      setError(msg);
      setNeedsClaim(!!startTitle && adminRefusal(e));
      setPhase('error');
      void media.close();
    }
  };

  useEffect(() => {
    micRef.current = micOn;
    camRef.current = camOn;
    facingRef.current = facing;
  }, [micOn, camOn, facing]);

  /**
   * The SFU connection died (LiveKit gave up resuming). Rejoin the SAME Space with a fresh token,
   * backing off for ~60 s, mic/camera as they were. Never starts a new Space: if the one I was in
   * is gone, that is the end. Giving up leaves properly, so bit-sign is not left with a ghost.
   */
  recoverRef.current = async () => {
    if (recovering.current || left.current || !mounted.current) return;
    recovering.current = true;
    setReconnecting(true);
    const spaceId = prev.current?.space?.id ?? null;
    const out = await rejoinWithBackoff({
      cancelled: () => left.current || !mounted.current,
      attempt: async () => {
        let tok;
        if (anonRef.current) {
          tok = parseSpaceToken(await client.spaceAnonToken(ticker));
        } else {
          const now = parseSpaceState(await client.space(ticker), me);
          if (!now.space || (spaceId && now.space.id !== spaceId)) throw new SpaceOverError('ended');
          const joined = parseSpaceState(await client.spaceAction(ticker, { action: 'join' }), me);
          if (!joined.space || (spaceId && joined.space.id !== spaceId)) throw new SpaceOverError('ended');
          tok = parseSpaceToken(await client.spaceToken(ticker));
        }
        if (!tok) throw new Error('No token');
        await media.rejoin(tok.url, tok.token, {
          mic: micRef.current,
          camera: camRef.current,
          facing: facingRef.current,
        });
      },
    });
    recovering.current = false;
    if (!mounted.current || left.current) return;
    setReconnecting(false);
    if (out === 'rejoined') {
      setMicOn(media.micOn);
      setCamOn(media.cameraOn);
      setNote('Reconnected.');
      client
        .space(ticker)
        .then((d) => apply(parseSpaceState(d, me)))
        .catch(() => undefined);
      return;
    }
    if (out === 'gave-up') {
      setNote('Lost the connection to the Space.');
      if (!anonRef.current) void client.spaceAction(ticker, { action: 'leave' }).catch(() => undefined);
    }
    setPhase('ended');
    void media.close();
  };

  // Back from the background / lock screen with a dead connection: rejoin straight away.
  useOnResume(() => {
    if (media.disconnected && !left.current) void recoverRef.current();
  }, phase === 'live');

  // Starting: go straight in. Joining: load the green room first.
  useEffect(() => {
    if (startTitle || alwaysOpenProp) return void enter(false);
    client
      .spaceGreenRoom(ticker)
      .then((d) => {
        if (!mounted.current) return;
        const g = parseGreenRoom(d);
        if (g) setGreen(g);
        else void enter(false); // No green room (older server / not live): the old path explains.
      })
      .catch(() => mounted.current && void enter(false));
    // Once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => () => void media.close(), [media]);

  // Poll state, heartbeat presence, tick the clock.
  useEffect(() => {
    if (phase !== 'live') return;
    const poll = setInterval(() => {
      client
        .space(ticker)
        .then((d) => {
          noteMeta(d);
          apply(parseSpaceState(d, me));
        })
        .catch(() => undefined);
      tick((n) => n + 1);
    }, POLL_MS);
    // Anonymous listeners have no row to keep fresh.
    const hb = setInterval(
      () => !anonRef.current && void client.spaceAction(ticker, { action: 'heartbeat' }).catch(() => undefined),
      HEARTBEAT_MS,
    );
    return () => {
      clearInterval(poll);
      clearInterval(hb);
    };
  }, [phase, client, ticker, me, apply, noteMeta]);

  const act = (body: Record<string, unknown>) =>
    client
      .spaceAction(ticker, body)
      .then((d) => {
        // From the latest state (not this render's), keeping the recording flags (model.ts).
        const next = applyParticipantsReply(prev.current ?? state, d, me);
        if (next) apply(next);
      })
      .catch((e) => setNote(errText(e)));

  const myRole = state.me?.role ?? 'listener';
  const onStage = isOnStage(myRole);
  const isHost = myRole === 'host';
  const stage = stageOf(state);
  const hands = handQueue(state);
  const audience = audienceCount(state);
  const raised = !!state.me?.handRaisedAt;
  const canHand = mayRaiseHand({ anonymous: anon, role: myRole });
  const recording = !!state.recording;
  const transcription = state.transcription ?? TRANSCRIPTION_OFF;
  const transcribing = transcription.mode !== 'off';
  /** I chose "Don't transcribe me" in this Space: don't ask again on every unmute. */
  // A ref, not state: the mic callback that resumes after the sheet was created in an older render.
  const speakAnswered = useRef(false);
  const [speakAsk, setSpeakAsk] = useState<null | (() => void)>(null);
  const [listenDismissed, setListenDismissed] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  /** Run `go` (turn the mic on) after the speak choice, when one is needed. */
  const withSpeakChoice = (go: () => void) => {
    if (needsSpeakChoice(transcription, { enabled: TRANSCRIPTION_ENABLED, answered: speakAnswered.current })) {
      setSpeakAsk(() => go);
      return;
    }
    go();
  };
  const moderator = mayModerate({ isHost, roomBoss: canInvite || !!state.mayModerate });
  /** Open stage (the Lounge): "Join the stage" takes a seat; full → the queue. */
  const openStage = !!state.openStage || open24;
  /** Always-open: whoever started is just "on stage"; nobody ends it. */
  const canEnd = mayEndSpace({ isHost, alwaysOpen: open24 });

  // Mute the room: applies to voices already playing and any that join later (media.ts).
  useEffect(() => media.setDeafened(deaf), [media, deaf]);

  // Screen stays on for anyone in the Space (host, speaker, listener); released on leave or end.
  const wake = wantsWakeLock({ live: phase === 'live', enabled: awakeOn });
  useEffect(() => {
    void awake.set(wake);
  }, [awake, wake]);
  useEffect(() => () => void awake.set(false), [awake]);

  // The host's chosen display name (bit-sign #95 host_name), when the caller did not pass it.
  useEffect(() => {
    if (phase !== 'live' || hostName || !(isHost || canInvite)) return;
    let live = true;
    client
      .spacePageLink(ticker)
      .then((d) => {
        const p = parsePage(d);
        if (live && p?.kind === 'space' && p.hostName) setHostName(p.hostName);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [phase, hostName, isHost, canInvite, client, ticker]);

  const toggleMic = async () => {
    if (
      !micOn &&
      needsSpeakChoice(transcription, { enabled: TRANSCRIPTION_ENABLED, answered: speakAnswered.current })
    ) {
      return withSpeakChoice(() => void toggleMic());
    }
    try {
      await media.setMic(!micOn);
      setMicOn(!micOn);
    } catch (e) {
      refused('mic', e, 'Couldn’t start the microphone.');
    }
  };
  const toggleCam = async () => {
    try {
      await media.setCamera(!camOn, facing);
      setCamOn(!camOn);
    } catch (e) {
      refused('camera', e, 'Couldn’t start the camera.');
    }
  };
  /** Broadcast › Share a tab or screen: the AV mixer tab, a game, slides (media.startBroadcast). */
  const startBroadcast = async () => {
    setBroadcastSheet(false);
    try {
      await media.startBroadcast();
      setBroadcasting(true);
      setNote('You are broadcasting. Everyone in the Space sees it.');
    } catch (e) {
      // Cancelling the browser picker is a choice, not an error.
      const name = (e as { name?: string })?.name;
      if (name === 'NotAllowedError' || name === 'AbortError') return;
      setNote(errText(e));
    }
  };
  const stopBroadcast = async () => {
    await media.stopBroadcast();
    setBroadcasting(false);
  };
  const flip = async () => {
    const f: Facing = facing === 'user' ? 'environment' : 'user';
    setFacing(f);
    await media.flipCamera(f).catch(() => undefined);
  };
  const accept = async (withCamera: boolean) => {
    setInvited(false);
    if (needsSpeakChoice(transcription, { enabled: TRANSCRIPTION_ENABLED, answered: speakAnswered.current })) {
      return withSpeakChoice(() => void accept(withCamera));
    }
    try {
      await media.setMic(true);
      setMicOn(true);
    } catch (e) {
      refused('mic', e, 'Couldn’t start the microphone. You’re on stage muted.');
    }
    if (withCamera) await toggleCam();
  };
  const decline = () => {
    setInvited(false);
    void act({ action: 'step_down' });
  };

  const title = state.space?.title || roomName;
  const myHandle = me.replace(/^\$/, '').toLowerCase();

  // Ducking out to other apps (background.ts): Android foreground service + notification, PiP for
  // live video, lock-screen controls. The buttons there call the latest mute/leave below.
  const [pip, setPip] = useState(false);
  const bgActs = useRef({ mute: () => undefined as unknown, leave: () => undefined as unknown });
  bgActs.current = {
    mute: () => onStage && void toggleMic(),
    leave: () => void leave(false),
  };
  const bg = useMemo(
    () =>
      new SpaceBackground({
        onMute: () => bgActs.current.mute(),
        onLeave: () => bgActs.current.leave(),
        onPip: setPip,
      }),
    [],
  );
  const offStage = offStageCameras(
    videos,
    stage.map((p) => p.handle),
  );
  const focus = phase === 'live' ? pipFocus({ stage, videos, speaking: speakers, me: myHandle }) : null;
  useEffect(() => {
    bg.update({ live: phase === 'live', title, onStage, micOn, focus });
  }, [bg, phase, title, onStage, micOn, focus]);
  useEffect(() => () => bg.close(), [bg]);
  // Android, first Space on this install: explain, then the system battery-optimisation dialog (battery.ts).
  const [batteryAsk, setBatteryAsk] = useState(false);
  const batteryChecked = useRef(false);
  useEffect(() => {
    if (phase !== 'live' || batteryChecked.current) return;
    batteryChecked.current = true;
    void needsBatteryAsk().then((ask) => mounted.current && ask && setBatteryAsk(true));
  }, [phase]);
  const raiseHand = () => {
    if (openStage && !raised) {
      void client
        .spaceAction(ticker, { action: 'take_stage' })
        .then((d) => {
          const o = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>;
          const n = takeStageNote(o.outcome, o.error);
          if (n) setNote(n);
          const next = applyParticipantsReply(prev.current ?? state, d, me);
          if (next) apply(next);
        })
        .catch((e) => setNote(errText(e)));
      return;
    }
    if (!raised) setNote('Hand raised. The host can bring you on stage.');
    void act({ action: 'hand', raised: !raised });
  };
  const stageView = (
    <SpeakerGrid
      space={ticker}
      speakers={stage}
      me={myHandle}
      media={media}
      videos={videos}
      speaking={speakers}
      micOn={micOn}
      hostName={open24 ? null : hostName}
      noHost={open24}
      listeners={audience}
      canHand={canHand}
      raised={raised}
      onRaiseHand={raiseHand}
      openStage={openStage}
      menuFor={(p) =>
        moderatable(p, { me, spaceHost: state.space?.host ?? '', moderator }) || reportable(p, me)
          ? () => setMenuFor(p)
          : null
      }
      avatars={Object.fromEntries((green?.stage ?? []).map((g) => [g.handle, g.avatar]))}
      notTranscribed={transcription.notTranscribed}
    />
  );

  const body =
    phase === 'green' ? (
      green ? (
        <GreenRoomSheet
          data={green}
          fallbackTitle={roomName}
          anonymous={greenAnon}
          onAnonymous={setGreenAnon}
          onStart={() => void enter(greenAnon)}
          onStartSpeaker={greenAnon ? undefined : () => void enter(false, true)}
          speakerFirst={defaultJoinAs({ spaceOpen, roomBoss: !!canInvite }) === 'speaker'}
          speakerLine={
            joinAsSpeakerOutcome({ spaceOpen, roomBoss: !!canInvite }) === 'speaker'
              ? 'Join as speaker: on stage, mic muted until you tap.'
              : 'Join as speaker: you join with your hand up; the host brings you on stage.'
          }
        />
      ) : (
        <Centered>
          <Radio size={36} color={GOLD} className="animate-pulse" />
        </Centered>
      )
    ) : phase === 'joining' ? (
      <Centered>
        <Radio size={36} color={GOLD} className="animate-pulse" />
        <p className="mt-3 text-sm" style={{ color: MUTED }}>
          {startTitle ? 'Starting your space…' : 'Joining…'}
        </p>
      </Centered>
    ) : phase === 'error' || phase === 'ended' ? (
      <Centered>
        <p className="text-white text-base font-semibold">
          {phase === 'ended' ? 'This space has ended' : 'Couldn’t join'}
        </p>
        {error && (
          <div className="flex flex-col gap-1.5">
            <p className="mt-2 text-sm text-center px-8" style={{ color: MUTED }}>
              {error}
            </p>
            <ErrorActions message={String(error)} />
          </div>
        )}
        {phase === 'error' && needsClaim && onClaimAdmin && (
          <button
            disabled={claiming}
            onClick={() => {
              setClaiming(true);
              void onClaimAdmin()
                .then((ok) => !ok && setError('This wallet could not prove it issued this token.'))
                .finally(() => setClaiming(false));
            }}
            className="mt-5 rounded-full px-5 py-2 font-semibold disabled:opacity-50"
            style={{ background: GOLD, color: '#010101' }}
          >
            {claiming ? 'Signing…' : 'Claim admin'}
          </button>
        )}
        <button
          onClick={onClose}
          className="mt-5 rounded-full px-5 py-2 font-semibold"
          style={{ background: GOLD, color: '#010101' }}
        >
          Close
        </button>
      </Centered>
    ) : (
      <div className="flex-1 min-h-0 overflow-y-auto px-4 pb-4">
        {screens[0] && (
          <ScreenTile
            key={screens[0].key}
            feed={screens[0]}
            media={media}
            deaf={deaf}
            onSound={() => setDeaf((d) => !d)}
            onStop={() => void stopBroadcast()}
          />
        )}
        {screens.length > 1 && (
          <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2" data-space-screen-grid="">
            {screens.slice(1).map((f) => (
              <ScreenTile
                key={f.key}
                feed={f}
                small
                media={media}
                deaf={deaf}
                onSound={() => setDeaf((d) => !d)}
                onStop={() => void stopBroadcast()}
              />
            ))}
          </div>
        )}
        {stageView}
        {offStage.length > 0 && (
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3" data-space-offstage="">
            {offStage.map((h) => (
              <div
                key={`camera:${h}`}
                className="relative overflow-hidden rounded-2xl bg-black"
                style={{ aspectRatio: '16 / 9' }}
              >
                <PipVideo media={media} handle={h} />
                <span className="absolute left-2 top-2 rounded-full bg-black/70 px-2 py-0.5 text-[11px] text-white">
                  ${h}
                </span>
              </div>
            ))}
          </div>
        )}
        {roomMeta.alwaysHere.map((a) => (
          <AlwaysHereTile key={a.handle} agent={a} />
        ))}
        {moderator && hands.length > 0 && (
          <section className="mt-5">
            <h3 className="text-xs font-semibold uppercase tracking-wide mb-2" style={{ color: MUTED }}>
              Raised hands
            </h3>
            {hands.map((p) => (
              <div
                key={p.handle}
                className="flex items-center gap-3 py-2"
                style={{ borderBottom: `1px solid ${LINE}` }}
              >
                <Hand size={16} color={GOLD} />
                <span className="flex-1 text-sm text-white truncate">${p.handle}</span>
                <button
                  onClick={() => void act({ action: 'role', handle: p.handle, role: 'speaker' })}
                  className="rounded-full px-3 py-1 text-xs font-semibold"
                  style={{ background: GOLD, color: '#010101' }}
                >
                  Bring on stage
                </button>
              </div>
            ))}
          </section>
        )}
        <div className="mt-5 flex items-center gap-2 text-sm" style={{ color: MUTED }}>
          <Users size={16} />
          <span className="flex-1">{audienceLine(audience)}</span>
          {state.mayAppoint && !anon ? (
            <button
              onClick={() => setModsOpen(true)}
              className="shrink-0 rounded-full px-3 py-1 text-xs font-semibold"
              style={{ border: '1px solid #ffffff2a', color: '#fff' }}
            >
              Moderators
            </button>
          ) : null}
          {broadcastSheet ? (
            <BroadcastSheet
              canShare={canBroadcastScreen()}
              ticker={ticker}
              profileUrl={profileUrlOf(media.me)}
              onShare={() => void startBroadcast()}
              onClose={() => setBroadcastSheet(false)}
            />
          ) : null}
          {modsOpen ? (
            <ModeratorsSheet
              ticker={ticker}
              client={client}
              initial={state.moderators ?? []}
              onClose={() => setModsOpen(false)}
              onChange={(moderators) => apply({ ...(prev.current ?? state), moderators })}
            />
          ) : null}
          {TRANSCRIPTION_ENABLED && state.maySetTranscription && !anon && (
            <select
              aria-label="Transcription"
              value={transcription.mode}
              onChange={(e) => void act({ action: 'transcription_set', mode: e.target.value })}
              className="shrink-0 rounded-full px-2 py-1 text-xs font-semibold"
              style={{ background: '#1a1b1f', color: '#f5d77a', border: '1px solid rgba(212,175,55,0.6)' }}
            >
              {TRANSCRIPTION_MODES.map((m) => (
                <option key={m.mode} value={m.mode}>
                  Transcription: {m.label}
                </option>
              ))}
            </select>
          )}
          {TRANSCRIPTION_ENABLED && !anon && state.space && (onStage || transcription.me.speak) && (
            <button
              onClick={() => setTranscriptOpen(true)}
              className="shrink-0 rounded-full px-3 py-1 text-xs font-semibold"
              style={{ border: '1px solid rgba(212,175,55,0.6)', color: '#f5d77a' }}
            >
              Transcript
            </button>
          )}
          {TRANSCRIPTION_ENABLED && transcribing && transcription.me.speak && (
            <button
              onClick={() => {
                speakAnswered.current = true;
                setNote('Stopped. You are no longer transcribed.');
                void act({ action: 'consent_withdraw', scope: 'speak' });
              }}
              className="shrink-0 rounded-full px-3 py-1 text-xs font-semibold"
              style={{ border: `1px solid ${MUTED}`, color: '#fff' }}
            >
              Stop transcribing me
            </button>
          )}
          {state.mayRecord && !anon ? (
            <button
              onClick={() => {
                if (!recording) setNote('Recording. Everyone in the Space sees ● Recording.');
                void client
                  .spaceAction(ticker, { action: recording ? 'record_stop' : 'record_start' })
                  .then(() => client.space(ticker))
                  .then((d) => apply(parseSpaceState(d, me)))
                  .catch((e) => setNote(errText(e)));
              }}
              className="shrink-0 flex items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold"
              style={
                recording ? { background: '#D92D20', color: '#fff' } : { border: '1px solid #ef4444', color: '#fff' }
              }
              aria-label={recording ? 'Stop recording' : 'Record'}
            >
              {recording ? (
                <>■ Stop{state.recordingSince ? ` · ${elapsed(state.recordingSince)}` : ''}</>
              ) : (
                <>
                  <span style={{ color: '#ef4444' }}>●</span> Record
                </>
              )}
            </button>
          ) : (
            recording && (
              <span className="shrink-0 text-xs font-semibold" style={{ color: '#ef4444' }}>
                ● Recording
              </span>
            )
          )}
        </div>
      </div>
    );

  // Share (docs/BSPACES-PLAN.md, "Invite links and tickets"), host or room admin: the permanent
  // Space page /s/<slug>, or an ephemeral invite /i/<code> with expiry and max uses, plus the list.
  const [shareOpen, setShareOpen] = useState(false);
  const [sharing, setSharing] = useState(false);
  const shareSpacePage = async () => {
    if (sharing) return;
    setSharing(true);
    try {
      const page = parsePage(await client.spacePageLink(ticker));
      if (!page?.url) throw new Error('No link came back.');
      const r = await shareText(inviteShareText(page));
      if (r === 'copied') setNote('Space page link copied.');
      if (r === 'failed') setNote(page.url);
    } catch (e) {
      setNote(
        e instanceof ChatApiError && e.status === 403 ? 'Only the host or the room admin can share.' : errText(e),
      );
    } finally {
      setSharing(false);
    }
  };
  // QR of the permanent Space page, for a second phone or a screen to scan (Scan in bWalletX or the camera app).
  const [qrUrl, setQrUrl] = useState<{ url: string; img: string } | null>(null);
  const showQr = async () => {
    if (sharing) return;
    setSharing(true);
    try {
      const page = parsePage(await client.spacePageLink(ticker));
      if (!page?.url) throw new Error('No link came back.');
      const qr = await import('qrcode');
      setQrUrl({ url: page.url, img: await qr.toDataURL(page.url, { margin: 1, width: 480 }) });
    } catch (e) {
      setNote(
        e instanceof ChatApiError && e.status === 403 ? 'Only the host or the room admin can share.' : errText(e),
      );
    } finally {
      setSharing(false);
    }
  };
  const createInvite = useCallback(
    (opts: { expires_in: string; max_uses?: number }) => client.createSpaceInvite(ticker, opts),
    [client, ticker],
  );
  const listInvites = useCallback(() => client.spaceInvites(ticker), [client, ticker]);
  const revokeInvite = useCallback((code: string) => client.revokeSpaceInvite(ticker, code), [client, ticker]);

  const controls = phase === 'live' && (
    <div
      className={landscape ? 'flex flex-col justify-center gap-3 px-2' : 'flex items-start justify-around px-2 pt-3'}
      style={{
        paddingBottom: landscape ? 8 : 'max(12px, env(safe-area-inset-bottom))',
        borderTop: landscape ? undefined : `1px solid ${LINE}`,
      }}
    >
      {onStage ? (
        <>
          <CtlButton label={micOn ? 'Mute' : 'Unmute'} onClick={() => void toggleMic()} active={micOn}>
            {micOn ? <Mic size={20} color="#010101" /> : <MicOff size={20} color="#fff" />}
          </CtlButton>
          <CtlButton label={camOn ? 'Camera off' : 'Camera'} onClick={() => void toggleCam()} active={camOn}>
            {camOn ? <Camera size={20} color="#010101" /> : <CameraOff size={20} color="#fff" />}
          </CtlButton>
          {camOn && (
            <CtlButton label="Flip" onClick={() => void flip()}>
              <RefreshCw size={18} color="#fff" />
            </CtlButton>
          )}
          <CtlButton
            label={broadcasting ? 'Live' : 'Broadcast'}
            onClick={() => (broadcasting ? void stopBroadcast() : setBroadcastSheet(true))}
            active={broadcasting}
          >
            <Radio size={20} color={broadcasting ? '#010101' : '#fff'} />
          </CtlButton>
          {myRole === 'speaker' && (
            <CtlButton
              label="Step down"
              onClick={() => {
                void media.setMic(false).catch(() => undefined);
                void media.setCamera(false, facing).catch(() => undefined);
                void stopBroadcast();
                setMicOn(false);
                setCamOn(false);
                void act({ action: 'step_down' });
              }}
            >
              <Users size={18} color="#fff" />
            </CtlButton>
          )}
        </>
      ) : !canHand ? (
        <span className="self-center px-2 text-[11px] text-center" style={{ color: MUTED }}>
          Listening anonymously
        </span>
      ) : (
        <CtlButton
          label={openStage ? (raised ? 'Leave the queue' : 'Join the stage') : raised ? 'Lower hand' : 'Raise hand'}
          onClick={openStage && raised ? () => void act({ action: 'hand', raised: false }) : raiseHand}
          active={raised}
        >
          <Hand size={20} color={raised ? '#010101' : '#fff'} />
        </CtlButton>
      )}
      <CtlButton label={deaf ? 'Room muted' : 'Mute room'} onClick={() => setDeaf((d) => !d)} active={deaf}>
        {deaf ? <VolumeX size={20} color="#010101" /> : <Volume2 size={20} color="#fff" />}
      </CtlButton>
      <CtlButton label="Chat" onClick={() => setChatOpen((o) => !o)} active={chatOpen}>
        <MessageSquare size={20} color={chatOpen ? '#010101' : '#fff'} />
      </CtlButton>
      <CtlButton label={canEnd ? 'End' : 'Leave'} onClick={() => void leave(canEnd)} danger>
        <PhoneOff size={20} color="#fff" />
      </CtlButton>
    </div>
  );

  // Android picture-in-picture: only the focus speaker's video, full-bleed.
  if (pip && focus)
    return createPortal(
      <div className="fixed inset-0 bg-black" style={{ zIndex: 1000 }}>
        <PipVideo media={media} handle={focus} />
      </div>,
      document.body,
    );

  return createPortal(
    <div
      className="fixed inset-0 flex flex-col"
      style={{ zIndex: 1000, background: 'radial-gradient(140% 70% at 50% 0%, #1a160a 0%, #050505 65%)' }}
      role="dialog"
      aria-label="bSpace"
    >
      {batteryAsk && (
        <div className="absolute inset-0 z-20 flex items-end" style={{ background: 'rgba(0,0,0,.55)' }}>
          <div
            className="w-full rounded-t-2xl p-5"
            style={{ background: '#121316', paddingBottom: 'max(20px, env(safe-area-inset-bottom))' }}
          >
            <p className="text-white font-semibold">{BATTERY_TITLE}</p>
            <p className="mt-1 text-xs" style={{ color: MUTED }}>
              {BATTERY_TEXT}
            </p>
            <button
              onClick={() => {
                setBatteryAsk(false);
                void requestIgnoreBattery();
              }}
              className="mt-4 w-full rounded-full py-3 font-semibold"
              style={{ background: GOLD, color: '#010101' }}
            >
              Continue
            </button>
            <button
              onClick={() => {
                setBatteryAsk(false);
                markBatteryAsked();
              }}
              className="mt-2 w-full rounded-full py-3 text-sm"
              style={{ color: MUTED }}
            >
              Not now
            </button>
          </div>
        </div>
      )}
      <header
        className="flex items-center gap-2 px-3 pb-2 shrink-0"
        style={{ paddingTop: landscape ? 8 : 'max(10px, env(safe-area-inset-top))' }}
      >
        <button onClick={() => void leave(false)} className="p-2" aria-label="Minimise and leave">
          <ChevronDown size={22} color={GOLD} />
        </button>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            {phase === 'live' && (
              <span
                className="shrink-0 rounded px-1.5 py-[1px] text-[10px] font-bold"
                style={{ background: '#D92D20', color: '#fff' }}
              >
                LIVE
              </span>
            )}
            <span className="text-[15px] font-semibold text-white truncate">{title}</span>
            {phase === 'live' && recording && <RecordingBadge />}
            {phase === 'live' && transcribing && <TranscribingBadge />}
          </div>
          <div className="text-[11px]" style={{ color: MUTED }}>
            ${ticker.replace(/^\$/, '')}{' '}
            {state.space ? `· ${elapsed(state.space.startedAt)} · ${audienceLine(audience)}` : ''}
          </div>
          {open24 && roomMeta.hostLabel && (
            <div className="text-[11px]" style={{ color: GOLD }}>
              Hosted by {roomMeta.hostLabel}
            </div>
          )}
        </div>
        {phase === 'live' && (isHost || canInvite) && (
          <button
            onClick={() => setShareOpen(true)}
            className="shrink-0 flex items-center justify-center rounded-full h-9 w-9"
            style={{ border: `1px solid ${GOLD}`, color: GOLD }}
            aria-label="Share"
          >
            <Share2 size={16} />
          </button>
        )}
        <button
          role="switch"
          aria-checked={awakeOn}
          aria-label="Keep screen on in this Space"
          title={
            wakeLockSupported()
              ? 'Keep screen on in this Space'
              : 'This phone can’t keep the screen on from here; turn auto-lock off in Settings'
          }
          onClick={() => {
            const next = !awakeOn;
            setAwakeOn(next);
            setNote(next ? 'Screen stays on' : 'Screen can sleep');
          }}
          className="relative shrink-0 flex items-center justify-center rounded-full h-9 w-9"
          style={{
            background: awakeOn ? 'rgb(var(--bw-accent-hi-rgb) / .14)' : 'transparent',
            opacity: awakeOn ? 1 : 0.5,
          }}
        >
          <Smartphone size={18} color={awakeOn ? GOLD : MUTED} />
          {!awakeOn && (
            <span aria-hidden className="absolute h-[2px] w-6 rotate-45 rounded" style={{ background: MUTED }} />
          )}
        </button>
      </header>

      <div className={`flex-1 min-h-0 relative ${landscape ? 'flex' : 'flex flex-col'}`}>
        <div className="flex-1 min-h-0 flex flex-col">
          {PaidListening && phase === 'live' && !anon && (
            <Suspense fallback={null}>
              <PaidListening client={client} ticker={ticker} role={myRole} />
            </Suspense>
          )}
          {phase === 'live' && (
            <SpaceVideoPlayer
              client={client}
              ticker={ticker}
              media={media}
              transport={state.space?.transport ?? 'sfu'}
              staff={moderator}
            />
          )}
          {body}
        </div>
        {landscape ? (
          <>
            {controls}
            {chatOpen && (
              <div className="w-[38%] max-w-[360px]">
                <SpaceChat client={client} ticker={ticker} side onClose={() => setChatOpen(false)} />
              </div>
            )}
          </>
        ) : (
          chatOpen && <SpaceChat client={client} ticker={ticker} side={false} onClose={() => setChatOpen(false)} />
        )}
      </div>
      {!landscape && controls}
      {phase === 'live' && wake && (
        <p className="text-center text-[10px] pb-1 m-0" style={{ color: MUTED }}>
          Screen stays on while you speak
        </p>
      )}

      {phase === 'live' && reconnecting && (
        <div
          role="status"
          className="absolute left-4 right-4 rounded-xl px-4 py-3 text-sm text-center"
          style={{ top: 64, background: '#3a2f12', color: '#ffd76a', zIndex: 11 }}
        >
          Reconnecting…
        </div>
      )}

      {note && (
        <button
          onClick={() => setNote('')}
          className="absolute left-4 right-4 rounded-xl px-4 py-3 text-sm text-left"
          style={{ bottom: 110, background: '#1d1e23', color: '#fff', zIndex: 10 }}
        >
          {note}
        </button>
      )}

      {denied && (
        <MediaPermissionNote
          kind={denied}
          // Back from Settings: try again so the user can speak without rejoining.
          onRetry={() =>
            onStage &&
            void (denied === 'mic' ? media.setMic(true) : media.setCamera(true, facing))
              .then(() => {
                if (denied === 'mic') setMicOn(true);
                else setCamOn(true);
                setDenied(null);
              })
              .catch(() => undefined)
          }
          onDismiss={() => setDenied(null)}
          className="absolute left-4 right-4 rounded-xl px-4 py-3 text-sm text-left"
          style={{ bottom: 110, background: '#1d1e23', color: '#fff', zIndex: 11 }}
        />
      )}

      {shareOpen && (
        <div
          className="absolute inset-0 flex items-end"
          style={{ background: 'rgba(0,0,0,0.6)', zIndex: 20 }}
          onClick={() => setShareOpen(false)}
        >
          <div
            className="w-full rounded-t-2xl p-4 max-h-[85%] overflow-y-auto"
            style={{ background: '#111215', paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-3">
              <span className="text-white font-semibold">Share</span>
              <button onClick={() => setShareOpen(false)} className="p-1" aria-label="Close">
                <X size={18} color={MUTED} />
              </button>
            </div>
            <button
              onClick={() => void shareSpacePage()}
              disabled={sharing}
              className="w-full h-11 rounded-xl font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
              style={{ border: `1px solid ${GOLD}`, color: GOLD }}
            >
              <Share2 size={15} /> Share Space page
            </button>
            <button
              onClick={() => void showQr()}
              disabled={sharing}
              className="mt-2 w-full h-11 rounded-xl font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
              style={{ border: `1px solid ${LINE}`, color: '#fff' }}
            >
              <QrCode size={15} /> Show QR code
            </button>
            {qrUrl && (
              <div className="mt-3 flex flex-col items-center">
                <img src={qrUrl.img} alt="QR code for the Space page" className="w-56 h-56 rounded-lg bg-white" />
                <p className="mt-1 text-[11px] break-all text-center" style={{ color: MUTED }}>
                  {qrUrl.url}
                </p>
              </div>
            )}
            <p className="mt-1 mb-4 text-[11px]" style={{ color: MUTED }}>
              The permanent page for this Space: live now, ended later. Scan the QR in {APP_NAME} or with a phone
              camera.
            </p>
            <InviteLinksPanel
              create={createInvite}
              list={listInvites}
              revoke={revokeInvite}
              title={title}
              onNote={setNote}
            />
          </div>
        </div>
      )}

      {invited && (
        <Sheet>
          <p className="text-white text-base font-semibold">You’re invited on stage</p>
          <p className="mt-1 text-sm" style={{ color: MUTED }}>
            The host brought you up. Everyone in the space will hear you. Your camera stays off unless you choose it.
          </p>
          <div className="mt-4 grid grid-cols-1 gap-2">
            <button
              onClick={() => void accept(false)}
              className="rounded-full py-3 font-semibold"
              style={{ background: GOLD, color: '#010101' }}
            >
              Join with mic
            </button>
            <button
              onClick={() => void accept(true)}
              className="rounded-full py-3 font-semibold text-white"
              style={{ background: '#1d1e23' }}
            >
              Join with mic and camera
            </button>
            <button onClick={decline} className="rounded-full py-3 text-sm" style={{ color: MUTED }}>
              Decline, stay in the audience
            </button>
          </div>
        </Sheet>
      )}

      {phase === 'live' && !isHost && !listenDismissed && needsListenNotice(transcription, anon) && (
        <ConsentSheet
          kind="listen"
          notice={transcription.listenNotice}
          onAgree={() => {
            setListenDismissed(true);
            void act({ action: 'consent', scope: 'listen' });
          }}
          onDecline={() => void leave(false)}
        />
      )}
      {TRANSCRIPTION_ENABLED && speakAsk && (
        <ConsentSheet
          kind="speak"
          notice={transcription.speakNotice}
          onAgree={() => {
            const go = speakAsk;
            setSpeakAsk(null);
            speakAnswered.current = true;
            void client
              .spaceAction(ticker, { action: 'consent', scope: 'speak' })
              .then((d) => {
                const next = applyParticipantsReply(prev.current ?? state, d, me);
                if (next) apply(next);
              })
              .catch((e) => setNote(errText(e)))
              .finally(go);
          }}
          onDecline={() => {
            const go = speakAsk;
            setSpeakAsk(null);
            speakAnswered.current = true;
            setNote(`You are speaking ${NOT_TRANSCRIBED}.`);
            go();
          }}
        />
      )}
      {TranscriptSheet && transcriptOpen && state.space && (
        <Suspense fallback={null}>
          <TranscriptSheet
            client={client}
            ticker={ticker}
            spaceId={state.space.id}
            me={me}
            onClose={() => setTranscriptOpen(false)}
          />
        </Suspense>
      )}
      {menuFor && (
        <Sheet onClose={() => setMenuFor(null)}>
          <p className="text-white text-base font-semibold">${menuFor.handle}</p>
          {moderatable(menuFor, { me, spaceHost: state.space?.host ?? '', moderator }) && (
            <>
              <button
                onClick={() => {
                  void act({ action: 'mute', handle: menuFor.handle }).then(() =>
                    setNote(`Muted $${menuFor.handle}. They can unmute themselves.`),
                  );
                  setMenuFor(null);
                }}
                className="mt-4 w-full rounded-full py-3 font-semibold text-white"
                style={{ background: '#1d1e23' }}
              >
                Mute
              </button>
              <button
                onClick={() => {
                  void act({ action: 'role', handle: menuFor.handle, role: 'listener' });
                  setMenuFor(null);
                }}
                className="mt-2 w-full rounded-full py-3 font-semibold text-white"
                style={{ background: '#1d1e23' }}
              >
                Move to audience
              </button>
              <button
                onClick={() => {
                  void act({ action: 'remove', handle: menuFor.handle });
                  setMenuFor(null);
                }}
                className="mt-2 w-full rounded-full py-3 font-semibold"
                style={{ background: '#1d1e23', color: '#F97066' }}
              >
                Remove from Space
              </button>
            </>
          )}
          <UserSafetyButton
            client={client}
            handle={menuFor.handle}
            label={`Report or block $${menuFor.handle}`}
            onBlocked={() => setMenuFor(null)}
          />
        </Sheet>
      )}
    </div>,
    document.body,
  );
};

const Centered = ({ children }: { children: React.ReactNode }) => (
  <div className="flex-1 flex flex-col items-center justify-center">{children}</div>
);

const Sheet = ({ children, onClose }: { children: React.ReactNode; onClose?: () => void }) => (
  <div
    className="absolute inset-0 flex items-end"
    style={{ background: 'rgba(0,0,0,.55)', zIndex: 20 }}
    onClick={onClose}
  >
    <div
      className="w-full rounded-t-2xl p-5"
      style={{ background: '#121316', paddingBottom: 'max(20px, env(safe-area-inset-bottom))' }}
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  </div>
);
