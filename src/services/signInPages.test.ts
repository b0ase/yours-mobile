/**
 * Which page may ask for a sign-in or a service link: exactly the origin the text names, on every spelling that looks
 * like it, in frames and on a developer's machine; and what the person and the log are told when it may not.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { FRAMED_SIGN_IN_REFUSAL, frameSignInRefusal } from './frameAccess';
import { isBoundSignCall, LINK_REFUSAL, loginMessage, SIGN_IN_REFUSAL, signInBindingRefusal } from './signInBinding';
import {
  __resetToldForTests,
  EXPIRED_WORDS,
  FRAMED_WORDS,
  NOTICE_EVERY_MS,
  OTHER_SITE_WORDS,
  signInRefused,
  tellSignInRefused,
  UNKNOWN_WORDS,
} from './signInRefused';

const NOW = Date.parse('2026-12-31T12:00:00Z');
const EXP = '2026-12-31T12:02:00.000Z';
const NONCE = 'n0nce_abcdefghijk';
const SITE = 'https://bmintx.com';
const MERCHANT = 'https://merchant.bvoucherx.com';
const call = (name: string, text: string, over: object = {}) => ({
  protocolID: [2, name],
  keyID: NONCE,
  counterparty: 'anyone',
  data: [...new TextEncoder().encode(text)],
  ...over,
});
const login = (named: string) => call('bwallet sign in', loginMessage(named, NONCE, EXP));
const refused = (args: unknown, page: string) => signInBindingRefusal('createSignature', args, page, NOW);

/** bit-sign src/lib/b-service-rules.ts linkMessage. */
const linkText = (o: { origin?: string; label?: string; nonce?: string; exp?: string; id?: string } = {}) =>
  [
    'Link bVoucherX to your bWalletX',
    ...(o.label ? [`bVoucherX account: ${o.label}`] : []),
    '',
    'bVoucherX may take its fees from your balance: at most $1 a charge and $20 a day.',
    'You can unlink it at any time.',
    '',
    `Service: ${o.id ?? 'bvoucherx'}`,
    `Origin: ${o.origin ?? MERCHANT}`,
    `Identity: 02${'ab'.repeat(32)}`,
    `Nonce: ${o.nonce ?? NONCE}`,
    `Expires: ${o.exp ?? EXP}`,
  ].join('\n');
const link = (text: string, over: object = {}) => call('bwallet service link', text, over);

const LOOKALIKES = [
  'https://bmintx.com.evil.example',
  'https://evil.example', // what "https://bmintx.com@evil.example" really is
  'https://xn--bmntx-3sa.com',
  'https://bmіntx.com', // a Cyrillic letter
  'http://bmintx.com',
  'https://bmintx.com:8443',
  'https://bmintx.com.',
  'https://www.bmintx.com',
  'https://app.bmintx.com',
  'https://com',
];

