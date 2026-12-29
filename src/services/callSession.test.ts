import { describe, expect, mock, spyOn, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { attachCallSession } from '../callSessionPage';
import { callLabel } from './callLabel';
import { CALL_NAMES_KEY, callNameIn, keepCallName } from './callName';
import {
  CALL_APPS_END_HERE,
  CALL_APPS_PATH,
  CALL_APP_SIGN_KEY_ID,
  CALL_APP_SIGN_PROTOCOL,
  CALL_SESSION_BASKET,
  CALL_SESSION_DETAIL,
  CALL_SESSION_LINE,
  CALL_SESSION_MS,
  CallSessionMemory,
  CallSessions,
  GET_CALL_SESSION_ACTION,
  callAppRows,
  endCallsHere,
  endCodeHash,
  openMessage,
  pageKeyHash,
  readCallSessionRequest,
  runCallSession,
  thisDeviceName,
  type CallSession,
  type CallSessionDeps,
  type OpenAsk,
  type OpenBody,
} from './callSession';
import { isTopPageOnly } from './frameAccess';
import { leftKey } from './leftUnticked';
import { buildSheetModel, type PermissionBundle } from './permissionBundle';
import { isReservedBasket } from './reservedBaskets';
import { isReservedProtocol } from './reservedProtocols';

/** The server's worked example (bit-sign wallet-call-apps-vectors.json): public parts only. */
const EXAMPLE = {
  key: {
    kty: 'EC',
    crv: 'P-256',
    x: 'YIGCe5xGVkmk3VxrXhYrmPW46zRu39OZSRqvA9olRKA',
    y: 'Aghg-9GB2PQ9t4kYl4J3IhwQqMHaNOV7eJ5Zvo0MOoM',
  } as const,
  keyHash: '709105bef0bebfb108b733c0b47673022f20e78c95f34643c202dd8df4f9676d',
  endCode: 'ab12'.repeat(16),
  message:
    'bwallet-call-apps|v1|open|identityKey=02796e95c1367e60a50f61dd90bca27030b69340a2069cd5c52462cfda986dec27|pageKey=709105bef0bebfb108b733c0b47673022f20e78c95f34643c202dd8df4f9676d|app=https://app.bphonex.com|host=www.bchatx.com|scope=calls|via=extension|claimedOrigin=https://app.bphonex.com|incoming=yes|fresh=no|name=%24zo%C3%AB%7C1|device=0123456789abcdef0123456789abcdef|deviceName=Chrome%20on%20Mac|endHash=e13afe31f1a441bea7a7c3d67cb29ccc78fda4f7a4e10fd55a6817c48f88819e|expires=1798560000000|nonce=11111111111111111111111111111111|timestamp=1798556400000',
  signature:
    '3044022034fd36963f614128e72c866e33d671e75955d074930f566c2d09cd83dd70ab9e022017ad0fb95b20822aebf8cd9440c6ee0fec8c3741ba238decc0a9fbc8ca06463b',
};
const KEY = EXAMPLE.key;
const APP = 'https://app.bphonex.com';
const ME = `02${'a'.repeat(64)}`;
const OTHER = `03${'b'.repeat(64)}`;

const freshKey = async () => {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { x, y } = await crypto.subtle.exportKey('jwk', k.publicKey);
  return { kty: 'EC', crv: 'P-256', x: x!, y: y! } as const;
};

/** The calls server's rules for sessions, as far as the wallet can see them. */
const server = () => {
  type S = {
    id: string;
    me: string;
    device: string;
    page: string;
    end: string;
    ended?: string;
    call?: boolean;
    settled?: true;
  };
  const s = {
    list: [] as S[],
    seen: [] as { path: string; body: Record<string, unknown> }[],
    down: false,
    clock: 0,
    refuse: null as { status: number; data: unknown } | null,
    before: async () => undefined as void,
  };
  const post = async (path: string, body: unknown) => {
    const b = body as OpenBody & { end_code: string; reason: string };
    s.seen.push({ path, body: b as unknown as Record<string, unknown> });
    if (s.down) throw new TypeError('Failed to fetch');
    if (path === `${CALL_APPS_PATH}/end`) {
      const hash = await endCodeHash(b.end_code);
      const x = s.list.find((l) => l.end === hash);
      if (!x || (x.ended && !x.call)) return { status: 401, data: { code: 'UNAUTHORIZED', error: 'no' } };
      x.ended ??= b.reason;
      if (b.reason === 'ended' || b.reason === 'disconnected') x.call = false;
      return { status: 200, data: { ended: 1, calls: x.call ? [{ session: x.id, id: 'c', status: 'active' }] : [] } };
    }
    await s.before();
    if (s.refuse) return s.refuse;
    if (s.clock && Math.abs(b.timestamp - s.clock) > 120_000)
      return { status: 401, data: { code: 'CLOCK', now: s.clock, error: 'clock' } };
    const page = await pageKeyHash(b.key);
    const open = s.list.find((l) => !l.ended && l.me === b.identity_key && l.device === b.device);
    const same = open?.page === page ? open : undefined;
    if (open && !same) open.ended = 'replaced';
    // A person's End is told every time, on a renewal too, until an open says `fresh`.
    const mine = s.list.filter((l) => l.me === b.identity_key && l.device === b.device);
    if (b.fresh) mine.forEach((l) => (l.settled = true));
    const said = mine.findLast((l) => !l.settled && (l.ended === 'ended' || l.ended === 'disconnected'));
    const previous = b.fresh ? null : (said?.ended ?? (same ? null : (mine.at(-1)?.ended ?? null)));
    const x = same ?? { id: `s${s.list.length}`, me: b.identity_key, device: b.device, page, end: '' };
    x.end = b.end_hash;
    if (!same) s.list.push(x);
    const data = { session: x.id, me: x.me, name: b.name, expires_at: new Date(b.expires).toISOString() };
    return { status: 201, data: { ...data, api: 'https://www.bchatx.com/x', renewed: !!same, previous } };
  };
  return Object.assign(s, { post });
};

const rig = (over: { now?: () => number } = {}) => {
  let kept: CallSession[] = [];
  const srv = server();
  const sessions = new CallSessions({
    load: async () => structuredClone(kept),
    save: async (v) => void (kept = structuredClone(v)),
    post: srv.post,
    ...over,
  });
  const ask = (o: Partial<OpenAsk> = {}) =>
    sessions.open({
      me: ME,
      app: APP,
      key: KEY,
      name: '$zoe',
      device: 'd'.repeat(32),
      deviceName: 'Chrome on Mac',
      sign: async () => 'ab',
      fresh: false,
      current: () => true,
      ...o,
    });
  return { srv, sessions, ask, kept: () => kept };
};

describe('the hand-over', () => {
  test('is the server’s own worked example, word for word, and its signature is good', async () => {
    expect(await pageKeyHash(KEY)).toBe(EXAMPLE.keyHash);
    const body: OpenBody = {
      identity_key: '02796e95c1367e60a50f61dd90bca27030b69340a2069cd5c52462cfda986dec27',
      key: KEY,
      app: APP,
      via: 'extension',
      claimed_origin: APP,
      incoming: true,
      fresh: false,
      name: '$zoë|1',
      device: '0123456789abcdef0123456789abcdef',
      device_name: 'Chrome on Mac',
      end_hash: await endCodeHash(EXAMPLE.endCode),
      expires: 1798560000000,
      nonce: '1'.repeat(32),
      timestamp: 1798556400000,
    };
    expect(openMessage(body, EXAMPLE.keyHash)).toBe(EXAMPLE.message);
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(EXAMPLE.message, 'utf8'),
      signature: Utils.toArray(EXAMPLE.signature, 'hex'),
      protocolID: CALL_APP_SIGN_PROTOCOL,
      keyID: CALL_APP_SIGN_KEY_ID,
      counterparty: body.identity_key,
    });
    expect(valid).toBe(true);
  });
  test('is signed by this wallet over exactly what is sent, for an hour, and the end code never leaves as itself', async () => {
    const wallet = new ProtoWallet(PrivateKey.fromRandom());
    const me = (await wallet.getPublicKey({ identityKey: true })).publicKey;
    const { srv, ask, kept } = rig();
    const sign = async (m: string) =>
      Utils.toHex(
        (
          await wallet.createSignature({
            data: Utils.toArray(m, 'utf8'),
            protocolID: CALL_APP_SIGN_PROTOCOL,
            keyID: CALL_APP_SIGN_KEY_ID,
            counterparty: 'anyone',
          })
        ).signature,
      );
    expect(await ask({ me, sign })).toMatchObject({ ok: true });
    const { signature, ...body } = srv.seen[0].body as unknown as OpenBody & { signature: string };
    expect(body.expires - body.timestamp).toBe(CALL_SESSION_MS);
    expect(JSON.stringify(srv.seen)).not.toContain(kept()[0].code);
    expect(body.end_hash).toBe(await endCodeHash(kept()[0].code));
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(openMessage(body, await pageKeyHash(KEY)), 'utf8'),
      signature: Utils.toArray(signature, 'hex'),
      protocolID: CALL_APP_SIGN_PROTOCOL,
      keyID: CALL_APP_SIGN_KEY_ID,
      counterparty: me,
    });
    expect(valid).toBe(true);
  });
  test('its protocol and its grant are out of every site’s reach', () => {
    expect(isReservedProtocol(CALL_APP_SIGN_PROTOCOL)).toBe(true);
    expect(isReservedBasket(CALL_SESSION_BASKET)).toBe(true);
  });
});

