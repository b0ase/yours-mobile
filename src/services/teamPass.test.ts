/**
 * Team passes (services/teamPass.ts): the wallet signs exactly a pass or its end, for the site that asks, after a card
 * every time. Through the real permissions manager over real keys, wrapped as initWallet.ts wraps it. Made-up names.
 * TEAM_PASS_VECTORS: a file of the same shape to run as well.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import { InMemoryPermissionStore, LocalWalletPermissionsManager } from '@1sat/wallet';
import { approvalKindForSheet } from './approvalKind';
import { oneUseGrant } from './oneShotGrant';
import { PermissionBundler, buildSheetModel, sheetAnswer, sheetView, type BundleRequest } from './permissionBundle';
import { pairedOrigin } from './originKey';
import { cutTo, plainText } from './plainText';
import { guardReservedProtocols, isReservedProtocol, revokeReservedProtocolGrants } from './reservedProtocols';
import { guardSharedKeySigning, isOneUseRequestID, ONE_USE_REQUEST_PREFIX } from './sharedKeySigning';
import { OnceDenials, onceSiteKey } from './sessionDenials';
import { siteFailure } from './siteError';
import vectors from './teamPass.vectors.json';
import {
  TeamAsks,
  guardTeamPass,
  isTeamPassRefusal,
  KEEPS_NOTHING,
  lastsText,
  parseTeamPassRequest,
  readTeamWords,
  TEAM_PASS_ACCOUNT_REFUSAL,
  TEAM_PASS_CLOCK_REFUSAL,
  TEAM_PASS_FRAMED_REFUSAL,
  TEAM_PASS_PAIRED_REFUSAL,
  TEAM_PASS_STALE_REFUSAL,
  teamKeyID,
  teamPassCard,
  teamPassRefusal,
  teamWords,
  type TeamAskRequest,
  type TeamPass,
  type TeamPassEnd,
  type TeamPassSheet,
  type TeamWords,
} from './teamPass';

const ADMIN = 'admin.bwalletx.invalid';
const HOST = 'editor.example.com';
const ORIGIN = `https://${HOST}`;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 31, 9);

const pass = (o: Partial<TeamPass> = {}): TeamPass => ({
  kind: 'pass',
  origin: ORIGIN,
  app: 'Example Editor',
  team: `t${'0'.repeat(31)}`,
  browserKey: 'a'.repeat(64),
  from: NOW,
  until: NOW + DAY,
  random: '1'.repeat(32),
  ...o,
});
const end = (o: Partial<TeamPassEnd> = {}): TeamPassEnd => ({
  kind: 'end',
  origin: ORIGIN,
  team: `t${'0'.repeat(31)}`,
  browserKey: 'a'.repeat(64),
  before: null,
  keep: KEEPS_NOTHING,
  at: NOW,
  random: '2'.repeat(32),
  ...o,
});
const ask = (text: string, keyID: string, more: object = {}) => ({
  protocolID: [2, 'sign team work'],
  keyID,
  counterparty: 'anyone',
  data: Utils.toArray(text, 'utf8'),
  ...more,
});
const askFor = (t: TeamWords, more: object = {}) => ask(teamWords(t), teamKeyID(t), more);
const why = (args: unknown, origin: string | null = ORIGIN, now = NOW): string => {
  const r = parseTeamPassRequest(args, origin, now);
  return isTeamPassRefusal(r) ? r.error : '';
};

type Case = { note: string; words: string; keyID?: string };
type Vectors = { passes: Case[]; ends: Case[]; refuse: Case[]; refuseEnds: Case[] };
const line = (words: string, name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(words)?.[1] ?? '';
const sets: [string, Vectors][] = [['made-up examples', vectors as Vectors]];
if (process.env.TEAM_PASS_VECTORS)
  sets.push(['the file given', JSON.parse(readFileSync(process.env.TEAM_PASS_VECTORS, 'utf8')) as Vectors]);

for (const [name, v] of sets)
  describe(`the exact texts: ${name}`, () => {
    for (const c of [...v.passes, ...v.ends])
      test(`signed: ${c.note}`, () => {
        const at = Date.parse(line(c.words, 'From') || line(c.words, 'At'));
        const r = parseTeamPassRequest(ask(c.words, c.keyID!), line(c.words, 'Origin'), at);
        expect(isTeamPassRefusal(r)).toBe(false);
        expect(teamWords(r as TeamWords)).toBe(c.words);
      });
    for (const c of [...v.refuse, ...v.refuseEnds])
      test(`refused: ${c.note}`, () => {
        const at = Date.parse(line(c.words, 'From') || line(c.words, 'At')) || NOW;
        // Every key it could mean, for the very site it names, so only the text itself can be the reason.
        for (const from of ['Browser key', 'Random'])
          for (const site of [line(c.words, 'Origin'), ORIGIN])
            expect(why(ask(c.words, line(c.words, from).slice(0, 32)), site, at)).not.toBe('');
      });
    test('none is missing', () =>
      expect([v.passes.length, v.ends.length, v.refuse.length, v.refuseEnds.length]).toEqual([4, 4, 13, 7]));
  });

describe('the text', () => {
  test('any single byte changed, dropped or added is refused, or is another exact text for other keys', () => {
    for (const t of [pass(), end(), end({ browserKey: null, before: NOW - HOUR })]) {
      const words = teamWords(t);
      for (let i = 0; i <= words.length; i++)
        for (const other of [
          `${words.slice(0, i)}${words.slice(i + 1)}`,
          `${words.slice(0, i)} ${words.slice(i)}`,
          `${words.slice(0, i)}\n${words.slice(i)}`,
          `${words.slice(0, i)}|${words.slice(i + 1)}`,
        ]) {
          if (other === words) continue;
          const r = readTeamWords(other);
          if (r) expect(teamWords(r)).toBe(other);
        }
    }
  });

  test('control and direction characters are refused anywhere in it', () => {
    const bad = [0, 1, 7, 8, 9, 0x0b, 0x0d, 0x1b, 0x7f, 0x85, 0xa0, 0x200b, 0x200e, 0x200f, 0x2028, 0xfeff];
    for (let c = 0x202a; c <= 0x202e; c++) bad.push(c);
    for (let c = 0x2066; c <= 0x2069; c++) bad.push(c);
    for (const c of bad)
      for (const at of ['Editor', 'https', 'team', "can't"]) {
        const words = teamWords(pass()).replace(at, `${String.fromCodePoint(c)}${at}`);
        expect(why(ask(words, 'a'.repeat(32)))).toContain('not exactly');
      }
  });

  test('a date that does not exist, and bytes that are not a list of bytes', () => {
    const words = teamWords(pass()).replace('2027-01-01T', '2027-02-30T');
    expect(why(ask(words, 'a'.repeat(32)))).toContain('not exactly');
    for (const data of [undefined, null, 'text', [], [1.5], [300], [-1], { 0: 98 }, Array(5000).fill(32)])
      expect(why({ ...askFor(pass()), data })).toContain('not exactly');
  });

  test('everything beside the text is fixed', () => {
    const ok = askFor(pass());
    expect(why(ok)).toBe('');
    for (const more of [
      { counterparty: undefined },
      { counterparty: 'self' },
      { counterparty: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' },
      { keyID: '1'.repeat(32) },
      { keyID: 'a'.repeat(64) },
      { keyID: 'A'.repeat(32) },
      { hashToDirectlySign: Array(32).fill(1) },
      { hashToDirectlySign: null },
      { data: undefined, hashToDirectlySign: Array(32).fill(1) },
      { privileged: true },
      { seekPermission: false },
      { protocolID: [2, 'Sign Team Work'] },
      { protocolID: [2, ' sign team work '] },
    ])
      expect([more, why({ ...ok, ...more })]).not.toEqual([more, '']);
  });
});

describe('the site', () => {
  test('its address is the one the call came from, whole', () => {
    for (const o of [
      'https://evil.example',
      'http://editor.example.com',
      'https://editor.example.com:8443',
      'https://www.editor.example.com',
      'https://example.com',
      'https://editor.example.com.',
      'null',
      '',
      null,
    ])
      expect(why(askFor(pass()), o)).not.toBe('');
    expect(why(askFor(pass({ origin: 'https://editor.example.com:8443' })), 'https://editor.example.com:8443')).toBe(
      '',
    );
  });

  test('plain http is for localhost names only', () => {
    expect(why(askFor(pass({ origin: 'http://editor.localhost:4917' })), 'http://editor.localhost:4917')).toBe('');
    expect(why(askFor(pass({ origin: 'http://127.0.0.1:4917' })), 'http://127.0.0.1:4917')).not.toBe('');
    expect(why(askFor(pass({ origin: 'http://localhost.example' })), 'http://localhost.example')).not.toBe('');
  });

  test('over a phone pairing it is refused, and says why', () => {
    const claimed = pairedOrigin(ORIGIN, 'A'.repeat(22));
    expect(why(askFor(pass()), claimed)).toBe(TEAM_PASS_PAIRED_REFUSAL);
    expect(why(askFor(pass({ origin: claimed })), claimed)).toBe(TEAM_PASS_PAIRED_REFUSAL);
  });

  test('inside another site it is refused; inside a page of its own it is not', () => {
    const at = (inside?: string) => teamPassRefusal('createSignature', askFor(pass()), ORIGIN, { inside }, NOW);
    expect(at('news.example.org')?.error).toBe(TEAM_PASS_FRAMED_REFUSAL);
    expect(at('example.com')?.error).toBe(TEAM_PASS_FRAMED_REFUSAL);
    expect(at(HOST)).toBeNull();
    expect(at()).toBeNull();
    expect(teamPassRefusal('getPublicKey', askFor(pass()), ORIGIN, {}, NOW)).toBeNull(); // the reserved list's
  });
});

describe('the clock', () => {
  test('From, and At, within five minutes either way; past that it says to check the clock', () => {
    for (const t of [pass(), end()]) {
      for (const off of [-5 * MIN, 0, 5 * MIN]) expect(why(askFor(t), ORIGIN, NOW + off)).toBe('');
      for (const off of [-5 * MIN - 1, 5 * MIN + 1, DAY, -DAY])
        expect(parseTeamPassRequest(askFor(t), ORIGIN, NOW + off)).toEqual({
          error: TEAM_PASS_CLOCK_REFUSAL,
          code: 'ERR_CLOCK',
        });
    }
    expect(TEAM_PASS_CLOCK_REFUSAL).toStartWith("Check your computer's clock.");
  });

  test('a pass is longer than nothing and at most seven days', () => {
    expect(why(askFor(pass({ until: NOW + 7 * DAY })))).toBe('');
    expect(why(askFor(pass({ until: NOW + 7 * DAY + 1 })))).toContain('7 days');
    expect(why(askFor(pass({ until: NOW })))).not.toBe('');
  });

  test('an end can’t end passes that are still to come', () => {
    const before = (ms: number) => why(askFor(end({ browserKey: null, before: ms })));
    expect(before(NOW + 5 * MIN)).toBe('');
    expect(before(NOW + 5 * MIN + 1)).toContain('still to come');
  });
});

/* ---------- through the real manager ---------- */

