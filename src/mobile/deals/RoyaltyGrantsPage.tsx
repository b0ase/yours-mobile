import { usePayments } from '../../hooks/usePayments';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, Copy, KeyRound, Lock } from 'lucide-react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { getErrorMessage } from '../../utils/tools';
import {
  grantRef,
  parseGrantCard,
  verifyGrantCard,
  ROYALTY_CAP,
  type GrantCard,
  type VerifiedGrant,
} from './royaltyGrant';
import {
  clearInterruptedGrant,
  grantDeskRole,
  grantOverlayFee,
  loadGrantLedger,
  sendRoyaltyGrant,
  signGrantCard,
  type GrantResult,
} from './royaltyGrantApi';
import type { OverlayFee } from '../wallet/send/tokenFee';

const muted = '#98A2B3';
const card = { background: 'var(--bw-surface)', border: '1px solid #2b2f36' };
const input =
  'w-full min-w-0 rounded-lg bg-[#101114] border border-[#2b2f36] px-3 py-2 text-sm text-white outline-none';
const btn = 'rounded-xl py-3 text-sm font-bold border-0 cursor-pointer disabled:opacity-40';
const short = (a: string) => (a.length > 18 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a);
const n = (s: string | bigint) => BigInt(s).toLocaleString('en-GB');
const copy = (t: string) => navigator.clipboard?.writeText(t).catch(() => undefined);

/**
 * $SCAMMERS Royalty Token grants (Cartel Licence 2.1). bWalletX only (ROYALTY_GRANTS_ENABLED), and only for two
 * accounts; everyone else sees a short note. Design: docs/deals/ROYALTY-GRANT-TOOL.md.
 *
 * - bcorp@: "Company keys". Fill in one signed Licence's facts, one sheet, and the wallet signs a grant card (the
 *   lock keys for this grant). Moves nothing. Copy the card to scammers@.
 * - scammers@: "Grant". Paste the card, it's checked against bcorp@'s key and the 50,000,000 cap, then ONE approval
 *   sheet shows the amount, the person and the lock, and one transaction sends the tokens into it. Copy the register
 *   entry for bit-sign.
 */
export default function RoyaltyGrantsPage() {
  const navigate = useNavigate();
  const { chromeStorageService } = useServiceContext();
  const acct = chromeStorageService.getCurrentAccountObject().account;
  const role = grantDeskRole(acct?.pubKeys?.identityPubKey);

  return (
    <div className="flex flex-col min-h-full" style={{ background: 'var(--bw-bg)' }}>
      <div className="flex items-center gap-3 px-4 py-3">
        <button
          type="button"
          onClick={() => navigate(-1)}
          className="bg-transparent border-0 p-1 cursor-pointer text-white"
        >
          <ArrowLeft size={20} />
        </button>
        <Lock size={18} style={{ color: 'var(--bw-accent)' }} />
        <h2 className="text-base font-bold m-0 text-white">Royalty grants</h2>
      </div>
      <div className="flex flex-col gap-3 px-4 pb-10">
        {role === 'bcorp' ? (
          <CompanyKeys />
        ) : role === 'scammers' ? (
          <Grant account={acct?.addresses?.identityAddress ?? 'default'} />
        ) : (
          <div className="rounded-2xl p-4 text-sm" style={{ ...card, color: muted }}>
            This is bCorp's tool for $SCAMMERS Royalty Tokens. Open it on bcorp@ (company keys) or scammers@ (grants).
          </div>
        )}
      </div>
    </div>
  );
}

function Sheet({ children }: { children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-[410] flex items-end justify-center" style={{ background: 'rgba(0,0,0,0.7)' }}>
      <div
        className="w-full max-w-md flex flex-col gap-3 rounded-t-3xl p-5"
        style={{ background: 'var(--bw-surface)', borderTop: '1px solid #2b2f36' }}
      >
        {children}
      </div>
    </div>
  );
}

const Row = ({ k, v }: { k: string; v: React.ReactNode }) => (
  <div className="flex justify-between gap-3 text-xs" style={{ color: muted }}>
    <span>{k}</span>
    <span className="text-white text-right break-all min-w-0">{v}</span>
  </div>
);

// ── bcorp@: company keys ─────────────────────────────────────────────────────

