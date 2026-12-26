import { OneSatServices } from '@1sat/wallet-browser';
import { Transaction } from '@bsv/sdk';
import { eitherChainSource, oneSatChainLookups } from '../../services/chainSources';
import { wocChainLookups, type ChainTxAnswer } from '../../services/seedChange';
import {
  sealScriptHex,
  settleSigs,
  type AgreementDoc,
  type AgreementPart,
  type MergedPart,
  type SealClaim,
} from './agreement';

/**
 * Is an agreement really sealed? A copy only SAYS it is: whoever sent it wrote the transaction id. It counts once that
 * transaction is on chain and carries this document's hash and the hash of signatures that check out, one from every
 * party.
 *
 *   none       no copy says it is sealed
 *   sealed     checked: the transaction is there and seals this document with everyone's signature
 *   unchecked  a copy says so, but the chain gave no clear answer yet: never shown as sealed
 *   notFound   a copy says so, but no such seal of this agreement is on chain
 */
export type SealState = 'none' | 'sealed' | 'unchecked' | 'notFound';

export type Settled = { part: AgreementPart; signed: string[]; older: string[]; sealState: SealState };

export type SealLookup = (txid: string) => Promise<ChainTxAnswer>;

const carries = (rawTx: number[], script: string): boolean =>
  Transaction.fromBinary(rawTx).outputs.some((o) => o.lockingScript.toHex() === script);

/** The signatures a claim came with, when every party's is there and checks out; else null (nothing to look up). */
const sealedBy = async (doc: AgreementDoc, c: SealClaim) => {
  const s = await settleSigs({ doc, sigs: c.sigs });
  const have = new Set([...s.signed, ...s.older]);
  return doc.parties.every((p) => have.has(p)) ? { claim: c, ...s } : null;
};

/**
 * Settle an agreement's signatures and its seal. When a seal checks out, the signatures shown are the ones it seals.
 * Every claim gets its own check, so a made-up seal never hides a real one.
 */
export const settleAgreement = async (m: MergedPart, chainTx: SealLookup): Promise<Settled> => {
  const { claims, ...copy } = m;
  const { seal: _unchecked, ...bare } = copy;
  const plain = await settleSigs(bare);
  if (claims.length === 0) return { ...plain, sealState: 'none' };
  const whole = (await Promise.all(claims.map((c) => sealedBy(m.doc, c)))).filter((x) => x !== null);
  // One whose signatures cover the title and signers first, then the earliest.
  whole.sort((a, b) => a.older.length - b.older.length || a.claim.seal.at - b.claim.seal.at);
  let unclear = false;
  for (const w of whole) {
    const answer = await chainTx(w.claim.seal.txid).catch((): ChainTxAnswer => ({ state: 'unclear' }));
    if (answer.state === 'unclear') unclear = true;
    // The script is built from the signatures exactly as that copy carried them.
    if (answer.state === 'found' && carries(answer.rawTx, sealScriptHex({ doc: m.doc, sigs: w.claim.sigs })))
      return { part: { ...w.part, seal: w.claim.seal }, signed: w.signed, older: w.older, sealState: 'sealed' };
  }
  return { ...plain, sealState: unclear ? 'unchecked' : 'notFound' };
};

/**
 * Look a seal's transaction up, once per session when it is found. "Not there" and "no answer" are asked again after
 * `againMs`, since a new transaction can take a moment to show. `made` is for a seal this wallet just made and sent.
 */
export const sealLookup = (chainTx: SealLookup, againMs = 30_000, now = () => Date.now()) => {
  const asked = new Map<string, { at: number; answer: Promise<ChainTxAnswer>; found: boolean }>();
  const lookup: SealLookup = (raw) => {
    const txid = raw.toLowerCase();
    const had = asked.get(txid);
    if (had && (had.found || now() - had.at < againMs)) return had.answer;
    const entry = {
      at: now(),
      found: false,
      answer: chainTx(txid).catch((): ChainTxAnswer => ({ state: 'unclear' })),
    };
    asked.set(txid, entry);
    void entry.answer.then((a) => (entry.found = a.state === 'found'));
    return entry.answer;
  };
  return {
    lookup,
    made: (txid: string, rawTx: number[]) => {
      asked.set(txid.toLowerCase(), { at: now(), found: true, answer: Promise.resolve({ state: 'found', rawTx }) });
    },
  };
};

/** The app's lookup: WhatsOnChain, then the 1Sat service the wallet already uses. */
export const appSealLookup = () => {
  let services: OneSatServices | null = null;
  const second = () => oneSatChainLookups((services ??= new OneSatServices('main')));
  return sealLookup(eitherChainSource(wocChainLookups(), second).chainTx);
};
