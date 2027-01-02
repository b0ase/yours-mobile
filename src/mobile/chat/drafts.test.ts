import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { createElement as h } from 'react';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import { miniDom } from '../../testing/miniDom';
import { signOutAndLock } from '../account/accountMenu';
import { forgetAccountAuthority } from '../agents/forgetAccount';
import { setChatAccount } from './chatAccount';
import {
  atHand,
  draftsKey,
  DRAFTS_PROTOCOL,
  dropDrafts,
  dropsOf,
  expireDrafts,
  loadDraft,
  openDraft,
  saveDraft,
} from './drafts';
import { useDraft } from './useDraft';
import { resetSessionCaches } from '../../utils/sessionCaches';

const wallet = new ProtoWallet(new PrivateKey(11)) as never;
const noWallet = {
  encrypt: async () => Promise.reject(new Error('locked')),
  decrypt: async () => Promise.reject(new Error('locked')),
} as never;
let dom: ReturnType<typeof miniDom>;
beforeAll(() => {
  dom = miniDom();
});
const forgetAll = () => ['acct-1', 'acct-2'].forEach((a) => dropDrafts(a));
beforeEach(() => setChatAccount('acct-1'));
afterEach(async () => {
  await dom.clear();
  forgetAll();
  setSystemTime();
});
afterAll(async () => {
  setChatAccount(null);
  await dom.restore();
});

const Composer = ({ chat, start, with: w }: { chat: string; start?: string; with?: never }) => {
  const [draft, setDraft, earlier] = useDraft(chat, start, w ?? wallet);
  return h(
    'div',
    null,
    h('input', {
      placeholder: 'Message',
      value: draft,
      onChange: (e: { target: { value: string } }) => setDraft(e.target.value),
    }),
    h('button', { onClick: () => setDraft('') }, 'Send'),
    earlier && h('button', { onClick: earlier.bringBack }, 'Bring back'),
    earlier && h('button', { onClick: earlier.dismiss }, 'Discard'),
  );
};
/** Opens a chat as ChatPage does (a new composer for each), returns what is in it, and leaves it again. */
const visit = async (chat: string, type?: string, start?: string, w?: never) => {
  const page = await dom.render(h(Composer, { key: chat, chat, start, with: w }));
  await dom.settle(20);
  const was = dom.valueOf('Message');
  if (type !== undefined) await dom.type('Message', type);
  return {
    was,
    leave: async () => {
      await page.unmount();
      await dom.settle(20);
    },
  };
};
/** The app closed and opened again: only the disk is left. */
const restart = async (account = 'acct-1') => {
  const disk = localStorage.getItem(draftsKey(account));
  dropDrafts(account);
  if (disk) localStorage.setItem(draftsKey(account), disk);
};
const onDisk = () =>
  JSON.stringify(
    Object.fromEntries(
      Array.from({ length: localStorage.length }, (_, i) => [
        localStorage.key(i),
        localStorage.getItem(localStorage.key(i)!),
      ]),
    ),
  );
/** Everything kept, opened as the wallet would. */
const readable = async (account = 'acct-1') => {
  const rows = Object.values(
    JSON.parse(localStorage.getItem(draftsKey(account)) ?? '{}') as Record<string, { c: string }>,
  );
  const w = new ProtoWallet(new PrivateKey(11));
  return Promise.all(
    rows.map(async (r) => {
      const { plaintext } = await w.decrypt({
        protocolID: DRAFTS_PROTOCOL,
        keyID: '1',
        counterparty: 'self',
        ciphertext: [...Buffer.from(r.c, 'base64')],
      });
      return Buffer.from(plaintext).toString('utf8');
    }),
  );
};

