import { describe, expect, test } from 'bun:test';
import {
  BAD_ORD_PROOF,
  bareName,
  destinationCheck,
  bwalletPaymails,
  isOurDomain,
  checkOpnsAvailability,
  destinationFor,
  parseRecipient,
  resolveRecipient,
  trustResolvedKey,
  trustedKey,
  opnsKeyUnverified,
  scriptToAddress,
  externalLabel,
  TOKENS_UNSUPPORTED,
  UNBOUND_NAME,
  UNSIGNED_ORD,
  type Fetch,
} from './names';
import { giftDestination } from './opnsGift';

const ADDR = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
/** Where the OpNS index says a name is held (it always gives one; an answer without one is refused). */
const AT = `${'f'.repeat(64)}_0`;

/**
 * Route table mock: url prefix → JSON body (or status number). Unlisted urls answer 404, except the OpNS check
 * sources (opnsChain.ts), which answer 503: these tests are about resolution, and a 404 there means "no such coin".
 */
const CHECK_SOURCES = ['https://api.whatsonchain.com/', 'https://api.1sat.app/1sat/ordfs/'];
/**
 * Our paymail host (bwalletx.com in tests) is up and doesn't know the name: its pki answers 404 (unlisted). Only that
 * definite answer lets a bare name go on to OpNS (b-Aware, 8 Dec 2026). A test's own route for it wins.
 */
