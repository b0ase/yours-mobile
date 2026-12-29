import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { attachConnectWith } from '../connectWithPage';
import { CallSessionMemory, PRESSED_MS } from './callSession';
import {
  CONNECT_EXTRAS_TICKED,
  CONNECT_WITH_ACTION,
  connectWithButton,
  keyForConnect,
  readConnectWith,
  runConnectWith,
  SiteSignal,
  type ConnectExtra,
  type ConnectWithDeps,
} from './connectWith';
import { isTopPageOnly } from './frameAccess';
import { buildSheetModel, type BundleRequest, type PermissionBundle } from './permissionBundle';
import { needsReconnect, noteDisconnect, noteReconnected, parseReconnectState, ReconnectAsks } from './reconnectGate';
import { allowSiteRead, SiteReadMemory } from './siteRead';

const APP = 'https://app.bphonex.com';
const FROM = { originator: APP, origin: APP, topFrame: true };
const BOTH = { calls: true, contacts: true };
const ID = `02${'a'.repeat(64)}`;
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A wallet with one card: the lines on it are answered together, as the sheet does. */
const wallet = (
  o: { connected?: boolean; granted?: ConnectExtra[]; denied?: Partial<Record<ConnectExtra, unknown>> } = {},
) => {
  const w = {
    account: 'A',
    session: 1,
    connected: !!o.connected,
    locked: false,
    grants: new Set<string>((o.granted ?? []).map((x) => `A ${x}`)),
    noted: [] as string[],
    pressed: 0,
    card: [] as { name: string; answer: (yes: boolean) => void }[],
    cards: 0,
    stored: undefined as (() => void) | undefined,
  };
  const memory = { calls: new SiteReadMemory<never>(0), contacts: new SiteReadMemory<never>(0) };
  const put = (name: string) =>
    new Promise<boolean>((answer) => {
      if (!w.card.length) w.cards++;
      w.card.push({ name, answer });
    });
  const deps: ConnectWithDeps = {
    account: () => w.account,
    session: () => w.session,
    identity: async (_, shown) => {
      if (w.connected) return ID;
      await tick(); // the permission lookup takes its time
      const line = put('who');
      shown();
      if (!(await line)) throw Object.assign(new Error('No'), { code: 'ERR_PERMISSION_DENIED' });
      w.connected = true;
      return ID;
    },
    line: (extra) => ({
      memory: memory[extra],
      deps: {
        locked: async () => w.locked,
        account: () => w.account,
        session: () => w.session,
        blocked: async () => false,
        granted: async () => w.connected && w.grants.has(`${w.account} ${extra}`),
        denied: async () => (o.denied?.[extra] ?? false) as boolean,
        noteDenied: async () => void w.noted.push(extra),
        grant: async (_, __, account) => {
          if (w.account !== account) throw new Error('changed');
          w.grants.add(`${account} ${extra}`);
          w.stored?.();
        },
        ask: async () => ((await put(extra)) ? {} : false),
      },
      // The account the call began under.
      drop: async () => void w.grants.delete(`A ${extra}`),
      ...(extra === 'calls'
        ? {
            pressed: (account: string, session: number) =>
              void (w.pressed += account === 'A' && session === 1 ? 1 : 99),
          }
        : {}),
    }),
  };
  const answer = (yes: string[]) => w.card.splice(0).forEach((l) => l.answer(yes.includes(l.name)));
  const up = async () => {
    for (let i = 0; i < 6; i++) await tick();
    return w.card.map((l) => l.name);
  };
  /** getContacts() or getCallSession() by themselves, as far as the leave goes: the same line, the same memory. */
  const alone = (extra: ConnectExtra) => allowSiteRead(APP, deps.line(extra).deps, 'bWalletX', memory[extra]);
  return {
    w,
    answer,
    up,
    alone,
    run: (params: unknown = BOTH, from = FROM) => runConnectWith(from, params, deps, 'bWalletX'),
  };
};

