import { keepOpen } from '../../services/keepOpen';
import {
  ConnectionState,
  LocalVideoTrack,
  Room,
  RoomEvent,
  Track,
  VideoPresets,
  type Participant as LkParticipant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  type VideoTrack,
} from 'livekit-client';
import { isNative, YoursNative } from '../native';
import { ensureMediaAccess, setAudioSession } from '../permissions/ensureMediaAccess';
import { normIdentity, screenFeeds, screenKey, type ScreenFeed } from './stageTiles';

export type Facing = 'user' | 'environment';

export interface SpaceMediaCallbacks {
  /** Handles whose camera is live (LiveKit identity is the bChat handle, set by bit-sign). */
  onVideos: (handles: string[]) => void;
  /** Handles currently speaking (LiveKit active-speaker detection). */
  onSpeakers: (handles: string[]) => void;
  /** The SFU changed what I may publish (host brought me up or sent me back). */
  onCanPublish: (can: boolean) => void;
  /** The SFU connection is gone for good (LiveKit gave up resuming it). Not called for close(). */
  onDisconnected: () => void;
  /** LiveKit is trying to resume a dropped connection by itself (network blip, app backgrounded). */
  onReconnecting?: () => void;
  /** LiveKit resumed it. */
  onReconnected?: () => void;
  /**
   * Who is sharing a screen right now (owner handle), or null. A laptop shares as the
   * `handle.screen` identity (bit-sign `device: 'screen'`), so the phone keeps the voice.
   */
  onScreen?: (owner: string | null) => void;
  /** Every live screen share, lead first (stageTiles.screenFeeds). One tile each. */
  onScreens?: (feeds: ScreenFeed[]) => void;
  /** My own broadcast (Broadcast › Share a tab or screen) started or stopped, incl. the browser's own Stop sharing. */
  onBroadcast?: (on: boolean) => void;
}

/**
 * Can this device broadcast a tab or screen? Desktop browsers (and the Chrome extension side panel)
 * have getDisplayMedia; phone WebViews and iOS Safari do not, so the option is hidden there.
 */
export const canBroadcastScreen = () =>
  !isNative && typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';

export { ownerOfIdentity } from './stageTiles';

/**
 * LiveKit media for one bSpace (many people, one SFU room). bit-sign mints the token from the
 * participant row: listeners may only subscribe; host and speakers may publish mic and camera.
 * Joining never opens a device: the mic opens when you are on stage and say so, the camera only
 * when you turn it on. Same rule as bit-sign's space-sfu.ts, so web and wallet behave alike.
 *
 * Unlike the 1:1 CallMedia, adaptive stream and dynacast are ON: with many viewers each one only
 * receives the layers its tiles need, and a publisher stops sending layers nobody watches.
 */
export class SpaceMedia {
  private held?: () => void;
  private room: Room | null = null;
  private audio = new Map<string, HTMLMediaElement>();
  private videos = new Map<string, VideoTrack>();
  private bound = new Map<string, HTMLVideoElement>();
  /** Normalised identity → LiveKit's own identity (for getParticipantByIdentity). */
  private raw = new Map<string, string>();
  /** Shared screens by normalised publishing identity, in arrival order. ALL are shown. */
  private screens = new Map<string, VideoTrack>();
  /** Screen tiles' <video> by screenKey. */
  private screenEls = new Map<string, HTMLVideoElement>();
  private cb: SpaceMediaCallbacks | null = null;
  /** Data-packet listeners (topic, payload): survive a rejoin, since the room object is replaced. */
  private dataListeners = new Set<(topic: string | undefined, payload: Uint8Array) => void>();
  /** "Mute the room" for me: every incoming voice silenced locally (my mic is separate). */
  private deaf = false;
  me = '';

  /** Listen for LiveKit data packets (e.g. topic 'space-video'). Returns the unsubscribe. */
  onData(fn: (topic: string | undefined, payload: Uint8Array) => void): () => void {
    this.dataListeners.add(fn);
    return () => this.dataListeners.delete(fn);
  }

  get deafened() {
    return this.deaf;
  }

  /** Silence (or restore) all incoming audio on this phone only, including voices that join later. */
  setDeafened(on: boolean) {
    this.deaf = on;
    this.audio.forEach((el) => {
      el.muted = on;
    });
  }

