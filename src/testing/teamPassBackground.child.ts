/**
 * The real background.ts with a real wallet (throwaway 12 words) on a stubbed chrome: a site's message comes in as Chrome
 * hands it over, and everything from there to the signature is the wallet's own code, showPermissionPrompt included. The
 * card is answered as BundleSheet.tsx answers one. Run on its own (services/teamPass.background.test.ts), as background.ts
 * keeps timers and state of its own. Prints one line of JSON.
 */
import 'fake-indexeddb/auto';
import type { BundleRequest } from '../services/permissionBundle';
import type { TeamWords } from '../services/teamPass';

type Store = Record<string, unknown>;
type Fn = (...a: never[]) => unknown;
const local: Store = {};
const session: Store = {};
const pick = (s: Store, keys: unknown) => {
  if (keys === null || keys === undefined) return structuredClone(s);
  const out: Store = {};
  for (const k of typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys as object))
    if (k in s) out[k] = structuredClone(s[k]);
  return out;
};
const area = (s: Store) => ({
  get: (keys: unknown, cb?: (r: Store) => void) => (cb ? cb(pick(s, keys)) : Promise.resolve(pick(s, keys))),
  set: (obj: Store, cb?: () => void) => {
    Object.assign(s, structuredClone(obj));
    return cb ? cb() : Promise.resolve();
  },
  remove: (keys: string | string[], cb?: () => void) => {
    for (const k of typeof keys === 'string' ? [keys] : keys) delete s[k];
    return cb ? cb() : Promise.resolve();
  },
});
const onMessage: Fn[] = [];
const quiet = { addListener: () => undefined, removeListener: () => undefined };
/** The cards the wallet put up, in order: in a window of its own, or told to the one already open. */
const cards: string[] = [];
const up = (id: unknown) => void (typeof id === 'string' && !cards.includes(id) && cards.push(id));
let openWindow: number | undefined;
/** Chrome's calls answer by callback or by promise. */
const both =
  <A extends unknown[], T>(f: (...a: A) => T) =>
  (...a: unknown[]) => {
    const cb = typeof a.at(-1) === 'function' ? (a.pop() as (r: T) => void) : undefined;
    const r = f(...(a as A));
    return cb ? void setTimeout(() => cb(r), 0) : Promise.resolve(r);
  };
const ID = 'abcdefghijklmnopabcdefghijklmnop';
const chromeStub = {
  runtime: {
    id: ID,
    lastError: undefined,
    getURL: (p: string) => `chrome-extension://${ID}/${p}`,
    getManifest: () => ({ version: '0', manifest_version: 3 }),
    sendMessage: both((m: { action?: string; requestID?: string }) => {
      if (m?.action === 'SHOW_PROMPT') up(m.requestID);
      return undefined;
    }),
    onMessage: { addListener: (f: Fn) => void onMessage.push(f) },
    onConnect: quiet,
    onInstalled: quiet,
    onStartup: quiet,
    onSuspend: quiet,
    onMessageExternal: quiet,
    onUpdateAvailable: quiet,
  },
  storage: { local: area(local), session: area(session), onChanged: quiet },
  alarms: { create: () => undefined, clear: async () => true, get: async () => undefined, onAlarm: quiet },
  windows: {
    create: both((o: { url: string }) => {
      up(new URL(String(o.url)).searchParams.get('requestID'));
      return { id: (openWindow = (openWindow ?? 0) + 1), tabs: [] };
    }),
    remove: both(() => undefined),
    update: both(() => undefined),
    get: both((id: number) => ({ id, tabs: [] })),
    getAll: both(() => []),
    getCurrent: both(() => ({ id: 0 })),
    getLastFocused: both(() => ({ id: 0, left: 0, top: 0, width: 1000, height: 800 })),
    onRemoved: quiet,
    onFocusChanged: quiet,
  },
  tabs: {
    query: async () => [],
    get: async () => undefined,
    sendMessage: async () => undefined,
    onRemoved: quiet,
    onUpdated: quiet,
    onActivated: quiet,
  },
  action: { onClicked: quiet, setBadgeText: async () => undefined, setPopup: async () => undefined },
};
Object.assign(globalThis, {
  chrome: chromeStub,
  fetch: async (u: unknown) =>
    String(u).endsWith('/status.json')
      ? new Response(JSON.stringify({ paused: [] }), { status: 200 })
      : new Response('', { status: 404 }),
});

