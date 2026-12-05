import { describe, expect, test } from 'bun:test';
import {
  LINK_ICON_MAX_BYTES,
  buildReturnUrl,
  fetchLinkIcon,
  parseMintLink,
  parseReturnUrl,
  returnLabel,
} from './mintLink';
import { emptyTokenForm, validateToken } from './token';
import { STANDARD_SUPPLY } from '../curves/curveChoice';
import { SafetyFilter } from '../market/safety';

const ok = new SafetyFilter({
  collections: [],
  origins: [],
  outpoints: [],
  tokens: [],
  keywords: [],
  substrings: [],
  allowCollections: [],
});

const q = (o: Record<string, string>) => new URLSearchParams(o).toString();
const TXID = 'ab'.repeat(32);
const TOKEN = `${TXID}_0`;

describe('mint link: form fields', () => {
  test('a good link fills every field, and the result passes the form check', () => {
    const l = parseMintLink(q({ ticker: 'SCAM', name: 'Scam Coin', supply: '1000000000', dec: '2' }));
    expect(l.initial).toEqual({ ticker: 'SCAM', name: 'Scam Coin', supply: '1000000000', decimals: '2' });
    expect(validateToken({ ...emptyTokenForm(), ...l.initial }, ok)).toBeNull();
  });

  test('ticker: $ and lower case are tidied the way the form does; bad charsets and lengths are dropped', () => {
    expect(parseMintLink(q({ ticker: '$scam' })).initial.ticker).toBe('SCAM');
    expect(parseMintLink(q({ ticker: 'A-B_9' })).initial.ticker).toBe('A-B_9');
    expect(parseMintLink(q({ ticker: 'X'.repeat(32) })).initial.ticker).toBe('X'.repeat(32));
    for (const bad of ['', '$', 'X'.repeat(33), 'SC AM', 'SCAM!', 'ŞCAM', '<script>', 'SCAM\u202e', '../x']) {
      expect(parseMintLink(q({ ticker: bad })).initial.ticker).toBeUndefined();
    }
  });

  test('supply: a whole number from 1 to the form limit; commas allowed; anything else dropped', () => {
    expect(parseMintLink(q({ supply: '1,000,000' })).initial.supply).toBe('1000000');
    expect(parseMintLink(q({ supply: '0001' })).initial.supply).toBe('1');
    expect(parseMintLink(q({ supply: String(10n ** 15n) })).initial.supply).toBe(String(10n ** 15n));
    for (const bad of ['0', '-5', '1.5', '1e9', 'abc', String(10n ** 15n + 1n), '9'.repeat(40), 'Infinity', '0x10']) {
      expect(parseMintLink(q({ supply: bad })).initial.supply).toBeUndefined();
    }
  });

  test('decimals: 0 to 18, and only if the supply still fits a u64', () => {
    expect(parseMintLink(q({ dec: '0' })).initial.decimals).toBe('0');
    expect(parseMintLink(q({ dec: '08' })).initial.decimals).toBe('8');
    expect(parseMintLink(q({ supply: '1', dec: '18' })).initial.decimals).toBe('18');
    for (const bad of ['19', '99', '-1', '1.5', 'x', '100', ' ']) {
      expect(parseMintLink(q({ dec: bad })).initial.decimals).toBeUndefined();
    }
    // 10^15 × 10^18 overflows: the supply stays, the decimals go.
    const l = parseMintLink(q({ supply: String(10n ** 15n), dec: '18' }));
    expect(l.initial).toEqual({ supply: String(10n ** 15n) });
    // No supply in the link: checked against the form's standard supply.
    expect(BigInt(STANDARD_SUPPLY) * 10n ** 18n > 2n ** 64n).toBe(true);
    expect(parseMintLink(q({ dec: '18' })).initial.decimals).toBeUndefined();
    expect(parseMintLink(q({ dec: '9' })).initial.decimals).toBe('9');
  });

  test('name: up to 64 characters, no control or direction-override characters', () => {
    expect(parseMintLink(q({ name: '  Scam City Coin  ' })).initial.name).toBe('Scam City Coin');
    expect(parseMintLink(q({ name: 'Ñandú 🦝' })).initial.name).toBe('Ñandú 🦝');
    for (const bad of ['', '   ', 'x'.repeat(65), 'a\u0000b', 'a\nb', 'evil\u202egnp', 'a\u200bb', 'a\ufeffb']) {
      expect(parseMintLink(q({ name: bad })).initial.name).toBeUndefined();
    }
  });

  test('icon: https URLs only, no user info', () => {
    expect(parseMintLink(q({ icon: 'https://scammerscartel.com/i/scam.png' })).iconUrl).toBe(
      'https://scammerscartel.com/i/scam.png',
    );
    for (const bad of [
      'http://scammerscartel.com/i.png',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      'blob:https://x/y',
      'file:///etc/passwd',
      '//scammerscartel.com/i.png',
      'https://user:pw@scammerscartel.com/i.png',
      `https://x.com/${'a'.repeat(2100)}`,
      'not a url',
    ]) {
      expect(parseMintLink(q({ icon: bad })).iconUrl).toBeNull();
    }
  });

  test('no params, an empty or hostile query: nothing is filled and nothing changes', () => {
    const none = { initial: {}, iconUrl: null, returnUrl: null };
    expect(parseMintLink('')).toEqual(none);
    expect(parseMintLink(null)).toEqual(none);
    expect(parseMintLink(undefined)).toEqual(none);
    expect(parseMintLink('?')).toEqual(none);
    expect(parseMintLink('d=example.com&foo=bar')).toEqual(none);
    expect(parseMintLink('ticker=%E0%A4%A&supply=%ZZ&return=%')).toEqual(none);
    expect(parseMintLink(new URLSearchParams())).toEqual(none);
  });

  test('repeated keys: the first value is the one checked', () => {
    expect(parseMintLink('ticker=SCAM&ticker=OTHER').initial.ticker).toBe('SCAM');
    expect(parseMintLink('ticker=bad!&ticker=OK').initial.ticker).toBeUndefined();
  });
});

