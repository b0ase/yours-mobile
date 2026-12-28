/**
 * Review 24, S1: native Review & sign / Sign & seal and the background's one-Seal-sheet pass are bWalletX only, absent
 * from a store build even as code (storeBuild.ts NATIVE_SEAL_ENABLED). The store grep after `build:mobile:store` is the
 * proof; these source checks keep the gate from being undone by a static import between releases.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const LITERAL = /!\(\s*import\.meta\.env\.VITE_STORE_BUILD === '1' \|\|/;

describe('native seal: not in a store build', () => {
  test('MobileRoutes loads NativeSealPage lazily, only behind NATIVE_SEAL_ENABLED', () => {
    const routes = src('mobile/tabs/MobileRoutes.tsx');
    expect(routes).not.toMatch(/^import .*NativeSealPage/m);
    expect(routes).toMatch(/const NativeSealPage = NATIVE_SEAL_ENABLED\s*\?\s*lazy\(/);
    expect(routes).toMatch(/\{NativeSealPage && <Route path="seal\/:ticker\/:doc"/);
  });

  test('NATIVE_SEAL_ENABLED is the literal store check', () => {
    const flags = src('mobile/storeBuild.ts');
    const i = flags.indexOf('export const NATIVE_SEAL_ENABLED');
    expect(i).toBeGreaterThan(-1);
    expect(flags.slice(i, i + 300)).toMatch(LITERAL);
  });

  test('sign links and document buttons only route to the native screen when it exists', () => {
    expect(src('mobile/chat/useSignLinks.ts')).toMatch(/if \(NATIVE_SEAL_ENABLED && s\.docId\)/);
    expect(src('mobile/chat/nativeSeal.ts')).toMatch(/if \(!NATIVE_SEAL_ENABLED\) return null;/);
  });

  test('"Seal it now" loads lazily, only behind NATIVE_SEAL_ENABLED; nothing else imports it or its flow', () => {
    const card = src('mobile/chat/RoomDocCard.tsx');
    expect(card).not.toMatch(/^import .*['"]\.\/(SealItNow|sealNowFlow)['"]/m);
    expect(card).toMatch(/const SealItNow = NATIVE_SEAL_ENABLED \? lazy\(\(\) => import\('\.\/SealItNow'\)\) : null;/);
    expect(card).toMatch(/\{SealItNow && sealNowShown && \(/);
    for (const p of ['mobile/chat/useRoomDoc.ts', 'mobile/chat/useRoomDocCards.tsx', 'mobile/chat/roomDocState.ts'])
      expect(src(p)).not.toMatch(/from '\.\/(SealItNow|sealNowFlow)'/);
  });

  test('the background seal pass and the oneApprovalSeal capability are off in a store build', () => {
    const bg = src('background.ts');
    const at = (needle: string, back = 400) => {
      const i = bg.indexOf(needle);
      expect(i).toBeGreaterThan(-1);
      return bg.slice(Math.max(0, i - back), i + needle.length);
    };
    expect(at('new SealPasses(Date.now')).toMatch(LITERAL);
    // The branch that asks and signs: the switch is the condition right in front of it, nothing further up counts.
    const branch = bg.indexOf('const site = message.originator;\n        const ctx = accountContext;');
    expect(branch).toBeGreaterThan(-1);
    const condition = bg.slice(bg.lastIndexOf('\n      if (', branch), branch);
    expect(condition).toMatch(LITERAL);
    expect(bg.indexOf('askSealSheet(site, sealSheetFor(')).toBeGreaterThan(branch);
    expect(bg.indexOf('sealFirst.hold(sealSite)')).toBeGreaterThan(branch);
    expect(at('? readSealSign(')).toMatch(LITERAL);
    expect(at('sealPasses.coversProtocol(')).toMatch(LITERAL);
    expect(src('mobile/bappFrame/frameBridge.ts')).toMatch(/\[ONE_APPROVAL_SEAL\]: NATIVE_SEAL_ENABLED/);
    expect(src('mobile/pair/bitsign.ts')).toMatch(/\[ONE_APPROVAL_SEAL\]: NATIVE_SEAL_ENABLED/);
  });
});