describe('opening', () => {
  test('again with the same key: the same session, one record, and only the newest end code', async () => {
    const { srv, ask, kept } = rig();
    const a = await ask();
    const [first] = kept();
    const b = await ask();
    expect(a.ok && b.ok && a.opened.session === b.opened.session).toBe(true);
    expect(kept()).toHaveLength(1);
    expect(kept()[0].code).not.toBe(first.code);
    expect(srv.list).toHaveLength(1);
  });
  test('two at once are asked one after the other', async () => {
    const { srv, ask, kept } = rig();
    await Promise.all([ask(), ask()]);
    expect(kept()).toHaveLength(1);
    expect(srv.list[0].end).toBe(await endCodeHash(kept()[0].code));
  });
  test('this computer’s clock is wrong: once more, by the server’s', async () => {
    const { srv, ask } = rig({ now: () => 1_000 });
    srv.clock = 1_900_000_000_000;
    expect(await ask()).toMatchObject({ ok: true });
    expect(srv.seen.map((s) => s.body.timestamp)).toEqual([1_000, srv.clock]);
    expect(srv.seen[0].body.nonce).not.toBe(srv.seen[1].body.nonce);
  });
  test('the server’s refusals: two are passed on, the rest are ERROR; nothing is left behind', async () => {
    const { srv, ask, kept } = rig();
    for (const [status, code, want] of [
      [409, 'TOO_MANY_SESSIONS', 'TOO_MANY_SESSIONS'],
      [404, undefined, 'NOT_READY'],
      [400, 'INVALID_REQUEST', 'ERROR'],
      [401, 'BAD_SIGNATURE', 'ERROR'],
    ] as const) {
      srv.refuse = { status, data: { code, error: 'words' } };
      expect(await ask()).toMatchObject({ ok: false, code: want });
      expect(kept()).toEqual([]);
    }
    srv.refuse = { status: 503, data: { code: 'NOT_READY', error: 'words' } };
    expect(await ask()).toMatchObject({ ok: false, code: 'NOT_READY', error: 'words' });
  });
  test('the answer is lost: what may have been opened can still be ended', async () => {
    const { srv, sessions, ask, kept } = rig();
    const real = srv.post;
    srv.down = true;
    expect(await ask()).toMatchObject({ ok: false, code: 'ERROR' });
    srv.down = false;
    expect(kept()).toHaveLength(1);
    await sessions.end(() => true, 'disconnected');
    expect(srv.seen.at(-1)!.path).toBe(`${CALL_APPS_PATH}/end`);
    expect(kept()).toEqual([]);
    expect(real).toBe(srv.post);
  });
  test('ended on another device: it isn’t quietly started again', async () => {
    const { srv, ask, kept } = rig();
    await ask();
    srv.list[0].ended = 'ended';
    expect(await ask()).toMatchObject({ ok: false, code: 'ERR_PERMISSION_DENIED', endedElsewhere: true });
    expect(srv.list.every((s) => s.ended)).toBe(true);
    expect(kept()).toEqual([]);
    expect(await ask()).toMatchObject({ ok: false });
    expect(await ask({ fresh: true })).toMatchObject({ ok: true });
    expect(await ask()).toMatchObject({ ok: true });
  });
  test('…also when the page brings a new key, or a lock made this wallet forget its last one', async () => {
    for (const reason of ['ended', 'disconnected']) {
      const { srv, sessions, ask, kept } = rig();
      await ask();
      srv.list[0].ended = reason;
      await sessions.end(() => true, 'locked');
      expect(kept()).toEqual([]);
      expect(await ask({ key: await freshKey() })).toMatchObject({ ok: false, endedElsewhere: true });
    }
    // A lock, a switch or the hour running out is nobody’s wish to stop it.
    for (const reason of ['locked', 'switched', 'replaced', 'expired']) {
      const { srv, ask } = rig();
      await ask();
      srv.list[0].ended = reason;
      expect(await ask({ key: await freshKey() })).toMatchObject({ ok: true });
    }
  });
  test('another page key in this browser takes the place of the old one', async () => {
    const { srv, ask, kept } = rig();
    await ask();
    expect(await ask({ key: await freshKey() })).toMatchObject({ ok: true });
    expect(srv.list.map((s) => s.ended)).toEqual(['replaced', undefined]);
    expect(kept()).toHaveLength(1);
  });
});

