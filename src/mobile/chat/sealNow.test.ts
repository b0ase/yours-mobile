import { describe, expect, test } from 'bun:test';
import { Hash, Utils } from '@bsv/sdk';
import { NOT_SIGNED_PREFIX } from './roomDocState';
import {
  SEAL_NOW_BUSY_LABEL,
  SEAL_NOW_FAILED,
  SEAL_NOW_LABEL,
  SEAL_NOW_UNRECORDED_WARNING,
  SEAL_NOW_UNSURE,
  decodeExact,
  hashedFormCandidates,
  parseSealNowPlan,
  readSealStamps,
  sealNowLine,
  sealNowLockingScriptHex,
  sealNowQuery,
  sealNowView,
  sealPayloadOf,
  sentNotRecordedText,
  stripLastSealStamp,
} from './sealNow';
import { SEAL_NOW_GOLDEN, SEAL_NOW_PAYLOAD_GOLDEN } from './sealNow.fixtures';
import { storeBannedWord } from '../storeBuild';

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => Utils.toHex(Hash.sha256(Array.from(b)));
const H1 = 'e387ea70' + '1'.repeat(56);
const H2 = 'c'.repeat(64);
const TX = 'fd5afeea' + 'a'.repeat(56);

describe('sealNow: hashing, byte for byte bit-sign (golden fixtures made by bit-sign #855)', () => {
  test('a stamped document: the hashes are bit-sign hashedFormCandidates, in its order', () => {
    for (const k of ['one', 'two', 'noStamp'] as const) {
      const g = SEAL_NOW_GOLDEN[k];
      expect(sealNowQuery(enc(g.html), ['boase'])!.hashes).toEqual([...g.hashes]);
      expect(hashedFormCandidates(g.html)).toEqual([...g.hashes]);
    }
  });

  test('stripLastSealStamp undoes exactly the last injectSealStamp (container by position, no whitespace change)', () => {
    const { one, two, noStamp } = SEAL_NOW_GOLDEN;
    // One stamp: the "On-chain seals" container goes whole; `</BODY>` and the newline before it stay.
    expect(stripLastSealStamp(one.html)).toBe(noStamp.html);
    // Two stamps: only the last goes, leaving the container the later seal hashed.
    expect(stripLastSealStamp(two.html)).toBe(one.html);
    expect(stripLastSealStamp(noStamp.html)).toBe(noStamp.html);
  });

  test('a BOM is kept in the hashed text, and the BOM-less hashes (what the web card reads) come too', () => {
    const g = SEAL_NOW_GOLDEN.bom;
    const q = sealNowQuery(enc(g.html), ['boase'])!;
    for (const h of g.hashes) expect(q.hashes).toContain(h);
    expect(decodeExact(enc(g.html))!.startsWith('﻿')).toBe(true);
    // Each copy's stamp-removed hash first: the server keeps only the first 4.
    expect(q.hashes[1]).toBe(g.hashes[0]);
    expect(q.hashes.length).toBeLessThanOrEqual(8);
  });

  test('declared: the 64-hex hashes the stamps print; sha: the raw bytes; signers: manifest then stamps', () => {
    const bytes = enc(SEAL_NOW_GOLDEN.two.html);
    const q = sealNowQuery(bytes, ['$Boase', 'carol'])!;
    expect(q.declared).toEqual([H1, H2]);
    expect(q.sha).toBe(sha(bytes));
    expect(q.signers).toEqual(['boase', 'carol', 'bails']);
    expect(readSealStamps(SEAL_NOW_GOLDEN.two.html)).toEqual([
      { handle: 'boase', docHash: H1 },
      { handle: 'bails', docHash: H2 },
    ]);
  });

  test('nothing to ask with: no signer anywhere, or bytes that are not UTF-8 → null', () => {
    expect(sealNowQuery(enc(SEAL_NOW_GOLDEN.noStamp.html), [])).toBeNull();
    expect(sealNowQuery(new Uint8Array([0x3c, 0xff, 0xfe, 0x3e]), ['boase'])).toBeNull();
    // A stamp's handle alone is a signer.
    expect(sealNowQuery(enc(SEAL_NOW_GOLDEN.one.html), [])!.signers).toEqual(['boase']);
  });

  test('at most 6 signers (the server reads 6)', () => {
    const q = sealNowQuery(enc(SEAL_NOW_GOLDEN.noStamp.html), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'a'])!;
    expect(q.signers).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });
});

