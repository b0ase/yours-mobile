/**
 * b-Aware 961 (15 Dec 2026): blocking a site from the sheet revoked its grants but left its open envelope (and the
 * other per-site records Revoke All clears). Block now runs Revoke All first, then writes the block.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const background = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');

test('Block site runs Revoke All (envelope included) before writing the block', () => {
  const i = background.indexOf('const blockSite = async () => {');
  expect(i).toBeGreaterThan(-1);
  const s = background.slice(i, background.indexOf('\n    };', i));
  const revoke = s.indexOf('await processPermissionsRevokeAll({ originator: bundle.originator }');
  expect(revoke).toBeGreaterThan(-1);
  expect(s.indexOf('BLOCK_SITE_BASKET')).toBeGreaterThan(revoke);
  // Revoke All itself still closes the envelope.
  const r = background.slice(background.indexOf('const processPermissionsRevokeAll'));
  expect(r.slice(0, r.indexOf('// PERMISSION RESPONSE HANDLER'))).toContain(
    "['envelope', () => accountContext?.envelopes.close(site)]",
  );
});
