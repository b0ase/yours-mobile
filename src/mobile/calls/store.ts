import { type OneSatContext } from '@1sat/actions';
import { sendBsv, type PaymailRequest } from '../../utils/guardedSendBsv';
import { isNative } from '../native';
import { isPermissionDenied, type MediaKind } from '../permissions/mediaPermission';
import { defaultHttp } from '../chat/api';
import { guardedSendMnee } from '../../utils/mneeGuard';
import { mneeKeyDerivations } from '../../utils/mneeDerivations';
import { cachedExchangeRate, fetchExchangeRate } from '../../utils/wallet';
import { provenNotSent, watchSend } from '../../services/notSent';
import { usdToSats } from '../money/money';
import { PAID_CALLS_ENABLED } from '../storeBuild';
import { CallsClient, walletCallSigner, type BlockEntry } from './api';
import { blockedCallers, setBlockedCallers } from './blockedCallers';
import { fetchPeerBPhone, myRateCard } from './bphone';
import { bindPayee } from './payee';
// Type only: the class (and livekit-client, ~0.55 MB) loads when a call joins (joinMedia), not at app start.
import type { CallMedia } from './media';
import { verifyCaller } from './peer';
import { atOnce, labelToSend, whoIs } from './callLook';
import { looksLikeName } from '../chat/contacts';
import { NOT_RECORDED, RECORD_TOPIC, RecordAsk, type RecordView } from './recordAsk';
import { isShareCancelled } from './screenShare';
import {
  checkCardToken,
  decideMeterPayment,
  parsePayNotice,
  payNotice,
  capEndReason,
  failPayment,
  holdPayment,
  recordPayment,
  settlePayment,
  type Meter,
  type PayTo,
  type RateCard,
} from './rateCard';
import { LOOK_AT_ONCE, SentReceipts, verdict } from './receipts';
import { ReceiptLookup } from './receiptLookup';
import { receiptDeps } from './receiptSources';
import { GONE_S, goneS, START_CLOCK } from './clock';
import {
  busy,
  IDLE,
  paidClock,
  reduce,
  shortKey,
  type CallEvent,
  type CallState,
  type Peer,
  type ServerCall,
} from './machine';
import { guardedSendBsv21 } from '../../services/tokenSpendGuard';

/**
 * App-wide call controller (module singleton, like media/player.ts). The CallScreen overlay
 * mounted in App (vite.config.mobile.ts) starts it with the wallet context; CallsList and
 * TopNav read it.
 *
 * Ringing is POLLING while the app is open and visible: GET /wallet-calls every few seconds.
 * There is no push yet — a closed or backgrounded app does not ring (see calls/README note in
 * CallScreen.tsx: APNs/PushKit + CallKit on iOS, FCM + ConnectionService on Android).
 */

const POLL_IDLE_MS = 4000;
const POLL_CALL_MS = 1500;
const NAME_WAIT_MS = 4000;
const f = (u: string, i?: RequestInit) => fetch(u, i);
/** Smallest BSV payment the meter sends (above common dust limits); a tiny rate rounds up to it. */
const MIN_PAY_SATS = 546;

type Listener = (s: Snapshot) => void;
export interface Snapshot {
  call: CallState;
  recent: ServerCall[];
  ready: boolean;
  error: string | null;
  /** Mic/camera refused by the OS or browser: the call screen offers Settings and retries on resume. */
  denied: MediaKind | null;
  /** We are sharing our screen. */
  sharing: boolean;
  /** The peer is sharing their screen to us. */
  remoteShare: boolean;
  /** The other person asks to record, or is recording (recordAsk.ts). */
  record: RecordView;
  /** Our Stop could not be sent. */
  recordStopFailed: boolean;
}

let snap: Snapshot = {
  call: IDLE,
  recent: [],
  ready: false,
  error: null,
  denied: null,
  sharing: false,
  remoteShare: false,
  record: NOT_RECORDED,
  recordStopFailed: false,
};
const listeners = new Set<Listener>();
let client: CallsClient | null = null;
let ctxRef: OneSatContext | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let media: CallMedia | null = null;
let myLabel: string | undefined;
/** How many MNEE deposit keys to scan when paying in MNEE (the account's maxKeyIndex + 1). */
let mneeKeyCount = 5;
let payments = 0;
/** Goes up with each call this side makes: what was begun for one is never taken for another, to the same person or not. */
let attempt = 0;
const seenIncoming = new Set<string>();
/** Token decimals this wallet looked up itself (dial), by token id; pay() sends nothing on any other value. */
const checkedTokenDec = new Map<string, number>();

