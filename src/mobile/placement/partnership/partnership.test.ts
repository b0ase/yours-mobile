import { describe, expect, test } from 'bun:test';
import { BigNumber, ECDSA, P2PKH, PrivateKey, Transaction } from '@bsv/sdk';
import {
  addSignatures,
  feeFor,
  finalize,
  keysetFor,
  parsePartnerLock,
  partnerLockScript,
  propose,
  proposalTx,
  sighash,
  toChecksig,
  type Keyset,
} from './partnerLock';
import {
  admitPartner,
  agreementProblem,
  agreementText,
  agreementWording,
  LEGACY_DRAFT_PROBLEM,
  apportion,
  bpsToPct,
  holdingsFor,
  pctToBps,
  sha256Hex,
  signMessage,
  splitCharges,
  splitPayment,
  splitProblem,
  type AgreementInput,
  type Partner,
} from './partnership';

const ICE: Partner[] = [
  { handle: 'fred', name: 'Fred Smith', shareBps: 3000 },
  { handle: 'joe', name: 'Joe Bloggs', shareBps: 3000 },
  { handle: 'you', name: 'You Person', shareBps: 4000 },
];

describe('split maths', () => {
  test('percent → basis points', () => {
    expect(pctToBps('30')).toBe(3000);
    expect(pctToBps('27.5%')).toBe(2750);
    expect(pctToBps('0.01')).toBe(1);
    expect(pctToBps('0')).toBeNull();
    expect(pctToBps('101')).toBeNull();
    expect(pctToBps('1.234')).toBeNull();
    expect(bpsToPct(2750)).toBe('27.5%');
  });
  test('apportion is exact and deterministic', () => {
    expect(apportion(100n, [1n, 1n, 1n])).toEqual([34n, 33n, 33n]);
    expect(apportion(7n, [3000n, 3000n, 4000n]).reduce((a, b) => a + b, 0n)).toBe(7n);
    expect(apportion(0n, [1n, 2n])).toEqual([0n, 0n]);
    expect(() => apportion(5n, [0n, 0n])).toThrow();
  });
  test('the split must be valid before it is proposed', () => {
    expect(splitProblem(ICE, { kind: 'majority', m: 2 })).toBeNull();
    expect(splitProblem(ICE.slice(0, 2), { kind: 'unanimous' })).toContain('100%');
    expect(splitProblem([ICE[0], ICE[0], ICE[2]], { kind: 'unanimous' })).toContain('twice');
    expect(splitProblem(ICE, { kind: 'majority', m: 1 })).toContain('at least 2 of 3');
    expect(splitProblem([ICE[0]], { kind: 'unanimous' })).toContain('two partners');
  });
});

describe('admit a partner (rebalance pro rata)', () => {
  test('30/30/40 + Max for 10% → 27/27/36/10', () => {
    const next = admitPartner(ICE, { handle: '$Max', name: 'Max Power' }, 1000);
    expect(next.map((p) => [p.handle, p.shareBps])).toEqual([
      ['fred', 2700],
      ['joe', 2700],
      ['you', 3600],
      ['max', 1000],
    ]);
    expect(splitProblem(next, { kind: 'majority', m: 3 })).toBeNull();
  });
  test('awkward shares still sum to exactly 100%', () => {
    const odd = [
      { handle: 'a', name: 'A', shareBps: 3333 },
      { handle: 'b', name: 'B', shareBps: 3333 },
      { handle: 'c', name: 'C', shareBps: 3334 },
    ];
    const next = admitPartner(odd, { handle: 'd', name: 'D' }, 777);
    expect(next.reduce((t, p) => t + p.shareBps, 0)).toBe(10_000);
  });
  test('refuses an existing partner or a silly share', () => {
    expect(() => admitPartner(ICE, { handle: 'fred', name: 'F' }, 1000)).toThrow('already');
    expect(() => admitPartner(ICE, { handle: 'max', name: 'M' }, 10_000)).toThrow();
    expect(() => admitPartner(ICE, { handle: 'max', name: 'M' }, 0)).toThrow();
  });
  test('a share so big that somebody already in is left with none is refused', () => {
    expect(() => admitPartner(ICE, { handle: 'max', name: 'M' }, 9_999)).toThrow('no share at all');
    expect(admitPartner(ICE, { handle: 'max', name: 'M' }, 9_900).every((p) => p.shareBps > 0)).toBe(true);
  });
  test('locked holdings follow the new split', () => {
    const next = admitPartner(ICE, { handle: 'max', name: 'Max' }, 1000);
    expect(holdingsFor(1_000_000_000n, next).map((h) => h.amt)).toEqual([
      270_000_000n,
      270_000_000n,
      360_000_000n,
      100_000_000n,
    ]);
  });
});

