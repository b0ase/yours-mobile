import { beforeEach, describe, expect, test } from 'bun:test';
import type { OneSatContext } from '@1sat/actions';
import { stubGlobals } from '../../testing/stubGlobals';

// Minimal browser globals: localStorage for the caches, window events for OWN_TOKENS_EVENT.
const store = new Map<string, string>();
const fired: string[] = [];
stubGlobals({
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  },
  window: {
    dispatchEvent: (e: Event) => (fired.push(e.type), true),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  },
});

const {
  ISSUER_TOKENS_TTL_MS,
  cachedIssuerTokens,
  fetchIssuerTokens,
  issuerTokensFrom,
  refreshIssuerTokens,
  registryHandles,
  resetIssuerTokensState,
} = await import('./issuerTokens');
const { OWN_TOKENS_EVENT, overlayLookup } = await import('./indexFund');
const { ownTokens, pendingFor, pendingIndexingNow, recheckPendingIndexing, visiblePending } =
  await import('./pendingIndexing');
const { dismissRoomSetup } = await import('./roomSetup');

const MY_KEY = '0266c15007dfb8c02f90b41abe671d207db317ab3974c1dc012705afc857917c83';
const OTHER_KEY = '03' + 'b'.repeat(64);
const ADDR = '16Zdcwm9A3TSGE9iyheiyh65mRGpSVLvLi';
const BWX = '2814d5778b49dd32a349e8b791a896b381097d3f485ceeaeb9070d59ce0ff26c_0';
const OTHER = `${'c'.repeat(64)}_0`;

/** The registry's real response shape (GET /api/bitsign/issuers?handle=boase, 5 Dec 2026), trimmed. */
const row = (o: Record<string, unknown> = {}) => ({
  token_id: BWX,
  identity_key: MY_KEY,
  handle: 'boase',
  kyc_verified: true,
  kind: 'bsv21',
  ticker: 'BWXTEST',
  verified: true,
  verification: 'aip-brc42-v1',
  issued_by: 'Issued by $boase',
  ...o,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  store.clear();
  fired.length = 0;
  resetIssuerTokensState();
});