/** The token's details from this wallet's own indexer (deploy data, cached), or null when unavailable. */
async function lookupToken(id: string): Promise<unknown> {
  const bsv21 = (
    ctxRef?.services as unknown as { bsv21?: { getTokenDetails(id: string): Promise<unknown> } } | undefined
  )?.bsv21;
  return bsv21 ? bsv21.getTokenDetails(id).catch(() => null) : null;
}

const set = (patch: Partial<Snapshot>) => {
  snap = { ...snap, ...patch };
  listeners.forEach((l) => l(snap));
};
const dispatch = (e: CallEvent) => {
  const before = snap.call;
  const after = reduce(before, e);
  if (after !== before) {
    set({ call: after });
    if (busy(before) && !busy(after)) {
      void teardown();
      // ⚠ A LOCAL FAILURE MUST END THE CALL ON THE SERVER TOO. Without this the caller's screen
      // said "failed" while the server kept the call ringing: the callee answered into an empty
      // room, the caller's log showed "Outgoing · In progress", and the next dial was refused with
      // "already on a call" (8 Oct 2026).
      if (e.type === 'FAIL') endOnServer(callIdOfState(before));
    }
  }
};

const callIdOfState = (s: CallState): string | null => ('callId' in s ? s.callId : null);

function endOnServer(id: string | null) {
  if (client && id) void client.act(id, 'end').catch(() => undefined);
}

export const getSnapshot = () => snap;
export const subscribe = (l: Listener) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Start (or re-point) the controller at the unlocked wallet. Idempotent. `known`: the open account's identity key. */
export function startCalls(ctx: OneSatContext, known?: () => string | null) {
  if (ctxRef === ctx && client) return;
  if (busy(snap.call)) void hangUp();
  ctxRef = ctx;
  setBlockedCallers(null);
  client = new CallsClient(defaultHttp(isNative), walletCallSigner(ctx), undefined, undefined, undefined, known);
  schedule(0);
}

/** The name this wallet announces when it calls (shown to the callee, who re-verifies it). */
export const setCallLabel = (label: string | undefined) => {
  myLabel = label || undefined;
};

/** MNEE sends scan this many deposit keys (BsvWallet uses settings.maxKeyIndex + 1). */
export const setMneeKeyCount = (n: number) => {
  if (Number.isInteger(n) && n > 0) mneeKeyCount = n;
};

export function stopCalls() {
  if (busy(snap.call)) void hangUp();
  if (timer) clearTimeout(timer);
  timer = null;
  client = null;
  ctxRef = null;
  setBlockedCallers(null);
  set({ ready: false });
}

function schedule(ms: number) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void tick(), ms);
}

async function tick() {
  const c = client;
  if (!c) return;
  const s = snap.call;
  try {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !busy(s)) {
      return; // resumes on visibilitychange
    }
    if (s.phase === 'ringing-out' || s.phase === 'active' || s.phase === 'connecting' || s.phase === 'incoming') {
      if (s.phase === 'active' && goneS(s.clock ?? START_CLOCK, s.since, Date.now()) >= GONE_S) {
        // The room's own list has the last word: a change may have been missed.
        const away = media?.whoIsAway() ?? 'ours';
        if (away) {
          await hangUp(away === 'ours' ? 'cut' : 'lost');
          return;
        }
      }
      if (s.phase === 'active' && PAID_CALLS_ENABLED) await meterTick(s);
      const call = await c.get(s.callId);
      dispatch({ type: 'REMOTE', callId: call.id, status: call.status, at: Date.now() });
    } else if (s.phase === 'quote') {
      // Nothing to poll while the caller reads the price.
    } else if (!busy(s)) {
      const { incoming, recent } = await c.list();
      set({ recent, ready: true, error: null });
      const ring = incoming.find((x) => !seenIncoming.has(x.id));
      if (ring) {
        seenIncoming.add(ring.id);
        // It rings at once. What their name is worth is asked meanwhile, and put right when it is known.
        const mine = await contactNames();
        const caller: Peer = { key: ring.peer_key, label: shortKey(ring.peer_key), verified: false };
        dispatch({ type: 'RING_IN', call: ring, peer: atOnce(caller, mine, ring.peer_label) });
        void whoIs(caller, [ring.peer_label], mine, check).then((peer) => {
          if (peer.verified) dispatch({ type: 'NAMED', peer });
        });
      }
    }
  } catch (e) {
    set({ error: e instanceof Error ? e.message : String(e) });
  } finally {
    if (client === c) schedule(busy(snap.call) ? POLL_CALL_MS : POLL_IDLE_MS);
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && client) schedule(0);
  });
}

