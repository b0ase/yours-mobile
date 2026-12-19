import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import {
  addressHasHistory,
  addressOf,
  claimFragment,
  deriveDropKey,
  findDropKey,
  keyMatches,
  loadNextIndex,
  mayTakeBack,
  nextDropKey,
  parseClaimLink,
  parseMyDrops,
  parsePublicDrop,
  refusalText,
  saveNextIndex,
  sendBody,
  TextDropsApi,
  ukMobile,
  type Caller,
} from './textDrops';
import { takeTextClaim, takeTextClaimFragment } from './claimStash';
import { sendByText } from './sendByText';

const WIF = 'L1aW4aubDFB7yfras2S1mN3bqg9nwySY8nkoLmJebSLD5BWv3ENZ';
const OPT = 'AbCdEfGhIjKlMnOpQrStUv';
const CODE = 'Xy12_ab-CDefGHij';
const TX = 'a'.repeat(64);

describe('UK mobile numbers only', () => {
  test('normalises the usual ways of writing one', () => {
    for (const s of [
      '07700 900123',
      '07700-900-123',
      '+44 7700 900123',
      '+44 (0)7700 900123',
      '00447700900123',
      '447700900123',
    ])
      expect(ukMobile(s)).toBe('+447700900123');
  });
  test('refuses landlines, other countries and junk', () => {
    for (const s of ['020 7946 0000', '+33612345678', '+1 415 555 0100', '0770090012', 'call me', ''])
      expect(ukMobile(s)).toBeNull();
  });
});

