/**
 * P0 22 Nov 2026 (owner): "signing in with bwallet doesn't work on the phone … we get the share code and click OK but
 * it doesn't return us to the app, and doesn't connect … it sends us round in loops if we cancel."
 *
 * Site and wallet on ONE phone. The site's tab sleeps while the user is in bWallet (iOS kills its relay socket), so:
 *  - the site leaving the channel must not close the Connect card of a same-phone link (it has `ret`): it is asleep;
 *  - when it rejoins, say hello again (its key may have gone with the frozen socket) as well as ready;
 *  - a link with the site's sign-in challenge (`ln`, `lx`, @bwalletx/connect 0.9.0) signs in on the same card, and the
 *    signature goes with `ready`, and in the return, so the user isn't sent back to the wallet a second time;
 *  - the return to the site happens without an origin proof too (sites on @bwalletx/connect have none): `ret` must be
 *    on the relay-verified origin, so it only ever opens the site the user came from.
 * Same fake WebSocket as staleConnect.test.ts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { BSM, PrivateKey, ProtoWallet, PublicKey, Signature, Utils } from '@bsv/sdk';
import {
  PAIR_VERSION,
  Sealer,
  derivePairNumber,
  deriveSession,
  isSealed,
  pairUrl,
  signPairProofV2,
  type PairLink,
} from '../../pair/protocol';
import { pairWords, type PairSource } from './pairWords';
import { answerLogin, askLogin, currentLogin, dropLogins, loginMessage, LOGIN_PROTOCOL_NAME } from './pairLogin';
import { keepGlobals, stubGlobals } from '../../testing/stubGlobals';

class FakeWS {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeWS[] = [];
  readyState = 1;
  sent: string[] = [];
  onmessage: ((ev: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWS.all.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  deliver(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

const mem = new Map<string, string>();
// The site's origin key: its public half is "published" at HOST/.well-known/bwalletx-pair.json via this fetch stub.
const originKey = PrivateKey.fromRandom();
stubGlobals({
  fetch: async (url: string) =>
    String(url) === 'https://pairtest.example/.well-known/bwalletx-pair.json'
      ? new Response(JSON.stringify({ keys: [originKey.toPublicKey().toString()] }), { status: 200 })
      : new Response('no', { status: 404 }),
  WebSocket: FakeWS,
  localStorage: {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  },
  document: { visibilityState: 'visible', addEventListener: () => undefined },
  chrome: { storage: { local: { set: async () => undefined } } },
});
keepGlobals('localStorage');

const sessions = (await import('./sessions?samePhone' as string)) as typeof import('./sessions');
// handleSiteCall is swapped for this copy of sessions.ts only (no module mock, so nothing leaks to other files).
sessions.setSiteCaller(async () => ({ success: true, data: {} }));
afterAll(() => sessions.__resetPairingForTests());
const { returnHref } = await import('./openReturn');
const settle = () => new Promise<void>((r) => setTimeout(r, 25));
/** Waits until `ok` holds, up to `ms`: a fixed settle is too short on a busy CI runner (sealing is async crypto). */
const until = async (ok: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await ok()) && Date.now() < end) await new Promise<void>((r) => setTimeout(r, 10));
};
const HOST = 'https://pairtest.example';
const root = PrivateKey.fromRandom();
const ROOT_ACCOUNT = root.toPublicKey().toAddress();
sessions.setPairRevoker(async () => true);
sessions.setAgentPairDeps({
  ctx: { wallet: new ProtoWallet(root) } as never,
  currentId: ROOT_ACCOUNT,
  accountCount: 1,
});

const SITE_KEY = PrivateKey.fromRandom().toPublicKey().toString();
let n = 0;
const chan = () => `SAME${String(++n).padStart(18, 'A')}`;
const loginFields = (ms = 120_000) => ({ ln: `nonce_${n}_abcdef`, lx: new Date(Date.now() + ms).toISOString() });

