/**
 * Business agents in a room (logic: ./businessAgent.ts).
 *
 *   - OrderCard: the agent's order in the chat. The customer taps Pay → the wallet's approval card
 *     (one sheet: amount, who gets it, "proposed by an AI agent") → Allow sends from THIS wallet.
 *     Nothing pays without that tap.
 *   - BusinessSheet: the host's "Set up your business agent" (paste a link → review the draft →
 *     publish) and the Orders list (refund = a normal send from the host's own wallet).
 */
import { usePayments } from '../../hooks/usePayments';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import type { RoomLook } from './roomLook';
import { APP_NAME, BIZ_AGENT_ACCOUNT_ENABLED, MARKET_ENABLED } from '../storeBuild';
import { createPortal } from 'react-dom';
import { sendBsv } from '../../utils/guardedSendBsv';
import { IN_FLIGHT_MS, heldMessage, sentKey, sentLedger } from './sentOnce';
import {
  legacyRefund,
  legacySave,
  refundRequests,
  refundResultOk,
  refundResultText,
  reservedRefund,
  resumeRefund,
  type RefundSender,
} from './bizRefund';
import { Bot, Plus, Trash2, X } from 'lucide-react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useSnackbar } from '../../hooks/useSnackbar';
import { getErrorMessage } from '../../utils/tools';
import { fetchExchangeRate } from '../../utils/wallet';
import { ApprovalCard, Chip } from '../../components/approval/ApprovalCard';
import { PayHero } from '../../components/approval/ApprovalHeroes';
import { CARD } from '../../components/approval/cardTheme';
import { celebrateSend } from '../../components/sent/sent';
import { useBackClose } from '../backStack';
import type { BchatClient } from './api';
import {
  AI_LABEL,
  ORDER_MAX_USD,
  cancelOrder,
  checkPaySpec,
  holdForPay,
  newPayAttempt,
  disableBusiness,
  draftBusiness,
  emptyProfile,
  fmtUsd,
  getBusiness,
  getOrder,
  isExpired,
  listOrders,
  looksLikeUrl,
  parsePriceInput,
  keepSurplus,
  keepsRefunds,
  orderRefundableSats,
  payRequests,
  recordPaymentWithRetry,
  releasePayHold,
  refundCancel,
  REFUND_IS_OUT,
  refundOnChain,
  refundCheck,
  REFUND_MAYBE,
  REFUND_WAITING,
  saveBusiness,
  SURPLUS_RECORDED,
  type BizProfile,
  type BizState,
  type OrderCardInfo,
  type OrderRow,
  type OrderStatus,
  type PaySpec,
  type RefundStatus,
  type SurplusStatus,
} from './businessAgent';
import { BPulse } from '../../components/BPulse';

const GOLD = '#d4af37';
const MUTED = '#8a8576';
const LINE = '#2a2618';
const PANEL = '#161410';
// Business agent account (capped, Stop): bWalletX only, a lazy chunk behind the inlined flag (STORE-AUDIT.md).
const BizAgentAccount = BIZ_AGENT_ACCOUNT_ENABLED ? lazy(() => import('../agents/business/BizAgentAccount')) : null;
const AgentRefundButton = BIZ_AGENT_ACCOUNT_ENABLED
  ? lazy(() => import('../agents/business/BizAgentAccount').then((m) => ({ default: m.AgentRefundButton })))
  : null;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sats = (n: number) => `${n.toLocaleString('en-US')} sats`;

/** The agent's label. In a game's themed room (chat/roomLook.ts) it carries the game's name and colours. */
export const AiLabel = ({ look }: { look?: Pick<RoomLook, 'name' | 'accent' | 'onAccent'> | null } = {}) => (
  <span
    className="inline-flex items-center gap-1 text-[9px] font-bold px-1.5 py-[1px] rounded"
    style={
      look
        ? { background: look.accent, color: look.onAccent, border: `1px solid ${look.accent}` }
        : { background: '#2b2410', color: GOLD, border: `1px solid ${LINE}` }
    }
  >
    <Bot size={10} /> {look ? `${look.name} · ${AI_LABEL}`.toUpperCase() : AI_LABEL.toUpperCase()}
  </span>
);

const FullSheet = ({ children }: { children: React.ReactNode }) =>
  createPortal(
    <div
      className="fixed inset-0 z-[420] flex flex-col"
      style={{
        background: CARD.bg,
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: 'env(safe-area-inset-bottom)',
      }}
    >
      {children}
    </div>,
    document.body,
  );