type Req = BundleRequest & { teamPass?: TeamPassSheet };
type Wallet = Record<string, (a: unknown, o?: string) => Promise<Record<string, unknown>>>;
const wallet = (o: { answer?: (r: Req) => boolean | Promise<boolean>; rows?: object[]; draws?: boolean } = {}) => {
  const store = new InMemoryPermissionStore();
  const root = PrivateKey.fromRandom();
  const keys = new ProtoWallet(root);
  const signed: Record<string, unknown>[] = [];
  const own = ['createSignature', 'verifySignature', 'getPublicKey', 'encrypt', 'decrypt', 'createHmac', 'verifyHmac'];
  const underlying = Object.fromEntries(
    own.map((k) => [
      k,
      (a: never) => {
        if (k === 'createSignature') signed.push(a);
        return (keys as unknown as Record<string, (x: never) => unknown>)[k](a);
      },
    ]),
  );
  const mgr = new LocalWalletPermissionsManager(underlying as never, ADMIN, {}, { store });
  const cards: Req[] = [];
  const asks = new TeamAsks();
  mgr.bindCallback('onProtocolPermissionRequested', (async (r: Req) => {
    // background.ts showPermissionPrompt: no card but for the wallet's own question.
    if (o.draws === false || (r.teamPass && !asks.show(r, state.now)))
      return void (await mgr.grantPermission(oneUseGrant(r.requestID)));
    cards.push(r);
    if (!(await (o.answer?.(r) ?? true))) return void (await mgr.denyPermission(r.requestID));
    await mgr.grantPermission(
      isOneUseRequestID(r.requestID) ? oneUseGrant(r.requestID) : { requestID: r.requestID, expiry: 0 },
    );
  }) as never);
  const state = { now: NOW, open: root.toPublicKey().toString() };
  const w = guardTeamPass(guardReservedProtocols(guardSharedKeySigning(mgr, { adminOriginator: ADMIN }), ADMIN), {
    adminOriginator: ADMIN,
    oncePrefix: ONE_USE_REQUEST_PREFIX,
    account: state.open,
    openAccount: () => state.open,
    siteKey: onceSiteKey,
    asks,
    now: () => state.now,
  }) as unknown as Wallet;
  return { w, mgr, asks, store, cards, signed, keys, state, identity: state.open };
};
const oldGrant = (name = 'sign team work', originator = HOST) => ({
  key: {
    type: 'protocol',
    originator,
    protocolLevel: 2,
    protocolName: name,
    counterparty: 'anyone',
    privileged: false,
  },
  expiry: 0,
  grantedAt: 1,
  reason: 'old',
});