/** Scan a same-phone link (ret, rid; `extra` adds ln/lx) and get the Connect card up. `proven`: signed s2. */
const card = async (extra: Partial<PairLink> = {}, same = true, proven = false, source?: PairSource) => {
  const site = PrivateKey.fromRandom();
  const link: PairLink = {
    v: PAIR_VERSION,
    r: 'relay.bwallet.space',
    c: chan(),
    k: site.toPublicKey().toString(),
    o: HOST,
    e: Math.floor(Date.now() / 1000) + 120,
    ...(same && { ret: `${HOST}/rooms/lounge`, rid: `rid${String(n).padStart(20, 'x')}`, b: 'safari' as const }),
    ...extra,
  };
  if (proven) link.s2 = signPairProofV2({ ...link, ret: link.ret!, rid: link.rid! }, originKey);
  const pending = sessions.beginPairing(pairUrl(link), { source });
  const ws = FakeWS.all.at(-1)!;
  ws.deliver({ t: 'relay', verifiedOrigin: HOST });
  const p = await pending;
  let gone = 0;
  p.onGone(() => gone++);
  const hello = JSON.parse(ws.sent.find((s) => s.includes('"hello"'))!) as { k: string };
  const { key } = await deriveSession(site, hello.k, link.c);
  const siteSealer = new Sealer(key, 'site');
  return { p, ws, link, site, hello, key, siteSealer, gone: () => gone };
};
const sealedFrom = async (ws: FakeWS, sealer: Sealer, from = 0) => {
  const out = [];
  for (const s of ws.sent.slice(from)) {
    const f = JSON.parse(s);
    if (isSealed(f)) out.push(await sealer.open(f));
  }
  return out;
};
/**
 * What the site has received once a `t` frame is there, polled instead of a fixed settle (sealing is async crypto and
 * a busy CI runner is slower than 25 ms). A fresh opener per read: a Sealer refuses a frame it has opened before.
 */
const sealedOnce = async (c: { ws: FakeWS; key: ConstructorParameters<typeof Sealer>[0] }, t: string) => {
  const read = () => sealedFrom(c.ws, new Sealer(c.key, 'site'));
  await until(async () => (await read()).some((m) => m?.t === t));
  return read();
};

describe('same phone: the site tab sleeps', () => {
  test('the Connect card stays when the sleeping site tab drops off the channel', async () => {
    const c = await card();
    c.ws.deliver({ t: 'relay', peer: 'left', role: 'site' });
    await settle();
    expect(c.gone()).toBe(0);
    expect(c.ws.readyState).toBe(1);
  });

  test('a desktop QR (no ret) still closes when the site leaves', async () => {
    const c = await card({}, false);
    c.ws.deliver({ t: 'relay', peer: 'left', role: 'site' });
    await until(() => c.gone() === 1);
    expect(c.gone()).toBe(1);
  });

  test('the site tab rejoining before Connect gets the hello again', async () => {
    const c = await card();
    const before = c.ws.sent.filter((s) => s.includes('"hello"')).length;
    c.ws.deliver({ t: 'relay', peer: 'joined', role: 'site' });
    await until(() => c.ws.sent.filter((s) => s.includes('"hello"')).length > before);
    expect(c.ws.sent.filter((s) => s.includes('"hello"')).length).toBe(before + 1);
  });

  test('after Connect, a rejoining site tab gets hello and ready again', async () => {
    const c = await card();
    await c.p.confirm();
    // A fresh opener each time: a Sealer refuses a frame it has opened before, and this reads the same frames again.
    const readies = async () =>
      (await sealedFrom(c.ws, new Sealer(c.key, 'site'))).filter((m) => m?.t === 'ready').length;
    await until(async () => (await readies()) >= 1);
    const from = c.ws.sent.length;
    c.ws.deliver({ t: 'relay', peer: 'joined', role: 'site' });
    await until(async () => c.ws.sent.slice(from).some((s) => s.includes('"hello"')) && (await readies()) >= 2);
    const later = c.ws.sent.slice(from);
    expect(later.some((s) => s.includes('"hello"'))).toBe(true);
    expect(await readies()).toBeGreaterThanOrEqual(2);
  });
});

