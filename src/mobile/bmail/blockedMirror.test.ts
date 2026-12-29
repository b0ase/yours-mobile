import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { emptyMail, readBlockedMirror, saveMail } from './store';

const g = globalThis as { chrome?: unknown };
const real = g.chrome;
afterEach(() => void (g.chrome = real));

test('the blocked senders are where the background can read them, written only when they change; unknown before that', async () => {
  const data: Record<string, unknown> = {};
  let writes = 0;
  const area = {
    get: async (k: string) => (k in data ? { [k]: data[k] } : {}),
    set: async (v: Record<string, unknown>) => void (writes++, Object.assign(data, v)),
  };
  g.chrome = { storage: { local: area } };
  const [me, other] = ['mirror-me', 'mirror-other'];
  expect(await readBlockedMirror(me)).toBeNull();
  saveMail(me, emptyMail(), null);
  expect(await readBlockedMirror(me)).toEqual(new Set());
  saveMail(me, { ...emptyMail(), blocked: ['03aa'] }, null);
  saveMail(me, { ...emptyMail(), blocked: ['03aa'] }, null);
  expect(await readBlockedMirror(me)).toEqual(new Set(['03aa']));
  expect(writes).toBe(2);
  expect(await readBlockedMirror(other)).toBeNull();
  g.chrome = undefined;
  expect(await readBlockedMirror(me)).toBeNull();
  expect(() => saveMail(me, emptyMail(), null)).not.toThrow();
});

test('the wallet writes it when it looks for new mail, so a person who never opens bMail is known to have blocked nobody', () => {
  const engine = readFileSync(resolve(__dirname, '../notify/engine.ts'), 'utf8');
  expect(engine).toContain('mirrorBlocked(me, mail.blocked ?? []);');
});
