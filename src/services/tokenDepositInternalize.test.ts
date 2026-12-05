/**
 * A token received at a deposit address must never land in the deposit basket, because sweepDeposit spends everything
 * there as plain BSV (fee + fresh change) and so burns the token.
 *
 * @1sat/actions 0.0.234 internalizeBeef had two holes, fixed upstream in b-open-io/1sat-sdk #110 (30 Nov 2026) and
 * back-ported here as patches/@1sat__actions@0.0.234.patch:
 * 1. A BSV-21 token on 2+ sats with the owner script first: FundIndexer runs first and files it as 'fund' (first
 *    basket wins), so it went to the deposit basket.
 * 2. A tick-based BSV-20 inscription has no basket at all and fell through to the deposit basket.
 * These cases are ported from upstream's test/tokenDepositInternalize.test.ts and run the real internalizeBeef against
 * a wallet stub that records what it was asked to file. They fail without the patch.
 */
import { describe, expect, it } from 'bun:test';
import { internalizeBeef } from '@1sat/actions';
import { BSV21, buildInscriptionScript } from '@1sat/templates';
import { BSV21_BASKET, DEPOSIT_BASKET } from '@1sat/types';
import {
  LockingScript,
  P2PKH,
  PrivateKey,
  Transaction,
  type InternalizeActionArgs,
  type WalletInterface,
  type WalletProtocol,
} from '@bsv/sdk';

type Opts = Parameters<typeof internalizeBeef>[0];

const key = PrivateKey.fromRandom();
const address = key.toAddress();
const p2pkh = new P2PKH().lock(address);
const tokenId = `${'ab'.repeat(32)}_0`;

/** Sends `script` on `satoshis` to our deposit address; returns the basket internalizeBeef filed it in, if any. */
async function deposit(script: LockingScript, satoshis: number): Promise<string | undefined> {
  const source = new Transaction();
  source.addOutput({ lockingScript: p2pkh, satoshis: 10_000 });
  const tx = new Transaction();
  tx.addInput({ sourceTransaction: source, sourceOutputIndex: 0, unlockingScript: LockingScript.fromHex('') });
  tx.addOutput({ lockingScript: script, satoshis });

  const services = {
    beef: { getRawTx: async () => new Uint8Array(source.toBinary()) },
    bsv21: { getTokenDetails: async () => ({ token: { sym: 'TEST', dec: '0' } }) },
  } as unknown as Opts['services'];

  let filed: InternalizeActionArgs | undefined;
  const wallet = {
    internalizeAction: async (args: InternalizeActionArgs) => {
      filed = args;
      return { accepted: true };
    },
  } as unknown as WalletInterface;

  await internalizeBeef({
    beef: new Uint8Array(tx.toBEEF()),
    wallet: wallet as Opts['wallet'],
    services,
    chain: 'main',
    addressDerivations: new Map([
      [
        address,
        {
          outputIndex: 0,
          derivationPrefix: '1sat',
          derivationSuffix: '0',
          senderIdentityKey: key.toPublicKey().toString(),
          protocolID: [1, 'onesat'] as WalletProtocol,
          counterparty: 'self',
        },
      ],
    ]) as Opts['addressDerivations'],
  });
  return filed?.outputs[0]?.insertionRemittance?.basket;
}

const ownerFirst = (envelope: LockingScript) => LockingScript.fromHex(p2pkh.toHex() + envelope.toHex());

describe('internalizing a token deposit (1sat-sdk #110 back-port)', () => {
  it('files a BSV-21 token on more than 1 sat as a token, not as funds', async () => {
    const envelope = BSV21.transfer(tokenId, 15n).lock();
    expect(await deposit(ownerFirst(envelope), 1000)).toBe(BSV21_BASKET);
    expect(await deposit(ownerFirst(envelope), 2)).toBe(BSV21_BASKET);
    expect(await deposit(ownerFirst(envelope), 1)).toBe(BSV21_BASKET);
  });

  it('never files a tick-based BSV-20 token in the deposit basket', async () => {
    const json = '{"p":"bsv-20","op":"transfer","tick":"PEPE","amt":"100"}';
    const content = new TextEncoder().encode(json);
    const envelope = buildInscriptionScript(new LockingScript([]), content, 'application/bsv-20');
    const envelopeFirst = buildInscriptionScript(p2pkh, content, 'application/bsv-20');
    for (const sats of [1, 1000]) {
      expect(await deposit(ownerFirst(LockingScript.fromHex(envelope.toHex())), sats)).toBeUndefined();
      expect(await deposit(LockingScript.fromHex(envelopeFirst.toHex()), sats)).toBeUndefined();
    }
  });

  it('still files plain BSV in the deposit basket', async () => {
    expect(await deposit(p2pkh, 1000)).toBe(DEPOSIT_BASKET);
  });
});