describe('one card per connect', () => {
  test('who you are, calls and contacts are on the same card, and each keeps its own answer', async () => {
    const t = wallet();
    const r = t.run();
    expect(await t.up()).toEqual(['who', 'calls', 'contacts']);
    t.answer(['who', 'calls', 'contacts']);
    expect(await r).toEqual({ success: true, data: { publicKey: ID, calls: true, contacts: true } });
    expect([...t.w.grants]).toEqual(['A calls', 'A contacts']);
    expect([t.w.cards, t.w.pressed]).toEqual([1, 1]);
  });

  test('left unticked: still connected, nothing stored for it, and an old leave is taken away', async () => {
    const t = wallet({ granted: ['contacts'] });
    const r = t.run();
    await t.up();
    t.answer(['who', 'calls']);
    expect(await r).toEqual({ success: true, data: { publicKey: ID, calls: true, contacts: false } });
    expect([...t.w.grants]).toEqual(['A calls']);
    expect(t.w.noted).toEqual(['contacts']);
  });

  test('"who you are" refused: nothing ticked beside it is stored, and nothing is remembered as a No', async () => {
    const t = wallet();
    const r = t.run().catch((e: { code: string }) => e.code);
    await t.up();
    t.answer(['calls', 'contacts']);
    expect(await r).toBe('ERR_PERMISSION_DENIED');
    expect([t.w.grants.size, t.w.noted.length, t.w.pressed]).toEqual([0, 0, 0]);
  });

  test('refused before any card: no card for the rest', async () => {
    const noted: string[] = [];
    const r = runConnectWith(
      FROM,
      BOTH,
      {
        account: () => 'A',
        session: () => 1,
        identity: async () => Promise.reject(new Error('blocked')),
        line: (x) => ({
          memory: new SiteReadMemory<never>(0),
          drop: async () => undefined,
          deps: {
            locked: async () => false,
            account: () => 'A',
            blocked: async () => false,
            granted: async () => false,
            denied: async () => false,
            noteDenied: async () => void noted.push(x),
            grant: async () => undefined,
            ask: async () => {
              throw new Error('a card was shown');
            },
          },
        }),
      },
      'bWalletX',
    ).catch((e: Error) => e.message);
    expect(await r).toBe('blocked');
    expect(noted).toEqual([]);
  });

  test('already connected: the rest share one card; everything allowed: no card', async () => {
    const t = wallet({ connected: true });
    const r = t.run();
    expect(await t.up()).toEqual(['calls', 'contacts']);
    t.answer(['calls', 'contacts']);
    expect((await r).success).toBe(true);
    expect(await t.run()).toEqual({ success: true, data: { publicKey: ID, calls: true, contacts: true } });
    expect(t.w.cards).toBe(1);
  });

  test('only what was asked for is on the card and in the answer', async () => {
    const t = wallet();
    const r = t.run({ calls: true, contacts: false });
    expect(await t.up()).toEqual(['who', 'calls']);
    t.answer(['who']);
    expect(await r).toEqual({ success: true, data: { publicKey: ID, calls: false } });
  });

  test('an earlier No is asked again on the connect card, and so is a line left unticked before', async () => {
    const denied = { calls: true, contacts: { message: 'left', code: 'X' } };
    const t = wallet({ denied });
    const r = t.run();
    expect(await t.up()).toEqual(['who', 'calls', 'contacts']);
    t.answer(['who', 'calls']);
    expect(await r).toEqual({ success: true, data: { publicKey: ID, calls: true, contacts: false } });
    // Connected already: what was left unticked a moment ago gets no card of its own.
    const c = wallet({ denied, connected: true });
    const again = c.run();
    expect(await c.up()).toEqual(['calls']);
    c.answer(['calls']);
    expect(await again).toEqual({ success: true, data: { publicKey: ID, calls: true, contacts: false } });
  });

  for (const [what, change] of [
    ['another account', (w: { account: string; session: number }) => ((w.account = 'B'), w.session++)],
    ['there and back again', (w: { session: number }) => (w.session += 2)],
  ] as const)
    test(`${what} while the card is up: nothing is stored`, async () => {
      const t = wallet();
      const r = t.run();
      await t.up();
      change(t.w);
      t.answer(['who', 'calls', 'contacts']);
      expect(await r).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
      expect([t.w.grants.size, t.w.noted.length, t.w.pressed]).toEqual([0, 0, 0]);
    });

  for (const change of ['lock', 'switch'] as const)
    test(`a ${change} between storing and pressing: the leave is taken back from that account`, async () => {
      const t = wallet();
      t.w.stored = () => {
        t.w.session++;
        if (change === 'switch') t.w.account = 'B';
      };
      const r = t.run({ calls: true });
      await t.up();
      t.answer(['who', 'calls']);
      expect(await r).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
      expect([t.w.grants.size, t.w.pressed]).toEqual([0, 0]);
    });

  for (const first of [false, true])
    describe(`getContacts() and getCallSession() at the same time, ${first ? 'asking first' : 'asking second'}`, () => {
      const both = async (ticked: string[]) => {
        const t = wallet();
        const others = () => [t.alone('calls'), t.alone('contacts')];
        const early = first ? others() : [];
        const r = t.run().catch((e: { code: string }) => e.code);
        const all = first ? early : (await tick(), others());
        expect((await t.up()).sort()).toEqual(['calls', 'contacts', 'who']);
        t.answer(ticked);
        return { t, r: await r, others: await Promise.all(all) };
      };
      test('“who you are” refused: they get no Allow, store nothing, and it is not their No', async () => {
        for (const ticked of [['calls', 'contacts'], []]) {
          const { t, r, others } = await both(ticked);
          expect(r).toBe('ERR_PERMISSION_DENIED');
          for (const x of others) expect(x).toMatchObject({ success: false, code: 'ERR_PERMISSION_DENIED' });
          expect([t.w.grants.size, t.w.noted.length, t.w.pressed]).toEqual([0, 0, 0]);
        }
      });
      test('all allowed: all get it, from one card', async () => {
        const { t, r, others } = await both(['who', 'calls', 'contacts']);
        expect(r).toMatchObject({ success: true, data: { calls: true, contacts: true } });
        for (const x of others) expect(x).toMatchObject({ account: 'A' });
        expect(t.w.cards).toBe(1);
      });
    });

  test('only bPhoneX itself, and only what it may ask for', async () => {
    const t = wallet();
    for (const from of [
      { ...FROM, origin: 'https://app.bmailx.com', originator: 'https://app.bmailx.com' },
      { ...FROM, origin: 'http://app.bphonex.com' },
      { ...FROM, topFrame: false },
      { ...FROM, originator: '' },
    ])
      expect(await t.run(BOTH, from)).toMatchObject({ success: false, code: 'ORIGIN' });
    for (const params of [null, {}, [], { calls: 1 }, { calls: true, spend: true }, { calls: false }])
      expect(await t.run(params)).toMatchObject({ success: false, code: 'INVALID_REQUEST' });
    expect(await t.up()).toEqual([]);
    expect(readConnectWith({ contacts: true })).toEqual(['contacts']);
    expect(isTopPageOnly(CONNECT_WITH_ACTION)).toBe(true);
  });

  test('the page call', async () => {
    const page: Record<string, unknown> = {};
    attachConnectWith(page, async (...a) => a);
    expect(await (page.connectWith as (a: unknown) => Promise<unknown>)(BOTH)).toEqual([CONNECT_WITH_ACTION, BOTH]);
  });
});

