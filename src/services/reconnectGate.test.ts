import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runSiteRead, SiteReadMemory } from './siteRead';
import {
  RECONNECT_GAP_MS,
  ReconnectAsks,
  disconnectedAt,
  gatesConnect,
  leaveStands,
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
  test('b-Aware 934: a call exactly at the gap is still in use; a later lapse is noted too', () => {
    let s = noteCall(emptyReconnectState(), site, 0);
    s = noteCall(s, site, RECONNECT_GAP_MS);
    expect(s.off[site]).toBeUndefined();
    s = noteCall(s, site, 3 * RECONNECT_GAP_MS);
    // The moment the day was over, so that what is allowed on the next sheet is later.
    expect(s.off[site]).toBe(2 * RECONNECT_GAP_MS);
    // What was allowed in between (contacts, a balance) is asked again after another day of silence, as it always was.
    s = noteCall(s, site, 5 * RECONNECT_GAP_MS);
    expect(s.off[site]).toBe(4 * RECONNECT_GAP_MS);
    const d = noteDisconnect(noteCall(emptyReconnectState(), site, 0), site, 10);
    expect(noteCall(d, site, 100).off[site]).toBe(10);
    expect(noteCall(d, site, 2 * RECONNECT_GAP_MS).off[site]).toBe(RECONNECT_GAP_MS);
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

describe('a read-only leave is no reconnect', () => {
  /** The wallet's side of getContacts() and getPublicKey(), over the gate's own record. */
  const wallet = (start: number) => {
    const w = {
      state: noteCall(emptyReconnectState(), site, start),
      now: start,
      grantedAt: undefined as number | undefined,
      asked: [] as string[],
    };
    const contacts = () =>
      runSiteRead(
        site,
        {
          locked: async () => false,
          account: () => 'one',
          blocked: async () => false,
          granted: async () => w.grantedAt !== undefined && leaveStands(w.state, site, w.grantedAt, w.now),
          denied: async () => false,
          noteDenied: async () => undefined,
          grant: async () => void (w.grantedAt = w.now),
          ask: async () => {
            w.asked.push('contacts');
            w.now += 10;
            return {};
          },
          read: async () => {
            w.now += 10;
            return 'the contacts';
          },
        },
        'bWalletX',
        new SiteReadMemory<string>(0),
        (v) => v,
      ).then((r) => {
        if (r.success) w.state = noteCall(w.state, site, w.now); // reconnectSeen
        return r.success;
      });
    const key = () => {
      const ask = needsReconnect(w.state, site, w.now);
      w.state = noteCall(w.state, site, w.now);
      if (ask) w.asked.push('who you are');
      return !ask;
    };
    return { w, contacts, key };
  };

  test('Disconnect, contacts allowed, "who you are" refused: the contacts work, and the key is still asked for', async () => {
    const { w, contacts, key } = wallet(1000);
    await contacts();
    w.now = 2000;
    w.state = noteDisconnect(w.state, site, w.now);
    w.now = 3000;
    expect(await contacts()).toBe(true);
    expect(await contacts()).toBe(true);
    expect(w.asked).toEqual(['contacts', 'contacts']); // the leave from before the Disconnect counted for nothing
    expect([key(), key()]).toEqual([false, false]);
    w.state = noteReconnected(w.state, site, w.now);
    expect([key(), await contacts(), w.asked.filter((x) => x === 'contacts').length]).toEqual([true, true, 2]);
  });
  test('the same after a day of silence, each time', async () => {
    const { w, contacts, key } = wallet(1000);
    await contacts();
    for (const times of [2, 3]) {
      w.now += RECONNECT_GAP_MS + 1000;
      expect(await contacts()).toBe(true);
      expect(await contacts()).toBe(true);
      expect(w.asked.filter((x) => x === 'contacts').length).toBe(times);
      expect(key()).toBe(false);
    }
  });
  test('never disconnected: nothing is different', async () => {
    const { w, contacts, key } = wallet(1000);
    await contacts();
    w.now += 1000;
    expect([await contacts(), key(), disconnectedAt(w.state, site, w.now)]).toEqual([true, true, null]);
    expect(w.asked).toEqual(['contacts']);
  });
  test('background: storing such a leave records no reconnect', () => {
    const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
    const deps = bg.slice(
      bg.indexOf('const siteReadGrantDeps = ('),
      bg.indexOf('Left unticked on an Allow: it waits for a tap'),
    );
    expect(deps).toContain('leaveStands(s, o, grantedAt, now)');
    expect(deps).not.toContain('noteReconnected');
    expect(bg.match(/state: noteReconnected\(/g)).toHaveLength(1);
  });
});
