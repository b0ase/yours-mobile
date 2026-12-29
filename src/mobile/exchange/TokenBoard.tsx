import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { X } from 'lucide-react';
import { roomMarket, type HotRoom, type Listing } from '../market/indexer';
import { RISK_LINE } from '../feed/reels/bexCards';
import { PublicRoomIcon } from '../chat/TokenTalk';
import { useOpenPublicRoom } from '../chat/tokenTalkActions';
import { TokenIcon } from './TokenIcon';
import { tradeRoute } from './exchangeData';
import { buyRoute } from './rowActions';
import {
  bestBuyable,
  buyPriceLabel,
  compactCount,
  listingTokens,
  sameListings,
  saleState,
  shownOrder,
  stableOrder,
  type SaleState,
} from './buyPrice';
import { SCORE_RULES, type FairScore } from './boardFacts';
import { marketTradingEnabled } from '../storeBuild';
import { isDirectoryOnly } from './directoryOnly';

/**
 * Exchange › Tokens as cards (owner, 13 Nov 2026: "so TMI... Users just want to see what they can buy, and a
 * button to buy it"): each card is the token's icon, its $NAME, the price to buy now and one Buy button.
 * Everything else (fair-launch score, verified badges, deployer, age, market cap, supply, burned, 24h change)
 * lives on the token's page under Details (TokenDetails.tsx). Tokens with a listing you can buy come first.
 *
 * De minimis (owner, 15 Oct 2026): no "Trending / Hot / Pumping" labels, no flames or rockets, no featured
 * coins, and the risk line on the board. Prices load a few cards at a time from the cached market data
 * (indexer.roomMarket), as the list view does.
 */
const GOLD = 'var(--bw-accent)';
const MUTED = '#98A2B3';
const GREEN = '#A1FF8B';
const LINE = '#2b2f36';
const PAGE = 24;

const scoreColour = (n: number) => (n >= 70 ? GREEN : n >= 40 ? '#F5C518' : '#FF9F6B');

export const ScoreRing = ({ n }: { n: number }) => {
  const r = 17;
  const c = 2 * Math.PI * r;
  return (
    <svg width={44} height={44} viewBox="0 0 44 44" aria-hidden>
      <circle cx={22} cy={22} r={r} fill="none" stroke={LINE} strokeWidth={4} />
      <circle
        cx={22}
        cy={22}
        r={r}
        fill="none"
        stroke={scoreColour(n)}
        strokeWidth={4}
        strokeLinecap="round"
        strokeDasharray={`${(c * n) / 100} ${c}`}
        transform="rotate(-90 22 22)"
      />
      <text x={22} y={26} textAnchor="middle" fontSize={12} fontWeight={800} fill="#fff">
        {n}
      </text>
    </svg>
  );
};

