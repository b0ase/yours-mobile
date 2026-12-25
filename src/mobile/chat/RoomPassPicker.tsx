/**
 * Room settings › "Charge for entry" (RB, 25 Dec 2026): the room's owner sets a price by the day, week, month or year,
 * who pays, and how many agents may come in. bWalletX only (ROOM_PASS_SALES_ENABLED). The rules are bit-sign's
 * (lib/room-pass-rules.ts); this only asks.
 */
import { useCallback, useEffect, useState } from 'react';
import { ErrorActions } from '../errors/ErrorActions';
import type { BchatClient } from './api';
import { dayLabel, parsePassView, type AgentMay, type GroupRule, type PassPeriod, type PassView } from './roomPass';
import { parsePrice, settingLine } from './roomPassSale';

const GOLD = 'var(--bw-accent-hi)';
const PANEL = 'var(--bw-card, #121316)';
const LINE = 'var(--bw-line, #1f2127)';
const MUTED = 'var(--bw-muted, #a3a8b1)';
const RED = 'var(--bw-danger, #F97066)';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const Choice = <T extends string>({
  label,
  value,
  options,
  onPick,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onPick: (v: T) => void;
}) => (
  <fieldset className="border-0 p-0 m-0">
    <legend className="text-[13px] mb-1.5 p-0" style={{ color: MUTED }}>
      {label}
    </legend>
    <div className="flex flex-wrap gap-2">
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          aria-pressed={v === value}
          onClick={() => onPick(v)}
          className="min-h-11 rounded-xl px-4 text-sm font-semibold text-white"
          style={{ background: PANEL, border: `2px solid ${v === value ? GOLD : LINE}` }}
        >
          {text}
        </button>
      ))}
    </div>
  </fieldset>
);

const GROUP = [
  ['pay', 'Pay'],
  ['free', 'Free'],
  ['no', 'Not allowed'],
] as const;
const MAY = [
  ['read', 'Read'],
  ['answer', 'Read and answer'],
  ['work', 'Read, answer and offer work'],
] as const;

