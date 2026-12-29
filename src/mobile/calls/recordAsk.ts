/**
 * Being asked "may I record this call?", and seeing that it is recorded (RB, 29 Dec 2026).
 *
 * The other side's app asks over the call's own data channel, on its own topic, and records only after our yes:
 *   {v:1, t:'ask', id, video}  →  {v:1, t:'yes'|'no', id}
 *   {v:1, t:'on', id}  every 5 s while it runs;  {v:1, t:'off', id}  from either side ends it for both.
 *
 * Nothing here can stop somebody from recording with another program, and no word on the screen says it can. What it does
 * promise: a yes is only ever the person's tap, and an 'on' nobody agreed to is shown as just that.
 *
 * Pure: messages and times in, what to send and what to show out. media.ts lets through only the other person's messages.
 */
export const RECORD_TOPIC = 'bphone-rec';
export const RECORD_MAX_BYTES = 1024;
/** No answer to the card is a no. */
export const ASK_MS = 30_000;
/** 'on' comes every 5 s; after this long without one it has stopped. */
export const ON_LOST_MS = 15_000;
/** After this many noes in one call the rest are answered no without a card. */
export const MAX_NOES = 2;
/** Cards in one call, however each of them ended: asking and taking it back must not be a way to keep asking. */
export const MAX_CARDS = 3;

export type RecordMessage = { v: 1; t: 'ask' | 'yes' | 'no' | 'on' | 'off'; id: string; video?: boolean };

/** The message, from its known fields only; null when it isn't one. */
export const parseRecordMessage = (raw: unknown): RecordMessage | null => {
  if (!raw || typeof raw !== 'object') return null;
  const { v, t, id, video } = raw as Record<string, unknown>;
  if (v !== 1 || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  if (t === 'ask') return typeof video === 'boolean' ? { v: 1, t, id, video } : null;
  return t === 'yes' || t === 'no' || t === 'on' || t === 'off' ? { v: 1, t, id } : null;
};

export interface RecordView {
  /** The question on the screen. */
  ask: {
    id: string;
    video: boolean;
    /** Which card of this call it is: the wallet's own count. */ card: number;
  } | null;
  /** It is being recorded now; `agreed` false: nobody here said yes to it. */
  on: { id: string; agreed: boolean } | null;
}
export const NOT_RECORDED: RecordView = { ask: null, on: null };

export class RecordAsk {
  private asked: { id: string; video: boolean; at: number } | null = null;
  private running: { id: string; at: number } | null = null;
  private yes: string | null = null;
  private noes = 0;
  private cards = 0;
  /** Every id asked about in this call. One is good for one card. */
  private readonly seen = new Set<string>();

  constructor(private readonly send: (m: RecordMessage) => void) {}

  view(): RecordView {
    return {
      ask: this.asked && { id: this.asked.id, video: this.asked.video, card: this.cards },
      on: this.running && { id: this.running.id, agreed: this.running.id === this.yes },
    };
  }

  receive(raw: unknown, now: number): void {
    const m = parseRecordMessage(raw);
    if (!m) return;
    if (m.t === 'ask') {
      if (this.asked || m.id === this.yes) return; // one card at a time; and never a second for the same recording
      if (this.noes >= MAX_NOES || this.cards >= MAX_CARDS || this.seen.has(m.id))
        return this.send({ v: 1, t: 'no', id: m.id });
      this.seen.add(m.id);
      this.cards++;
      this.asked = { id: m.id, video: m.video === true, at: now };
    } else if (m.t === 'on') {
      this.running = { id: m.id, at: now };
    } else if (m.t === 'off') {
      if (this.asked?.id === m.id) this.asked = null; // they took the question back
      if (this.running?.id === m.id) this.running = null;
      if (this.yes === m.id) this.yes = null;
    }
  }

  answer(id: string, yes: boolean): void {
    if (this.asked?.id !== id) return; // the card changed under the tap
    this.asked = null;
    if (yes) this.yes = id;
    else this.noes++;
    this.send({ v: 1, t: yes ? 'yes' : 'no', id });
  }

  /** Our Stop: it ends for both. An 'on' that still comes after it is one nobody agreed to. */
  stop(): void {
    const id = this.running?.id;
    if (!id) return;
    this.running = null;
    this.yes = null;
    this.send({ v: 1, t: 'off', id });
  }

  tick(now: number): void {
    if (this.asked && now - this.asked.at >= ASK_MS) this.answer(this.asked.id, false);
    if (this.running && now - this.running.at > ON_LOST_MS) this.running = null;
  }

  /** The other person left or came back: what was agreed was with a connection that is gone. The noes and the cards still count. */
  peerLeft(): void {
    this.asked = null;
    this.running = null;
    this.yes = null;
  }
}
