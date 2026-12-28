import { describe, expect, test } from 'bun:test';
import {
  frameAllowlist,
  frameOriginFor,
  framingAllowed,
  framingProbeSiblings,
  handoffOrigins,
  isAllowedFrameOrigin,
  parseXdmRequest,
  FRAME_BITSIGN_CAPABILITIES,
  toXdmResponse,
} from './frameBridge';

const allow = frameAllowlist([
  'https://bitcoin-writer.com/',
  'https://www.bitcoin-mint.com/mint',
  'http://insecure.example',
  'not a url',
]);

describe('allowlist', () => {
  test('keeps exact https origins only', () => {
    expect([...allow].sort()).toEqual(['https://bitcoin-writer.com', 'https://www.bitcoin-mint.com']);
  });
  test('origin checks are exact', () => {
    expect(isAllowedFrameOrigin('https://bitcoin-writer.com', allow)).toBe(true);
    expect(isAllowedFrameOrigin('https://evil.bitcoin-writer.com', allow)).toBe(false);
    expect(isAllowedFrameOrigin('https://bitcoin-writer.com.evil.io', allow)).toBe(false);
    expect(isAllowedFrameOrigin('http://bitcoin-writer.com', allow)).toBe(false);
    expect(isAllowedFrameOrigin('https://bitcoin-writer.com/path', allow)).toBe(false);
    expect(isAllowedFrameOrigin('https://bitcoin-writer.com:8443', allow)).toBe(false);
    expect(isAllowedFrameOrigin('null', allow)).toBe(false);
    expect(isAllowedFrameOrigin('', allow)).toBe(false);
  });
  test('frameOriginFor maps URLs to allowlisted origins', () => {
    expect(frameOriginFor('https://www.bitcoin-mint.com/other?x=1', allow)).toBe('https://www.bitcoin-mint.com');
    expect(frameOriginFor('https://bitcoin-mint.com/mint', allow)).toBeNull();
    expect(frameOriginFor('javascript:alert(1)', allow)).toBeNull();
  });
});

describe('XDM request validation', () => {
  const ok = { type: 'CWI', isInvocation: true, id: 'abc', call: 'getPublicKey', args: { identityKey: true } };
  test('accepts a well-formed BRC-100 call', () => {
    expect(parseXdmRequest(ok)).toEqual({ id: 'abc', call: 'getPublicKey', args: { identityKey: true } });
    expect(parseXdmRequest({ ...ok, args: undefined })?.args).toEqual({});
  });
  test('bitsign.capabilities: accepted, answered by the frame (no native pad, one-approval seal)', () => {
    expect(parseXdmRequest({ ...ok, call: 'bitsign.capabilities', args: {} })?.call).toBe('bitsign.capabilities');
    expect(FRAME_BITSIGN_CAPABILITIES).toEqual({
      drawSignature: false,
      oneApprovalSeal: true,
      frameSession: true,
      signAs: true,
      privateOffers: true,
    });
    // Only the capabilities probe: the native pad itself is not offered in the frame.
    expect(parseXdmRequest({ ...ok, call: 'bitsign.drawSignature' })).toBeNull();
  });
  test('private offers (window.CWI.swap over XDM) are admitted; handleSiteCall decides per edition', () => {
    for (const call of ['bwxSwapOffer', 'bwxSwapAccept', 'bwxSwapRelease'])
      expect(parseXdmRequest({ ...ok, call, args: { ref: 'r' } })?.call).toBe(call);
    expect(parseXdmRequest({ ...ok, call: 'bwxSwapWithdraw' })).toBeNull();
    expect(parseXdmRequest({ ...ok, call: 'PRIVATE_OFFER_WITHDRAW' })).toBeNull();
  });
  test('rejects malformed or foreign messages', () => {
    expect(parseXdmRequest(null)).toBeNull();
    expect(parseXdmRequest('CWI')).toBeNull();
    expect(parseXdmRequest([ok])).toBeNull();
    expect(parseXdmRequest({ ...ok, type: 'other' })).toBeNull();
    expect(parseXdmRequest({ ...ok, isInvocation: false })).toBeNull();
    expect(parseXdmRequest({ ...ok, id: '' })).toBeNull();
    expect(parseXdmRequest({ ...ok, id: 'x'.repeat(200) })).toBeNull();
    expect(parseXdmRequest({ ...ok, id: 5 })).toBeNull();
    expect(parseXdmRequest({ ...ok, call: 'MASTER_BACKUP' })).toBeNull();
    expect(parseXdmRequest({ ...ok, call: 'getBalance' })).toBeNull();
    expect(parseXdmRequest({ ...ok, args: [1] })).toBeNull();
    expect(parseXdmRequest({ ...ok, args: 'x' })).toBeNull();
  });
  test('maps wallet replies to XDM responses', () => {
    expect(toXdmResponse('1', { success: true, data: { publicKey: '02ab' } })).toEqual({
      type: 'CWI',
      isInvocation: false,
      id: '1',
      status: 'success',
      result: { publicKey: '02ab' },
    });
    expect(toXdmResponse('2', { success: false, error: 'User denied' })).toMatchObject({
      status: 'error',
      description: 'User denied',
      code: 1,
    });
    expect(toXdmResponse('3', undefined)).toMatchObject({ status: 'error', description: 'Request failed' });
  });
});