describe('a half-written message', () => {
  test('is there again when the chat is opened again, in that chat only, and after a restart', async () => {
    await (await visit('AAA', 'half a tho')).leave();
    const b = await visit('BBB');
    expect(b.was).toBe('');
    await b.leave();
    const a = await visit('aaa');
    expect(a.was).toBe('half a tho');
    await a.leave();
    await restart();
    expect((await visit('AAA')).was).toBe('half a tho');
  });
  test('can’t be read on the disk, nor which chat it is for', async () => {
    await (await visit('SECRETROOM', 'meet me by the boat')).leave();
    expect(onDisk()).not.toMatch(/meet|boat|secretroom/i);
    expect(await readable()).toEqual(['meet me by the boat']);
  });
  test('is kept after a pause, not with every letter', async () => {
    await visit('AAA');
    let writes = 0;
    const set = localStorage.setItem;
    localStorage.setItem = (k, v) => (writes++, set(k, v));
    for (let i = 1; i <= 11; i++) await dom.type('Message', 'hello there'.slice(0, i));
    expect(writes).toBe(0);
    await dom.settle(900);
    expect(writes).toBe(1);
    localStorage.setItem = set;
    expect(await readable()).toEqual(['hello there']);
  });
  test('belongs to the account it was written in, also when that is switched while typing', async () => {
    const one = await visit('AAA', 'for o');
    setChatAccount('acct-2');
    await dom.type('Message', 'for one');
    await one.leave();
    const two = await visit('AAA');
    expect(two.was).toBe('');
    await two.leave();
    setChatAccount('acct-1');
    expect((await visit('AAA')).was).toBe('for one');
  });
  test('is gone once sent, also while it is still being locked away', async () => {
    let go: () => void = () => undefined;
    const slow = {
      ...(wallet as object),
      encrypt: (a: never) => new Promise((r) => (go = () => r((wallet as ProtoWallet).encrypt(a)))),
      decrypt: (a: never) => (wallet as ProtoWallet).decrypt(a),
    } as never;
    await visit('AAA', 'done', undefined, slow);
    await dom.settle(900);
    await dom.click('Send');
    await dom.run(() => go());
    await dom.settle(20);
    expect(localStorage.getItem(draftsKey('acct-1'))).toBeNull();
    expect(await loadDraft('AAA', wallet)).toBe('');
  });
  test('a quote from another screen comes first and nothing is lost', async () => {
    await (await visit('AAA', 'my words')).leave();
    await restart();
    await visit('AAA', undefined, '> a quote\n');
    expect(dom.valueOf('Message')).toBe('> a quote\nmy words');
  });
  test('the wallet is locked: in memory only', async () => {
    await (await visit('AAA', 'not on disk', undefined, noWallet)).leave();
    expect(localStorage.getItem(draftsKey('acct-1'))).toBeNull();
    const again = await visit('AAA', undefined, undefined, noWallet);
    expect(again.was).toBe('not on disk');
    await again.leave();
    await restart();
    expect((await visit('AAA')).was).toBe('');
  });
  test('goes after seven days, for every account, without being opened', async () => {
    await saveDraft('AAA', 'old', wallet, 'acct-1');
    await saveDraft('AAA', 'old', wallet, 'acct-2');
    setSystemTime(Date.now() + 6.9 * 86_400_000);
    await saveDraft('BBB', 'newer', wallet, 'acct-1');
    expireDrafts();
    expect(await readable()).toHaveLength(2);
    setSystemTime(Date.now() + 0.2 * 86_400_000);
    expireDrafts();
    expect(await readable()).toEqual(['newer']);
    expect(localStorage.getItem(draftsKey('acct-2'))).toBeNull();
    expect(await loadDraft('AAA', wallet)).toBe('');
  });
});

describe('an old draft that opens late', () => {
  /** A wallet that takes its time to open things. */
  const slowly = () => {
    let go: () => void = () => undefined;
    const held = new Promise<void>((r) => (go = r));
    const w = wallet as ProtoWallet;
    return {
      go,
      wallet: { encrypt: (a: never) => w.encrypt(a), decrypt: async (a: never) => (await held, w.decrypt(a)) } as never,
    };
  };
  const old = async () => {
    await (await visit('AAA', 'the old one')).leave();
    await restart();
  };
  test('fills the box when nothing has been typed', async () => {
    await old();
    const s = slowly();
    await visit('AAA', undefined, undefined, s.wallet);
    s.go();
    await dom.settle(20);
    expect(dom.valueOf('Message')).toBe('the old one');
    expect(dom.has('Bring back')).toBe(false);
  });
  test('is offered, never put into what is being typed; then brought back', async () => {
    await old();
    const s = slowly();
    await visit('AAA', 'new wor', undefined, s.wallet);
    s.go();
    await dom.settle(20);
    expect(dom.valueOf('Message')).toBe('new wor');
    await dom.type('Message', 'new words');
    await dom.click('Send');
    expect(dom.valueOf('Message')).toBe('');
    await dom.click('Bring back');
    expect(dom.valueOf('Message')).toBe('the old one');
    expect(dom.has('Bring back')).toBe(false);
  });
  test('sent before it opened: it is still there next time', async () => {
    await old();
    const s = slowly();
    const a = await visit('AAA', 'quick', undefined, s.wallet);
    await dom.click('Send');
    await a.leave();
    s.go();
    await dom.settle(20);
    await restart();
    await visit('AAA');
    expect(`${dom.valueOf('Message')}|${dom.has('Bring back')}`).toBe('|true');
    await dom.click('Bring back');
    expect(dom.valueOf('Message')).toBe('the old one');
  });
  test('left before it opened: both are kept, apart', async () => {
    await old();
    const s = slowly();
    const a = await visit('AAA', 'half new', undefined, s.wallet);
    await a.leave();
    s.go();
    await dom.settle(20);
    await restart();
    expect((await visit('AAA')).was).toBe('half new');
    await dom.click('Discard');
    expect(await readable()).toEqual(['half new']);
  });
  test('one that can’t be opened now is never written over', async () => {
    await old();
    await (await visit('AAA', 'typed while locked', undefined, noWallet)).leave();
    await restart();
    expect((await visit('AAA')).was).toBe('the old one');
  });
});

