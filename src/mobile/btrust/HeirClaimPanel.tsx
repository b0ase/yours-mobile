/**
 * bTrust heir claim: an heir opens the plan file the owner gave them, sees whether the chain would accept a
 * claim yet and which seat is theirs. The heir's key is derived from their own seed (BTRUST_PROTOCOL, keyID
 * 'heir'); none of our servers is involved. The live lock is found from the plan's owner key (derive.ts findPlanLock),
 * through every check-in since the file was made, so the first file an heir was given keeps working. Dates shown and
 * claimed with are the ones on chain, never the file's.
 *
 * Lead heir alone: sign, verify locally, send. Two heirs: one heir starts the claim (unsigned hex + their
 * signature), the other pastes it, adds theirs, and the finished claim is verified before sending.
 */
import { useEffect, useRef, useState } from 'react';
import { Transaction, Utils } from '@bsv/sdk';
import { useServiceContext } from '../../hooks/useServiceContext';
import { aboutBlocks, BTRUST_PROTOCOL, type InheritancePlan } from './inheritance';
import { CopyButton } from './CopyButton';
import { planLabel } from './planFile';
import { claimPath, countdown, heirIndex, parsePlan } from './checkin';
import { broadcast, findPlanLock, wocChain, type FoundLock } from './derive';
import {
  buildHeirsClaim,
  checkHeirsClaim,
  finishHeirsClaim,
  heirSignature,
  heirSigner,
  paysOnly,
  signLeadClaim,
  verifySpend,
} from './sign';

const GOLD = '#F5B800';
const MUTED = '#98A2B3';
const INPUT = 'w-full rounded-xl bg-[#0f1115] border border-[#2b2f36] p-2 text-white text-sm';
const BTN = 'rounded-xl px-3 py-2 font-bold border-0 cursor-pointer';

/** What one heir hands the other for a two-heir claim. */
type ClaimRequest = { v: 1; tx: string; source: string; seat: number; sig: string };