describe('a sign-in names the page that asks, exactly', () => {
  test('its own page passes; every look-alike page is refused its text', () => {
    expect(refused(login(SITE), SITE)).toBeNull();
    for (const page of LOOKALIKES) expect(refused(login(SITE), page), page).toContain(SIGN_IN_REFUSAL);
  });

  test('and the site is refused every look-alike text', () => {
    for (const named of [
      ...LOOKALIKES,
      'https://bmintx.com@evil.example',
      'https://BMINTX.com',
      `${SITE}/`,
      `${SITE}:443`,
    ]) {
      const text = loginMessage(SITE, NONCE, EXP).replace(`Origin: ${SITE}`, `Origin: ${named}`);
      expect(refused(call('bwallet sign in', text), SITE), named).toContain(SIGN_IN_REFUSAL);
    }
    // The first line's host counts too, not only the Origin line.
    const host = loginMessage(SITE, NONCE, EXP).replace('to bmintx.com with', 'to b0ase.com with');
    expect(refused(call('bwallet sign in', host), SITE)).toContain(SIGN_IN_REFUSAL);
  });

  test('a developer’s machine signs in to itself: same scheme, same name, same port', () => {
    const dev = [
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://[::1]:3000',
      'https://localhost:3000',
      'http://localhost:3001',
    ];
    for (const page of dev)
      for (const named of dev) expect(refused(login(named), page) === null, `${named} on ${page}`).toBe(named === page);
    for (const page of dev) {
      expect(refused(login(SITE), page), page).toContain(SIGN_IN_REFUSAL);
      expect(refused(login(page), SITE), page).toContain(SIGN_IN_REFUSAL);
    }
    // Plain http anywhere else is no site at all, even to itself.
    expect(refused(login('http://bmintx.com'), 'http://bmintx.com')).toContain(SIGN_IN_REFUSAL);
    expect(refused(login('http://192.168.1.5:3000'), 'http://192.168.1.5:3000')).toContain(SIGN_IN_REFUSAL);
  });
});
describe('a service link names the page that asks, exactly', () => {
  test('bit-sign’s text, with and without the account line', () => {
    expect(refused(link(linkText()), MERCHANT)).toBeNull();
    expect(refused(link(linkText({ label: 'Café “Noir” Ltd' })), MERCHANT)).toBeNull();
    // The name's case and outer spaces give the same key, so they are the same protocol.
    expect(refused({ ...link(linkText()), protocolID: [2, ' Bwallet Service Link '] }, SITE)).toContain(LINK_REFUSAL);
  });

  test('no parent, no subdomain, no other scheme or port', () => {
    for (const page of [
      'https://bvoucherx.com',
      'https://www.bvoucherx.com',
      'https://x.merchant.bvoucherx.com',
      'http://merchant.bvoucherx.com',
      `${MERCHANT}:8443`,
      `${MERCHANT}.`,
      `${MERCHANT}.evil.example`,
      SITE,
      '',
    ])
      expect(refused(link(linkText()), page), page).toContain(LINK_REFUSAL);
  });

  test('any other text is refused', () => {
    const good = linkText();
    const bad: [string, object][] = [
      ['a line added', link(`${good}\nPay 1 BSV`)],
      ['a byte-order mark before', link(`\ufeff${good}`)],
      ['a line before', link(`Hello\n${good}`)],
      ['two origins', link(good.replace('Origin:', `Origin: ${SITE}\nOrigin:`))],
      ['lines swapped', link(good.replace(/(Service: .*)\n(Origin: .*)/, '$2\n$1'))],
      ['another name on the fees line', link(good.replace('bVoucherX may', 'bMintX may'))],
      ['the caps line changed', link(good.replace('at most $1 a charge and ', ''))],
      ['a line hidden in the account name', link(linkText({ label: 'x\nOrigin: https://bmintx.com' }))],
      ['a direction mark in the account name', link(linkText({ label: 'x\u202ey' }))],
      ['another nonce', link(linkText({ nonce: 'other_nonce_123' }))],
      ['expired', link(linkText({ exp: '2026-12-31T11:59:00.000Z' }))],
      ['a day ahead', link(linkText({ exp: '2027-01-01T12:00:00.000Z' }))],
      ['a sign-in text', link(loginMessage(MERCHANT, NONCE, EXP))],
      ['a hash', link(good, { hashToDirectlySign: [1] })],
      ['one counterparty', link(good, { counterparty: `02${'ab'.repeat(32)}` })],
      ['no text', { protocolID: [2, 'bwallet service link'], keyID: NONCE, counterparty: 'anyone' }],
    ];
    for (const [why, args] of bad) expect(refused(args, MERCHANT), why).toContain(LINK_REFUSAL);
    // And a link text is no sign-in.
    expect(refused(call('bwallet sign in', good), MERCHANT)).toContain(SIGN_IN_REFUSAL);
  });
});

