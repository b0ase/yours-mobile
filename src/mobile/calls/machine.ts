/**
 * The phone's view of a 1-to-1 call, as a pure reducer (tested in machine.test.ts).
 *
 *   idle ─DIAL─▶ dialing ─PLACED─▶ ringing-out ─REMOTE(active)─▶ active ─HANGUP/REMOTE(ended)─▶ ended
 *   idle ─QUOTE─▶ quote ─ACCEPT_QUOTE─▶ dialing (metered, bPhone)   quote ─DECLINE_QUOTE─▶ idle
 *   idle ─RING_IN─▶ incoming ─ACCEPT─▶ connecting ─MEDIA_UP─▶ active
 *                        └─DECLINE / REMOTE(cancelled|missed)─▶ ended
 *   ended ─DISMISS─▶ idle
 *
 * The server (bit-sign wallet-call-policy) is the authority on the call itself; this only
 * tracks what the screen should show and refuses events that make no sense in a phase, so a
 * late poll result can never resurrect a call the user already hung up.
 */

import { startMeter, type Meter, type PayNotice, type PayTo, type RateCard } from './rateCard';
import { clockS, linkChanged, START_CLOCK, type Link, type MoneyClock } from './clock';
import { asking, claimed, goFree, settled, startCharging, type Charging } from './receipts';

export type ServerStatus = 'ringing' | 'active' | 'declined' | 'cancelled' | 'missed' | 'ended';

export interface ServerCall {
  id: string;
  direction: 'outgoing' | 'incoming';
  peer_key: string;
  peer_label: string | null;
  status: ServerStatus;
  created_at: string;
  answered_at: string | null;
  ended_at: string | null;
}

export interface Peer {
  key: string;
  /** What to show: a verified name, else the label the other side claimed, else a short key. */
  label: string;
  /** The name was looked up just now, and is this key's. */
  verified: boolean;
  /** `label` is the person's own word for them, from their contacts. Never a checked name. */
  mine?: true;
}

export type EndReason =
  | 'hung-up'
  | 'remote-ended'
  | 'declined'
  | 'missed'
  | 'cancelled'
  | 'failed'
  | 'unavailable'
  /** The other person was out of the call's room for too long. */
  | 'lost'
  /** We were. */
  | 'cut'
  /** bPhone: the callee's phone ended an unpaid call. */
  | 'unpaid'
  /** bPhone: the caller's max spend ran out. */
  | 'cap'
  /** bPhone: a payment that got no clear answer took the whole max spend. */
  | 'unclear';

/** Which camera: the selfie one, or the one on the back. */
export type Facing = 'user' | 'environment';

/**
 * Video is a property of a call, not a kind of call: either side can turn its camera on or off
 * at any point, so a voice call and a video call are the same call with `camera` false/true.
 * `camera` is OUR camera (what we publish); `remoteVideo` is whether the peer's camera is
 * showing. With both false the call is exactly the audio-only call it always was.
 */
export interface VideoState {
  camera: boolean;
  facing: Facing;
  remoteVideo: boolean;
}

/**
 * bPhone (rateCard.ts): a priced call carries, on the CALLER's side, the meter it pays with and
 * where the money goes; on the CALLEE's side, their own card and how far the caller has paid.
 * Both absent = a free call, exactly as before.
 */
export interface PaidState {
  paying?: { meter: Meter; payTo: PayTo };
  charging?: Charging;
  /** Who is in the call's room, and so the time that is paid for (clock.ts). */
  clock?: MoneyClock;
}

export type CallState =
  | { phase: 'idle' }
  /** The callee charges: show the rate and a max spend before anything rings. */
  | { phase: 'quote'; peer: Peer; card: RateCard; payTo: PayTo; video: boolean }
  | ({ phase: 'dialing'; peer: Peer } & VideoState & PaidState)
  | ({ phase: 'ringing-out'; peer: Peer; callId: string } & VideoState & PaidState)
  | { phase: 'incoming'; peer: Peer; callId: string }
  | ({ phase: 'connecting'; peer: Peer; callId: string } & VideoState & PaidState)
  | ({ phase: 'active'; peer: Peer; callId: string; since: number; muted: boolean; speaker: boolean } & VideoState &
      PaidState)
  | {
      phase: 'ended';
      peer: Peer;
      callId: string | null;
      reason: EndReason;
      message?: string;
      duration?: number;
      /** What this side paid (caller) or was paid (callee) on a priced call. */
      spent?: { card: RateCard; units: number };
    };