describe('ending', () => {
  test('a lock ends it and lets the call go on; End then hangs up', async () => {
    const { srv, sessions, ask, kept } = rig();
    await ask();
    srv.list[0].call = true;
    await sessions.end(() => true, 'locked');
    expect(srv.list[0]).toMatchObject({ ended: 'locked', call: true });
    const [running] = await sessions.running();
    expect(running.app).toBe(APP);
    expect(running.id).not.toBe(kept()[0].code);
    await sessions.look();
    expect(await sessions.running()).toHaveLength(1);
    await sessions.hangUp(running.id);
    expect(srv.list[0].call).toBe(false);
    expect(await sessions.running()).toEqual([]);
    expect(kept()).toEqual([]);
  });
  test('a call that is over by itself is no longer shown', async () => {
    const { srv, sessions, ask } = rig();
    await ask();
    srv.list[0].call = true;
    await sessions.end(() => true, 'switched');
    srv.list[0].call = false;
    await sessions.tick(OTHER);
    expect(await sessions.running()).toEqual([]);
  });
  test('no connection: kept, sent later, and a lock never softens a Disconnect', async () => {
    const { srv, sessions, ask, kept } = rig();
    await ask();
    srv.list[0].call = true;
    srv.down = true;
    await sessions.end(() => true, 'disconnected');
    await sessions.end(() => true, 'locked');
    expect(kept()[0].ending).toEqual({ reason: 'disconnected' });
    srv.down = false;
    await sessions.tick(null);
    expect(srv.list[0]).toMatchObject({ ended: 'disconnected', call: false });
    expect(kept()).toEqual([]);
  });
  test('locked while it was being opened: it is ended as soon as the server has it', async () => {
    const { srv, sessions, ask, kept } = rig();
    srv.before = async () => void (await sessions.end(() => true, 'locked'));
    expect(await ask()).toMatchObject({ ok: false, code: 'ACCOUNT_CHANGED' });
    expect(srv.list[0].ended).toBe('locked');
    expect(kept()).toEqual([]);
  });
  test('the half-minute look: other accounts’ and a locked wallet’s end, the open one’s stay', async () => {
    const { srv, sessions, ask } = rig();
    await ask();
    await ask({ me: OTHER });
    await sessions.tick(ME);
    expect(srv.list.map((s) => s.ended)).toEqual([undefined, 'switched']);
    await sessions.tick(null);
    expect(srv.list.map((s) => s.ended)).toEqual(['locked', 'switched']);
  });
  test('its leave is gone: it ends and hangs up, whatever took the leave away', async () => {
    const { srv, sessions, ask, kept } = rig();
    await ask();
    await ask({ me: OTHER });
    srv.list[0].call = true;
    await sessions.endWithoutLeave(ME, async () => true);
    expect(srv.list[0].ended).toBeUndefined();
    await sessions.tick(ME, async () => false);
    expect(srv.list[0]).toMatchObject({ ended: 'disconnected', call: false });
    expect(srv.list[1].ended).toBe('switched');
    expect(kept()).toEqual([]);
  });
  test('its hour is over: forgotten, unless a call goes on; and nothing is kept for ever', async () => {
    let now = 1_800_000_000_000;
    const { srv, sessions, ask, kept } = rig({ now: () => now });
    await ask();
    srv.list[0].call = true;
    now += CALL_SESSION_MS + 1;
    await sessions.tick(ME);
    expect(await sessions.running()).toHaveLength(1);
    srv.down = true;
    now += 5 * 60 * 60_000;
    await sessions.tick(ME);
    expect(kept()).toEqual([]);
  });
});

