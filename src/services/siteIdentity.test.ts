/**
 * Ask before sharing your identity with a new site (services/siteIdentity.ts, docs/SITE-IDENTITY.md; RB, 14 Dec 2026).
 * Family sites and sites already used on this device see the sheet exactly as before; a new third-party site sees a
 * plain-words identity line of its own, pre-ticked, that can be unticked. Unticked means the normal denial.
 */
import { describe, expect, test } from 'bun:test';
import { buildSheetModel, isIdentityKeyRequest, sheetAnswer, type BundleRequest } from './permissionBundle';
import {
  buildSeed,
  choiceFor,
  forgetChoice,
  grantedBefore,
  identityStatus,
  isFamilyIdentitySite,
  isSiteKeyProtocol,
  isSiteKeyProtocolName,
  newSiteIdentityLine,
  parseSeed,
  SITE_KEY_PROTOCOL,
  siteKeyLine,
  withChoice,
} from './siteIdentity';

const SINCE = Date.parse('2026-12-14T12:00:00.000Z');
const BEFORE = SINCE - 60_000;
const AFTER = SINCE + 60_000;

const idKey = (id: string, originator: string, extra: Partial<BundleRequest> = {}): BundleRequest => ({
  requestID: id,
  type: 'protocol',
  originator,
  protocolID: [1, 'identity key retrieval'],
  counterparty: 'self',
  ...extra,
});

describe('which sites are asked', () => {
  test('family sites are never asked (as today)', () => {
    for (const o of [
      'bwalletx.com',
      'web.bwalletx.com',
      'https://id.bwalletx.com',
      'bchatx.com',
      'www.bchatx.com',
      'tokenblaster.lol',
      'bitcoinchat.online',
      'www.bitcoinchat.online',
      'localhost:5173',
      '127.0.0.1:3000',
    ])
      expect(isFamilyIdentitySite(o)).toBe(true);
    for (const o of ['shop.example', 'bwalletx.com.evil.example', 'evilbwalletx.com', 'bchatx.co'])
      expect(isFamilyIdentitySite(o)).toBe(false);
  });

  test('a family site is known with no seed at all', () => {
    expect(identityStatus({ originator: 'web.bwalletx.com', seed: null, hadOldGrant: false })).toBe('known');
  });

  test('a site used on this device before the seed is known (as today)', () => {
    const seed = { since: SINCE, hosts: ['shop.example'] };
    expect(identityStatus({ originator: 'shop.example', seed, hadOldGrant: false })).toBe('known');
    expect(identityStatus({ originator: 'https://Shop.Example:8443', seed, hadOldGrant: false })).toBe('known');
  });

  test('a site with a grant from before the seed is known (as today)', () => {
    const seed = { since: SINCE, hosts: [] };
    expect(identityStatus({ originator: 'shop.example', seed, hadOldGrant: true })).toBe('known');
  });

  test('a third-party site new on this device is asked', () => {
    const seed = { since: SINCE, hosts: ['other.example'] };
    expect(identityStatus({ originator: 'shop.example', seed, hadOldGrant: false })).toBe('new');
    // The seed could not be read: asked, never told nothing.
    expect(identityStatus({ originator: 'shop.example', seed: null, hadOldGrant: false })).toBe('new');
  });

  test('a recorded choice wins over the seed; a family site is never declined', () => {
    const seed = { since: SINCE, hosts: [] };
    expect(identityStatus({ originator: 'shop.example', choice: 'shared', seed, hadOldGrant: false })).toBe('known');
    expect(identityStatus({ originator: 'shop.example', choice: 'declined', seed, hadOldGrant: true })).toBe(
      'declined',
    );
    expect(identityStatus({ originator: 'bchatx.com', choice: 'declined', seed, hadOldGrant: false })).toBe('known');
  });
});

describe('the one-time seed', () => {
  test('takes sites first seen, reconnected or framed before it, and nothing after', () => {
    const seed = buildSeed(SINCE, {
      connectionLog: {
        'old.example': { firstSeen: BEFORE },
        'https://Mixed.Example:8443': { firstSeen: BEFORE },
        'notime.example': {},
        'new.example': { firstSeen: AFTER },
      },
      reconnect: { off: { 'off.example': BEFORE, 'offlater.example': AFTER }, seen: { 'seen.example': BEFORE } },
      framePairs: ['frame.example|top.example'],
    });
    expect(seed.since).toBe(SINCE);
    expect(seed.hosts.sort()).toEqual(
      [
        'frame.example',
        'mixed.example',
        'notime.example',
        'off.example',
        'old.example',
        'seen.example',
        'top.example',
      ].sort(),
    );
  });

  test('bad records give an empty seed, and a stored seed round-trips', () => {
    expect(buildSeed(SINCE, { connectionLog: 'x', reconnect: 7, framePairs: { a: 1 } }).hosts).toEqual([]);
    const seed = buildSeed(SINCE, { connectionLog: { 'a.example': { firstSeen: BEFORE } } });
    expect(parseSeed(JSON.parse(JSON.stringify(seed)))).toEqual(seed);
    expect(parseSeed(null)).toBeNull();
    expect(parseSeed({ since: 'x', hosts: [] })).toBeNull();
  });

  test('a grant counts only from before the seed (no time = old)', () => {
    expect(grantedBefore([{ grantedAt: AFTER }], SINCE)).toBe(false);
    expect(grantedBefore([{ grantedAt: AFTER }, { grantedAt: BEFORE }], SINCE)).toBe(true);
    expect(grantedBefore([{}], SINCE)).toBe(true);
    expect(grantedBefore([], SINCE)).toBe(false);
  });
});

