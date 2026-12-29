import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { attachContacts } from '../contactsPage';
import type { AppBook } from '../mobile/book/appBook';
import {
  CONTACTS_ORIGINS,
  CONTACTS_READ_BASKET,
  CONTACTS_READ_DETAIL,
  CONTACTS_READ_LINE,
  ContactsReadMemory,
  GET_CONTACTS_ACTION,
  NameChecks,
  SAVES_PER_WINDOW,
  SAVES_WINDOW_MS,
  SAVE_CONTACT_ACTION,
  SAVE_SEES,
  SaveLimit,
  contactSaveSheet,
  readContactToSave,
  readContactsRequest,
  runContactSave,
  runContactsRead,
  type ContactSaveDeps,
  type ContactsReadDeps,
} from './contactsRead';
import { isTopPageOnly } from './frameAccess';
import { leftKey } from './leftUnticked';
import {
  PermissionBundler,
  buildSheetModel,
  sheetAnswer,
  type BundleRequest,
  type PermissionBundle,
} from './permissionBundle';
import { isReservedBasket } from './reservedBaskets';
import { WalletClosedError } from './siteRead';

const ME = `02${'a'.repeat(64)}`;
const MIRA = `03${'b'.repeat(64)}`;
const card = (name: string, over: object = {}) => ({
  name,
  handle: null,
  paymail: null,
  identityKey: null,
  email: '',
  phone: '',
  favourite: false,
  avatar: null,
  ...over,
});
const BOOK: AppBook = {
  v: 1,
  owner: ME,
  salt: 's',
  start: 1,
  last: 3,
  accounts: [ME],
  cards: {
    m: { c: card('$mira', { identityKey: MIRA, handle: 'mira' }), ok: [], updated: 2 },
    b: { c: card('Bo', { email: 'bo@example.com' }), ok: [], updated: 3 },
  },
  gone: {},
  proofs: {},
};
const APP = { originator: 'app.bphonex.com', origin: 'https://app.bphonex.com', topFrame: true };
const quiet = { due: () => [], run: async () => undefined };
const readDeps = (over: Partial<ContactsReadDeps> = {}) => {
  let granted = false;
  const ask = mock(async () => ({ expiry: 5 }) as const);
  const d: ContactsReadDeps = {
    locked: async () => false,
    account: () => 'one',
    owner: () => ME,
    blocked: async () => false,
    granted: async () => granted,
    grant: async () => void (granted = true),
    denied: async () => false,
    noteDenied: async () => undefined,
    ask,
    book: async () => BOOK,
    names: quiet,
    ...over,
  };
  return { d, ask };
};
const read = (from: Parameters<typeof runContactsRead>[0], params: unknown, d: ContactsReadDeps) =>
  runContactsRead(from, params, d, 'bWalletX', new ContactsReadMemory());

const limit = (now?: () => number) => {
  let kept: unknown;
  return new SaveLimit({ load: async () => kept, save: async (v) => void (kept = v) }, now);
};
const saveDeps = (over: Partial<ContactSaveDeps> = {}) => {
  const ask = mock(async (_o: string, _s: unknown) => ({}));
  const queue = mock(async (_s: unknown) => undefined);
  const d: ContactSaveDeps = {
    locked: async () => false,
    account: () => 'one',
    session: () => 1,
    owner: () => ME,
    blocked: async () => false,
    book: async () => BOOK,
    ask,
    queue,
    ...over,
  };
  return { d, ask, queue };
};
const save = (params: unknown, d: ContactSaveDeps, from: Parameters<typeof runContactSave>[0] = APP) =>
  runContactSave(from, params, d, 'bWalletX', limit(), new ContactsReadMemory());