describe('same phone: sign in with Connect, and go back', () => {
  test('without an origin proof, the return goes to the verified origin ROOT only (review 22 Nov, 4)', async () => {
    const c = await card();
    expect(c.p.proven).toBe(false);
    expect(c.p.returnPlan?.ret).toBe(`${HOST}/`);
  });

  test('never to a subdomain, a port or another scheme, proven or not (review 22 Nov, 4)', async () => {
    for (const ret of ['https://sub.pairtest.example/', 'https://pairtest.example:8443/', 'http://pairtest.example/']) {
      const c = await card({ ret });
      expect(c.p.returnPlan).toBeNull();
    }
  });

  test('a ret on another host never returns', async () => {
    const c = await card({ ret: 'https://evil.example/x' });
    expect(c.p.returnPlan).toBeNull();
  });

  test('CTO 22 Nov: the sign-in signature goes ONLY in the return; the relay ready says ls:1 and carries none', async () => {
    const lf = loginFields();
    // A valid s2 for this link: also what a script that got its own link signed would hold. It still sees no signature.
    const c = await card(lf, true, true);
    expect(c.p.signIn).toBe(true);
    const back = c.p.takeReturn();
    const r = await c.p.confirm();
    // Over the relay: "signed in, see the return", no signature anywhere.
    const msgs = await sealedOnce(c, 'ready');
    const ready = msgs.find((m) => m?.t === 'ready') as { login?: unknown; ls?: number };
    expect(ready?.ls).toBe(1);
    expect(ready?.login).toBeUndefined();
    expect(msgs.some((m) => JSON.stringify(m).includes('"sig"'))).toBe(false);
    // The return carries the wallet's pairing key and the sealed ready WITH the signature, to the exact origin only.
    expect(r?.wk).toBe(c.hello.k);
    const href = returnHref(back!, 'ios', r ?? undefined);
    const u = new URL(href);
    expect(u.origin + u.pathname).toBe(`${HOST}/`); // review 3: always the root of the relay-seen origin
    const q = new URLSearchParams(u.hash.slice(1));
    expect(q.get('bwx')).toBe('ok');
    expect(q.get('wk')).toBe(c.hello.k);
    const b64 = q.get('f')!.replace(/-/g, '+').replace(/_/g, '/');
    const frame = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (ch) => ch.charCodeAt(0)),
      ),
    );
    const m = (await c.siteSealer.open(frame)) as { t: string; login?: { k: string; sig: string } }; // after the relay ready
    expect(m.t).toBe('ready');
    expect(m.login?.k).toBe(root.toPublicKey().toString());
    // The signature is the login signature the site's verifySignIn checks.
    const { loginMessage } = await import('./pairLogin');
    const { valid } = await new ProtoWallet('anyone')
      .verifySignature({
        protocolID: [2, 'bwallet sign in'],
        keyID: lf.ln,
        counterparty: root.toPublicKey().toString(),
        data: Utils.toArray(loginMessage(HOST, lf.ln, lf.lx), 'utf8'),
        signature: Utils.toArray(m.login!.sig, 'hex'),
      } as never)
      .catch(() => ({ valid: false }));
    expect(valid).toBe(true);
    expect(PublicKey.fromString(m.login!.k)).toBeTruthy();
    expect(Signature).toBeTruthy();
    // A rejoin's ready carries no signature either.
    const from = c.ws.sent.length;
    c.ws.deliver({ t: 'relay', peer: 'joined', role: 'site' });
    await settle();
    expect(c.ws.sent.slice(from).some((x) => x.includes('"sig"'))).toBe(false);
  });

  test('CTO 22 Nov (a): no return possible (a desktop QR, no ret) means no folded sign-in: the separate sheet', async () => {
    const c = await card(loginFields(), false, false);
    expect(c.p.returnPlan).toBeNull();
    expect(c.p.signIn).toBe(false);
  });

  test('an expired or malformed challenge is not signed: plain Connect', async () => {
    const c = await card(loginFields(-1000), true, true);
    expect(c.p.signIn).toBe(false);
    await c.p.confirm();
    const msgs = await sealedOnce(c, 'ready');
    expect((msgs.find((m) => m?.t === 'ready') as { login?: unknown })?.login).toBeUndefined();
    expect((msgs.find((m) => m?.t === 'ready') as { ls?: number })?.ls).toBeUndefined();
  });

  test('No tells the site (it stops waiting) instead of leaving it on the code', async () => {
    const c = await card();
    c.p.cancel();
    const msgs = await sealedOnce(c, 'close');
    expect(msgs.some((m) => m?.t === 'close')).toBe(true);
  });

  test('the sign-in card names the account that will sign in (review 22 Nov, 5)', async () => {
    mem.set(`bwallet.name.${ROOT_ACCOUNT}`, 'b0asex');
    const c = await card(loginFields(), true, true);
    expect(c.p.signInAs).toBe('b0asex');
    mem.delete(`bwallet.name.${ROOT_ACCOUNT}`);
  });

  test('a challenge that expires while the card is up is not signed (review 22 Nov, 3)', async () => {
    const c = await card(loginFields(30_000), true, true);
    expect(c.p.signIn).toBe(true);
    // The clock is moved instead of waited for: a slow machine must not let it expire before the card is up.
    const real = Date.now;
    Date.now = () => real() + 31_000;
    try {
      await c.p.confirm();
      const msgs = await sealedOnce(c, 'ready');
      const ready = msgs.find((m) => m?.t === 'ready') as { login?: unknown; ls?: number } | undefined;
      expect(ready).toBeDefined();
      expect(ready?.login).toBeUndefined();
      expect(ready?.ls).toBeUndefined(); // the signature itself is never on this frame: `ls` is what says one was made
    } finally {
      Date.now = real;
    }
  });

  test('the card closes when its code expires, and Connect after that does nothing (review 22 Nov, 3)', async () => {
    const c = await card({ e: Math.floor(Date.now() / 1000) + 1 });
    await new Promise((r) => setTimeout(r, 2100));
    expect(c.gone()).toBe(1);
    expect(await c.p.confirm()).toBeNull();
    expect(sessions.pairedSites().some((s) => s.c === c.link.c)).toBe(false);
  });

  test('review 3 (1): the wallet ignores origin proofs: a valid s2 never drops the "claims to be" warning', async () => {
    const c = await card(loginFields(), true, true);
    expect(c.p.proven).toBe(false);
    expect(c.p.returnPlan?.ret).toBe(`${HOST}/`);
  });

  test('review 3 (1): the one-tap sign-in needs only a return (no proof); the signature still goes only there', async () => {
    const c = await card(loginFields());
    expect(c.p.proven).toBe(false);
    expect(c.p.signIn).toBe(true);
    const r = await c.p.confirm();
    const msgs = await sealedOnce(c, 'ready');
    expect(msgs.some((m) => JSON.stringify(m).includes('"sig"'))).toBe(false);
    expect(r?.frame).toBeTruthy();
  });

  test('review 3 (2): a one-tap sign-in never arms the silent chat-key (BSM) follow-up over the relay', async () => {
    const lf = loginFields();
    const c = await card(lf);
    await c.p.confirm();
    await sealedOnce(c, 'ready');
    const { loginMessage, takeBsmFollowUp } = await import('./pairLogin');
    const { MESSAGE_SIGNING_PROTOCOL } = await import('@1sat/types');
    const hash = BSM.magicHash(Utils.toArray(loginMessage(HOST, lf.ln, lf.lx), 'utf8'));
    const follow = takeBsmFollowUp(c.link.c, 'createSignature', {
      protocolID: MESSAGE_SIGNING_PROTOCOL,
      keyID: 'identity',
      counterparty: 'self',
      hashToDirectlySign: hash,
    });
    expect(follow).toBe(false); // it gets a sheet like any other signature
  });

  test('review 2 (6): the card signs with the account it opened under; another account open now refuses', async () => {
    const c = await card(loginFields(), true, true);
    sessions.setAgentPairDeps({
      ctx: { wallet: new ProtoWallet(root) } as never,
      currentId: '1AccountBBBBBBBBBBBBBBBBBBBBBBBBBB',
      accountCount: 2,
    });
    const r = await c.p.confirm();
    expect(r).toBeNull();
    expect(c.gone()).toBe(1);
    expect(sessions.pairedSites().some((s) => s.c === c.link.c)).toBe(false);
    sessions.setAgentPairDeps({
      ctx: { wallet: new ProtoWallet(root) } as never,
      currentId: ROOT_ACCOUNT,
      accountCount: 1,
    });
  });

  test('review 4 (L3, CTO): Android browser intents fold; iOS custom schemes never carry the sign-in', async () => {
    // Android: intent:// with an exact package from our own table goes only to that installed browser.
    sessions.setReturnPlatform('android');
    for (const b of ['chrome', 'firefox', 'samsung', 'edge', 'brave', 'opera'] as const) {
      const c = await card({ ...loginFields(), b });
      expect(c.p.signIn).toBe(true);
    }
    // iOS: googlechromes:// / firefox:// are custom schemes any app can register: no fold, the separate sheet.
    sessions.setReturnPlatform('ios');
    for (const b of ['chrome', 'firefox'] as const) {
      const c = await card({ ...loginFields(), b });
      expect(c.p.returnPlan).not.toBeNull(); // it still returns…
      expect(c.p.signIn).toBe(false); // …but the sign-in goes on the separate sheet
    }
    expect((await card({ ...loginFields(), b: 'safari' })).p.signIn).toBe(true); // plain https
    sessions.setReturnPlatform(null);
  });

  test('review 4 (L6): the signing wallet must be the card account; another identity refuses with a plain line', async () => {
    const c = await card(loginFields());
    let message: string | undefined;
    c.p.onGone((m) => (message = m));
    sessions.setAgentPairDeps({
      ctx: { wallet: new ProtoWallet(PrivateKey.fromRandom()) } as never,
      currentId: ROOT_ACCOUNT,
      accountCount: 1,
    });
    const r = await c.p.confirm();
    expect(r).toBeNull();
    expect(message).toBe(sessions.PAIR_ACCOUNT_CHANGED_MESSAGE);
    expect(sessions.pairedSites().some((s) => s.c === c.link.c)).toBe(false);
    sessions.setAgentPairDeps({
      ctx: { wallet: new ProtoWallet(root) } as never,
      currentId: ROOT_ACCOUNT,
      accountCount: 1,
    });
  });

  afterAll(() => {
    for (const s of sessions.pairedSites()) sessions.forget(s.c, false);
  });
});