function CompanyKeys() {
  const { apiContext } = useServiceContext();
  const [f, setF] = useState({
    docId: '',
    licenceHash: '',
    memberHandle: '',
    memberKey: '',
    tokens: '',
    groupTotal: '0',
    seq: '1',
    test: true,
    beaconKey: '',
  });
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [out, setOut] = useState<GrantCard | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const req = {
    docId: f.docId.trim(),
    licenceHash: f.licenceHash.trim(),
    memberHandle: f.memberHandle.trim(),
    memberKey: f.memberKey.trim(),
    tokens: f.tokens.trim(),
    seq: Number(f.seq) || 0,
    groupTotal: f.groupTotal.trim() || '0',
    test: f.test,
    beaconKey: f.beaconKey.trim() || null,
  };
  const ref = useMemo(() => {
    try {
      return grantRef(req.docId, req.seq);
    } catch {
      return '';
    }
  }, [req.docId, req.seq]);

  const sign = async () => {
    setBusy(true);
    setMsg('');
    try {
      setOut(await signGrantCard(apiContext.wallet, req));
      setConfirming(false);
    } catch (e) {
      setMsg(getErrorMessage(e));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  if (out)
    return (
      <div className="flex flex-col gap-3 rounded-2xl p-4" style={card}>
        <p className="text-sm text-white m-0">
          Grant card signed for ${out.memberHandle}: {n(out.tokens)} $SCAMMERS{out.test ? ' (TEST)' : ''}.
        </p>
        <p className="text-xs m-0" style={{ color: muted }}>
          Copy it and paste it into Royalty grants on scammers@. It holds public keys and a signature only.
        </p>
        <textarea readOnly className={`${input} font-mono text-[10px]`} rows={8} value={JSON.stringify(out)} />
        <button
          type="button"
          className={btn}
          style={{ background: 'var(--bw-accent)', color: '#000' }}
          onClick={() => void copy(JSON.stringify(out))}
        >
          <Copy size={14} className="inline mr-1" /> Copy grant card
        </button>
        <button
          type="button"
          className={btn}
          style={{ background: '#1d2026', color: muted }}
          onClick={() => setOut(null)}
        >
          Another
        </button>
      </div>
    );

  return (
    <div className="flex flex-col gap-2 rounded-2xl p-4" style={card}>
      <p className="text-sm text-white m-0 flex items-center gap-2">
        <KeyRound size={16} /> Company keys for one signed Licence
      </p>
      <p className="text-xs m-0" style={{ color: muted }}>
        From the sealed Cartel Licence and the royalty register. Signing moves nothing.
      </p>
      <input className={input} placeholder="Licence document id" value={f.docId} onChange={set('docId')} />
      <input
        className={input}
        placeholder="Licence hash (seal docHash, 64 hex)"
        value={f.licenceHash}
        onChange={set('licenceHash')}
      />
      <input className={input} placeholder="Member $handle" value={f.memberHandle} onChange={set('memberHandle')} />
      <input
        className={input}
        placeholder="Member identity key (from their signature)"
        value={f.memberKey}
        onChange={set('memberKey')}
      />
      <input
        className={input}
        placeholder="Royalty Tokens"
        inputMode="numeric"
        value={f.tokens}
        onChange={set('tokens')}
      />
      <label className="text-xs" style={{ color: muted }}>
        Already held by them and connected persons (register, Royalty + Qualifying)
        <input className={input} inputMode="numeric" value={f.groupTotal} onChange={set('groupTotal')} />
      </label>
      <label className="text-xs" style={{ color: muted }}>
        Lock number (1 = first grant; +1 for a re-issue or key rotation)
        <input className={input} inputMode="numeric" value={f.seq} onChange={set('seq')} />
      </label>
      <input
        className={input}
        placeholder="Member beacon key (optional)"
        value={f.beaconKey}
        onChange={set('beaconKey')}
      />
      <label className="flex items-center gap-2 text-xs text-white">
        <input type="checkbox" checked={f.test} onChange={(e) => setF({ ...f, test: e.target.checked })} />
        Test grant (at most 10 tokens; marked test on the register)
      </label>
      {msg && (
        <p className="text-xs m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
          {msg}
        </p>
      )}
      <button
        type="button"
        disabled={!ref || !req.tokens || !req.memberKey || !req.licenceHash}
        className={btn}
        style={{ background: 'var(--bw-accent)', color: '#000' }}
        onClick={() => setConfirming(true)}
      >
        Review
      </button>
      {confirming && (
        <Sheet>
          <div className="flex flex-col items-center gap-1 rounded-2xl py-5" style={{ background: '#101114' }}>
            <KeyRound size={28} style={{ color: 'var(--bw-accent)' }} />
            <p className="text-lg font-bold text-white m-0">Sign company keys</p>
            <p className="text-sm m-0" style={{ color: muted }}>
              for ${req.memberHandle.replace(/^\$/, '')}: {req.tokens ? n(req.tokens) : '?'} $SCAMMERS
              {req.test ? ' (TEST)' : ''}
            </p>
          </div>
          <Row k="Lock" v="2-of-2: member + bcorp@ (successor $boase)" />
          <Row k="Ref" v={ref} />
          <Row k="Licence hash" v={short(req.licenceHash)} />
          <Row
            k="Their total after"
            v={(() => {
              try {
                return `${n(BigInt(req.groupTotal) + BigInt(req.tokens))} of ${n(ROYALTY_CAP)}`;
              } catch {
                return '?';
              }
            })()}
          />
          <p className="text-[11px] m-0" style={{ color: muted }}>
            bcorp@ signs the lock keys for this grant. Nothing is sent. scammers@ sends the tokens.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              className={`flex-1 ${btn}`}
              style={{ background: '#1d2026', color: muted }}
              onClick={() => setConfirming(false)}
            >
              Not now
            </button>
            <button
              type="button"
              disabled={busy}
              className={`flex-1 ${btn}`}
              style={{ background: 'var(--bw-accent)', color: '#000' }}
              onClick={() => void sign()}
            >
              Sign
            </button>
          </div>
        </Sheet>
      )}
    </div>
  );
}

// ── scammers@: grant ─────────────────────────────────────────────────────────

function Grant({ account }: { account: string }) {
  const { apiContext } = useServiceContext();
  const payOnce = usePayments(apiContext);
  const [text, setText] = useState('');
  const [v, setV] = useState<VerifiedGrant | null>(null);
  const [fee, setFee] = useState<{ ok: OverlayFee | null } | { error: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [done, setDone] = useState<GrantResult | null>(null);

  useEffect(() => {
    if (!v) return;
    setFee(null);
    grantOverlayFee(apiContext)
      .then((ok) => setFee({ ok }))
      .catch((e) => setFee({ error: getErrorMessage(e) }));
  }, [v, apiContext]);

  const check = async () => {
    setMsg('');
    setV(null);
    try {
      setV(await verifyGrantCard(parseGrantCard(text)));
    } catch (e) {
      setMsg(getErrorMessage(e));
    }
  };
  const prior = v ? loadGrantLedger(account)[v.card.ref] : undefined;
  const feeOk = fee && 'ok' in fee ? fee.ok : undefined;

  const send = () =>
    payOnce('grant', async (apiContext) => {
      if (!v || feeOk === undefined) return;
      setConfirming(false);
      setBusy(true);
      setMsg('');
      try {
        setDone(await sendRoyaltyGrant(apiContext, account, v, feeOk));
      } catch (e) {
        setMsg(getErrorMessage(e));
      } finally {
        setBusy(false);
      }
    });

  if (done)
    return (
      <div className="flex flex-col gap-3 rounded-2xl p-4" style={card}>
        <p className="text-sm text-white m-0">
          Granted {n(done.entry.tokens)} $SCAMMERS to ${done.entry.member_handle}
          {done.entry.test ? ' (TEST)' : ''}.
        </p>
        <Row k="Lock outpoint" v={done.outpoint} />
        <p className="text-xs m-0" style={{ color: muted }}>
          Record it on the royalty register within 5 working days (Holder Terms 7.3A): copy the entry for bit-sign.
        </p>
        <button
          type="button"
          className={btn}
          style={{ background: 'var(--bw-accent)', color: '#000' }}
          onClick={() => void copy(JSON.stringify(done.entry))}
        >
          <Copy size={14} className="inline mr-1" /> Copy register entry
        </button>
      </div>
    );

  return (
    <div className="flex flex-col gap-2 rounded-2xl p-4" style={card}>
      <p className="text-sm text-white m-0">Grant Royalty Tokens from a grant card</p>
      <p className="text-xs m-0" style={{ color: muted }}>
        Paste the card bcorp@ signed for one Licence. Do a TEST card (1 token) first.
      </p>
      <textarea
        className={`${input} font-mono text-[10px]`}
        rows={6}
        value={text}
        onChange={(e) => (setText(e.target.value), setV(null))}
      />
      <button
        type="button"
        disabled={!text.trim()}
        className={btn}
        style={{ background: '#1d2026', color: '#fff' }}
        onClick={() => void check()}
      >
        Check card
      </button>
      {v && (
        <div className="flex flex-col gap-1 rounded-xl p-3" style={{ background: '#101114' }}>
          <Row k="Person" v={`$${v.card.memberHandle}`} />
          <Row k="Royalty Tokens" v={`${n(v.card.tokens)}${v.card.test ? ' (TEST)' : ''}`} />
          <Row k="Their total after" v={`${n(v.groupAfter)} of ${n(ROYALTY_CAP)}`} />
          <Row k="Ref" v={v.card.ref} />
          <Row k="Signed by" v="bcorp@ ✓" />
        </div>
      )}
      {prior && (
        <div className="flex flex-col gap-2 rounded-xl p-3" style={{ background: '#2a1414' }}>
          <p className="text-xs m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
            {prior.txid
              ? `Already granted on this device (${short(prior.txid)}).`
              : 'This grant was interrupted and may have been sent. Check History first.'}
          </p>
          {!prior.txid && (
            <button
              type="button"
              className="self-start rounded-lg px-3 py-1.5 text-xs font-bold border-0 cursor-pointer"
              style={{ background: '#3a1f1f', color: 'var(--bw-lt-danger, #FDA29B)' }}
              onClick={() => (clearInterruptedGrant(account, v!.card.ref), setV({ ...v! }))}
            >
              It was not sent, let me retry
            </button>
          )}
        </div>
      )}
      {fee && 'error' in fee && (
        <p className="text-xs m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
          {fee.error}
        </p>
      )}
      {msg && (
        <p className="text-xs m-0" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
          {msg}
        </p>
      )}
      <button
        type="button"
        disabled={!v || !!prior || feeOk === undefined || busy}
        className={btn}
        style={{ background: 'var(--bw-accent)', color: '#000' }}
        onClick={() => setConfirming(true)}
      >
        {busy ? 'Sending…' : 'Review grant'}
      </button>
      {confirming && v && feeOk !== undefined && (
        <Sheet>
          <div className="flex flex-col items-center gap-1 rounded-2xl py-5" style={{ background: '#101114' }}>
            <Lock size={28} style={{ color: 'var(--bw-accent)' }} />
            <p className="text-2xl font-bold text-white m-0">
              {n(v.card.tokens)} $SCAMMERS{v.card.test ? ' (TEST)' : ''}
            </p>
            <p className="text-sm m-0" style={{ color: muted }}>
              to ${v.card.memberHandle}, locked
            </p>
          </div>
          <Row k="Lock" v={`2-of-2: $${v.card.memberHandle} + bCorp (successor $boase)`} />
          <Row k="Member key" v={short(v.card.holderKey)} />
          <Row k="bCorp key" v={short(v.card.companyLockKey)} />
          <Row k="Licence" v={short(v.card.licenceHash)} />
          <Row k="Network fee" v="a few sats" />
          {feeOk && <Row k="Indexer fee (up to)" v={`${feeOk.sats} sats`} />}
          <p className="text-[11px] m-0" style={{ color: muted }}>
            Given under the Cartel Licence, never sold. They can only move with the member and bCorp both signing.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              className={`flex-1 ${btn}`}
              style={{ background: '#1d2026', color: muted }}
              onClick={() => setConfirming(false)}
            >
              Not now
            </button>
            <button
              type="button"
              disabled={busy}
              className={`flex-1 ${btn}`}
              style={{ background: 'var(--bw-accent)', color: '#000' }}
              onClick={() => void send()}
            >
              Grant
            </button>
          </div>
        </Sheet>
      )}
    </div>
  );
}
