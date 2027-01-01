import { formatPairCode } from '../../pair/protocol';
import { MARKET_ENABLED } from '../storeBuild';
import { useState, type ReactNode } from 'react';
import { IS_EXTENSION } from '../extension';
import { PairButtons, PairTick, PairWarning, TickBox } from './PairWarning';
import { FitCard, useFit } from './fitCard';
import { cliHereWords, pairWords, type PairFrom } from './pairWords';
import { useServiceContext } from '../../hooks/useServiceContext';
import { isPairableAgent } from '../agents/agentAccounts';
import { makeGrant, type AgentGrant, type AgentScope } from './agentPairing';
import {
  describeMintLimits,
  type MintLimits as MintLimitsGiven,
  makeMintLimits,
  MAX_MINT_ITEMS,
  MAX_MINT_USD,
} from './mintScope';
import { useMarketAllowed } from '../region/useRegion';

const GOLD = 'var(--bw-accent)';
const MUTED = '#98A2B3';
const PANEL = '#17191E';

/**
 * Confirm a bWalletX CLI / MCP pairing: it's bound to the agent account open right now, with the scopes
 * and lifetime chosen here. Keys stay on the phone; the computer sends requests, the phone checks and signs.
 */
export const CliPairConfirm = ({
  code,
  from,
  onCancel,
  onConnect,
}: {
  code: string;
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
  const [ticked, setTicked] = useState(false);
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
  return (
    <FitCard
      what={[code, from, id, account?.name]}
      className="px-[16px]"
      footStyle={{ paddingBottom: 'max(env(safe-area-inset-bottom), 12px)' }}
      foot={(may) => (
        <>
          {words.tick && <PairTick label={words.tick} on={ticked} onChange={setTicked} />}
          <PairButtons
            words={words}
            onStop={onCancel}
            disabled={!canPair || !id || !may || (!!words.tick && !ticked)}
            onYes={() =>
              onConnect(
                makeGrant(id!, account?.name || 'Agent account', scopes, days, Date.now(), mint ? limits : undefined),
              )
            }
            yesTestId="pair-yes"
          />
        </>
      )}
    >
      <PairWarning words={words} />
      <About code={code} name={account?.name || 'this account'} agent={agent} />
      <Scopes>
        {agent && MARKET_ENABLED && market && (
          <Scope
            on={trade}
            set={setTrade}
            label={MARKET_ENABLED ? 'Buy tokens' : ''}
            hint={MARKET_ENABLED ? 'Within its limits and rules. No percent stop yet' : ''}
          />
        )}
        {agent && MARKET_ENABLED && (
          <Scope
            on={strategy}
            set={setStrategy}
            label="Suggest strategies"
            hint="You read and approve each one here first"
          />
        )}
        {agent && (
          <Scope
            on={send}
            set={setSend}
            label="Send BSV"
            alone="Send BSV to anyone"
            hint="To anyone, up to the account's daily cap"
          />
        )}
        <Scope on={mint} set={setMint} label="Mint NFTs" hint="Photos, music, video, PDFs, within your limits" />
      </Scopes>
      {mint && <MintLimits items={maxItems} setItems={setMaxItems} usd={maxUsd} setUsd={setMaxUsd} says={limits} />}
      {!canPair && <CantPair />}
      <Lasts days={days} set={setDays} />
    </FitCard>
  );
};

const About = ({ code, name, agent }: { code: string; name: string; agent: boolean }) => {
  const fit = useFit();
  const grey = { color: MUTED, fontSize: fit.px(13, 'small'), marginBottom: 0 };
  return (
    <>
      <p className="leading-snug" style={{ ...grey, marginTop: fit.gap(8) }}>
        For <b className="text-white">{name}</b> only.{' '}
        {agent ? 'Its balance is the budget. ' : 'Not an agent account, so it may only mint. '}
        It always sees balances, prices and activity.
      </p>
      <p
        className="flex flex-wrap items-center justify-center gap-x-[8px]"
        style={{ ...grey, marginTop: fit.gap(6) }}
        data-must=""
      >
        Does the terminal show
        <span
          className="whitespace-nowrap font-mono font-bold leading-none tracking-[0.12em]"
          style={{ color: GOLD, fontSize: fit.px(24) }}
          data-testid="pair-code"
        >
          {formatPairCode(code)}
        </span>
        ?
      </p>
    </>
  );
};

/** One under the other with what each means, or two by two when there is no room for that. */
const Scopes = ({ children }: { children: ReactNode }) => {
  const fit = useFit();
  return (
    <div
      className={`grid w-full gap-[4px] ${fit.slim ? 'grid-cols-2' : 'grid-cols-1'}`}
      style={{ marginTop: fit.gap(6) }}
      role="group"
      aria-label="What it may do"
    >
      {children}
    </div>
  );
};

const Scope = ({
  on,
  set,
  label,
  alone,
  hint,
}: {
  on: boolean;
  set: (v: boolean) => void;
  label: string;
  /** The label when the hint isn't drawn, if the short one would say too little. */
  alone?: string;
  hint: string;
}) => {
  const fit = useFit();
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      aria-label={`${label}. ${hint}`}
      onClick={() => set(!on)}
      className={`flex w-full items-center rounded-[12px] border-0 text-left last:odd:col-span-full ${fit.slim ? 'gap-[7px]' : 'gap-[12px]'}`}
      style={{ background: PANEL, minHeight: fit.slim ? 44 : 40, padding: fit.slim ? '3px 8px' : '4px 12px' }}
      data-must=""
      data-testid="pair-scope"
    >
      <TickBox on={on} size={20} />
      <span className="min-w-0 flex-1">
        <span className="block font-semibold leading-[1.2] text-white" style={{ fontSize: fit.px(14) }}>
          {fit.slim ? (alone ?? label) : label}
        </span>
        {!fit.slim && (
          <span className="block leading-tight" style={{ color: MUTED, fontSize: fit.px(12, 'small') }}>
            {hint}
          </span>
        )}
      </span>
    </button>
  );
};

