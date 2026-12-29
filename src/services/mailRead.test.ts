import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  GET_MAIL_ACTION,
  MAIL_LETTERS_MAX,
  MAIL_READ_BASKET,
  MAIL_READ_DETAIL,
  MAIL_READ_LINE,
  MAIL_SKIP_MAX,
  MailReadMemory,
  isGetMailAction,
  isMailReadOrigin,
  isMailReadRequestId,
  listMailbox,
  mailPage,
  readMailRequest,
  runMailRead,
  type MailReadDeps,
  type MailSources,
} from './mailRead';
import { buildSheetModel, type PermissionBundle } from './permissionBundle';
import { isReservedBasket } from './reservedBaskets';
import { isReservedProtocol } from './reservedProtocols';
import { attachGetMail } from '../mailReadPage';
import type { Envelope } from '../mobile/bmail/envelope';

const ME = `02${'a'.repeat(64)}`;
const SENDER = `03${'b'.repeat(64)}`;
const id = (n: number) => n.toString(16).padStart(32, '0');
const env = (n: number, over: Partial<Envelope> = {}): Envelope => ({
  t: 'bmail',
  v: 1,
  id: id(n),
  from: SENDER,
  to: ME,
  at: n,
  sealed: 'c2VhbGVk',
  ...over,
});
const sources = (envs: Envelope[], over: Partial<MailSources> = {}): MailSources => ({
  me: async () => ME,
  list: async () => envs,
  stamp: async () => ({ sats: 1200 }),
  blocked: async () => new Set<string>(),
  open: async (e) => ({ subject: `Subject ${e.at}`, body: `Body ${e.at}` }),
  ...over,
});
const APP = { originator: 'app.bmailx.com', origin: 'https://app.bmailx.com', topFrame: true };
const deps = (over: Partial<MailReadDeps> = {}, src = sources([env(1), env(2)])) => {
  let granted = false;
  const ask = mock(async () => ({ expiry: 5 }) as const);
  const d: MailReadDeps = {
    locked: async () => false,
    account: () => 'one',
    owner: () => ME,
    blocked: async () => false,
    granted: async () => granted,
    grant: async () => {
      granted = true;
    },
    denied: async () => false,
    noteDenied: async () => undefined,
    ask,
    sources: async () => src,
    ...over,
  };
  return { d, ask };
};
const run = (
  from: typeof APP | { originator?: string; origin?: string; topFrame: boolean },
  params: unknown,
  d: MailReadDeps,
) => runMailRead(from, params, d, 'bWalletX', new MailReadMemory());

describe('who may ask', () => {
  test('bMailX over https in its own page, and nobody else: no sheet, no read', async () => {
    for (const from of [
      { ...APP, origin: 'http://app.bmailx.com' },
      { ...APP, origin: 'https://bmailx.com' },
      { ...APP, origin: 'https://app.bmailx.com.evil.example' },
      { ...APP, origin: 'https://evil.example' },
      { ...APP, origin: 'null' },
      { ...APP, origin: undefined },
      { ...APP, topFrame: false },
      { ...APP, originator: undefined },
    ]) {
      const src = mock(async () => sources([]));
      const { d, ask } = deps({ sources: src });
      expect(await run(from, {}, d)).toMatchObject({ success: false, code: 'ORIGIN' });
      expect(ask).not.toHaveBeenCalled();
      expect(src).not.toHaveBeenCalled();
    }
    expect(isMailReadOrigin(['https://app.bmailx.com'])).toBe(false);
  });

  test('asks once, then answers; locked, refused and blocked read nothing', async () => {
    const memory = new MailReadMemory();
    const { d, ask } = deps();
    const a = await runMailRead(APP, {}, d, 'bWalletX', memory);
    await runMailRead(APP, {}, d, 'bWalletX', memory);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(a).toMatchObject({ success: true, data: { me: ME, total: 2 } });

    const never = mock(async () => sources([]));
    for (const [over, code] of [
      [{ locked: async () => true }, 'LOCKED'],
      [{ blocked: async () => true }, 'ERR_PERMISSION_DENIED'],
      [{ ask: async () => false as const }, 'ERR_PERMISSION_DENIED'],
    ] as [Partial<MailReadDeps>, string][])
      expect(await run(APP, {}, deps({ ...over, sources: never }).d)).toMatchObject({ success: false, code });
    expect(never).not.toHaveBeenCalled();
  });

  test('an account switch while the letters are read answers nothing of either account', async () => {
    let account = 'one';
    const src = sources([env(1)], {
      open: async () => {
        account = 'two';
        return { subject: 's', body: 'b' };
      },
    });
    const r = await run(APP, {}, deps({ account: () => account }, src).d);
    expect(r).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
  });
});

