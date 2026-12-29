import {
  ConnectionQuality,
  ConnectionState,
  LocalVideoTrack,
  Room,
  RoomEvent,
  Track,
  type RemoteTrack,
  type RemoteTrackPublication,
  type TrackPublication,
} from 'livekit-client';
import { isNative, YoursNative } from '../native';
import type { Link } from './clock';
import type { Facing } from './machine';
import { RECORD_MAX_BYTES, RECORD_TOPIC } from './recordAsk';
import { isPermissionDenied } from '../permissions/mediaPermission';
import { ensureMediaAccess, setAudioSession } from '../permissions/ensureMediaAccess';

export interface MediaCallbacks {
  onDisconnected: () => void;
  /** The peer's camera started or stopped showing. */
  onRemoteVideo?: (on: boolean) => void;
  /** A JSON message from the peer over the call's data channel (bPhone payment receipts). */
  onData?: (msg: unknown) => void;
  /** The peer's shared screen started or stopped showing. */
  onRemoteShare?: (on: boolean) => void;
  /** The worse of the two connections to the call's room: once we are in it, and each time one changes (clock.ts). */
  onLink?: (link: Link) => void;
  /** Our screen share ended outside the app (the browser's own "Stop sharing" bar). */
  onLocalShareEnded?: () => void;
  /** A message about recording this call, from the other person in it and nobody else (recordAsk.ts). */
  onRecord?: (msg: unknown) => void;
  /** The other person left the call's room, or came (back) into it. */
  onPeerChanged?: () => void;
}

const DATA_TOPIC = 'bphone';

/**
 * LiveKit media for one 1-to-1 call. Microphone always; camera only when the user turns it on
 * (bit-sign's call token grants microphone + camera; a grant is not a default). Remote audio
 * goes to hidden <audio> elements; remote and local video are attached to <video> elements the
 * CallScreen hands in via `bindVideo`. Speaker routing is native (AVAudioSession /
 * AudioManager); a WebView cannot pick the earpiece vs loudspeaker itself.
 */
export class CallMedia {
  private room: Room | null = null;
  private els: HTMLMediaElement[] = [];
  private remoteVideo: RemoteTrack | null = null;
  private remoteEl: HTMLVideoElement | null = null;
  private localEl: HTMLVideoElement | null = null;
  private remoteScreen: RemoteTrack | null = null;
  private screenEl: HTMLVideoElement | null = null;
  private cb: MediaCallbacks | null = null;
  private away: () => 'ours' | 'theirs' | null = () => 'ours';

  /** Who isn't in the room, from its own list. Nobody: `onLink` is told so too. */
  whoIsAway(): 'ours' | 'theirs' | null {
    return this.away();
  }

  /** `peer`: the other person's identity key, which is who they are in the call's room too. */
  constructor(private readonly peer: string) {}