describe('whose screen the code was on', () => {
  test('a link that asks for a return gets one; the same link read by the camera does not', async () => {
    expect((await card(loginFields(), true, false, 'link')).p).toMatchObject({ from: 'returnLink', signIn: true });
    const c = await card(loginFields(), true, false, 'camera');
    // It asked to be returned to and to sign in on the card: a scanned code gets neither.
    expect(c.p).toMatchObject({ from: 'cameraOdd', signIn: false, returnPlan: null });
    expect(c.p.takeReturn()).toBeNull();
    // Another computer isn't asleep behind the wallet: when it goes, the card goes.
    c.ws.deliver({ t: 'relay', peer: 'left', role: 'site' });
    await until(() => c.gone() === 1);
    expect(c.gone()).toBe(1);
  });
  test('scanned, opened from a link without a return, pasted; nothing said counts as a link', async () => {
    for (const source of ['camera', 'link', 'paste'] as const)
      expect((await card({}, false, false, source)).p.from).toBe(source);
    expect((await card({}, true, false, 'paste')).p.from).toBe('paste');
    expect((await card({}, false)).p.from).toBe('link');
  });
  test('nothing written in a link chooses a card with fewer steps: always a tick, or the number', async () => {
    const fields: Partial<PairLink>[] = [
      { ret: `${HOST}/`, rid: 'fieldsfieldsfieldsfiel' },
      { b: 'safari' },
      loginFields(),
      { nm: 1 },
      { cd: 8 },
      { s: `30${'44'.repeat(20)}`, s2: `30${'44'.repeat(20)}` },
    ];
    const tick = { link: 'I just pressed Connect myself', other: 'That computer is in front of me' };
    try {
      for (const listed of [false, true])
        for (const source of ['camera', 'link', 'paste'] as const)
          for (let mix = 0; mix < 2 ** fields.length; mix++) {
            sessions.setNumberSites(listed ? [HOST] : []);
            const extra = Object.assign({}, ...fields.filter((_, i) => mix & (1 << i))) as Partial<PairLink>;
            const link: PairLink = {
              v: PAIR_VERSION,
              r: 'relay.bwallet.space',
              c: chan(),
              k: SITE_KEY,
              o: HOST,
              e: Math.floor(Date.now() / 1000) + 120,
              ...extra,
            };
            const pending = sessions.beginPairing(pairUrl(link), { source });
            FakeWS.all.at(-1)!.deliver({ t: 'relay', verifiedOrigin: HOST });
            const step = await pending.then(
              (p) => {
                const w = pairWords(p.from, { phone: true, signIn: p.signIn, number: p.number });
                expect(w.title).toMatch(/sign.* in another computer as you\.$/);
                p.cancel();
                return p.number ? 'number' : w.tick;
              },
              (e: Error) => e.message,
            );
            // A listed site: the number or nothing, whatever else its link carries.
            const without = listed ? sessions.NOT_THE_REAL_SITE_MESSAGE : tick[source === 'link' ? 'link' : 'other'];
            expect({ listed, source, extra, step }).toEqual({
              listed,
              source,
              extra,
              step: extra.nm ? (extra.ret ? sessions.MIXED_CODE_MESSAGE : 'number') : without,
            });
          }
    } finally {
      sessions.setNumberSites(null);
    }
  }, 60_000);
  test("the address shown is the relay's, and a code that names another site is refused without repeating its text", async () => {
    const link = {
      v: PAIR_VERSION,
      r: 'relay.bwallet.space',
      c: chan(),
      k: PrivateKey.fromRandom().toPublicKey().toString(),
    };
    const pending = sessions.beginPairing(
      pairUrl({ ...link, o: 'https://named.example', e: Math.floor(Date.now() / 1000) + 120 }),
      { source: 'camera' },
    );
    FakeWS.all.at(-1)!.deliver({ t: 'relay', verifiedOrigin: HOST });
    const m = await pending.then(
      () => '',
      (e: Error) => e.message,
    );
    expect(m).toContain(HOST);
    expect(m).not.toContain('named.example');
  });
  test('every scan has its own new key, also of the same code; only a stored pairing uses its key again', async () => {
    const fixed = { c: chan(), k: PrivateKey.fromRandom().toPublicKey().toString() };
    const a = await card(fixed, false, false, 'camera');
    const b = await card(fixed, false, false, 'camera');
    expect(a.hello.k).not.toBe(b.hello.k);
    expect(a.p.code === b.p.code && a.hello.k === b.hello.k).toBe(false);
    await b.p.confirm();
    const stored = JSON.parse(mem.get('bwallet.pair.sessions')!) as { c: string; phoneKey: string; from?: string }[];
    const s = stored.find((x) => x.c === fixed.c)!;
    expect(PrivateKey.fromHex(s.phoneKey).toPublicKey().toString()).toBe(b.hello.k);
    expect(s.from).toBe('camera');
    // Back from the background: the stored key, the same one, and no card.
    const n0 = FakeWS.all.length;
    b.ws.close();
    sessions.onPairVisibility();
    await until(() => FakeWS.all.length > n0);
    const again = FakeWS.all.find((w, i) => i >= n0 && w.url.includes(fixed.c))!;
    again.onopen?.();
    again.deliver({ t: 'relay', verifiedOrigin: HOST });
    again.deliver({ t: 'relay', peer: 'joined', role: 'site' });
    await until(() => again.sent.some((x) => x.includes('"hello"')));
    expect((JSON.parse(again.sent.find((x) => x.includes('"hello"'))!) as { k: string }).k).toBe(b.hello.k);
    sessions.forget(fixed.c, false);
  });
});