describe('the letters', () => {
  const page = async (src: MailSources, skip: string[] = []) => mailPage(await listMailbox(src), skip, src);
  const stamped = (n: number, txid: string, over: Partial<Envelope> = {}) =>
    env(n, { postage: { txid, outputIndex: 0 } as never, ...over });

  test('newest first, each once; one that will not open is still listed', async () => {
    const box = await page(
      sources([env(1), stamped(2, 'aa'), env(3), env(2)], {
        open: async (e) => {
          if (e.at === 1) throw new Error('bad');
          return { subject: 'S', body: 'B', ...(e.at === 3 ? { note: { a: 1 } } : {}) };
        },
      }),
    );
    expect(box.letters.map((l) => l.at)).toEqual([3, 2, 1]);
    expect(box.total).toBe(3);
    expect(box.letters[0]).toMatchObject({ more: true, stampClaimedSats: 0 });
    expect(box.letters[1]).toEqual({
      id: id(2),
      from: SENDER,
      at: 2,
      subject: 'S',
      body: 'B',
      stampClaimedSats: 1200,
    });
    expect(box.letters[2]).toMatchObject({ unreadable: true, subject: '', body: '' });
  });

  test('a stamp is a claim until the wallet took it in for this letter; one payment counts for one letter', async () => {
    const envs = [stamped(1, 'aa'), stamped(2, 'aa'), stamped(3, 'bb'), stamped(4, 'cc')];
    const box = await page(
      sources(envs, {
        stamp: async (e) => (e.at === 3 ? { sats: 700, received: true } : e.at === 4 ? { sats: 0 } : { sats: 500 }),
      }),
    );
    const said = Object.fromEntries(box.letters.map((l) => [l.at, [l.stampClaimedSats, l.stampReceived]]));
    // 1 came to the server first; 2 shows the same payment again; 4 is one the wallet knows paid for something else.
    expect(said).toEqual({ 1: [500, undefined], 2: [0, undefined], 3: [700, true], 4: [0, undefined] });
    // The wallet's own record wins over who came first.
    const later = await page(
      sources(envs.slice(0, 2), { stamp: async (e) => (e.at === 2 ? { sats: 500, received: true } : { sats: 0 }) }),
    );
    expect(later.letters.map((l) => l.stampClaimedSats)).toEqual([500, 0]);
  });

  test('blocked senders are left out and not opened; not knowing them is said', async () => {
    const open = mock(async () => ({ subject: 'S', body: 'B' }));
    const envs = [env(1), env(2, { from: `03${'c'.repeat(64)}` })];
    const box = await page(sources(envs, { open, blocked: async () => new Set([SENDER]) }));
    expect(box).toMatchObject({ total: 1, letters: [{ at: 2 }] });
    expect(box.blockedUnknown).toBeUndefined();
    expect(open).toHaveBeenCalledTimes(1);
    expect(await page(sources(envs, { blocked: async () => null }))).toMatchObject({ total: 2, blockedUnknown: true });
  });

  test('only the letters of the page are opened and have their stamp looked at; what the app has is not', async () => {
    const open = mock(async () => ({ subject: '', body: '' }));
    const stamp = mock(async () => ({ sats: 1 }));
    const envs = Array.from({ length: 450 }, (_, i) => stamped(i + 1, `t${i}`));
    const src = sources(envs, { open, stamp });
    const box = await listMailbox(src);
    expect(open).not.toHaveBeenCalled();
    await mailPage(box, [id(450), id(449)], src);
    expect(open).toHaveBeenCalledTimes(MAIL_LETTERS_MAX);
    expect(stamp).toHaveBeenCalledTimes(MAIL_LETTERS_MAX);
    expect(open).not.toHaveBeenCalledWith(envs[449]);
    await mailPage(box, [], src);
    expect(open).toHaveBeenCalledTimes(MAIL_LETTERS_MAX + 2); // the two skipped before; the rest are kept
  });

  test('locked while the letters are opened: the call fails, and nothing "unreadable" is kept', async () => {
    let closed = false;
    let lock = false;
    const src = sources([env(1), env(2)], {
      open: async () => {
        if (lock) closed = true;
        if (closed) throw new Error('Wallet is locked');
        return { subject: 'S', body: 'B' };
      },
    });
    let session = 0;
    const { d } = deps({ locked: async () => closed, session: () => session }, src);
    const memory = new MailReadMemory();
    lock = true;
    expect(await runMailRead(APP, {}, d, 'bWalletX', memory)).toMatchObject({ success: false, code: 'LOCKED' });
    lock = closed = false;
    session++;
    const r = await runMailRead(APP, {}, d, 'bWalletX', memory);
    expect(r).toMatchObject({ success: true, data: { letters: [{ body: 'B' }, { body: 'B' }] } });
    expect(JSON.stringify(r)).not.toContain('unreadable');
  });

  test('another account’s letters are never the answer, even when it is switched back in time', async () => {
    const other = `02${'d'.repeat(64)}`;
    const r = await run(APP, {}, deps({}, sources([env(1)], { me: async () => other })).d);
    expect(r).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
  });

  test('nothing but the listed fields leaves the wallet: no envelope, payment or attached part', async () => {
    const src = sources([env(2, { postage: { txid: 'aa', outputIndex: 0, beef: 'ff' } as never })], {
      open: async () => ({ subject: 'S', body: 'B', offer: { secret: 'words' } }),
    });
    const r = await run(APP, {}, deps({}, src).d);
    const text = JSON.stringify(r);
    for (const w of ['beef', 'sealed', 'secret', 'postage']) expect(text).not.toContain(w);
  });

  test('page by page: at most 200, skipping what the app has, and the box is read once for the lot', async () => {
    const list = mock(async () => Array.from({ length: 450 }, (_, i) => env(i + 1)));
    const { d } = deps({}, sources([], { list }));
    const memory = new MailReadMemory();
    const have: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await runMailRead(APP, { skip: have }, d, 'bWalletX', memory);
      if (!r.success) throw new Error(r.error);
      expect(r.data.total).toBe(450);
      expect(r.data.letters.length).toBe(i < 2 ? MAIL_LETTERS_MAX : 50);
      have.push(...r.data.letters.map((l) => l.id));
    }
    expect(new Set(have).size).toBe(450);
    expect(list).toHaveBeenCalledTimes(1);
  });

  test('a page of long letters is cut by size, never to nothing', async () => {
    const long = sources([env(1), env(2), env(3)], { open: async () => ({ subject: '', body: 'x'.repeat(600_000) }) });
    const box = await page(long);
    expect(box.letters.length).toBe(1);
    expect(box.total).toBe(3);
  });

  test('a malformed call is refused before any sheet', async () => {
    expect(readMailRequest(undefined)).toEqual([]);
    expect(readMailRequest({ skip: undefined })).toEqual([]);
    for (const bad of [
      'x',
      { skip: 'a' },
      { skip: [1] },
      { skip: ['zz'] },
      { skip: Array(MAIL_SKIP_MAX + 1).fill(id(1)) },
    ])
      expect(readMailRequest(bad)).toBeNull();
    const { d, ask } = deps();
    expect(await run(APP, { skip: 'all' }, d)).toMatchObject({ success: false, code: 'INVALID_REQUEST' });
    expect(ask).not.toHaveBeenCalled();
  });
});

