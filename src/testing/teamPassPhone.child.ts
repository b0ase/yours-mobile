/**
 * The phone, whole but for its screen: the in-app browser's own answerBrowserRequest (handleSiteCall), the real hub and
 * chrome shim, and the real background.worker.ts, which loads background.ts, with a throwaway wallet. Only the native
 * parts are stood in for: Face ID says yes, and an overlay is a note of the address it was opened with. Run on its own
 * (mobile/teamPassPhone.test.ts). Prints one line of JSON.
 */
import 'fake-indexeddb/auto';
import type { BundleRequest } from '../services/permissionBundle';

const store = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
/** What the worker's own messages and listener are on a phone: its scope, which has no window or document. */
let toWorker: (e: { data: unknown }) => void = () => undefined;
let fromWorker: (data: unknown) => void = () => undefined;
Object.assign(globalThis, {
  self: globalThis,
  sessionStorage: store,
  localStorage: store,
  postMessage: (data: unknown) => fromWorker(data),
  addEventListener: (what: string, f: typeof toWorker) => {
    if (what === 'message') toWorker = f;
  },
  removeEventListener: () => undefined,
  fetch: async (u: unknown) =>
    String(u).endsWith('/status.json')
      ? new Response(JSON.stringify({ paused: [] }), { status: 200 })
      : new Response('', { status: 404 }),
});
const said = console.log;
for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const)
  console[k] = (...a: unknown[]) => void (process.env.LOUD && process.stderr.write(`${a.map(String).join(' ')}\n`));

const { answerTo, argsFor, checksOut, end, pass, throwawayWallet } = await import('./teamPassKit');
const { ProtoWallet } = await import('@bsv/sdk');
const { Hub } = await import('../mobile/hub');
const { createChromeShim } = await import('../mobile/chromeShim');
const { INTERNAL_ORIGIN, MOBILE_EXTENSION_ID } = await import('../mobile/protocol');
const { __setSiteGateForTests, answerBrowserRequest, initDappBrowser } = await import('../mobile/dappBrowser');

// Every signature made under the team protocol, however it came about.
const signed: string[] = [];
const sign = ProtoWallet.prototype.createSignature;
ProtoWallet.prototype.createSignature = function (this: InstanceType<typeof ProtoWallet>, a, ...rest) {
  if (String(a.protocolID?.[1]).trim().toLowerCase() === 'sign team work') signed.push(a.keyID);
  return sign.call(this, a, ...rest);
};

const { local, session, identityKey } = await throwawayWallet();
const rootUrl = 'https://localhost/';
const overlays = new Map<number, string>();
const opened: string[] = [];
let ids = 0;
const hub = new Hub(
  async (op, [a]) => {
    if (op === 'windows.create') {
      const url = String((a as { url: string }).url);
      overlays.set(++ids, url);
      opened.push(url);
      return { id: ids, type: 'popup', tabs: [{ id: ids, windowId: ids, url }] };
    }
    if (op === 'windows.remove') return void overlays.delete(a as number);
    if (op === 'windows.getAll') return [...overlays].map(([id, url]) => ({ id, type: 'popup', tabs: [{ id, url }] }));
    if (op === 'windows.get' || op === 'windows.update') {
      const url = overlays.get(a as number);
      if (!url) throw new Error(`No window with id: ${String(a)}.`);
      return { id: a, type: 'popup', tabs: [{ id: a, url }] };
    }
    return undefined;
  },
  { load: async () => ({}), apply: async () => undefined },
  { persistSession: false },
);
/** main.ts attachContext. */
const attach = (id: string, sender: { id: string; url: string; origin: string }) => {
  const { chrome, receive } = createChromeShim({
    post: (json) => queueMicrotask(() => void hub.handle(id, JSON.parse(json))),
    parse: JSON.parse,
    rootUrl,
    version: '0',
    timers: { setInterval, setTimeout, clearInterval } as never,
  });
  hub.register(id, { post: (json) => setTimeout(() => receive(json), 0), sender });
  return chrome as {
    runtime: { sendMessage(m: object): Promise<Record<string, unknown>>; onMessage: { addListener(f: unknown): void } };
    storage: Record<'local' | 'session', { set(o: object): Promise<void> }>;
  };
};
const inside = (page: string) => ({ id: MOBILE_EXTENSION_ID, url: rootUrl + page, origin: INTERNAL_ORIGIN });

hub.register('background', {
  post: (json) => setTimeout(() => toWorker({ data: json }), 0),
  sender: inside('background.js'),
});
const ready = new Promise<void>((done, fail) => {
  fromWorker = (data) => {
    if (typeof data === 'string') return void hub.handle('background', JSON.parse(data));
    const d = data as { t?: string; message?: string };
    if (d?.t === 'ready') {
      hub.markBackgroundReady();
      done();
    } else if (d?.t === 'error') fail(new Error(d.message));
  };
});
const main = attach('main', inside('index.html'));
await main.storage.local.set(local);
await main.storage.session.set(session);
await import('../mobile/background.worker');
toWorker({ data: { t: 'init', rootUrl, version: '0', sharedEnvelopeLock: false } });
await ready;

