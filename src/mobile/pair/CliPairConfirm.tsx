import { formatPairCode } from '../../pair/protocol';
import { APP_NAME, MARKET_ENABLED } from '../storeBuild';
import { useState } from 'react';
import { IS_EXTENSION } from '../extension';
import { PairButtons, PairWarning } from './PairWarning';
import { cliHereWords, pairWords, shownHost, type PairFrom } from './pairWords';
import { useServiceContext } from '../../hooks/useServiceContext';
import { isPairableAgent } from '../agents/agentAccounts';
import { makeGrant, type AgentGrant, type AgentScope } from './agentPairing';
import { describeMintLimits, makeMintLimits, MAX_MINT_ITEMS, MAX_MINT_USD } from './mintScope';
import { useMarketAllowed } from '../region/useRegion';

const GOLD = 'var(--bw-accent)';
const MUTED = '#98A2B3';
const PANEL = '#17191E';

const originHost = (origin: string): string => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

/**
 * Confirm a bWalletX CLI / MCP pairing: it's bound to the agent account open right now, with the scopes
 * and lifetime chosen here. Keys stay on the phone; the computer sends requests, the phone checks and signs.
 */
export const CliPairConfirm = ({
  code,
  origin,
  from,
  onCancel,
  onConnect,
}: {
  code: string;
  /** The origin that asked to pair; shown so a website can't pass itself off as the CLI. */
  origin: string;
  /** Where the code came from (pairWords.ts). */
  from: PairFrom;
  onCancel: () => void;
  onConnect: (g: AgentGrant) => void;
}) => {
  const { chromeStorageService } = useServiceContext();
  const account = chromeStorageService.getCurrentAccountObject().account;
  const id = account?.addresses.identityAddress;
  const agent = isPairableAgent(id); // never a pot: pots keep no daily cap
  const [trade, setTrade] = useState(MARKET_ENABLED);
  const [strategy, setStrategy] = useState(false);
  // UK gate (region/region.ts): a restricted visitor's CLI never gets the Buy tokens scope.
  const market = useMarketAllowed();
  const [send, setSend] = useState(false);
  const [days, setDays] = useState(7);
  // Minting works on any account (e.g. the owner's main one), within the limits set here.
  const [mint, setMint] = useState(!agent);
  const [maxItems, setMaxItems] = useState(50);
  const [maxUsd, setMaxUsd] = useState(3);
  const limits = makeMintLimits(maxItems, maxUsd);
  const scopes: AgentScope[] = [
    ...(agent && trade && market ? ['trade' as AgentScope] : []),
    ...(agent && MARKET_ENABLED && market && strategy ? ['strategy' as AgentScope] : []),
    ...(agent && send ? ['send' as AgentScope] : []),
    ...(mint ? ['mint' as AgentScope] : []),
  ];
  const canPair = agent || mint;
  const words = IS_EXTENSION ? cliHereWords(from) : pairWords(from, { phone: true, signIn: true, cli: true });
  const numberField = (
    label: string,
    value: number,
    set: (n: number) => void,
    max: number,
    step: number,
    prefix = '',
  ) => (
    <label className="flex flex-1 flex-col text-left text-xs" style={{ color: MUTED }}>
      {label}
      <span className="mt-1 flex items-center rounded-lg px-2" style={{ background: '#0f1115' }}>
        {prefix && <span className="text-sm text-white">{prefix}</span>}
        <input
          type="number"
          inputMode="decimal"
          min={step}
          max={max}
          step={step}
          value={value}
          onChange={(e) => set(Number(e.target.value))}
          className="w-full bg-transparent py-1.5 text-sm text-white outline-none border-0"
        />
      </span>
    </label>
  );

  const toggle = (on: boolean, set: (v: boolean) => void, label: string, hint: string) => (
    <button
      type="button"
      onClick={() => set(!on)}
      className="flex w-full items-center gap-3 rounded-xl px-3 py-1.5 text-left border-0"
      style={{ background: PANEL }}
    >
      <span
        className="grid h-5 w-5 place-items-center rounded text-xs font-bold"
        style={{ background: on ? GOLD : '#2b2f36', color: '#000' }}
      >
        {on ? '✓' : ''}
      </span>
      <span className="flex-1">
        <span className="block text-sm font-semibold text-white">{label}</span>
        <span className="block text-xs leading-tight" style={{ color: MUTED }}>
          {hint}
        </span>
      </span>
    </button>
  );

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-md flex-1 flex-col px-4">
      <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto text-center sm:flex-initial">
        <PairWarning words={words} />
        <p className="mb-0 mt-2 text-[13px] leading-snug" style={{ color: MUTED }}>
          A program that says it is <span className="break-all text-white">{shownHost(originHost(origin))}</span>. For{' '}
          <b className="text-white">{account?.name || 'this account'}</b> only.{' '}
          {agent ? 'Its balance is the budget.' : 'Not an agent account, so it may only mint.'}
        </p>
        <p
          className="mb-0 mt-1.5 flex flex-wrap items-center justify-center gap-x-2 text-[13px]"
          style={{ color: MUTED }}
        >
          Does the terminal show
          <span
            className="whitespace-nowrap font-mono text-2xl font-bold leading-none tracking-[0.12em]"
            style={{ color: GOLD }}
            data-testid="pair-code"
          >
            {formatPairCode(code)}
          </span>
        </p>
        <div className="mt-2 flex w-full flex-col gap-1.5">
          <p className="m-0 text-[13px]" style={{ color: MUTED }}>
            It can always see balances, prices and activity.
          </p>
          {agent &&
            MARKET_ENABLED &&
            market &&
            toggle(
              trade,
              setTrade,
              MARKET_ENABLED ? 'Buy tokens' : '',
              MARKET_ENABLED ? 'Within its limits and rules. No percent stop yet' : '',
            )}
          {agent &&
            MARKET_ENABLED &&
            toggle(strategy, setStrategy, 'Suggest strategies', 'You read and approve each one here first')}
          {agent && toggle(send, setSend, 'Send BSV', "To anyone, up to the account's daily cap")}
          {toggle(mint, setMint, 'Mint NFTs', 'Photos, music, video, PDFs, within your limits')}
          {mint && (
            <div className="rounded-xl px-3 py-2" style={{ background: PANEL }}>
              <div className="flex gap-2">
                {numberField('Most items', maxItems, setMaxItems, MAX_MINT_ITEMS, 1)}
                {numberField('Most to spend (USD)', maxUsd, setMaxUsd, MAX_MINT_USD, 0.5, '$')}
              </div>
              <p className="mb-0 mt-1.5 text-[13px] font-semibold" style={{ color: GOLD }}>
                {describeMintLimits(limits)}, fees included
              </p>
            </div>
          )}
        </div>
        {!canPair && (
          <p className="mt-4 text-sm" style={{ color: 'var(--bw-lt-danger, #FDA29B)' }}>
            {/* Store wording (CTO decision 8, 16 Nov 2026): no trading in the store edition. */}
            {MARKET_ENABLED
              ? 'Trading and sending need an agent account (Settings › Agents). Turn on Mint NFTs to pair this account for minting only.'
              : 'Sending needs an agent account (Settings › Agents). Turn on Mint NFTs to pair this account for minting only.'}
          </p>
        )}
        <div className="mt-2 flex w-full items-center gap-2 text-sm" style={{ color: MUTED }}>
          Lasts
          {[1, 7, 30].map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => setDays(d)}
              className="rounded-full border-0 px-3 py-1 text-sm font-semibold"
              style={{ background: days === d ? GOLD : PANEL, color: days === d ? '#000' : MUTED }}
            >
              {d === 1 ? '1 day' : `${d} days`}
            </button>
          ))}
        </div>
        <p className="mb-0 mt-2 text-[12px] leading-snug" style={{ color: MUTED }}>
          Your keys stay here. Keep {APP_NAME} open while it works. Disconnect any time in Settings › Paired websites.
        </p>
      </div>
      <div className="pt-2" style={{ paddingBottom: 'max(env(safe-area-inset-bottom), 12px)' }}>
        <PairButtons
          words={words}
          onStop={onCancel}
          disabled={!canPair || !id}
          onYes={() =>
            onConnect(
              makeGrant(id!, account?.name || 'Agent account', scopes, days, Date.now(), mint ? limits : undefined),
            )
          }
          yesTestId="pair-yes"
        />
      </div>
    </div>
  );
};