describe('Stop on the sign-in sheet', () => {
  /** The site's sign-in request over the relay, as it comes after Connect. */
  const ask = async (c: Awaited<ReturnType<typeof card>>) => {
    const { ln, lx } = loginFields();
    const params = {
      protocolID: [2, LOGIN_PROTOCOL_NAME],
      keyID: ln,
      counterparty: 'anyone',
      data: Utils.toArray(loginMessage(HOST, ln, lx), 'utf8'),
    };
    c.ws.deliver(await c.siteSealer.seal({ t: 'req', id: `login${n}`, action: 'createSignature', params }));
    await until(() => !!currentLogin());
    return currentLogin()!;
  };
  test('for another computer it says No to the site, ends the pairing and tells the site so', async () => {
    const c = await card({}, false, false, 'camera');
    await c.p.confirm();
    expect(await ask(c)).toMatchObject({ from: 'camera', origin: HOST });
    answerLogin(false);
    const msgs = await sealedOnce(c, 'close');
    expect(msgs.map((m) => m?.t)).toEqual(['ready', 'res', 'close']);
    expect((msgs[1] as { error?: { code: string } }).error?.code).toBe('ERR_PERMISSION_DENIED');
    await until(() => c.ws.readyState === 3);
    expect(c.ws.readyState).toBe(3);
    expect(sessions.pairedSites().some((s) => s.c === c.link.c)).toBe(false);
  });
  test('unpairing the site elsewhere, or locking, takes the sheet down and nothing is signed', async () => {
    const c = await card({}, false, false, 'camera');
    await c.p.confirm();
    await ask(c);
    sessions.forget(c.link.c);
    expect(currentLogin()).toBeNull();
    const d = await card({}, false, false, 'camera');
    await d.p.confirm();
    await ask(d);
    const up = askLogin({ host: 'a.test', origin: 'https://a.test', handle: 'x', proven: false });
    dropLogins();
    expect(currentLogin()).toBeNull();
    expect(await up).toBe(false);
  });
  test('the same for a link that asked for a return: Connect answers in the return, a later sign-in gets this sheet', async () => {
    const c = await card({}, true, false, 'link');
    await c.p.confirm();
    expect(await ask(c)).toMatchObject({ from: 'returnLink' });
    answerLogin(false);
    expect((await sealedOnce(c, 'close')).map((m) => m?.t)).toEqual(['ready', 'res', 'close']);
    expect(sessions.pairedSites().some((s) => s.c === c.link.c)).toBe(false);
  });
});