describe('inside the wallet', () => {
  test('a pass and an end are asked about every time, stored never, and check out against the identity', async () => {
    const x = wallet();
    for (const t of [pass(), pass(), end()]) {
      const { signature } = await x.w.createSignature(askFor(t), HOST);
      const { valid } = await new ProtoWallet('anyone').verifySignature({
        protocolID: [2, 'sign team work'],
        keyID: teamKeyID(t),
        counterparty: x.identity,
        data: Utils.toArray(teamWords(t), 'utf8'),
        signature: signature as number[],
      });
      expect(valid).toBe(true);
    }
    expect(x.cards.length).toBe(3);
    expect(new Set(x.cards.map((c) => c.requestID)).size).toBe(3);
    expect(x.cards.every((c) => isOneUseRequestID(c.requestID))).toBe(true);
    expect(x.cards[0].teamPass).toEqual({ words: pass(), account: x.identity });
    expect(await x.store.listGrants({ type: 'protocol' })).toEqual([]);
  });

  test('one question at a time for a site, its other addresses included; another site has its own', async () => {
    let ask: (v: boolean) => void = () => undefined;
    const x = wallet({ answer: () => new Promise((r) => (ask = r)) });
    const first = x.w.createSignature(askFor(pass()), HOST);
    await Bun.sleep(5);
    const sub = 'https://two.example.com';
    for (const [t, host] of [
      [pass(), HOST],
      [end(), HOST],
      [pass({ origin: sub }), new URL(sub).host],
    ] as const) {
      const e = await x.w.createSignature(askFor(t), host).catch((err: unknown) => err);
      expect(siteFailure('createSignature', e)).toMatchObject({
        error: 'A team request from this site is already open',
        code: 'ERR_PROMPT_BUSY',
      });
    }
    expect(x.cards.length).toBe(1);
    ask(false);
    await expect(first).rejects.toThrow(/denied/i);
    // Answered: the way is free again.
    const next = x.w.createSignature(askFor(end()), HOST);
    await Bun.sleep(5);
    ask(true);
    expect((await next).signature).toBeDefined();
    expect(x.signed.length).toBe(1);
  });

  test('a yes to a question whose card was never drawn signs nothing', async () => {
    const x = wallet({ draws: false });
    await expect(x.w.createSignature(askFor(pass()), HOST)).rejects.toThrow(TEAM_PASS_STALE_REFUSAL);
    expect(x.signed).toEqual([]);
  });

  test('what was signed is told of, and a No is not', async () => {
    const x = wallet({ answer: (r) => r.teamPass!.words.kind === 'end' });
    const told: unknown[] = [];
    x.asks.signed = async (words, site, account) => void told.push([words, site, account]);
    await expect(x.w.createSignature(askFor(pass()), HOST)).rejects.toThrow(/denied/i);
    await x.w.createSignature(askFor(end()), HOST);
    expect(told).toEqual([[end(), HOST, x.identity]]);
  });

  test('the one-use id: this very request, one card, and not after the answer or the time', async () => {
    const got: Req[] = [];
    const seen: boolean[] = [];
    const x = wallet({
      answer: (r) => {
        got.push(r);
        // Drawn already (the harness did): a second card for the same id fails.
        seen.push(x.asks.show(r, NOW));
        return true;
      },
    });
    await x.w.createSignature(askFor(pass()), HOST);
    seen.push(x.asks.show(got[0], NOW)); // answered
    expect(seen).toEqual([false, false]);
    expect(got[0].requestID).toMatch(/^once:team:[0-9a-f]{64}$/);

    const made = (t: TeamWords = pass()) => {
      const asks = new TeamAsks();
      const request = { ...got[0], teamPass: { words: t, account: '02' } } as unknown as TeamAskRequest;
      return { asks, request, id: asks.make('once:', HOST, request, NOW)! };
    };
    const shows = (change: (r: Req, m: ReturnType<typeof made>) => object, now = NOW) => {
      const m = made();
      return m.asks.show(change({ ...m.request, requestID: m.id } as unknown as Req, m), now);
    };
    expect(shows((r) => r)).toBe(true);
    // A copy that says the same is not it, nor is anything that says something else.
    expect(shows((r) => ({ ...r, teamPass: structuredClone(r.teamPass) }))).toBe(false);
    for (const change of [
      { requestID: 'once:team:1' },
      { requestID: undefined },
      { originator: 'evil.example' },
      { displayOriginator: 'evil.example' },
      { protocolID: [2, 'sign other work'] },
      { counterparty: 'self' },
      { type: 'basket' },
      { privileged: true },
      { oneUseCall: 'createHmac' },
      { teamPass: undefined },
    ])
      expect([change, shows((r) => ({ ...r, ...change }))]).toEqual([change, false]);
    // The words changed under it, the text or the key.
    expect(
      shows((r) => {
        (r.teamPass!.words as TeamPass).until += 1;
        return r;
      }),
    ).toBe(false);
    expect(
      shows((r) => {
        (r.teamPass!.words as TeamPass).browserKey = 'c'.repeat(64);
        return r;
      }),
    ).toBe(false);
    // Two at once for one id: the first only.
    const m = made();
    const r = { ...m.request, requestID: m.id };
    expect([m.asks.show(r, NOW), m.asks.show(r, NOW), m.asks.show({ ...r }, NOW)]).toEqual([true, false, false]);
    // Good until its text is too old, and never after it is over.
    expect(shows((q) => q, NOW + 5 * MIN)).toBe(true);
    expect(shows((q) => q, NOW + 5 * MIN + 1)).toBe(false);
    expect([m.asks.end(m.id, NOW), m.asks.end(m.id, NOW), m.asks.show(r, NOW)]).toEqual([true, false, false]);
    const late = made();
    late.asks.show({ ...late.request, requestID: late.id }, NOW);
    expect(late.asks.end(late.id, NOW + 5 * MIN + 1)).toBe(false);
    // One that was never answered doesn't shut the site out once it has run out.
    const left = made();
    expect(left.asks.make('once:', HOST, left.request, NOW)).toBeNull();
    expect(left.asks.make('once:', HOST, left.request, NOW + 5 * MIN + 1)).not.toBeNull();
  });

  test('a No signs nothing', async () => {
    const x = wallet({ answer: () => false });
    await expect(x.w.createSignature(askFor(pass()), HOST)).rejects.toThrow(/denied/i);
    expect(x.signed).toEqual([]);
  });

  test('what is signed is the wallet’s own copy, whatever becomes of the page’s arguments', async () => {
    const args = askFor(pass()) as { data: number[]; keyID: string };
    const x = wallet({
      answer: () => {
        args.data.splice(0, args.data.length, ...Utils.toArray('something else', 'utf8'));
        args.keyID = 'f'.repeat(32);
        return true;
      },
    });
    await x.w.createSignature(args, HOST);
    expect(x.signed).toEqual([askFor(pass())]);
  });

  test('left open past five minutes: refused in plain words, and the site can ask again', async () => {
    const x = wallet({ answer: () => ((x.state.now += 5 * MIN + 1), true) });
    const e = await x.w.createSignature(askFor(pass()), HOST).catch((err: unknown) => err);
    expect(siteFailure('createSignature', e)).toMatchObject({
      error: TEAM_PASS_STALE_REFUSAL,
      code: 'ERR_PROMPT_STALE',
      retry: 'safe',
    });
    expect(x.signed).toEqual([]);
  });

  test('the account changed while the card was open: nothing is signed', async () => {
    const x = wallet({ answer: () => ((x.state.open = PrivateKey.fromRandom().toPublicKey().toString()), true) });
    const e = await x.w.createSignature(askFor(pass()), HOST).catch((err: unknown) => err);
    expect(siteFailure('createSignature', e)).toMatchObject({
      error: TEAM_PASS_ACCOUNT_REFUSAL,
      code: 'ERR_PROMPT_STALE',
    });
    expect(x.signed).toEqual([]);
  });

  test('a clock that is out reaches the site as its own sentence and code', async () => {
    const x = wallet();
    x.state.now = NOW + HOUR;
    const e = await x.w.createSignature(askFor(pass()), HOST).catch((err: unknown) => err);
    expect(siteFailure('createSignature', e)).toMatchObject({ error: TEAM_PASS_CLOCK_REFUSAL, code: 'ERR_CLOCK' });
    expect(x.cards).toEqual([]);
  });

  test('no way round: other calls, hashes, spellings, linkage. Nothing is asked and nothing signed', async () => {
    const x = wallet();
    const data = Utils.toArray('x', 'utf8');
    const names = [
      'sign team work',
      'Sign Team Work',
      ' sign team work',
      'SIGN TEAM WORK ',
      '\tsign team work\n',
      'sign team wor\u212a',
    ];
    for (const n of names) {
      expect(isReservedProtocol([2, n])).toBe(true);
      const p = { protocolID: [2, n], keyID: 'a'.repeat(32), counterparty: 'anyone' };
      for (const [method, args] of [
        ['createSignature', { ...p, data }],
        ['createSignature', { ...p, hashToDirectlySign: Array(32).fill(1) }],
        ['createSignature', { ...p, data: askFor(pass()).data, hashToDirectlySign: Array(32).fill(1) }],
        ['getPublicKey', p],
        ['encrypt', { ...p, plaintext: data }],
        ['decrypt', { ...p, ciphertext: data }],
        ['createHmac', { ...p, data }],
        ['verifyHmac', { ...p, data, hmac: data }],
        ['verifySignature', { ...p, data, signature: data }],
        ['revealSpecificKeyLinkage', { ...p, verifier: 'anyone' }],
      ] as const)
        if (typeof x.w[method] === 'function')
          await expect(x.w[method](args, HOST).then(() => `${method} ${n}`)).rejects.toThrow();
    }
    expect(x.cards).toEqual([]);
    expect(x.signed).toEqual([]);
  });

  test('another site, a pairing, and no site at all', async () => {
    const x = wallet();
    for (const o of ['evil.example', new URL(pairedOrigin(ORIGIN, 'A'.repeat(22))).host, '', undefined])
      await expect(x.w.createSignature(askFor(pass()), o)).rejects.toThrow();
    expect(x.cards).toEqual([]);
  });

  test('an old stored grant, in any spelling, answers nothing, and the clean-up at start-up removes it', async () => {
    const x = wallet({ answer: () => false });
    for (const n of ['sign team work', 'Sign Team Work']) await x.store.putGrant(oldGrant(n) as never);
    await x.store.putGrant(oldGrant('shop notes') as never);
    await expect(x.w.createSignature(ask('anything', 'k'), HOST)).rejects.toThrow();
    await expect(x.w.createSignature(askFor(pass()), HOST)).rejects.toThrow(/denied/i);
    expect(x.cards.length).toBe(1);
    expect(await revokeReservedProtocolGrants(x.store as never, ADMIN)).toBe(2);
    const left = await x.store.listGrants({ type: 'protocol' });
    expect(left.map((g) => (g.key as { protocolName?: string }).protocolName)).toEqual(['shop notes']);
  });

  test('the start-up clean-up is waited for before the wallet is handed to anyone', () => {
    const src = readFileSync(new URL('../initWallet.ts', import.meta.url), 'utf8');
    expect(src).toContain('await revokeReservedProtocolGrants(permissionStore, ADMIN_ORIGINATOR)');
  });
});

