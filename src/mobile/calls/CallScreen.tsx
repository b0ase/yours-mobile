import { useKeepOpen } from '../../services/keepOpen';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Ban,
  BadgeCheck,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  PictureInPicture2,
  ScreenShare,
  ScreenShareOff,
  SwitchCamera,
  UserPlus,
  Video,
  VideoOff,
  Volume2,
} from 'lucide-react';
import { useTermsAccepted } from '../ugc/useTermsAccepted';
import { GROUND_TOP, guardGround } from '../../pages/requests/ground';
import {
  BUTTON_WORDS,
  callLayer,
  callScene,
  nameToSave,
  RINGING_LAYER,
  termsBeforeAnswer,
  termsSheetUp,
} from './callLook';
import { useScene } from './useScene';
import { useServiceContext } from '../../hooks/useServiceContext';
import { walletReady } from '../../utils/walletReady';
import { useAccountNames } from '../names/accountNames';
import { bareName } from '../names/names';
import { PAID_CALLS_ENABLED } from '../storeBuild';
import { IS_EXTENSION } from '../extension';
import { isCallsWindow, openCallsWindow, pipSupported, togglePip } from './popout';
import {
  accept,
  bindVideo,
  blockCaller,
  decline,
  dismiss,
  dismissDenied,
  retryDenied,
  flipCamera,
  hangUp,
  setCallLabel,
  setMneeKeyCount,
  startCalls,
  stopCalls,
  toggleCamera,
  toggleMute,
  toggleScreenShare,
  toggleSpeaker,
} from './store';
import { useCalls } from './useCalls';
import { NameThem } from './NameThem';
import { RecordAskBar } from './RecordAskBar';
import { keepCallName } from '../../services/callName';
import { MediaPermissionNote } from '../permissions/MediaPermissionNote';
import { keptText } from './friends';
import { addContact, inBook } from '../book/store';
import { busy, END_TEXT, formatDuration, videoLayout, type CallState } from './machine';
import { amountLabel } from './rateCard';
import { canShareScreen, shareLayout } from './screenShare';
import { isNative } from '../native';

const SHARE_SUPPORTED = canShareScreen({
  native: isNative,
  mediaDevices: typeof navigator !== 'undefined' ? navigator.mediaDevices : null,
});

const CORNER: React.CSSProperties = {
  position: 'absolute',
  right: 16,
  top: 'calc(var(--wallet-inset-top, 0px) + 16px)',
  width: 104,
  height: 148,
  borderRadius: 14,
  objectFit: 'cover',
  zIndex: 2,
  border: '1px solid rgba(255,255,255,0.25)',
};
const FULL: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  objectFit: 'cover',
  zIndex: 0,
};
import { PaidThroughLine, QuoteSheet, SpendLine } from './QuoteSheet';

/**
 * App-wide call overlay (mounted next to MiniPlayer by vite.config.mobile.ts): starts the
 * call controller while the wallet is unlocked and shows the incoming / outgoing / in-call /
 * ended screens above every tab.
 *
 * ⚠ RINGING ONLY WORKS WHILE THE APP IS OPEN. The controller polls bit-sign; a closed or
 * suspended app hears nothing. Next step: VoIP push — iOS PushKit + CallKit (APNs VoIP
 * certificate, report the call to CallKit within the push handler), Android FCM high-priority
 * data message + ConnectionService / a full-screen-intent notification — with bit-sign sending
 * the push when it inserts the `wallet_calls` row.
 */
const GOLD = 'var(--bw-accent)';
guardGround();

const Round = ({
  label,
  onClick,
  bg,
  children,
  on,
}: {
  label: string;
  onClick: () => void;
  bg?: string;
  on?: boolean;
  children: React.ReactNode;
}) => (
  <button onClick={onClick} aria-label={label} aria-pressed={on} className="flex flex-col items-center gap-2">
    <span
      className="w-16 h-16 rounded-full flex items-center justify-center"
      style={{ background: bg ?? (on ? '#F2F2F0' : '#2b2f36') }}
    >
      {children}
    </span>
    <span className="text-xs rounded-full px-2 py-0.5" style={BUTTON_WORDS}>
      {label}
    </span>
  </button>
);

const Timer = ({ since }: { since: number }) => {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="font-mono">{formatDuration(now - since)}</span>;
};

const status = (s: CallState) => {
  switch (s.phase) {
    case 'dialing':
      return 'Calling…';
    case 'ringing-out':
      return 'Ringing…';
    case 'quote':
      return 'Before you call';
    case 'incoming':
      return 'Incoming bWallet call';
    case 'connecting':
      return 'Connecting…';
    case 'active':
      return <Timer since={s.since} />;
    case 'ended':
      return s.message && s.reason !== 'hung-up' ? `${END_TEXT[s.reason]}: ${s.message}` : END_TEXT[s.reason];
    default:
      return '';
  }
};

