/**
 * bTrust check-in ("I'm still here"): countdown to the heirs' date, a seed-only scan for your bTrust locks
 * (derive.ts: no plan file, no server) and a real check-in for each live lock: the wallet signs the owner
 * branch (sign.ts), the app verifies the spend locally, and only then offers to broadcast it.
 */
import { useState } from 'react';
import type { Transaction } from '@bsv/sdk';
import { useServiceContext } from '../../hooks/useServiceContext';
import { aboutBlocks, checkIn, type InheritancePlan } from './inheritance';
import { countdown } from './checkin';
import { planLabel, withFunding } from './planFile';
import { broadcast, sameHeirs, scanForLocks, wocChain, type FoundLock } from './derive';
import { fundedHere, ownerKeys } from './fund';
import { ownerSigner, signCheckIn, signWithdraw, verifySpend } from './sign';

const GOLD = '#F5B800';
const MUTED = '#98A2B3';
const TONE = { ok: '#32D583', soon: GOLD, open: '#F97066' } as const;
/** Anyone can plant a lock made with this owner's key. Only this many of those are listed at first, after the proven ones. */
const MOST_UNPROVEN = 5;
const BTN = 'rounded-xl px-3 py-2 text-sm font-bold border-0 cursor-pointer';

type Props = {
  /** The plan on screen (step 2), if any. Finding and checking in your locks works without one. */
  plan: InheritancePlan | null;
  height: number;
  months: number;
  /** Called with the re-dated plan (save it and give each heir a copy). */
  onPreview: (next: InheritancePlan) => void;
};