describe('after a Disconnect', () => {
  /** The gate's own record, one reconnect sheet, and the wallet's own permission for the key (`stored`: it is there already). */
  const site = (stored: boolean, off = true) => {
    let state = off ? noteDisconnect(parseReconnectState(undefined), APP, 1) : parseReconnectState(undefined);
    const asks = new ReconnectAsks();
    const grants = new SiteSignal();
    const cards: { kind: string; answer: (yes: boolean) => void }[] = [];
    let permission: Promise<void> | undefined;
    const card = (kind: string) =>
      new Promise<void>((yes, no) => cards.push({ kind, answer: (ok) => (ok ? yes() : no(new Error('No'))) }));
    const reconnected = async () => void (state = noteReconnected(state, APP, 2));
    const connect = async () => {
      const mine = grants.listen(APP);
      const disconnected = needsReconnect(state, APP, 2);
      return keyForConnect({
        disconnected,
        still: async () => needsReconnect(state, APP, 2),
        read: async () => {
          await tick();
          // The permissions manager asks once for everybody who waits.
          if (!stored)
            await (permission ??= card('permission').then(() => {
              stored = true;
              grants.happened(APP);
            }));
          return ID;
        },
        approved: mine.happened,
        sheetOpen: () => asks.isOpen(APP),
        ask: () => asks.ask(APP, () => card('reconnect').then(reconnected)),
        reconnected,
      }).finally(mine.stop);
    };
    /** The usual getPublicKey: the reconnect sheet before anything else. */
    const plain = async () => {
      if (needsReconnect(state, APP, 2)) await asks.ask(APP, () => card('reconnect').then(reconnected));
      return ID;
    };
    const wait = async () => {
      for (let i = 0; i < 5; i++) await tick();
    };
    return { connect, plain, cards, wait, isOff: () => needsReconnect(state, APP, 2) };
  };
  const said = (p: Promise<string>) => p.catch((e: Error) => e.message);

  for (const stored of [true, false])
    for (const yes of [true, false])
      test(`two calls at once, ${stored ? 'its old permission still there' : 'no permission left'}, the person says ${yes ? 'yes' : 'no'}`, async () => {
        const t = site(stored);
        const both = [said(t.connect()), said(t.connect())];
        let early = false;
        void Promise.race(both).then(() => (early = true));
        await t.wait();
        expect([early, t.cards.length, t.isOff()]).toEqual([false, 1, true]);
        t.cards[0].answer(yes);
        expect(await Promise.all(both)).toEqual(yes ? [ID, ID] : ['No', 'No']);
        expect([t.cards.length, t.isOff()]).toEqual([1, !yes]);
      });

  test('a reconnect sheet that is up for another call decides, whatever else was allowed or shown', async () => {
    for (const yes of [true, false]) {
      const t = site(false);
      const first = said(t.plain());
      const second = said(t.connect());
      await t.wait();
      expect(t.cards.map((c) => c.kind)).toEqual(['reconnect', 'permission']);
      t.cards[1].answer(true);
      await t.wait();
      expect(t.isOff()).toBe(true);
      t.cards[0].answer(yes);
      expect(await Promise.all([first, second])).toEqual(yes ? [ID, ID] : ['No', 'No']);
      expect([t.cards.length, t.isOff()]).toEqual([2, !yes]);
    }
  });

  test('a yes that another call got meanwhile is not asked for again', async () => {
    const t = site(true);
    const first = said(t.plain());
    const second = said(t.connect());
    t.cards[0].answer(true);
    expect(await Promise.all([first, second])).toEqual([ID, ID]);
    expect(t.cards.length).toBe(1);
  });

  test('never disconnected: the usual, with no reconnect sheet', async () => {
    expect(await site(true, false).connect()).toBe(ID);
    const t = site(false, false);
    const key = t.connect();
    await t.wait();
    expect(t.cards.map((c) => c.kind)).toEqual(['permission']);
    t.cards[0].answer(true);
    expect(await key).toBe(ID);
  });
});

