/**
 * Pots › Drops (contract §6, §7): the standing grants to pay Scam City drop pickups without asking (view, revoke),
 * "Check drops", blocked pickers, payments to check in History, and paid reports still waiting for the game.
 */
import { createPortal } from 'react-dom';
import { ArrowLeft } from 'lucide-react';
import { useBackClose } from '../backStack';
import { formatUnits } from '../holderDrop/holderDrop';
import { dismissUncertain, loadDrops, revokeGrant, unblock, updateDrops } from './store';
import { lastCheck, requestCheck, useDropsDeps, useDropsTick } from './useDrops';

const GOLD = 'var(--bw-accent)';
const MUTED = '#98A2B3';
const CARD = '#17191E';
const shortKey = (k: string) => `${k.slice(0, 6)}…${k.slice(-4)}`;
const day = (ms: number) => new Date(ms).toLocaleDateString();

const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <div className="flex flex-col gap-2">
    <span className="text-sm font-bold text-white">{title}</span>
    {children}
  </div>
);

const Row = ({
  main,
  sub,
  action,
  onAction,
}: {
  main: string;
  sub: string;
  action?: string;
  onAction?: () => void;
}) => (
  <div className="flex items-center gap-3 rounded-2xl p-3" style={{ background: CARD }}>
    <div className="flex-1 min-w-0">
      <div className="text-sm font-bold text-white truncate">{main}</div>
      <div className="text-[11px]" style={{ color: MUTED }}>
        {sub}
      </div>
    </div>
    {action && (
      <button
        type="button"
        onClick={onAction}
        className="text-xs font-bold bg-transparent border-0 p-0"
        style={{ color: GOLD }}
      >
        {action}
      </button>
    )}
  </div>
);

const DropsScreen = ({ onClose }: { onClose: () => void }) => {
  useBackClose(true, onClose);
  useDropsTick();
  const deps = useDropsDeps();
  const account = deps?.account ?? '';
  const s = account ? loadDrops(account) : null;
  const now = Date.now();
  const grants = (s?.grants ?? []).filter((g) => g.expiresAt > now && g.remainingCount > 0);
  const checkInfo = lastCheck();

  const status = !checkInfo
    ? ''
    : !checkInfo.eligible
      ? 'Drops are checked for accounts with a $name that have connected Scam City.'
      : checkInfo.result?.error
        ? `Last check failed: ${checkInfo.result.error}`
        : `Last checked ${new Date(checkInfo.at).toLocaleTimeString()}${
            checkInfo.result?.refused.length ? ` · ${checkInfo.result.refused.length} pickup(s) refused` : ''
          }.`;

  return createPortal(
    <div className="fixed inset-0 z-[410] flex flex-col" style={{ background: 'var(--bw-bg)' }}>
      <div className="flex items-center gap-2 px-2 pb-2" style={{ paddingTop: 'max(env(safe-area-inset-top), 12px)' }}>
        <button type="button" onClick={onClose} aria-label="Back" className="p-2 bg-transparent border-0">
          <ArrowLeft size={20} color="white" />
        </button>
        <span className="text-[16px] font-bold text-white">Drops</span>
        {deps && !deps.live && (
          <span
            className="text-[9px] font-bold rounded px-1.5 py-0.5"
            style={{ background: '#FDB02222', color: '#FDB022' }}
          >
            TEST
          </span>
        )}
      </div>
      <div className="flex flex-col gap-4 px-4 pb-10 overflow-y-auto">
        <p className="text-sm m-0" style={{ color: MUTED }}>
          Pickups from your Scam City drops. Your wallet pays each picker in the drop's token after you approve, or
          without asking for a drop you allowed below.
        </p>
        <button
          type="button"
          onClick={requestCheck}
          disabled={!deps}
          className="rounded-2xl py-3 font-bold border-0"
          style={{ background: GOLD, color: '#000' }}
        >
          Check drops
        </button>
        {status && (
          <p className="text-xs m-0" style={{ color: MUTED }}>
            {status}
          </p>
        )}
        <Section title="Paying without asking">
          {grants.length === 0 && (
            <p className="text-xs m-0" style={{ color: MUTED }}>
              None. Tick the box on a drop's sheet to allow one.
            </p>
          )}
          {grants.map((g) => (
            <Row
              key={g.dropId}
              main={g.name}
              sub={`${formatUnits(BigInt(g.perPickupRaw), g.dec)} ${g.sym} each · ${g.remainingCount} left · ends ${day(
                g.expiresAt,
              )}`}
              action="Revoke"
              onAction={() => updateDrops(account, (x) => revokeGrant(x, g.dropId))}
            />
          ))}
        </Section>
        {!!s?.uncertain.length && (
          <Section title="Check in History">
            {s.uncertain.map((u) => (
              <Row
                key={`${u.dropId}-${u.at}`}
                main={u.name}
                sub={`${u.voucherIds.length} pickup(s) on ${day(u.at)}: ${u.error} These are held so they aren't paid twice. Dismiss once History shows they did not go out.`}
                action="Dismiss"
                onAction={() => updateDrops(account, (x) => dismissUncertain(x, u.dropId, u.at))}
              />
            ))}
          </Section>
        )}
        {!!s?.reports.length && (
          <Section title="Waiting for the game">
            {s.reports.map((r) => (
              <Row
                key={r.txid}
                main={`${r.voucherIds.length} pickup(s) paid`}
                sub={`${r.txid.slice(0, 10)}… · the game hasn't recorded it yet; retried on every check`}
              />
            ))}
          </Section>
        )}
        {!!s?.blocked.length && (
          <Section title="Blocked pickers">
            {s.blocked.map((k) => (
              <Row
                key={k}
                main={shortKey(k)}
                sub="Their pickups are never paid."
                action="Unblock"
                onAction={() => updateDrops(account, (x) => unblock(x, k))}
              />
            ))}
          </Section>
        )}
      </div>
    </div>,
    document.body,
  );
};

export default DropsScreen;