describe('the number on the page', () => {
  const withNumber = async (extra: Partial<PairLink> = {}) => {
    const c = await card({ nm: 1, ...extra }, false, false, 'camera');
    return { ...c, number: await derivePairNumber(c.site, c.hello.k, c.link.c) };
  };
  const wrongOf = (s: string) => String((Number(s) + 1) % 100).padStart(2, '0');
  const stored = (c: string) => sessions.pairedSites().find((s) => s.c === c);

  test('both sides work out the same two digits (shared test value)', async () => {
    const site = PrivateKey.fromHex('11'.repeat(32));
    const phone = PrivateKey.fromHex('22'.repeat(32));
    const channel = 'AAECAwQFBgcICQoLDA0ODw';
    expect(await derivePairNumber(site, phone.toPublicKey().toString(), channel)).toBe('29');
    expect(await derivePairNumber(phone, site.toPublicKey().toString(), channel)).toBe('29');
    expect((await deriveSession(site, phone.toPublicKey().toString(), channel)).code).toBe('0182');
  });
  test('asked for only when the link says the page shows one', async () => {
    const c = await withNumber();
    expect(c.p.number).toBe(true);
    expect(c.hello).toMatchObject({ nm: 1 });
    c.p.cancel();
    const plain = await card({}, false, false, 'camera');
    expect(plain.p.number).toBe(false);
    expect(plain.hello).not.toHaveProperty('nm');
    plain.p.cancel();
  });
  test('the right number: every ready says so, also when the site rejoins; a reconnect asks nothing', async () => {
    const c = await withNumber();
    expect(c.p.enterNumber(c.number)).toBe(true);
    await c.p.confirm();
    expect(await sealedOnce(c, 'ready')).toMatchObject([{ t: 'ready', nm: 1 }]);
    c.ws.deliver({ t: 'relay', peer: 'joined', role: 'site' });
    const readies = async () => (await sealedFrom(c.ws, new Sealer(c.key, 'site'))).filter((m) => m?.t === 'ready');
    await until(async () => (await readies()).length === 2);
    expect(await readies()).toMatchObject([{ nm: 1 }, { nm: 1 }]);
    const n0 = FakeWS.all.length;
    c.ws.close();
    sessions.onPairVisibility();
    await until(() => FakeWS.all.length > n0);
    const again = FakeWS.all.find((w, i) => i >= n0 && w.url.includes(c.link.c))!;
    again.onopen?.();
    await until(() => again.sent.length > 0);
    expect(again.sent.some((s) => s.includes('"nm"'))).toBe(false); // sealed only
    sessions.forget(c.link.c, false);
  });
  test('Connect does nothing until it was typed', async () => {
    const c = await withNumber();
    expect(await c.p.confirm()).toBeNull();
    expect(stored(c.link.c)).toBeUndefined();
    c.p.cancel();
  });
  test('one wrong try: the site is told, nothing is stored, no second try, and the code is finished here', async () => {
    const c = await withNumber();
    expect(c.p.enterNumber(wrongOf(c.number))).toBe(false);
    expect(c.p.enterNumber(c.number)).toBe(false);
    expect(await c.p.confirm()).toBeNull();
    expect(c.p.goneReason()).toBe(sessions.WRONG_NUMBER_MESSAGE);
    expect(await sealedOnce(c, 'close')).toEqual([{ t: 'close', reason: 'wrong number' }]);
    await until(() => c.ws.readyState === 3);
    expect(stored(c.link.c)).toBeUndefined();
    const n0 = FakeWS.all.length;
    for (const nm of [1, undefined] as const)
      await expect(sessions.beginPairing(pairUrl({ ...c.link, nm }), { source: 'camera' })).rejects.toThrow(
        sessions.PAIR_CODE_USED_MESSAGE,
      );
    expect(FakeWS.all.length).toBe(n0);
  });
});