export const CheckInPanel = ({ plan, height, months, onPreview }: Props) => {
  const { apiContext, chromeStorageService } = useServiceContext();
  const [withdraw, setWithdraw] = useState<{ tx: Transaction; to: string } | null>(null);
  const [note, setNote] = useState('');
  const [locks, setLocks] = useState<FoundLock[] | null>(null);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [signed, setSigned] = useState<{ tx: Transaction; next: InheritancePlan; lock: FoundLock } | null>(null);
  /** The unproven lock whose heirs are on show. */
  const [shown, setShown] = useState('');
  const first = locks?.slice(0, locks.filter((l) => l.own).length + MOST_UNPROVEN);
  const more = all ? 0 : (locks?.length ?? 0) - (first?.length ?? 0);
  const c = plan && height ? countdown(plan, height) : null;
  const headline = !c
    ? ''
    : c.tone === 'open'
      ? 'Your heirs can claim now. Check in to push the date back.'
      : `${aboutBlocks(c.heirsBlocks).replace(/^a/, 'A')} until your heirs can claim`;
  const fail = (e: unknown) => setNote(e instanceof Error ? e.message : 'Check-in failed');

  // Preview only: never rewrites the plan on screen (that plan may be about to be funded). The real check-in is
  // per lock below, signed and verified.
  const tap = () => {
    if (!plan) return;
    try {
      const next = checkIn(plan, height, months);
      setNote(
        `Checking in would move the date to block ${next.heirsHeight.toLocaleString('en-GB')} ` +
          `(in ${aboutBlocks(next.heirsHeight - height)}). Use Find my locks, then Check in on a lock.`,
      );
    } catch (e) {
      fail(e);
    }
  };

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setNote('');
    try {
      await f();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const scan = () =>
    run(async () => {
      setSigned(null);
      setWithdraw(null);
      setShown('');
      setAll(false);
      const { wallet } = apiContext;
      const found = await scanForLocks(ownerKeys(wallet), wocChain(), {
        funded: await fundedHere(wallet),
        height,
      });
      // Proven ones, then those with the heirs of the plan on screen, then the largest.
      const rank = (l: FoundLock) => (l.own ? 2 : plan && sameHeirs(l.plan, plan) ? 1 : 0);
      setLocks(found.locks.filter((l) => !l.spent).sort((a, b) => rank(b) - rank(a) || b.sats - a.sats));
      if (found.unread)
        setNote('Some records on chain couldn’t be read, so a lock may be missing. Try again in a minute.');
      else if (found.locks.every((l) => l.spent)) setNote('No live bTrust locks found for this wallet.');
    });

  const sign = (lock: FoundLock) =>
    run(async () => {
      const next = checkIn(lock.plan, height, months);
      const tx = await signCheckIn({
        lockTx: lock.tx,
        vout: lock.vout,
        plan: lock.plan,
        next,
        owner: await ownerSigner(apiContext.wallet, lock.slot),
      });
      setWithdraw(null);
      setSigned({ tx, next, lock });
    });

  // Cancel a lock: owner branch back to this account's own receive address (any time, no heirs involved).
  const signOut = (lock: FoundLock) =>
    run(async () => {
      const to = chromeStorageService.getCurrentAccountObject().account?.addresses?.bsvAddress;
      if (!to) throw new Error('Could not find this account’s receive address.');
      const tx = await signWithdraw({
        lockTx: lock.tx,
        vout: lock.vout,
        plan: lock.plan,
        owner: await ownerSigner(apiContext.wallet, lock.slot),
        payTo: to,
      });
      setSigned(null);
      setWithdraw({ tx, to });
    });

  const sendOut = () =>
    run(async () => {
      if (!withdraw || !verifySpend(withdraw.tx)) throw new Error('That did not verify, so it was not sent.');
      const txid = await broadcast(withdraw.tx);
      setWithdraw(null);
      setLocks(null);
      setNote(`Moved back to your wallet. Transaction ${txid}. It shows in your balance once the wallet sees it.`);
    });

  const send = () =>
    run(async () => {
      if (!signed || !verifySpend(signed.tx)) throw new Error('That check-in did not verify, so it was not sent.');
      const txid = await broadcast(signed.tx);
      // Name this check-in in the saved file, so an heir's copy leads straight to the coins. Never for a lock that isn't
      // proven to be this owner's: the plan on screen is the one "Lock for my heirs" would pay.
      const { own, slot } = signed.lock;
      if (own) onPreview(withFunding(signed.next, { slot, fundingTxid: signed.tx.id('hex'), vout: 0 }));
      setSigned(null);
      setLocks(null);
      setNote(
        `Checked in. Transaction ${txid}. ${own ? 'Save the new plan and give each heir a copy. Their' : 'Your heirs’'} older files still find the coins in this version of the wallet.`,
      );
    });

  return (
    <div className="flex flex-col gap-2 text-sm text-white" aria-label="Check in">
      {plan && c && (
        <>
          <div className="rounded-xl p-3 border" style={{ borderColor: TONE[c.tone] }}>
            <div className="font-bold" style={{ color: TONE[c.tone] }}>
              {headline}
            </div>
            <div className="text-xs" style={{ color: MUTED }}>
              Block {height.toLocaleString('en-GB')} now. Heirs from block {plan.heirsHeight.toLocaleString('en-GB')},
              lead heir alone in {aboutBlocks(c.leadBlocks)}.
            </div>
          </div>
          <button
            type="button"
            className="rounded-xl px-3 py-3 text-base font-bold border-0 cursor-pointer"
            style={{ background: GOLD }}
            disabled={!height}
            onClick={tap}
          >
            I&apos;m still here
          </button>
        </>
      )}
      <button
        type="button"
        className={BTN}
        style={{ background: '#2b2f36', color: 'white' }}
        disabled={busy}
        onClick={() => void scan()}
      >
        Find my locks (from this wallet&apos;s seed)
      </button>
      {(all ? locks : first)?.map((l) => (
        <div
          key={`${l.txid}:${l.vout}`}
          className="flex flex-wrap items-center justify-between gap-2"
          aria-label={l.own ? 'Your lock' : 'Lock not proven to be yours'}
        >
          <span className="text-xs w-full" style={{ color: MUTED }}>
            {planLabel(l.plan)} · {l.sats.toLocaleString('en-GB')} sats · heirs from block{' '}
            {l.plan.heirsHeight.toLocaleString('en-GB')}
          </span>
          {l.unchecked && (
            <span className="text-xs w-full" style={{ color: GOLD }}>
              Couldn’t check whether these coins are still here. Try again in a minute.
            </span>
          )}
          {!l.own && (
            <span className="text-xs w-full" style={{ color: '#F97066' }}>
              Not proven to be yours. Anyone can make a lock like this, with their own heirs in it.
            </span>
          )}
          {!l.own && shown === `${l.txid}:${l.vout}` && <HeirKeys plan={l.plan} />}
          {l.own || shown === `${l.txid}:${l.vout}` ? (
            <button
              type="button"
              className={BTN}
              style={{ background: GOLD }}
              disabled={busy || !height}
              onClick={() => void sign(l)}
            >
              {l.own ? 'Check in' : 'These are my heirs. Check in'}
            </button>
          ) : (
            <button
              type="button"
              className={BTN}
              style={{ background: '#2b2f36', color: 'white' }}
              disabled={busy}
              onClick={() => setShown(`${l.txid}:${l.vout}`)}
            >
              Show its heirs
            </button>
          )}
          <button
            type="button"
            className={BTN}
            style={{ background: 'transparent', color: GOLD, border: `1px solid ${GOLD}` }}
            disabled={busy}
            onClick={() => void signOut(l)}
          >
            Move to my wallet
          </button>
        </div>
      ))}
      {more > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs" style={{ color: MUTED }}>
            {more} more {more === 1 ? 'lock isn’t' : 'locks aren’t'} proven to be yours. Anyone can make those, but one
            may be your own.
          </span>
          <button
            type="button"
            className={BTN}
            style={{ background: '#2b2f36', color: 'white' }}
            onClick={() => setAll(true)}
          >
            Show {more} more
          </button>
        </div>
      )}
      {withdraw && (
        <div className="flex flex-col gap-1">
          <span className="text-xs break-all" style={{ color: MUTED }}>
            Signed and verified on this device. Moves {withdraw.tx.outputs[0].satoshis?.toLocaleString('en-GB')} sats to
            your wallet ({withdraw.to}) and ends this lock.
          </span>
          <button
            type="button"
            className={BTN}
            style={{ background: GOLD }}
            disabled={busy}
            onClick={() => void sendOut()}
          >
            Send to my wallet
          </button>
        </div>
      )}
      {signed && (
        <div className="flex flex-col gap-1">
          <span className="text-xs" style={{ color: MUTED }}>
            Signed and verified on this device. Re-locks {signed.tx.outputs[0].satoshis?.toLocaleString('en-GB')} sats
            until block {signed.next.heirsHeight.toLocaleString('en-GB')}.
          </span>
          {!signed.lock.own && <HeirKeys plan={signed.next} />}
          <button
            type="button"
            className={BTN}
            style={{ background: GOLD }}
            disabled={busy}
            onClick={() => void send()}
          >
            Send check-in
          </button>
        </div>
      )}
      {note && (
        <p className="m-0 text-xs break-all" style={{ color: MUTED }}>
          {note}
        </p>
      )}
    </div>
  );
};

/** The heirs' keys of a lock that isn't proven to be the owner's, to compare with the heirs' own. */
const HeirKeys = ({ plan }: { plan: InheritancePlan }) => (
  <div className="text-xs w-full break-all" style={{ color: '#F97066' }} role="alert">
    Only go on if all three of these are your own heirs’ keys. If one isn’t, checking in keeps your coins locked for a
    stranger. Ask each heir to read out the key shown in their wallet, or open your own plan file. Moving the coins to
    your wallet is safe.
    {plan.heirs.map((h, i) => (
      <div key={h.pubKey} className="font-mono">
        {i + 1}. {h.pubKey}
      </div>
    ))}
  </div>
);