describe('every sale splits itself', () => {
  test('one payment, one output per partner, by share, exact', () => {
    expect(splitPayment(10_000, ICE)).toEqual([
      { handle: 'fred', sats: 3000 },
      { handle: 'joe', sats: 3000 },
      { handle: 'you', sats: 4000 },
    ]);
    const odd = splitPayment(1001, ICE);
    expect(odd.reduce((t, p) => t + p.sats, 0)).toBe(1001);
    expect(splitPayment(1, ICE)).toEqual([{ handle: 'you', sats: 1 }]); // zero-sat slices get no output
    expect(() => splitPayment(0, ICE)).toThrow();
  });
  test('as Paid Spaces-style charges to each partner address', () => {
    const addr = { fred: '1Fred', joe: '1Joe', you: '1You' };
    expect(splitCharges(500, ICE, addr)).toEqual([
      { unit: 'sats', amount: '150', to: '1Fred' },
      { unit: 'sats', amount: '150', to: '1Joe' },
      { unit: 'sats', amount: '200', to: '1You' },
    ]);
    expect(() => splitCharges(500, ICE, { fred: '1Fred' })).toThrow('$joe');
  });
});

describe('agreement', () => {
  const input = {
    roomName: 'Ice Cream Van',
    ticker: 'ICE',
    version: 1,
    date: '2026-10-18',
    partners: ICE,
    rule: { kind: 'majority', m: 2 } as const,
  };
  const text = agreementText(input);
  const draft = { version: 1, partners: ICE, rule: input.rule, agreementText: text, agreementSha256: sha256Hex(text) };

  test('plain English, every point the owner asked for', () => {
    expect(text).toContain('PARTNERSHIP AGREEMENT — Ice Cream Van ($ICE)');
    expect(text).toContain('Fred Smith ($fred) — 30% of the partnership shares');
    expect(text).toContain('You Person ($you) — 40% of the partnership shares');
    expect(text).toContain('at least 2 of the 3 partners must agree');
    expect(text).toContain('personally liable');
    expect(text).toContain('taxed on our own share');
    expect(text).toContain('Admitting or removing a partner');
    expect(text).toContain('in proportion to our partnership shares');
    expect(text).toContain('not offered to the public');
    expect(text).toContain('Drafted by b');
    expect(text).toContain('one-for-one');
  });
  test('an admission names the version it replaces', () => {
    const v2 = agreementText({
      ...input,
      version: 2,
      supersedes: 1,
      partners: admitPartner(ICE, { handle: 'max', name: 'Max' }, 1000),
    });
    expect(v2).toContain('Version 2, replacing version 1 · 2026-10-18');
    expect(v2).toContain('Max ($max) — 10%');
    expect(v2).toContain('Fred Smith ($fred) — 27%');
  });
  test('the wallet signs only the exact standard text', () => {
    expect(agreementProblem(draft)).toBeNull();
    expect(agreementProblem(draft, input.ticker)).toBeNull();
    expect(agreementProblem(draft, 'OTHER')).toContain('different token');
    expect(agreementProblem({ ...draft, agreementText: text.replace('40%', '45%') })).toContain('differs');
    expect(agreementProblem({ ...draft, partners: admitPartner(ICE, { handle: 'max', name: 'M' }, 1000) })).toContain(
      'differs',
    );
    expect(agreementProblem({ ...draft, agreementSha256: '0'.repeat(64) })).toContain('fingerprint');
    expect(agreementProblem({ ...draft, version: 2 })).toContain('version');
    expect(agreementProblem({ ...draft, agreementText: 'Sign here' })).toContain('standard form');
  });
  test('owner, 14 Nov 2026: new agreements say each partner moves only their own shares', () => {
    expect(text).toContain("each partner's shares move only with their own approval");
    expect(text).toContain('a majority decides other matters');
    expect(text).not.toContain('even without one partner');
    expect(text).not.toContain('never freezes');
    expect(agreementWording(draft)).toBe('current');
    const unanimous = agreementText({ ...input, rule: { kind: 'unanimous' } });
    expect(unanimous).toContain('every partner must sign');
  });
  test('an agreement made with the older majority wording still checks', () => {
    // Byte-for-byte the section 3 warning line every majority agreement carried before 14 Nov 2026.
    const old = agreementText(input, 'partners-only').replace(
      /^ {3}Majority: .*$/m,
      '   Majority: if most partners agree, shares can move even without one partner — and a lost phone never freezes the business.',
    );
    expect(old).not.toBe(text);
    const oldDraft = { ...draft, agreementText: old, agreementSha256: sha256Hex(old), signed: ['fred'] };
    expect(agreementProblem(oldDraft, 'ICE')).toBeNull(); // a partner already signed it
    expect(agreementWording(oldDraft, 'ICE')).toBe('legacy');
    const active = { ...oldDraft, signed: [], status: 'active' };
    expect(agreementProblem(active, 'ICE')).toBeNull(); // in force
    expect(agreementWording(active, 'ICE')).toBe('legacy');
    expect(agreementText(input, 'legacy')).toBe(old);
    // ...and only that exact older wording: anything else still differs
    const edited = old.replace('never freezes', 'rarely freezes');
    expect(agreementProblem({ ...oldDraft, agreementText: edited, agreementSha256: sha256Hex(edited) })).toContain(
      'differs',
    );
    expect(agreementWording({ ...oldDraft, agreementSha256: '0'.repeat(64) })).toBeNull();
  });
  describe('section 8: who signs', () => {
    // Letter for letter as bit-sign writes them (src/lib/partnership.ts agreementText), fingerprints from its own code.
    const PARTNERS_ONLY =
      '8. Signatures\n' +
      '   Each partner signs this exact text with their wallet. The agreement takes effect when all have signed.';
    const ROOM_TOO =
      '8. Signatures\n' +
      '   Each partner signs this exact text with their wallet, and so does somebody who runs the room, if anybody does.\n' +
      '   The agreement takes effect when they have all signed.';
    const SERVER = {
      'partners-only': {
        tail: PARTNERS_ONLY,
        majority: '0c0c71e674c6b9c61ffdcee2ba68b2e4b3172c2ced7c10655d1d72abcdd2f185',
        unanimous: '682f0c71d97316c8ba3b2bb2f4bd13c26077f51c36d45596658ce227e27f58b1',
      },
      current: {
        tail: ROOM_TOO,
        majority: '9a8048f688bfa1a776e757b6c56d2f3688068077fc4f134e510afb7530d44a25',
        unanimous: '0e148627f13c9c9e817476b4c832ccb62dbad00b6a48eb49880c758bf59b9506',
      },
    } as const;
    const fresh = (body: string, rule: AgreementInput['rule'] = input.rule) => ({
      ...draft,
      rule,
      agreementText: body,
      agreementSha256: sha256Hex(body),
      status: 'draft',
      signed: [],
    });
    for (const wording of ['current', 'partners-only'] as const)
      for (const kind of ['majority', 'unanimous'] as const)
        test(`a fresh draft in the ${wording} wording, ${kind}, is the server’s own text and can be signed`, () => {
          const rule = kind === 'majority' ? input.rule : ({ kind } as const);
          const body = agreementText({ ...input, rule }, wording);
          expect(body.endsWith(SERVER[wording].tail)).toBe(true);
          expect(sha256Hex(body)).toBe(SERVER[wording][kind]);
          expect(agreementProblem(fresh(body, rule), input.ticker)).toBeNull();
          expect(agreementWording(fresh(body, rule), input.ticker)).toBe(wording);
        });
    test('any other wording is still refused, whoever has signed it', () => {
      for (const tail of [
        ROOM_TOO.replace('if anybody does', 'if they like'),
        ROOM_TOO.replace('when they have all signed', 'when one has signed'),
        ROOM_TOO.replace('\n   The agreement', ' The agreement'),
        `${ROOM_TOO}\n   b may sign for anybody who is away.`,
        `${PARTNERS_ONLY}\n${ROOM_TOO}`,
        '8. Signatures',
      ]) {
        const body = text.slice(0, text.indexOf('8. Signatures')) + tail;
        expect(agreementProblem({ ...fresh(body), signed: ['fred'] }, input.ticker)).toContain('differs');
      }
    });
  });
  test('bit-sign #713: a fresh draft in the old wording is refused; the new wording checks', () => {
    const old = agreementText(input, 'legacy');
    const fresh = { ...draft, agreementText: old, agreementSha256: sha256Hex(old), status: 'draft', signed: [] };
    expect(agreementProblem(fresh, 'ICE')).toBe(LEGACY_DRAFT_PROBLEM);
    expect(agreementWording(fresh, 'ICE')).toBeNull();
    expect(agreementProblem({ ...fresh, signed: undefined, status: undefined })).toBe(LEGACY_DRAFT_PROBLEM);
    const current = { ...draft, status: 'draft', signed: [] };
    expect(agreementProblem(current, 'ICE')).toBeNull();
    expect(agreementWording(current, 'ICE')).toBe('current');
    // byte for byte either way: an edited new-wording text still differs, even when already signed
    const edited = text.replace('a majority decides other matters', 'a majority decides everything');
    expect(
      agreementProblem({ ...current, agreementText: edited, agreementSha256: sha256Hex(edited), signed: ['fred'] }),
    ).toContain('differs');
  });
  test('sign message binds room, version, hash, signer and time (bit-sign format)', () => {
    expect(signMessage({ roomId: 'r1', version: 2, sha256: 'ab', handle: 'fred', at: 'T' })).toBe(
      'Partnership shares · room r1 · version 2\nI, $fred, sign the partnership agreement sha256 ab.\nT',
    );
  });
});