describe('issuer registry → own tokens', () => {
  test('keeps only verified BSV-21 rows issued by THIS identity key', () => {
    const body = {
      handle: 'boase',
      issuers: [
        row(),
        row({ token_id: OTHER, ticker: 'NOTMINE', identity_key: OTHER_KEY }), // someone else's key
        row({ token_id: `${'d'.repeat(64)}_0`, ticker: 'UNPROVEN', verified: false }),
        row({ token_id: `${'e'.repeat(64)}_0`, ticker: 'NFT', kind: 'ordinal' }),
        row({ token_id: 'not-an-outpoint', ticker: 'BAD' }),
        row({ ticker: '' }),
        null,
        'junk',
      ],
    };
    expect(issuerTokensFrom(body, MY_KEY)).toEqual([{ tokenId: BWX, ticker: 'BWXTEST' }]);
    // Key match ignores case; the "{ issuer: {…} }" wrapper reads the same.
    expect(issuerTokensFrom({ issuers: [{ issuer: row({ identity_key: MY_KEY.toUpperCase() }) }] }, MY_KEY)).toEqual([
      { tokenId: BWX, ticker: 'BWXTEST' },
    ]);
    // Another key gets only the row it issued, never ours.
    expect(issuerTokensFrom(body, OTHER_KEY)).toEqual([{ tokenId: OTHER, ticker: 'NOTMINE' }]);
    expect(issuerTokensFrom(body, '02' + 'f'.repeat(64))).toEqual([]);
    expect(issuerTokensFrom(body, '')).toEqual([]);
    expect(issuerTokensFrom({ error: 'handle required' }, MY_KEY)).toEqual([]);
  });

  test('handles: paymail name and personal $NAME, bare, deduped', () => {
    expect(registryHandles('boase@bwalletx.com', '$BOASE')).toEqual(['boase']);
    expect(registryHandles('', undefined)).toEqual([]);
    expect(registryHandles('rich@bwalletx.com', 'vexvoid')).toEqual(['rich', 'vexvoid']);
  });

  test('fetch: any failure is null (the caller keeps what it had)', async () => {
    const ok = async () => json({ issuers: [row()] });
    expect(await fetchIssuerTokens(ok, ['boase'], MY_KEY)).toEqual([{ tokenId: BWX, ticker: 'BWXTEST' }]);
    expect(await fetchIssuerTokens(async () => json({ error: 'x' }, 500), ['boase'], MY_KEY)).toBeNull();
    expect(
      await fetchIssuerTokens(
        async () => {
          throw new Error('offline');
        },
        ['boase'],
        MY_KEY,
      ),
    ).toBeNull();
    expect(await fetchIssuerTokens(async () => new Response('<html>', { status: 200 }), ['boase'], MY_KEY)).toBeNull();
    // One of two handles failing is a failure too.
    let n = 0;
    const half = async () => (n++ === 0 ? json({ issuers: [row()] }) : json({}, 503));
    expect(await fetchIssuerTokens(half, ['boase', 'other'], MY_KEY)).toBeNull();
    expect(await fetchIssuerTokens(ok, [], MY_KEY)).toBeNull();
  });

  test('refresh: caches 10 minutes, merges into ownTokens, and a failure changes nothing', async () => {
    let t = 1_000_000;
    let calls = 0;
    let fail = false;
    const deps = {
      now: () => t,
      identityKey: async () => MY_KEY,
      handles: () => ['boase'],
      f: async (url: string) => {
        calls += 1;
        expect(url).toBe('https://www.bchatx.com/api/bitsign/issuers?handle=boase');
        if (fail) throw new Error('offline');
        return json({ issuers: [row(), row({ token_id: OTHER, identity_key: OTHER_KEY })] });
      },
    };
    expect(ownTokens(ADDR)).toEqual([]);
    await refreshIssuerTokens(undefined, ADDR, () => [], deps);
    expect(calls).toBe(1);
    expect(cachedIssuerTokens(ADDR)).toEqual([{ tokenId: BWX, ticker: 'BWXTEST' }]);
    expect(ownTokens(ADDR)).toEqual([{ tokenId: BWX, ticker: 'BWXTEST' }]);
    expect(fired).toEqual([OWN_TOKENS_EVENT]);
    // Another account on this device sees none of it.
    expect(ownTokens('1OtherAccountAddress')).toEqual([]);

    // Fresh: no second request inside 10 minutes.
    t += ISSUER_TOKENS_TTL_MS - 1;
    await refreshIssuerTokens(undefined, ADDR, () => [], deps);
    expect(calls).toBe(1);

    // Stale and the registry is down: the last good list stays, no event.
    t += 2;
    fail = true;
    const before = store.get(`bwallet.issuerTokens.${ADDR}`);
    await refreshIssuerTokens(undefined, ADDR, () => [], deps);
    expect(calls).toBe(2);
    expect(store.get(`bwallet.issuerTokens.${ADDR}`)).toBe(before);
    expect(ownTokens(ADDR)).toEqual([{ tokenId: BWX, ticker: 'BWXTEST' }]);
    expect(fired).toEqual([OWN_TOKENS_EVENT]);
    // …and it isn't asked again for a minute.
    await refreshIssuerTokens(undefined, ADDR, () => [], deps);
    expect(calls).toBe(2);
  });

  test('refresh: no identity key (locked wallet, other account) asks nothing', async () => {
    let calls = 0;
    await refreshIssuerTokens(undefined, ADDR, () => ['boase'], {
      identityKey: async () => null,
      f: async () => (calls++, json({ issuers: [row()] })),
    });
    expect(calls).toBe(0);
    expect(cachedIssuerTokens(ADDR)).toEqual([]);
  });
});

/** A 1Sat client whose answer per token id is given. */
const ctxWith = (answer: (id: string) => unknown) =>
  ({
    services: {
      bsv21: {
        getTokenDetails: async (id: string) => {
          const a = answer(id);
          if (a instanceof Error) throw a;
          return a;
        },
      },
    },
  }) as unknown as OneSatContext;
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const details = (isActive: boolean) => ({
  status: {
    fee_address: '12vf9tCSaiWf5RTtgFtdr5xqVrYZrBuQwT',
    is_active: isActive,
    balance: 0,
    min_funding: 10_000_000,
  },
});