export const HeirClaimPanel = ({ height }: { height: number }) => {
  const { apiContext } = useServiceContext();
  const [myKey, setMyKey] = useState('');
  /** What the file says. Its dates may be old: `lock.plan` has the live ones. */
  const [file, setFile] = useState<InheritancePlan | null>(null);
  const [lock, setLock] = useState<FoundLock | null>(null);
  const [looking, setLooking] = useState(false);
  const [payTo, setPayTo] = useState('');
  const [request, setRequest] = useState('');
  const [out, setOut] = useState('');
  /** A finished claim and the address it pays. */
  const [ready, setReady] = useState<{ tx: Transaction; to: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    void apiContext.wallet
      .getPublicKey({ protocolID: BTRUST_PROTOCOL, keyID: 'heir', counterparty: 'self' })
      .then((r) => setMyKey(r.publicKey))
      .catch(() => setMyKey(''));
  }, [apiContext]);

  /** Which file choice is on screen. Anything that comes back for an earlier one is dropped. */
  const choice = useRef(0);
  /** The address in the box now. A claim made for another one is dropped, never shown or sent. */
  const box = useRef('');

  const onFile = async (f: File | undefined) => {
    const mine = ++choice.current;
    setError('');
    setFile(null);
    setLock(null);
    setLooking(false);
    setRequest('');
    setOut('');
    setReady(null);
    if (!f) return;
    try {
      const p = parsePlan(await f.text());
      if (mine !== choice.current) return;
      setFile(p);
      await look(p);
    } catch (e) {
      if (mine === choice.current) setError(e instanceof Error ? e.message : 'Could not read that plan');
    }
  };

  /** Read the lock as it is on chain now, following check-ins. */
  const look = async (p: InheritancePlan) => {
    const mine = choice.current;
    setLooking(true);
    setError('');
    try {
      const found = await liveLock(p);
      if (mine === choice.current) setLock(found);
    } catch (e) {
      if (mine !== choice.current) return;
      setLock(null);
      setError(e instanceof Error ? e.message : 'Could not read the chain. Try again in a minute.');
    } finally {
      if (mine === choice.current) setLooking(false);
    }
  };

  /** `current` says whether what this was started for (the file, and the address) is still what is on screen. */
  const run = async (f: (current: () => boolean) => Promise<void>) => {
    const mine = choice.current;
    const to = box.current;
    const current = () => mine === choice.current && to === box.current;
    setBusy(true);
    setError('');
    try {
      await f(current);
    } catch (e) {
      if (current()) setError(e instanceof Error ? e.message : 'Claim failed');
    } finally {
      setBusy(false);
    }
  };

  const liveLock = async (p: InheritancePlan) => {
    const found = await findPlanLock(p, wocChain(), { height });
    if (!found)
      throw new Error(
        'No coins are locked under this plan now. The owner may have taken them back, or they were claimed.',
      );
    return found;
  };

  const claimAlone = (from: InheritancePlan) =>
    run(async (current) => {
      const to = payTo.trim();
      const lock = await liveLock(from);
      const p = lock.plan;
      const tx = await signLeadClaim({
        lockTx: lock.tx,
        vout: lock.vout,
        plan: p,
        lead: await heirSigner(apiContext.wallet),
        payTo: to,
        height,
      });
      if (!current()) return;
      setReady({ tx, to });
      setOut(
        `Signed and verified on this device. Pays ${tx.outputs[0].satoshis?.toLocaleString('en-GB')} sats to ${to}.`,
      );
    });

  const startTogether = (from: InheritancePlan) =>
    run(async (current) => {
      const lock = await liveLock(from);
      const p = lock.plan;
      const tx = buildHeirsClaim({ lockTx: lock.tx, vout: lock.vout, plan: p, payTo: payTo.trim(), height });
      const mine = await heirSignature(tx, p, await heirSigner(apiContext.wallet));
      const req: ClaimRequest = {
        v: 1,
        tx: tx.toHex(),
        source: lock.tx.toHex(),
        seat: mine.seat,
        sig: Utils.toHex(mine.sig),
      };
      if (!current()) return;
      setOut(JSON.stringify(req));
    });

  const finishTogether = (from: InheritancePlan) =>
    run(async (current) => {
      const to = payTo.trim();
      const req = JSON.parse(request) as ClaimRequest;
      if (req.v !== 1) throw new Error('That is not a bTrust claim request');
      const tx = Transaction.fromHex(req.tx);
      // Never trust the sender's copy of the lock: find the plan's real live lock on chain, check the claim
      // spends exactly it and pays everything to the address this heir typed, with a sane fee.
      const lock = await liveLock(from);
      const p = lock.plan;
      const summary = checkHeirsClaim({ tx, lockTx: lock.tx, vout: lock.vout, plan: p, payTo: to, height });
      const sats = (n: number) => `${n.toLocaleString('en-GB')} sats`;
      const lines = [
        `Lock total: ${sats(summary.lockSats)}`,
        ...summary.outputs.map(
          (o, i) => `Output ${i + 1}: ${sats(o.sats)} to ${o.to}${o.mine ? ' (your address)' : ''}`,
        ),
        `Fee: ${sats(summary.fee)}`,
      ];
      if (!current() || !window.confirm(`Add your signature to this claim?\n\n${lines.join('\n')}`)) return;
      const mine = await heirSignature(tx, p, await heirSigner(apiContext.wallet));
      // finishHeirsClaim checks both signatures against this exact transaction and runs the script.
      const done = await finishHeirsClaim(tx, p, [{ seat: req.seat, sig: Utils.toArray(req.sig, 'hex') }, mine]);
      if (!current()) return;
      setReady({ tx: done, to });
      setOut(`Both signatures verified.\n${lines.join('\n')}`);
    });

  const send = () =>
    run(async () => {
      if (!ready || !verifySpend(ready.tx)) throw new Error('That claim did not verify, so it was not sent.');
      if (ready.to !== box.current.trim() || !paysOnly(ready.tx, ready.to))
        throw new Error('That claim pays a different address, so it was not sent. Make it again.');
      setOut(`Claimed, to ${ready.to}. Transaction ${await broadcast(ready.tx)}`);
      setReady(null);
    });

  const plan = lock?.plan ?? null;
  const moved = !!file && !!plan && (plan.heirsHeight !== file.heirsHeight || plan.leadHeight !== file.leadHeight);
  const seat = plan && myKey ? heirIndex(plan, myKey) : -1;
  const path = plan ? claimPath(plan, height) : 'none';
  const c = plan ? countdown(plan, height) : null;
  const status = !plan
    ? ''
    : !height
      ? 'This can’t say whether you can claim yet: the block height isn’t confirmed.'
      : path === 'none'
        ? `Not yet. Any two heirs can claim in ${aboutBlocks(c?.heirsBlocks ?? 0)} if the owner does not check in.`
        : path === 'heirs'
          ? 'Any two heirs can claim together now. You will need one other heir to sign with you.'
          : `${plan.heirs[0].name} can now claim alone, or any two heirs together.`;

  return (
    <div className="flex flex-col gap-2 text-sm text-white" aria-label="Heir claim">
      <p className="m-0" style={{ color: MUTED }}>
        Named as an heir? Give the owner your heir key below. When the time comes, open the plan file they gave you.
      </p>
      <label className="flex flex-col gap-1">
        Your heir key
        <div className="flex gap-2 items-center">
          <input readOnly className={INPUT} value={myKey || 'Loading…'} spellCheck={false} aria-label="Your heir key" />
          <CopyButton text={myKey} />
        </div>
      </label>
      <label>
        Open a plan file{' '}
        <input type="file" accept=".json" disabled={busy} onChange={(e) => void onFile(e.target.files?.[0])} />
      </label>
      {error && (
        <p role="alert" className="m-0" style={{ color: '#F97066' }}>
          {error}
        </p>
      )}
      {looking && (
        <p role="status" className="m-0" style={{ color: MUTED }}>
          Looking for the coins on chain…
        </p>
      )}
      {file && !lock && !looking && (
        <button type="button" className={BTN} style={{ background: GOLD }} onClick={() => void look(file)}>
          Look again
        </button>
      )}
      {file && plan && (
        <div className="flex flex-col gap-1">
          <span className="font-bold" style={{ color: GOLD }}>
            {planLabel(file)}
          </span>
          {lock?.unchecked && (
            <span role="status" style={{ color: GOLD }}>
              This couldn’t be fully checked. The owner may have checked in or moved the coins since, so these dates may
              be old.{' '}
              <button
                type="button"
                className="p-0 border-0 bg-transparent underline cursor-pointer"
                style={{ color: GOLD }}
                disabled={busy || looking}
                onClick={() => void look(file)}
              >
                Check again
              </button>
            </span>
          )}
          <span>{status}</span>
          {moved && (
            <span style={{ color: MUTED }}>
              The owner has checked in since this file was made, so the dates moved. Your file still works.
            </span>
          )}
          <span style={{ color: MUTED }}>
            {seat >= 0
              ? `You are ${seat === 0 ? 'the lead heir' : `heir ${seat + 1}`} (${plan.heirs[seat].name}).`
              : 'Your heir key is not in this plan.'}
          </span>
          {seat >= 0 && path !== 'none' && (
            <>
              <label className="flex flex-col gap-1">
                Send the coins to (a BSV address)
                <input
                  className={INPUT}
                  value={payTo}
                  disabled={busy}
                  onChange={(e) => {
                    if (busy) setError('The address changed, so that claim was dropped. Make it again.');
                    box.current = e.target.value;
                    // A claim already signed pays the address it was made for, so drop it when that changes.
                    setPayTo(e.target.value);
                    setReady(null);
                    setOut('');
                  }}
                  spellCheck={false}
                />
              </label>
              {path === 'lead' && seat === 0 && (
                <button
                  type="button"
                  className={BTN}
                  style={{ background: GOLD }}
                  disabled={busy || !payTo}
                  onClick={() => void claimAlone(file)}
                >
                  Claim alone
                </button>
              )}
              <button
                type="button"
                className={BTN}
                style={{ background: GOLD }}
                disabled={busy || !payTo}
                onClick={() => void startTogether(file)}
              >
                Start a claim with another heir
              </button>
              <label className="flex flex-col gap-1">
                Or paste the claim another heir sent you (enter your address above first; it must pay everything there)
                <textarea
                  className={INPUT}
                  rows={3}
                  value={request}
                  disabled={busy}
                  onChange={(e) => setRequest(e.target.value)}
                />
              </label>
              <button
                type="button"
                className={BTN}
                style={{ background: GOLD }}
                disabled={busy || !request || !payTo}
                onClick={() => void finishTogether(file)}
              >
                Add my signature
              </button>
            </>
          )}
          {out && (
            <div className="flex flex-col gap-1">
              <textarea readOnly className={INPUT} rows={3} value={out} aria-label="Claim output" />
              <CopyButton text={out} />
            </div>
          )}
          {ready && (
            <div className="flex flex-col gap-1">
              <span className="break-all">Everything goes to {ready.to}</span>
              <button
                type="button"
                className={BTN}
                style={{ background: GOLD }}
                disabled={busy}
                onClick={() => void send()}
              >
                Send claim
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