export const CallScreen = () => {
  const { apiContext, isLocked, chromeStorageService } = useServiceContext();
  const identityAddress = chromeStorageService?.getCurrentAccountObject?.()?.account?.addresses.identityAddress;
  // The label callees verify: our full paymail (unambiguous), else the OpNS name. Shown bare.
  const { paymail, handle } = useAccountNames(identityAddress, '', '', false);
  const myName = paymail || handle;
  const { call, error, denied, sharing, remoteShare, record, recordStopFailed } = useCalls();
  useKeepOpen(busy(call));
  const [note, setNote] = useState('');
  const [naming, setNaming] = useState('');
  const localRef = useRef<HTMLVideoElement>(null);
  const remoteRef = useRef<HTMLVideoElement>(null);
  const screenRef = useRef<HTMLVideoElement>(null);
  const inCall = call.phase !== 'idle';
  // The <video> elements always exist while a call screen is up (hidden when unused), so the
  // media layer can attach tracks the moment they arrive.
  useEffect(() => {
    if (!inCall) return;
    bindVideo(localRef.current, remoteRef.current, screenRef.current);
    return () => bindVideo(null, null);
  }, [inCall]);

  useEffect(() => setCallLabel(myName || undefined), [myName]);
  // The background gives an app that calls as this account the same name (services/callSession.ts).
  useEffect(() => void keepCallName(identityAddress, myName), [identityAddress, myName]);
  // bPhone MNEE payments scan the account's deposit keys (the same count BsvWallet uses).
  const maxKeyIndex = chromeStorageService?.getCurrentAccountObject?.()?.account?.settings?.maxKeyIndex;
  useEffect(() => setMneeKeyCount((maxKeyIndex ?? 4) + 1), [maxKeyIndex]);
  // Before a wallet exists (the welcome / create screens) "unlocked" is true but there are no keys: polling then asked
  // the wallet for its identity key every 4 s and logged "Wallet not available" each time (release check, 19 Oct 2026).
  const ready = walletReady(chromeStorageService, isLocked);
  useEffect(() => {
    if (!ready || !apiContext?.wallet) return stopCalls();
    startCalls(apiContext, () => {
      const key = chromeStorageService?.getCurrentAccountObject?.()?.account?.pubKeys?.identityPubKey?.toLowerCase();
      return key && /^0[23][0-9a-f]{64}$/.test(key) ? key : null;
    });
    // Locking the wallet unmounts this (App renders it only when unlocked): stop polling.
    return stopCalls;
  }, [apiContext, ready, chromeStorageService]);

  useEffect(() => setNote(''), [call.phase]);

  // Accept before the terms were ever agreed: they are shown first, and Continue there answers.
  const termsAgreed = useTermsAccepted();
  const [answering, setAnswering] = useState<{ callId: string; video?: boolean } | null>(null);
  const ringing = call.phase === 'incoming' ? call.callId : null;
  const waits = !!answering && answering.callId === ringing;
  const answer = (opts: { video?: boolean } = {}) => {
    if (ringing && termsBeforeAnswer(termsAgreed, termsSheetUp())) setAnswering({ callId: ringing, ...opts });
    else void accept(opts);
  };
  useEffect(() => {
    if (!answering) return;
    if (!waits) return setAnswering(null); // they gave up, or it was declined
    if (!termsAgreed) return;
    setAnswering(null);
    void accept({ video: answering.video });
  }, [answering, waits, termsAgreed]);

  const rootRef = useRef<HTMLDivElement>(null);
  // Over everything for the moment in which no press counts: a frame of another site can't be told (ground.ts).
  const shield =
    useScene(callScene(call.phase, waits), rootRef) &&
    createPortal(
      <div className="fixed inset-0" style={{ zIndex: RINGING_LAYER + 1 }} data-testid="call-shift" />,
      document.body,
    );

  if (call.phase === 'idle') return shield || null;
  const peer = call.peer;
  const camLayout = videoLayout(call);
  const cam = 'camera' in call ? call : null;
  // The peer's shared screen takes over (letterboxed) with the speaker small; null restores.
  const share =
    call.phase === 'active'
      ? shareLayout({ remoteShare, remoteCamera: camLayout.remote === 'full', selfCamera: !!cam?.camera })
      : null;
  const layout = share ?? { ...camLayout, screen: 'none' as const };
  const videoOn = layout.screen === 'full' || layout.remote === 'full' || layout.self === 'full';
  const slot = (v: 'full' | 'corner' | 'none'): React.CSSProperties => ({
    ...(v === 'corner' ? CORNER : FULL),
    display: v === 'none' ? 'none' : 'block',
  });

  // On <body>: the web wallet's own column (#root, web.css) keeps everything inside it under what is put on <body>.
  return createPortal(
    <div
      ref={rootRef}
      tabIndex={-1}
      {...{ [GROUND_TOP]: '' }}
      className="fixed inset-0 flex flex-col items-center justify-between text-white outline-none"
      style={{
        zIndex: callLayer(call.phase, waits),
        background: 'linear-gradient(180deg,#141518 0%,#050506 100%)',
        paddingTop: 'calc(var(--wallet-inset-top, 0px) + 72px)',
        paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 48px)',
      }}
      role="dialog"
      aria-label="Call"
    >
      <video
        ref={screenRef}
        autoPlay
        playsInline
        muted
        aria-label="Screen shared by the other person"
        style={{ ...slot(layout.screen), objectFit: 'contain', background: '#000' }}
      />
      <video
        ref={remoteRef}
        autoPlay
        playsInline
        aria-label="Video from the other person"
        style={slot(layout.remote)}
      />
      <video
        ref={localRef}
        autoPlay
        playsInline
        muted
        aria-label="Your camera"
        style={{
          ...slot(layout.self),
          // The selfie camera is shown mirrored, as every phone does; the back camera is not.
          transform: cam?.facing === 'user' ? 'scaleX(-1)' : undefined,
        }}
      />
      {(call.phase === 'active' || call.phase === 'connecting') && (
        <RecordAskBar peer={peer} record={record} stopFailed={recordStopFailed} />
      )}
      <div
        className="relative z-[1] flex flex-col items-center gap-3 px-6 text-center"
        style={videoOn ? { textShadow: '0 1px 4px rgba(0,0,0,0.8)' } : undefined}
      >
        {!videoOn && (
          <div
            className="w-24 h-24 rounded-full flex items-center justify-center text-3xl font-bold"
            style={{ background: '#2a2208', border: `2px solid ${GOLD}`, color: GOLD }}
          >
            {bareName(peer.label).replace(/^\$/, '').slice(0, 1).toUpperCase()}
          </div>
        )}
        <div
          className="flex items-center gap-1.5 max-w-[300px] rounded-full px-3"
          style={videoOn ? BUTTON_WORDS : undefined}
        >
          <span className="text-2xl font-semibold truncate">{bareName(peer.label)}</span>
          {peer.verified && <BadgeCheck size={18} color="#2ecc71" aria-label="Name verified" />}
        </div>
        {peer.mine && (
          <div className="text-xs text-[#c9ccd1] rounded-full px-2" style={videoOn ? BUTTON_WORDS : undefined}>
            From your contacts
          </div>
        )}
        <div className="text-sm text-[#98A2B3] rounded-full px-2" style={videoOn ? BUTTON_WORDS : undefined}>
          {status(call)}
        </div>
        {IS_EXTENSION && !isCallsWindow() && call.phase !== 'incoming' && (
          <div className="text-xs text-[#98A2B3]">
            Closing this panel ends the call.{' '}
            {call.phase !== 'active' && (
              <button type="button" className="underline text-[#F5C542]" onClick={() => openCallsWindow()}>
                Open bPhone in a window
              </button>
            )}
          </div>
        )}
        {sharing && <div className="text-xs text-[color:var(--bw-accent)]">You are sharing your screen</div>}
        {remoteShare && call.phase === 'active' && (
          <div className="text-xs text-[#c9ccd1]">{bareName(peer.label)} is sharing their screen</div>
        )}
        {(note || (error && ((cam && /camera/i.test(error)) || /screen sharing/i.test(error)) ? error : '')) && (
          <div className="text-xs text-[color:var(--bw-accent)]">{note || error}</div>
        )}
        {denied && (
          <MediaPermissionNote
            kind={denied}
            onRetry={() => void retryDenied()}
            onDismiss={dismissDenied}
            className="max-w-[320px] rounded-xl px-4 py-3 text-sm text-left"
            style={{ background: '#1d1e23', color: '#fff', textShadow: 'none' }}
          />
        )}
        {PAID_CALLS_ENABLED && call.phase === 'active' && call.paying && (
          <SpendLine meter={call.paying.meter} since={call.since} clock={call.clock} />
        )}
        {PAID_CALLS_ENABLED && call.phase === 'active' && call.charging && (
          <PaidThroughLine charging={call.charging} since={call.since} clock={call.clock} />
        )}
        {PAID_CALLS_ENABLED && call.phase === 'active' && error && /payment/i.test(error) && (
          <div className="text-xs text-[#ff6b6b]">{error}</div>
        )}
      </div>

      {PAID_CALLS_ENABLED && call.phase === 'quote' && <QuoteSheet s={call} />}

      {call.phase === 'incoming' && (
        <div className="flex flex-col items-center gap-8">
          <div className="flex gap-10">
            <Round label="Decline" bg="#e5484d" onClick={() => void decline()}>
              <PhoneOff size={26} color="#fff" />
            </Round>
            <Round label="Video" bg="#2ecc71" onClick={() => answer({ video: true })}>
              <Video size={26} color="#fff" />
            </Round>
            <Round label="Accept" bg="#2ecc71" onClick={() => answer()}>
              <Phone size={26} color="#fff" />
            </Round>
          </div>
          <button
            className="flex items-center gap-1.5 text-xs text-[#98A2B3]"
            onClick={() =>
              void blockCaller(peer).catch(() => setNote('They could not be blocked. Try again in Recents.'))
            }
          >
            <Ban size={14} /> Block this caller
          </button>
        </div>
      )}

      {(call.phase === 'dialing' ||
        call.phase === 'ringing-out' ||
        call.phase === 'connecting' ||
        call.phase === 'active') && (
        <div className="relative z-[1] flex flex-col items-center gap-10">
          <div className="flex flex-wrap justify-center gap-6 px-4">
            {call.phase === 'active' && (
              <Round label={call.muted ? 'Unmute' : 'Mute'} on={call.muted} onClick={() => void toggleMute()}>
                {call.muted ? <MicOff size={24} color="#111" /> : <Mic size={24} color="#fff" />}
              </Round>
            )}
            {cam && (
              <Round label={cam.camera ? 'Camera off' : 'Camera'} on={cam.camera} onClick={() => void toggleCamera()}>
                {cam.camera ? <Video size={24} color="#111" /> : <VideoOff size={24} color="#fff" />}
              </Round>
            )}
            {cam?.camera && (
              <Round label="Flip" onClick={() => void flipCamera()}>
                <SwitchCamera size={24} color="#fff" />
              </Round>
            )}
            {call.phase === 'active' && (
              <Round label="Speaker" on={call.speaker} onClick={() => void toggleSpeaker()}>
                <Volume2 size={24} color={call.speaker ? '#111' : '#fff'} />
              </Round>
            )}
            {call.phase === 'active' && SHARE_SUPPORTED && (
              <Round
                label={sharing ? 'Stop sharing' : 'Share screen'}
                on={sharing}
                onClick={() => void toggleScreenShare()}
              >
                {sharing ? <ScreenShareOff size={24} color="#111" /> : <ScreenShare size={24} color="#fff" />}
              </Round>
            )}
            {call.phase === 'active' && layout.remote === 'full' && pipSupported(remoteRef.current) && (
              <Round
                label="Float video"
                onClick={() =>
                  void togglePip(remoteRef.current).catch(() => setNote('Picture-in-picture is not available here'))
                }
              >
                <PictureInPicture2 size={24} color="#fff" />
              </Round>
            )}
          </div>
          <Round label="Hang up" bg="#e5484d" onClick={() => void hangUp()}>
            <PhoneOff size={26} color="#fff" />
          </Round>
        </div>
      )}

      {call.phase === 'ended' && (
        <div className="flex flex-col items-center gap-4 w-full px-8">
          {call.duration !== undefined && <div className="text-sm text-[#98A2B3]">{formatDuration(call.duration)}</div>}
          {call.spent && (
            <div className="text-sm" style={{ color: GOLD }}>
              {amountLabel(call.spent.card.asset, call.spent.units)}{' '}
              {call.spent.card.asset.kind === 'bsv' ? 'in BSV' : ''} · bPhone
            </div>
          )}
          {naming === peer.key && (
            <NameThem
              of={peer.key}
              onDone={(problem) => {
                setNaming('');
                setNote(problem ?? '');
              }}
            />
          )}
          {!inBook(peer.key) && (
            <button
              className="w-full rounded-xl py-3 flex items-center justify-center gap-2 font-semibold"
              style={{ background: GOLD, color: '#1a1300' }}
              onClick={() =>
                void nameToSave(peer.key, peer.verified ? peer.label : null, async () => peer)
                  .then(async ({ name, checked }) => {
                    setNote(keptText(await addContact({ key: peer.key, name }), 'Added to friends'));
                    if (!checked) setNaming(peer.key);
                  })
                  .catch((e) => setNote(e instanceof Error ? e.message : String(e)))
              }
            >
              <UserPlus size={18} /> Add to friends
            </button>
          )}
          <button className="w-full rounded-xl py-3 font-semibold border border-[#2b2f36]" onClick={dismiss}>
            Close
          </button>
        </div>
      )}
      {shield}
    </div>,
    document.body,
  );
};

export default CallScreen;
