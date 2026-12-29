import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { reduce } from './machine';

test('calling somebody back while their name is still being looked up (testing/callBack.scenario.ts)', () => {
  const run = Bun.spawnSync([process.execPath, 'test', './src/testing/callBack.scenario.ts'], {
    cwd: join(import.meta.dir, '../../..'),
  });
  const said = run.stderr.toString();
  expect(said).toContain(' 2 pass');
  expect(said).toContain(' 0 fail');
}, 60_000);

const ZOE = `02${'b'.repeat(64)}`;
test('a name that comes late is only ever put on the same person', () => {
  const peer = { key: ZOE, label: 'x', verified: false };
  const on = reduce({ phase: 'idle' }, { type: 'DIAL', peer: { ...peer, key: `02${'1'.repeat(64)}` } });
  expect(reduce(on, { type: 'NAMED', peer })).toBe(on);
});