describe('framing headers', () => {
  const ios = 'capacitor://localhost';
  const android = 'https://localhost';
  test('no headers → allowed', () => {
    expect(framingAllowed({}, ios)).toBe(true);
  });
  test('X-Frame-Options refuses', () => {
    expect(framingAllowed({ 'X-Frame-Options': 'DENY' }, ios)).toBe(false);
    expect(framingAllowed({ 'x-frame-options': 'SAMEORIGIN' }, android)).toBe(false);
  });
  test('frame-ancestors overrides X-Frame-Options', () => {
    const csp = "default-src 'self'; frame-ancestors 'self' capacitor://localhost https://localhost";
    const h = { 'content-security-policy': csp, 'x-frame-options': 'SAMEORIGIN' };
    expect(framingAllowed(h, ios)).toBe(true);
    expect(framingAllowed(h, android)).toBe(true);
    expect(framingAllowed({ 'content-security-policy': "frame-ancestors 'self'" }, ios)).toBe(false);
    expect(framingAllowed({ 'content-security-policy': "frame-ancestors 'none'" }, android)).toBe(false);
  });
  test('wildcards, scheme-only and ports', () => {
    expect(framingAllowed({ 'content-security-policy': 'frame-ancestors *' }, android)).toBe(true);
    expect(framingAllowed({ 'content-security-policy': 'frame-ancestors capacitor:' }, ios)).toBe(true);
    expect(framingAllowed({ 'content-security-policy': 'frame-ancestors https://*.vercel.app' }, android)).toBe(false);
    expect(framingAllowed({ 'content-security-policy': 'frame-ancestors https://localhost:*' }, android)).toBe(true);
    expect(framingAllowed({ 'content-security-policy': 'frame-ancestors https://localhost:8443' }, android)).toBe(
      false,
    );
  });
});

describe('biometric gate additions (docs/BIOMETRIC-GATE.md)', () => {
  test('getLastVerification is a valid in-frame call', () => {
    expect(parseXdmRequest({ type: 'CWI', isInvocation: true, id: '1', call: 'getLastVerification' })).toEqual({
      id: '1',
      call: 'getLastVerification',
      args: {},
    });
  });
  test('timeouts keep their code', () => {
    expect(toXdmResponse('9', { success: false, error: 'late', code: 'ERR_WALLET_TIMEOUT' })).toMatchObject({
      status: 'error',
      code: 'ERR_WALLET_TIMEOUT',
    });
    expect(toXdmResponse('9', { success: false, error: 'late', code: 'ERR_USER_VERIFICATION_TIMEOUT' })).toMatchObject({
      code: 'ERR_USER_VERIFICATION_TIMEOUT',
    });
  });
  test('pre-approval errors keep their code, by code or by sentence (not the generic 1)', async () => {
    const { WALLET_NOT_READY_MESSAGE, WALLET_LOCKED_TIMEOUT_MESSAGE } =
      await import('../../services/preApprovalTimeout');
    expect(toXdmResponse('10', { success: false, error: WALLET_NOT_READY_MESSAGE })).toMatchObject({
      status: 'error',
      description: WALLET_NOT_READY_MESSAGE,
      code: 'ERR_WALLET_NOT_READY',
    });
    expect(toXdmResponse('11', { success: false, error: 'x', code: 'ERR_WALLET_LOCKED_TIMEOUT' })).toMatchObject({
      code: 'ERR_WALLET_LOCKED_TIMEOUT',
    });
    expect(toXdmResponse('12', { success: false, error: WALLET_LOCKED_TIMEOUT_MESSAGE })).toMatchObject({
      code: 'ERR_WALLET_LOCKED_TIMEOUT',
    });
    expect(toXdmResponse('13', { success: false, error: 'something else' })).toMatchObject({ code: 1 });
  });
  test('in-frame discovery messages', async () => {
    const { isWalletRequestMessage, walletAnnounceMessage } = await import('./frameBridge');
    expect(isWalletRequestMessage({ type: 'brc100:requestWallet' })).toBe(true);
    expect(isWalletRequestMessage({ type: 'CWI' })).toBe(false);
    expect(isWalletRequestMessage(null)).toBe(false);
    expect(walletAnnounceMessage({ name: 'bWalletX', icon: 'data:', rdns: 'space.bwallet.mobile', uuid: 'u' })).toEqual(
      {
        type: 'brc100:announceWallet',
        info: {
          name: 'bWalletX',
          icon: 'data:',
          rdns: 'space.bwallet.mobile',
          uuid: 'u',
          kind: 'in-app',
          substrate: 'XDM',
        },
      },
    );
  });
});