describe('pending own tokens before and after 1Sat knows them', () => {
  test('overlayLookup: 404 = unseen, timeout/5xx = error, known = status', async () => {
    expect(
      (
        await overlayLookup(
          ctxWith(() => httpError(404)),
          BWX,
        )
      ).state,
    ).toBe('unseen');
    expect(
      (
        await overlayLookup(
          ctxWith(() => httpError(502)),
          BWX,
        )
      ).state,
    ).toBe('error');
    expect(
      (
        await overlayLookup(
          ctxWith(() => new Error('Network')),
          BWX,
        )
      ).state,
    ).toBe('error');
    expect(
      (
        await overlayLookup(
          ctxWith(() => ({ token: {} })),
          BWX,
        )
      ).state,
    ).toBe('unseen');
    const k = await overlayLookup(
      ctxWith(() => details(false)),
      BWX,
    );
    expect(k.state === 'known' && k.status.isActive).toBe(false);
    expect((await overlayLookup({ services: {} } as unknown as OneSatContext, BWX)).state).toBe('error');
  });

  test('a registry token 1Sat 404s is pending (unseen); one the indexer fails on says nothing', async () => {
    const PAID = `${'9'.repeat(64)}_0`;
    store.set(
      `bwallet.issuerTokens.${ADDR}`,
      JSON.stringify({
        at: 1,
        key: MY_KEY,
        tokens: [
          { tokenId: BWX, ticker: 'BWXTEST' },
          { tokenId: OTHER, ticker: 'DOWN' },
          { tokenId: `${'7'.repeat(64)}_0`, ticker: 'NEEDS' },
          { tokenId: `${'8'.repeat(64)}_0`, ticker: 'ACTIVE' },
          { tokenId: PAID, ticker: 'PAID' },
        ],
      }),
    );
    // Paid from this device, the indexer not caught up: never pending again.
    store.set(`bwallet.indexFund.${PAID}`, JSON.stringify({ txid: 'a'.repeat(64), sats: 1, at: 1 }));
    await recheckPendingIndexing(
      ctxWith((id) =>
        id === BWX
          ? httpError(404)
          : id === OTHER
            ? httpError(500)
            : id.startsWith('7')
              ? details(false)
              : id.startsWith('8')
                ? { status: { ...details(true).status, balance: 5_000_000 } }
                : details(false),
      ),
      ADDR,
    );
    expect(pendingIndexingNow()).toEqual([
      { tokenId: BWX, ticker: 'BWXTEST', unseen: true },
      { tokenId: `${'7'.repeat(64)}_0`, ticker: 'NEEDS' },
    ]);
    expect(fired.at(-1)).toBe('bwallet-pending-indexing');
  });
});

describe('token-row chip visibility', () => {
  const list = [
    { tokenId: BWX, ticker: 'BWXTEST', unseen: true },
    { tokenId: OTHER, ticker: 'MINE' },
  ];
  test('own pending tokens only; ids match with "." or "_"', () => {
    expect(pendingFor(list, BWX)?.unseen).toBe(true);
    expect(pendingFor(list, BWX.replace('_', '.'))?.ticker).toBe('BWXTEST');
    expect(pendingFor(list, OTHER)?.ticker).toBe('MINE');
    // A token you didn't issue (not in the pending own list) gets no chip.
    expect(pendingFor(list, `${'f'.repeat(64)}_0`)).toBeUndefined();
    expect(pendingFor(list, undefined)).toBeUndefined();
    expect(pendingFor([], BWX)).toBeUndefined();
  });
  test('"Not now" hides the Wallet card but the badge and chip keep the token', () => {
    dismissRoomSetup(OTHER);
    expect(visiblePending(list, false).map((t) => t.ticker)).toEqual(['BWXTEST']);
    expect(visiblePending(list, true).map((t) => t.ticker)).toEqual(['BWXTEST', 'MINE']);
    expect(pendingFor(visiblePending(list, true), OTHER)?.ticker).toBe('MINE');
  });
});