describe('one-time keys come from the seed, so the sender can always take a text back', () => {
  const wallet = new ProtoWallet(PrivateKey.fromRandom());
  test('the same index gives the same key; different indexes differ', async () => {
    const a = await deriveDropKey(wallet, 3);
    const b = await deriveDropKey(wallet, 3);
    const c = await deriveDropKey(wallet, 4);
    expect(a.toWif()).toBe(b.toWif());
    expect(a.toWif()).not.toBe(c.toWif());
  });
  test('another wallet gets other keys', async () => {
    const other = new ProtoWallet(PrivateKey.fromRandom());
    expect((await deriveDropKey(other, 0)).toWif()).not.toBe((await deriveDropKey(wallet, 0)).toWif());
  });
  test('the next key skips addresses the server has already seen', async () => {
    const used = new Set([addressOf(await deriveDropKey(wallet, 0)), addressOf(await deriveDropKey(wallet, 1))]);
    const next = await nextDropKey(wallet, 0, used, async () => false);
    expect(next.n).toBe(2);
    expect(next.address).toBe(addressOf(next.key));
  });
  test('the next key also skips an address with any history on chain', async () => {
    const busy = addressOf(await deriveDropKey(wallet, 0));
    const next = await nextDropKey(wallet, 0, new Set(), async (a) => a === busy);
    expect(next.n).toBe(1);
  });
  test('fails closed: if the chain cannot be asked, no key is handed out', async () => {
    await expect(nextDropKey(wallet, 0, new Set(), async () => null)).rejects.toThrow('Nothing was sent');
  });
  test('history check: confirmed or mempool history counts; an unused address (404) is fresh; errors are "can\'t tell"', async () => {
    const addr = addressOf(PrivateKey.fromRandom());
    // WhatsOnChain script history: /script/<hash>/confirmed/history and /unconfirmed/history
    const fake = (answer: (kind: 'c' | 'u') => { status: number; body?: unknown }) =>
      (async (u: string) => {
        const a = answer(String(u).includes('/unconfirmed/history') ? 'u' : 'c');
        return {
          ok: a.status >= 200 && a.status < 300,
          status: a.status,
          json: async () => a.body,
        } as Response;
      }) as unknown as typeof fetch;
    const opts = (f: typeof fetch) => ({ fetch: f, sleep: async () => undefined, minIntervalMs: 0, attempts: 2 });
    const tx = { tx_hash: TX, height: 1 };
    expect(await addressHasHistory(addr, opts(fake(() => ({ status: 200, body: { result: [] } }))))).toBe(false);
    expect(await addressHasHistory(addr, opts(fake(() => ({ status: 404 }))))).toBe(false);
    expect(
      await addressHasHistory(addr, opts(fake((k) => ({ status: 200, body: { result: k === 'c' ? [tx] : [] } })))),
    ).toBe(true);
    expect(
      await addressHasHistory(
        addr,
        opts(fake((k) => (k === 'u' ? { status: 200, body: { result: [tx] } } : { status: 404 }))),
      ),
    ).toBe(true);
    // fails closed
    expect(
      await addressHasHistory(addr, opts(fake(() => ({ status: 200, body: { result: [], error: 'x' } })))),
    ).toBeNull();
    expect(
      await addressHasHistory(
        addr,
        opts(fake((k) => (k === 'u' ? { status: 200, body: { result: [], error: 'x' } } : { status: 404 }))),
      ),
    ).toBeNull();
    // an error of another type, or an entry with no valid tx_hash, on either side (review of PR #718)
    for (const body of [{ result: [{}] }, { result: [], error: { code: 1 } }]) {
      expect(await addressHasHistory(addr, opts(fake(() => ({ status: 200, body }))))).toBeNull();
      expect(
        await addressHasHistory(addr, opts(fake((k) => (k === 'u' ? { status: 200, body } : { status: 404 })))),
      ).toBeNull();
      expect(
        await addressHasHistory(
          addr,
          opts(fake((k) => (k === 'c' ? { status: 200, body } : { status: 200, body: { result: [] } }))),
        ),
      ).toBeNull();
    }
    expect(await addressHasHistory(addr, opts(fake(() => ({ status: 500 }))))).toBeNull();
    expect(await addressHasHistory(addr, opts(fake(() => ({ status: 200, body: { nope: 1 } }))))).toBeNull();
    expect(await addressHasHistory(addr, opts(fake(() => ({ status: 200, body: [] }))))).toBeNull();
  });
  test('send fails closed: if my list of texts cannot be read, nothing is touched or paid', async () => {
    const touched: string[] = [];
    const ctx = new Proxy({}, { get: (_t, k) => void touched.push(String(k)) }) as never;
    const calls: string[] = [];
    const api = {
      check: async () => void calls.push('check'),
      mine: async () => {
        calls.push('mine');
        throw new Error('offline');
      },
      send: async () => void calls.push('send'),
    } as unknown as TextDropsApi;
    await expect(sendByText(ctx, api, '1Identity', '+447700900123', 5000)).rejects.toThrow('offline');
    expect(calls).toEqual(['check', 'mine']);
    expect(touched).toEqual([]);
  });
  test('send: the list is never read with a fallback, and the server checks the address before the payment', () => {
    const src = readFileSync(join(import.meta.dir, 'sendByText.ts'), 'utf8');
    expect(src).toMatch(/await api\.mine\(\);/);
    expect(src).not.toMatch(/api\.mine\(\)\s*\.catch/);
    const checked = src.indexOf('await api.check(to, amountSats, address)');
    expect(checked).toBeGreaterThan(src.indexOf('nextDropKey('));
    expect(checked).toBeLessThan(src.indexOf('sendBsv.execute('));
  });
  test('find re-derives the key of one of my texts, and only mine', async () => {
    const k = await deriveDropKey(wallet, 7);
    expect((await findDropKey(wallet, addressOf(k), 10))?.toWif()).toBe(k.toWif());
    expect(await findDropKey(wallet, addressOf(PrivateKey.fromRandom()), 10)).toBeNull();
  });
  test('a bad index is refused', async () => {
    await expect(deriveDropKey(wallet, -1)).rejects.toThrow();
    await expect(deriveDropKey(wallet, 1.5)).rejects.toThrow();
  });
  test('the protocol is reserved, so no site can derive these keys', () => {
    const list = readFileSync(join(import.meta.dir, '../../services/reservedProtocolList.ts'), 'utf8');
    expect(list).toContain("[2, 'bwx text drop']");
  });
  test('the next-index hint is stored as a number, never a key', () => {
    const m = new Map<string, string>();
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    expect(loadNextIndex('1Identity', store)).toBe(0);
    saveNextIndex('1Identity', 5, store);
    expect(loadNextIndex('1Identity', store)).toBe(5);
    expect([...m.values()]).toEqual(['5']);
  });
});