export type CallEvent =
  | { type: 'DIAL'; peer: Peer; video?: boolean }
  /** The callee has a price: ask the caller first. */
  | { type: 'QUOTE'; peer: Peer; card: RateCard; payTo: PayTo; video?: boolean }
  /** The caller accepted the rate with a max spend (card units): dial, metered. */
  | { type: 'ACCEPT_QUOTE'; maxUnits: number }
  | { type: 'DECLINE_QUOTE' }
  | { type: 'PLACED'; callId: string }
  | { type: 'RING_IN'; call: ServerCall; peer: Peer }
  /** Their name was looked up meanwhile. The same person, or it is about another call. */
  | { type: 'NAMED'; peer: Peer }
  /** `charging`: my own rate card when I charge for calls (callee side). */
  | { type: 'ACCEPT'; video?: boolean; charging?: RateCard | null }
  | { type: 'DECLINE' }
  | { type: 'MEDIA_UP'; at: number }
  | { type: 'REMOTE'; callId: string; status: ServerStatus; at: number }
  /** Caller side: the meter advanced (a payment went out, or it stopped). */
  | { type: 'METER'; meter: Meter }
  /** Caller side: a payment ended. Applied only to the call and the payment it belongs to, while still in flight. */
  | { type: 'PAID'; callId: string; payment: number; settle: (m: Meter) => Meter }
  /** Callee side: the caller named a payment. Only a claim: it counts when this wallet has seen it (receipts.ts). */
  | { type: 'RECEIPT'; notice: PayNotice; at: number }
  /** Callee side: that payment was looked up, and this is what it brought. */
  | { type: 'RECEIVED'; callId: string; txid: string; units: number; at: number }
  /** Callee side: a payment was named, and isn't there. Ask whether to go on for free; and they said yes. */
  | { type: 'ASK_FREE'; at: number }
  | { type: 'GO_FREE' }
  /** Somebody's connection to the call: ours or theirs, whichever is worse. */
  | { type: 'LINK'; link: Link; at: number }
  | { type: 'HANGUP'; at: number; reason?: 'unpaid' | 'cap' | 'unclear' | 'lost' | 'cut' }
  | { type: 'FAIL'; message: string; reason?: EndReason }
  | { type: 'TOGGLE_MUTE' }
  | { type: 'TOGGLE_SPEAKER' }
  | { type: 'TOGGLE_CAMERA' }
  | { type: 'FLIP_CAMERA' }
  | { type: 'REMOTE_VIDEO'; on: boolean }
  | { type: 'DISMISS' };

export const IDLE: CallState = { phase: 'idle' };

/** Has a payment bought any time: seen by the wallet that is paid, or sent by the one that pays? Part of a flat price hasn't. */
const hasPaid = (s: PaidState): boolean => (s.charging?.paidThroughS ?? s.paying?.meter.paidThroughS ?? 0) > 0;
/** Seconds of this call that are to be paid for. */
export const paidClock = (s: { since: number } & PaidState, now: number): number =>
  clockS(s.clock ?? START_CLOCK, s.since, now, hasPaid(s));

const callIdOf = (s: CallState): string | null => ('callId' in s ? s.callId : null);

const spentOf = (s: CallState): { card: RateCard; units: number } | undefined => {
  if (!('paying' in s || 'charging' in s)) return undefined;
  const p = (s as PaidState).paying;
  if (p) return { card: p.meter.card, units: p.meter.paidUnits };
  const c = (s as PaidState).charging;
  return c ? { card: c.card, units: c.paidUnits } : undefined;
};

const ended = (
  s: Exclude<CallState, { phase: 'idle' }>,
  reason: EndReason,
  at?: number,
  message?: string,
): CallState => ({
  phase: 'ended',
  peer: s.peer,
  callId: callIdOf(s),
  reason,
  message,
  duration: s.phase === 'active' && at !== undefined ? Math.max(0, at - s.since) : undefined,
  spent: spentOf(s),
});

/**
 * Whoever pays doesn't take a bad connection off the time: the other side may not have been told of it, and would find the
 * payments late. At most LOST_S is paid ahead that way.
 */
const linkFor = (s: PaidState, link: Link): Link => (s.paying && link === 'lost' ? 'here' : link);

const paidOf = (s: PaidState): PaidState => ({
  ...(s.paying ? { paying: s.paying } : {}),
  ...(s.charging ? { charging: s.charging } : {}),
  ...(s.clock ? { clock: s.clock } : {}),
});

