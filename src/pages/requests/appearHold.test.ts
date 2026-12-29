import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { APPEAR_HOLD_MS, sheetControls } from './sheetControls';

describe('every new sheet holds Allow as it appears (review of #558, L7)', () => {
  test('long enough for a double tap, and No stays available', () => {
    expect(APPEAR_HOLD_MS).toBeGreaterThanOrEqual(500);
    // While held, Allow is off and No stays available.
    expect(sheetControls({ busy: false, armed: true, hold: true, mustRead: false })).toEqual({
      allowDisabled: true,
      denyDisabled: false,
    });
  });

  test('BundleSheet holds on every new bundle (a queued PAY sheet promoted into the same window included)', () => {
    const sheet = readFileSync(resolve(import.meta.dir, 'BundleSheet.tsx'), 'utf8');
    expect(sheet).toContain('const appearing = useAppearHold(request.bundleID);');
    expect(sheet).toContain('const held = hold || appearing;');
    expect(sheet).toContain('sheetControls({ busy, armed, hold: held || settling, mustRead })');
    // The sheet sends the lines it showed, so a line joining mid-tap never makes the answer stale (L5).
    expect(sheet).toContain('seenIDs: seenItems(choice).map((r) => r.requestID),');
  });
});

test('every other screen or sheet that can approve for a site is behind the shield', () => {
  const src = (p: string) => readFileSync(resolve(import.meta.dir, '../..', p), 'utf8').replace(/\s+/g, ' ');
  expect(src('prompt-tab.tsx')).toContain("off={screen.kind === 'bundle'}");
  expect(src('mobile/pots/AppSubscribeHost.tsx')).toContain('<AppearShield id={req}> <AppSubscribeSheet');
  expect(src('mobile/twetch/TwetchHost.tsx')).toContain('<AppearShield id={ask}> <Sheet');
});