const FROM = { originator: 'app.bphonex.com', origin: APP, topFrame: true };
const deps = (over: Partial<CallSessionDeps> = {}) => {
  let granted = false;
  const r = rig();
  const ask = mock(async () => ({ expiry: 5 }) as const);
  const revoke = mock(async () => void (granted = false));
  const d: CallSessionDeps = {
    locked: async () => false,
    account: () => 'one',
    session: () => 1,
    blocked: async () => false,
    granted: async () => granted,
    grant: async () => void (granted = true),
    denied: async () => false,
    noteDenied: async () => undefined,
    ask,
    owner: () => ME,
    revoke,
    sessions: r.sessions,
    who: async () => ({
      me: ME,
      name: '',
      device: 'd'.repeat(32),
      deviceName: 'Chrome on Mac',
      sign: async () => 'ab',
    }),
    ...over,
  };
  const run = (params: unknown = { key: KEY, me: ME }, from: Parameters<typeof runCallSession>[0] = FROM) =>
    runCallSession(from, params, d, 'bWalletX', new CallSessionMemory());
  return { ...r, d, ask, revoke, run };
};

describe('window.CWI.getCallSession', () => {
  test('bPhoneX over https in its own page, and nobody else: no sheet, nothing sent', async () => {
    for (const from of [
      { ...FROM, origin: 'http://app.bphonex.com' },
      { ...FROM, origin: 'https://bphonex.com' },
      { ...FROM, origin: 'https://app.bmailx.com' },
      { ...FROM, origin: 'https://app.bphonex.com.evil.example' },
      { ...FROM, origin: undefined },
      { ...FROM, topFrame: false },
      { ...FROM, originator: undefined },
    ]) {
      const { run, ask, srv } = deps();
      expect(await run({ key: KEY, me: ME }, from)).toMatchObject({ success: false, code: 'ORIGIN' });
      expect(ask).not.toHaveBeenCalled();
      expect(srv.seen).toEqual([]);
    }
    expect(isTopPageOnly(GET_CALL_SESSION_ACTION)).toBe(true);
  });
  test('only the public half of a P-256 key', async () => {
    const { run, ask } = deps();
    for (const bad of [
      null,
      {},
      { key: { ...KEY, d: 'secret' }, me: ME },
      { key: { ...KEY, ext: true }, me: ME },
      { key: { ...KEY, crv: 'P-384' }, me: ME },
      { key: { ...KEY, x: 'short' }, me: ME },
      { key: KEY, me: ME, minutes: 600 },
    ])
      expect(await run(bad)).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(ask).not.toHaveBeenCalled();
    expect(readCallSessionRequest({ key: { ...KEY }, me: ME })).toEqual({ key: KEY, me: ME });
  });
  test('the page names the account its key is for: missing or malformed is refused', async () => {
    const { run, ask, srv } = deps();
    for (const me of [undefined, '', 'x', null, ME.slice(2), `04${ME.slice(2)}`, `${ME}00`])
      expect(await run({ key: KEY, me })).toMatchObject({ success: false, code: 'INVALID_REQUEST' });
    expect(await run({ key: KEY })).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(ask).not.toHaveBeenCalled();
    expect(srv.seen).toEqual([]);
    expect(await run({ key: KEY, me: ME.toUpperCase() })).toMatchObject({ success: true });
  });
  test('another account is open: refused before any sheet, and its key goes nowhere', async () => {
    for (const granted of [false, true]) {
      const { run, ask, srv, kept } = deps({ granted: async () => granted });
      const log = spyOn(console, 'log');
      expect(await run({ key: KEY, me: OTHER })).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
      expect(log).not.toHaveBeenCalled();
      log.mockRestore();
      expect(ask).not.toHaveBeenCalled();
      expect(srv.seen).toEqual([]);
      expect(kept()).toEqual([]);
    }
  });
  test('switched while the sheet is up, or right before it is signed: nothing is signed, sent or kept', async () => {
    let open = ME;
    const sign = mock(async () => 'ab');
    const who = async () => ({ me: open, name: '', device: 'd'.repeat(32), deviceName: 'Chrome on Mac', sign });
    const ask = async () => {
      open = OTHER;
      return { expiry: 5 };
    };
    // The site check in siteRead.ts goes by account id; this one must hold by itself.
    const a = deps({ owner: () => open, ask, who });
    expect(await a.run()).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
    open = ME;
    const b = deps({
      owner: () => open,
      who: async () => {
        const w = await who();
        open = OTHER;
        return w;
      },
    });
    expect(await b.run()).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
    expect(sign).not.toHaveBeenCalled();
    for (const t of [a, b]) expect([t.srv.seen, t.kept()]).toEqual([[], []]);
    // And between the first try and the one by the server's clock.
    const { srv, ask: openIt, kept } = rig();
    srv.clock = Date.now() + 9_000_000;
    let left = 2;
    expect(await openIt({ sign, current: () => left-- > 0 })).toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect([sign.mock.calls.length, srv.seen.length, kept()]).toEqual([1, 1, []]);
  });
  test('switched away and back while the sheet is up: refused, whoever is open now', async () => {
    let [open, turn] = [ME, 1];
    const go = (me: string) => void ([open, turn] = [me, turn + 1]);
    const sign = mock(async () => 'ab');
    const t = deps({
      owner: () => open,
      account: () => open,
      session: () => turn,
      who: async () => ({ me: open, name: '', device: 'd'.repeat(32), deviceName: 'Chrome on Mac', sign }),
      ask: async () => {
        go(OTHER);
        go(ME);
        return { expiry: 5 };
      },
    });
    expect(await t.run()).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
    expect(sign).not.toHaveBeenCalled();
    expect([t.srv.seen, t.kept()]).toEqual([[], []]);
  });
  test('what is signed is the asked account’s own, not only the open one’s: read as another, refused', async () => {
    const sign = mock(async () => 'ab');
    const who = async () => ({ me: OTHER, name: '', device: 'd'.repeat(32), deviceName: 'Chrome on Mac', sign });
    const t = deps({ who });
    expect(await t.run()).toMatchObject({ success: false, code: 'ACCOUNT_CHANGED' });
    expect(sign).not.toHaveBeenCalled();
    expect([t.srv.seen, t.kept()]).toEqual([[], []]);
  });
  test('asks once, then answers silently with only what the page needs', async () => {
    const { run, ask, kept, srv } = deps();
    const r = await run();
    expect(r).toEqual({
      success: true,
      data: {
        session: 's0',
        me: ME,
        name: '',
        expiresAt: expect.any(String) as unknown as string,
        api: 'https://www.bchatx.com/x',
      },
    });
    expect(JSON.stringify(r)).not.toContain(kept()[0].code);
    expect(await run()).toMatchObject({ success: true });
    expect(ask).toHaveBeenCalledTimes(1);
    // Only the Allow just given is a person's word; the leave remembered from it is not.
    expect(srv.seen.map((s) => s.body.fresh)).toEqual([true, false]);
  });
  test('allowed on the connect card: the first session it opens is a person’s word, and no later one', async () => {
    for (const [session, first] of [
      [1, true],
      [2, false],
    ] as const) {
      const { d, srv, ask } = deps({ granted: async () => true });
      const memory = new CallSessionMemory();
      memory.press(FROM.originator, 'one', session);
      const run = () => runCallSession(FROM, { key: KEY, me: ME }, d, 'bWalletX', memory);
      expect(await run()).toMatchObject({ success: true });
      expect(await run()).toMatchObject({ success: true });
      expect(ask).not.toHaveBeenCalled();
      expect(srv.seen.map((s) => s.body.fresh)).toEqual([first, false]);
    }
  });
  test('locked, or a No: nothing is sent', async () => {
    const a = deps({ locked: async () => true });
    expect(await a.run()).toMatchObject({ code: 'LOCKED' });
    const b = deps({ ask: async () => false });
    expect(await b.run()).toMatchObject({ code: 'ERR_PERMISSION_DENIED' });
    expect([...a.srv.seen, ...b.srv.seen]).toEqual([]);
  });
  test('locked, switched or disconnected while it was opened: the page gets nothing and it is ended', async () => {
    for (const [change, code, ended] of [
      ['lock', 'LOCKED', 'locked'],
      ['switch', 'ACCOUNT_CHANGED', 'switched'],
      ['disconnect', 'ERR_PERMISSION_DENIED', 'disconnected'],
    ] as const) {
      let now = '';
      let granted = true;
      const t = deps({
        locked: async () => now === 'lock',
        account: () => (now === 'switch' ? 'two' : 'one'),
        granted: async () => granted,
      });
      t.srv.before = async () => {
        now = change;
        if (change === 'disconnect') granted = false;
      };
      expect(await t.run()).toMatchObject({ success: false, code });
      expect(t.srv.list[0].ended).toBe(ended);
      expect(t.kept()).toEqual([]);
    }
  });
  test('ended from another device: closed again, the leave forgotten, and the person is asked at once', async () => {
    for (const how of ['ended', 'disconnected']) {
      const { run, srv, ask, revoke } = deps();
      await run();
      srv.list[0].ended = how;
      expect(await run()).toMatchObject({ success: true, data: { session: 's2' } });
      expect(revoke).toHaveBeenCalledWith('app.bphonex.com');
      expect(ask).toHaveBeenCalledTimes(2);
      // Our own tidying up is never sent as a person's End, and only the new Allow is a person's word.
      expect(srv.list[1].ended).toBe('locked');
      expect(srv.seen.filter((x) => x.path === CALL_APPS_PATH).map((x) => x.body.fresh)).toEqual([true, false, true]);
      expect(await run()).toMatchObject({ success: true });
      expect(ask).toHaveBeenCalledTimes(2);
    }
  });
  test('…and a No there is a No: the page gets nothing, and nothing is left open', async () => {
    let yes = true;
    const { run, srv, kept } = deps({ ask: async () => yes && ({ expiry: 5 } as const) });
    await run();
    srv.list[0].ended = 'ended';
    yes = false;
    expect(await run()).toMatchObject({ success: false, code: 'ERR_PERMISSION_DENIED' });
    expect(srv.list.every((x) => x.ended)).toBe(true);
    expect(kept()).toEqual([]);
  });
  test('the page side passes what it was given and nothing more', async () => {
    const transport = mock(async () => 1);
    const target: Record<string, unknown> = {};
    attachCallSession(target, transport);
    await (target.getCallSession as (a?: unknown) => Promise<unknown>)({ key: KEY, me: ME });
    expect(transport).toHaveBeenCalledWith(GET_CALL_SESSION_ACTION, { key: KEY, me: ME });
  });
});