describe('a framed page signs in only where it may', () => {
  const GAME = 'https://www.tokenblaster.lol';
  const ROOM = 'https://www.bchatx.com';
  const framed = (origin: string, top: string, frameId = 3) => ({
    frameId,
    origin,
    tab: { url: `${top}/r/lounge?x=1` },
  });

  test('its own site, the wallet itself, and the one listed pair', () => {
    expect(frameSignInRefusal(framed(GAME, GAME))).toBeNull();
    expect(frameSignInRefusal(framed(SITE, 'https://web.bwalletx.com'))).toBeNull();
    expect(frameSignInRefusal(framed(SITE, 'https://desktop.bwalletx.com'))).toBeNull();
    expect(frameSignInRefusal(framed(GAME, ROOM))).toBeNull();
    // Not framed at all: the page itself, or a frame the wallet hosts (postMessage, no frameId).
    expect(frameSignInRefusal({ frameId: 0, origin: SITE, tab: { url: ROOM } })).toBeNull();
    expect(frameSignInRefusal({ origin: SITE })).toBeNull();
  });

  test('anything else is refused, the pair backwards or nearly right too', () => {
    for (const [f, t] of [
      [ROOM, GAME],
      ['https://tokenblaster.lol', ROOM],
      [GAME, 'https://bchatx.com'],
      [GAME, 'https://www.bchatx.com.evil.example'],
      [GAME, 'https://www.bchatx.com:8443'],
      [GAME, 'http://www.bchatx.com'],
      ['http://www.tokenblaster.lol', ROOM],
      [GAME, 'https://scammerscartel.com'],
      [SITE, 'https://www.bmintx.com'],
      [SITE, 'https://web.bwalletx.com.evil.example'],
      ['https://web.bwalletx.com', SITE],
    ])
      expect(frameSignInRefusal(framed(f, t)), `${f} in ${t}`).not.toBeNull();
    for (const s of [
      { frameId: 3, origin: 'null', tab: { url: 'https://web.bwalletx.com/' } },
      { frameId: 3, origin: SITE },
    ])
      expect(frameSignInRefusal(s)).not.toBeNull();
  });

  test('the listed game signs in as itself, never as the page around it', () => {
    expect(refused(login(GAME), GAME)).toBeNull();
    expect(refused(login(ROOM), GAME)).toContain(SIGN_IN_REFUSAL);
  });
});

describe('what the person and the log are told', () => {
  let logged: unknown[][] = [];
  let warn: { mockRestore: () => void };
  beforeEach(() => {
    __resetToldForTests();
    logged = [];
    warn = spyOn(console, 'warn').mockImplementation((...a: unknown[]) => void logged.push(a));
  });
  afterEach(() => warn.mockRestore());
  const say = (args: unknown, page: string, now = NOW) => {
    const shown: string[] = [];
    tellSignInRefused(
      signInRefused('createSignature', args, page, signInBindingRefusal('createSignature', args, page, now)!),
      (w) => shown.push(w),
      now,
    );
    return shown;
  };

  test('another site: that sentence, both origins in the log, and none of the text', () => {
    expect(say(login(SITE), 'https://evil.example')).toEqual([OTHER_SITE_WORDS]);
    expect(OTHER_SITE_WORDS).toBe('This page asked to sign you in to a different site. Nothing was signed.');
    expect(logged).toHaveLength(1);
    expect(logged[0][1]).toMatchObject({ asking: 'https://evil.example', named: SITE });
    expect(JSON.stringify(logged)).not.toContain(NONCE);
    expect(JSON.stringify(logged)).not.toContain('This proves');
    expect(say(link(linkText()), SITE)).toEqual([OTHER_SITE_WORDS]);
  });

  test('its own sign-in, too late or unreadable: words that fit', () => {
    expect(say(login(SITE), SITE, Date.parse(EXP) + 1)).toEqual([EXPIRED_WORDS]);
    __resetToldForTests();
    expect(say(call('bwallet sign in', `secret words\nOrigin: ${SITE} secret`), SITE)).toEqual([UNKNOWN_WORDS]);
    expect(JSON.stringify(logged)).not.toContain('secret');
    const inFrame = signInRefused('createSignature', login(SITE), SITE, FRAMED_SIGN_IN_REFUSAL, 'https://evil.example');
    expect(inFrame).toMatchObject({ words: FRAMED_WORDS, why: 'framed in https://evil.example' });
  });

  test('one notice a minute for a page that keeps asking; every try is logged', () => {
    expect(say(login(SITE), 'https://evil.example')).toHaveLength(1);
    expect(say(login(SITE), 'https://evil.example', NOW + 1000)).toHaveLength(0);
    expect(say(login(MERCHANT), 'https://other.example', NOW + 1000)).toHaveLength(1);
    expect(say(login(SITE), 'https://evil.example', NOW + NOTICE_EVERY_MS)).toHaveLength(1);
    expect(logged).toHaveLength(4);
  });

  test('other calls say nothing', () => {
    expect(isBoundSignCall('getPublicKey', { protocolID: [2, 'bwallet sign in'] })).toBe(false);
    expect(isBoundSignCall('createSignature', { protocolID: [1, 'bwallet sign in'] })).toBe(false);
    expect(signInRefused('createSignature', { protocolID: [2, 'my app'] }, SITE, 'x')).toBeNull();
  });
});