describe('mint link: return allow-list', () => {
  test('the two Scam City origins, with or without a path, query or hash', () => {
    expect(parseReturnUrl('https://scammerscartel.com')).toBe('https://scammerscartel.com/');
    expect(parseReturnUrl('https://scammerscartel.com/city?room=7')).toBe('https://scammerscartel.com/city?room=7');
    expect(parseReturnUrl('https://www.scammerscartel.com/play#mint')).toBe('https://www.scammerscartel.com/play#mint');
    expect(returnLabel('https://www.scammerscartel.com/play')).toBe('Scam City');
  });

  test('lookalikes, other schemes, ports, user info and encoded hosts are refused', () => {
    for (const bad of [
      'http://scammerscartel.com/',
      'https://scammerscartel.com.evil.com/',
      'https://evil-scammerscartel.com/',
      'https://scammerscartel.co/',
      'https://scammerscarte1.com/',
      'https://xn--scammerscartl-xyz.com/',
      'https://sub.scammerscartel.com/',
      'https://admin.scammerscartel.com/',
      'https://evil.com/?https://scammerscartel.com',
      'https://evil.com/https://scammerscartel.com',
      'https://scammerscartel.com@evil.com/',
      'https://scammerscartel.com:pw@evil.com/',
      'https://user@scammerscartel.com/',
      'https://user:pw@scammerscartel.com/',
      'https://scammerscartel.com:443/',
      'https://scammerscartel.com:8443/',
      'https://scammerscartel%2Ecom/',
      'https://scammerscartel%2ecom.evil.com/',
      'https://SCAMMERSCARTEL.COM/',
      'HTTPS://scammerscartel.com/',
      'https:scammerscartel.com/',
      'https:/scammerscartel.com/',
      'https://scammerscartel.com\\@evil.com/',
      'https://scammers\tcartel.com/',
      ' https://scammerscartel.com/',
      'https://scammerscartel.com./',
      'javascript:alert(1)//https://scammerscartel.com',
      'javascript://scammerscartel.com/%0aalert(1)',
      'data:text/html,https://scammerscartel.com',
      '//scammerscartel.com/',
      '/city',
      'https://bchatx.com/',
      `https://scammerscartel.com/${'a'.repeat(2100)}`,
      '',
    ]) {
      expect(parseReturnUrl(bad)).toBeNull();
      expect(parseMintLink(q({ return: bad })).returnUrl).toBeNull();
    }
  });
});