describe('what the person sees', () => {
  test('its line is never ticked for them, and leaving it out is remembered', () => {
    const request = {
      requestID: 'reconnect-call-session-1',
      type: 'protocol',
      originator: 'app.bphonex.com',
      protocolID: [1, 'call session'],
      counterparty: 'self',
      callSession: true,
    };
    const model = buildSheetModel({
      id: 'b',
      originator: 'app.bphonex.com',
      items: [request],
      createdAt: 1,
    } as unknown as PermissionBundle);
    expect(model.lines).toHaveLength(1);
    expect(model.lines[0]).toMatchObject({ text: CALL_SESSION_LINE, detail: CALL_SESSION_DETAIL, checked: false });
    expect(model.lines[0].notes).toEqual(['And see your recent calls']);
    expect(CALL_SESSION_DETAIL).toContain('see your recent calls');
    expect(leftKey(request as never)).toBe('read:calls');
  });
  test('the list: this browser is marked, and a call says who with', () => {
    const s = { id: 'a', app: APP, device: 'me', device_name: 'Chrome on Mac', created_at: 'x', expires_at: 'y' };
    const call = { id: 'c', peer_key: OTHER, peer_label: '$carl' };
    const rows = callAppRows(
      { sessions: [{ ...s, call }, { ...s, id: 'b', device: 'other', call: { ...call, peer_label: null } }, {}] },
      'me',
    );
    expect(rows.map((r) => [r.id, r.here, r.call])).toEqual([
      ['a', true, '$carl'],
      ['b', false, '03bbbb…bbbb'],
    ]);
    expect(callAppRows(null, 'me')).toEqual([]);
  });
  test('names: as the server takes them, never cut in half', () => {
    expect(callLabel('  $zoë\n ')).toBe('$zoë');
    expect(callLabel(undefined)).toBe('');
    const long = callLabel(`${'a'.repeat(79)}😀b`);
    expect(long).toBe('a'.repeat(79));
    expect(callNameIn({ '1A': 'z@b.com' }, '1A')).toBe('z@b.com');
    expect(callNameIn({ '1A': 'z@b.com' }, '1B')).toBe('');
    expect(callNameIn(undefined, 'toString')).toBe('');
  });
  test('the name is left for the background by the wallet’s page', async () => {
    const g = globalThis as { chrome?: unknown };
    const real = g.chrome;
    let kept: Record<string, unknown> = {};
    const set = mock(async (v: object) => void (kept = { ...kept, ...v }));
    g.chrome = { storage: { local: { get: async () => kept, set } } };
    try {
      await keepCallName('1A', 'z@b.com');
      await keepCallName('1A', 'z@b.com');
      await keepCallName(undefined, 'x');
      expect(set).toHaveBeenCalledTimes(1);
      expect(kept).toEqual({ [CALL_NAMES_KEY]: { '1A': 'z@b.com' } });
    } finally {
      g.chrome = real;
    }
  });
  test('this browser’s name', () => {
    const brands = (...b: string[]) => ({ brands: b.map((brand) => ({ brand })), platform: 'macOS' });
    expect(thisDeviceName({ userAgentData: brands('Chromium', 'Google Chrome') })).toBe('Chrome on Mac');
    expect(thisDeviceName({ userAgentData: brands('Chromium', 'Brave') })).toBe('Brave on Mac');
    expect(thisDeviceName({ userAgent: 'x' })).toBe('Browser');
  });
});

