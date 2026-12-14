import { describe, expect, test } from 'bun:test';
import { coarseScreen, scrubReportText } from './reportScrub';

// Test fixtures only: made-up values in the shapes the wallet's errors carry.
const TXID = 'a'.repeat(8) + '0123456789abcdef'.repeat(3) + 'b'.repeat(8);
const PUBKEY = '02' + 'c3'.repeat(32);
const ADDRESS = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const BEEF = '0100beef' + '00ff'.repeat(200);
const B64 = 'AQC+7wH' + 'Zm9vYmFy0123456789ABCDEF'.repeat(3) + '==';

describe('scrubReportText (owner, 14 Dec 2026: no money or identity details in reports)', () => {
  test('takes out txids, outpoints, keys, BEEF and raw hex', () => {
    const out = scrubReportText(
      `broadcast failed for ${TXID}, outpoint ${TXID}.1, key ${PUBKEY}, beef ${BEEF}, script 76a914${'ab'.repeat(20)}88ac`,
    );
    expect(out).not.toContain(TXID);
    expect(out).not.toContain(PUBKEY);
    expect(out).not.toContain('00ff00ff');
    expect(out).not.toContain('76a914');
    expect(out).toContain('broadcast failed for');
  });

  test('takes out addresses, paymails, $handles and @handles', () => {
    const out = scrubReportText(
      `no destination for alice@bwalletx.com (${ADDRESS}); sent by $b0asex, mentioned @vexvoid; module @bsv/sdk`,
    );
    expect(out).not.toContain(ADDRESS);
    expect(out).not.toContain('alice');
    expect(out).not.toContain('b0asex');
    expect(out).not.toContain('vexvoid');
    expect(out).toContain('[paymail]');
    expect(out).toContain('[address]');
    expect(out).toContain('[handle]');
    // An npm scope is a code location, not a person.
    expect(out).toContain('@bsv/sdk');
  });

  test('takes out derivation details: protocol IDs, key IDs, prefixes, suffixes, counterparties', () => {
    const out = scrubReportText(
      `createSignature failed: protocolID: [2, "bchatx room"], keyID=room-42, derivationPrefix: "pre12345", ` +
        `derivation_suffix='suf'; counterparty: 03abcdef; {"identityKey":"${PUBKEY}","senderIdentityKey":"x"}`,
    );
    for (const leaked of ['bchatx room', 'room-42', 'pre12345', "'suf'", '03abcdef', PUBKEY])
      expect(out).not.toContain(leaked);
    expect(out).toContain('createSignature failed');
    expect(out).toContain('protocolID: [hidden]');
    expect(out).toContain('keyID: [hidden]');
  });

  test('takes out exact amounts and balances', () => {
    const out = scrubReportText(
      `insufficient funds: need 12,345 sats, balance 0.5 BSV, {"satoshis":4321}, amount 999, fee of 12, worth $3.10`,
    );
    for (const leaked of ['12,345', '0.5', '4321', '999', 'fee of 12', '3.10']) expect(out).not.toContain(leaked);
    expect(out).toContain('insufficient funds');
  });

  test('takes out base64 data, tokens and URL queries, keeps the URL', () => {
    const out = scrubReportText(
      `fetch https://api.example.com/v1/owner?address=${ADDRESS}#frag failed; Bearer abc.def; beef64 ${B64}; eyJhbGciOi.eyJzdWIi.sig`,
    );
    expect(out).toContain('https://api.example.com/v1/owner');
    expect(out).not.toContain('address=');
    expect(out).not.toContain('abc.def');
    expect(out).not.toContain(B64);
    expect(out).not.toContain('eyJhbGciOi');
  });

  test('still hides recovery words and private keys (redactSecrets)', () => {
    const wif = 'L' + '1'.repeat(51);
    const out = scrubReportText(
      `seed: abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about, wif ${wif}`,
    );
    expect(out).not.toContain('abandon abandon');
    expect(out).not.toContain(wif);
  });

  test('keeps what fixing the bug needs: the words, codes, versions, step names', () => {
    const msg = 'WERR_REVIEW_ACTIONS: results require review (HTTP 409) at step sign · Version: 5.2.61 · Platform: ios';
    expect(scrubReportText(msg)).toBe(msg);
    expect(scrubReportText('TypeError: Cannot read properties of undefined (reading "length")')).toBe(
      'TypeError: Cannot read properties of undefined (reading "length")',
    );
  });

  test('is idempotent and never throws on odd input', () => {
    const once = scrubReportText(`txid: ${TXID} to $alice at ${ADDRESS}, 500 sats`);
    expect(scrubReportText(once)).toBe(once);
    expect(scrubReportText(undefined)).toBe('');
    expect(scrubReportText(null)).toBe('');
    expect(scrubReportText(42)).toBe('42');
  });
});

describe('coarseScreen', () => {
  test('keeps plain screen names, drops handles, tickers, outpoints and ids', () => {
    expect(coarseScreen('/m/wallet')).toBe('/m/wallet');
    expect(coarseScreen('/m/settings › storage')).toBe('/m/settings › storage');
    expect(coarseScreen('/m/claim/alice')).toBe('/m/claim/:id');
    expect(coarseScreen('/m/friends/vexvoid')).toBe('/m/friends/:id');
    expect(coarseScreen(`/m/nfts/${TXID}_0`)).toBe('/m/nfts/:id');
    expect(coarseScreen('/m/seal/BCORPBOARD/0c1d2e3f-4a5b')).toBe('/m/seal/:id/:id');
    expect(coarseScreen('/m/media/album/123')).toBe('/m/media/album/:id');
    expect(coarseScreen('/m/u/b0asex')).toBe('/m/u/:id');
    expect(coarseScreen('/m/chat › $BOASE')).toBe('/m/chat › :id');
    expect(coarseScreen('')).toBe('');
    expect(coarseScreen(undefined)).toBe('');
  });
});