describe('the key only ever travels in the #fragment', () => {
  test('the wallet sends k=<WIF> and nothing else', () => {
    expect(claimFragment(WIF)).toBe(`k=${WIF}`);
    expect(() => claimFragment('not-a-key')).toThrow();
  });
  test('a claim link parses code, key and opt-out token from path + fragment', () => {
    expect(parseClaimLink(`/claim/t/${CODE}`, `#k=${WIF}&o=${OPT}`)).toEqual({ code: CODE, wif: WIF, optOut: OPT });
    expect(parseClaimLink(`https://web.bwalletx.com/claim/t/${CODE}`, `#k=${WIF}`)).toEqual({
      code: CODE,
      wif: WIF,
      optOut: null,
    });
  });
  test('a key in the query or path is not accepted, nor anything extra', () => {
    expect(parseClaimLink(`/claim/t/${CODE}?k=${WIF}`, '')).toBeNull();
    expect(parseClaimLink(`/claim/t/${CODE}`, `#k=${WIF}&x=evil`)).toBeNull();
    expect(parseClaimLink(`/claim/t/${CODE}`, '#k=notawif')).toBeNull();
    expect(parseClaimLink('/claim/alice', `#k=${WIF}`)).toBeNull();
  });
  test('the send body carries the fragment, never the key in any other field, and only the listed fields', () => {
    const b = sendBody({
      to: '07700 900123',
      fundedAddress: '1Addr',
      fundingTxid: TX,
      beef: 'beef',
      amountSats: 5000,
      wif: WIF,
    });
    expect(Object.keys(b).sort()).toEqual(['amount_sats', 'beef', 'fragment', 'funded_address', 'funding_txid', 'to']);
    expect(b.to).toBe('+447700900123');
    expect(b.fragment).toBe(`k=${WIF}`);
    expect(
      Object.entries(b)
        .filter(([, v]) => String(v).includes(WIF))
        .map(([k]) => k),
    ).toEqual(['fragment']);
  });
  test('the send body refuses non-UK numbers and out-of-range amounts', () => {
    const base = { fundedAddress: '1Addr', fundingTxid: TX, beef: 'beef', wif: WIF };
    expect(() => sendBody({ ...base, to: '+33612345678', amountSats: 5000 })).toThrow();
    expect(() => sendBody({ ...base, to: '07700900123', amountSats: 999 })).toThrow();
    expect(() => sendBody({ ...base, to: '07700900123', amountSats: 10_000_001 })).toThrow();
  });
  test('the key must be the key of the address the server recorded', () => {
    const addr = addressOf(PrivateKey.fromWif(WIF));
    expect(keyMatches(WIF, addr)).toBe(true);
    expect(keyMatches(WIF, addressOf(PrivateKey.fromRandom()))).toBe(false);
    expect(keyMatches('junk', addr)).toBe(false);
  });
});

describe('start-up stash: the key stays in memory and leaves the address bar', () => {
  test('keeps the link once and clears the fragment', () => {
    const calls: string[] = [];
    takeTextClaimFragment(
      { pathname: `/claim/t/${CODE}`, search: '', hash: `#k=${WIF}&o=${OPT}` },
      { replaceState: (_d: unknown, _t: string, url?: string | URL | null) => void calls.push(String(url)) },
    );
    expect(calls).toEqual([`/claim/t/${CODE}`]);
    expect(takeTextClaim('otherCode12')).toBeNull();
    expect(takeTextClaim(CODE)).toEqual({ code: CODE, wif: WIF, optOut: OPT });
    expect(takeTextClaim(CODE)).toBeNull();
  });
  test('the stash never writes storage', () => {
    const src = readFileSync(join(import.meta.dir, 'claimStash.ts'), 'utf8');
    expect(src).not.toMatch(/localStorage|sessionStorage|secureSet|indexedDB/);
  });
});