const MintLimits = ({
  items,
  setItems,
  usd,
  setUsd,
  says,
}: {
  items: number;
  setItems: (n: number) => void;
  usd: number;
  setUsd: (n: number) => void;
  says: MintLimitsGiven;
}) => {
  const fit = useFit();
  const field = (label: string, value: number, set: (n: number) => void, max: number, step: number, prefix = '') => (
    <label
      className={`flex min-w-0 text-left leading-tight ${fit.slim ? 'items-center gap-[6px]' : 'flex-1 flex-col'}`}
      style={{ color: MUTED, fontSize: fit.px(12, 'small') }}
    >
      {label}
      <span
        className="flex items-center rounded-[8px] px-[8px]"
        style={{ background: '#0f1115', marginTop: fit.slim ? 0 : 4, width: fit.slim ? 64 : undefined }}
      >
        {prefix && (
          <span className="text-white" style={{ fontSize: fit.px(14, 'small') }}>
            {prefix}
          </span>
        )}
        <input
          type="number"
          inputMode="decimal"
          min={step}
          max={max}
          step={step}
          value={value}
          onChange={(e) => set(Number(e.target.value))}
          className="w-full border-0 bg-transparent px-0 text-white outline-none"
          style={{ fontSize: fit.px(14, 'small'), paddingTop: fit.tight ? 3 : 6, paddingBottom: fit.tight ? 3 : 6 }}
        />
      </span>
    </label>
  );
  return (
    <div
      className="w-full rounded-[12px]"
      style={{ background: PANEL, marginTop: 4, padding: fit.tight ? '4px 8px' : '8px 12px' }}
      data-must=""
    >
      <div className={`flex gap-[8px] ${fit.slim ? 'justify-between' : ''}`}>
        {field('Most items', items, setItems, MAX_MINT_ITEMS, 1)}
        {field(fit.slim ? 'Most USD' : 'Most to spend (USD)', usd, setUsd, MAX_MINT_USD, 0.5, '$')}
      </div>
      <p
        className="font-semibold leading-[1.3]"
        style={{ color: GOLD, fontSize: fit.px(13, 'small'), marginTop: fit.gap(6), marginBottom: 0 }}
      >
        {describeMintLimits(says)} Fees included.
      </p>
    </div>
  );
};

const CantPair = () => {
  const fit = useFit();
  return (
    <p
      className="leading-snug"
      style={{
        color: 'var(--bw-lt-danger, #FDA29B)',
        fontSize: fit.px(14, 'small'),
        marginTop: fit.gap(12),
        marginBottom: 0,
      }}
      data-must=""
    >
      {/* Store wording (CTO decision 8, 16 Nov 2026): no trading in the store edition. */}
      {MARKET_ENABLED
        ? 'Trading and sending need an agent account (Settings › Agents). Turn on Mint NFTs to pair this account for minting only.'
        : 'Sending needs an agent account (Settings › Agents). Turn on Mint NFTs to pair this account for minting only.'}
    </p>
  );
};

const Lasts = ({ days, set }: { days: number; set: (d: number) => void }) => {
  const fit = useFit();
  return (
    <div
      className="flex w-full flex-wrap items-center gap-x-[8px] gap-y-[4px]"
      style={{ color: MUTED, fontSize: fit.px(14), marginTop: fit.slim ? 4 : fit.gap(8) }}
      role="radiogroup"
      aria-label="Lasts"
      data-must=""
    >
      Lasts
      {[1, 7, 30].map((d) => (
        <button
          key={d}
          type="button"
          role="radio"
          aria-checked={days === d}
          onClick={() => set(d)}
          className="whitespace-nowrap rounded-full border-0 px-[12px] py-[4px] font-semibold leading-[1.4]"
          style={{
            minHeight: 32,
            background: days === d ? GOLD : PANEL,
            color: days === d ? '#000' : MUTED,
            fontSize: fit.px(14),
          }}
        >
          {d === 1 ? '1 day' : `${d} days`}
        </button>
      ))}
    </div>
  );
};
