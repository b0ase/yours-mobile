import { expect, test } from 'bun:test';
import { LOCK_NOW_EVENT } from '../../utils/lockTimeout';
import { lockFromTray } from './boot';

test('Lock in the tray: the background drops the keys and the lock screen comes up at once', async () => {
  const did: unknown[] = [];
  const page = new EventTarget();
  page.addEventListener(LOCK_NOW_EVENT, () => did.push('lock screen'));
  await lockFromTray(
    {
      storage: {
        session: { remove: async (k: string) => void did.push(['remove', k]) },
        local: { set: async (v: unknown) => void did.push(v) },
      },
      runtime: { sendMessage: async (m: unknown) => void did.push(m) },
    },
    page,
  );
  expect(did).toEqual([['remove', 'passKey'], { lastActiveTime: 0 }, { action: 'WALLET_LOCKED' }, 'lock screen']);
});