  async connect(url: string, token: string, cb: SpaceMediaCallbacks): Promise<void> {
    const room = new Room({
      // pixelDensity 'screen': pick the simulcast layer for DEVICE pixels. The default (1) sized
      // a full-width tile on a 3x phone as ~390px and pulled the 360p layer, then upscaled it.
      adaptiveStream: { pixelDensity: 'screen' },
      dynacast: true,
      audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      // Capture at 720p30 explicitly: mobile WebViews otherwise hand back whatever the camera
      // defaults to (often 640x480), and the top layer can be no sharper than the capture.
      videoCaptureDefaults: { resolution: VideoPresets.h720.resolution },
      publishDefaults: {
        stopMicTrackOnMute: true,
        simulcast: true,
        // Top layer 720p at 2 Mbps (LiveKit's default is 1.7); lower layers for small tiles.
        videoEncoding: { maxBitrate: 2_000_000, maxFramerate: 30 },
        videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
        // 'balanced' drops a little frame rate before resolution on a weak uplink, instead of
        // the browser default for camera tracks which sheds resolution first (the blocky look).
        degradationPreference: 'balanced',
        // Screen share: 1080p30 at 4 Mbps: enough for text AND a moving VJ mix (Broadcast).
        screenShareEncoding: { maxBitrate: 4_000_000, maxFramerate: 30 },
      },
    });
    this.room = room;
    this.cb = cb;
    room
      .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, pub: RemoteTrackPublication, who: RemoteParticipant) => {
        if (track.kind === Track.Kind.Audio) {
          const el = track.attach();
          el.style.display = 'none';
          el.muted = this.deaf;
          document.body.appendChild(el);
          this.audio.set(`${who.identity}:${pub.trackSid}`, el);
        } else if (track.kind === Track.Kind.Video && pub.source === Track.Source.ScreenShare) {
          const id = this.keyOf(who.identity);
          this.screens.delete(id);
          this.screens.set(id, track as VideoTrack);
          this.emitScreen();
        } else if (track.kind === Track.Kind.Video) {
          // Camera (or an untagged video source): one tile per identity.
          const id = this.keyOf(who.identity);
          this.videos.set(id, track as VideoTrack);
          this.reattach(id);
          this.emitVideos();
        }
      })
      .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack, pub: RemoteTrackPublication, who: RemoteParticipant) => {
        const id = normIdentity(who.identity);
        if (track.kind === Track.Kind.Video && this.screens.get(id) === track) {
          track.detach();
          this.screens.delete(id);
          this.emitScreen();
          return;
        }
        if (track.kind === Track.Kind.Video) {
          track.detach();
          if (this.videos.get(id) === track) this.videos.delete(id);
          this.emitVideos();
          return;
        }
        track.detach().forEach((el) => el.remove());
        this.audio.delete(`${who.identity}:${pub.trackSid}`);
      })
      .on(RoomEvent.DataReceived, (payload: Uint8Array, _who?: RemoteParticipant, _kind?: unknown, topic?: string) => {
        if (this.room !== room) return;
        this.dataListeners.forEach((f) => f(topic, payload));
      })
      .on(RoomEvent.TrackMuted, () => this.emitVideos())
      .on(RoomEvent.TrackUnmuted, () => this.emitVideos())
      .on(RoomEvent.LocalTrackPublished, (pub) => {
        this.emitVideos();
        if (pub.source === Track.Source.ScreenShare) {
          this.emitScreen();
          this.cb?.onBroadcast?.(true);
        }
      })
      .on(RoomEvent.LocalTrackUnpublished, (pub) => {
        this.emitVideos();
        // Also fires when the browser's own "Stop sharing" bar ends the capture.
        if (pub.source === Track.Source.ScreenShare) {
          this.emitScreen();
          this.cb?.onBroadcast?.(false);
        }
      })
      .on(RoomEvent.ParticipantDisconnected, (who: RemoteParticipant) => {
        const id = normIdentity(who.identity);
        if (this.videos.delete(id)) this.emitVideos();
        if (this.screens.delete(id)) this.emitScreen();
      })
      .on(RoomEvent.ActiveSpeakersChanged, (speakers: LkParticipant[]) =>
        this.cb?.onSpeakers(speakers.map((p) => p.identity)),
      )
      .on(RoomEvent.ParticipantPermissionsChanged, () => {
        const can = !!room.localParticipant.permissions?.canPublish;
        // Sent back to the audience: the SFU already stopped forwarding us; release the devices too.
        if (!can) void this.releaseDevices();
        this.cb?.onCanPublish(can);
      })
      // Only the CURRENT room reports: a room replaced by rejoin() or closed by close() is quiet.
      .on(RoomEvent.Reconnecting, () => this.room === room && this.cb?.onReconnecting?.())
      .on(RoomEvent.Reconnected, () => this.room === room && this.cb?.onReconnected?.())
      .on(RoomEvent.Disconnected, () => this.room === room && this.cb?.onDisconnected());
    await room.connect(url, token, { autoSubscribe: true });
    this.held ??= keepOpen(); // in a Space: a site's button leaves the wallet open (services/keepOpen.ts)
    this.me = this.keyOf(room.localParticipant.identity);
    await room.startAudio().catch(() => undefined);
    if (isNative) await YoursNative.audioSetSpeaker({ on: true }).catch(() => undefined);
  }

  /** True when there is no usable SFU connection (never joined, dropped, or LiveKit gave up). */
  get disconnected() {
    return !this.room || this.room.state === ConnectionState.Disconnected;
  }

  /**
   * Rejoin after a drop with a FRESH token (the old one may name a room LiveKit already closed;
   * bit-sign's token route recreates it). Remote media is rebuilt from scratch; my mic and camera
   * come back exactly as they were (prior mute state), never more.
   */
  async rejoin(url: string, token: string, prior: { mic: boolean; camera: boolean; facing?: Facing }): Promise<void> {
    const cb = this.cb;
    if (!cb) throw new Error('Not in a space.');
    const old = this.room;
    this.room = null; // silences the old room's events before it is torn down
    this.audio.forEach((el) => el.remove());
    this.audio.clear();
    this.videos.clear();
    this.screens.clear();
    await old?.disconnect().catch(() => undefined);
    await this.connect(url, token, cb);
    if (prior.mic) await this.setMic(true).catch(() => undefined);
    if (prior.camera) await this.setCamera(true, prior.facing).catch(() => undefined);
    this.emitVideos();
    this.emitScreen();
  }

  private keyOf(identity: string) {
    const id = normIdentity(identity);
    this.raw.set(id, identity);
    return id;
  }

  private participant(handle: string) {
    const room = this.room;
    if (!room) return undefined;
    const id = normIdentity(handle);
    return id === this.me ? room.localParticipant : room.getParticipantByIdentity(this.raw.get(id) ?? handle);
  }

  private localVideo(): LocalVideoTrack | null {
    const pub = this.room?.localParticipant.getTrackPublication(Track.Source.Camera);
    const t = (pub?.track as LocalVideoTrack | undefined) ?? null;
    return t && !pub?.isMuted ? t : null;
  }

  private emitVideos() {
    const live = [...this.videos.entries()].filter(([, t]) => !t.isMuted).map(([h]) => h);
    if (this.localVideo()) live.unshift(this.me);
    this.cb?.onVideos(live);
    for (const h of live) this.reattach(h);
  }

  private localScreen(): VideoTrack | null {
    const pub = this.room?.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    return (pub?.track as VideoTrack | undefined) ?? null;
  }

  /** Every live screen share, lead first (my own broadcast, then newest). */
  screenFeeds(): ScreenFeed[] {
    return screenFeeds([...this.screens.keys()], this.me, !!this.localScreen());
  }

  private screenTrack(key: string): VideoTrack | null {
    const mine = this.localScreen();
    if (mine && key === screenKey(this.me)) return mine;
    for (const [id, t] of this.screens) if (screenKey(id) === key) return t;
    return null;
  }

  private emitScreen() {
    const feeds = this.screenFeeds();
    this.cb?.onScreen?.(feeds[0]?.owner ?? null);
    this.cb?.onScreens?.(feeds);
    for (const f of feeds) this.reattachScreen(f.key);
  }

  private reattachScreen(key: string) {
    const el = this.screenEls.get(key);
    const t = this.screenTrack(key);
    if (el && t && !t.attachedElements.includes(el)) t.attach(el);
  }

  /** A screen tile (keyed `screen:<identity>`) hands in its <video> (or null when it unmounts). */
  bindScreen(key: string, el: HTMLVideoElement | null) {
    const old = this.screenEls.get(key);
    if (old && old !== el) this.screenTrack(key)?.detach(old);
    if (el) this.screenEls.set(key, el);
    else this.screenEls.delete(key);
    this.reattachScreen(key);
  }

  private trackOf(handle: string): VideoTrack | null {
    const id = normIdentity(handle);
    return id === this.me ? this.localVideo() : (this.videos.get(id) ?? null);
  }

  private reattach(who: string) {
    const handle = normIdentity(who);
    const el = this.bound.get(handle);
    const t = this.trackOf(handle);
    if (el && t && !t.attachedElements.includes(el)) t.attach(el);
  }

  /** A stage tile hands in its <video> (or null when it unmounts). */
  bindVideo(who: string, el: HTMLVideoElement | null) {
    const handle = normIdentity(who);
    const old = this.bound.get(handle);
    if (old && old !== el) this.trackOf(handle)?.detach(old);
    if (el) this.bound.set(handle, el);
    else this.bound.delete(handle);
    this.reattach(handle);
  }

  /**
   * Speaker grid (SpeakerGrid.tsx): pause or resume one speaker's camera on this phone. A paused
   * track stays subscribed, so the tile keeps its last frame and resumes without renegotiating; the
   * SFU stops forwarding it meanwhile. Tile size picks the simulcast layer itself (adaptiveStream
   * sizes each track to its <video>, so small tiles get the low layer; an explicit setVideoQuality
   * is ignored while adaptiveStream is on).
   */
  setVideoLive(handle: string, live: boolean) {
    if (normIdentity(handle) === this.me) return;
    const pub = this.participant(handle)?.getTrackPublication(Track.Source.Camera) as
      | RemoteTrackPublication
      | undefined;
    if (pub && pub.isEnabled !== live) pub.setEnabled(live);
  }

  /** Audio level 0..1 for a handle (LiveKit's smoothed participant level), read by the stage tiles' meters. */
  levelOf(handle: string): number {
    return this.participant(handle)?.audioLevel ?? 0;
  }

  get broadcasting() {
    return !!this.localScreen();
  }

  /**
   * Broadcast a tab or screen into the Space (the AV mixer tab, a game, slides): LiveKit screen-share
   * video plus the tab's sound where the browser offers it (Chrome: tick "Share tab audio").
   * bit-sign's token already grants host and speakers `screen_share` + `screen_share_audio`; a
   * listener's attempt is refused by the SFU. Throws if the picker is cancelled.
   */
  async startBroadcast() {
    const lp = this.room?.localParticipant;
    if (!lp) throw new Error('Not in a Space.');
    if (!lp.permissions?.canPublish) throw new Error('Only the host and speakers can broadcast.');
    await lp.setScreenShareEnabled(true, {
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      resolution: VideoPresets.h1080.resolution,
      contentHint: 'motion',
      preferCurrentTab: false,
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      systemAudio: 'include',
    } as Parameters<typeof lp.setScreenShareEnabled>[1]);
    this.emitScreen();
  }

  async stopBroadcast() {
    await this.room?.localParticipant.setScreenShareEnabled(false).catch(() => undefined);
    this.emitScreen();
  }

  get canPublish() {
    return !!this.room?.localParticipant.permissions?.canPublish;
  }

  get micOn() {
    return !!this.room?.localParticipant.isMicrophoneEnabled;
  }

  get cameraOn() {
    return !!this.localVideo();
  }

  /** Opens the mic (the OS asks for permission the first time). Throws if refused or not granted. */
  async setMic(on: boolean) {
    if (on) await ensureMediaAccess('mic');
    await this.room?.localParticipant.setMicrophoneEnabled(on);
  }

  async setCamera(on: boolean, facing: Facing = 'user') {
    if (on) await ensureMediaAccess('camera');
    await this.room?.localParticipant.setCameraEnabled(on, on ? { facingMode: facing } : undefined);
    this.emitVideos();
  }

  async flipCamera(facing: Facing) {
    await this.localVideo()?.restartTrack({ facingMode: facing });
    this.reattach(this.me);
  }

  private async releaseDevices() {
    const lp = this.room?.localParticipant;
    if (!lp) return;
    await lp.setMicrophoneEnabled(false).catch(() => undefined);
    await lp.setCameraEnabled(false).catch(() => undefined);
    await lp.setScreenShareEnabled(false).catch(() => undefined);
    this.emitVideos();
  }

  async close() {
    this.held?.();
    this.held = undefined;
    const room = this.room;
    this.room = null;
    this.cb = null;
    this.audio.forEach((el) => el.remove());
    this.audio.clear();
    this.videos.clear();
    this.bound.clear();
    this.screens.clear();
    this.screenEls.clear();
    this.raw.clear();
    if (isNative) await YoursNative.audioSetSpeaker({ on: false }).catch(() => undefined);
    // Disconnecting stops local tracks, which releases the mic and camera (and their indicators).
    await room?.disconnect().catch(() => undefined);
    setAudioSession('auto');
  }
}
