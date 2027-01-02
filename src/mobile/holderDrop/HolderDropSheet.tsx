import { usePayments } from '../../hooks/usePayments';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { P2PKH } from '@bsv/sdk';
import { type Bsv21Balance } from '@1sat/actions';
import { sendBsv } from '../../utils/guardedSendBsv';
import { ArrowLeft, Download, Gift, RotateCcw } from 'lucide-react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { normalize } from '../../utils/format';
import { getErrorMessage } from '../../utils/tools';
import { useBackClose } from '../backStack';
import { NoteField } from '../airdrops/NoteField';
import { bsvDropOutput, cleanNote, noteOutput, withExtraOutput } from '../airdrops/note';
import { heldBsv21Balances } from '../airdrops/heldBalances';
import { saveTextFile } from '../agents/saveText';
import { maxOverlayFee, withTokenSendGuard } from '../wallet/send/tokenFee';
import {
  DEFAULT_BATCH,
  MAX_BATCH,
  allocateFixed,
  allocateProRata,
  dropId,
  fetchHolders,
  filterHolders,
  formatUnits,
  interruptedBatch,
  isDone,
  makePlan,
  mergeLedger,
  nextBatch,
  normTokenId,
  parseAddressList,
  parsePlan,
  planSummary,
  previewDrop,
  receiptCsv,
  recordBatch,
  SEEN_IN_HISTORY,
  sentCount,
  serializePlan,
  type DropAsset,
  type DropPlan,
  type Holder,
  type SnapshotResult,
} from './holderDrop';
import { guardedSendBsv21 } from '../../services/tokenSpendGuard';
import { accountWatch } from '../account/accountWatch';
import { NO_ROOM, oneJobAtATime } from '../account/payOnce';
import { movedOn, sendPlan } from './sendPlan';

const STORE_KEY = 'bwx.holderdrop.';
const loadPlan = (account: string) => {
  try {
    return parsePlan(localStorage.getItem(STORE_KEY + account));
  } catch {
    return null;
  }
};
/** False when it couldn't be kept: then no batch may be sent on the strength of it. */
const savePlan = (account: string, plan: DropPlan | null): boolean => {
  try {
    if (plan) localStorage.setItem(STORE_KEY + account, serializePlan(plan));
    else localStorage.removeItem(STORE_KEY + account);
    return true;
  } catch {
    return false;
  }
};

// Per drop ID, every address already paid (holderDrop.ts mergeLedger): a rebuilt drop never pays anyone twice.
const LEDGER_KEY = 'bwx.holderdrop.paid.';
const loadLedger = (account: string): Record<string, string[]> => {
  try {
    const j = JSON.parse(localStorage.getItem(LEDGER_KEY + account) ?? '{}') as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, string[]>) : {};
  } catch {
    return {};
  }
};
const saveLedger = (account: string, plan: DropPlan) => {
  try {
    localStorage.setItem(LEDGER_KEY + account, JSON.stringify(mergeLedger(loadLedger(account), plan)));
  } catch {
    /* storage blocked: the plan itself still records which batches were sent */
  }
};

const toAtomic = (input: string, dec: number): bigint | null => {
  const t = input.trim();
  if (!t || !/^\d*\.?\d*$/.test(t) || t === '.') return null;
  try {
    const v = BigInt(normalize(t, dec));
    return v > 0n ? v : null;
  } catch {
    return null;
  }
};

const short = (a: string) => (a.length > 16 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a);
const muted = '#98A2B3';
const card = { background: 'var(--bw-surface)', border: '1px solid #2b2f36' };
const input =
  'w-full min-w-0 rounded-lg bg-[#101114] border border-[#2b2f36] px-3 py-2 text-sm text-white outline-none';

/**
 * Airdrop to holders (issuer tools on the token page; bWalletX only, HOLDER_DROP_ENABLED). Snapshot a token's
 * holders, choose this token or another BSV-21 you hold, a fixed or pro-rata amount, preview, then ONE approval
 * sheet covers the whole drop; batches go out one transaction each after that tap. Progress and a per-drop ledger
 * of paid addresses are kept on the device, so an interrupted drop resumes without paying anyone twice.
 *
 * BSV drops (owner, 18 Oct 2026) always carry the airdrop marker (note.ts bsvDropOutput, naming the holders' token),
 * which is what makes a plain payment show in the recipient's Airdrops inbox (inbox.ts bsvDropItems); ordinary
 * payments carry none. They go to the holder's address as listed (often an ordinals address: there is no public
 * map from it to a pay address); bWalletX moves BSV found there into the balance with the Sweep (sweep/sweepKeys.ts).
 */
