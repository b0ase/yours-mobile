import { expect, test } from 'bun:test';
import { accountSyncFlagProblem } from '../../../scripts/lib/accountSyncFlag';

test('a build says whether account syncing is in it: 1 or 0, nothing else', () => {
  expect(accountSyncFlagProblem('1')).toBe('');
  expect(accountSyncFlagProblem('0')).toBe('');
  for (const v of [undefined, '', 'true', 'yes', ' 1'])
    expect(accountSyncFlagProblem(v)).toContain('VITE_ACCOUNT_SYNC=1');
});