const NO_VIDEO: VideoState = { camera: false, facing: 'user', remoteVideo: false };
const videoOf = (s: VideoState): VideoState => ({ camera: s.camera, facing: s.facing, remoteVideo: s.remoteVideo });
/** States that carry camera/remote-video fields (everything a media connection can exist in). */
const hasVideo = (s: CallState): s is Extract<CallState, VideoState> =>
  s.phase === 'dialing' || s.phase === 'ringing-out' || s.phase === 'connecting' || s.phase === 'active';

const REMOTE_END: Partial<Record<ServerStatus, EndReason>> = {
  declined: 'declined',
  cancelled: 'cancelled',
  missed: 'missed',
  ended: 'remote-ended',
};

export function reduce(s: CallState, e: CallEvent): CallState {
  switch (e.type) {
    case 'DIAL':
      return s.phase === 'idle' || s.phase === 'ended'
        ? { phase: 'dialing', peer: e.peer, ...NO_VIDEO, camera: !!e.video }
        : s;
    case 'QUOTE':
      return s.phase === 'idle' || s.phase === 'ended'
        ? { phase: 'quote', peer: e.peer, card: e.card, payTo: e.payTo, video: !!e.video }
        : s;
    case 'ACCEPT_QUOTE':
      return s.phase === 'quote'
        ? {
            phase: 'dialing',
            peer: s.peer,
            ...NO_VIDEO,
            camera: s.video,
            paying: { meter: startMeter(s.card, e.maxUnits), payTo: s.payTo },
          }
        : s;
    case 'DECLINE_QUOTE':
      return s.phase === 'quote' ? IDLE : s;
    case 'PLACED':
      return s.phase === 'dialing'
        ? { phase: 'ringing-out', peer: s.peer, callId: e.callId, ...videoOf(s), ...paidOf(s) }
        : s;
    case 'RING_IN':
      // Busy: a second incoming call while on (or placing) one is ignored; the caller hears
      // it ring out to missed. Only a fresh idle/ended screen takes it.
      if (s.phase !== 'idle' && s.phase !== 'ended') return s;
      if (e.call.status !== 'ringing' || e.call.direction !== 'incoming') return s;
      return { phase: 'incoming', peer: e.peer, callId: e.call.id };
    case 'NAMED':
      return s.phase !== 'idle' && s.peer.key === e.peer.key ? { ...s, peer: e.peer } : s;
    case 'ACCEPT':
      return s.phase === 'incoming'
        ? {
            phase: 'connecting',
            peer: s.peer,
            callId: s.callId,
            ...NO_VIDEO,
            camera: !!e.video,
            ...(e.charging ? { charging: startCharging(e.charging) } : {}),
          }
        : s;
    case 'DECLINE':
      return s.phase === 'incoming' ? ended(s, 'declined') : s;
    case 'MEDIA_UP':
      return s.phase === 'connecting'
        ? {
            phase: 'active',
            peer: s.peer,
            callId: s.callId,
            since: e.at,
            muted: false,
            speaker: false,
            ...videoOf(s),
            ...paidOf(s),
          }
        : s;
    case 'METER':
      return hasVideo(s) && s.paying ? { ...s, paying: { ...s.paying, meter: e.meter } } : s;
    case 'PAID': {
      if (s.phase !== 'active' || s.callId !== e.callId || !s.paying) return s;
      const { meter } = s.paying;
      if (!meter.paying || meter.payment !== e.payment) return s;
      return { ...s, paying: { ...s.paying, meter: e.settle(meter) } };
    }
    case 'RECEIPT': {
      // It may come while this side is still joining: kept, and looked up once the call is on.
      if ((s.phase !== 'active' && s.phase !== 'connecting') || !s.charging) return s;
      const charging = claimed(s.charging, e.notice.txid, s.phase === 'active' ? paidClock(s, e.at) : 0);
      return charging === s.charging ? s : { ...s, charging };
    }
    case 'RECEIVED': {
      if (s.phase !== 'active' || s.callId !== e.callId || !s.charging) return s;
      const charging = settled(s.charging, e.txid, e.units, paidClock(s, e.at));
      return charging === s.charging ? s : { ...s, charging };
    }
    case 'ASK_FREE': {
      if (s.phase !== 'active' || !s.charging) return s;
      const charging = asking(s.charging, paidClock(s, e.at));
      return charging === s.charging ? s : { ...s, charging };
    }
    case 'LINK': {
      // From the moment we are in the room, which is before the call is on.
      if (s.phase !== 'active' && s.phase !== 'connecting' && s.phase !== 'ringing-out') return s;
      const was = s.clock ?? START_CLOCK;
      const clock = linkChanged(was, linkFor(s, e.link), s.phase === 'active' ? s.since : null, e.at, {
        paid: hasPaid(s),
        grace: !!s.charging,
      });
      return clock === was ? s : { ...s, clock };
    }
    case 'GO_FREE':
      return s.phase === 'active' && s.charging ? { ...s, charging: goFree(s.charging) } : s;
    case 'REMOTE': {
      if (s.phase === 'idle' || s.phase === 'ended' || callIdOf(s) !== e.callId) return s;
      if (e.status === 'active') {
        // The callee picked up: the caller's screen goes live (its media joined while ringing).
        if (s.phase === 'ringing-out')
          return {
            phase: 'active',
            peer: s.peer,
            callId: s.callId,
            since: e.at,
            muted: false,
            speaker: false,
            ...videoOf(s),
            ...paidOf(s),
          };
        return s;
      }
      const reason = REMOTE_END[e.status];
      if (!reason) return s;
      // A caller who cancelled while we were deciding: show it as missed on our side.
      if (s.phase === 'incoming' && reason === 'cancelled') return ended(s, 'missed');
      return ended(s, reason, e.at);
    }
    case 'HANGUP':
      if (s.phase === 'idle' || s.phase === 'ended') return s;
      if (s.phase === 'quote') return IDLE;
      return ended(s, e.reason ?? 'hung-up', e.at);
    case 'FAIL':
      return s.phase === 'idle' || s.phase === 'ended' ? s : ended(s, e.reason ?? 'failed', undefined, e.message);
    case 'TOGGLE_MUTE':
      return s.phase === 'active' ? { ...s, muted: !s.muted } : s;
    case 'TOGGLE_SPEAKER':
      return s.phase === 'active' ? { ...s, speaker: !s.speaker } : s;
    case 'TOGGLE_CAMERA':
      return hasVideo(s) ? { ...s, camera: !s.camera } : s;
    case 'FLIP_CAMERA':
      return hasVideo(s) && s.camera ? { ...s, facing: s.facing === 'user' ? 'environment' : 'user' } : s;
    case 'REMOTE_VIDEO':
      return hasVideo(s) && s.remoteVideo !== e.on ? { ...s, remoteVideo: e.on } : s;
    case 'DISMISS':
      return s.phase === 'ended' ? IDLE : s;
  }
}

