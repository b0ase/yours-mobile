import { afterAll, expect, test } from 'bun:test';
import { PrivateKey } from '@bsv/sdk';
import { reduce, type ServerCall } from './machine';

/** The real call controller, with a pretend network: calling somebody back while names are still being looked up. */
const kept = new Map<string, string>();
const realFetch = globalThis.fetch;
const realStorage = (globalThis as { localStorage?: unknown }).localStorage;
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => void kept.set(k, v),
  removeItem: (k: string) => void kept.delete(k),
};
const someone = () => PrivateKey.fromRandom().toPublicKey().toString();
const ZOE = someone();
const ANN = someone();
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const PAY = 'https://pay.bwallet.space/api/paymail';
const net = {
  incoming: [] as Partial<ServerCall>[],
  placed: 0,
  ended: [] as string[],
  names: [] as (() => void)[],
  block: { status: 200, data: {} as object },
  declined: [] as string[],
};
let slowPlace: Promise<void> | null = null;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes('/wallet-calls/session'))
    return json({ token: 't', identity_key: ME, expires_at: new Date(Date.now() + 1e7).toISOString() });
  if (/\/wallet-calls$/.test(url)) {
    if (init?.method !== 'POST') return json({ incoming: net.incoming, recent: [] });
    const id = `out-${++net.placed}`;
    await slowPlace;
    return json({ call: { id } }, 201);
  }
  if (url.endsWith('/wallet-calls/blocks')) {
    const { status, data } = net.block;
    if (status === 200 && !('ring_ended' in data)) net.incoming = [];
    return json(data, status);
  }
  const act = /\/wallet-calls\/([^/]+)$/.exec(url);
  if (act && init?.method === 'POST') {
    const { action } = JSON.parse(String(init.body)) as { action: string };
    net.incoming = net.incoming.filter((c) => c.id !== act[1]);
    if (action === 'end') net.ended.push(act[1]);
    if (action === 'decline') net.declined.push(act[1]);
    return json({ call: { id: act[1] } });
  }
  if (url.includes('/.well-known/bsvalias'))
    return json({
      bsvalias: '1.0',
      capabilities: {
        pki: `${PAY}/id/{alias}@{domain.tld}`,
        '2a40af698840': `${PAY}/p2p/{alias}@{domain.tld}`,
        '5c55a7fdb7bb': `${PAY}/beef/{alias}@{domain.tld}`,
      },
    });
  if (url.includes('/id/zoe@bwalletx.com')) {
    await new Promise<void>((go) => net.names.push(go));
    return json({ bsvalias: '1.0', handle: 'zoe@bwalletx.com', pubkey: ZOE });
  }
  return json({}, 404); // no media, no price list
}) as typeof fetch;

const ME = `02${'1'.repeat(64)}`;
const S = await import('./store');
const until = async (what: () => unknown) => {
  for (let i = 0; i < 300 && !what(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(!!what()).toBe(true);
};
const wallet = { getPublicKey: async () => ({ publicKey: ME }), createSignature: async () => ({ signature: [1] }) };
/** With nothing going on it asks for calls every 4 s: started once there is one, so that no test waits for the next time. */
const start = () => S.startCalls({ wallet } as unknown as Parameters<typeof S.startCalls>[0], () => ME);
afterAll(() => {
  S.stopCalls();
  globalThis.fetch = realFetch;
  (globalThis as { localStorage?: unknown }).localStorage = realStorage;
});
const phase = () => S.getSnapshot().call.phase;
const answerNames = () => net.names.splice(0).forEach((go) => go());

test('declined, then called back while the names are slow: it rings, and doesn’t stay on “Calling…”', async () => {
  net.incoming = [
    { id: 'in-1', peer_key: ZOE, peer_label: '$zoe', direction: 'incoming', status: 'ringing' } as Partial<ServerCall>,
  ];
  start();
  await until(() => phase() === 'incoming' && net.names.length === 1);
  await S.decline();
  void S.dial({ key: ZOE, label: '$zoe', verified: false });
  await until(() => phase() === 'dialing' && net.names.length === 2);
  // The look-up for the call that was declined is answered now: it names the same person on the call that is made.
  net.names.shift()!();
  await until(() => {
    const c = S.getSnapshot().call;
    return 'peer' in c && c.peer.verified;
  });
  expect(phase()).toBe('dialing');
  answerNames();
  await until(() => net.placed === 1);
  await until(() => !['dialing', 'ringing-out'].includes(phase())); // no call room here, so it ends
}, 15_000);

test('hung up while the call was being placed, then called again: the first is ended there and never taken for the second', async () => {
  start();
  await S.hangUp(); // whatever the test before left
  net.names.length = 0;
  net.incoming = [];
  const id = `out-${net.placed + 1}`;
  let go = () => {};
  slowPlace = new Promise<void>((r) => (go = r));
  void S.dial({ key: ZOE, label: 'x', verified: false });
  await until(() => id === `out-${net.placed}`);
  await S.hangUp();
  void S.dial({ key: ANN, label: '$zoe', verified: false });
  await until(() => phase() === 'dialing' && net.names.length === 1);
  go();
  slowPlace = null;
  await until(() => net.ended.includes(id));
  const now = S.getSnapshot().call;
  expect(now.phase).toBe('dialing');
  expect('peer' in now && now.peer.key).toBe(ANN);
  expect('callId' in now).toBe(false);
  await S.hangUp();
  answerNames();
}, 15_000);

test('blocking somebody who is ringing: it stops here whatever the server says, and is declined there when it still rings', async () => {
  S.stopCalls();
  for (const [n, [status, data, told]] of (
    [
      [200, { ok: true }, false],
      [200, { ok: true, ring_ended: false }, true],
      [500, { error: 'no' }, true],
    ] as const
  ).entries()) {
    const id = `block-${n}`;
    net.block = { status, data };
    net.declined = [];
    net.incoming = [
      { id, peer_key: ZOE, peer_label: null, direction: 'incoming', status: 'ringing' } as Partial<ServerCall>,
    ];
    start();
    await until(() => phase() === 'incoming');
    const said = await S.blockCaller({ key: ZOE, label: 'x', verified: false }).then(
      () => 'blocked',
      () => 'not blocked',
    );
    expect([phase(), said, net.declined]).toEqual([
      'ended',
      status === 200 ? 'blocked' : 'not blocked',
      told ? [id] : [],
    ]);
    S.dismiss();
    S.stopCalls();
  }
}, 15_000);

test('a name that comes late is only ever put on the same person', () => {
  const peer = { key: ZOE, label: 'x', verified: false };
  const on = reduce({ phase: 'idle' }, { type: 'DIAL', peer: { ...peer, key: ME } });
  expect(reduce(on, { type: 'NAMED', peer })).toBe(on);
});