// ── Being recorded (recordAsk.ts) ─────────────────────────────────────────────
let recordAsk: RecordAsk | null = null;
let recordTimer: ReturnType<typeof setInterval> | null = null;
const showRecording = () => {
  const next = recordAsk?.view() ?? NOT_RECORDED;
  if (JSON.stringify(next) !== JSON.stringify(snap.record))
    set({ record: next, ...(next.on ? {} : { recordStopFailed: false }) });
};
function watchRecording(m: CallMedia) {
  unwatchRecording();
  recordAsk = new RecordAsk((msg) => {
    void m.sendData(msg, RECORD_TOPIC).then((sent) => {
      if (!sent && msg.t === 'off' && media === m) set({ recordStopFailed: true });
    });
  });
  recordTimer = setInterval(() => {
    recordAsk?.tick(Date.now());
    showRecording();
  }, 1000);
}
function unwatchRecording() {
  if (recordTimer) clearInterval(recordTimer);
  recordTimer = null;
  recordAsk = null;
}
/** The person's answer to "wants to record this call". `id`: the question they saw. */
export const answerRecording = (id: string, yes: boolean) => {
  recordAsk?.answer(id, yes);
  showRecording();
};
/** Ends the recording for both sides. */
export const stopRecording = () => {
  set({ recordStopFailed: false });
  recordAsk?.stop();
  showRecording();
};

async function joinMedia(callId: string) {
  if (!client) throw new Error('Calls are not ready');
  const [{ CallMedia }, t] = await Promise.all([import('./media'), client.token(callId)]);
  if (!on(callId)) throw new Error('The call is over'); // hung up while this was fetched
  const s = snap.call;
  const camera = 'camera' in s ? s.camera : false;
  const facing = 'facing' in s ? s.facing : 'user';
  const m = (media = new CallMedia('peer' in s ? s.peer.key.toLowerCase() : ''));
  watchRecording(m);
  if (videoEls) media.bindVideo(videoEls.local, videoEls.remote, videoEls.screen);
  const { cameraFailed, micDenied, cameraDenied, micError } = await media.connect(
    t.url,
    t.token,
    {
      onDisconnected: () => {
        if (busy(snap.call)) dispatch({ type: 'FAIL', message: 'Connection lost' });
      },
      onRemoteVideo: (on) => dispatch({ type: 'REMOTE_VIDEO', on }),
      onRemoteShare: (on) => set({ remoteShare: on }),
      onLocalShareEnded: () => set({ sharing: false }),
      onLink: (link) => dispatch({ type: 'LINK', link, at: Date.now() }),
      onData: (msg) => {
        const n = parsePayNotice(msg);
        if (!n) return;
        dispatch({ type: 'RECEIPT', notice: n, at: Date.now() });
        void lookUpReceipts();
      },
      onRecord: (msg) => {
        recordAsk?.receive(msg, Date.now());
        showRecording();
      },
      onPeerChanged: () => {
        recordAsk?.peerLeft();
        showRecording();
      },
    },
    { camera, facing },
  );
  if (media !== m) {
    void m.close();
    throw new Error('The call is over');
  }
  if (cameraFailed) {
    dispatch({ type: 'TOGGLE_CAMERA' });
    if (!cameraDenied) set({ error: 'Camera unavailable — continuing as a voice call' });
  }
  if (micDenied || cameraDenied) set({ denied: micDenied ? 'mic' : 'camera' });
  if (micError) set({ error: `Microphone unavailable: ${micError}` });
}