/** Is a call in progress (anything a second call would collide with)? */
export const busy = (s: CallState) => s.phase !== 'idle' && s.phase !== 'ended';

/**
 * What the in-call screen shows: the peer's video full-screen when it is on, our own camera as
 * a small corner preview when it is on (full-screen while nobody else's video is showing, so a
 * caller sees themselves while it rings), and the avatar otherwise.
 */
export type VideoLayout = { remote: 'full' | 'none'; self: 'full' | 'corner' | 'none' };
export function videoLayout(s: CallState): VideoLayout {
  if (!hasVideo(s)) return { remote: 'none', self: 'none' };
  const remote = s.phase === 'active' && s.remoteVideo ? 'full' : 'none';
  const self = !s.camera ? 'none' : remote === 'full' ? 'corner' : 'full';
  return { remote, self };
}

/** mm:ss, or h:mm:ss past the hour. */
export function formatDuration(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export const shortKey = (k: string) => `${k.slice(0, 6)}…${k.slice(-4)}`;

/** A label that is only a shortened key ("02cbe7…6ed8"), i.e. no name was known. */
export const isShortKey = (label: string) => /^0[23][0-9a-f]{4}…[0-9a-f]{4}$/i.test(label.trim());

export const END_TEXT: Record<EndReason, string> = {
  'hung-up': 'Call ended',
  'remote-ended': 'Call ended',
  declined: 'Declined',
  missed: 'Missed call',
  cancelled: 'Cancelled',
  failed: 'Call failed',
  unavailable: 'Unavailable',
  lost: 'They lost their connection',
  cut: 'The connection was lost',
  unpaid: 'Ended: not paid',
  cap: 'Ended: max spend reached',
  unclear: 'Ended: payment not confirmed, check History',
};