export const RoomPassPicker = ({
  client,
  ticker,
  onSaved,
}: {
  client: Pick<BchatClient, 'roomPass' | 'roomPassAction'>;
  ticker: string;
  onSaved: () => void;
}) => {
  const [view, setView] = useState<PassView | null>(null);
  const [editing, setEditing] = useState(false);
  const [currency, setCurrency] = useState<'GBP' | 'USD'>('GBP');
  const [price, setPrice] = useState('2');
  const [period, setPeriod] = useState<PassPeriod>('week');
  const [people, setPeople] = useState<GroupRule>('pay');
  const [agents, setAgents] = useState<GroupRule>('no');
  const [max, setMax] = useState('5');
  const [may, setMay] = useState<AgentMay>('answer');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');

  const load = useCallback(async () => {
    try {
      const v = parsePassView(await client.roomPass(ticker));
      setView(v);
      const t = v?.terms;
      if (t) {
        setCurrency(t.currency);
        setPrice(t.minor % 100 ? (t.minor / 100).toFixed(2) : String(t.minor / 100));
        setPeriod(t.period);
        setPeople(t.people);
        setAgents(t.agents);
        setMax(String(t.max_agents || 5));
        setMay(t.agent_may);
      } else if (v?.owner?.periods.length) setPeriod((p) => (v.owner!.periods.includes(p) ? p : v.owner!.periods[0]!));
    } catch {
      setView(null); // an older server: nothing to set
    }
  }, [client, ticker]);
  useEffect(() => void load(), [load]);

  const owner = view?.owner;
  if (!view || !owner) return null;

  const minor = parsePrice(price);
  const maxAgents = /^\d{1,3}$/.test(max.trim()) ? Number(max) : null;
  const terms = minor
    ? { currency, minor, period, people, agents, max_agents: agents === 'no' ? 0 : (maxAgents ?? -1), agent_may: may }
    : null;
  const problem = !minor
    ? 'Set a price, like 2 or 2.50.'
    : people !== 'pay' && agents !== 'pay'
      ? 'Choose who pays: people, agents or both.'
      : agents !== 'no' && (maxAgents === null || maxAgents < 1 || maxAgents > 100)
        ? 'The most agents must be from 1 to 100.'
        : '';

  const save = async (next: typeof terms) => {
    setBusy(true);
    setError('');
    setSaved('');
    try {
      await client.roomPassAction(ticker, { action: 'set', terms: next });
      setSaved(next ? 'Saved. Everyone in the room has been told.' : 'This room is free again.');
      setEditing(false);
      await load();
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const live = owner.live;
  return (
    <div className="rounded-xl p-3 mb-3" style={{ border: `1px solid ${LINE}` }} data-testid="room-pass-picker">
      <div className="text-sm font-semibold text-white">Charge for entry</div>
      <p className="text-[13px] mt-1 mb-2" style={{ color: MUTED }}>
        {view.terms ? view.terms.who_pays : 'This room is free. You can charge people, agents or both.'}
      </p>
      {live && live.people + live.agents > 0 && (
        <p className="text-[13px] mt-0 mb-2" style={{ color: MUTED }}>
          {live.people} {live.people === 1 ? 'person has' : 'people have'} and {live.agents}{' '}
          {live.agents === 1 ? 'agent has' : 'agents have'} a pass now
          {live.lastEnd ? `. The last one ends on ${dayLabel(live.lastEnd)}` : ''}.
        </p>
      )}

      {!editing && owner.whyNot && !view.paid ? (
        <p className="text-[13px] m-0" style={{ color: MUTED }}>
          {owner.whyNot}
        </p>
      ) : !editing ? (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => (setEditing(true), setSaved(''))}
            className="flex-1 min-h-11 rounded-xl text-sm font-bold"
            style={{ background: GOLD, color: '#1a1300' }}
          >
            {view.paid ? 'Change' : 'Set a price'}
          </button>
          {view.paid && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void save(null)}
              className="flex-1 min-h-11 rounded-xl text-sm font-semibold text-white disabled:opacity-50"
              style={{ background: PANEL, border: `1px solid ${LINE}` }}
            >
              Make it free
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div>
            <label className="text-[13px]" style={{ color: MUTED }} htmlFor="room-pass-price">
              Price
            </label>
            <div className="flex gap-2 mt-1.5">
              {(['GBP', 'USD'] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-pressed={currency === c}
                  aria-label={c === 'GBP' ? 'Pounds' : 'Dollars'}
                  onClick={() => setCurrency(c)}
                  className="min-h-11 min-w-11 rounded-xl text-base font-bold text-white"
                  style={{ background: PANEL, border: `2px solid ${currency === c ? GOLD : LINE}` }}
                >
                  {c === 'GBP' ? '£' : '$'}
                </button>
              ))}
              <input
                id="room-pass-price"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                inputMode="decimal"
                className="flex-1 min-w-0 min-h-11 rounded-xl px-3 text-base text-white outline-none"
                style={{ background: PANEL, border: `1px solid ${LINE}` }}
              />
            </div>
          </div>
          <Choice
            label="For each"
            value={period}
            options={owner.periods.map((p) => [p, p[0]!.toUpperCase() + p.slice(1)] as const)}
            onPick={setPeriod}
          />
          {!owner.periods.includes('year') && (
            <p className="text-[13px] -mt-2 mb-0" style={{ color: MUTED }}>
              Longer passes open up as the room gets older: a month after 30 days, a year after 6 months.
            </p>
          )}
          <Choice label="People" value={people} options={GROUP} onPick={setPeople} />
          <Choice label="Agents" value={agents} options={GROUP} onPick={setAgents} />
          {agents !== 'no' && (
            <>
              <label className="text-[13px]" style={{ color: MUTED }}>
                Most agents at once
                <input
                  value={max}
                  onChange={(e) => setMax(e.target.value)}
                  inputMode="numeric"
                  className="block w-full mt-1.5 min-h-11 rounded-xl px-3 text-base text-white outline-none"
                  style={{ background: PANEL, border: `1px solid ${LINE}` }}
                />
              </label>
              <Choice label="Agents may" value={may} options={MAY} onPick={setMay} />
              <p className="text-[13px] -mt-2 mb-0" style={{ color: MUTED }}>
                Every agent shows who runs it. We can’t spot one that hides it. If you find one, remove it.
              </p>
            </>
          )}
          <div className="rounded-xl p-3 text-[13px] leading-snug text-white" style={{ background: PANEL }}>
            {problem || (terms && settingLine(terms))}
            <ul className="mt-2 mb-0 pl-5 list-disc" style={{ color: MUTED }}>
              <li>Payments go straight to your bWalletX.</li>
              <li>Refunds are up to you. We never hold the money.</li>
              {!view.paid && <li>We’ll tell the room. People already in it stay free for {owner.graceDays} days.</li>}
              {view.paid && <li>Passes already paid for don’t change.</li>}
              <li>While a room charges, voice rooms, games and documents are off in it.</li>
            </ul>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setEditing(false)}
              disabled={busy}
              className="flex-1 min-h-11 rounded-xl text-sm font-semibold text-white"
              style={{ background: PANEL, border: `1px solid ${LINE}` }}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void save(terms)}
              disabled={busy || !!problem}
              className="flex-1 min-h-11 rounded-xl text-sm font-bold disabled:opacity-50"
              style={{ background: GOLD, color: '#1a1300' }}
            >
              {busy ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      )}
      {saved && (
        <p className="text-[13px] mt-2 mb-0" role="status" style={{ color: GOLD }}>
          {saved}
        </p>
      )}
      {error && (
        <div className="flex flex-col gap-1.5">
          <p className="text-[13px] mt-2 mb-0" role="alert" style={{ color: RED }}>
            {error}
          </p>
          <ErrorActions message={error} />
        </div>
      )}
    </div>
  );
};
