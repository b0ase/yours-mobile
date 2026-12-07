/**
 * Golden fixtures for sealNow.test.ts, made with bit-sign origin/main 129eba40 (#855) itself: each document was stamped
 * by bit-sign lib/nds-seal-stamp.ts injectSealStamp, and `hashes` are bit-sign lib/nds-seal-verify.ts
 * hashedFormCandidates over it (the text a browser reads, BOM dropped). `script` is lib/seal-inscription.ts
 * sealLockingScriptHex(payload). If the phone port drifts from bit-sign by one byte, these turn red.
 */
export const SEAL_NOW_GOLDEN = {
  one: {
    html: '<!DOCTYPE html>\n<html><head><title>Minute 002</title><script type="application/npg-sig-manifest+json">{"documentTitle":"Board Minute 002","documentRef":"BCORP-BM-2026-08-20-002","signatureFields":[{"id":"f1","name":"Richard","signerHandle":"$Boase","required":true}]}</script></head>\n<BODY>\n<p>Resolved — café ✓</p>\n<div data-sig-anchor="f1" data-signed-at="2026-08-20T10:00:00Z" data-sig-attestation="abcdef01">sig</div>\n<div data-sig-anchor="f2" data-signed-at="2026-08-19T10:00:00Z" data-sig-attestation="0badc0de">sig</div>\n<div id="nds-seals" style="margin-top:28px;padding-top:12px;border-top:2px solid #18181b"><div style="font:700 11px/1.4 -apple-system,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#71717a;margin-bottom:8px">On-chain seals</div><div class="nds-seal" data-seal-handle="boase" data-seal-onchain="false" style="margin:6px 0;padding:10px 14px;border:1px solid #fcd34d;border-radius:8px;font:12px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;color:#3f3f46;background:#fffbeb;overflow-wrap:anywhere"><span style="font-weight:700;color:#a16207">✎ Signed — not on chain</span> &middot; <span style="font-weight:600">$boase</span> &middot; 2026-08-20 10:05:00 UTC &middot; <span style="color:#a16207">no transaction — the signature stands, the timestamp is missing</span> &middot; sha-256 <code style="font-size:11px;word-break:break-all">e387ea7011111111111111111111111111111111111111111111111111111111</code></div><!--nds-seal-slot--></div></BODY>\n</html>\n',
    hashes: [
      'dcb0b8d1bdebbc6e3c3a817c05aa4cfbefc1785c36feda2d8ba4050f2a107a53',
      '25af600435af6e1adaa4f7acff082d2528d5847026fb291de772e7d918bce4a1',
      '2a003f4e99b2ec1ce13f80f7ee67be897272468495c26a983f7eddb30578489a',
    ],
  },
  two: {
    html: '<!DOCTYPE html>\n<html><head><title>Minute 002</title><script type="application/npg-sig-manifest+json">{"documentTitle":"Board Minute 002","documentRef":"BCORP-BM-2026-08-20-002","signatureFields":[{"id":"f1","name":"Richard","signerHandle":"$Boase","required":true}]}</script></head>\n<BODY>\n<p>Resolved — café ✓</p>\n<div data-sig-anchor="f1" data-signed-at="2026-08-20T10:00:00Z" data-sig-attestation="abcdef01">sig</div>\n<div data-sig-anchor="f2" data-signed-at="2026-08-19T10:00:00Z" data-sig-attestation="0badc0de">sig</div>\n<div id="nds-seals" style="margin-top:28px;padding-top:12px;border-top:2px solid #18181b"><div style="font:700 11px/1.4 -apple-system,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#71717a;margin-bottom:8px">On-chain seals</div><div class="nds-seal" data-seal-handle="boase" data-seal-onchain="false" style="margin:6px 0;padding:10px 14px;border:1px solid #fcd34d;border-radius:8px;font:12px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;color:#3f3f46;background:#fffbeb;overflow-wrap:anywhere"><span style="font-weight:700;color:#a16207">✎ Signed — not on chain</span> &middot; <span style="font-weight:600">$boase</span> &middot; 2026-08-20 10:05:00 UTC &middot; <span style="color:#a16207">no transaction — the signature stands, the timestamp is missing</span> &middot; sha-256 <code style="font-size:11px;word-break:break-all">e387ea7011111111111111111111111111111111111111111111111111111111</code></div><div class="nds-seal" data-seal-handle="bails" style="margin:6px 0;padding:10px 14px;border:1px solid #d4d4d8;border-radius:8px;font:12px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;color:#3f3f46;background:#fafafa;overflow-wrap:anywhere"><span style="font-weight:700;color:#16a34a">⛓ Sealed on Bitcoin</span> &middot; <span style="font-weight:600">$bails</span> &middot; 2026-11-03 10:05:00 UTC &middot; tx <a href="https://whatsonchain.com/tx/fd5afeeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" style="color:#2563eb;text-decoration:none;word-break:break-all">fd5afeeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</a> &middot; sha-256 <code style="font-size:11px;word-break:break-all">cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc</code></div><!--nds-seal-slot--></div></BODY>\n</html>\n',
    hashes: [
      '860cef91ca661403d450ec92b14908a5733e7839285103b32536be05beffbe25',
      '3fbdd2703a697ff13d6da187605a9746ca708afbf8d053b4759f3a0fd155c68f',
      'a1afa4b0df24171197e06b81e9a18db0d0cc3f471a7564bfcf491839c38d246c',
    ],
  },
  noStamp: {
    html: '<!DOCTYPE html>\n<html><head><title>Minute 002</title><script type="application/npg-sig-manifest+json">{"documentTitle":"Board Minute 002","documentRef":"BCORP-BM-2026-08-20-002","signatureFields":[{"id":"f1","name":"Richard","signerHandle":"$Boase","required":true}]}</script></head>\n<BODY>\n<p>Resolved — café ✓</p>\n<div data-sig-anchor="f1" data-signed-at="2026-08-20T10:00:00Z" data-sig-attestation="abcdef01">sig</div>\n<div data-sig-anchor="f2" data-signed-at="2026-08-19T10:00:00Z" data-sig-attestation="0badc0de">sig</div>\n</BODY>\n</html>\n',
    hashes: [
      'dcb0b8d1bdebbc6e3c3a817c05aa4cfbefc1785c36feda2d8ba4050f2a107a53',
      '25af600435af6e1adaa4f7acff082d2528d5847026fb291de772e7d918bce4a1',
      '2a003f4e99b2ec1ce13f80f7ee67be897272468495c26a983f7eddb30578489a',
    ],
  },
  bom: {
    html: '﻿<!DOCTYPE html>\n<html><head><title>Minute 002</title><script type="application/npg-sig-manifest+json">{"documentTitle":"Board Minute 002","documentRef":"BCORP-BM-2026-08-20-002","signatureFields":[{"id":"f1","name":"Richard","signerHandle":"$Boase","required":true}]}</script></head>\n<BODY>\n<p>Resolved — café ✓</p>\n<div data-sig-anchor="f1" data-signed-at="2026-08-20T10:00:00Z" data-sig-attestation="abcdef01">sig</div>\n<div data-sig-anchor="f2" data-signed-at="2026-08-19T10:00:00Z" data-sig-attestation="0badc0de">sig</div>\n<div id="nds-seals" style="margin-top:28px;padding-top:12px;border-top:2px solid #18181b"><div style="font:700 11px/1.4 -apple-system,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#71717a;margin-bottom:8px">On-chain seals</div><div class="nds-seal" data-seal-handle="boase" data-seal-onchain="false" style="margin:6px 0;padding:10px 14px;border:1px solid #fcd34d;border-radius:8px;font:12px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;color:#3f3f46;background:#fffbeb;overflow-wrap:anywhere"><span style="font-weight:700;color:#a16207">✎ Signed — not on chain</span> &middot; <span style="font-weight:600">$boase</span> &middot; 2026-08-20 10:05:00 UTC &middot; <span style="color:#a16207">no transaction — the signature stands, the timestamp is missing</span> &middot; sha-256 <code style="font-size:11px;word-break:break-all">e387ea7011111111111111111111111111111111111111111111111111111111</code></div><!--nds-seal-slot--></div></BODY>\n</html>\n',
    hashes: [
      'dcb0b8d1bdebbc6e3c3a817c05aa4cfbefc1785c36feda2d8ba4050f2a107a53',
      '25af600435af6e1adaa4f7acff082d2528d5847026fb291de772e7d918bce4a1',
      '2a003f4e99b2ec1ce13f80f7ee67be897272468495c26a983f7eddb30578489a',
    ],
  },
} as const;

export const SEAL_NOW_PAYLOAD_GOLDEN = {
  payload: {
    protocol: 'b0ase-bitsign',
    version: '1.0',
    type: 'document_seal',
    documentHash: 'e387ea7011111111111111111111111111111111111111111111111111111111',
    publisherHandle: 'boase — Ünï',
  },
  script:
    '006a4cb97b2270726f746f636f6c223a2262306173652d6269747369676e222c2276657273696f6e223a22312e30222c2274797065223a22646f63756d656e745f7365616c222c22646f63756d656e7448617368223a2265333837656137303131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131222c227075626c697368657248616e646c65223a22626f61736520e2809420c39c6ec3af227d',
} as const;