let videoEls: {
  local: HTMLVideoElement | null;
  remote: HTMLVideoElement | null;
  screen: HTMLVideoElement | null;
} | null = null;
/** The CallScreen hands in its <video> elements (or nulls on unmount). */
export function bindVideo(
  local: HTMLVideoElement | null,
  remote: HTMLVideoElement | null,
  screen: HTMLVideoElement | null = null,
) {
  videoEls = local || remote || screen ? { local, remote, screen } : null;
  media?.bindVideo(local, remote, screen);
}

async function teardown() {
  const m = media;
  media = null;
  unwatchRecording();
  await m?.close();
  set({ denied: null, sharing: false, remoteShare: false, record: NOT_RECORDED, recordStopFailed: false });
  schedule(0);
}

// ── Actions ─────────────────────────────────────────────────────────────────

/**
 * Call someone. bPhone: if they charge for calls, show their rate first (phase 'quote') and only
 * ring once the caller accepts it with a max spend (acceptQuote). A store build never quotes:
 * it rings, and a callee who charges will end the unpaid call.
 */
const current = (): CallState => snap.call;
const check = (k: string, l: string) => verifyCaller(f, k, l);
/** The address book, loaded here: it reads from the calls lists itself (calls/friends.ts). */
const contactNames = () =>
  import('../book/store').then(
    (b) => b.nameInBook,
    () => () => undefined,
  );
/** Looked up, but asked for only so long; then it stays as it was. */
const lookedUp = async (to: Peer, claims: (string | null | undefined)[]): Promise<Peer> => {
  const mine = await contactNames();
  return Promise.race([
    whoIs(to, claims, mine, check),
    new Promise<Peer>((go) => setTimeout(() => go(atOnce(to, mine)), NAME_WAIT_MS)),
  ]);
};

export async function dial(to: Peer, opts: { video?: boolean } = {}) {
  if (!client || busy(snap.call)) return;
  const bp = PAID_CALLS_ENABLED ? await fetchPeerBPhone(f, to.key).catch(() => null) : null;
  const said = looksLikeName(to.label) ? to.label : null;
  if (PAID_CALLS_ENABLED) {
    const offered = bp?.profile.rate ?? null;
    if (offered) {
      const peer = await lookedUp(to, [said, bp?.paymail]);
      // A token card's decimals come from our own lookup, never from the callee (checkCardToken).
      const checked =
        offered.asset.kind === 'bsv21'
          ? checkCardToken(offered, await lookupToken(offered.asset.id))
          : { ok: true as const, card: offered };
      if (!checked.ok) {
        set({ error: `${peer.label}: ${checked.error}` });
        return;
      }
      const card = checked.card;
      if (card.asset.kind === 'bsv21') checkedTokenDec.set(card.asset.id, card.asset.dec);
      // The payee is bound to the key this call goes to, or the call isn't paid at all (calls/payee.ts, row 114).
      const sameKey = bp?.key.toLowerCase() === peer.key.toLowerCase();
      const bound = await bindPayee(card, sameKey ? (bp?.paymail ?? null) : null, peer.key);
      if (!bound.ok) {
        set({ error: `${peer.label} ${bound.error}` });
        return;
      }
      if (busy(snap.call)) return;
      dispatch({ type: 'QUOTE', peer, card, payTo: bound.payTo, video: !!opts.video });
      return;
    }
  }
  const first = atOnce(to, await contactNames());
  if (!client || busy(snap.call)) return; // somebody rang meanwhile
  const mine = ++attempt;
  dispatch({ type: 'DIAL', peer: first, video: !!opts.video });
  const peer = await lookedUp(to, [said]);
  if (!dialing(mine)) return; // hung up meanwhile
  if (peer.verified) dispatch({ type: 'NAMED', peer });
  await place(peer, mine);
}

/** The caller agreed to the quoted rate with a max spend in the card's units: ring, metered. */
export async function acceptQuote(maxUnits: number) {
  const s = snap.call;
  if (!client || s.phase !== 'quote') return;
  const mine = ++attempt;
  dispatch({ type: 'ACCEPT_QUOTE', maxUnits });
  await place(s.peer, mine);
}

export const declineQuote = () => dispatch({ type: 'DECLINE_QUOTE' });

/** Still the call that was begun then, and not on the server yet. */
const dialing = (mine: number) => current().phase === 'dialing' && attempt === mine;
/** Still on this call. */
const on = (callId: string) => busy(snap.call) && callIdOfState(snap.call) === callId;

