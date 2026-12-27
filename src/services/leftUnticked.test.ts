/** A line left unticked must not send people in circles, and must never become a refusal nobody can see or change. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  SiteTaps,
  TAP_WINDOW_MS,
  WAIT_AFTER_TAP_MS,
  WAIT_UNKNOWN_MS,
  leftEntry,
  leftKey,
  leftList,
  refusedAgain,
  staysLeftOut,
  withLeft,
  withoutLeft,
} from './leftUnticked';
import type { BundleRequest } from './permissionBundle';

const SITE = 'shop.example.com';
const req = (extra: Partial<BundleRequest>): BundleRequest => ({
  requestID: 'r',
  type: 'protocol',
  originator: SITE,
  ...extra,
});
const chats = req({ protocolID: [2, 'agent history'], counterparty: 'self', usageType: 'encrypting' });

describe('what is remembered', () => {
  test('the same thing asked again has the same key, whatever its request id or use', () => {
    const again = req({ ...chats, requestID: 'other', usageType: 'signing' });
    expect(leftKey(chats)).toBeDefined();
    expect(leftKey(again)).toBe(leftKey(chats)!);
    expect(leftKey(req({ ...chats, counterparty: 'anyone', usageType: 'encrypting' }))).not.toBe(leftKey(chats)!);
  });

  test('never a payment, a one-time signature, a sign-in or the identity key', () => {
    expect(leftKey(req({ type: 'spending', spending: { satoshis: 5 } }))).toBeUndefined();
    expect(leftKey(req({ ...chats, requestID: 'once:x' }))).toBeUndefined();
    expect(leftKey(req({ protocolID: [2, 'bwallet sign in'], counterparty: 'anyone', usageType: 'signing' }))).toBe(
      undefined,
    );
    expect(leftKey(req({ protocolID: [1, 'identity key retrieval'], counterparty: 'self' }))).toBeUndefined();
  });
});

describe('when it is asked for again', () => {
  const key = leftKey(chats)!;
  const t0 = 1_000_000;
  const once = withLeft(undefined, 'acct', SITE, [{ key, text: 'Your chats' }], t0);
  const entry = leftEntry(once, 'acct', `https://${SITE}`, key)!;

  test('a page load or a background call never brings the card back', () => {
    for (const later of [0, 60_000, 30 * 24 * 60 * 60_000]) expect(staysLeftOut(entry, false, t0 + later)).toBe(true);
  });

  test('a tap brings it back, but not the tap that answered the sheet', () => {
    expect(staysLeftOut(entry, true, t0 + 5_000)).toBe(true);
    expect(staysLeftOut(entry, true, t0 + WAIT_AFTER_TAP_MS[0])).toBe(false);
    // That tap counts for a call for TAP_WINDOW_MS, from up to 5 s of the browser's own activation.
    expect(WAIT_AFTER_TAP_MS[0]).toBeGreaterThan(TAP_WINDOW_MS + 5_000);
  });

  test('left out again, it waits longer; where a tap cannot be told, it waits longer still but does ask', () => {
    const twice = leftEntry(withLeft(once, 'acct', SITE, [{ key, text: 'x' }], t0), 'acct', SITE, key)!;
    expect(twice.times).toBe(2);
    expect(staysLeftOut(twice, true, t0 + WAIT_AFTER_TAP_MS[0])).toBe(true);
    expect(staysLeftOut(twice, true, t0 + WAIT_AFTER_TAP_MS[1])).toBe(false);
    expect(staysLeftOut(entry, undefined, t0 + WAIT_UNKNOWN_MS[0] - 1)).toBe(true);
    expect(staysLeftOut(entry, undefined, t0 + WAIT_UNKNOWN_MS[0])).toBe(false);
    // Never for ever: the longest wait is the last one, however often it was left out.
    expect(staysLeftOut({ ...entry, times: 99 }, undefined, t0 + WAIT_UNKNOWN_MS[2])).toBe(false);
  });

  test('refused when it came back: the wait starts over and grows, counted once', () => {
    const asked = t0 + WAIT_AFTER_TAP_MS[0];
    const no = refusedAgain(once, 'acct', SITE, key, asked, asked + 3_000);
    const e = leftEntry(no, 'acct', SITE, key)!;
    expect(e).toMatchObject({ times: 2, at: asked + 3_000, text: 'Your chats' });
    expect(staysLeftOut(e, true, asked + 3_000 + WAIT_AFTER_TAP_MS[0])).toBe(true);
    // Already counted (its Allow left it unticked), never left out, or granted meanwhile: nothing more is added.
    expect(leftEntry(refusedAgain(no, 'acct', SITE, key, asked, asked + 9_000), 'acct', SITE, key)).toEqual(e);
    expect(refusedAgain({}, 'acct', SITE, key, asked, asked)).toEqual({});
  });

  test("it is listed for its own account, and can be forgotten: one line, or all of the site's", () => {
    const two = withLeft(once, 'acct', SITE, [{ key: 'basket:x', text: 'Items' }], t0);
    expect(leftList(two, 'acct')).toMatchObject([{ site: SITE, items: [{ key }, { key: 'basket:x' }] }]);
    expect(leftList(two, 'someone else')).toEqual([]);
    expect(leftList(withoutLeft(two, SITE, 'acct', [key]), 'acct')[0].items.map((e) => e.key)).toEqual(['basket:x']);
    expect(leftList(withoutLeft(two, SITE), 'acct')).toEqual([]);
  });

  test('a damaged record is no record', () => {
    for (const bad of [null, 'x', [], { acct: { [SITE]: [null, { key: 1 }] } }])
      expect(leftEntry(bad, 'acct', SITE, key)).toBeUndefined();
  });
});

test('taps are kept per site, and a site that says nothing is unknown', () => {
  let now = 50_000;
  const taps = new SiteTaps(() => now);
  taps.note(SITE, undefined);
  expect(taps.recent(SITE)).toBeUndefined();
  taps.note(SITE, false);
  expect(taps.recent(SITE)).toBe(false);
  taps.note(SITE, true);
  taps.note(SITE, false);
  expect(taps.recent(SITE)).toBe(true);
  expect(taps.recent('other.example')).toBeUndefined();
  now += TAP_WINDOW_MS;
  expect(taps.recent(SITE)).toBe(false);
});

test('the background keeps it on Allow, forgets it on Revoke all, and Settings lists it', () => {
  const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
  expect(bg).toContain('response.approved === true || response.leftUnticked === true');
  expect(bg).toContain("'unticked lines',");
  expect(bg).toContain('siteTaps.note(message.originator, message.tap)');
  const settings = readFileSync(new URL('../pages/PermissionsManager.tsx', import.meta.url), 'utf8');
  expect(settings).toContain("action: 'PERMISSIONS_LEFT_LIST'");
  expect(settings).toContain('Let it ask again');
  // Every way a card that came back can be refused goes through one place, for the wallet's own read-only lines too.
  expect(bg).toMatch(/const reject = \(error: unknown\) => \{\s*if \(left === 'ask'/);
  expect(bg).toMatch(/noteDenied: \(o: string\) => \{[^}]*noteRefusedAgain\(/);
});
