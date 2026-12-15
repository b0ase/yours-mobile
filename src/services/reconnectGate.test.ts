import { describe, expect, test } from 'bun:test';
import {
  RECONNECT_GAP_MS,
  ReconnectAsks,
  gatesConnect,
  emptyReconnectState,
  isReconnectRequestId,
  needsReconnect,
  noteCall,
  noteDisconnect,
  noteReconnected,
  parseReconnectState,
} from './reconnectGate';

const site = 'www.tokenblaster.lol';

describe('reconnectGate', () => {
  test('a connected site stays silent (liveness checks never ask)', () => {
    let s = noteCall(emptyReconnectState(), site, 1000);
    expect(needsReconnect(s, site, 2000)).toBe(false);
    s = noteCall(s, site, 2000);
    expect(needsReconnect(s, site, 3000)).toBe(false);
  });
  test('never silent after a disconnect, until the user reconnects', () => {
    let s = noteDisconnect(noteCall(emptyReconnectState(), site, 1000), `https://${site}`, 1500);
    expect(needsReconnect(s, site, 1600)).toBe(true);
    s = noteCall(s, site, 1600); // a call alone does not clear it
    expect(needsReconnect(s, site, 1700)).toBe(true);
    s = noteReconnected(s, site, 1800);
    expect(needsReconnect(s, site, 1900)).toBe(false);
  });
  test('a day of silence asks again', () => {
    const s = noteCall(emptyReconnectState(), site, 0);
    expect(needsReconnect(s, site, RECONNECT_GAP_MS)).toBe(false);
    expect(needsReconnect(s, site, RECONNECT_GAP_MS + 1)).toBe(true);
  });
  test('a first-time site is left to the normal connect sheet', () => {
    expect(needsReconnect(emptyReconnectState(), site, 5)).toBe(false);
  });
  test('per site, and parse tolerates junk', () => {
    const s = noteDisconnect(emptyReconnectState(), 'a.com', 1);
    expect(needsReconnect(s, 'b.com', 2)).toBe(false);
    expect(parseReconnectState({ off: { x: 'no', y: 3 }, seen: [] })).toEqual({ off: { y: 3 }, seen: {} });
    expect(isReconnectRequestId('reconnect-1')).toBe(true);
    expect(isReconnectRequestId('abc')).toBe(false);
  });
  test('regression (paid playtest, 25 Oct 2026): liveness calls never open the sheet', () => {
    for (const a of ['isAuthenticated', 'getVersion', 'getNetwork', 'waitForAuthentication', 'getHeight'])
      expect(gatesConnect(a, { identityKey: true })).toBe(false);
    expect(gatesConnect('getPublicKey', { protocolID: [1, 'x'], keyID: '1' })).toBe(false);
    expect(gatesConnect('getPublicKey', undefined)).toBe(false);
    expect(gatesConnect('getPublicKey', { identityKey: true })).toBe(true);
  });
  test('regression: a site in use never hits the idle gap, whatever kind of call keeps it alive', () => {
    let s = noteCall(emptyReconnectState(), site, 0);
    // A long session of liveness pings, each well under a day apart, spanning several days.
    for (let t = 1; t <= 5; t++) {
      const now = t * (RECONNECT_GAP_MS - 1000);
      expect(needsReconnect(s, site, now)).toBe(false);
      s = noteCall(s, site, now);
    }
  });
  test('b-Aware 934: a liveness call after a day away does not hide the gap from the connect that follows', () => {
    let s = noteCall(emptyReconnectState(), site, 0);
    const back = RECONNECT_GAP_MS + 5000;
    // The page loads and checks isAuthenticated first: it never asks, but it must not refresh the gap away.
    expect(gatesConnect('isAuthenticated', {}) && needsReconnect(s, site, back)).toBe(false);
    s = noteCall(s, site, back);
    s = noteCall(s, site, back + 10); // more liveness pings
    // Then the real connect, milliseconds later: it asks.
    expect(needsReconnect(s, site, back + 20)).toBe(true);
    s = noteCall(s, site, back + 20);
    expect(needsReconnect(s, site, back + 30)).toBe(true);
    // Approving the reconnect sheet clears it, and the site is silent again while in use.
    s = noteReconnected(s, site, back + 40);
    expect(needsReconnect(s, site, back + 50)).toBe(false);
    s = noteCall(s, site, back + 60);
    expect(needsReconnect(s, site, back + 70)).toBe(false);
  });
  test('b-Aware 934: a call exactly at the gap is still in use; the lapse keeps its first time', () => {
    let s = noteCall(emptyReconnectState(), site, 0);
    s = noteCall(s, site, RECONNECT_GAP_MS);
    expect(s.off[site]).toBeUndefined();
    s = noteCall(s, site, 3 * RECONNECT_GAP_MS);
    expect(s.off[site]).toBe(3 * RECONNECT_GAP_MS);
    s = noteCall(s, site, 5 * RECONNECT_GAP_MS);
    expect(s.off[site]).toBe(3 * RECONNECT_GAP_MS);
    const d = noteDisconnect(noteCall(emptyReconnectState(), site, 0), site, 10);
    expect(noteCall(d, site, 2 * RECONNECT_GAP_MS).off[site]).toBe(10);
  });
  test('an explicit disconnect asks exactly once on the next real connect', () => {
    let s = noteCall(emptyReconnectState(), site, 1000);
    s = noteDisconnect(s, site, 2000);
    expect(gatesConnect('isAuthenticated', {}) && needsReconnect(s, site, 2100)).toBe(false);
    expect(gatesConnect('getPublicKey', { identityKey: true }) && needsReconnect(s, site, 2200)).toBe(true);
    s = noteReconnected(s, site, 2300);
    expect(needsReconnect(s, site, 2400)).toBe(false);
  });
  test('identity calls that arrive while the reconnect sheet is open share one sheet', async () => {
    const asks = new ReconnectAsks();
    let shown = 0;
    let answer: () => void = () => undefined;
    const show = () => {
      shown++;
      return new Promise<void>((r) => (answer = r));
    };
    const all = [asks.ask(site, show), asks.ask(`https://${site}`, show), asks.ask(site, show)];
    expect(shown).toBe(1);
    answer();
    await Promise.all(all);
    // Answered: a later disconnect would get a fresh sheet.
    void asks.ask(site, show);
    expect(shown).toBe(2);
  });
});