// Only now: @bsv/sdk keeps the fetch it finds when it is first loaded, and nothing here may reach the network.
const { answerTo, argsFor, checksOut, end, pass, throwawayWallet } = await import('./teamPassKit');
const { TEAM_PASS_PROTOCOL } = await import('../services/teamPass');

const said = console.log;
for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const)
  console[k] = (...a: unknown[]) => void (process.env.LOUD && process.stderr.write(`${a.map(String).join(' ')}\n`));

const open = await throwawayWallet();
const identityKey = open.identityKey;
Object.assign(local, open.local);
Object.assign(session, open.session);
await import('../background');
if (process.env.LOUD) process.stderr.write(`listeners ${onMessage.length}\n`);

type Reply = Record<string, unknown> & { success?: boolean; error?: string; code?: string; data?: unknown };
const send = (message: object, sender: object) =>
  new Promise<Reply>((done) => {
    for (const f of onMessage) (f as (...a: unknown[]) => unknown)(message, sender, done);
  });
const tap = (o: Record<string, unknown> = {}, site = 'https://editor.example.com') => ({
  id: ID,
  origin: site,
  url: `${site}/film`,
  frameId: 0,
  documentLifecycle: 'active',
  documentId: 'doc',
  tab: { id: 7, windowId: 1, url: `${site}/film` },
  ...o,
});
const wallet = { id: ID, origin: `chrome-extension://${ID}`, url: `chrome-extension://${ID}/prompt.html` };

const SITE = 'https://editor.example.com';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const callFor = (t: TeamWords, more: object = {}) => ({
  action: 'createSignature',
  originator: new URL(t.origin).host,
  params: { ...argsFor(t), ...more },
});
const page = (t: TeamWords, sender: Record<string, unknown> = {}, more: object = {}) =>
  send(callFor(t, more), tap(sender, t.origin));
const short = (r: Reply) => ({ success: r.success, code: r.code, error: r.error });

type Card = { id: string; items: BundleRequest[] };
const showing = async (id: string): Promise<Card | undefined> => {
  const r = await send({ action: 'GET_PROMPT_PAYLOAD', kind: 'bundle', requestID: id }, wallet);
  const p = (r.data ?? r) as { request?: { items?: BundleRequest[] }; payload?: { items?: BundleRequest[] } };
  const items = p.request?.items ?? p.payload?.items ?? (p as { items?: BundleRequest[] }).items;
  return items ? { id, items } : undefined;
};
let seen = 0;
/** The next card the wallet put up, or undefined when none came. */
const card = async (wait = 1500): Promise<Card | undefined> => {
  for (let t = 0; t < wait; t += 20) {
    if (cards.length > seen) return showing(cards[seen++]);
    await sleep(20);
  }
  return undefined;
};
const answer = (c: Card, choice: 'allow' | 'notNow' | 'block') => send(answerTo(c.id, c.items, choice), wallet);
const valid = (t: TeamWords, r: Reply) =>
  checksOut(t, identityKey, (r.data as { signature?: number[] } | undefined)?.signature);

const out: Record<string, unknown> = {};
const run = async (name: string, f: () => Promise<unknown>) => {
  out[name] = await f().catch((e: unknown) => `threw ${String(e)}`);
};
const kindsOf = (c?: Card) => c?.items.map((i) => i.teamPass?.words.kind ?? i.usageType);

for (const [name, t] of [
  ['pass', pass(SITE)],
  ['end', end(SITE)],
] as const)
  await run(name, async () => {
    const asked = page(t);
    const c = await card();
    if (c) await answer(c, 'allow');
    const r = await asked;
    return { card: kindsOf(c), once: c?.items[0].requestID.startsWith('once:team:'), signed: await valid(t, r) };
  });

// A pass that was taken, ended in ten teams one after another: more than the cards a minute allowed otherwise. Then no
// more cards for a while, whatever the answers were.
await run('tenEnds', async () => {
  let signed = 0;
  const origin = 'https://many.example';
  for (let i = 0; i < 10; i++) {
    const t = end(origin);
    const asked = page(t);
    const c = await card();
    if (c) await answer(c, 'allow');
    if (await valid(t, await asked)) signed++;
  }
  const next = short(await page(end(origin)));
  return { signed, next, card: kindsOf(await card(300)) };
});
// These come before the many that are refused: only six cards a minute, all sites together.
const other = 'https://shop.example.org';
await run('withIdentity', async () => {
  const t = pass(other);
  const asked = page(t);
  const who = send(
    { action: 'getPublicKey', originator: 'shop.example.org', params: { identityKey: true } },
    tap({}, other),
  );
  const c = await card();
  if (c) await answer(c, 'allow');
  return {
    card: kindsOf(c),
    signed: await valid(t, await asked),
    who: ((await who).data as { publicKey?: string })?.publicKey === identityKey,
    another: kindsOf(await card(500)),
  };
});

