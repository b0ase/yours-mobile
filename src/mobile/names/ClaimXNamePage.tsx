import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useServiceContext } from '../../hooks/useServiceContext';
import { setPaymail } from './accountName';
import { BWALLET_PAYMAIL_DOMAIN } from './config';
import { addPaymail, claimPaymail, fetchXHold, lookupPaymailState, paymailAvailableRaw } from './paymail';
import { claimAliasFromPath, claimView, startXClaim, takeXClaimResult, type XHoldStatus } from './xClaim';

/**
 * /claim/<alias> (router /m/claim/<alias>): claim a name reserved for an X account (names/xClaim.ts,
 * site/lib/xHolds.js). Only the reserved X account, signed in with "Continue with X" on this wallet, gets it.
 * A wallet that already has a name gets it as an extra name (its main name stays); a wallet with none, as its name.
 */
const f = (u: string, i?: RequestInit) => fetch(u, i);
const ACCENT = 'var(--bw-accent, #FFD24D)';

const Shell = ({ children }: { children: React.ReactNode }) => (
  <div className="flex flex-col items-center px-4 py-10" style={{ minHeight: '100%' }}>
    <div
      className="w-full max-w-md rounded-2xl p-6 flex flex-col gap-4"
      style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.1)', color: '#fff' }}
    >
      {children}
    </div>
  </div>
);

const Button = ({ onClick, disabled, children }: { onClick: () => void; disabled?: boolean; children: string }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="w-full rounded-xl py-3 font-semibold"
    style={{ background: ACCENT, color: '#000', opacity: disabled ? 0.5 : 1 }}
  >
    {children}
  </button>
);

export default function ClaimXNamePage() {
  const { alias: raw = '' } = useParams();
  const alias = claimAliasFromPath(`/claim/${raw}`) ?? '';
  const { apiContext, chromeStorageService } = useServiceContext();
  const identityAddress = chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress ?? '';
  const paymail = `${alias}@${BWALLET_PAYMAIL_DOMAIN}`;
  const [key, setKey] = useState('');
  const [hold, setHold] = useState<XHoldStatus | null | undefined>(undefined);
  const [avail, setAvail] = useState<{ status?: string; available?: boolean } | null>(null);
  // Back from X: the attestation (or why not), kept by takeXClaimReturn at start-up. Read once.
  const [ret] = useState(() => (alias ? takeXClaimResult(alias) : null));
  const [msg, setMsg] = useState(ret && 'error' in ret ? ret.error : '');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const tried = useRef(false);

  const load = useCallback(async () => {
    if (!alias) return setHold(null);
    const { publicKey } = await apiContext.wallet.getPublicKey({ identityKey: true });
    setKey(publicKey);
    const [h, a] = await Promise.all([fetchXHold(f, alias), paymailAvailableRaw(f, alias, publicKey)]);
    setHold(h);
    setAvail(a);
  }, [alias, apiContext.wallet]);
  useEffect(() => {
    void load().catch(() => setHold(null));
  }, [load]);

  const claim = useCallback(
    async (xAttestation?: string) => {
      setBusy(true);
      setMsg('');
      try {
        // A wallet with a name keeps it as its main name and adds this one; a wallet with none takes it as its name.
        const mine = await lookupPaymailState(f, key);
        if (mine.state === 'unknown') throw new Error('Couldn’t reach the names server. Try again.');
        if (mine.state === 'name') await addPaymail(f, apiContext.wallet, alias, {}, { xAttestation });
        else setPaymail(identityAddress, await claimPaymail(f, apiContext.wallet, alias, { xAttestation }));
        setDone(true);
      } catch (e) {
        setMsg(e instanceof Error ? e.message : 'Claim failed');
      } finally {
        setBusy(false);
      }
    },
    [alias, apiContext.wallet, identityAddress, key],
  );

  const view = hold === undefined ? null : claimView(hold, avail);
  // Back from X with an attestation: claim at once (the server checks it is the reserved X account and this wallet).
  useEffect(() => {
    if (tried.current || !key || !view || !ret || !('attestation' in ret)) return;
    if (view.kind !== 'sign-in' && view.kind !== 'ready') return;
    tried.current = true;
    void claim(ret.attestation);
  }, [claim, key, ret, view]);

  if (!alias)
    return (
      <Shell>
        <p>That isn’t a name link.</p>
      </Shell>
    );
  if (done || view?.kind === 'mine')
    return (
      <Shell>
        <h1 className="text-xl font-semibold">{paymail} is yours</h1>
        <p className="opacity-80">People can pay it from any paymail wallet.</p>
        <Link to="/m/my-names" style={{ color: ACCENT }}>
          See your names
        </Link>
      </Shell>
    );
  const at = view && 'xHandle' in view && view.xHandle ? `@${view.xHandle}` : 'its X owner';
  return (
    <Shell>
      <h1 className="text-xl font-semibold break-all">{paymail}</h1>
      {!view && <p className="opacity-70">Checking…</p>}
      {view?.kind === 'not-reserved' && (
        <p className="opacity-80">
          This name isn’t reserved for anyone.{' '}
          <Link to={`/m/names?q=${alias}`} style={{ color: ACCENT }}>
            Get it on Names
          </Link>
          .
        </p>
      )}
      {view?.kind === 'taken' && <p className="opacity-80">This name has already been claimed.</p>}
      {view?.kind === 'sign-in' && (
        <>
          <p className="opacity-80">
            Reserved for {at} on X. Only that X account can claim it, free. Sign in with X on this wallet to claim it.
          </p>
          <Button onClick={() => startXClaim(alias)} disabled={busy}>
            {busy ? 'Claiming…' : 'Continue with X'}
          </Button>
        </>
      )}
      {view?.kind === 'ready' && (
        <>
          <p className="opacity-80">Reserved for you ({at} on X). Free to claim.</p>
          <Button onClick={() => void claim(ret && 'attestation' in ret ? ret.attestation : undefined)} disabled={busy}>
            {busy ? 'Claiming…' : `Claim ${paymail}`}
          </Button>
        </>
      )}
      {msg && (
        <p role="alert" style={{ color: '#ff8a80' }}>
          {msg}
        </p>
      )}
    </Shell>
  );
}