describe('who may ask', () => {
  test('our four apps over https in their own page, and nobody else: no sheet, no read', async () => {
    expect(CONTACTS_ORIGINS).toEqual([
      'https://app.bmailx.com',
      'https://app.bphonex.com',
      'https://app.bcalx.com',
      'https://app.bdrivex.com',
    ]);
    for (const origin of CONTACTS_ORIGINS)
      expect(await read({ ...APP, origin }, {}, readDeps().d)).toMatchObject({ success: true });
    for (const from of [
      { ...APP, origin: 'http://app.bphonex.com' },
      { ...APP, origin: 'https://bphonex.com' },
      { ...APP, origin: 'https://app.bphonex.com.evil.example' },
      { ...APP, origin: 'https://app.bphonex.com:8443' },
      { ...APP, origin: undefined },
      { ...APP, topFrame: false },
      { ...APP, originator: undefined },
    ]) {
      const book = mock(async () => BOOK);
      const r = readDeps({ book });
      expect(await read(from, {}, r.d)).toMatchObject({ success: false, code: 'ORIGIN' });
      const s = saveDeps({ book });
      expect(await save({ name: 'X' }, s.d, from)).toMatchObject({ success: false, code: 'ORIGIN' });
      expect(r.ask).not.toHaveBeenCalled();
      expect(s.ask).not.toHaveBeenCalled();
      expect(book).not.toHaveBeenCalled();
    }
  });
});