// Ended already: the very same End gets no card. A No, another list of what is kept, or a new pass for that key: it does.
await run('endedTwice', async () => {
  const origin = 'https://twice.example';
  const { browserKey } = end(origin);
  const again = (keep?: string) => ({ ...end(origin), browserKey, ...(keep ? { keep } : {}) });
  const seenNow: unknown[] = [];
  for (const [t, choice] of [
    [again('b'.repeat(64)), 'notNow'],
    [again('b'.repeat(64)), 'allow'],
    [again('b'.repeat(64)), 'allow'],
    [again(), 'allow'],
    [again(), 'allow'],
    [pass(origin, { browserKey }), 'allow'],
    [again(), 'allow'],
    [again(), 'allow'],
  ] as const) {
    const asked = page(t);
    const c = await card(400);
    if (c) await answer(c, choice);
    const r = await asked;
    seenNow.push([t.kind, !!c, (await valid(t, r)) ? 'signed' : short(r).error]);
  }
  return seenNow;
});

// One question at a time for a site; the rest are refused without a card.
await run('fourAtOnce', async () => {
  const four = [pass(SITE), pass(SITE), end(SITE), pass(SITE)].map((t) => page(t).then(short));
  const c = await card();
  const refused = await Promise.race([Promise.all(four.slice(1)), sleep(1000)]);
  if (c) await answer(c, 'notNow');
  return { card: kindsOf(c), first: await four[0], refused, another: kindsOf(await card(500)) };
});
await run('passAfterNotNow', async () => ({ r: short(await page(pass(SITE))), card: kindsOf(await card(300)) }));
// An end is not held back by that, may be tried again at once, and three that came to nothing are the most.
await run('endsRefused', async () => {
  const cards: unknown[] = [];
  const replies: unknown[] = [];
  for (let i = 0; i < 5; i++) {
    const asked = page(end(SITE));
    const c = await card(600);
    cards.push(kindsOf(c) ?? null);
    if (c) await answer(c, 'notNow');
    replies.push(short(await asked).code);
  }
  return { cards, replies };
});

// Frames the wallet does not deal with, and a site inside another: refused before anything is asked.
await run('frames', async () => {
  const replies = [];
  for (const s of [
    { frameId: 3, documentLifecycle: 'prerender' },
    { frameId: 3, tab: { id: 7, windowId: 1, url: 'http://editor.example.com/' } },
    { frameId: 3, tab: { id: 7, windowId: 1, url: 'https://elsewhere.example.net/' } },
  ])
    replies.push(short(await page(pass('https://frame.example.net'), s)));
  return { replies, card: kindsOf(await card(300)) };
});

// What a page adds of its own is not looked at, and no other call gets a card under the protocol.
await run('forged', async () => {
  const t = pass('https://forger.example.net');
  const sheet = { words: t, account: identityKey };
  const p = { protocolID: [...TEAM_PASS_PROTOCOL], keyID: argsFor(t).keyID, counterparty: 'anyone' };
  const from = tap({}, t.origin);
  const at = { originator: 'forger.example.net' };
  const replies = [];
  for (const m of [
    { action: 'getPublicKey', params: { ...p, teamPass: sheet, requestID: 'once:team:1' } },
    { action: 'createHmac', params: { ...p, data: [1], teamPass: sheet } },
    { action: 'createSignature', params: { ...p, data: [1], teamPass: sheet, requestID: 'once:team:1' } },
    {
      action: 'createSignature',
      params: { ...callFor(t).params, protocolID: [TEAM_PASS_PROTOCOL[0], 'Sign Team Work'], teamPass: sheet },
    },
  ])
    replies.push((await send({ ...at, ...m, teamPass: sheet, requestID: 'once:team:1' }, from)).success);
  return { replies, card: kindsOf(await card(300)) };
});

await run('blocked', async () => {
  const origin = 'https://pest.example.net';
  const asked = page(end(origin));
  const c = await card();
  if (c) await answer(c, 'block');
  const first = short(await asked);
  return { card: kindsOf(c), first: first.success, again: short(await page(end(origin))).code };
});

said(`RESULT ${JSON.stringify(out)}`);
process.exit(0);
