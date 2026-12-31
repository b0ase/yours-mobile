import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { accountSyncFlagProblem } from '../../scripts/lib/accountSyncFlag';

test('a build says whether account syncing is in it: 1 or 0, nothing else', () => {
  expect(accountSyncFlagProblem('1')).toBe('');
  expect(accountSyncFlagProblem('0')).toBe('');
  for (const v of [undefined, '', 'true', 'yes', ' 1'])
    expect(accountSyncFlagProblem(v)).toContain('VITE_ACCOUNT_SYNC=1');
});

test('every script that builds the pages itself says so: a release or CI never stops half way for it', () => {
  // scripts/build.ts is `pnpm build`, whose caller says it.
  const quiet = readdirSync('scripts')
    .filter((f) => /\.(ts|mjs|js)$/.test(f) && f !== 'build.ts')
    .filter((f) => {
      const s = readFileSync(`scripts/${f}`, 'utf8');
      return /from 'vite'|vite build/.test(s) && !s.includes('VITE_ACCOUNT_SYNC');
    });
  expect(quiet).toEqual([]);
  const steps = readFileSync('.github/actions/build-extension/action.yml', 'utf8').split('- name: ');
  for (const s of steps.filter((x) => /run: pnpm (run )?build/.test(x))) expect(s).toContain("VITE_ACCOUNT_SYNC: '1'");
});
