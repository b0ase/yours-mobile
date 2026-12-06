/**
 * Room settings › "Who can enter" (RB, 6 Dec 2026): a room is free to create; its owner chooses here, inside the
 * room, whether anyone with the link can come in or only holders of a token, and how much they must hold. Saved
 * with bit-sign's `set_gate` (chat/api.ts setRoomGate), which checks the token on chain and keeps one room per token.
 * Shown in OpenRoomSheet to the room's owner only, and never in a store build (token rooms are off there).
 */
import { useMemo, useState } from 'react';
import { Coins, Users } from 'lucide-react';
import type { BchatClient } from './api';
import { gateChoices, gateMinInput, parseGateInput } from './roomGatePick';
import { formatRaw, type Holding, type TokenGate } from './tokenRooms';
import { ErrorActions } from '../errors/ErrorActions';

const GOLD = 'var(--bw-accent-hi)';
const PANEL = '#121316';
const LINE = '#1f2127';
const MUTED = '#8a8f98';
const RED = '#F97066';

const inputCls = 'w-full rounded-xl px-3 py-2 text-sm text-white outline-none';
const inputStyle = { background: PANEL, border: `1px solid ${LINE}` };

export type SavedGate = { key: string; symbol: string; dec: number; minAmountRaw: string } | null;

export const RoomGatePicker = ({
  client,
  ticker,
  gate,
  holdings,
  ownTokens,
  onSaved,
}: {
  client: Pick<BchatClient, 'setRoomGate'>;
  ticker: string;
  /** The room's gate now, or null (anyone with the link). */
  gate: TokenGate | null;
  /** The wallet's tokens (Chat's holdings list). */
  holdings: readonly Holding[] | null;
  /** Tokens this wallet minted, which 1Sat may not list yet. */
  ownTokens: readonly { tokenId: string; ticker: string }[];
  onSaved: (gate: SavedGate) => void;
}) => {
  const choices = useMemo(() => gateChoices(holdings, ownTokens), [holdings, ownTokens]);
  const [mode, setMode] = useState<'anyone' | 'holders'>(gate ? 'holders' : 'anyone');
  const [picked, setPicked] = useState<string>(gate?.key ?? '');
  const [pasted, setPasted] = useState('');
  const [min, setMin] = useState(gate ? formatRaw(gate.minRaw, gate.key.startsWith('coll:') ? 0 : gate.dec) : '1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');

  const key = pasted.trim() ? parseGateInput(pasted) : picked || null;
  const minOk = gateMinInput(min);
  const unchanged =
    mode === 'anyone'
      ? !gate
      : !!gate &&
        key === gate.key &&
        min.trim() === formatRaw(gate.minRaw, gate.key.startsWith('coll:') ? 0 : gate.dec);

  const save = async () => {
    setError('');
    setSaved('');
    if (mode === 'holders') {
      if (!key)
        return setError(pasted.trim() ? "That isn't a BSV-21 token id (it looks like <txid>_0)." : 'Pick a token.');
      if (!minOk) return setError('The minimum must be a positive amount.');
    }
    setBusy(true);
    try {
      const g = await client.setRoomGate(
        ticker,
        mode === 'holders' ? key : null,
        mode === 'holders' ? minOk! : undefined,
      );
      setSaved(
        g
          ? `Saved. Holders of ${formatRaw(g.minAmountRaw, g.key.startsWith('coll:') ? 0 : g.dec)} ${g.key.startsWith('coll:') ? g.symbol : `$${g.symbol}`} can enter.`
          : 'Saved. Anyone with the link can enter.',
      );
      setPasted('');
      if (g) setPicked(g.key);
      onSaved(g);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const option = (m: 'anyone' | 'holders', label: string, icon: React.ReactNode) => (
    <button
      type="button"
      onClick={() => {
        setMode(m);
        setError('');
        setSaved('');
      }}
      className="flex-1 rounded-xl px-3 py-2 text-left text-sm font-semibold text-white flex items-center gap-1.5"
      style={{ background: PANEL, border: `1px solid ${mode === m ? GOLD : LINE}` }}
      aria-pressed={mode === m}
    >
      {icon} {label}
    </button>
  );

  return (
    <div className="rounded-xl p-3 mb-3" style={{ background: '#0b0b0d', border: `1px solid ${LINE}` }}>
      <div className="text-[11px] mb-2" style={{ color: MUTED }}>
        Who can enter
      </div>
      <div className="flex gap-2">
        {option('anyone', 'Anyone with the link', <Users size={13} color={GOLD} />)}
        {option('holders', 'Holders of a token', <Coins size={13} color={GOLD} />)}
      </div>

      {mode === 'holders' && (
        <div className="flex flex-col gap-2 mt-3">
          {choices.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {choices.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  onClick={() => {
                    setPicked(c.key);
                    setPasted('');
                  }}
                  className="rounded-full px-3 py-1 text-xs font-bold"
                  style={
                    !pasted.trim() && picked === c.key
                      ? { background: GOLD, color: '#1a1300' }
                      : { background: PANEL, color: 'white', border: `1px solid ${LINE}` }
                  }
                >
                  {c.label}
                </button>
              ))}
            </div>
          )}
          <input
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            placeholder={choices.length ? 'Or paste a BSV-21 token id' : 'Paste a BSV-21 token id'}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className={inputCls}
            style={inputStyle}
          />
          <label className="text-[11px]" style={{ color: MUTED }}>
            Minimum to hold
            <input
              value={min}
              onChange={(e) => setMin(e.target.value)}
              inputMode="decimal"
              className={`${inputCls} mt-1`}
              style={inputStyle}
            />
          </label>
          <p className="text-[11px] m-0" style={{ color: MUTED }}>
            Only people holding at least this much can read and post. You can always come in. Anyone who sells below it
            leaves the room.
          </p>
        </div>
      )}

      <button
        type="button"
        onClick={() => void save()}
        disabled={busy || unchanged}
        className="w-full mt-3 rounded-xl py-2 text-sm font-bold disabled:opacity-50"
        style={{ background: GOLD, color: '#1a1300' }}
      >
        {busy ? 'Saving…' : 'Save'}
      </button>
      {saved && (
        <p className="text-xs mt-2 m-0" style={{ color: GOLD }}>
          {saved}
        </p>
      )}
      {error && (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs mt-2" style={{ color: RED }}>
            {error}
          </p>
          <ErrorActions message={String(error)} />
        </div>
      )}
    </div>
  );
};