describe('leaving', () => {
  test('the wallet locks: nothing stays in memory, and a box still open writes nothing more', async () => {
    const a = await visit('AAA', 'on the disk');
    await dom.settle(900);
    await dom.type('Message', 'on the disk and more');
    resetSessionCaches();
    await a.leave();
    const locked = await visit('AAA', undefined, undefined, noWallet);
    expect(locked.was).toBe('');
    await locked.leave();
    expect((await visit('AAA')).was).toBe('on the disk');
  });
  test('signing out drops them, and a box still open keeps nothing more', async () => {
    const a = await visit('AAA', 'private');
    await dom.settle(900);
    expect(await readable()).toEqual(['private']);
    await signOutAndLock('acct-1', { saveSession: () => undefined, lockWallet: async () => undefined });
    await dom.type('Message', 'private too');
    await a.leave();
    expect(localStorage.getItem(draftsKey('acct-1'))).toBeNull();
  });
  test('removing an account that isn’t the open one drops its drafts and nobody else’s', async () => {
    await saveDraft('AAA', 'mine', wallet, 'acct-1');
    await saveDraft('AAA', 'the other one', wallet, 'acct-2');
    forgetAccountAuthority('acct-2');
    expect(localStorage.getItem(draftsKey('acct-2'))).toBeNull();
    expect(await loadDraft('AAA', wallet, 'acct-2')).toBe('');
    expect(await readable()).toEqual(['mine']);
  });
});

describe('something happens while one is half-way', () => {
  /** A wallet that does one thing at a time, each only when told to. */
  const stepped = () => {
    const held: { what: string; go: () => Promise<void> }[] = [];
    const w = wallet as ProtoWallet;
    const hold = (what: 'encrypt' | 'decrypt') => (a: never) =>
      new Promise((done, fail) =>
        held.push({
          what,
          go: async () => void (await (w[what](a) as Promise<unknown>).then(done as never, fail)),
        }),
      );
    return {
      wallet: { encrypt: hold('encrypt'), decrypt: hold('decrypt') } as never,
      waiting: () => held.map((x) => x.what),
      next: () =>
        dom.run(async () => {
          await held.shift()!.go();
          await new Promise((r) => setTimeout(r, 5));
        }),
      fail: () => void held.splice(0),
    };
  };
  const events: [string, () => unknown][] = [
    ['the wallet locks', resetSessionCaches],
    [
      'the account signs out',
      () => signOutAndLock('acct-1', { saveSession: () => undefined, lockWallet: async () => undefined }),
    ],
    ['the account is removed', () => forgetAccountAuthority('acct-1')],
  ];
  const locks = (what: string) => what.includes('locks');
  /** Nothing in memory, for the chat and for what is put aside; on the disk only after a lock, and unreadable there. */
  const nothingLeft = (what: string) => {
    expect(atHand('AAA', 'acct-1')).toBe('');
    expect(atHand('AAA\nearlier', 'acct-1')).toBe('');
    if (!locks(what)) expect(localStorage.getItem(draftsKey('acct-1'))).toBeNull();
  };
  for (const [what, happens] of events) {
    test(`${what} while one is being opened: thrown away`, async () => {
      await saveDraft('AAA', 'the old one', wallet);
      await restart();
      const s = stepped();
      const opening = openDraft('AAA', s.wallet);
      await happens();
      await s.next();
      expect(await opening).toBeNull();
      nothingLeft(what);
      // What was locked away is still there after the unlock.
      expect(await loadDraft('AAA', wallet)).toBe(locks(what) ? 'the old one' : '');
    });
    test(`${what} while one is being opened that is no longer on the disk: thrown away`, async () => {
      await saveDraft('AAA', 'the old one', wallet);
      await restart();
      const s = stepped();
      const opening = openDraft('AAA', s.wallet);
      localStorage.removeItem(draftsKey('acct-1'));
      await happens();
      await s.next();
      expect(await opening).toBeNull();
      nothingLeft(what);
    });
    test(`${what} while one is being locked away`, async () => {
      const s = stepped();
      const saving = saveDraft('AAA', 'half a tho', s.wallet);
      await happens();
      await s.next();
      await saving;
      nothingLeft(what);
      // Leaving the chat is part of a lock: what was typed last still reaches the disk, locked.
      expect(await loadDraft('AAA', wallet)).toBe(locks(what) ? 'half a tho' : '');
    });
    test(`${what}: a save that began before it is refused, whoever asks`, async () => {
      const since = dropsOf('acct-1');
      await happens();
      await saveDraft('AAA', 'too late', wallet, 'acct-1', since);
      nothingLeft(what);
      expect(localStorage.getItem(draftsKey('acct-1'))).toBeNull();
    });
    // The old one opens after something new was typed: opened, then what was put aside before, then locked away.
    for (const step of [0, 1, 2, 3])
      test(`${what} after step ${step} of putting an old one aside: nothing is written or offered`, async () => {
        await saveDraft('AAA', 'the old one', wallet);
        await saveDraft('AAA\nearlier', 'older still', wallet);
        await restart();
        const s = stepped();
        await visit('AAA', 'new wor', undefined, s.wallet);
        for (let i = 0; i < step; i++) await s.next();
        await dom.run(happens);
        const before = localStorage.getItem(draftsKey('acct-1'));
        while (s.waiting().length) await s.next();
        nothingLeft(what);
        if (!locks(what)) expect(before).toBeNull();
        if (step < 2) expect(dom.has('Bring back')).toBe(false);
        // After a lock the old words are all still there, somewhere.
        if (locks(what)) expect((await readable()).join()).toMatch(/the old one/);
        if (locks(what)) expect((await readable()).join()).toMatch(/older still/);
      });
  }
  test('the wallet locks and can’t lock the newest half away: the older half on the disk stays', async () => {
    await saveDraft('AAA', 'half', wallet);
    const late = {
      encrypt: async () => {
        resetSessionCaches();
        throw new Error('locked');
      },
    } as never;
    await saveDraft('AAA', 'half a tho', late);
    expect(atHand('AAA', 'acct-1')).toBe('');
    expect(await readable()).toEqual(['half']);
  });
  test('the old one can’t be put aside on the disk: what was typed isn’t written over it', async () => {
    await saveDraft('AAA', 'the old one', wallet);
    await restart();
    const readsOnly = {
      encrypt: async () => Promise.reject(new Error('locked')),
      decrypt: (a: never) => (wallet as ProtoWallet).decrypt(a),
    } as never;
    const s = await visit('AAA', undefined, undefined, readsOnly);
    await s.leave();
    await restart();
    const held = stepped();
    const both = { ...(readsOnly as object), decrypt: (held.wallet as { decrypt: unknown }).decrypt } as never;
    const a = await visit('AAA', 'new words', undefined, both);
    while (held.waiting().length) await held.next();
    await dom.settle(900);
    await a.leave();
    expect(await readable()).toEqual(['the old one']);
  });
});