/* ---------- the card ---------- */

const req = (t: TeamWords, id = 'once:1'): BundleRequest => ({
  requestID: id,
  type: 'protocol',
  originator: HOST,
  protocolID: [2, 'sign team work'],
  counterparty: 'anyone',
  usageType: 'signing',
  oneUse: true,
  teamPass: { words: t, account: '02' },
});
const who: BundleRequest = {
  requestID: 'who',
  type: 'protocol',
  originator: HOST,
  protocolID: [1, 'identity key retrieval'],
  counterparty: 'self',
};
const other: BundleRequest = { requestID: 'other', type: 'basket', originator: HOST, basket: 'tickets' };
const pay: BundleRequest = { requestID: 'pay', type: 'spending', originator: HOST, spending: { satoshis: 5 } };

/** In one place's words; versions of the runtime differ on "at" or a comma before the time. */
const said = (t: TeamWords) => {
  const c = teamPassCard(t, 'en-GB', 'UTC');
  return { ...c, lines: c.lines.map((l) => l.replaceAll(' at ', ', ')) };
};

describe('the card', () => {
  test('a pass, in plain words from the text itself', () => {
    expect(said(pass())).toEqual({
      host: HOST,
      title: ['Let ', ' sign your team work?'],
      lines: [
        'For 24 hours, from Thu 31 Dec, 09:00 until Fri 1 Jan, 09:00',
        "One team on this site. It can't spend money or sign anything else",
        'The site calls itself "Example Editor"',
        "Disconnecting won't end it. End it on the site",
      ],
      button: 'Allow for 24 hours',
    });
    expect(teamPassCard(pass({ until: NOW + 90 * MIN })).button).toBe('Allow');
    expect(teamPassCard(pass({ app: '   ' })).lines.join()).not.toContain('calls itself');
    expect(teamPassCard(pass({ origin: 'https://editor.example.com:8443' })).host).toBe('editor.example.com:8443');
    // A page on this computer that isn't https says so.
    expect(teamPassCard(pass({ origin: 'http://localhost:3000' })).host).toBe('http://localhost:3000');
    expect(teamPassCard(pass({ origin: 'https://localhost:3000' })).host).toBe('localhost:3000');
  });

  test('an end, of one browser or all before a time, and what it keeps', () => {
    const says = (o: Partial<TeamPassEnd>) => said(end(o)).lines;
    const one = 'In one team only. Do the same in your other teams.';
    expect(says({})).toEqual([
      "One browser's sign-in",
      one,
      'None of the work signed with it will count',
      "This can't be undone",
    ]);
    expect(says({ browserKey: null, before: NOW })[2]).toBe('None of the work signed with them will count');
    expect(says({ browserKey: null, before: NOW + 2 * MIN, keep: 'b'.repeat(64) })).toEqual([
      'All of them from before Thu 31 Dec, 09:02',
      one,
      'Keeps only the work you chose',
      "This can't be undone",
    ]);
  });

  test('how long, never less than it is', () => {
    expect([1, MIN, 90 * MIN, HOUR, DAY, 2 * DAY, 3 * DAY, 7 * DAY, DAY + 1].map(lastsText)).toEqual([
      '1 minute',
      '1 minute',
      '1 hour 30 minutes',
      '1 hour',
      '24 hours',
      '48 hours',
      '3 days',
      '7 days',
      '24 hours 1 minute',
    ]);
  });

  test('the button approves it, and who you are has a tick of its own beside it', () => {
    for (const items of [[req(pass())], [who, req(pass())], [req(end())]]) {
      const model = buildSheetModel({ originator: HOST, items });
      const kind = approvalKindForSheet(model);
      expect(kind).toBe('team');
      expect(model.lines.every((l) => l.checked && !l.risky)).toBe(true);
      const view = sheetView(model, false, undefined, kind);
      const answers = (choice: 'allow' | 'notNow', ticks = {}) =>
        sheetAnswer(model, choice, ticks, true, view).decisions;
      expect(answers('allow')['once:1']).toBe(true);
      expect(answers('notNow')['once:1']).toBe(false);
      if (items.length > 1) expect(answers('allow', { who: false })).toEqual({ who: false, 'once:1': true });
    }
  });

  test('nothing else shares it: a payment, another key or a second pass waits for its own card', () => {
    const shown: string[][] = [];
    const b = new PermissionBundler<BundleRequest>({
      onReady: (x) => shown.push(x.items.map((i) => i.requestID)),
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    const show = () => b.list().forEach((x) => b.flush(x.id));
    const answer = () => b.list().forEach((x) => b.drop(x.id));
    for (const r of [who, req(pass()), other, pay, req(end(), 'once:2')]) b.add(r);
    for (let i = 0; i < 4; i++) {
      show();
      answer();
    }
    expect(shown).toEqual([['who', 'once:1'], ['other', 'pay'], ['once:2']]);
    expect(b.list()).toEqual([]);
  });

  test('a card that is open takes no team pass, and an open team pass takes nothing', () => {
    for (const [first, late] of [
      [who, req(pass())],
      [req(pass()), who],
      [req(pass()), other],
    ]) {
      const b = new PermissionBundler<BundleRequest>({
        onReady: () => undefined,
        setTimer: () => 0,
        clearTimer: () => undefined,
      });
      b.flush(b.add(first)!.id);
      expect(b.add(late)).toBeUndefined();
      expect(b.queued(HOST).map((r) => r.requestID)).toEqual([late.requestID]);
    }
  });

  test('the name shown is made safe and short', () => {
    const shown = (n: string) => cutTo(plainText(n), 32);
    expect(shown('\u202eSam\u2066\u2069\u0007\u200b')).toBe('Sam');
    for (let c = 0x202a; c <= 0x202e; c++) expect(shown(`a${String.fromCodePoint(c)}b`)).toBe('ab');
    for (let c = 0x2066; c <= 0x2069; c++) expect(shown(`a${String.fromCodePoint(c)}b`)).toBe('ab');
    expect([...shown('x'.repeat(500))].length).toBe(32);
    const card = readFileSync(new URL('../pages/requests/BundleSheet.tsx', import.meta.url), 'utf8');
    expect(card.replace(/\s+/g, ' ')).toContain('cutTo(plainText(signerNames.paymail || signerNames.displayName');
  });
});

describe('the doors', () => {
  const bg = readFileSync(new URL('../background.ts', import.meta.url), 'utf8');
  test('the background checks it with Chrome’s own origin and frame, before the frame question and the reserved list', () => {
    const at = bg.indexOf('const pass = teamPassRefusal(');
    expect(at).toBeGreaterThan(0);
    expect(bg.slice(at, at + 300)).toContain('sender.origin');
    expect(bg.slice(at, at + 300)).toContain('inside: around.topHost');
    expect(at).toBeLessThan(bg.indexOf('needsPairApproval(message.action)'));
    expect(at).toBeLessThan(bg.indexOf(': reservedProtocolRefusal(String('));
  });
  test('Not now holds back that site’s passes for ten minutes, never an end, nor other requests', async () => {
    let t = NOW;
    const d = new OnceDenials(undefined, () => t);
    await d.noteTeam(HOST);
    expect([await d.teamActive(HOST), await d.active(HOST), await d.teamActive('other.example')]).toEqual([
      true,
      false,
      false,
    ]);
    t += 10 * MIN - 1;
    expect(await d.teamActive(HOST)).toBe(true);
    t += 1;
    expect(await d.teamActive(HOST)).toBe(false);
    await d.noteTeam(HOST);
    await d.forget(HOST);
    expect(await d.teamActive(HOST)).toBe(false);
  });
  const aPass = (n = 1) => ({
    origin: ORIGIN,
    team: `t${'0'.repeat(31)}`,
    browserKey: String(n).repeat(64),
    before: null,
    keep: KEEPS_NOTHING,
  });

  test('the cards-a-minute cap: an end allowed gives back its own slot and no other', () => {
    let t = NOW;
    const d = new OnceDenials(undefined, () => t);
    for (let i = 0; i < 20; i++) d.returnSlot(d.takeSlot()!);
    // Two in the same millisecond are still two.
    const [a, b] = [d.takeSlot()!, d.takeSlot()!];
    d.returnSlot(a);
    d.returnSlot(a);
    for (let i = 0; i < 5; i++) expect(d.allowSheet()).toBe(true);
    expect(d.allowSheet()).toBe(false);
    d.returnSlot(b);
    expect([d.allowSheet(), d.allowSheet()]).toEqual([true, false]);
    // An End card left open for more than a minute, then allowed: its slot went long ago, and it frees nobody else's.
    t += 60_000;
    const slow = d.takeSlot()!;
    t += 60_001;
    for (let i = 0; i < 6; i++) expect(d.allowSheet()).toBe(true);
    d.returnSlot(slow);
    expect(d.allowSheet()).toBe(false);
  });
  test('an end may be tried again at once, but three that came to nothing in ten minutes are the most', async () => {
    let t = NOW;
    const kept: [string, number][][] = [];
    const store = { load: async () => kept.at(-1) ?? [], save: async (e: [string, number][]) => void kept.push(e) };
    const d = new OnceDenials(store, () => t);
    const why = (o: OnceDenials = d, site = HOST) => o.teamEndRefusal(site, '02', aPass());
    for (const held of [null, null, 'held'] as const) {
      await d.noteTeamEnd(`two.${HOST}`);
      expect(await why()).toBe(held);
    }
    expect([await d.teamActive(HOST), await d.active(HOST), await why(d, 'other.example')]).toEqual([
      false,
      false,
      null,
    ]);
    // The background starting again forgets nothing.
    expect(await why(new OnceDenials(store, () => t))).toBe('held');
    t += 10 * MIN;
    expect(await why()).toBeNull();
    for (let i = 0; i < 3; i++) await d.noteTeamEnd(HOST);
    await d.forget(HOST);
    expect(await why()).toBeNull();
  });
  test('ten End cards for a site in ten minutes, whatever the answers', async () => {
    let t = NOW;
    const d = new OnceDenials(undefined, () => t);
    for (let i = 0; i < 10; i++) {
      expect(await d.teamEndRefusal(HOST, '02', aPass())).toBeNull();
      await d.noteTeamEndCard(i % 2 ? HOST : `two.${HOST}`);
    }
    expect(await d.teamEndRefusal(HOST, '02', aPass())).toBe('many');
    expect(await d.teamEndRefusal('other.example', '02', aPass())).toBeNull();
    t += 10 * MIN;
    expect(await d.teamEndRefusal(HOST, '02', aPass())).toBeNull();
  });
  test('a pass that was ended is not asked about again until the browser is closed', async () => {
    let t = NOW;
    const kept: [string, number][][] = [];
    const store = { load: async () => kept.at(-1) ?? [], save: async (e: [string, number][]) => void kept.push(e) };
    const d = new OnceDenials(store, () => t);
    await d.noteEnded(HOST, '02', aPass());
    t += 40 * DAY;
    const why = (o: object, account = '02', of = d) => of.teamEndRefusal(HOST, account, { ...aPass(), ...o });
    expect(await why({})).toBe('ended');
    expect(await why({}, '02', new OnceDenials(store, () => t))).toBe('ended');
    // Another pass, another team, another account: each its own.
    for (const o of [
      { browserKey: 'b'.repeat(64) },
      { team: `t${'1'.repeat(31)}` },
      { origin: 'https://two.example.com' },
    ])
      expect(await why(o)).toBeNull();
    expect(await why({}, '03')).toBeNull();
    // All of them from before a time: a later time still ends more, an earlier one ends nothing new.
    const all = (before: number) => ({ browserKey: null, before });
    expect(await why(all(NOW))).toBeNull();
    await d.noteEnded(HOST, '02', { ...aPass(), ...all(NOW) });
    await d.noteEnded(HOST, '02', { ...aPass(), ...all(NOW - 5) });
    expect([await why(all(NOW - 1)), await why(all(NOW)), await why(all(NOW + 1))]).toEqual(['ended', 'ended', null]);
  });
  test('ended, then a new pass or another list of what is kept: the card is shown again', async () => {
    const d = new OnceDenials(undefined, () => NOW);
    const some = 'b'.repeat(64);
    const why = (o: object = {}) => d.teamEndRefusal(HOST, '02', { ...aPass(), ...o });
    const did = (o: object = {}) => d.noteEnded(HOST, '02', { ...aPass(), ...o });
    const all = { browserKey: null, before: NOW };
    // Keeping some, then nothing, or the other way: each is its own End. The very same one is not asked twice.
    await did({ keep: some });
    await did({ ...all, keep: some });
    expect([await why({ keep: some }), await why(), await why({ ...all, keep: some }), await why(all)]).toEqual([
      'ended',
      null,
      'ended',
      null,
    ]);
    await did();
    await did(all);
    expect([await why(), await why(all)]).toEqual(['ended', 'ended']);
    // A pass for another key: this key's stays ended, but "all before" may now mean more.
    await d.notePass(HOST, '02', aPass(2));
    expect([await why(), await why(all), await why({ ...all, keep: some })]).toEqual(['ended', null, null]);
    // Another account's, or another team's, is nothing to do with it.
    await d.notePass(HOST, '03', aPass());
    await d.notePass(HOST, '02', { ...aPass(), team: `t${'1'.repeat(31)}` });
    expect(await why()).toBe('ended');
    await d.notePass(HOST, '02', aPass());
    expect([await why(), await why({ keep: some })]).toEqual([null, null]);
  });
});