describe('sealNow: the output the wallet seals with is brc100-inscribe’s', () => {
  test('OP_FALSE OP_RETURN <JSON>, identical to bit-sign sealLockingScriptHex', () => {
    const { payload, script } = SEAL_NOW_PAYLOAD_GOLDEN;
    expect(sealNowLockingScriptHex({ ...payload })).toBe(script);
    expect(script.startsWith('006a4c')).toBe(true);
  });

  test('a long payload uses PUSHDATA2 (little-endian length)', () => {
    const p = { documentHash: H1, publisherHandle: 'x'.repeat(400) };
    const len = enc(JSON.stringify(p)).length;
    const hex = sealNowLockingScriptHex(p);
    expect(hex.slice(0, 10)).toBe(
      `006a4d${(len & 0xff).toString(16).padStart(2, '0')}${(len >> 8).toString(16).padStart(2, '0')}`,
    );
    expect(hex.length).toBe(10 + len * 2);
  });

  test('sealPayloadOf: only an object naming a 64-hex documentHash', () => {
    expect(sealPayloadOf({ sealPayload: { documentHash: H1 } })).toEqual({ documentHash: H1 });
    expect(sealPayloadOf({ sealPayload: null, canReinscribe: false })).toBeNull();
    expect(sealPayloadOf({ sealPayload: { documentHash: '' } })).toBeNull();
    expect(sealPayloadOf({ sealPayload: [H1] })).toBeNull();
    expect(sealPayloadOf(null)).toBeNull();
  });
});

describe('sealNow: the plan → what the card shows', () => {
  test('parseSealNowPlan reads the four kinds and refuses anything else', () => {
    expect(
      parseSealNowPlan({
        kind: 'sealed',
        sealedId: '04a63eaa',
        txid: TX.toUpperCase(),
        hash: H1,
        by: '$Boase',
        at: '2026-11-03T10:05:00Z',
      }),
    ).toEqual({ kind: 'sealed', sealedId: '04a63eaa', txid: TX, hash: H1, by: 'boase', at: '2026-11-03T10:05:00Z' });
    expect(parseSealNowPlan({ kind: 'sealed', txid: 'pending-123' })).toBeNull();
    expect(parseSealNowPlan({ kind: 'reseal', sigId: 'abc-123' })).toEqual({ kind: 'reseal', sigId: 'abc-123' });
    expect(parseSealNowPlan({ kind: 'reseal', sigId: '../x' })).toBeNull();
    expect(parseSealNowPlan({ kind: 'not_yours', signers: ['$Boase'] })).toEqual({
      kind: 'not_yours',
      signers: ['boase'],
    });
    expect(parseSealNowPlan({ kind: 'not_yours', signers: [] })).toEqual({ kind: 'none' });
    expect(parseSealNowPlan({ kind: 'none' })).toEqual({ kind: 'none' });
    expect(parseSealNowPlan({ error: "Couldn't check the chain" })).toBeNull();
    expect(parseSealNowPlan(null)).toBeNull();
  });

  test("'sealed' → the card's sealed state, label and tx; nobody pays", () => {
    const v = sealNowView({
      kind: 'sealed',
      sealedId: '04a63eaa',
      txid: TX,
      hash: H1,
      by: 'boase',
      at: '2026-11-03T10:05:00Z',
    });
    expect(v).toEqual({
      kind: 'sealed',
      state: {
        kind: 'sealed',
        label: 'Sealed · 3 Nov 2026',
        at: '2026-11-03T10:05:00Z',
        txid: TX,
        sealedId: '04a63eaa',
      },
    });
  });

  test("'reseal' → the gold button; a record this phone already sent → its line, never a button", () => {
    expect(sealNowView({ kind: 'reseal', sigId: 's1' })).toEqual({ kind: 'button', sigId: 's1' });
    const held = sentNotRecordedText(TX);
    expect(sealNowView({ kind: 'reseal', sigId: 's1' }, (id) => (id === 's1' ? held : null))).toEqual({
      kind: 'line',
      text: held,
    });
  });

  test('\'not_yours\' → "Only $boase can seal it."; none, a failed lookup or no plan yet → nothing', () => {
    expect(sealNowView({ kind: 'not_yours', signers: ['boase'] })).toEqual({
      kind: 'line',
      text: 'Only $boase can seal it.',
    });
    expect(sealNowLine({ kind: 'not_yours', signers: ['boase', 'bails'] })).toBe('Only $boase or $bails can seal it.');
    expect(sealNowView({ kind: 'none' })).toEqual({ kind: 'nothing' });
    expect(sealNowView(null)).toEqual({ kind: 'nothing' });
  });
});

describe('sealNow: words', () => {
  test("a seal that didn't go through says Not signed, and that nothing was sent", () => {
    expect(SEAL_NOW_FAILED).toBe("Not signed: the seal didn't go through. Nothing was sent.");
    expect(SEAL_NOW_FAILED.startsWith(NOT_SIGNED_PREFIX)).toBe(true);
    expect(sentNotRecordedText(TX)).toBe(
      "Your wallet sent tx fd5afeeaaaaa…, but it was not recorded. Don't press again.",
    );
  });

  test('every line passes the store wording rules', () => {
    const lines = [
      SEAL_NOW_LABEL,
      SEAL_NOW_BUSY_LABEL,
      SEAL_NOW_FAILED,
      SEAL_NOW_UNSURE,
      SEAL_NOW_UNRECORDED_WARNING,
      sentNotRecordedText(TX),
      sealNowLine({ kind: 'not_yours', signers: ['boase'] })!,
    ];
    for (const l of lines) expect(storeBannedWord(l)).toBeNull();
  });
});