describe('wiring', () => {
  const bg = readFileSync(resolve(__dirname, '..', 'background.ts'), 'utf8');
  const part = (from: string, to: string) => bg.slice(bg.indexOf(from), bg.indexOf(to, bg.indexOf(from)));
  test('the calls server gets ten seconds; a list that can’t be loaded says so', () => {
    const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
    expect(bg).toContain('const CALLS_WAIT_MS = 10_000;');
    expect(bg).toContain('{ signal: AbortSignal.timeout(CALLS_WAIT_MS), ...i }');
    const list = readFileSync(new URL('../mobile/calls/CallApps.tsx', import.meta.url), 'utf8');
    expect(list).toContain('Couldn’t check which apps can call as you.');
  });
  test('the site is Chrome’s word, before the wallet is opened for it', () => {
    expect(part('const processCWICallSession = ', '  /** window.CWI.getBalanceSummary')).toContain(
      'origin: sender.origin, topFrame: sender.frameId === 0 }',
    );
    expect(bg.indexOf('isCallSessionAction(message?.action)')).toBeLessThan(
      bg.indexOf('ensureWallet(true) : walletForSiteRequest('),
    );
  });
  test('a lock and a switch let the call go on; Disconnect, Forget site and Remove all access hang up', () => {
    expect(part('const dropWalletContextAndClose', '};')).toContain(
      "callSessions.end((s) => !s.ending, reason === 'switchAccount' ? 'switched' : 'locked')",
    );
    expect(part("if (message?.action === 'bwxSiteDisconnect')", 'return false;')).toContain(
      "endCallApp(originator, 'disconnected')",
    );
    expect(bg).toContain("['calls', () => endCallApp(message.originator, 'disconnected', !!message.allAccounts)]");
  });
  test('End takes the leave away too, or the page would start again by itself', () => {
    const end = part('const answerCallApps = ', '\n  };\n');
    expect(end).toContain('if (x.here) await revokeCallGrant(x.app);');
    expect(end.indexOf('revokeCallGrant(x.app)')).toBeLessThan(end.indexOf("reason: 'ended'"));
  });
  test('one leave removed in Permissions: ended there and then, and the half-minute look asks too', () => {
    const one = part('const processPermissionsRevokeOne = ', '\n  };\n');
    expect(one.indexOf('endWithoutLeave(')).toBeGreaterThan(one.indexOf('revokeGrantByToken('));
    expect(bg).toContain('unlockedIdentityKey().toLowerCase() || null, mayCallAs)');
  });
  test('Block goes through Remove all access, which hangs up', () => {
    expect(part('    const blockSite = async () => {', '\n    };\n')).toContain('processPermissionsRevokeAll({');
  });
  test('a backup restored over this wallet: ended before anything of it is replaced', () => {
    const restore = part('const processMasterRestore = async', '// Refresh chrome storage service');
    expect(restore).toContain("callSessions.end(() => true, 'disconnected')");
    expect(restore.indexOf('callSessions.end(')).toBeLessThan(restore.indexOf('chromeStorageService.remove('));
  });
  test('an account removed, or the wallet wiped: asked before the records and keys are deleted', async () => {
    const engine = readFileSync(resolve(__dirname, '../mobile/accountSync/engine.ts'), 'utf8');
    const remove = engine.slice(engine.indexOf('export const removeAccountHere'));
    expect(remove.indexOf('await endCallsHere(me)')).toBeGreaterThan(0);
    expect(remove.indexOf('await endCallsHere(me)')).toBeLessThan(remove.indexOf("'accounts', id)"));
    const wipe = readFileSync(resolve(__dirname, '../mobile/forgot/wipe.ts'), 'utf8');
    expect(wipe.indexOf('await step(endCalls)')).toBeLessThan(wipe.indexOf('chrome.storage.local.clear()'));
    expect(part('const answerCallApps = ', '\n  };\n')).toContain("s.me === me, 'disconnected')");
    // It never stands in the way of the removal.
    const g = globalThis as { chrome?: unknown };
    const real = g.chrome;
    const sendMessage = mock(() => new Promise(() => undefined));
    g.chrome = { runtime: { sendMessage } };
    try {
      await endCallsHere(ME, 5);
      expect(sendMessage).toHaveBeenCalledWith({ action: CALL_APPS_END_HERE, me: ME });
    } finally {
      g.chrome = real;
    }
  });
  test('signing out ends everything before the end codes are deleted', () => {
    const out = part('  const signOut = async () => {', 'signOutStores(');
    expect(out).toContain("callSessions.end(() => true, 'ended')");
  });
});