describe('choices and Revoke all', () => {
  test('a choice is kept per account and per site (host form)', () => {
    let all = withChoice(undefined, 'acct1', 'https://Shop.Example:8443', 'declined');
    all = withChoice(all, 'acct2', 'shop.example', 'shared');
    expect(choiceFor(all, 'acct1', 'shop.example')).toBe('declined');
    expect(choiceFor(all, 'acct2', 'shop.example')).toBe('shared');
    expect(choiceFor(all, 'acct1', 'other.example')).toBeUndefined();
    // Junk in storage is ignored.
    expect(choiceFor({ acct1: { 'shop.example': 'maybe' } }, 'acct1', 'shop.example')).toBeUndefined();
  });

  test('Revoke all for a site clears its choice (this account, or every account)', () => {
    let all = withChoice(undefined, 'acct1', 'shop.example', 'declined');
    all = withChoice(all, 'acct1', 'other.example', 'declined');
    all = withChoice(all, 'acct2', 'shop.example', 'declined');
    const mine = forgetChoice(all, 'shop.example', ['acct1']);
    expect(choiceFor(mine, 'acct1', 'shop.example')).toBeUndefined();
    expect(choiceFor(mine, 'acct1', 'other.example')).toBe('declined');
    expect(choiceFor(mine, 'acct2', 'shop.example')).toBe('declined');
    const everyone = forgetChoice(all, 'https://shop.example');
    expect(choiceFor(everyone, 'acct1', 'shop.example')).toBeUndefined();
    expect(choiceFor(everyone, 'acct2', 'shop.example')).toBeUndefined();
    // After it, the site is asked again.
    const seed = { since: SINCE, hosts: [] };
    expect(
      identityStatus({
        originator: 'shop.example',
        choice: choiceFor(everyone, 'acct1', 'shop.example'),
        seed,
        hadOldGrant: false,
      }),
    ).toBe('new');
  });
});

describe('the sheet', () => {
  test('a known site sees the identity line exactly as before', () => {
    const m = buildSheetModel({ originator: 'shop.example', items: [idKey('id', 'shop.example')] });
    expect(m.lines[0].text).toBe('See your public identity (the key that names you)');
    expect(m.lines[0].identityShare).toBeUndefined();
  });

  test('a new site sees the plain-words line, pre-ticked, on its own', () => {
    const m = buildSheetModel({
      originator: 'shop.example',
      items: [idKey('id', 'shop.example', { newSiteIdentity: true })],
    });
    expect(m.lines[0].text).toBe(
      'Share your identity with shop.example. Sites that have it can recognise you across each other',
    );
    expect(m.lines[0].text).toBe(newSiteIdentityLine('shop.example'));
    expect(m.lines[0].identityShare).toBe(true);
    expect(m.lines[0].checked).toBe(true);
    expect(m.lines[0].risky).toBe(false);
  });

  test('never fake: unticking the identity line denies it; Allow still grants the rest', () => {
    const m = buildSheetModel({
      originator: 'shop.example',
      items: [
        idKey('id', 'shop.example', { newSiteIdentity: true }),
        idKey('other', 'shop.example', { protocolID: [2, 'shop orders'] }),
      ],
    });
    const ticked = sheetAnswer(m, 'allow', {}, true);
    expect(ticked.decisions).toEqual({ id: true, other: true });
    const unticked = sheetAnswer(m, 'allow', { id: false }, true);
    // A plain No for that request (the normal BRC-100 denial in background.ts), never a different key.
    expect(unticked.decisions).toEqual({ id: false, other: true });
    expect(sheetAnswer(m, 'notNow', {}, true).decisions).toEqual({ id: false, other: false });
  });

  test('a privileged identity request is not the plain one and gets no new wording', () => {
    const r = idKey('p', 'shop.example', { privileged: true, newSiteIdentity: true });
    expect(isIdentityKeyRequest(r)).toBe(false);
    expect(buildSheetModel({ originator: 'shop.example', items: [r] }).lines[0].identityShare).toBeUndefined();
  });

  test('the site-only key names its site and is a sign-in to it alone', () => {
    const r: BundleRequest = {
      requestID: 'k',
      type: 'protocol',
      originator: 'shop.example',
      protocolID: [2, 'site identity key'],
      counterparty: 'self',
    };
    const line = buildSheetModel({ originator: 'shop.example', items: [r] }).lines[0];
    expect(line.text).toBe("Use a key made only for shop.example. Other sites can't use it to recognise you");
    expect(line.text).toBe(siteKeyLine('shop.example'));
    expect(line.signIn).toBe(true);
  });

  test('the protocol name matches as the key deriver reads it', () => {
    expect(SITE_KEY_PROTOCOL).toEqual([2, 'site identity key']);
    expect(isSiteKeyProtocolName('  Site Identity Key ')).toBe(true);
    expect(isSiteKeyProtocol([1, 'site identity key'])).toBe(true);
    expect(isSiteKeyProtocol([2, 'site identity keys'])).toBe(false);
    expect(isSiteKeyProtocol('site identity key')).toBe(false);
  });
});