describe('getContacts', () => {
  test('asks once, then answers, from the book as it is each time', async () => {
    const memory = new ContactsReadMemory();
    const book = mock(async () => BOOK);
    const { d, ask } = readDeps({ book });
    const a = await runContactsRead(APP, undefined, d, 'bWalletX', memory);
    expect(a).toMatchObject({ success: true, data: { total: 2, whole: true, upTo: 3 } });
    book.mockImplementation(async () => ({ ...BOOK, cards: {}, gone: { m: 4, b: 5 }, last: 5 }));
    const b = await runContactsRead(APP, { since: 3 }, d, 'bWalletX', memory);
    expect(b).toMatchObject({ success: true, data: { contacts: [], removed: ['m', 'b'], total: 0, upTo: 5 } });
    expect(ask).toHaveBeenCalledTimes(1);
  });

  test('locked, refused and blocked read nothing', async () => {
    const book = mock(async () => BOOK);
    for (const [over, code] of [
      [{ locked: async () => true }, 'LOCKED'],
      [{ blocked: async () => true }, 'ERR_PERMISSION_DENIED'],
      [{ ask: async () => false as const }, 'ERR_PERMISSION_DENIED'],
    ] as [Partial<ContactsReadDeps>, string][])
      expect(await read(APP, {}, readDeps({ ...over, book }).d)).toMatchObject({ success: false, code });
    expect(book).not.toHaveBeenCalled();
  });

  test('switched, locked or disconnected while it is read: nothing of it is answered', async () => {
    let state = { account: 'one', locked: false, session: 1 };
    const memory = new ContactsReadMemory();
    const during = async (f: () => void) => {
      state = { account: 'one', locked: false, session: 1 };
      const { d } = readDeps({
        granted: async () => true,
        account: () => state.account,
        locked: async () => state.locked,
        session: () => state.session,
        book: async () => (f(), BOOK),
      });
      return runContactsRead(APP, {}, d, 'bWalletX', memory);
    };
    expect(await during(() => void (state.account = 'two'))).toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect(await during(() => void (state.session = 2))).toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect(await during(() => void (state.locked = true))).toMatchObject({ code: 'LOCKED' });
    expect(await during(() => memory.forget('app.bphonex.com'))).toMatchObject({ code: 'ERR_PERMISSION_DENIED' });
  });

  test('it says whose they are; after a switch between two calls, the other account, asked about on its own', async () => {
    const OTHER = `02${'c'.repeat(64)}`;
    let open = ME;
    const yes = new Set<string>();
    const memory = new ContactsReadMemory();
    const { d, ask } = readDeps({
      owner: () => open,
      account: () => open,
      granted: async () => yes.has(open),
      grant: async () => void yes.add(open),
      book: async (me) => (me === ME ? BOOK : { ...BOOK, accounts: [OTHER], cards: {} }),
    });
    const get = () => runContactsRead(APP, {}, d, 'bWalletX', memory);
    expect(await get()).toMatchObject({ success: true, data: { me: ME, total: 2 } });
    open = OTHER;
    expect(await get()).toMatchObject({ success: true, data: { me: OTHER, total: 0 } });
    expect(ask).toHaveBeenCalledTimes(2);
    open = ME;
    expect(await get()).toMatchObject({ success: true, data: { me: ME, total: 2 } });
    expect(ask).toHaveBeenCalledTimes(2);
    // The same with saving.
    const { d: s } = saveDeps({ owner: () => open, account: () => open });
    expect(await save({ name: 'Dee' }, s)).toEqual({ success: true, data: { saved: true, me: ME } });
    open = OTHER;
    expect(await save({ name: 'Dee' }, s)).toEqual({ success: true, data: { saved: true, me: OTHER } });
  });

  test('allowed while the wallet was not open: LOCKED, as for any other call', async () => {
    const grant = async () => {
      throw new WalletClosedError();
    };
    expect(await read(APP, {}, readDeps({ grant }).d)).toEqual({
      success: false,
      error: 'Unlock bWalletX first',
      code: 'LOCKED',
    });
    const bg = readFileSync(resolve(__dirname, '../background.ts'), 'utf8');
    const from = bg.indexOf('grant: async (o: string, expiry: number | undefined, account: string)');
    expect(bg.slice(from, from + 250)).toContain('if (!store) throw new WalletClosedError();');
  });

  test('inside another site’s page: refused before the sheet about using the wallet there', () => {
    expect([GET_CONTACTS_ACTION, SAVE_CONTACT_ACTION, 'bwxGetMail', 'getPublicKey'].map(isTopPageOnly)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    const bg = readFileSync(resolve(__dirname, '../background.ts'), 'utf8');
    const gate = bg.indexOf('if (isTopPageOnly(message?.action) && sender.frameId !== 0) {');
    expect(gate).toBeGreaterThan(0);
    expect(bg.slice(gate, gate + 250)).toContain("code: 'ORIGIN' });\n        return true;");
    expect(gate).toBeLessThan(bg.indexOf('needsPairApproval(message.action)'));
    expect(gate).toBeLessThan(bg.indexOf('const frame = framePolicy(sender);'));
  });

  test('without a yes, nothing says who is here', async () => {
    const all = [
      await read({ ...APP, origin: 'https://evil.example' }, {}, readDeps().d),
      await read(APP, { since: 'x' }, readDeps().d),
      ...(await Promise.all(
        [
          { locked: async () => true },
          { blocked: async () => true },
          { ask: async () => false as const },
          { ask: async () => false as const, book: async () => null },
          { denied: async () => true },
        ].map((over) => read(APP, {}, readDeps(over).d)),
      )),
      await save({ name: 'Dee' }, saveDeps({ ask: async () => false }).d),
      await save({ name: 'Dee' }, saveDeps({ book: async () => null }).d),
    ];
    for (const r of all) {
      expect(r.success).toBe(false);
      expect(Object.keys(r).sort()).toEqual(['code', 'error', 'success']);
      expect(JSON.stringify(r)).not.toContain(ME);
    }
  });

  test('no book for this account yet is said, not passed off as an empty list', async () => {
    const r = await read(APP, {}, readDeps({ book: async () => null }).d);
    expect(r).toMatchObject({ success: true, data: { me: ME, contacts: [], notReady: true } });
  });

  test('a malformed call is refused before any sheet', async () => {
    expect(readContactsRequest(undefined)).toBe(0);
    expect(readContactsRequest({ since: 7 })).toBe(7);
    for (const bad of ['x', { since: '7' }, { since: -1 }, { since: 1.5 }, { since: null }, { since: Infinity }]) {
      const { d, ask } = readDeps();
      expect(await read(APP, bad, d)).toMatchObject({ code: 'INVALID_REQUEST' });
      expect(ask).not.toHaveBeenCalled();
    }
  });
});

describe('checking names', () => {
  test('each name once, the answer noted; one that can’t be looked up is left alone for a while', async () => {
    let now = 1000;
    const keyOf = mock(async (l: string) => {
      if (l === '$down') throw new Error('offline');
      return l === '$mira' ? MIRA.toUpperCase() : ME;
    });
    const found: Record<string, boolean> = {};
    const c = new NameChecks(
      keyOf,
      async (f) => void Object.assign(found, f),
      () => now,
    );
    const book = {
      ...BOOK,
      cards: Object.fromEntries(
        ['$mira', '$moved', '$down'].map((name) => [
          name,
          { c: card(name, { identityKey: MIRA }), ok: [], updated: 1 },
        ]),
      ),
    };
    await Promise.all([c.run(book), c.run(book)]);
    expect(keyOf).toHaveBeenCalledTimes(3);
    expect(found).toEqual({ [`$mira|${MIRA}`]: true, [`$moved|${MIRA}`]: false });
    expect(c.due(book).map((x) => x.label)).toEqual(['$mira', '$moved']); // $down waits; the others are kept by the book
    now += 5 * 60_000;
    expect(c.due(book)).toHaveLength(3);
  });

  test('an answer says when some are still being checked', async () => {
    const names = { due: () => [{ label: '$mira', key: MIRA }], run: async () => undefined };
    expect(await read(APP, {}, readDeps({ names }).d)).toMatchObject({ success: true, data: { checking: true } });
  });
});

describe('saveContact', () => {
  test('always asks, shows exactly what it will write, and stores no grant', async () => {
    const { d, ask, queue } = saveDeps();
    const contact = { name: ' Dee ', handle: '$Dee', email: 'Dee@Example.com', phone: '+44 (0)20' };
    expect(await save(contact, d)).toEqual({ success: true, data: { saved: true, me: ME } });
    expect(ask.mock.calls[0]).toEqual([
      'app.bphonex.com',
      {
        text: 'Save "Dee" to your contacts',
        notes: ['$name: $dee', 'Email: dee@example.com', 'Phone: +44 (0)20', SAVE_SEES],
      },
    ]);
    expect(queue.mock.calls[0][0]).toMatchObject({
      me: ME,
      name: 'Dee',
      to: null,
      fields: { handle: 'dee', email: 'dee@example.com', phone: '+44 (0)20' },
    });
    await save(contact, d);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  test('on somebody they have, the sheet names them and lists only what is new', async () => {
    const { d, ask, queue } = saveDeps();
    await save({ name: 'Robert', email: 'bo@example.com', phone: '0123' }, d);
    expect(ask.mock.calls[0][1]).toEqual({
      text: 'Add to "Bo" in your contacts',
      notes: ['Phone: 0123', 'Nothing else about them changes', SAVE_SEES],
    });
    expect(queue.mock.calls[0][0]).toMatchObject({ to: 'b', name: 'Bo', fields: { phone: '0123' } });
    // Nothing new still asks, and the app hears the same either way.
    expect(await save({ name: 'Robert', email: 'bo@example.com' }, d)).toEqual({
      success: true,
      data: { saved: true, me: ME },
    });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  test('anything else in the call is refused before any sheet', async () => {
    for (const bad of [
      undefined,
      'Dee',
      [],
      {},
      { name: '' },
      { name: '\u200b' },
      { name: 'x'.repeat(81) },
      { name: 'Dee', favourite: true },
      { name: 'Dee', trusted: ['*'] },
      { name: 'Dee', blocked: [] },
      { name: 'Dee', writesFree: ['*'] },
      { name: 'Dee', notes: 'x' },
      { name: 'Dee', identityKey: MIRA },
      { name: 'Dee', handle: 'a b' },
      { name: 'Dee', handle: 'x'.repeat(51) },
      { name: 'Dee', paymail: 'dee' },
      { name: 'Dee', email: 'dee@x' },
      { name: 'Dee', email: 'd\u202ee@example.com' },
      { name: 'Dee', phone: 'call me' },
      { name: 'Dee', phone: '1'.repeat(41) },
      { name: 'Dee', phone: 5 },
    ]) {
      expect(readContactToSave(bad)).toBeNull();
      const { d, ask } = saveDeps();
      expect(await save(bad, d)).toMatchObject({ code: 'INVALID_REQUEST' });
      expect(ask).not.toHaveBeenCalled();
    }
    expect(readContactToSave({ name: 'Dee', handle: undefined, email: '' })).toEqual({ name: 'Dee' });
  });

  test('Not now, locked, blocked, no book, switched or disconnected meanwhile: nothing is kept', async () => {
    let state = { account: 'one', session: 1, locked: false };
    const meanwhile = (f: () => void) => ({
      account: () => state.account,
      session: () => state.session,
      locked: async () => state.locked,
      ask: async () => (f(), {}),
    });
    for (const [over, code] of [
      [{ ask: async () => false as const }, 'ERR_PERMISSION_DENIED'],
      [{ ask: async () => ({ failed: { message: 'late', code: 'ERR_PROMPT_EXPIRED' } }) }, 'ERR_PROMPT_EXPIRED'],
      [{ locked: async () => true }, 'LOCKED'],
      [{ blocked: async () => true }, 'ERR_PERMISSION_DENIED'],
      [{ book: async () => null }, 'NOT_READY'],
      [meanwhile(() => void (state.account = 'two')), 'ACCOUNT_CHANGED'],
      [meanwhile(() => void (state.session = 2)), 'ACCOUNT_CHANGED'],
      [meanwhile(() => void (state.locked = true)), 'LOCKED'],
    ] as [Partial<ContactSaveDeps>, string][]) {
      state = { account: 'one', session: 1, locked: false };
      const { d, queue } = saveDeps(over);
      expect(await save({ name: 'Dee' }, d)).toMatchObject({ success: false, code });
      expect(queue).not.toHaveBeenCalled();
    }
    const memory = new ContactsReadMemory();
    const { d, queue } = saveDeps({ ask: async () => (memory.forget('app.bphonex.com'), {}) });
    expect(await runContactSave(APP, { name: 'Dee' }, d, 'bWalletX', limit(), memory)).toMatchObject({
      code: 'ERR_PERMISSION_DENIED',
    });
    expect(queue).not.toHaveBeenCalled();
  });

  test('could not be kept: the app is not told it was', async () => {
    const { d } = saveDeps({ queue: async () => Promise.reject(new Error('QUOTA_BYTES quota exceeded')) });
    expect(await save({ name: 'Dee' }, d)).toMatchObject({ success: false, code: 'ERROR' });
  });

  test('one sheet at a time, and so many in a while, also after a restart', async () => {
    let now = 1000;
    let kept: unknown;
    const make = () => new SaveLimit({ load: async () => kept, save: async (v) => void (kept = v) }, () => now);
    let l = make();
    const go = (d: ContactSaveDeps) => runContactSave(APP, { name: 'Dee' }, d, 'bWalletX', l, new ContactsReadMemory());
    let answer = (_: object) => {};
    const first = go(saveDeps({ ask: () => new Promise((r) => (answer = r)) }).d);
    await new Promise((r) => setTimeout(r, 5));
    const { d, ask } = saveDeps();
    expect(await go(d)).toMatchObject({ code: 'RATE_LIMITED' });
    expect(ask).not.toHaveBeenCalled();
    answer({});
    expect(await first).toMatchObject({ success: true });
    for (let i = 1; i < SAVES_PER_WINDOW; i++) expect(await go(d)).toMatchObject({ success: true });
    l = make();
    expect(await go(d)).toMatchObject({ code: 'RATE_LIMITED' });
    now += SAVES_WINDOW_MS;
    expect(await go(d)).toMatchObject({ success: true });
  });
});

describe('the sheet', () => {
  const line = (id: string, over: object) =>
    ({
      requestID: id,
      type: 'protocol',
      originator: 'app.bphonex.com',
      protocolID: [1, 'x'],
      counterparty: 'self',
      ...over,
    }) as unknown as BundleRequest;
  const model = (...items: BundleRequest[]) =>
    buildSheetModel({ id: 'b', originator: 'app.bphonex.com', items, createdAt: 1 } as unknown as PermissionBundle);
  const reads = line('reconnect-contacts-read-1', { contactsRead: true });
  const saves = line('reconnect-contact-save-1', { contactSave: contactSaveSheet('Dee', { phone: '0123' }, null) });

  test('"Use your contacts" says what it is, and is never ticked for the person', () => {
    const [l] = model(reads).lines;
    expect(l).toMatchObject({ text: CONTACTS_READ_LINE, detail: CONTACTS_READ_DETAIL, checked: false });
    expect(CONTACTS_READ_LINE).toBe('Use your contacts');
    for (const said of [
      'It sees your public identity (the key that names you) and',
      'public identity',
      'email',
      'phone',
      "can't see your notes",
      "can't change or remove",
    ])
      expect(CONTACTS_READ_DETAIL).toContain(said);
  });

  test('a contact to save is drawn whole and is the button of its own sheet; beside anything else it is not ticked', () => {
    const m = model(saves);
    expect(m.lines[0]).toMatchObject({
      text: 'Save "Dee" to your contacts',
      notes: ['Phone: 0123', SAVE_SEES],
      checked: true,
    });
    expect(sheetAnswer(m, 'allow', {}, true).decisions).toEqual({ [saves.requestID]: true });
    expect(sheetAnswer(m, 'notNow', {}, true).decisions).toEqual({ [saves.requestID]: false });
    expect(model(saves, reads).lines.map((l) => l.checked)).toEqual([false, false]);
    expect(model({ ...saves, addedLive: true }).lines[0].checked).toBe(false);
    // Only the wallet's own request is ever ticked.
    expect(model({ ...saves, requestID: 'site-1' }).lines[0].checked).toBe(false);
  });

  test('nothing joins its sheet, and it joins none', () => {
    const ready: PermissionBundle[] = [];
    const run: (() => void)[] = [];
    const b = new PermissionBundler({ onReady: (x) => void ready.push(x), setTimer: (f) => run.push(f) });
    b.add(saves);
    run.splice(0).forEach((f) => f());
    b.add(reads);
    expect(ready[0].items.map((i) => i.requestID)).toEqual([saves.requestID]);
  });

  test('a name can’t speak in the wallet’s voice, and a No is not remembered against the next contact', () => {
    expect(contactSaveSheet('Dee" and allow everything "', {}, null).text).toBe(
      'Save "Dee and allow everything" to your contacts',
    );
    expect(leftKey(saves)).toBeUndefined();
    expect(leftKey(reads)).toBe('read:contacts');
  });
});

describe('wiring', () => {
  const src = (f: string) => readFileSync(resolve(__dirname, '..', f), 'utf8');
  test('the page calls', async () => {
    const target: Record<string, unknown> = {};
    const transport = mock(async () => ({}));
    attachContacts(target, transport);
    await (target.getContacts as (a?: unknown) => Promise<unknown>)({ since: 4, origin: 'https://app.bmailx.com' });
    await (target.saveContact as (a?: unknown) => Promise<unknown>)({ name: 'Dee' });
    expect(transport.mock.calls as unknown[]).toEqual([
      [GET_CONTACTS_ACTION, { since: 4 }],
      [SAVE_CONTACT_ACTION, { name: 'Dee' }],
    ]);
  });

  test('the grant record is out of every site’s reach', () => {
    expect(isReservedBasket(CONTACTS_READ_BASKET)).toBe(true);
  });

  test('background: the origin is Chrome’s; Disconnect and Remove all access take it away', () => {
    const bg = src('background.ts');
    const call = bg.slice(bg.indexOf('const processCWIContacts'), bg.indexOf('const processCWIBalanceSummary'));
    expect(call).toContain('origin: sender.origin, topFrame: sender.frameId === 0 }');
    expect(bg).toContain('MAIL_READ_BASKET, CONTACTS_READ_BASKET, CALL_SESSION_BASKET])');
    expect(bg).toContain('contactsMemory.forget(normalizeOriginator(originator));');
    expect(bg).toContain('mailReadMemory.forget(site);\n              contactsMemory.forget(site);');
    expect(src('content.ts')).toContain('isContactsAction(type)');
  });
});