describe('wiring', () => {
  const src = (f: string) => readFileSync(resolve(__dirname, '..', f), 'utf8');
  test('the page call sends only skip', async () => {
    const target: Record<string, unknown> = {};
    const transport = mock(async () => ({}));
    attachGetMail(target, transport);
    await (target.getMail as (a?: unknown) => Promise<unknown>)({ skip: [id(1)], origin: 'https://app.bmailx.com' });
    expect(transport).toHaveBeenCalledWith(GET_MAIL_ACTION, { skip: [id(1)] });
    expect(isGetMailAction(GET_MAIL_ACTION)).toBe(true);
    expect(isMailReadRequestId('reconnect-mail-read-1')).toBe(true);
  });

  test('its line says what it is, and is never ticked for the person', () => {
    const request = {
      requestID: 'reconnect-mail-read-1',
      type: 'protocol',
      originator: 'app.bmailx.com',
      protocolID: [1, 'mail read'],
      counterparty: 'self',
      mailRead: true,
    };
    const model = buildSheetModel({
      id: 'b',
      originator: 'app.bmailx.com',
      items: [request],
      createdAt: 1,
    } as unknown as PermissionBundle);
    expect(model.lines).toHaveLength(1);
    expect(MAIL_READ_DETAIL).toContain('your public identity');
    expect(model.lines[0]).toMatchObject({ text: MAIL_READ_LINE, detail: MAIL_READ_DETAIL, checked: false });
  });

  test('the mail keys and the grant record stay out of every site’s reach', () => {
    expect(isReservedProtocol([2, 'bmail'])).toBe(true);
    expect(isReservedBasket(MAIL_READ_BASKET)).toBe(true);
  });

  test('background: the origin is Chrome’s, and Disconnect takes the grant and the kept letters away', () => {
    const bg = src('background.ts');
    expect(bg).toContain('origin: sender.origin, topFrame: sender.frameId === 0 }');
    expect(bg).toContain('COLLECTIBLE_PROOF_BASKET, MAIL_READ_BASKET, CONTACTS_READ_BASKET, CALL_SESSION_BASKET])');
    expect(bg).toContain('mailReadMemory.forget(normalizeOriginator(originator));');
    // Remove all access, too.
    expect(bg).toContain('ordinalsBasketMemory.forget(site);\n              mailReadMemory.forget(site);');
    expect(bg).toContain('session: () => lockGeneration,');
    expect(src('content.ts')).toContain('isGetMailAction(type)');
    // Read only: the reader never clears a letter or takes a stamp in.
    const deps = bg.slice(bg.indexOf('const mailReadDeps'), bg.indexOf('/** Disconnect: the site'));
    expect(deps).not.toMatch(/syncMail|fetchMail|\.ack\(|acknowledgeMessage|internalizeAction/);
  });
});