describe('mint link: back to the game', () => {
  test('after a mint: token and ticker added, the page’s own query kept', () => {
    expect(buildReturnUrl('https://scammerscartel.com/city?room=7', { tokenId: TOKEN, ticker: 'SCAM' })).toBe(
      `https://scammerscartel.com/city?room=7&token=${TOKEN}&ticker=SCAM`,
    );
    expect(buildReturnUrl('https://www.scammerscartel.com', { tokenId: `${TXID}_12`, ticker: 'A-B' })).toBe(
      `https://www.scammerscartel.com/?token=${TXID}_12&ticker=A-B`,
    );
  });

  test('our keys replace any the page already had; a hash stays at the end', () => {
    expect(
      buildReturnUrl('https://scammerscartel.com/c?token=old&cancelled=1&x=1#top', { tokenId: TOKEN, ticker: 'S' }),
    ).toBe(`https://scammerscartel.com/c?x=1&token=${TOKEN}&ticker=S#top`);
    expect(buildReturnUrl(`https://scammerscartel.com/c?token=${TOKEN}&ticker=S&x=1`, 'cancelled')).toBe(
      'https://scammerscartel.com/c?x=1&cancelled=1',
    );
  });

  test('cancelled or failed: cancelled=1', () => {
    expect(buildReturnUrl('https://scammerscartel.com/city', 'cancelled')).toBe(
      'https://scammerscartel.com/city?cancelled=1',
    );
  });

  test('no valid return page, or a malformed token id: no link at all', () => {
    expect(buildReturnUrl(null, 'cancelled')).toBeNull();
    expect(buildReturnUrl(undefined, { tokenId: TOKEN, ticker: 'S' })).toBeNull();
    expect(buildReturnUrl('https://evil.com/', 'cancelled')).toBeNull();
    expect(buildReturnUrl('http://scammerscartel.com/', 'cancelled')).toBeNull();
    for (const tokenId of [TXID, `${TXID}.0`, `${TXID}_`, `${'zz'.repeat(32)}_0`, `${TXID}_0&x=1`, '']) {
      expect(buildReturnUrl('https://scammerscartel.com/', { tokenId, ticker: 'S' })).toBeNull();
    }
    expect(buildReturnUrl('https://scammerscartel.com/', { tokenId: TOKEN, ticker: 'S&x=1' })).toBeNull();
  });
});

describe('mint link: icon fetch', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const respond = (body: BodyInit | null, headers: Record<string, string>, status = 200): typeof fetch =>
    (async () => new Response(body, { status, headers })) as unknown as typeof fetch;

  test('a small PNG comes back as a File, fetched without cookies, referrer or redirects', async () => {
    let init: RequestInit | undefined;
    let asked = '';
    const f = (async (u: string, i: RequestInit) => {
      asked = u;
      init = i;
      return new Response(PNG, { headers: { 'content-type': 'image/png' } });
    }) as unknown as typeof fetch;
    const file = await fetchLinkIcon('https://scammerscartel.com/i.png', f);
    expect(file?.type).toBe('image/png');
    expect(file?.size).toBe(PNG.byteLength);
    expect(asked).toBe('https://scammerscartel.com/i.png');
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
  });

  test('webp and jpeg are fine; anything else, an error status or a body over 100 KB is null', async () => {
    expect((await fetchLinkIcon('https://x.com/a', respond(PNG, { 'content-type': 'image/webp' })))?.type).toBe(
      'image/webp',
    );
    expect((await fetchLinkIcon('https://x.com/a', respond(PNG, { 'content-type': 'image/jpeg; q=1' })))?.type).toBe(
      'image/jpeg',
    );
    for (const t of ['image/svg+xml', 'image/gif', 'text/html', 'application/octet-stream', '']) {
      expect(await fetchLinkIcon('https://x.com/a', respond(PNG, { 'content-type': t }))).toBeNull();
    }
    expect(await fetchLinkIcon('https://x.com/a', respond(PNG, { 'content-type': 'image/png' }, 404))).toBeNull();
    expect(
      await fetchLinkIcon('https://x.com/a', respond(new Uint8Array(0), { 'content-type': 'image/png' })),
    ).toBeNull();
    const big = new Uint8Array(LINK_ICON_MAX_BYTES + 1);
    expect(await fetchLinkIcon('https://x.com/a', respond(big, { 'content-type': 'image/png' }))).toBeNull();
    expect(
      await fetchLinkIcon(
        'https://x.com/a',
        respond(PNG, { 'content-type': 'image/png', 'content-length': String(LINK_ICON_MAX_BYTES + 1) }),
      ),
    ).toBeNull();
    // A body that lies about its length is still cut off at the cap.
    expect(
      await fetchLinkIcon('https://x.com/a', respond(big, { 'content-type': 'image/png', 'content-length': '10' })),
    ).toBeNull();
  });

  test('non-https URLs are never fetched', async () => {
    let calls = 0;
    const f = (async () => {
      calls++;
      return new Response(PNG, { headers: { 'content-type': 'image/png' } });
    }) as unknown as typeof fetch;
    for (const u of ['http://x.com/a.png', 'javascript:alert(1)', 'data:image/png;base64,AA', '', null, undefined]) {
      expect(await fetchLinkIcon(u, f)).toBeNull();
    }
    expect(calls).toBe(0);
  });

  test('a network error or a slow server gives null, never a throw', async () => {
    const boom = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    expect(await fetchLinkIcon('https://x.com/a', boom)).toBeNull();
    const slow = ((_u: string, i: RequestInit) =>
      new Promise((_, reject) =>
        i.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
      )) as unknown as typeof fetch;
    expect(await fetchLinkIcon('https://x.com/a', slow, 20)).toBeNull();
  });
});