  async connect(
    url: string,
    token: string,
    cb: MediaCallbacks,
    opts: { camera?: boolean; facing?: Facing } = {},
  ): Promise<{ cameraFailed: boolean; micDenied: boolean; cameraDenied: boolean; micError: string | null }> {
    const room = new Room({ adaptiveStream: false, dynacast: false });
    this.room = room;
    this.cb = cb;
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
      if (track.kind === Track.Kind.Audio) {
        const el = track.attach();
        el.style.display = 'none';
        document.body.appendChild(el);
        this.els.push(el);
      } else if (track.kind === Track.Kind.Video && track.source === Track.Source.ScreenShare) {
        this.remoteScreen = track;
        if (this.screenEl) track.attach(this.screenEl);
        this.emitShare();
      } else if (track.kind === Track.Kind.Video) {
        this.remoteVideo = track;
        if (this.remoteEl) track.attach(this.remoteEl);
        this.emitRemote();
      }
    });
    room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
      track.detach().forEach((el) => {
        if (el !== this.remoteEl && el !== this.screenEl) el.remove();
      });
      if (track === this.remoteScreen) {
        this.remoteScreen = null;
        this.emitShare();
      }
      if (track === this.remoteVideo) {
        this.remoteVideo = null;
        this.emitRemote();
      }
    });
    // A peer turning the camera off mutes the publication rather than unpublishing it.
    const onMute = (pub: TrackPublication) => {
      if (pub.kind === Track.Kind.Video && (pub as RemoteTrackPublication).track === this.remoteVideo)
        this.emitRemote();
      if ((pub as RemoteTrackPublication).track === this.remoteScreen && this.remoteScreen) this.emitShare();
    };
    room.on(RoomEvent.TrackMuted, onMute);
    room.on(RoomEvent.TrackUnmuted, onMute);
    room.on(RoomEvent.LocalTrackUnpublished, (pub: TrackPublication) => {
      if (pub.source === Track.Source.ScreenShare) this.cb?.onLocalShareEnded?.();
    });
    // Resuming a connection keeps our place in the room; starting it again doesn't, so then we were gone.
    let [ours, theirs]: Link[] = ['here', 'gone'];
    const link = (change: () => void) => () => {
      change();
      this.cb?.onLink?.([ours, theirs].includes('gone') ? 'gone' : [ours, theirs].includes('lost') ? 'lost' : 'here');
    };
    room.on(
      RoomEvent.SignalReconnecting,
      link(() => (ours = ours === 'gone' ? 'gone' : 'lost')),
    );
    room.on(
      RoomEvent.Reconnecting,
      link(() => (ours = 'gone')),
    );
    room.on(
      RoomEvent.Reconnected,
      link(() => (ours = 'here')),
    );
    room.on(
      RoomEvent.ParticipantDisconnected,
      link(() => (theirs = 'gone')),
    );
    room.on(
      RoomEvent.ParticipantConnected,
      link(() => (theirs = 'here')),
    );
    room.on(RoomEvent.ConnectionQualityChanged, (quality, who) => {
      if (who === room.localParticipant || theirs === 'gone') return;
      link(() => (theirs = quality === ConnectionQuality.Lost ? 'lost' : 'here'))();
    });
    room.on(RoomEvent.Disconnected, cb.onDisconnected);
    room.on(RoomEvent.ParticipantDisconnected, () => this.cb?.onPeerChanged?.());
    room.on(RoomEvent.DataReceived, (payload: Uint8Array, from, _k, topic?: string) => {
      if (topic === RECORD_TOPIC) {
        if (from?.identity !== this.peer || payload.byteLength > RECORD_MAX_BYTES) return;
        try {
          this.cb?.onRecord?.(JSON.parse(new TextDecoder().decode(payload)));
        } catch {
          /* badly formed */
        }
        return;
      }
      if (topic !== DATA_TOPIC || !this.cb?.onData || payload.byteLength > 4096) return;
      try {
        this.cb.onData(JSON.parse(new TextDecoder().decode(payload)));
      } catch {
        /* not ours */
      }
    });
    await room.connect(url, token, { autoSubscribe: true });
    // Who is there already; whoever comes later is told as they come.
    const lookAround = link(() => (theirs = room.remoteParticipants.size ? 'here' : 'gone'));
    lookAround();
    this.away = () => {
      if (room.state !== ConnectionState.Connected) return 'ours';
      if (!room.remoteParticipants.size) return 'theirs';
      ours = 'here';
      lookAround();
      return null;
    };
    // A refused mic must not cost the call either: connect muted and let the user fix it in Settings.
    let micDenied = false;
    let micError: string | null = null;
    try {
      await ensureMediaAccess('mic');
      await room.localParticipant.setMicrophoneEnabled(true);
    } catch (e) {
      // ⚠ NEVER LET THE MIC END THE CALL. A throw here used to bubble up and drop the caller while
      // the callee stayed connected. Refused → the Settings note; anything else (e.g. iOS audio
      // session not ready) → stay connected muted and say so.
      if (isPermissionDenied(e)) micDenied = true;
      else micError = e instanceof Error ? e.message : String(e);
    }
    await room.startAudio().catch(() => undefined);
    // A refused or missing camera must not cost the call: report it and stay on voice.
    if (!opts.camera) return { cameraFailed: false, micDenied, cameraDenied: false, micError };
    try {
      await this.setCamera(true, opts.facing ?? 'user');
      return { cameraFailed: false, micDenied, cameraDenied: false, micError };
    } catch (e) {
      return { cameraFailed: true, micDenied, cameraDenied: isPermissionDenied(e), micError };
    }
  }

  private emitRemote() {
    const t = this.remoteVideo;
    this.cb?.onRemoteVideo?.(!!t && !t.isMuted);
  }

  private emitShare() {
    const t = this.remoteScreen;
    this.cb?.onRemoteShare?.(!!t && !t.isMuted);
  }

  private localVideo(): LocalVideoTrack | null {
    const pub = this.room?.localParticipant.getTrackPublication(Track.Source.Camera);
    return (pub?.track as LocalVideoTrack | undefined) ?? null;
  }

  /** Point the screen's <video> elements at the call (null to unbind). */
  bindVideo(local: HTMLVideoElement | null, remote: HTMLVideoElement | null, screen: HTMLVideoElement | null = null) {
    if (this.screenEl && this.screenEl !== screen) this.remoteScreen?.detach(this.screenEl);
    this.screenEl = screen;
    if (screen && this.remoteScreen) this.remoteScreen.attach(screen);
    if (this.remoteEl && this.remoteEl !== remote) this.remoteVideo?.detach(this.remoteEl);
    if (this.localEl && this.localEl !== local) this.localVideo()?.detach(this.localEl);
    this.remoteEl = remote;
    this.localEl = local;
    if (remote && this.remoteVideo) this.remoteVideo.attach(remote);
    if (local) this.localVideo()?.attach(local);
  }

  /** Turn our camera on (publishing it) or off (muting it; the peer sees the avatar again). */
  async setCamera(on: boolean, facing: Facing) {
    const room = this.room;
    if (!room) return;
    if (on) await ensureMediaAccess('camera');
    await room.localParticipant.setCameraEnabled(on, on ? { facingMode: facing } : undefined);
    if (on && this.localEl) this.localVideo()?.attach(this.localEl);
  }

  /**
   * Share our screen (getDisplayMedia via LiveKit; the browser shows its own picker) or stop.
   * Desktop browsers / extension only: the button is hidden where canShareScreen() is false.
   */
  async setScreenShare(on: boolean) {
    await this.room?.localParticipant.setScreenShareEnabled(on, on ? { audio: false } : undefined);
  }

  /** Switch between the front and back camera without unpublishing. */
  async flipCamera(facing: Facing) {
    const t = this.localVideo();
    if (!t) return;
    await t.restartTrack({ facingMode: facing });
    if (this.localEl) t.attach(this.localEl);
  }

  /** Send a small JSON message to the peer (reliable). False when it could not be sent. */
  async sendData(msg: unknown, topic = DATA_TOPIC): Promise<boolean> {
    const room = this.room;
    // Without leave to send data LiveKit drops the message and says nothing.
    if (!room || room.localParticipant.permissions?.canPublishData === false) return false;
    return room.localParticipant
      .publishData(new TextEncoder().encode(JSON.stringify(msg)), { reliable: true, topic })
      .then(
        () => true,
        () => false,
      );
  }

  async setMuted(muted: boolean) {
    if (!muted) await ensureMediaAccess('mic');
    await this.room?.localParticipant.setMicrophoneEnabled(!muted);
  }

  async setSpeaker(on: boolean) {
    if (isNative) await YoursNative.audioSetSpeaker({ on }).catch(() => undefined);
  }

  async close() {
    const room = this.room;
    this.room = null;
    this.cb = null;
    this.away = () => 'ours';
    this.els.forEach((el) => el.remove());
    this.els = [];
    if (this.remoteEl) this.remoteVideo?.detach(this.remoteEl);
    this.remoteVideo = null;
    this.remoteEl = null;
    this.localEl = null;
    if (this.screenEl) this.remoteScreen?.detach(this.screenEl);
    this.remoteScreen = null;
    this.screenEl = null;
    if (isNative) await YoursNative.audioSetSpeaker({ on: false }).catch(() => undefined);
    // Disconnecting stops local tracks, which releases the camera (and its indicator light).
    await room?.disconnect().catch(() => undefined);
    setAudioSession('auto');
  }
}