async function place(peer: Peer, mine: number) {
  if (!client) return;
  let id: string | null = null;
  try {
    const call = await client.place(peer.key, {
      caller: myLabel,
      // What you call somebody in your contacts is nobody else's business.
      callee: labelToSend(peer) ?? shortKey(peer.key),
    });
    // Hung up before the server had it: it stops ringing there, and is never taken for the call that is made now.
    if (!dialing(mine)) return endOnServer(call.id);
    id = call.id;
    dispatch({ type: 'PLACED', callId: id });
    await joinMedia(id);
    schedule(0);
  } catch (e) {
    if (id ? !on(id) : !dialing(mine)) return;
    const msg = e instanceof Error ? e.message : String(e);
    dispatch({
      type: 'FAIL',
      message: msg,
      reason: /unavailable|too often|too many|not answered/i.test(msg) ? 'unavailable' : 'failed',
    });
  }
}

export async function accept(opts: { video?: boolean } = {}) {
  const s = snap.call;
  if (!client || s.phase !== 'incoming') return;
  // If I charge for calls, this call is metered on my side: the caller's receipts must keep up.
  const me = client.identityKey;
  const charging = PAID_CALLS_ENABLED && me ? myRateCard(me) : null;
  receipts =
    charging && ctxRef
      ? { callId: s.callId, lookup: new ReceiptLookup(charging, receiptDeps(ctxRef, s.peer.key)) }
      : null;
  dispatch({ type: 'ACCEPT', video: !!opts.video, charging });
  try {
    // What was there before is listed first: the caller pays as soon as they hear the answer.
    await receipts?.lookup.ready();
    const now = snap.call;
    if (now.phase !== 'connecting' || now.callId !== s.callId) return; // hung up meanwhile
    const answered = await client.act(s.callId, 'accept');
    // The server's own time: this device's clock may be off.
    receipts?.lookup.answered(Date.parse(answered?.answered_at ?? '') || Date.now());
    await joinMedia(s.callId);
    if (on(s.callId)) dispatch({ type: 'MEDIA_UP', at: Date.now() });
  } catch (e) {
    endOnServer(s.callId);
    if (on(s.callId)) dispatch({ type: 'FAIL', message: e instanceof Error ? e.message : String(e) });
  }
}

export async function decline() {
  const s = snap.call;
  if (!client || s.phase !== 'incoming') return;
  dispatch({ type: 'DECLINE' });
  await client.act(s.callId, 'decline').catch(() => undefined);
}

export async function hangUp(reason?: 'unpaid' | 'cap' | 'unclear' | 'lost' | 'cut') {
  const s = snap.call;
  const id = 'callId' in s ? s.callId : null;
  dispatch({ type: 'HANGUP', at: Date.now(), reason });
  if (client && id) await client.act(id, 'end').catch(() => undefined);
}

// ── bPhone meter ─────────────────────────────────────────────────────────────

/**
 * Once per poll while the call is active. Caller: pay the next interval when it is due, send the
 * receipt over the data channel, stop at the cap. Callee: look up the payments the caller named, and
 * end the call when what came in doesn't cover the time being used (receipts.ts). A free call has
 * neither and does nothing here.
 */