/** The open formula, plus this token's own breakdown when one is picked. */
export const ScoreSheet = ({
  onClose,
  token,
}: {
  onClose: () => void;
  token: { title: string; score: FairScore } | null;
}) => (
  <div
    role="dialog"
    aria-modal="true"
    aria-label="How the fair-launch score works"
    className="fixed inset-0 z-[120] flex items-end sm:items-center justify-center bg-black/70"
    onClick={onClose}
  >
    <div
      data-lt-panel
      className="w-full sm:max-w-[480px] max-h-[85vh] overflow-y-auto rounded-t-3xl sm:rounded-3xl p-5 flex flex-col gap-3"
      style={{ background: 'var(--bw-surface)', border: `1px solid ${LINE}` }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-extrabold text-white m-0">
          {token ? `${token.title}: ${token.score.total}/100` : "How it's scored"}
        </h2>
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="w-11 h-11 grid place-items-center rounded-full bg-transparent border-0 cursor-pointer"
        >
          <X size={20} color={MUTED} />
        </button>
      </div>
      <p className="text-xs m-0" style={{ color: MUTED }}>
        The fair-launch score adds five parts, out of 100. Every input is read from the chain and checked by this
        wallet: the deploy transaction, the supply, and holder balances. A part the wallet can't check scores 0.
      </p>
      {SCORE_RULES.map((r) => {
        const mine = token?.score.parts.find((p) => p.id === r.id);
        return (
          <div key={r.id} className="rounded-2xl p-3 flex flex-col gap-1" style={{ border: `1px solid ${LINE}` }}>
            <div className="flex items-center justify-between text-sm font-bold text-white">
              <span>{r.label}</span>
              <span style={{ color: GOLD }}>{mine ? `${mine.points} / ${r.max}` : `up to ${r.max}`}</span>
            </div>
            {mine && <span className="text-xs text-white">{mine.note}</span>}
            <span className="text-[11px]" style={{ color: MUTED }}>
              {r.rule}
            </span>
          </div>
        );
      })}
      <p className="text-[11px] m-0" style={{ color: MUTED }}>
        Burn addresses don't count as holders. Token locks, holder payouts and fee splits aren't scored yet: the wallet
        can't check them per token. The score describes how a token's supply is spread; it says nothing about its price.
      </p>
    </div>
  </div>
);

const TRADING = marketTradingEnabled();

/**
 * Last known listings per token, kept for the app session: a card coming back on screen (back from a token page,
 * another tab) shows its last price straight away and refreshes quietly, never "Checking price…" again.
 */
const knownListings = new Map<string, Listing[]>();

/** How long the board waits for the ranking to finish before placing cards anyway (it never reshuffles after). */
const SETTLE_MS = 5000;
/** A directory-only token's card (directoryOnly.ts): its market is never read, so it never shows a price or Buy. */
const NO_LISTINGS: Listing[] = [];
const cardListings = (id: string, markets: Record<string, Listing[]>): Listing[] | undefined =>
  isDirectoryOnly(id) ? NO_LISTINGS : markets[id];

/** Every card is this tall in every state, so nothing below moves as prices load. */
const CARD_H = 'h-[72px]';
/** The button slot: Buy, View and the loading block all take exactly this footprint. */
const SLOT = 'shrink-0 w-[76px] h-[44px] rounded-xl text-sm font-extrabold';

const CardShell = ({ children, label }: { children: ReactNode; label?: string }) => (
  <article
    role="listitem"
    aria-label={label}
    className={`relative ${CARD_H} rounded-2xl px-3.5 flex items-center gap-3 min-w-0`}
    style={{ background: 'var(--bw-surface)', border: `1px solid ${LINE}` }}
  >
    {children}
  </article>
);

const Bar = ({ w }: { w: string }) => (
  <span className="block h-[12px] rounded" style={{ width: w, background: 'rgba(255,255,255,0.06)' }} />
);

/** A card-shaped placeholder (no animation) while the board waits for the ranking. */
const SkeletonCard = () => (
  <CardShell>
    <span className="shrink-0 w-[44px] h-[44px] rounded-full" style={{ background: 'rgba(255,255,255,0.06)' }} />
    <span className="flex flex-col gap-2 flex-1 min-w-0">
      <Bar w="45%" />
      <Bar w="30%" />
    </span>
    <span className={SLOT} style={{ background: 'rgba(255,255,255,0.04)' }} aria-hidden />
  </CardShell>
);

/** One token: icon, $NAME, the price to buy now, its public room, and Buy. Tapping anywhere else opens the token's page. */
const TokenCard = ({
  r,
  listings,
  rate,
  onOpen,
  onBuy,
  onRoom,
}: {
  r: HotRoom;
  /** The token's live listings; undefined while they load. */
  listings: Listing[] | undefined;
  rate: number;
  onOpen: (r: HotRoom) => void;
  onBuy: (r: HotRoom) => void;
  onRoom: (id: string) => void;
}) => {
  const name = r.title.replace(/^\$/, '');
  const best = listings ? bestBuyable(listings) : null;
  const tokens = best ? listingTokens(best) : null;
  const price = best ? buyPriceLabel(best.priceSats, rate) : null;
  const canBuy = !!best && TRADING;
  return (
    <CardShell label={`$${name}${price ? `, ${price} to buy` : listings ? ', not for sale' : ''}`}>
      <button
        type="button"
        onClick={() => onOpen(r)}
        aria-label={`Open $${name}`}
        className="absolute inset-0 rounded-2xl bg-transparent border-0 cursor-pointer hover:bg-white/[0.02]"
      />
      <span className="pointer-events-none shrink-0 w-[44px] h-[44px]">
        <TokenIcon icon={r.icon} sym={r.title} size={44} />
      </span>
      <span className="flex flex-col min-w-0 flex-1 pointer-events-none">
        <span className="text-base leading-6 font-extrabold text-white truncate">${name}</span>
        <span className="text-xs leading-[18px] h-[18px] truncate" style={{ color: MUTED }} data-testid="buy-price">
          {!listings ? (
            'Checking price…'
          ) : price ? (
            <>
              <span className="font-bold text-white">{price}</span>
              {tokens !== null && ` for ${compactCount(tokens)}`}
            </>
          ) : (
            'Not for sale'
          )}
        </span>
      </span>
      <span className="-mx-2 shrink-0">
        <PublicRoomIcon name={name} onClick={() => onRoom(r.ref.id)} />
      </span>
      {canBuy ? (
        <button
          type="button"
          onClick={() => onBuy(r)}
          aria-label={`Buy $${name}${price ? ` from ${price}` : ''}`}
          className={`${SLOT} relative z-10 border-0 cursor-pointer`}
          style={{ background: GOLD, color: '#000' }}
        >
          Buy
        </button>
      ) : listings ? (
        <button
          type="button"
          onClick={() => onOpen(r)}
          aria-label={`View $${name}`}
          className={`${SLOT} relative z-10 bg-transparent cursor-pointer`}
          style={{ border: `1px solid ${LINE}`, color: MUTED }}
        >
          View
        </button>
      ) : (
        <span className={SLOT} style={{ background: 'rgba(255,255,255,0.04)' }} aria-hidden />
      )}
    </CardShell>
  );
};

export const TokenBoard = ({
  list,
  rate,
  onOpen: onOpenIn,
  onBuy: onBuyIn,
  settled = true,
  orderKey = '',
}: {
  list: HotRoom[];
  rate: number;
  /** Open a token; default: the Exchange trade screen. */
  onOpen?: (r: HotRoom) => void;
  /** Buy a token; default: the trade screen at its Buy panel (rowActions.buyRoute), the existing buy flow. */
  onBuy?: (r: HotRoom) => void;
  /** The list's ranking has finished. Until then (at most SETTLE_MS) the board shows placeholders. */
  settled?: boolean;
  /** Changes when the user changes a filter or search: cards are placed afresh. Data updates never move cards. */
  orderKey?: string;
}) => {
  const navigate = useNavigate();
  const openRoom = useOpenPublicRoom();
  const onOpen = onOpenIn ?? ((r: HotRoom) => navigate(tradeRoute(r.ref.id)));
  const onBuy = onBuyIn ?? ((r: HotRoom) => navigate(buyRoute(r.ref.id)));
  const [markets, setMarkets] = useState<Record<string, Listing[]>>(() => Object.fromEntries(knownListings));
  const [shown, setShown] = useState(PAGE);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), SETTLE_MS);
    return () => clearTimeout(t);
  }, []);
  const ready = settled || waited;

  // Card order: placed once (for sale first by what is known then), then never moved (buyPrice.stableOrder).
  const byId = new Map(list.map((r) => [r.ref.id, r]));
  const ids = list.map((r) => r.ref.id);
  const placed = useRef<{ seen: string[] | null; key: string }>({ seen: null, key: orderKey });
  if (ready && list.length) {
    const reset = placed.current.seen === null || placed.current.key !== orderKey;
    const known = (id: string): SaleState => {
      const l = cardListings(id, markets);
      if (l) return saleState(l);
      return (byId.get(id)?.newListings ?? 0) > 0 ? 'for-sale' : 'checking';
    };
    placed.current = { seen: stableOrder(placed.current.seen, ids, reset, known), key: orderKey };
  }
  const order = placed.current.seen ? shownOrder(placed.current.seen, ids) : [];
  const page = order.slice(0, shown).map((id) => byId.get(id)!);
  const visibleKey = page.map((r) => r.ref.id).join(',');

  // Listings for the cards on screen, four at a time, once per card per visit. A card with a known price keeps
  // showing it while this refreshes; a card only re-renders when its listings actually changed.
  const fetched = useRef(new Set<string>());
  useEffect(() => {
    let live = true;
    const done = fetched.current;
    const queue = page.filter((r) => !done.has(r.ref.id) && !isDirectoryOnly(r.ref.id));
    queue.forEach((r) => done.add(r.ref.id));
    const worker = async () => {
      for (let r = queue.shift(); r && live; r = queue.shift()) {
        const id = r.ref.id;
        const m = await roomMarket(r.ref).catch(() => null);
        if (!m) {
          // A failed read keeps the last known price; with none, the card says "Not for sale" rather than spin.
          if (!knownListings.has(id)) setMarkets((x) => (x[id] ? x : { ...x, [id]: [] }));
          continue;
        }
        // roomMarket answers an empty market when its read fails: don't let that wipe a price we already showed
        // (the token page reads the market afresh before any buy).
        if (!m.listings.length && knownListings.get(id)?.length) continue;
        knownListings.set(id, m.listings);
        // Even after a re-run started: this card is marked fetched, so its answer must still land.
        setMarkets((x) => (sameListings(x[id], m.listings) ? x : { ...x, [id]: m.listings }));
      }
    };
    void Promise.all([worker(), worker(), worker(), worker()]);
    return () => {
      live = false;
      // Not finished: let the next run pick these up.
      for (const r of queue) done.delete(r.ref.id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleKey]);

  return (
    <div className="flex flex-col gap-3 w-full min-w-0">
      <p className="text-xs m-0" style={{ color: MUTED }} data-testid="risk-line">
        {RISK_LINE}
      </p>
      <div className="grid gap-2 grid-cols-1 sm:grid-cols-2 xl:grid-cols-3" role="list" aria-label="Tokens">
        {!ready || !page.length
          ? Array.from({ length: 6 }, (_, i) => <SkeletonCard key={i} />)
          : page.map((r) => (
              <TokenCard
                key={r.ref.id}
                r={r}
                listings={cardListings(r.ref.id, markets)}
                rate={rate}
                onOpen={onOpen}
                onBuy={onBuy}
                onRoom={openRoom}
              />
            ))}
      </div>
      {ready && order.length > shown && (
        <button
          type="button"
          onClick={() => setShown((n) => n + PAGE)}
          className="w-full min-h-[44px] rounded-xl text-sm font-bold bg-transparent cursor-pointer"
          style={{ border: `1px solid ${LINE}`, color: GOLD }}
        >
          Show more ({order.length - shown})
        </button>
      )}
    </div>
  );
};