describe('recovery words and keys', () => {
  const words = 'zebra quarter mutual lens funny cruise vault pelican orbit tongue hazard absorb';
  const wif = new PrivateKey(987654321).toWif();
  const xprv =
    'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi';
  const hex = '9f3b2c7d11aa04ce8812bb70ff6a5d3e9f3b2c7d11aa04ce8812bb70ff6a5d3e';
  for (const [what, text, most] of [
    ['12 words', words, 5],
    [
      'numbered',
      words
        .split(' ')
        .map((w, i) => `${i + 1}. ${w}`)
        .join(' '),
      5,
    ],
    ['one to a line', words.split(' ').join('\n'), 5],
    ['a WIF', wif, 0],
    ['an extended key', xprv, 0],
    ['a hex key', hex, 0],
  ] as const) {
    test(`${what}, pausing after every key: what was kept goes at once and no more is kept`, async () => {
      await visit('AAA');
      let gone = false;
      for (let i = 1; i <= text.length; i++) {
        await dom.type('Message', text.slice(0, i));
        // As if the typing had stopped here: whatever may be kept of it is.
        if (!gone) await dom.run(() => window.dispatchEvent(new Event('visibilitychange')));
        await dom.settle(0);
        const kept = (await readable())[0] ?? '';
        if (gone) expect(kept).toBe('');
        else if (!kept && i > 1) gone = true;
        expect(kept.match(/[a-z]{3,}/g)?.length ?? 0).toBeLessThanOrEqual(Math.max(most, 1));
        if (!most) expect(kept.length).toBeLessThan(16);
      }
      expect(gone).toBe(true);
      // Taking letters off again doesn't bring it back; an emptied box starts afresh.
      await dom.type('Message', text.slice(0, 6));
      await dom.settle(900);
      expect(localStorage.getItem(draftsKey('acct-1'))).toBeNull();
      await dom.type('Message', '');
      await dom.type('Message', 'see you at six');
      await dom.settle(900);
      expect(await readable()).toEqual(['see you at six']);
    }, 60_000);
    test(`${what}, pasted: never on the disk or in memory`, async () => {
      const a = await visit('AAA', `hi ${text}`);
      await dom.settle(900);
      await a.leave();
      expect(localStorage.getItem(draftsKey('acct-1'))).toBeNull();
      expect((await visit('AAA')).was).toBe('');
    });
  }
});