const gate: string[] = [];
__setSiteGateForTests(
  {
    check: async (_o: string, call: string) => {
      gate.push(call);
      return 'biometric' as const;
    },
    lastVerification: () => null as never,
  },
  () => 60_000,
);
initDappBrowser(((id: string, origin: string, url: string) =>
  attach(id, { id: MOBILE_EXTENSION_ID, url, origin })) as never);
/** The approval page in its overlay; it hears of a card that comes while it is open. */
const sheet = attach('frame-1', inside('prompt.html'));
const told: string[] = [];
sheet.runtime.onMessage.addListener((m: { action?: string; requestID?: string }) => {
  if (m?.action === 'SHOW_PROMPT' && m.requestID) told.push(m.requestID);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HTTP = 'http://localhost:4795';
type Reply = { success: boolean; code?: string; error?: string; data?: { signature?: number[] } };
/** What native hands over for a call from the page in the browser, and what it hands back. */
const browser = async (origin: string, type: string, params: object): Promise<Reply> =>
  JSON.parse(
    await answerBrowserRequest({ origin, url: `${origin}/`, payload: JSON.stringify({ type, params, tap: true }) }),
  );

const seen = new Set<string>();
const card = async (wait = 2000): Promise<{ id: string; kind: string; items: BundleRequest[] } | undefined> => {
  for (let t = 0; t < wait; t += 20, await sleep(20)) {
    const next = [
      ...opened.map((u) => new URL(u).searchParams),
      ...told.map((id) => new URLSearchParams({ kind: 'bundle', requestID: id })),
    ].find((q) => q.get('requestID') && !seen.has(q.get('requestID')!));
    if (!next) continue;
    const [id, kind] = [next.get('requestID')!, next.get('kind') ?? ''];
    seen.add(id);
    const r = await sheet.runtime.sendMessage({ action: 'GET_PROMPT_PAYLOAD', kind, requestID: id });
    const p = (r.data ?? r) as { request?: { items?: BundleRequest[] }; items?: BundleRequest[] };
    return { id, kind, items: p.request?.items ?? p.items ?? [] };
  }
  return undefined;
};
const yes = (c: { id: string; items: BundleRequest[] }) => sheet.runtime.sendMessage(answerTo(c.id, c.items, 'allow'));

const out: Record<string, unknown> = {};
for (const [name, t] of [
  ['pass', pass(HTTP)],
  ['end', end('https://editor.example.com')],
] as const) {
  signed.length = 0;
  const asked = browser(t.origin, 'createSignature', argsFor(t));
  const c = await card();
  if (!c) {
    out[name] = { card: null, reply: await asked };
    continue;
  }
  // Two taps at once, then more yeses for the same id, in both forms the background knows.
  const first = yes(c);
  const second = yes(c);
  const r = await asked;
  const answers = [await first, await second, await yes(c)].map((a) => a.success);
  await sheet.runtime
    .sendMessage({ action: 'PERMISSION_RESPONSE', requestID: c.items[0].requestID, granted: true })
    .catch(() => undefined);
  await sleep(200);
  out[name] = {
    kind: c.kind,
    items: c.items,
    words: t,
    checksOut: await checksOut(t, identityKey, r.data?.signature),
    signed: signed.length,
    answers,
  };
}

// Anything else under the protocol: no card of any sort.
signed.length = 0;
const t = pass('https://other.example.net');
const { protocolID, keyID, counterparty } = argsFor(t);
const bare = { protocolID, keyID, counterparty };
const others = [];
for (const [type, params] of [
  ['createSignature', { ...argsFor(t), data: [1, 2, 3] }],
  ['createSignature', { ...argsFor(t), protocolID: [protocolID[0], `${String(protocolID[1])} `] }],
  ['getPublicKey', bare],
  ['createHmac', { ...bare, data: [1] }],
  ['encrypt', { ...bare, plaintext: [1] }],
] as const) {
  others.push((await browser(t.origin, type, params)).success);
}
out.others = { replies: others, card: (await card(400)) ?? null, signed: signed.length };
// A true text with fields of its own beside it is the team card, with nothing of the page's.
const extra = browser(t.origin, 'createSignature', {
  ...argsFor(t),
  teamPass: { words: end(t.origin) },
  oneUse: false,
});
const c = await card();
out.extra = { items: c?.items.map((i) => [i.requestID.startsWith('once:team:'), i.teamPass?.words.kind]) };
if (c) await sheet.runtime.sendMessage(answerTo(c.id, c.items, 'notNow'));
out.extraReply = { code: (await extra).code, signed: signed.length };
out.gate = [...new Set(gate)];

said(`RESULT ${JSON.stringify(out)}`);
process.exit(0);
