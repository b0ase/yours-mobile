/** What the background does with the left-unticked record and a card's expiry: the calls themselves (background.ts). */
import { expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const flat = (path: string) => readFileSync(join(import.meta.dir, '..', path), 'utf8').replace(/\s+/g, ' ');
const bg = flat('background.ts');
const sheet = flat('pages/requests/BundleSheet.tsx');
const part = (from: string, to: string) => {
  const at = bg.indexOf(from);
  expect(at).toBeGreaterThan(-1);
  return bg.slice(at, bg.indexOf(to, at));
};

test('a card that came back is recorded however it ended', () => {
  expect(bg).toContain(
    "if (left === 'ask' && key) void leftOut.cameBack(site, key, askedAt, error, sheetOnScreen(request.requestID));",
  );
  const read = part('const askSiteReadLine = async (', 'const askBalanceRead =');
  expect(read).toContain('if (leftBefore && key) void leftOut.cameBack(originator, key, askedAt, e, onScreen);');
});

test('every way out of a read-only line ends its card', () => {
  const read = part('const askSiteReadLine = async (', 'const askBalanceRead =');
  expect(read.match(/cardSettled\(\);/g)).toHaveLength(3);
  expect(read).toContain('catch (error) { cardSettled();');
  // A full queue is not the person's No.
  expect(read).toContain('resolve({ failed: { message, code: String(code) } });');
});

test('Allow records what was left out and what was allowed', () => {
  expect(bg).toContain(
    'void leftOut.answered( bundle.originator, { approved: response.approved, leftUnticked: response.leftUnticked, block: response.block, stale: result.stale }, result.denied as BundleRequest[], result.granted as BundleRequest[], );',
  );
});

test('"Let it ask again" clears the record and the session No', () => {
  const forget = part("case 'PERMISSIONS_LEFT_FORGET': {", 'return true;');
  expect(forget).toContain("leftOut.letAskAgain(site, String(message.key ?? ''))");
  expect(forget).toContain('basketDenials.forget(site)');
});

test('going through a card keeps it open, on both sides', () => {
  const active = part("case 'BUNDLE_SHEET_ACTIVE':", 'return true;');
  expect(active).toContain('sheetExpiry.active(i.requestID);');
  expect(sheet).toContain("sendMessageAsync({ action: 'BUNDLE_SHEET_ACTIVE', bundleID: request.bundleID })");
  expect(sheet).toContain('stillHere();');
  expect(sheet).toContain('onKeyDownCapture={stillHere}');
});
