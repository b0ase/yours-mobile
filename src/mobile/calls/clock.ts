/**
 * The money clock of a call (30 Dec 2026). It runs only while both people are in the call's room: whoever isn't there can't
 * talk, pay or hear.
 *
 * Who is there is what the room says once we are in it, never an assumption, so a call that is answered before both have
 * joined starts at nought. Missing time isn't charged, for so long in all in one call, however often it happens: FREE_S
 * while the room says somebody has gone, and LOST_S while it only says that their connection is bad, as they may still
 * hear. After that the clock runs as normal. And until a payment has bought some time, only the first wait for them is free.
 *
 * Both sides work it out the same way, but whoever pays doesn't count a bad connection as missing (machine.ts linkFor). Pure: no room, no wallet.
 */
import { GRACE_S } from './rateCard';

/** The worse of the two connections. 'lost': bad, but the room still has them. 'gone': not in the room. */
export type Link = 'here' | 'lost' | 'gone';
/** The most time in one call that isn't charged while somebody is gone. */
export const FREE_S = 180;
/** The same, for a bad connection. */
export const LOST_S = 15;
/** Gone this long in a row: the call is over. */
export const GONE_S = 60;

export interface MoneyClock {
  link: Link;
  /** Since when (ms). */
  at: number;
  /** Both have been here together. */
  met: boolean;
  /** Used up of FREE_S and of LOST_S (ms). */
  goneMs: number;
  lostMs: number;
}
/** Nobody has been seen yet. */
export const START_CLOCK: MoneyClock = { link: 'gone', at: 0, met: false, goneMs: 0, lostMs: 0 };

/** Missing right now (ms). `since`: when the call began; nothing counts before it. */
const missing = (c: MoneyClock, since: number, now: number): number =>
  c.link === 'here' ? 0 : Math.max(0, now - Math.max(c.at, since));

/** What is used up by now. `paid`: a payment has bought some time. */
const used = (c: MoneyClock, since: number, now: number, paid: boolean): { goneMs: number; lostMs: number } => {
  const ms = paid || !c.met ? missing(c, since, now) : 0;
  return {
    goneMs: Math.min(FREE_S * 1000, c.goneMs + (c.link === 'gone' ? ms : 0)),
    lostMs: Math.min(LOST_S * 1000, c.lostMs + (c.link === 'lost' ? ms : 0)),
  };
};

/** Seconds of the call that are paid for. */
export const clockS = (c: MoneyClock, since: number, now: number, paid: boolean): number => {
  const { goneMs, lostMs } = used(c, since, now, paid);
  return Math.max(0, now - since - goneMs - lostMs) / 1000;
};

/** How long somebody has been gone, in a row (seconds). */
export const goneS = (c: MoneyClock, since: number, now: number): number =>
  c.link === 'gone' ? missing(c, since, now) / 1000 : 0;

/**
 * `since` null: the call isn't on yet. `grace`: the person who is paid gives the other a fresh GRACE_S to pay in when they
 * are back, once they have paid at all, and never more than they missed. It comes out of FREE_S.
 */
export const linkChanged = (
  c: MoneyClock,
  link: Link,
  since: number | null,
  now: number,
  { paid = false, grace = false } = {},
): MoneyClock => {
  if (link === c.link) return c;
  const { goneMs, lostMs } = since === null ? c : used(c, since, now, paid);
  const away = since === null ? 0 : missing(c, since, now);
  const back = grace && paid && link === 'here' ? Math.min(GRACE_S * 1000, away) : 0;
  return {
    link,
    at: now,
    met: c.met || link === 'here',
    goneMs: Math.min(FREE_S * 1000, goneMs + back),
    lostMs,
  };
};