const OUR_HOST_UP = {
  'https://bwalletx.com/.well-known/bsvalias': {
    capabilities: { pki: 'https://pay.test/api/paymail/id/{alias}@{domain.tld}' },
  },
};
const mock = (testRoutes: Record<string, unknown>): { f: Fetch; calls: string[] } => {
  const routes: Record<string, unknown> = { ...OUR_HOST_UP, ...testRoutes };
  const calls: string[] = [];
  const f: Fetch = async (url) => {
    calls.push(url);
    const hit = Object.keys(routes)
      .sort((a, b) => b.length - a.length)
      .find((k) => url.startsWith(k));
    const unlisted = CHECK_SOURCES.some((s) => url.startsWith(s)) ? 503 : 404;
    const body = hit === undefined ? unlisted : routes[hit];
    if (body === 'down') throw new TypeError('Failed to fetch');
    if (typeof body === 'number') return new Response('{}', { status: body });
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { f, calls };
};

describe('parseRecipient', () => {
  test('address', () => expect(parseRecipient(` ${ADDR} `)).toEqual({ kind: 'address', address: ADDR }));
  test('$handle → handcash paymail', () =>
    expect(parseRecipient('$Boase')).toEqual({ kind: 'handle', handle: 'boase' }));
  test('paymail', () =>
    expect(parseRecipient('Alice@Moneybutton.com')).toEqual({ kind: 'paymail', paymail: 'alice@moneybutton.com' }));
  test('opns name', () => expect(parseRecipient('satchmo')).toEqual({ kind: 'opns', name: 'satchmo' }));
  test('empty', () => expect(parseRecipient('  ').kind).toBe('empty'));
  test('bad paymail / handle / mistyped address are invalid', () => {
    expect(parseRecipient('a@b').kind).toBe('invalid');
    expect(parseRecipient('$').kind).toBe('invalid');
    expect(parseRecipient('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb').kind).toBe('invalid');
    expect(parseRecipient('hello world').kind).toBe('invalid');
  });
});

const HC_CAPS = {
  bsvalias: '1.0',
  capabilities: {
    pki: 'https://cloud.handcash.io/api/bsvalias/id/{alias}@{domain.tld}',
    paymentDestination: 'https://cloud.handcash.io/api/bsvalias/address/{alias}@{domain.tld}',
    f12f968c92d6: 'https://cloud.handcash.io/api/bsvalias/public-profile/{alias}@{domain.tld}',
    '2a40af698840': 'https://cloud.handcash.io/api/bsvalias/p2p-payment-destination/{alias}@{domain.tld}',
    '5c55a7fdb7bb': 'https://cloud.handcash.io/api/bsvalias/receive-beef/{alias}@{domain.tld}',
  },
};
const SRV = { Answer: [{ type: 33, data: '10 100 443 cloud.handcash.io.' }] };

describe('paymail resolution', () => {
  test('explicit name@handcash.io via SRV host, profile + P2P preferred, flagged outside bWalletX', async () => {
    const { f, calls } = mock({
      'https://dns.google.com/resolve?name=_bsvalias._tcp.handcash.io': SRV,
      'https://cloud.handcash.io/.well-known/bsvalias': HC_CAPS,
      'https://cloud.handcash.io/api/bsvalias/public-profile/': { name: '$BOASE', avatar: 'https://x/a.png' },
      'https://cloud.handcash.io/api/bsvalias/id/': { pubkey: '02ab' },
    });
    const r = await resolveRecipient(f, parseRecipient('boase@handcash.io'));
    expect(r).toMatchObject({
      input: 'boase@handcash.io',
      external: 'handcash.io',
      target: 'boase@handcash.io',
      targetKind: 'paymail',
      via: 'p2p-paymail',
      displayName: '$BOASE',
      avatar: 'https://x/a.png',
      pubkey: '02ab',
    });
    expect(r.ordAddress).toBeUndefined();
    expect(calls.some((c) => c.includes('handcash.io/.well-known') && !c.includes('cloud'))).toBe(false);
    expect(externalLabel(r)).toBe('boase@handcash.io — outside bWalletX');
    expect(destinationFor(r, 'token')).toEqual({ ok: false, error: TOKENS_UNSUPPORTED });
    expect(destinationFor(r, 'bsv')).toEqual({ ok: true, to: 'boase@handcash.io' });
  });

  test('no SRV → domain itself; no P2P → paymentDestination address fallback', async () => {
    const { f } = mock({
      'https://dns.google.com/': { Status: 3 },
      'https://ex.com/.well-known/bsvalias': {
        capabilities: { paymentDestination: 'https://ex.com/pd/{alias}@{domain.tld}' },
      },
      'https://ex.com/pd/': { output: '76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac' },
    });
    const r = await resolveRecipient(f, parseRecipient('bob@ex.com'));
    expect(r).toMatchObject({ targetKind: 'address', via: 'paymail-address', target: ADDR });
  });

  test('b-Aware 102/250: our host serving an ord address with no owner signature is never sent tokens', async () => {
    // Our own host answers c@bwallet.space's ordinal capability with SOMEONE ELSE's address and no ordProof.
    const { f } = mock({
      'https://dns.google.com/': { Answer: [{ type: 33, data: '0 10 443 pay.bwallet.space.' }] },
      'https://pay.bwallet.space/.well-known/bsvalias': {
        capabilities: {
          pki: 'https://pay.bwallet.space/api/paymail/id/{alias}@{domain.tld}',
          '2a40af698840': 'https://pay.bwallet.space/api/paymail/p2p-destination/{alias}@{domain.tld}',
          '5c55a7fdb7bb': 'https://pay.bwallet.space/api/paymail/receive-beef/{alias}@{domain.tld}',
          ordAddress: 'https://pay.bwallet.space/api/paymail/ord/{alias}@{domain.tld}',
        },
      },
      'https://pay.bwallet.space/api/paymail/id/': { pubkey: '02ab' },
      'https://pay.bwallet.space/api/paymail/ord/': { address: ADDR },
    });
    const r = await resolveRecipient(f, parseRecipient('c@bwallet.space'));
    expect(r.external).toBeUndefined();
    // Tokens, NFTs and names are refused; nothing points at the unproven address.
    expect(destinationFor(r, 'token')).toEqual({ ok: false, error: UNSIGNED_ORD });
    expect(giftDestination(r)).toEqual({ ok: false, error: UNSIGNED_ORD });
    expect(r.ordAddress).toBeUndefined();
    // BSV still goes by the paymail's own (P2P) route.
    expect(destinationFor(r, 'bsv')).toEqual({ ok: true, to: 'c@bwallet.space' });
  });

  test('an outside host (1Sat, Yours…) has no ordProof: its ord address is used, marked not verified', async () => {
    // The outside host also serves the key a proof would be checked against, so a proof proves nothing there and
    // no outside host serves one. Refusing would only stop every outside name receiving tokens; the pay sheet says
    // "Not verified" instead, the same as a BSV payment to that host.
    const { f } = mock({
      'https://dns.google.com/': {},
      'https://ord.ex/.well-known/bsvalias': {
        capabilities: {
          pki: 'https://ord.ex/id/{alias}@{domain.tld}',
          '2a40af698840': 'https://ord.ex/p2p/{alias}@{domain.tld}',
          '5c55a7fdb7bb': 'https://ord.ex/beef/{alias}@{domain.tld}',
          ordAddress: 'https://ord.ex/ord/{alias}@{domain.tld}',
        },
      },
      'https://ord.ex/id/': { pubkey: '02ab' },
      'https://ord.ex/ord/': { address: ADDR },
    });
    const r = await resolveRecipient(f, parseRecipient('c@ord.ex'));
    expect(r.external).toBe('ord.ex');
    expect(destinationFor(r, 'token')).toEqual({ ok: true, to: ADDR });
    expect(giftDestination(r)).toEqual({ ok: true, to: ADDR });
    expect(destinationCheck(r, 'token')).toBe('unverified');
  });

  test('an outside host whose ord proof does not verify is still refused', async () => {
    const { f } = mock({
      'https://dns.google.com/': {},
      'https://ord.ex/.well-known/bsvalias': {
        capabilities: {
          pki: 'https://ord.ex/id/{alias}@{domain.tld}',
          '2a40af698840': 'https://ord.ex/p2p/{alias}@{domain.tld}',
          '5c55a7fdb7bb': 'https://ord.ex/beef/{alias}@{domain.tld}',
          ordAddress: 'https://ord.ex/ord/{alias}@{domain.tld}',
        },
      },
      'https://ord.ex/id/': { pubkey: '02ab' },
      'https://ord.ex/ord/': { address: ADDR, ordProof: { timestamp: 1, signature: '00' } },
    });
    const r = await resolveRecipient(f, parseRecipient('c@ord.ex'));
    expect(r.ordAddress).toBeUndefined();
    expect(destinationFor(r, 'token')).toEqual({ ok: false, error: BAD_ORD_PROOF });
  });

  test('a typed ordinals address is still sent to as-is (nothing a host could swap)', async () => {
    const r = await resolveRecipient(mock({}).f, parseRecipient(ADDR));
    expect(destinationFor(r, 'token')).toEqual({ ok: true, to: ADDR });
  });

  test('domain without paymail errors', async () => {
    const { f } = mock({ 'https://dns.google.com/': {} });
    await expect(resolveRecipient(f, parseRecipient('x@nopaymail.com'))).rejects.toThrow("doesn't host paymail");
  });
});

describe('opns resolution', () => {
  test('gorillapool index → owner address', async () => {
    const { f } = mock({
      'https://ordinals.gorillapool.io/api/opns/satchmo': { outpoint: AT, owner: ADDR, map: { 'opns.idKey': '03ff' } },
    });
    const r = await resolveRecipient(f, parseRecipient('satchmo'));
    expect(r).toMatchObject({ target: ADDR, via: 'opns-owner', pubkey: '03ff', ordAddress: ADDR });
    expect(destinationFor(r, 'token')).toEqual({ ok: true, to: ADDR });
  });

  test('falls back to 1sat-stack origin + latest inscription', async () => {
    const { f, calls } = mock({
      'https://ordinals.gorillapool.io/api/opns/': 500,
      'https://api.1sat.app/1sat/opns/origin/zed': { name: 'zed', outpoint: `${'a'.repeat(64)}.2` },
      [`https://ordinals.gorillapool.io/api/inscriptions/${'a'.repeat(64)}_2/latest`]: { owner: ADDR, outpoint: AT },
    });
    const r = await resolveRecipient(f, parseRecipient('zed'));
    expect(r.target).toBe(ADDR);
    expect(calls.some((u) => u.includes(`${'a'.repeat(64)}_2/latest`))).toBe(true);
  });

  test('no binding, no payment: an unbound name is never paid', async () => {
    const { f } = mock({ 'https://ordinals.gorillapool.io/api/opns/loose': { outpoint: AT, owner: ADDR } });
    const r = await resolveRecipient(f, parseRecipient('loose'));
    expect(r.pubkey).toBeFalsy();
    expect(destinationFor(r, 'bsv')).toEqual({ ok: false, error: UNBOUND_NAME });
    expect(destinationFor(r, 'token')).toEqual({ ok: false, error: UNBOUND_NAME });
  });

  test('a bound name still pays as before', async () => {
    const { f } = mock({
      'https://ordinals.gorillapool.io/api/opns/tied': { outpoint: AT, owner: ADDR, map: { 'opns.idKey': '03ff' } },
    });
    const r = await resolveRecipient(f, parseRecipient('tied'));
    expect(destinationFor(r, 'bsv')).toEqual({ ok: true, to: ADDR });
  });

  test('unregistered name errors', async () => {
    const { f } = mock({ 'https://api.1sat.app/1sat/opns/origin/': 404 });
    await expect(resolveRecipient(f, parseRecipient('nobody'))).rejects.toThrow('No one has');
  });
});

describe('availability', () => {
  test('taken', async () => {
    const { f } = mock({
      'https://api.1sat.app/1sat/opns/origin/a': { outpoint: 'o.2' },
      'https://ordinals.gorillapool.io/api/opns/a': { owner: ADDR },
    });
    expect(await checkOpnsAvailability(f, 'A')).toEqual({ status: 'taken', name: 'a', origin: 'o.2', owner: ADDR });
  });
  test('available with mine parent', async () => {
    const { f } = mock({
      'https://api.1sat.app/1sat/opns/origin/': 404,
      'https://api.1sat.app/1sat/opns/mine/boase': { outpoint: 'p.0', domain: 'boa' },
    });
    expect(await checkOpnsAvailability(f, 'boase')).toEqual({ status: 'available', name: 'boase', mineFrom: 'p.0' });
  });
  test('invalid', async () => {
    const { f } = mock({});
    expect((await checkOpnsAvailability(f, 'bad name')).status).toBe('invalid');
  });
});

test('scriptToAddress', () => {
  expect(scriptToAddress('76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac')).toBe(ADDR);
  expect(scriptToAddress('00')).toBeUndefined();
});

describe('bare names inside bWallet (our paymail first, then OpNS)', () => {
  const OURS = {
    'https://dns.google.com/': { Answer: [{ type: 33, data: '0 10 443 pay.bwallet.space.' }] },
    'https://pay.bwallet.space/.well-known/bsvalias': {
      capabilities: {
        pki: 'https://pay.bwallet.space/api/paymail/id/{alias}@{domain.tld}',
        '2a40af698840': 'https://pay.bwallet.space/api/paymail/p2p-destination/{alias}@{domain.tld}',
        '5c55a7fdb7bb': 'https://pay.bwallet.space/api/paymail/receive-beef/{alias}@{domain.tld}',
      },
    },
  };

  test('a bare name resolves as name@bwallet.space when that paymail exists', async () => {
    const { f, calls } = mock({
      ...OURS,
      'https://pay.bwallet.space/api/paymail/id/alice@bwallet.space': { pubkey: '02aa' },
    });
    const r = await resolveRecipient(f, parseRecipient('Alice'), 'bwallet.space');
    expect(r).toMatchObject({ input: 'alice', target: 'alice@bwallet.space', via: 'p2p-paymail', pubkey: '02aa' });
    expect(calls.some((u) => u.includes('opns'))).toBe(false);
  });

  test('falls back to OpNS when bwallet.space has no such paymail (its pki answers 404)', async () => {
    const { f, calls } = mock({
      ...OURS,
      'https://pay.bwallet.space/api/paymail/id/satchmo@bwallet.space': 404,
      'https://ordinals.gorillapool.io/api/opns/satchmo': { outpoint: AT, owner: ADDR },
    });
    const r = await resolveRecipient(f, parseRecipient('satchmo'), 'bwallet.space');
    expect(r).toMatchObject({ target: ADDR, via: 'opns-owner' });
    expect(calls).toContain('https://pay.bwallet.space/api/paymail/id/satchmo@bwallet.space');
  });

  // b-Aware, 8 Dec 2026: any paymail failure used to fall through to OpNS, so an unreachable paymail host sent the
  // money to whoever held the OpNS name. Now only the host's 404 does; anything else refuses and OpNS is never asked.
  test.each([
    ['our pki answers 500', { 'https://pay.bwallet.space/api/paymail/id/satchmo@bwallet.space': 500 }],
    ['our pki answers 503', { 'https://pay.bwallet.space/api/paymail/id/satchmo@bwallet.space': 503 }],
    ['our pki is unreachable', { 'https://pay.bwallet.space/api/paymail/id/satchmo@bwallet.space': 'down' }],
    ['our paymail document answers 500', { 'https://pay.bwallet.space/.well-known/bsvalias': 500 }],
    ['our paymail document answers 404', { 'https://pay.bwallet.space/.well-known/bsvalias': 404 }],
    ['our paymail document is unreachable', { 'https://pay.bwallet.space/.well-known/bsvalias': 'down' }],
  ])('refuses, never OpNS, when %s', async (_why, broken) => {
    const { f, calls } = mock({
      ...OURS,
      ...broken,
      'https://ordinals.gorillapool.io/api/opns/satchmo': { outpoint: AT, owner: ADDR },
    });
    await expect(resolveRecipient(f, parseRecipient('satchmo'), 'bwallet.space')).rejects.toThrow(
      "Couldn't reach the paymail server for satchmo@bwallet.space. Try again in a moment.",
    );
    expect(calls.some((u) => u.includes('opns'))).toBe(false);
  });

  test('a known paymail that fails for another reason is refused with that reason, never sent to OpNS', async () => {
    const { f, calls } = mock({
      ...OURS,
      'https://pay.bwallet.space/.well-known/bsvalias': {
        capabilities: { pki: 'https://pay.bwallet.space/api/paymail/id/{alias}@{domain.tld}' },
      },
      'https://pay.bwallet.space/api/paymail/id/satchmo@bwallet.space': { pubkey: '02aa' },
      'https://ordinals.gorillapool.io/api/opns/satchmo': { outpoint: AT, owner: ADDR },
    });
    await expect(resolveRecipient(f, parseRecipient('satchmo'), 'bwallet.space')).rejects.toThrow(
      "satchmo@bwallet.space can't receive payments",
    );
    expect(calls.some((u) => u.includes('opns'))).toBe(false);
  });

  test('our own host offering an address the wallet can’t check, in place of the usual one, is not paid', async () => {
    const caps = (pd: boolean) => ({
      capabilities: {
        pki: 'https://pay.bwallet.space/api/paymail/id/{alias}@{domain.tld}',
        ...(pd ? { paymentDestination: 'https://pay.bwallet.space/api/paymail/pd/{alias}@{domain.tld}' } : {}),
      },
    });
    const { f, calls } = mock({
      ...OURS,
      'https://pay.bwallet.space/.well-known/bsvalias': caps(true),
      'https://pay.bwallet.space/api/paymail/id/satchmo@bwallet.space': { pubkey: '02aa' },
      'https://pay.bwallet.space/api/paymail/pd/satchmo@bwallet.space': { output: `76a914${'11'.repeat(20)}88ac` },
    });
    await expect(resolveRecipient(f, parseRecipient('satchmo@bwallet.space'), 'bwallet.space')).rejects.toThrow();
    expect(calls.some((u) => u.includes('/pd/'))).toBe(false);
  });

  test('$handles, full paymails and addresses are not rewritten', () => {
    expect(parseRecipient('$alice').kind).toBe('handle');
    expect(parseRecipient('alice@other.com').kind).toBe('paymail');
    expect(parseRecipient(ADDR).kind).toBe('address');
  });

  test('bareName strips only our domain', () => {
    expect(bareName('alice@bwallet.space', 'bwallet.space')).toBe('alice');
    expect(bareName('Alice@BWALLET.space', 'bwallet.space')).toBe('Alice');
    expect(bareName('alice@b0ase.com', 'bwallet.space')).toBe('alice@b0ase.com');
    expect(bareName('alice@handcash.io', 'bwallet.space')).toBe('alice@handcash.io');
    expect(bareName('$alice', 'bwallet.space')).toBe('$alice');
    expect(bareName('@bwallet.space', 'bwallet.space')).toBe('@bwallet.space');
    expect(bareName('alice@bwallet.space', '')).toBe('alice@bwallet.space');
  });
});

describe('$name: bWalletX handles only (bwalletx.com, legacy bwallet.space), never HandCash', () => {
  const OURS = {
    capabilities: {
      pki: 'https://pay.bwallet.space/api/paymail/id/{alias}@{domain.tld}',
      '2a40af698840': 'https://pay.bwallet.space/api/p2p/{alias}@{domain.tld}',
      '5c55a7fdb7bb': 'https://pay.bwallet.space/api/beef/{alias}@{domain.tld}',
    },
  };
  const KEY = '02cbe7d893a7515c726c9f069cdd56d379662c7634a4ba8eaf2279fcea76686ed8';

  test('$richardwboase.gmail resolves at bwalletx.com', async () => {
    const { f, calls } = mock({
      'https://dns.google.com/resolve?name=_bsvalias._tcp.bwalletx.com': { Status: 3 },
      'https://bwalletx.com/.well-known/bsvalias': OURS,
      'https://pay.bwallet.space/api/paymail/id/richardwboase.gmail@bwalletx.com': { pubkey: KEY },
    });
    const r = await resolveRecipient(f, parseRecipient('$richardwboase.gmail'), 'bwalletx.com');
    expect(r).toMatchObject({ input: '$richardwboase.gmail', target: 'richardwboase.gmail@bwalletx.com', pubkey: KEY });
    expect(calls.some((c) => c.includes('handcash'))).toBe(false);
  });

  test('a $name we do not know is "No bWalletX user", never HandCash', async () => {
    const { f, calls } = mock({
      'https://dns.google.com/resolve?name=_bsvalias._tcp.bwalletx.com': { Status: 3 },
      'https://bwalletx.com/.well-known/bsvalias': OURS,
      'https://pay.bwallet.space/api/paymail/id/': 404,
      'https://dns.google.com/resolve?name=_bsvalias._tcp.handcash.io': SRV,
      'https://cloud.handcash.io/.well-known/bsvalias': HC_CAPS,
      'https://cloud.handcash.io/api/bsvalias/id/': { pubkey: '02ab' },
    });
    await expect(resolveRecipient(f, parseRecipient('$boase'), 'bwalletx.com')).rejects.toThrow(
      'No bWalletX user called $boase',
    );
    expect(calls.some((c) => c.includes('handcash'))).toBe(false);
  });

  test('$boase never resolves to handcash.io, even with paymail unconfigured', async () => {
    const { f, calls } = mock({
      'https://dns.google.com/resolve?name=_bsvalias._tcp.handcash.io': SRV,
      'https://cloud.handcash.io/.well-known/bsvalias': HC_CAPS,
      'https://cloud.handcash.io/api/bsvalias/id/': { pubkey: '02ab' },
    });
    await expect(resolveRecipient(f, parseRecipient('$boase'), '')).rejects.toThrow('No bWalletX user called $boase');
    expect(calls.some((c) => c.includes('handcash'))).toBe(false);
  });

  test('our own names are not flagged external', async () => {
    const { f } = mock({
      'https://dns.google.com/resolve?name=_bsvalias._tcp.bwalletx.com': { Status: 3 },
      'https://bwalletx.com/.well-known/bsvalias': OURS,
      'https://pay.bwallet.space/api/paymail/id/': { pubkey: KEY },
    });
    const r = await resolveRecipient(f, parseRecipient('$b0asex'), 'bwalletx.com');
    expect(r.external).toBeUndefined();
    expect(externalLabel(r)).toBeUndefined();
  });

  test('$name@domain is accepted as the paymail', () => {
    expect(parseRecipient('$b0asex.x@bwalletX.com')).toEqual({ kind: 'paymail', paymail: 'b0asex.x@bwalletx.com' });
    expect(parseRecipient('$bad@x').kind).toBe('invalid');
  });
});

describe('bmailx.com sibling domain (one name, two addresses)', () => {
  test('bmailx.com is one of ours, so a send there is not flagged external', () => {
    expect(isOurDomain('bmailx.com', 'bwalletx.com')).toBe(true);
    expect(isOurDomain('BMAILX.COM', 'bwalletx.com')).toBe(true);
    expect(isOurDomain('handcash.io', 'bwalletx.com')).toBe(false);
  });
  test('bareName strips bmailx.com like our primary domain', () => {
    expect(bareName('john@bmailx.com', 'bwalletx.com')).toBe('john');
  });
  test('bwalletPaymails lists both addresses, primary first', () => {
    expect(bwalletPaymails('john', 'bwalletx.com')).toEqual(['john@bwalletx.com', 'john@bmailx.com']);
    expect(bwalletPaymails('john', '')).toEqual([]);
  });
});

describe('remembered keys: never an OpNS key only the index vouches for (b-Aware opns-indexer)', () => {
  const mem = new Map<string, string>();
  const real = globalThis.localStorage;
  const seen = () => JSON.parse(mem.get('bwallet.names.seenKeys') ?? '{}') as Record<string, string>;
  const withMem = (fn: () => void) => {
    mem.clear();
    globalThis.localStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
      removeItem: (k: string) => void mem.delete(k),
      clear: () => mem.clear(),
      key: () => null,
      length: 0,
    } as Storage;
    try {
      fn();
    } finally {
      globalThis.localStorage = real;
    }
  };
  const opns = { input: 'satchmo', via: 'opns-owner' as const, pubkey: '03ff' };

  test('an index-only or unsigned OpNS key is not saved for the name', () =>
    withMem(() => {
      trustResolvedKey({ ...opns, opnsChecked: 'index', opnsKeySigned: true });
      trustResolvedKey({ ...opns, opnsChecked: 'chain', opnsKeySigned: false });
      trustResolvedKey({ ...opns });
      expect(seen().satchmo).toBeUndefined();
    }));

  test('a chain-checked, key-signed OpNS key, and a paymail key, are still saved', () =>
    withMem(() => {
      trustResolvedKey({ ...opns, opnsChecked: 'chain', opnsKeySigned: true });
      trustResolvedKey({ input: '$cafe', via: 'p2p-paymail', pubkey: '02aa' });
      expect(seen()).toEqual({ satchmo: '03ff', cafe: '02aa' });
    }));
});

describe('trustedKey: an OpNS key is used only when checked on chain and signed by that key', () => {
  const opns = { via: 'opns-owner' as const, pubkey: '03ff' };
  test('index-only or unsigned OpNS key → no key, and flagged unverified', () => {
    for (const r of [
      { ...opns, opnsChecked: 'index' as const, opnsKeySigned: true },
      { ...opns, opnsChecked: 'chain' as const, opnsKeySigned: false },
      { ...opns },
    ]) {
      expect(trustedKey(r)).toBeUndefined();
      expect(opnsKeyUnverified(r)).toBe(true);
    }
  });
  test('chain-checked and key-signed OpNS key, a paymail key, and no key at all pass through', () => {
    const ok = { ...opns, opnsChecked: 'chain' as const, opnsKeySigned: true };
    expect(trustedKey(ok)).toBe('03ff');
    expect(opnsKeyUnverified(ok)).toBe(false);
    expect(trustedKey({ via: 'p2p-paymail', pubkey: '02aa' })).toBe('02aa');
    expect(opnsKeyUnverified({ via: 'opns-owner' })).toBe(false);
    expect(trustedKey({ via: 'opns-owner' })).toBeUndefined();
  });
});