describe('server calls', () => {
  const rec = () => {
    const calls: { method: string; path: string; body?: Record<string, unknown>; auth?: boolean }[] = [];
    const call: Caller = async (method, path, body, auth) => {
      calls.push({ method, path, body, auth });
      return {};
    };
    return { calls, api: new TextDropsApi(call) };
  };
  test('stop texts needs the token from the text; texts back on is a signed-in call with no link', async () => {
    const { calls, api } = rec();
    await api.stopTexts(CODE, OPT);
    await api.textsOn();
    expect(calls[0]).toEqual({
      method: 'POST',
      path: `/api/public/sms-drops/${CODE}/opt-out`,
      body: { token: OPT },
      auth: false,
    });
    expect(calls[1].path).toBe('/api/bitsign/me/phone/texts-on');
    expect(calls[1].auth).toBeUndefined();
  });
  test('the preflight check sends the number and amount only', async () => {
    const { calls, api } = rec();
    await api.check('+447700900123', 5000);
    expect(calls[0].body).toEqual({ to: '+447700900123', amount_sats: 5000 });
  });
  test('my texts: a malformed answer throws, so a send stops instead of reading "no texts yet"', async () => {
    for (const bad of [{}, null, { drops: 'x' }, { drops: { 0: {} } }, { error: 'down' }]) {
      const api = new TextDropsApi(async () => bad);
      await expect(api.mine()).rejects.toThrow('Nothing was sent');
    }
    const ok = new TextDropsApi(async () => ({ testing: false, drops: [] }));
    expect((await ok.mine()).drops).toEqual([]);
  });
  test('the second check also sends the address about to be paid, for the server to refuse a reused one', async () => {
    const { calls, api } = rec();
    await api.check('+447700900123', 5000, '1Fresh');
    expect(calls[0].body).toEqual({ to: '+447700900123', amount_sats: 5000, funded_address: '1Fresh' });
  });
  test('parses my texts and the public status defensively', () => {
    const mine = parseMyDrops({
      testing: true,
      drops: [
        {
          code: CODE,
          to: '07•••0123',
          funded_address: '1A',
          funding_txid: TX,
          amount_sats: 5000,
          status: 'sent',
          expires_at: '2026-01-01T00:00:00Z',
        },
        { code: '' },
      ],
    });
    expect(mine.testing).toBe(true);
    expect(mine.drops).toHaveLength(1);
    expect(parsePublicDrop({ drop: { funded_address: '1A', funding_txid: 'nope' } })).toBeNull();
    expect(
      parsePublicDrop({
        drop: {
          funded_address: '1A',
          funding_txid: TX,
          amount_sats: 5000,
          status: 'sent',
          expires_at: 'x',
          sender_handle: 'alice',
        },
      })?.amount_sats,
    ).toBe(5000);
  });
  test('take back: after expiry, or at once if the text failed', () => {
    const now = Date.parse('2026-12-19T00:00:00Z');
    expect(mayTakeBack({ status: 'sent', expires_at: '2026-12-20T00:00:00Z' }, now)).toBe(false);
    expect(mayTakeBack({ status: 'sent', expires_at: '2026-12-18T00:00:00Z' }, now)).toBe(true);
    expect(mayTakeBack({ status: 'failed', expires_at: '2026-12-30T00:00:00Z' }, now)).toBe(true);
    expect(mayTakeBack({ status: 'claimed', expires_at: '2026-12-18T00:00:00Z' }, now)).toBe(false);
  });
  test('refusals show the server message', () => {
    expect(refusalText(Object.assign(new Error('x'), { data: { message: 'Verify your number first.' } }))).toBe(
      'Verify your number first.',
    );
    expect(refusalText(new Error('plain'))).toBe('plain');
  });
});

describe('no plain number or key in a log line', () => {
  test('the Send by text code never logs', () => {
    for (const f of [
      'textDrops.ts',
      'sendByText.ts',
      'claimStash.ts',
      'SendByTextSheet.tsx',
      'ClaimTextDropPage.tsx',
    ]) {
      const src = readFileSync(join(import.meta.dir, f), 'utf8');
      expect(src).not.toMatch(/console\.(log|info|warn|error|debug)/);
    }
  });
});
