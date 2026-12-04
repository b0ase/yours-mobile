import { describe, expect, test } from 'bun:test';
import { applyAip, type OneSatContext } from '@1sat/actions';
import { BSV21 } from '@1sat/templates';
import { KeyDeriver, OP, P2PKH, PrivateKey, ProtoWallet, Script, Transaction, Utils } from '@bsv/sdk';
import {
  ISSUER_KEY_ID,
  ISSUER_PROTOCOL,
  issueMapScript,
  issuerSigningPrivateKey,
  parseIssueScript,
  scriptSha256,
  signIssueWithKey,
  verifyIssueTx,
} from './issuer';
import { issuerLabel } from './issuerVerify';
import { BINDING_KEY_ID, tokenBindingScript, verifyBoundIssue } from './tokenBinding';

// An "Issued by" statement must only count for the exact token it was made for (review of PR #565).

const issuer = PrivateKey.fromRandom();
const identityKey = issuer.toPublicKey().toString();
const address = issuer.toPublicKey().toAddress();
const bindingKey = (who: PrivateKey, keyId = BINDING_KEY_ID) =>
  new KeyDeriver(who).derivePrivateKey(ISSUER_PROTOCOL, keyId, 'anyone');

// One script for both txs: same ticker, supply, icon and owner.
const tokenHex = BSV21.deployMint('TWIN', 1_000n, 0, `${'cd'.repeat(32)}_0`)
  .lock(new P2PKH().lock(address))
  .toHex();
const statement = signIssueWithKey(
  issueMapScript({ kind: 'bsv21', ticker: 'TWIN', scriptSha256: scriptSha256(tokenHex), identityKey }),
  issuerSigningPrivateKey(issuer),
);

/** A mint tx carrying the token and the statement; `coin` is what funded it, so each coin gives another txid. */
function mintTx(coin: string, withStatement = true) {
  const tx = new Transaction();
  tx.addInput({
    sourceTXID: coin.repeat(32),
    sourceOutputIndex: 0,
    unlockingScript: new Script(),
    sequence: 0xffffffff,
  });
  tx.addOutput({ lockingScript: Script.fromHex(tokenHex), satoshis: 1 });
  if (withStatement) tx.addOutput({ lockingScript: statement, satoshis: 0 });
  const read = Transaction.fromHex(tx.toHex());
  return { tx: read, id: `${read.id('hex')}_0` };
}

const real = mintTx('11');
const copy = mintTx('22');

/** The binding as a reader sees it: parsed back from bytes. */
const bind = (tokenId: string, who = issuer, signer = bindingKey(who)) =>
  Script.fromHex(
    signIssueWithKey(tokenBindingScript({ tokenId, identityKey: who.toPublicKey().toString() }), signer).toHex(),
  );
const genuine = bind(real.id);

describe('the in-mint statement on its own', () => {
  test('KNOWN GAP: copied onto a second, identical token it still passes verifyIssueTx', () => {
    expect(copy.id).not.toBe(real.id);
    expect(parseIssueScript(statement)?.fields.token_id).toBeUndefined();
    expect(verifyIssueTx(real.tx, real.id).ok).toBe(true);
    expect(verifyIssueTx(copy.tx, copy.id).ok).toBe(true);
  });
});

describe('verifyBoundIssue: the statement counts only for the token id it signs', () => {
  test('the correct token is accepted', () => {
    const v = verifyBoundIssue(real.tx, real.id, [genuine]);
    expect(v.ok && [v.tokenId, v.identityKey, v.ticker]).toEqual([real.id, identityKey, 'TWIN']);
    expect(verifyBoundIssue(real.tx, real.id.replace('_', '.'), [genuine]).ok).toBe(true);
  });

  test('the same statements replayed on a second token with identical metadata are refused', () => {
    expect(copy.tx.outputs[0].lockingScript.toHex()).toBe(real.tx.outputs[0].lockingScript.toHex());
    const v = verifyBoundIssue(copy.tx, copy.id, [genuine]);
    expect(v).toEqual({ ok: false, reason: 'issuer statement is for another token' });
    expect(issuerLabel({ tokenId: copy.id, status: 'unverified', at: 0 })).toEqual({
      text: 'Unverified issuer',
      verified: false,
    });
  });

  test('the vout is part of the id', () => {
    const other = bind(real.id.replace(/_0$/, '_1'));
    expect(verifyBoundIssue(real.tx, real.id, [other]).ok).toBe(false);
  });

  test('a statement with no token id is refused', () => {
    const none = { ok: false, reason: 'issuer statement has no token id' } as const;
    expect(verifyBoundIssue(real.tx, real.id, [])).toEqual(none);
    expect(verifyBoundIssue(real.tx, real.id, [statement])).toEqual(none);
  });

  test('rewriting the signed token id breaks the signature', () => {
    // The real binding's signature and address, behind a MAP naming the copy.
    const built = signIssueWithKey(tokenBindingScript({ tokenId: real.id, identityKey }), bindingKey(issuer));
    const wanted = tokenBindingScript({ tokenId: copy.id, identityKey }).chunks;
    const retargeted = new Script([...wanted, ...built.chunks.slice(wanted.length)]);
    expect(verifyBoundIssue(copy.tx, copy.id, [retargeted])).toEqual({ ok: false, reason: 'invalid signature' });
  });

  test('only the issuer can bind, and only with the binding key', () => {
    const stranger = PrivateKey.fromRandom();
    expect(verifyBoundIssue(copy.tx, copy.id, [bind(copy.id, stranger)])).toEqual({
      ok: false,
      reason: 'token id is signed by someone else',
    });
    for (const signer of [bindingKey(stranger), bindingKey(issuer, ISSUER_KEY_ID), issuer]) {
      expect(verifyBoundIssue(copy.tx, copy.id, [bind(copy.id, issuer, signer)])).toEqual({
        ok: false,
        reason: 'signature is not from the stated identity',
      });
    }
  });

  test('a real signature hidden in front of unsigned fields is refused', () => {
    const built = signIssueWithKey(tokenBindingScript({ tokenId: real.id, identityKey }), bindingKey(issuer));
    const forged = new Script([
      ...built.chunks.slice(0, 2),
      { op: OP.OP_0 },
      ...built.chunks.slice(2),
      { op: 1, data: [0x7c] },
      ...tokenBindingScript({ tokenId: copy.id, identityKey }).chunks.slice(2),
    ]);
    expect(verifyBoundIssue(copy.tx, copy.id, [forged]).ok).toBe(false);
  });

  test('junk beside the genuine binding does not hide it', () => {
    expect(verifyBoundIssue(real.tx, real.id, [new Script(), bind(copy.id), genuine]).ok).toBe(true);
  });

  test('a binding does not rescue a token with no mint statement', () => {
    const bare = mintTx('33', false);
    expect(verifyBoundIssue(bare.tx, bare.id, [bind(bare.id)])).toEqual({ ok: false, reason: 'no issuer signature' });
  });

  test('the wallet signing path (@1sat/actions applyAip) makes a binding that verifies', async () => {
    const ctx = { wallet: new ProtoWallet(issuer) } as unknown as OneSatContext;
    const unsigned = tokenBindingScript({ tokenId: real.id, identityKey });
    const signed = await applyAip(ctx, unsigned, ISSUER_PROTOCOL, BINDING_KEY_ID, 'anyone');
    const read = Script.fromHex(signed.toHex());
    expect(verifyBoundIssue(real.tx, real.id, [read]).ok).toBe(true);
    expect(Utils.toUTF8(read.toBinary()).includes(real.id)).toBe(true);
  });
});