// b_feedback #183/#185: treechat.com frames, but its links go to app.treechat.com (X-Frame-Options: DENY).
describe('landing pages that hand off to another origin', () => {
  const html = `<a href="https://app.treechat.com/signup">Join</a><a href='https://app.treechat.com/'>Open</a>
    <a href="https://treechat.com/about">About</a><a href="https://x.com/treechat">X</a>
    <a href="http://old.treechat.com/">old</a><a href=https://docs.treechat.com/start>Docs</a>`;
  test('finds sibling https origins once each, not the page itself or other sites', () => {
    expect(handoffOrigins(html, 'https://treechat.com')).toEqual([
      'https://app.treechat.com',
      'https://docs.treechat.com',
    ]);
  });
  test('caps the number probed and survives junk', () => {
    expect(handoffOrigins(html, 'https://treechat.com', 1)).toEqual(['https://app.treechat.com']);
    expect(handoffOrigins('', 'https://treechat.com')).toEqual([]);
    expect(handoffOrigins(html, 'not a url')).toEqual([]);
  });
  // Owner's iPhone, 4 Dec 2026 10:39Z: a bChatX sign QR opened chat.bwalletx.com (the fallback origin). Its mobile dock
  // links the wallet (web.bwalletx.com: frame-ancestors 'none', XFO DENY) and bwalletx.com/get, both under bwalletx.com,
  // so the probe read them as hand-offs, refused the frame and opened the native browser, where the seal hung.
  const bchatxDock = `<div bchatx-dock=""><a href="https://web.bwalletx.com/" data-bwalletx-out="">Wallet</a></div>
    <a href="https://bwalletx.com/get">Get bWalletX</a><a href="https://desk.bwalletx.com/">Desk</a>`;
  test("the wallet's own app origins are never a hand-off (they frame bApps, they are never framed)", () => {
    const found = handoffOrigins(bchatxDock, 'https://agents.bwalletx.com/');
    expect(found).not.toContain('https://web.bwalletx.com');
    expect(found).toEqual(['https://bwalletx.com', 'https://desk.bwalletx.com']);
  });
  test('bChatX, on either origin, is not probed for hand-offs: its links to the bwalletx.com family are not hand-offs', () => {
    for (const page of [
      'https://chat.bwalletx.com/contracts/mine?openDoc=138e9249-3204-4b08-ab82-e24732e63a44',
      'https://www.bchatx.com/contracts/mine',
    ])
      expect(framingProbeSiblings(bchatxDock, page, new URL(page).origin)).toEqual([]);
  });
  test('other bApps keep the hand-off probe (Treechat)', () => {
    expect(framingProbeSiblings(html, 'https://treechat.com', 'https://treechat.com')).toEqual([
      'https://app.treechat.com',
      'https://docs.treechat.com',
    ]);
  });
  test('the refusal that broke Treechat is caught by the header check', () => {
    const appHeaders = { 'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' };
    expect(framingAllowed(appHeaders, 'https://localhost')).toBe(false);
  });
});

test('bchatx.frameSession is a call the frame accepts (answered by the frame host for bChatX only)', () => {
  const ok = { type: 'CWI', isInvocation: true, id: 'abc', call: 'bchatx.frameSession', args: { mode: 'code' } };
  expect(parseXdmRequest(ok)).toEqual({ id: 'abc', call: 'bchatx.frameSession', args: { mode: 'code' } });
  expect(parseXdmRequest({ ...ok, call: 'bchatx.frameToken' })).toBeNull();
});