/** Caller: the receipts of this call, said again until it ends. */
let sent: SentReceipts | null = null;
async function meterTick(s: Extract<CallState, { phase: 'active' }>) {
  const elapsedS = paidClock(s, Date.now());
  if (s.charging) void lookUpReceipts();
  const next = s.charging ? verdict(s.charging, elapsedS) : 'go';
  if (next === 'end') {
    await hangUp('unpaid');
    return;
  }
  if (next === 'ask') {
    if (s.charging?.askedAtS === null) navigator.vibrate?.(300); // the phone may be at their ear
    dispatch({ type: 'ASK_FREE', at: Date.now() });
  }
  // Nothing is paid before the other person has been seen in the call's room, nor while one of us isn't there. A bad
  // connection doesn't stop it: the other side's clock may run on.
  if (!s.paying || !ctxRef || (s.clock?.link ?? 'gone') === 'gone') return;
  if (sent?.callId === s.callId) for (const n of sent.due(elapsedS)) void media?.sendData(n);
  const { meter, payTo } = s.paying;
  const d = decideMeterPayment(meter, elapsedS);
  if (!d.ok) {
    // Out of money under the cap: let what is paid run out, then hang up.
    if (d.reason === 'cap' && elapsedS >= meter.paidThroughS) await hangUp(capEndReason(meter));
    return;
  }
  if (d.units <= 0) {
    dispatch({ type: 'METER', meter: recordPayment(meter, d, null) });
    return;
  }
  // Counted toward the cap before it is sent, and taken off again only with proof that nothing went out. The result may
  // come after this call ended and another began: it settles only this payment of this call (machine.ts PAID).
  const payment = ++payments;
  const w = watchSend(ctxRef);
  const settle = (f: (m: Meter) => Meter) => {
    const before = snap.call;
    dispatch({ type: 'PAID', callId: s.callId, payment, settle: f });
    return snap.call !== before;
  };
  dispatch({ type: 'METER', meter: holdPayment(meter, d, payment) });
  try {
    const txid = await pay(w.ctx, meter.card, payTo, d.units);
    if (settle((m) => settlePayment(m, d, txid))) {
      if (sent?.callId !== s.callId) sent = new SentReceipts(s.callId);
      await media?.sendData(sent.add(payNotice(d.seq, d.units, d.throughS, txid), paidClock(s, Date.now())));
    }
  } catch (e) {
    const proof = provenNotSent({ by: 'watch', watch: w.watch });
    if (settle((m) => failPayment(m, d, proof)))
      set({ error: `Payment failed: ${e instanceof Error ? e.message : String(e)}` });
  }
}

/** Callee: their payment couldn't be confirmed; the call goes on for free. */
export const goOnForFree = () => dispatch({ type: 'GO_FREE' });

/** The payments the caller of this call named: looked up until they are there. One round at a time. */
let receipts: { callId: string; lookup: ReceiptLookup; looking?: boolean } | null = null;
async function lookUpReceipts() {
  const r = receipts;
  const s = snap.call;
  if (!r || r.looking || s.phase !== 'active' || s.callId !== r.callId || !s.charging?.pending.length) return;
  r.looking = true;
  try {
    const { pending } = s.charging;
    r.lookup.round();
    for (let i = 0; i < pending.length; i += LOOK_AT_ONCE)
      await Promise.all(
        pending.slice(i, i + LOOK_AT_ONCE).map(async ({ txid }) => {
          const units = await r.lookup.look(txid).catch(() => 'unsure' as const);
          if (units === null || units === 'unsure') return; // asked again on the next round
          const before = snap.call;
          dispatch({ type: 'RECEIVED', callId: r.callId, txid, units, at: Date.now() });
          if (units > 0 && snap.call !== before) r.lookup.count(txid);
        }),
      );
  } finally {
    r.looking = false;
  }
}

/**
 * One interval's payment, wallet to wallet. Returns the txid (null when the action gives none). Every send uses
 * `ctx`, which the caller watches.
 */
async function pay(ctx: OneSatContext, card: RateCard, payTo: PayTo, units: number): Promise<string | null> {
  const asset = card.asset;
  if (asset.kind === 'bsv') {
    if (!('paymail' in payTo) || !payTo.identityKey) throw new Error('No paymail to pay');
    const rate = cachedExchangeRate() || (await fetchExchangeRate('main').catch(() => 0));
    const sats = usdToSats(units, rate);
    if (sats === null) throw new Error('BSV price unavailable');
    // identityKey: the paymail host's outputs must derive from the callee's own key (row 114), not the paymail's.
    const request: PaymailRequest = {
      paymail: payTo.paymail,
      satoshis: Math.max(sats, MIN_PAY_SATS),
      identityKey: payTo.identityKey,
    };
    const res = await sendBsv.execute(ctx, {
      requests: [request],
      requireVerified: true,
    } as Parameters<typeof sendBsv.execute>[1]);
    if (res.error || !res.txid) throw new Error(String(res.error ?? 'send failed'));
    return res.txid;
  }
  if (!('address' in payTo)) throw new Error('No address to pay');
  if (asset.kind === 'mnee') {
    const res = await guardedSendMnee.execute(
      ctx,
      {
        recipients: [{ address: payTo.address, amount: units }],
        derivations: mneeKeyDerivations(0, mneeKeyCount),
      },
      null,
    );
    if (res.error) throw new Error(res.error);
    return res.txid ?? null;
  }
  if (checkedTokenDec.get(asset.id) !== asset.dec) throw new Error(`${asset.sym}'s details were not checked`);
  const raw = BigInt(Math.round(units * 10 ** asset.dec));
  const res = await guardedSendBsv21.execute(ctx, {
    tokenId: asset.id,
    recipients: [{ amount: raw, destination: { address: payTo.address } }],
  });
  if (res.error || !res.txid) throw new Error(String(res.error ?? 'send failed'));
  return res.txid;
}