describe('sites that always need the number', () => {
  const at = async (origin: string, extra: Partial<PairLink>, source: PairSource) => {
    const link: PairLink = {
      v: PAIR_VERSION,
      r: 'relay.bwallet.space',
      c: chan(),
      k: PrivateKey.fromRandom().toPublicKey().toString(),
      o: origin,
      e: Math.floor(Date.now() / 1000) + 120,
      ...extra,
    };
    const n0 = FakeWS.all.length;
    const pending = sessions.beginPairing(pairUrl(link), { source, allowCli: true });
    const ws = FakeWS.all[n0]; // none when the code itself is refused
    ws?.deliver({ t: 'relay', verifiedOrigin: origin });
    const r = await pending.then(
      (p) => ({ number: p.number, error: '', cancel: p.cancel }),
      (e: Error) => ({ number: false, error: e.message, cancel: () => undefined }),
    );
    r.cancel();
    return { ...r, hello: !!ws?.sent.some((s) => s.includes('"hello"')) };
  };
  const ret = (o: string) => ({ ret: `${o}/`, rid: `rid${String(n).padStart(20, 'y')}` });
  const LISTED = 'https://listed.example';

  test('without the number a listed site is refused before the wallet says hello, however the code got here', async () => {
    sessions.setNumberSites([LISTED]);
    try {
      for (const source of ['camera', 'link', 'paste'] as const)
        for (const extra of [{}, ret(LISTED), { ...ret(LISTED), b: 'safari' as const, ...loginFields() }])
          expect(await at(LISTED, extra, source)).toMatchObject({
            error: sessions.NOT_THE_REAL_SITE_MESSAGE,
            hello: false,
          });
      // With it: asked. With it and a return as well, which no page makes: refused.
      for (const source of ['camera', 'link', 'paste'] as const) {
        expect(await at(LISTED, { nm: 1 }, source)).toMatchObject({ error: '', number: true });
        for (const extra of [ret(LISTED), { ret: `${LISTED}/` }, { rid: 'r'.repeat(22) }])
          expect(await at(LISTED, { nm: 1, ...extra }, source)).toMatchObject({
            error: sessions.MIXED_CODE_MESSAGE,
            hello: false,
          });
      }
      expect(await at('https://other.example', {}, 'camera')).toMatchObject({ error: '', number: false });
    } finally {
      sessions.setNumberSites(null);
    }
  });
});