export default function HolderDropSheet({
  token,
  heldRaw,
  onClose,
}: {
  token: { id: string; dec: number; symbol: string };
  heldRaw: bigint;
  onClose: () => void;
}) {
  const { apiContext, chromeStorageService } = useServiceContext();
  const payOnce = usePayments(apiContext);
  useBackClose(true, onClose);
  const addrs = chromeStorageService.getCurrentAccountObject().account?.addresses;
  // The account this airdrop belongs to: read once, whoever the page is opened as later.
  const [account] = useState(addrs?.identityAddress ?? 'default');

  const [snapshotId, setSnapshotId] = useState(token.id);
  const [held, setHeld] = useState<Bsv21Balance[]>([]);
  const [assetId, setAssetId] = useState(normTokenId(token.id) ?? token.id);
  const [mode, setMode] = useState<'fixed' | 'prorata'>('fixed');
  const [amountIn, setAmountIn] = useState('');
  const [minIn, setMinIn] = useState('');
  const [blockIn, setBlockIn] = useState('');
  const [batchSize, setBatchSize] = useState(String(DEFAULT_BATCH));
  const [note, setNote] = useState('');
  const [snap, setSnap] = useState<{ id: string; raw: Holder[]; dec: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState('');
  const [fee, setFee] = useState<{ id: string; address?: string; sats: number } | { id: string; error: string } | null>(
    null,
  );
  const [plan, setPlan] = useState<DropPlan | null>(() => loadPlan(account));
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  // Your other BSV-21 tokens (Quarantine excluded), so a drop can pay in a different token.
  useEffect(() => {
    heldBsv21Balances(apiContext)
      .then((bs) => setHeld(bs.filter((b) => !!normTokenId(b.id))))
      .catch(() => undefined);
  }, [apiContext]);

  const pageId = normTokenId(token.id) ?? token.id;
  const other = held.find((b) => normTokenId(b.id) === assetId);
  const asset: DropAsset =
    assetId === 'bsv'
      ? { kind: 'bsv' }
      : assetId === pageId || !other
        ? { kind: 'token', tokenId: token.id, dec: token.dec, symbol: token.symbol }
        : { kind: 'token', tokenId: other.id, dec: other.dec, symbol: other.sym || other.id.slice(0, 8) };
  // BSV: the wallet refuses a send it can't fund, so no balance check here.
  const assetHeld: bigint | null =
    asset.kind === 'bsv' ? null : assetId === pageId || !other ? heldRaw : other.all.confirmed;
  const assetDec = asset.kind === 'bsv' ? 8 : asset.dec;
  const assetKey = asset.kind === 'bsv' ? 'bsv' : asset.tokenId;
  const unit = asset.kind === 'bsv' ? 'BSV' : asset.symbol;
  const satsPerKb = chromeStorageService.getCustomFeeRate();

  // The indexer's per-output fee for the token being sent (sendBsv21 pays it in every batch). Fail closed: a drop
  // can't be planned until the token's details are read.
  // A saved plan pays in its own token, whatever is picked in the form.
  const feeTokenId = plan ? (plan.asset.kind === 'token' ? plan.asset.tokenId : 'bsv') : assetKey;
  useEffect(() => {
    const bsv21 = apiContext.services?.bsv21;
    const id = feeTokenId;
    if (id === 'bsv') return setFee({ id, sats: 0 });
    if (!bsv21) return setFee({ id, error: 'Token details are unavailable.' });
    setFee(null);
    bsv21
      .getTokenDetails(id, { fresh: true })
      .then((d) => setFee({ id, address: d.status?.fee_address, sats: d.status?.fee_per_output ?? 0 }))
      .catch((e) => setFee({ id, error: getErrorMessage(e) }));
  }, [apiContext.services, feeTokenId]);
  const feeOk = fee && fee.id === feeTokenId && !('error' in fee) ? fee : null;

  const takeSnapshot = async () => {
    const id = normTokenId(snapshotId);
    if (!id) return setMsg('Enter a BSV-21 token ID (txid_vout), not a ticker.');
    setLoading(true);
    setMsg('');
    try {
      const raw = await fetchHolders((u) => fetch(u), id);
      let dec = token.dec;
      if (id !== pageId) {
        // Holdings are shown and filtered in that token's units: unknown decimals stop the drop.
        const r = await fetch(`https://ordinals.gorillapool.io/api/bsv20/id/${id}`);
        const j = r.ok ? ((await r.json()) as { dec?: unknown }) : {};
        if (typeof j.dec !== 'number' || !Number.isInteger(j.dec) || j.dec < 0 || j.dec > 18)
          throw new Error('That token could not be read as a BSV-21 token, so nothing will be sent.');
        dec = j.dec;
      }
      setSnap({ id, raw, dec });
    } catch (e) {
      setSnap(null);
      setMsg(getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const pasted = useMemo(() => parseAddressList(blockIn), [blockIn]);
  const minHolding = snap && minIn.trim() ? (toAtomic(minIn, snap.dec) ?? undefined) : undefined;
  const filtered: SnapshotResult | null = useMemo(() => {
    if (!snap) return null;
    return filterHolders(snap.raw, {
      exclude: [addrs?.ordAddress, addrs?.bsvAddress, addrs?.identityAddress].filter((a): a is string => !!a),
      block: [...pasted.addresses, ...(feeOk?.address ? [feeOk.address] : [])],
      minHolding,
    });
  }, [snap, minHolding, pasted, feeOk?.address, addrs?.ordAddress, addrs?.bsvAddress, addrs?.identityAddress]);

  const amount = toAtomic(amountIn, assetDec);
  const size = Math.max(1, Math.min(MAX_BATCH, parseInt(batchSize, 10) || DEFAULT_BATCH));
  const draft = useMemo(() => {
    if (!filtered || !amount || !feeOk) return null;
    try {
      const recipients =
        mode === 'fixed' ? allocateFixed(filtered.holders, amount) : allocateProRata(filtered.holders, amount, 1n);
      const preview = previewDrop(recipients, asset, { batchSize: size, satsPerKb, feePerOutput: feeOk.sats });
      return { recipients, preview };
    } catch {
      return null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, amount, mode, assetKey, size, satsPerKb, feeOk]);

  const overBalance = !!draft && assetHeld !== null && draft.preview.total > assetHeld;
  const noteBad = !!note.trim() && !cleanNote(note);

  const startDrop = () => {
    if (!draft || !snap || !amount || !draft.recipients.length) return;
    const id = dropId({ snapshotTokenId: snap.id, asset, mode, amount, minHolding });
    const p = makePlan({
      id,
      createdAt: Date.now(),
      snapshotTokenId: snap.id,
      asset,
      mode,
      note: cleanNote(note) ?? undefined,
      recipients: draft.recipients,
      batchSize: size,
      alreadyPaid: loadLedger(account)[id],
    });
    if (!p.batches.length) return setMsg('Every holder in this list was already paid by this airdrop.');
    void withPlan(null, async () => {
      setPlan(p);
      if (!savePlan(account, p)) throw new Error(NO_ROOM);
      setConfirming(true);
    });
  };

  const update = (p: DropPlan): boolean => {
    setPlan(p);
    saveLedger(account, p);
    return savePlan(account, p);
  };

  /**
   * One tab at a time, and only what is kept on the device counts: another tab may have sent batches since this sheet
   * was drawn. When the airdrop isn't as this sheet shows it, nothing is sent: it is shown as it is.
   */
  const withPlan = async (shown: DropPlan | null, f: () => Promise<void>) => {
    setMsg('');
    try {
      await oneJobAtATime(`airdrop.${account}`, async () => {
        const now = addrsNow();
        if ((now && now !== account) || accountWatch.mustReload())
          throw new Error('Another account began this. Switch back to it to finish.');
        const kept = loadPlan(account);
        if (movedOn(kept, shown)) {
          setPlan(kept);
          return setMsg(
            kept
              ? 'Another tab has carried on with an airdrop since. This is where it is now.'
              : 'This airdrop was finished or discarded in another tab.',
          );
        }
        await f();
      });
    } catch (e) {
      setMsg(getErrorMessage(e));
    }
  };
  const addrsNow = () => chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress;

  /** After the one approval: send every pending batch in order, stopping at the first failure. */
  const sendAll = () =>
    payOnce('drop', async (apiContext) => {
      if (!plan) return;
      setConfirming(false);
      setBusy(true);
      setMsg('');
      await withPlan(plan, async () => {
        const told = await sendPlan(plan, { ctx: apiContext, save: update, send: (ctx, b) => sendBatch(ctx, plan, b) });
        if (told) setMsg(told);
      });
      setBusy(false);
    });

  const sendBatch = async (
    ctx: typeof apiContext,
    p: DropPlan,
    b: DropPlan['batches'][number],
  ): Promise<{ txid?: string; error?: string }> => {
    const a = p.asset;
    if (a.kind === 'bsv') {
      // Always marked, so it shows in the holders' Airdrops inbox and nowhere else looks like an airdrop.
      const wallet = withExtraOutput(ctx.wallet, bsvDropOutput(p.note, p.snapshotTokenId));
      return sendBsv.execute(
        { ...ctx, wallet },
        { requests: b.recipients.map((r) => ({ address: r.address, satoshis: Number(r.amount) })) },
      );
    }
    const f = feeOk ? maxOverlayFee(feeOk.address, feeOk.sats, b.recipients.length) : null;
    const guarded = withTokenSendGuard(
      ctx.wallet,
      f ? { feeScript: new P2PKH().lock(f.address).toHex(), maxSats: f.sats } : null,
      a.tokenId,
    );
    const wallet = p.note ? withExtraOutput(guarded, noteOutput(p.note, a.tokenId)) : guarded;
    return guardedSendBsv21.execute(
      { ...ctx, wallet },
      {
        tokenId: a.tokenId,
        recipients: b.recipients.map((r) => ({ amount: r.amount, destination: { address: r.address } })),
      },
    );
  };

  const exportCsv = () =>
    plan &&
    void saveTextFile(
      `bwalletx-airdrop-${plan.snapshotTokenId.slice(0, 8)}-${new Date(plan.createdAt).toISOString().slice(0, 10)}.csv`,
      receiptCsv(plan, snap?.id === plan.snapshotTokenId ? snap.dec : token.dec),
      'text/csv;charset=utf-8',
    );

  const stuck = plan ? interruptedBatch(plan) : -1;
  const planDec = plan?.asset.kind === 'token' ? plan.asset.dec : 8;
  const planUnit = plan?.asset.kind === 'token' ? plan.asset.symbol : 'BSV';
  const planTotal = plan ? plan.batches.reduce((s, b) => s + b.recipients.reduce((t, r) => t + r.amount, 0n), 0n) : 0n;
  const planCount = plan ? plan.batches.reduce((n, b) => n + b.recipients.length, 0) : 0;
  const summary = plan ? planSummary(plan) : null;
  const summaryFees =
    plan && summary
      ? previewDrop(summary.recipients, plan.asset, {
          // The plan's own batch size (the field may have changed since it was built).
          batchSize: Math.max(1, ...plan.batches.map((b) => b.recipients.length)),
          satsPerKb,
          feePerOutput: feeOk?.sats ?? 0,
        })
      : null;

  return createPortal(
    <div className="fixed inset-0 z-[400] flex flex-col overflow-y-auto" style={{ background: 'var(--bw-bg)' }}>
      <div className="flex items-center gap-3 px-4 py-3">
        <button type="button" onClick={onClose} className="bg-transparent border-0 p-1 cursor-pointer text-white">
          <ArrowLeft size={20} />
        </button>
        <Gift size={18} style={{ color: 'var(--bw-accent)' }} />
        <h2 className="text-base font-bold m-0 text-white">Airdrop to holders</h2>
      </div>

      <div className="flex flex-col gap-3 px-4 pb-10">
        {plan ? (
          <div className="flex flex-col gap-3 rounded-2xl p-4" style={card}>
            <p className="text-sm text-white m-0">
              {formatUnits(planTotal, planDec)} {planUnit} to {planCount} holders of {short(plan.snapshotTokenId)} in{' '}
              {plan.batches.length} batch{plan.batches.length === 1 ? '' : 'es'}.
            </p>
            <div className="h-2 rounded-full overflow-hidden" style={{ background: '#2b2f36' }}>
              <div
                className="h-full"
                style={{
                  width: `${(sentCount(plan) / Math.max(1, planCount)) * 100}%`,
                  background: 'var(--bw-accent)',
                }}
              />
            </div>
            <p className="text-xs m-0" style={{ color: muted }}>
              Sent to {sentCount(plan)} of {planCount}.
            </p>
            {plan.batches.map((b, i) => (
              <div key={i} className="flex items-center justify-between text-xs" style={{ color: muted }}>
                <span>
                  Batch {i + 1} · {b.recipients.length} holders
                </span>
                <span style={{ color: b.txid ? '#75E0A7' : b.error || b.started ? '#FDA29B' : muted }}>
                  {b.txid
                    ? b.txid === SEEN_IN_HISTORY
                      ? 'sent (you checked)'
                      : short(b.txid)
                    : b.started
                      ? busy
                        ? 'sending…'
                        : 'interrupted'
                      : b.error
                        ? 'failed'
                        : 'waiting'}
                </span>
              </div>
            ))}
            {stuck >= 0 && !busy && (
              <div className="flex flex-col gap-2 rounded-xl p-3" style={{ background: '#2a1414' }}>
                <p className="text-xs m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
                  Batch {stuck + 1} may have gone out. Look for it in History before you do anything else: sending it
                  twice pays {plan!.batches[stuck].recipients.length} people twice.
                </p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      ['It went out', { txid: SEEN_IN_HISTORY }],
                      ['I checked: it didn’t go out', { error: 'Not sent' }],
                    ] as const
                  ).map(([label, r]) => (
                    <button
                      key={label}
                      type="button"
                      className="self-start rounded-lg px-3 py-1.5 text-xs font-bold border-0 cursor-pointer"
                      style={{ background: '#3a1f1f', color: 'var(--bw-lt-danger, #FDA29B)' }}
                      onClick={() => void withPlan(plan, async () => void update(recordBatch(plan!, stuck, r)))}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {msg && (
              <p className="text-xs m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
                {msg}
              </p>
            )}
            {!isDone(plan) && stuck < 0 && !busy && (
              <button
                type="button"
                disabled={!feeOk}
                onClick={() => setConfirming(true)}
                className="rounded-xl py-3 text-sm font-bold border-0 cursor-pointer disabled:opacity-40"
                style={{ background: 'var(--bw-accent)', color: '#000' }}
              >
                {sentCount(plan) ? `Review and send the rest (from batch ${nextBatch(plan) + 1})` : 'Review airdrop'}
              </button>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={exportCsv}
                className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold border-0 cursor-pointer"
                style={{ background: 'rgb(var(--bw-accent-rgb)/0.13)', color: 'var(--bw-lt-text, var(--bw-accent))' }}
              >
                <Download size={14} /> Receipt (CSV)
              </button>
              {(isDone(plan) || !sentCount(plan)) && !busy && stuck < 0 && (
                <button
                  type="button"
                  onClick={() =>
                    void withPlan(plan, async () => {
                      savePlan(account, null);
                      setPlan(null);
                    })
                  }
                  className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold border-0 cursor-pointer"
                  style={{ background: '#1d2026', color: muted }}
                >
                  <RotateCcw size={14} /> {isDone(plan) ? 'New airdrop' : 'Discard'}
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-2 rounded-2xl p-4" style={card}>
              <label className="text-xs" style={{ color: muted }}>
                Holders of (token ID)
              </label>
              <input
                className={input}
                value={snapshotId}
                onChange={(e) => {
                  setSnapshotId(e.target.value);
                  setSnap(null);
                }}
                spellCheck={false}
              />
              <button
                type="button"
                disabled={loading}
                onClick={() => void takeSnapshot()}
                className="rounded-lg py-2 text-sm font-bold border-0 cursor-pointer"
                style={{ background: 'rgb(var(--bw-accent-rgb)/0.13)', color: 'var(--bw-lt-text, var(--bw-accent))' }}
              >
                {loading ? 'Loading holders…' : snap ? 'Refresh holders' : 'Load holders'}
              </button>
              {filtered && (
                <p className="text-xs m-0" style={{ color: muted }}>
                  {filtered.holders.length} holders. Left out: you ({filtered.skipped.sender}), burn addresses (
                  {filtered.skipped.burn}), indexer and listed addresses ({filtered.skipped.blocked}), below the minimum
                  ({filtered.skipped.belowMin}), unreadable ({filtered.skipped.invalid + filtered.skipped.empty}
                  ).
                </p>
              )}
              <label className="text-xs" style={{ color: muted }}>
                Minimum holding (optional)
              </label>
              <input className={input} inputMode="decimal" value={minIn} onChange={(e) => setMinIn(e.target.value)} />
              <label className="text-xs" style={{ color: muted }}>
                Also leave out (exchange or market addresses, optional)
              </label>
              <textarea
                className={input}
                rows={2}
                value={blockIn}
                onChange={(e) => setBlockIn(e.target.value)}
                spellCheck={false}
              />
              {!!pasted.bad.length && (
                <p className="text-xs m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
                  Not addresses: {pasted.bad.slice(0, 3).join(', ')}
                  {pasted.bad.length > 3 ? '…' : ''}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-2 rounded-2xl p-4" style={card}>
              <label className="text-xs" style={{ color: muted }}>
                Token to send
              </label>
              <select className={input} value={assetId} onChange={(e) => setAssetId(e.target.value)}>
                <option value={pageId}>{token.symbol} (this token)</option>
                <option value="bsv">BSV</option>
                {held
                  .filter((b) => normTokenId(b.id) !== pageId)
                  .map((b) => (
                    <option key={b.id} value={normTokenId(b.id) ?? b.id}>
                      {b.sym || short(b.id)} · you hold {formatUnits(b.all.confirmed, b.dec)}
                    </option>
                  ))}
              </select>
              <div className="flex gap-2">
                {(
                  [
                    ['fixed', 'Same amount each'],
                    ['prorata', 'Split by holdings'],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setMode(k)}
                    className="flex-1 rounded-lg py-2 text-xs font-bold border-0 cursor-pointer"
                    style={
                      mode === k
                        ? { background: 'var(--bw-accent)', color: '#000' }
                        : { background: '#1d2026', color: muted }
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="text-xs" style={{ color: muted }}>
                {mode === 'fixed' ? `${unit} each` : `Total ${unit} to split`}
              </label>
              <input
                className={input}
                inputMode="decimal"
                value={amountIn}
                onChange={(e) => setAmountIn(e.target.value)}
              />
              <label className="text-xs" style={{ color: muted }}>
                Holders per transaction (1–{MAX_BATCH})
              </label>
              <input
                className={input}
                inputMode="numeric"
                value={batchSize}
                onChange={(e) => setBatchSize(e.target.value)}
              />
              <NoteField value={note} onChange={setNote} />
              {fee && 'error' in fee && fee.id === assetKey && (
                <p className="text-xs m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
                  This token&apos;s details could not be read ({fee.error}), so it can&apos;t be airdropped right now.
                </p>
              )}
            </div>

            {draft && (
              <div className="flex flex-col gap-1 rounded-2xl p-4" style={card}>
                <p className="text-sm text-white m-0">
                  {formatUnits(draft.preview.total, assetDec)} {unit} to {draft.preview.holders} holders
                </p>
                <p className="text-xs m-0" style={{ color: muted }}>
                  {draft.preview.batches} transaction{draft.preview.batches === 1 ? '' : 's'} · network fee about{' '}
                  {draft.preview.minerFee} sats
                  {draft.preview.indexerFee ? ` · indexer fee up to ${draft.preview.indexerFee} sats` : ''}
                </p>
                <p className="text-xs m-0" style={{ color: muted }}>
                  Total leaving your wallet:{' '}
                  {asset.kind === 'bsv' ? '' : `${formatUnits(draft.preview.total, assetDec)} ${unit} + `}
                  {formatUnits(draft.preview.satsOut, 8)} BSV
                </p>
                <div className="flex flex-col gap-0.5 mt-1 max-h-40 overflow-y-auto">
                  {draft.recipients.slice(0, 50).map((r) => (
                    <div key={r.address} className="flex justify-between text-[11px]" style={{ color: muted }}>
                      <span>{short(r.address)}</span>
                      <span>
                        {formatUnits(r.amount, assetDec)} {unit}
                      </span>
                    </div>
                  ))}
                  {draft.recipients.length > 50 && (
                    <span className="text-[11px]" style={{ color: muted }}>
                      and {draft.recipients.length - 50} more (all in the CSV receipt)
                    </span>
                  )}
                </div>
                {overBalance && (
                  <p className="text-xs m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
                    You hold {formatUnits(assetHeld ?? 0n, assetDec)} {unit}, less than this airdrop.
                  </p>
                )}
                {mode === 'prorata' && filtered && draft.preview.holders < filtered.holders.length && (
                  <p className="text-xs m-0" style={{ color: muted }}>
                    {filtered.holders.length - draft.preview.holders} small holders would get less than 1 unit and are
                    left out.
                  </p>
                )}
              </div>
            )}
            {msg && (
              <p className="text-xs m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
                {msg}
              </p>
            )}
            <button
              type="button"
              disabled={!draft || !draft.recipients.length || overBalance || noteBad || !!pasted.bad.length}
              onClick={startDrop}
              className="rounded-xl py-3 text-sm font-bold border-0 cursor-pointer disabled:opacity-40"
              style={{ background: 'var(--bw-accent)', color: '#000' }}
            >
              Review airdrop
            </button>
          </>
        )}
      </div>

      {confirming && plan && summary && summaryFees && (
        <div className="fixed inset-0 z-[410] flex items-end justify-center" style={{ background: 'rgba(0,0,0,0.7)' }}>
          <div
            className="w-full max-w-md flex flex-col gap-3 rounded-t-3xl p-5"
            style={{ background: 'var(--bw-surface)', borderTop: '1px solid #2b2f36' }}
          >
            <div className="flex flex-col items-center gap-1 rounded-2xl py-5" style={{ background: '#101114' }}>
              <Gift size={28} style={{ color: 'var(--bw-accent)' }} />
              <p className="text-2xl font-bold text-white m-0">
                {formatUnits(summary.total, planDec)} {planUnit}
              </p>
              <p className="text-sm m-0" style={{ color: muted }}>
                to {summary.holders} holders of {short(plan.snapshotTokenId)}
              </p>
            </div>
            <div className="flex flex-col gap-1 text-xs" style={{ color: muted }}>
              <div className="flex justify-between">
                <span>Each holder gets</span>
                <span className="text-white">
                  {summary.min === summary.max
                    ? `${formatUnits(summary.min, planDec)} ${planUnit}`
                    : `${formatUnits(summary.min, planDec)}–${formatUnits(summary.max, planDec)} ${planUnit} (by holdings)`}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Transactions</span>
                <span className="text-white">{summary.batches}</span>
              </div>
              <div className="flex justify-between">
                <span>Network fee (about)</span>
                <span className="text-white">{summaryFees.minerFee} sats</span>
              </div>
              {!!summaryFees.indexerFee && (
                <div className="flex justify-between">
                  <span>Indexer fee (up to)</span>
                  <span className="text-white">{summaryFees.indexerFee} sats</span>
                </div>
              )}
              <div className="flex justify-between font-bold">
                <span>Total from your balance (up to)</span>
                <span className="text-white">{formatUnits(summaryFees.satsOut, 8)} BSV</span>
              </div>
              {plan.note && (
                <div className="flex justify-between gap-3">
                  <span>Note</span>
                  <span className="text-white text-right break-words min-w-0">{plan.note}</span>
                </div>
              )}
            </div>
            <p className="text-[11px] m-0" style={{ color: muted }}>
              Holders find it in their Airdrops inbox. Anyone already paid by this airdrop is skipped.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setConfirming(false)}
                className="flex-1 rounded-xl py-3 text-sm font-bold border-0 cursor-pointer"
                style={{ background: '#1d2026', color: muted }}
              >
                Not now
              </button>
              <button
                type="button"
                disabled={busy || !feeOk}
                onClick={() => void sendAll()}
                className="flex-1 rounded-xl py-3 text-sm font-bold border-0 cursor-pointer disabled:opacity-40"
                style={{ background: 'var(--bw-accent)', color: '#000' }}
              >
                Send airdrop
              </button>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