describe('admission lock move (script interpreter)', () => {
  const TOKEN = 'b'.repeat(64) + '_0';
  const [fred, joe, you, max, feeKey] = [0, 1, 2, 3, 4].map(() => PrivateKey.fromRandom());
  const pub = (k: PrivateKey) => k.toPublicKey().toString();
  const hex = (b: number[]) => b.map((x) => x.toString(16).padStart(2, '0')).join('');
  const sign = (k: PrivateKey, tx: Transaction, i: number) =>
    hex(toChecksig(ECDSA.sign(new BigNumber(sighash(tx, i)), k, true).toDER() as number[]));
  let n = 0;
  const utxo = (lockingScript: ReturnType<typeof partnerLockScript> | ReturnType<P2PKH['lock']>, satoshis: number) => {
    const src = new Transaction();
    src.addInput({
      sourceTXID: (n++).toString(16).padStart(64, '0'),
      sourceOutputIndex: 0,
      unlockingScript: new P2PKH().lock(fred.toAddress()),
      sequence: 0xffffffff,
    });
    src.addOutput({ lockingScript, satoshis });
    return { sourceTx: src, vout: 0 };
  };

  test('30/30/40 holdings → 27/27/36/10 under the new 3-of-4 lock, signed by 2 of the old 3', async () => {
    const old: Keyset = keysetFor({ kind: 'majority', m: 2 }, [pub(fred), pub(joe), pub(you)]);
    const next: Keyset = keysetFor({ kind: 'majority', m: 3 }, [pub(fred), pub(joe), pub(you), pub(max)]);
    const keyOf: Record<string, PrivateKey> = { fred, joe, you, max };
    const inputs = holdingsFor(10_000n, ICE).map((h) =>
      utxo(partnerLockScript({ tokenId: TOKEN, amt: h.amt, holder: pub(keyOf[h.handle]) }, old), 1),
    );
    const outputs = holdingsFor(10_000n, admitPartner(ICE, { handle: 'max', name: 'Max' }, 1000)).map((h) => ({
      tokenId: TOKEN,
      amt: h.amt,
      holder: pub(keyOf[h.handle]),
    }));
    const plan = {
      partnershipId: 'room-ice',
      agreementVersion: 1,
      proposalId: 'admit-max',
      kind: 'admit' as const,
      summary: 'Admit $max for 10%',
      inputs,
      outputs,
      keyset: next,
    };
    const fee = { ...utxo(new P2PKH().lock(feeKey.toAddress()), feeFor(plan)), pubKey: pub(feeKey) };
    let p = await propose(plan, fee, async (d) =>
      toChecksig(ECDSA.sign(new BigNumber(d), feeKey, true).toDER() as number[]),
    );
    const tx = proposalTx(p);
    expect(() => finalize(p)).toThrow('Not enough partner signatures');
    for (const k of [fred, you])
      p = addSignatures(p, pub(k), { 0: sign(k, tx, 0), 1: sign(k, tx, 1), 2: sign(k, tx, 2) });
    const out = Transaction.fromHex(finalize(p).rawTx).outputs.map((o) => parsePartnerLock(o.lockingScript));
    expect(out.map((o) => o?.amt)).toEqual([2700n, 2700n, 3600n, 1000n]);
    expect(out.every((o) => o?.m === 3 && o.pubKeys.length === 4)).toBe(true);
  });
});