describe('calls allowed on the connect card count as pressed', () => {
  test('for that account and unlock, for a few minutes, once, and not after Disconnect', () => {
    const m = new CallSessionMemory();
    m.press(APP, 'A', 1, 1000);
    expect(m.pressed(APP, 'A', 1, 2000)).toBe(true);
    expect(m.pressed(APP, 'B', 1, 2000)).toBe(false);
    expect(m.pressed(APP, 'A', 2, 2000)).toBe(false);
    expect(m.pressed(APP, 'A', 1, 1000 + PRESSED_MS)).toBe(false);
    m.usedPress(APP, 'B');
    expect(m.pressed(APP, 'A', 1, 2000)).toBe(true);
    m.usedPress(APP, 'A');
    expect(m.pressed(APP, 'A', 1, 2000)).toBe(false);
    m.press(APP, 'A', 1, 1000);
    m.forget(APP);
    expect(m.pressed(APP, 'A', 1, 2000)).toBe(false);
  });
});

describe('the card', () => {
  const items = [
    {
      requestID: 'i',
      type: 'protocol',
      originator: APP,
      protocolID: [1, 'identity key retrieval'],
      counterparty: 'self',
    },
    {
      requestID: 'c',
      type: 'protocol',
      originator: APP,
      protocolID: [1, 'call session'],
      counterparty: 'self',
      callSession: true,
    },
    {
      requestID: 'b',
      type: 'protocol',
      originator: APP,
      protocolID: [1, 'contacts read'],
      counterparty: 'self',
      contactsRead: true,
    },
  ] as unknown as BundleRequest[];
  const lines = (list: BundleRequest[]) =>
    buildSheetModel({ id: 'x', originator: APP, items: list, state: 'shown' } as unknown as PermissionBundle).lines;

  test('who you are starts ticked; calls and contacts start as the one constant says, and unticked on their own', () => {
    expect(CONNECT_EXTRAS_TICKED).toBe(false);
    expect(lines(items).map((l) => l.checked)).toEqual([true, CONNECT_EXTRAS_TICKED, CONNECT_EXTRAS_TICKED]);
    expect(lines(items.slice(1)).map((l) => l.checked)).toEqual([false, false]);
  });

  test('the calls line says the same beside the others as on its own', () => {
    const { text, notes, detail } = lines(items)[1];
    expect({ text, notes, detail }).toEqual(
      (({ text, notes, detail }) => ({ text, notes, detail }))(lines([items[1]])[0]),
    );
  });

  test('the button says what pressing it does', () => {
    expect(connectWithButton(true, false)).toBe('Connect without calls');
    expect(connectWithButton(true, true)).toBe('Connect and allow calls');
    expect(connectWithButton(false, true)).toBe("Don't connect");
    const sheet = readFileSync(resolve(__dirname, '../pages/requests/BundleSheet.tsx'), 'utf8');
    // It refuses every line, as Not now does; and only a card made by connectWith() has these words.
    expect(sheet).toContain("send(dontConnect ? 'notNow' : 'allow')");
    expect(sheet).toContain('request.items.some((r) => r.connectWith)');
  });
});