const STATUS: Record<OrderStatus, { word: string; color: string }> = {
  proposed: { word: 'Awaiting payment', color: GOLD },
  paid: { word: 'Paid', color: '#32D583' },
  cancelled: { word: 'Cancelled', color: MUTED },
  refunded: { word: 'Refunded', color: '#53B1FD' },
};

/** The agent's order in the room. */
export const OrderCard = ({
  info,
  status,
  client,
  ticker,
  me,
  onChanged,
}: {
  info: OrderCardInfo;
  status: OrderStatus;
  client: BchatClient;
  ticker: string;
  me: string;
  onChanged: () => void;
}) => {
  const { apiContext } = useServiceContext();
  const payOnce = usePayments(apiContext);
  const { addSnackbar } = useSnackbar();
  const [approve, setApprove] = useState<{ spec: PaySpec; paymail: string | null } | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  // A payment that went out but whose record failed: kept on this device (b-Aware 963), so it is retried, never resent.
  const payKey = sentKey('pay', ticker, info.orderId);
  const [unrecorded, setUnrecorded] = useState<string | null>(() => {
    const h = sentLedger.held(payKey);
    return h && 'txid' in h ? h.txid : null;
  });
  const mine = info.customer === me;
  const expired = status === 'proposed' && isExpired(info.expiresAt);
  const shown = expired ? { word: 'Expired', color: MUTED } : STATUS[status];

  const start = async () => {
    const held = sentLedger.held(payKey);
    if (held) {
      if ('txid' in held) setUnrecorded(held.txid);
      return setError(heldMessage(payKey, held));
    }
    setBusy('Checking…');
    setError('');
    try {
      const d = await getOrder(client, ticker, info.orderId);
      const c = checkPaySpec(d, me, info, await fetchExchangeRate('main').catch(() => 0));
      if (!c.ok) throw new Error(c.why);
      setApprove({ spec: c.spec, paymail: d.order.pay_to_paymail ?? null });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  };

  const record = async (txid: string) => {
    // 'surplus': the order was already paid, and the server kept this payment as an extra one. Recorded all the same.
    const r = await recordPaymentWithRetry(client, ticker, info.orderId, txid);
    setUnrecorded(r ? null : txid);
    if (r) {
      sentLedger.clear(payKey);
      setError('');
      setNote(r === 'surplus' ? SURPLUS_RECORDED : '');
      onChanged();
    }
    return r;
  };

  const pay = () =>
    payOnce('order', async (apiContext) => {
      if (!approve) return;
      setBusy('Sending…');
      setError('');
      try {
        // Hold the order on the server first, so another device of mine sees "on its way" and doesn't pay it again.
        const attempt = newPayAttempt();
        const hold = await holdForPay(client, ticker, info.orderId, attempt);
        if (!hold.ok) throw new Error(hold.why);
        sentLedger.begin(payKey);
        const res = await sendBsv.execute(apiContext, { requests: payRequests(approve.spec) });
        if (!res.txid) {
          sentLedger.clear(payKey); // nothing went out
          void releasePayHold(client, ticker, info.orderId, attempt);
          throw new Error(getErrorMessage(res.error) || 'Payment failed');
        }
        // Out on chain: kept until the record lands, so a second Pay never sends it again.
        sentLedger.sent(payKey, res.txid);
        setApprove(null);
        setBusy('Recording…');
        const r = await record(res.txid);
        const shownSent = celebrateSend(res.txid, {
          amount: { kind: 'token', display: fmtUsd(info.totalUsd), ticker: '' },
          recipients: [`$${info.business}`],
          title: 'Paid!',
        });
        if (!shownSent || r === 'surplus')
          addSnackbar(
            r === 'surplus'
              ? SURPLUS_RECORDED
              : r
                ? `Paid $${info.business}`
                : 'Paid. Recording the receipt failed; tap Retry.',
            r ? 'success' : 'error',
          );
      } catch (e) {
        setError(errText(e));
      } finally {
        setBusy('');
      }
    });

  const cancel = async () => {
    setBusy('Cancelling…');
    try {
      await cancelOrder(client, ticker, info.orderId);
      onChanged();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  };

  if (approve)
    return (
      <FullSheet>
        <ApprovalCard
          ours
          site={`${APP_NAME}`}
          siteSub={`Order in $${ticker}`}
          onClose={() => !busy && setApprove(null)}
          closeDisabled={!!busy}
          hero={<PayHero amount={fmtUsd(info.totalUsd)} sub={sats(approve.spec.sats)} badge="ORDER" />}
          title={
            <>
              Pay <span style={{ color: CARD.gold }}>${info.business}</span>
            </>
          }
          primary={{ label: busy || 'Allow', onClick: () => void pay(), busy: !!busy, disabled: !!busy }}
          secondary={{ label: 'Not now', onClick: () => setApprove(null), disabled: !!busy }}
          error={error || undefined}
          details={
            <div className="text-[12px] break-all" style={{ color: CARD.soft }}>
              {info.lines.map((l) => (
                <div key={l.id}>
                  {l.qty} × {l.name} — {fmtUsd(l.unitUsd * l.qty)}
                </div>
              ))}
              <div>Reference: {approve.spec.reference}</div>
            </div>
          }
        >
          <div className="flex flex-wrap gap-2">
            <Chip>{info.lines.reduce((n, l) => n + l.qty, 0)} item(s)</Chip>
            <Chip>Proposed by an AI agent</Chip>
            <Chip>Straight to the business</Chip>
            <Chip>Plus a small network fee</Chip>
          </div>
          <div className="mt-2 text-[12px] break-all" style={{ color: CARD.soft }}>
            To {approve.paymail || `$${info.business}`}, at {approve.spec.address}
          </div>
        </ApprovalCard>
      </FullSheet>
    );

  return (
    <div className="flex justify-start my-2">
      <div className="rounded-2xl p-3 max-w-[88%] w-[320px]" style={{ background: PANEL, border: `1px solid ${LINE}` }}>
        <div className="flex items-center justify-between gap-2 mb-1.5">
          <span className="text-[12px] font-semibold text-white">Order for ${info.customer}</span>
          <AiLabel />
        </div>
        {info.lines.map((l) => (
          <div key={l.id} className="flex justify-between text-[13px]" style={{ color: '#e8e2d2' }}>
            <span>
              {l.qty} × {l.name}
            </span>
            <span>{fmtUsd(l.unitUsd * l.qty)}</span>
          </div>
        ))}
        {info.note && (
          <div className="text-[11px] mt-1" style={{ color: MUTED }}>
            “{info.note}”
          </div>
        )}
        <div
          className="flex justify-between mt-2 pt-2 text-[13px] font-bold"
          style={{ borderTop: `1px solid ${LINE}` }}
        >
          <span className="text-white">Total</span>
          <span style={{ color: GOLD }}>
            {fmtUsd(info.totalUsd)}{' '}
            <span className="font-normal text-[11px]" style={{ color: MUTED }}>
              ≈ {sats(info.sats)}
            </span>
          </span>
        </div>
        <div className="text-[11px] mt-1.5" style={{ color: shown.color }}>
          {shown.word}
        </div>
        {mine && status === 'proposed' && !expired && (
          <div className="flex gap-2 mt-2">
            <button
              onClick={() => void start()}
              disabled={!!busy}
              className="flex-1 rounded-xl py-2 text-sm font-bold disabled:opacity-50"
              style={{ background: GOLD, color: '#1a1300' }}
            >
              {busy || `Pay ${fmtUsd(info.totalUsd)}`}
            </button>
            <button
              onClick={() => void cancel()}
              disabled={!!busy}
              className="rounded-xl px-3 text-sm"
              style={{ background: '#222', color: MUTED }}
            >
              Cancel
            </button>
          </div>
        )}
        {unrecorded && (
          <button onClick={() => void record(unrecorded)} className="mt-2 text-xs underline" style={{ color: GOLD }}>
            Paid on chain; retry saving the receipt
          </button>
        )}
        {note && (
          <div className="text-[11px] mt-1.5" style={{ color: MUTED }}>
            {note}
          </div>
        )}
        {error && <div className="text-[11px] mt-1.5 text-[#F97066]">{error}</div>}
      </div>
    </div>
  );
};

// ── The business sheet: setup (owner), what they sell (everyone), orders ──

const Field = ({
  label,
  value,
  onChange,
  area,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  area?: boolean;
  placeholder?: string;
}) => (
  <label className="block mt-2">
    <span className="text-[11px]" style={{ color: MUTED }}>
      {label}
    </span>
    {area ? (
      <textarea
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        rows={3}
        className="w-full mt-0.5 rounded-xl px-3 py-2 text-sm text-white outline-none"
        style={{ background: '#111', border: `1px solid ${LINE}` }}
      />
    ) : (
      <input
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="w-full mt-0.5 rounded-xl px-3 py-2 text-sm text-white outline-none"
        style={{ background: '#111', border: `1px solid ${LINE}` }}
      />
    )}
  </label>
);

const ProfileEditor = ({ p, set }: { p: BizProfile; set: (p: BizProfile) => void }) => {
  const [prices, setPrices] = useState<string[]>(() =>
    p.items.map((i) => (i.priceUsd == null ? '' : String(i.priceUsd))),
  );
  const item = (i: number, patch: Partial<BizProfile['items'][number]>) =>
    set({ ...p, items: p.items.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const faq = (i: number, patch: Partial<BizProfile['faqs'][number]>) =>
    set({ ...p, faqs: p.faqs.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  return (
    <div>
      <Field label="Business name" value={p.name} onChange={(v) => set({ ...p, name: v })} />
      <Field label="What you do" value={p.summary} onChange={(v) => set({ ...p, summary: v })} area />
      <Field label="Hours" value={p.hours} onChange={(v) => set({ ...p, hours: v })} />
      <Field
        label="Tone (how the agent should sound)"
        value={p.tone}
        onChange={(v) => set({ ...p, tone: v })}
        placeholder="Friendly, short"
      />
      <div className="flex items-center justify-between mt-4">
        <span className="text-white text-sm font-semibold">Products & services</span>
        <button
          onClick={() => {
            set({ ...p, items: [...p.items, { name: '', description: '', priceUsd: null }] });
            setPrices([...prices, '']);
          }}
          className="p-1"
          aria-label="Add item"
        >
          <Plus size={18} color={GOLD} />
        </button>
      </div>
      <div className="text-[11px]" style={{ color: MUTED }}>
        Only items with a USD price can be ordered in chat (up to ${ORDER_MAX_USD} an order).
      </div>
      {p.items.map((it, i) => (
        <div key={i} className="rounded-xl p-2 mt-2" style={{ background: '#111', border: `1px solid ${LINE}` }}>
          <div className="flex gap-2">
            <input
              value={it.name}
              placeholder="Name"
              onChange={(e) => item(i, { name: e.target.value })}
              className="flex-1 min-w-0 bg-transparent text-sm text-white outline-none"
            />
            <input
              value={prices[i] ?? ''}
              placeholder="$ price"
              inputMode="decimal"
              onChange={(e) => {
                const next = [...prices];
                next[i] = e.target.value;
                setPrices(next);
                item(i, { priceUsd: parsePriceInput(e.target.value) });
              }}
              className="w-20 bg-transparent text-sm text-right outline-none"
              style={{ color: GOLD }}
            />
            <button
              onClick={() => {
                set({ ...p, items: p.items.filter((_, j) => j !== i) });
                setPrices(prices.filter((_, j) => j !== i));
              }}
              aria-label="Remove item"
            >
              <Trash2 size={15} color={MUTED} />
            </button>
          </div>
          <input
            value={it.description}
            placeholder="Short description"
            onChange={(e) => item(i, { description: e.target.value })}
            className="w-full bg-transparent text-[12px] outline-none mt-1"
            style={{ color: MUTED }}
          />
        </div>
      ))}
      <div className="flex items-center justify-between mt-4">
        <span className="text-white text-sm font-semibold">FAQs</span>
        <button onClick={() => set({ ...p, faqs: [...p.faqs, { q: '', a: '' }] })} className="p-1" aria-label="Add FAQ">
          <Plus size={18} color={GOLD} />
        </button>
      </div>
      {p.faqs.map((f, i) => (
        <div key={i} className="rounded-xl p-2 mt-2" style={{ background: '#111', border: `1px solid ${LINE}` }}>
          <div className="flex gap-2">
            <input
              value={f.q}
              placeholder="Question"
              onChange={(e) => faq(i, { q: e.target.value })}
              className="flex-1 bg-transparent text-sm text-white outline-none"
            />
            <button onClick={() => set({ ...p, faqs: p.faqs.filter((_, j) => j !== i) })} aria-label="Remove FAQ">
              <Trash2 size={15} color={MUTED} />
            </button>
          </div>
          <input
            value={f.a}
            placeholder="Answer"
            onChange={(e) => faq(i, { a: e.target.value })}
            className="w-full bg-transparent text-[12px] outline-none mt-1"
            style={{ color: MUTED }}
          />
        </div>
      ))}
    </div>
  );
};

const REFUND_WORD: Record<RefundStatus, string> = {
  reserved: 'Starting',
  submitted: 'Sent, waiting for the network',
  confirmed: 'Done',
  unknown: 'May have gone out — checking',
  cancelled: 'Cancelled',
};
const SURPLUS_WORD: Record<SurplusStatus, string> = { open: 'Open', refunded: 'Refunded', kept: 'Kept' };
const short = (txid: string) => `${txid.slice(0, 12)}…`;

const OrdersList = ({ client, ticker, me }: { client: BchatClient; ticker: string; me: string }) => {
  const { apiContext } = useServiceContext();
  const payOnce = usePayments(apiContext);
  const { addSnackbar } = useSnackbar();
  const [orders, setOrders] = useState<OrderRow[] | null>(null);
  const [isOwner, setIsOwner] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      const r = await listOrders(client, ticker);
      setOrders(r.orders);
      setIsOwner(r.isOwner);
    } catch (e) {
      setError(errText(e));
      setOrders([]);
    }
  }, [client, ticker]);
  useEffect(() => {
    void load();
  }, [load]);

  /** A refund from the business's own wallet: an ordinary send of exactly what the server reserved. */
  const walletSend: RefundSender = async (pay) => {
    try {
      const res = await payOnce(JSON.stringify(refundRequests(pay)), (ctx) =>
        sendBsv.execute(ctx, { requests: refundRequests(pay) }),
      );
      if (!res) return { unknown: 'This refund is already being sent.' };
      return res.txid ? { sent: res.txid } : { notSent: getErrorMessage(res.error) || 'Refund failed' };
    } catch (e) {
      return { unknown: errText(e) }; // can't tell whether it was broadcast
    }
  };

  /**
   * Every refund step for one order (own wallet or agent account): an open refund is only ever resumed (saved or
   * checked), never sent again; otherwise reserve → send → report (chat/bizRefund.ts), or the old flow on an older
   * server.
   */
  const refund = async (o: OrderRow, send: RefundSender, opts: { surplusTxid?: string; ask?: boolean } = {}) => {
    const key = sentKey('refund', ticker, o.id);
    const deps = { client, ticker, send };
    const d = await getOrder(client, ticker, o.id);
    const order = d.order;
    const held = sentLedger.held(key);
    let r: Awaited<ReturnType<typeof resumeRefund>> | null = null;
    if (order.open_refund) r = await resumeRefund(deps, o.id, order.open_refund);
    else if (held && 'txid' in held) {
      // Sent before and not saved. Already on the server's record → drop the note (a retry tap never starts a new
      // refund); else save it the old way.
      const known = (order.refunds || []).find((x) => x.txid === held.txid);
      if (known) sentLedger.clear(key);
      if (known?.status === 'confirmed') r = { state: 'confirmed', txid: held.txid };
      else if (!known) r = await legacySave(deps, o.id, held.txid);
    } else if (held) throw new Error(heldMessage(key, held));
    if (!r) {
      const c = refundCheck(d, me, opts.surplusTxid);
      if (!c.ok) throw new Error(c.why);
      if (
        opts.ask &&
        !window.confirm(
          `Refund ${sats(c.sats)}${opts.surplusTxid ? ' (extra payment)' : ''} to $${o.customer_handle} from your wallet?`,
        )
      )
        return;
      r = keepsRefunds(order) ? await reservedRefund(deps, order, c.sats, opts.surplusTxid) : null;
      if (!r) {
        // An older server: today's one-step refund.
        if (!c.legacy) throw new Error('This order cannot be refunded here');
        r = await legacyRefund(deps, o.id, c.legacy);
      }
    }
    addSnackbar(refundResultText(r, o.customer_handle), refundResultOk(r) ? 'success' : 'error');
  };

  const run = async (id: string, fn: () => Promise<void>) => {
    setBusy(id);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
      await load();
    }
  };

  if (!orders)
    return (
      <div className="text-xs py-6 text-center" style={{ color: MUTED }}>
        Loading orders…
      </div>
    );
  if (!orders.length)
    return (
      <div className="text-xs py-6 text-center" style={{ color: MUTED }}>
        No orders yet.
      </div>
    );
  return (
    <div className="flex flex-col gap-2">
      {orders.map((o) => {
        const st =
          o.status === 'proposed' && isExpired(o.expires_at) ? { word: 'Expired', color: MUTED } : STATUS[o.status];
        const records = keepsRefunds(o);
        const open = o.open_refund ?? null;
        const held = sentLedger.held(sentKey('refund', ticker, o.id));
        const heldTxid = held && 'txid' in held ? held.txid : null;
        // The order's own refund: only while something is left to refund and no refund is open.
        const canRefund =
          isOwner &&
          !open &&
          (!!heldTxid || (!!o.refund_to && (records ? orderRefundableSats(o) > 0 : o.status === 'paid')));
        // An open refund with no txid anywhere, quiet for a while: the owner may cancel it once Activity shows
        // nothing went out (else it would block refunds on this order for good).
        const stale =
          !!open &&
          !open.txid &&
          !heldTxid &&
          !held &&
          Date.now() - Date.parse(open.updated_at || open.created_at || '') > IN_FLIGHT_MS;
        return (
          <div
            key={o.id}
            className="rounded-2xl p-3 text-[13px]"
            style={{ background: PANEL, border: `1px solid ${LINE}` }}
          >
            <div className="flex justify-between">
              <span className="text-white font-semibold">
                {isOwner ? `$${o.customer_handle}` : `$${o.business_handle}`}
              </span>
              <span style={{ color: GOLD }}>{fmtUsd(Number(o.total_usd))}</span>
            </div>
            <div className="text-[11px]" style={{ color: MUTED }}>
              {new Date(o.created_at).toLocaleString()} · {sats(Number(o.sats))}
            </div>
            <div className="text-[11px] mt-1" style={{ color: st.color }}>
              {st.word}
            </div>
            {o.paid_txid && (
              <a
                href={`https://whatsonchain.com/tx/${o.paid_txid}`}
                target="_blank"
                rel="noreferrer"
                className="text-[11px] underline break-all"
                style={{ color: MUTED }}
              >
                Receipt {o.paid_txid.slice(0, 16)}…
              </a>
            )}
            {!records && o.refund_txid && (
              <div className="text-[11px] break-all" style={{ color: MUTED }}>
                Refund {o.refund_txid.slice(0, 16)}…
              </div>
            )}
            {(o.surplus || []).map((s) => (
              <div key={s.txid} className="mt-1.5 text-[11px]" style={{ color: MUTED }}>
                <div className="flex justify-between gap-2">
                  <span>Extra payment {sats(Number(s.sats))}</span>
                  <span style={{ color: s.status === 'open' ? GOLD : MUTED }}>
                    {SURPLUS_WORD[s.status] ?? s.status}
                  </span>
                </div>
                {isOwner && s.status === 'open' && !open && (
                  <div className="flex gap-2 mt-1">
                    <button
                      onClick={() =>
                        void run(`${o.id}:${s.txid}`, () => refund(o, walletSend, { surplusTxid: s.txid, ask: true }))
                      }
                      disabled={!!busy}
                      className="rounded-xl px-3 py-1 text-xs font-semibold disabled:opacity-50"
                      style={{ border: `1px solid ${GOLD}`, color: GOLD }}
                    >
                      {busy === `${o.id}:${s.txid}` ? 'Refunding…' : 'Refund extra payment'}
                    </button>
                    <button
                      onClick={() =>
                        void run(`${o.id}:${s.txid}`, async () => {
                          await keepSurplus(client, ticker, o.id, s.txid);
                        })
                      }
                      disabled={!!busy}
                      className="rounded-xl px-3 py-1 text-xs disabled:opacity-50"
                      style={{ border: `1px solid ${LINE}`, color: MUTED }}
                    >
                      Keep
                    </button>
                  </div>
                )}
              </div>
            ))}
            {(o.refunds || []).map((x) => (
              <div key={x.id} className="mt-1 flex justify-between gap-2 text-[11px]" style={{ color: MUTED }}>
                <span>
                  Refund {sats(Number(x.sats))}
                  {x.surplus_txid ? ' (extra payment)' : ''}
                  {x.txid ? ` · ${short(x.txid)}` : ''}
                </span>
                <span style={{ color: x.status === 'confirmed' ? '#53B1FD' : x.status === 'cancelled' ? MUTED : GOLD }}>
                  {REFUND_WORD[x.status] ?? x.status}
                </span>
              </div>
            ))}
            {isOwner && open && (
              <div className="mt-2">
                <div className="text-[11px]" style={{ color: GOLD }}>
                  {open.status === 'unknown'
                    ? REFUND_MAYBE
                    : open.status === 'submitted'
                      ? REFUND_WAITING
                      : heldTxid
                        ? 'Refund sent; not saved yet'
                        : 'A refund for this order is in progress'}
                </div>
                {(open.txid || heldTxid) && (
                  <button
                    onClick={() => void run(o.id, () => refund(o, walletSend))}
                    disabled={!!busy}
                    className="mt-1 rounded-xl px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
                    style={{ border: `1px solid ${GOLD}`, color: GOLD }}
                  >
                    {busy === o.id ? 'Checking…' : open.status === 'reserved' ? 'Retry saving it' : 'Check again'}
                  </button>
                )}
                {stale && (
                  <button
                    onClick={() => {
                      if (
                        window.confirm(
                          `Only cancel if your Activity shows no refund to $${o.customer_handle}. Cancel this refund?`,
                        )
                      )
                        void run(o.id, async () => {
                          // Activity can be behind: a refund the network already has is never cancelled.
                          const out = await refundOnChain(o.refund_to, open);
                          if (out) throw new Error(REFUND_IS_OUT(out));
                          await refundCancel(client, ticker, o.id, open.id);
                        });
                    }}
                    disabled={!!busy}
                    className="mt-1 block text-xs underline disabled:opacity-50"
                    style={{ color: MUTED }}
                  >
                    Nothing went out? Cancel this refund
                  </button>
                )}
              </div>
            )}
            {canRefund && (
              <button
                onClick={() => void run(o.id, () => refund(o, walletSend, { ask: true }))}
                disabled={!!busy}
                className="mt-2 rounded-xl px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
                style={{ border: `1px solid ${GOLD}`, color: GOLD }}
              >
                {busy === o.id ? 'Refunding…' : heldTxid ? 'Refund sent: retry saving it' : 'Refund from my wallet'}
              </button>
            )}
            {AgentRefundButton && canRefund && !heldTxid && (
              <Suspense fallback={null}>
                <AgentRefundButton
                  ticker={ticker}
                  label={`Refund $${o.customer_handle}`}
                  disabled={!!busy}
                  onRefund={(send) => run(o.id, () => refund(o, send))}
                />
              </Suspense>
            )}
          </div>
        );
      })}
      {error && <div className="text-xs text-[#F97066]">{error}</div>}
    </div>
  );
};

export const BusinessSheet = ({
  client,
  ticker,
  me,
  onClose,
}: {
  client: BchatClient;
  ticker: string;
  me: string;
  onClose: () => void;
}) => {
  useBackClose(true, onClose);
  const { addSnackbar } = useSnackbar();
  const [state, setState] = useState<BizState | null>(null);
  const [tab, setTab] = useState<'about' | 'setup' | 'orders' | 'agent'>('about');
  const [url, setUrl] = useState('');
  const [draft, setDraft] = useState<BizProfile | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const s = await getBusiness(client, ticker);
      setState(s);
      if (s.canEdit) {
        setDraft(s.config?.draft ?? s.config?.profile ?? null);
        setUrl(s.config?.draft?.sourceUrl || s.config?.profile?.sourceUrl || '');
        if (!s.agent) setTab('setup');
      }
    } catch (e) {
      setError(errText(e));
    }
  }, [client, ticker]);
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  };

  const canEdit = !!state?.canEdit;
  const agent = state?.agent;
  const cfg = state?.config;

  return createPortal(
    <div className="fixed inset-0 z-[150] flex items-end" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div
        className="w-full rounded-t-3xl px-5 pt-4 max-h-[88vh] overflow-y-auto"
        style={{
          background: '#0e0e0e',
          borderTop: `1px solid ${LINE}`,
          paddingBottom: 'calc(env(safe-area-inset-bottom) + 20px)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-3">
          <span className="text-white font-semibold flex items-center gap-2">
            {agent?.name || 'Business'} <AiLabel />
          </span>
          <button onClick={onClose} aria-label="Close" className="p-1">
            <X size={20} color={MUTED} />
          </button>
        </div>
        <div className="flex gap-2 mb-3">
          {(
            [
              'about',
              ...(canEdit ? ['setup'] : []),
              'orders',
              ...(canEdit && BizAgentAccount ? ['agent'] : []),
            ] as const
          ).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t as typeof tab)}
              className="px-3 py-1 rounded-full text-xs font-semibold"
              style={tab === t ? { background: GOLD, color: '#1a1300' } : { border: `1px solid ${LINE}`, color: MUTED }}
            >
              {t === 'about'
                ? MARKET_ENABLED
                  ? 'What they sell'
                  : 'What they offer'
                : t === 'setup'
                  ? 'Set up'
                  : t === 'agent'
                    ? 'Agent account'
                    : canEdit
                      ? 'Orders'
                      : 'My orders'}
            </button>
          ))}
        </div>

        {!state && !error && (
          <div className="flex justify-center py-6">
            <BPulse size={16} />
          </div>
        )}

        {state &&
          tab === 'about' &&
          (agent ? (
            <div className="text-[13px]" style={{ color: '#e8e2d2' }}>
              <p>{agent.summary}</p>
              {agent.hours && (
                <p className="mt-1 text-[12px]" style={{ color: MUTED }}>
                  Hours: {agent.hours}
                </p>
              )}
              {agent.items.map((i) => (
                <div key={i.id} className="flex justify-between mt-2">
                  <span>{i.name}</span>
                  <span style={{ color: GOLD }}>{i.priceUsd != null ? fmtUsd(i.priceUsd) : '—'}</span>
                </div>
              ))}
              <p className="text-[11px] mt-3" style={{ color: MUTED }}>
                Ask ${agent.handle} in the chat to order. It is an AI agent: it proposes, your wallet asks before
                anything is paid.
              </p>
            </div>
          ) : (
            <div className="text-xs py-4" style={{ color: MUTED }}>
              {canEdit
                ? 'No business agent yet. Open Set up to make one from your website.'
                : 'This room has no business agent.'}
            </div>
          ))}

        {state && tab === 'agent' && canEdit && BizAgentAccount && (
          <Suspense fallback={null}>
            <BizAgentAccount ticker={ticker} />
          </Suspense>
        )}

        {state && tab === 'setup' && canEdit && (
          <div>
            <div className="text-[13px] text-white font-semibold">Set up your business agent</div>
            <div className="text-[11px] mb-2" style={{ color: MUTED }}>
              Paste your website. We read it once and draft what your agent knows; you check it before it goes live.
            </div>
            <div className="flex gap-2">
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="yourbusiness.com"
                inputMode="url"
                className="flex-1 min-w-0 rounded-xl px-3 py-2 text-sm text-white outline-none"
                style={{ background: '#111', border: `1px solid ${LINE}` }}
              />
              <button
                disabled={!!busy || !looksLikeUrl(url)}
                onClick={() => void run('Reading…', async () => setDraft(await draftBusiness(client, ticker, url)))}
                className="rounded-xl px-3 text-sm font-bold disabled:opacity-50"
                style={{ background: GOLD, color: '#1a1300' }}
              >
                {busy === 'Reading…' ? busy : 'Draft'}
              </button>
            </div>
            {!draft && (
              <button
                onClick={() => setDraft(emptyProfile())}
                className="mt-2 text-xs underline"
                style={{ color: MUTED }}
              >
                Or write it by hand
              </button>
            )}
            <div
              className="rounded-xl p-2 mt-3 text-[11px]"
              style={{ background: '#111', color: cfg?.payments.ready ? '#32D583' : '#F5C542' }}
            >
              {cfg?.payments.ready
                ? `Payments go straight to ${cfg.payments.paymail} (your ${APP_NAME}). No one else can change that.`
                : `Payments are not set up: open ${APP_NAME} signed in to this account so your receive address is registered. Until then the agent answers but cannot take orders.`}
            </div>
            {draft && (
              <>
                <ProfileEditor key={draft.sourceUrl + draft.items.length} p={draft} set={setDraft} />
                <div className="flex gap-2 mt-4">
                  <button
                    disabled={!!busy}
                    onClick={() =>
                      void run('Saving…', async () => {
                        await saveBusiness(client, ticker, draft, false);
                        addSnackbar('Draft saved', 'success');
                      })
                    }
                    className="flex-1 rounded-2xl py-3 font-bold text-white disabled:opacity-50"
                    style={{ background: PANEL }}
                  >
                    Save draft
                  </button>
                  <button
                    disabled={!!busy}
                    onClick={() =>
                      void run('Publishing…', async () => {
                        await saveBusiness(client, ticker, draft, true);
                        addSnackbar('Your business agent is live', 'success');
                        await load();
                        setTab('about');
                      })
                    }
                    className="flex-1 rounded-2xl py-3 font-bold disabled:opacity-50"
                    style={{ background: GOLD, color: '#1a1300' }}
                  >
                    {busy === 'Publishing…' ? busy : 'Publish'}
                  </button>
                </div>
                {cfg?.enabled && (
                  <button
                    disabled={!!busy}
                    onClick={() =>
                      void run('Turning off…', async () => {
                        await disableBusiness(client, ticker);
                        await load();
                      })
                    }
                    className="w-full mt-2 text-xs underline"
                    style={{ color: MUTED }}
                  >
                    Turn the agent off
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {state && tab === 'orders' && <OrdersList client={client} ticker={ticker} me={me} />}
        {error && <div className="text-xs mt-2 text-[#F97066]">{error}</div>}
      </div>
    </div>,
    document.body,
  );
};