/** The caller's meter right now (for the in-call spend counter), or null on a free call. */
export const currentMeter = (): Meter | null => {
  const s = snap.call;
  return 'paying' in s && s.paying ? s.paying.meter : null;
};

export async function toggleMute() {
  dispatch({ type: 'TOGGLE_MUTE' });
  const s = snap.call;
  if (s.phase === 'active') await media?.setMuted(s.muted);
}

export async function toggleSpeaker() {
  dispatch({ type: 'TOGGLE_SPEAKER' });
  const s = snap.call;
  if (s.phase === 'active') await media?.setSpeaker(s.speaker);
}

export async function toggleCamera() {
  dispatch({ type: 'TOGGLE_CAMERA' });
  const s = snap.call;
  if (!('camera' in s)) return;
  try {
    await media?.setCamera(s.camera, s.facing);
  } catch (e) {
    // Permission refused / no camera: put the button back and say why.
    if (s.camera) dispatch({ type: 'TOGGLE_CAMERA' });
    if (s.camera && isPermissionDenied(e)) set({ denied: 'camera' });
    else set({ error: e instanceof Error ? e.message : String(e) });
  }
}

/** Back from Settings: try the refused mic/camera again so the call carries on without redialling. */
export async function retryDenied() {
  const s = snap.call;
  const kind = snap.denied;
  if (!kind || !media || !busy(s)) return;
  try {
    if (kind === 'mic') await media.setMuted('muted' in s ? s.muted : false);
    else if ('camera' in s && !s.camera) {
      await media.setCamera(true, s.facing);
      dispatch({ type: 'TOGGLE_CAMERA' });
    }
    set({ denied: null });
  } catch {
    /* still refused: keep the note */
  }
}

/** Start or stop sharing our screen (desktop browsers / extension; see screenShare.ts). */
export async function toggleScreenShare() {
  if (!media || snap.call.phase !== 'active') return;
  const on = !snap.sharing;
  try {
    await media.setScreenShare(on);
    set({ sharing: on });
  } catch (e) {
    set({ sharing: false });
    if (!isShareCancelled(e)) set({ error: `Screen sharing failed: ${e instanceof Error ? e.message : String(e)}` });
  }
}

export const dismissDenied = () => set({ denied: null });

export async function flipCamera() {
  dispatch({ type: 'FLIP_CAMERA' });
  const s = snap.call;
  if ('camera' in s && s.camera) await media?.flipCamera(s.facing).catch(() => undefined);
}

export const dismiss = () => dispatch({ type: 'DISMISS' });

// ── Block list ──────────────────────────────────────────────────────────────

/** Takes the person, not a name: what they are called on screen may be the contacts' word for them, and stays here. */
export async function blockCaller(peer: Peer) {
  if (!client) throw new Error('Calls are not ready');
  await client.block(peer.key, labelToSend(peer));
  // Asked again in full, unless the whole list is already known here.
  const known = blockedCallers();
  if (known) setBlockedCallers([...known, peer.key]);
  else void listBlocked().catch(() => undefined);
  const s = snap.call;
  if (s.phase === 'incoming' && s.peer.key === peer.key) dispatch({ type: 'DECLINE' });
}

export async function unblockCaller(key: string) {
  if (!client) throw new Error('Calls are not ready');
  await client.unblock(key);
  const known = blockedCallers();
  if (known) setBlockedCallers([...known].filter((k) => k !== key.toLowerCase()));
}

export async function listBlocked(): Promise<BlockEntry[]> {
  if (!client) return [];
  const asked = client;
  const blocks = await asked.blocks();
  if (client === asked) setBlockedCallers(blocks.map((b) => b.key));
  return blocks;
}

export const callsReady = () => client !== null;

/** The signed-in calls client, or null while the wallet is locked. */
export const getCallsClient = () => client;

export class CallsClientError extends Error {}
