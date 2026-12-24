import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { AtSign, LayoutGrid, List, MessageCircle, Search, Star } from 'lucide-react';
import { cachedExchangeRate, fetchExchangeRate } from '../../utils/wallet';
import { sendMessageAsync } from '../../utils/chromeHelpers';
import { YoursEventName } from '../../inject';
import {
  hotBoard,
  mergeTokenBoard,
  roomMarket,
  tokenDirectory,
  type DirectoryToken,
  type HotRoom,
} from '../market/indexer';
import { safety, refreshSafety } from '../market/safety';
import { requestMarketToken, takeMarketToken } from '../chat/nav';
import { MyTokenListings } from '../sell/MyTokenListings';
import { MARKET_ENABLED, PLACEMENT_ENABLED, SWAP_ENABLED } from '../storeBuild';
/** Exchange › Shares: restricted, no trading (bShares). bWalletX only; dropped from the store bundle. */
const SharesMarket = PLACEMENT_ENABLED ? lazy(() => import('../placement/SharesMarket')) : null;
import { useTabHome } from '../tabs/useTabHome';
import { TradeView } from './TradeView';
import { directoryEntry, isDirectoryOnly } from './directoryOnly';
import { DirectoryCard } from './DirectoryCard';
import { UkTokenCard, UkTokenDirectory } from './UkTokenCard';
import { GamesMarket } from '../games/GamesMarket';
import { openDappBrowser } from '../dappBrowser';
import { UkApps } from '../market/UkApps';
import { VOUCHERS_URL } from '../market/vouchersUrl';
import { STORE_EXCHANGE_TABS, UK_EXCHANGE_TABS } from './ukShape';
import { useExchangeShape, useRegionStatus } from '../region/useRegion';
import { RegionBlocked } from '../region/RegionGate';
import { groupByTicker, normTicker, shortTokenId } from '../tokens/tokenIdentity';
import { TokenIcon } from './TokenIcon';
import { HiddenChip, TokenSwipeRow } from './TokenRowActions';
import { AlbumBar } from '../albums/AlbumSheets';
import { ALL_VIEW, filterView, liveView, viewCounts, type AlbumView } from '../albums/albums';
import { arrangeRows, hiddenCount } from './rowPrefs';
import { exchangeKey, useTokenRowActions } from './useTokenRowActions';
import { Sparkline } from './PriceChart';
import { chartSeries } from './chartSeries';
import { OpnsMarket } from './OpnsMarket';
import { PodcastMarket } from './PodcastMarket';
import { MoviesMarket } from './MoviesMarket';
import { MemepoolMarket } from './MemepoolMarket';
import { TokenBoard } from './TokenBoard';
import { LaunchpadPanel } from '../market/launchpad/LaunchpadPanel';
import { LaunchCoin } from './launch/LaunchCoin';
import { FilterBar, PlatformPage, PlatformsView } from './Categories';
import { useRegistry } from './registry/useRegistry';
import { categoryLabel, filterSearch, matches, parseFilter, type Filter } from './registry/catalog';
import { domainTokens } from './domainTokens';
import type { Registry } from './registry/registry';
import {
  EXCHANGE_ROUTE,
  bsvLabel,
  chainTip,
  changeLabel,
  dayStats,
  exchangeView,
  fiatLabel,
  loadFavs,
  platformRoute,
  loadHistory,
  toggleFav,
  tokenTrades,
  tradeRoute,
  unitPriceLabel,
  type DayStats,
  type Trade,
} from './exchangeData';
import { BPulse } from '../../components/BPulse';

// Swap: only a link to ChangeNOW's own site; its chunk is dropped from a store build (SWAP_ENABLED).
const SwapLinkCard = SWAP_ENABLED ? lazy(() => import('../swap/SwapLinkCard')) : null;
// NFTs, collections, tickets, strategies and contracts keep their screens (the old Market page).
const MarketPage = lazy(() => import('../market/MarketPage'));

const GOLD = 'var(--bw-accent)';
/** The pulsing b; "Loading X…" becomes its screen-reader label, any other text (e.g. "Looking for…") shows under it. */
const Loading = ({ text }: { text: string }) =>
  /^Loading\b/.test(text) ? (
    <div className="flex justify-center py-8">
      <BPulse size={20} label={text.replace(/…$/, '')} />
    </div>
  ) : (
    <div className="flex flex-col items-center gap-2 py-8 text-sm text-center" style={{ color: '#98A2B3' }}>
      <BPulse size={20} label={text.replace(/…$/, '')} />
      <span aria-hidden>{text}</span>
    </div>
  );
const GREEN = '#A1FF8B';
const RED = '#FF6B6B';
const MUTED = '#98A2B3';
/** Markets row columns: favourite · token · price · 24h (+ volume · for sale from md). */
const ROW_GRID =
  'grid items-center gap-x-2 grid-cols-[36px_minmax(0,1fr)_96px_56px] md:grid-cols-[36px_minmax(0,1fr)_120px_64px_110px_80px]';

const VIEW_KEY = 'bwallet.exchange.view';

type RowStats = { floor: number | null; live: number; stats: DayStats; trades: Trade[] };

/** Live BSV price (USD per BSV), re-read every minute while the Exchange is open. */
const useRate = () => {
  const [rate, setRate] = useState(cachedExchangeRate);
  useEffect(() => {
    let live = true;
    const read = () =>
      fetchExchangeRate('main')
        .then((r) => live && r > 0 && setRate(r))
        .catch(() => undefined);
    void read();
    const t = setInterval(read, 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  return rate;
};

/** The wallet's own BSV receive address, for the Swap card's "Copy my BSV address" ('' → it says so). */
const swapAddress = async (): Promise<string> => {
  try {
    const r = await Promise.race([
      sendMessageAsync<{ success: boolean; data?: string }>({ action: YoursEventName.GET_RECEIVE_ADDRESS }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000)),
    ]);
    return r?.success && r.data ? r.data : '';
  } catch {
    return '';
  }
};

const tokenSafe = (r: HotRoom) =>
  !safety().check({ ids: [r.ref.id], collectionId: null, texts: [r.title, r.subtitle], map: r.map }).blocked;

/** The 1Sat token board (trending, then the overlay's active tokens), safe tokens only; null while loading. */
const useBoard = (registry: Registry | null, wanted: boolean): { board: HotRoom[] | null; settled: boolean } => {
  const [rooms, setRooms] = useState<HotRoom[] | null>(null);
  // The ranking has finished (or failed): the card board waits for it so cards don't reshuffle as it fills in.
  const [settled, setSettled] = useState(false);
  const [directory, setDirectory] = useState<DirectoryToken[] | null>(null);
  const [started, setStarted] = useState(false);
  if (wanted && !started) setStarted(true);
  useEffect(() => {
    if (!started) return;
    void refreshSafety();
    void tokenDirectory()
      .then(setDirectory)
      .catch(() => setDirectory([]));
    hotBoard((p) => setRooms(p))
      .then(setRooms)
      .catch(() => setRooms([]))
      .finally(() => setSettled(true));
  }, [started]);
  const board = useMemo(
    () =>
      rooms === null && directory === null
        ? null
        : mergeTokenBoard(rooms ?? [], directory ?? []).filter(
            (r) => r.ref.kind === 'bsv21' && tokenSafe(r) && !registry?.hidden.has(r.ref.id),
          ),
    [rooms, directory, registry],
  );
  return { board, settled };
};

/** Markets: every active BSV-21 token with price, 24h change and volume; categories, platforms, tags, search, favourites. */
const Markets = ({
  rate,
  favs,
  onFav,
  board,
  settled,
  registry,
}: {
  rate: number;
  favs: string[];
  onFav: (id: string) => void;
  board: HotRoom[] | null;
  /** The board's ranking has finished (useBoard). */
  settled: boolean;
  registry: Registry | null;
}) => {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const filter = useMemo(() => parseFilter(search), [search]);
  const setFilter = (f: Filter) => navigate(`${pathname}${filterSearch(f, search)}`, { replace: true });
  const [extra, setExtra] = useState<Record<string, RowStats>>({});
  const [q, setQ] = useState('');
  const [onlyFavs, setOnlyFavs] = useState(false);
  // "My rooms": tokens this wallet holds, i.e. the token rooms it can enter (gate = hold ≥ 1).
  const [onlyMine, setOnlyMine] = useState(false);
  // Names replaces the old Friends filter (owner, 15 Oct 2026): names are the market, people aren't.
  const openNames = () => navigate(`${EXCHANGE_ROUTE}/names`);
  const shares = !!SharesMarket && new URLSearchParams(search).get('shares') === '1';
  const setShares = (on: boolean) => {
    const sp = new URLSearchParams(search);
    if (on) sp.set('shares', '1');
    else sp.delete('shares');
    const s = sp.toString();
    navigate(`${pathname}${s ? `?${s}` : ''}`, { replace: true });
  };
  const [shown, setShown] = useState(40);
  // Cards (the token board, default) or the compact price list; remembered on this device.
  const [cardsView, setCardsView] = useState(() => {
    try {
      return localStorage.getItem(VIEW_KEY) !== 'list';
    } catch {
      return true;
    }
  });
  const pickView = (cards: boolean) => {
    setCardsView(cards);
    try {
      localStorage.setItem(VIEW_KEY, cards ? 'cards' : 'list');
    } catch {
      /* private mode */
    }
  };
  const rowActions = useTokenRowActions();
  const { prefs, held: heldIds, albums, updateAlbums } = rowActions;
  const [showHidden, setShowHidden] = useState(false);
  // The user's folders (albums.ts), shared with the wallet's token list.
  const [pickedFolder, setFolder] = useState<AlbumView>(ALL_VIEW);
  const folder = liveView(albums, pickedFolder);

  const all = useMemo(() => board ?? [], [board]);
  // Domain tokens (Mint › "A domain"), looked for once the filter grid opens or Domains is picked.
  const [domainsWanted, setDomainsWanted] = useState(false);
  const [domains, setDomains] = useState<Map<string, string> | null>(null);
  const idsKey = all.map((r) => r.ref.id).join(',');
  useEffect(() => {
    if (!(domainsWanted || filter.domains) || !idsKey) return;
    let live = true;
    void domainTokens(idsKey.split(','))
      .then((m) => live && setDomains(m))
      .catch(() => live && setDomains(new Map()));
    return () => {
      live = false;
    };
  }, [domainsWanted, filter.domains, idsKey]);
  const labels = useMemo(
    () =>
      registry
        ? all.map((r) => {
            const l = registry.labels(r.ref.id);
            const domain = domains?.get(r.ref.id);
            return domain ? { ...l, domain } : l;
          })
        : [],
    [all, registry, domains],
  );
  const list = useMemo(() => {
    const raw = q.trim().toLowerCase();
    // "#tag" or "tag:x" searches tags; anything else matches the symbol/id or a tag.
    const tagQ = /^(#|tag:)/.test(raw) ? raw.replace(/^(#|tag:)/, '') : '';
    const needle = tagQ ? '' : raw.replace(/^\$/, '');
    const hits = all.filter((r, i) => {
      const l = labels[i];
      if (filter.domains && !domains?.has(r.ref.id)) return false;
      if (l && !matches(l, { ...filter, tag: tagQ || filter.tag })) return false;
      return (
        (!onlyFavs || favs.includes(r.ref.id)) &&
        (!onlyMine || !!heldIds?.has(r.ref.id.replace('.', '_').toLowerCase())) &&
        (!needle ||
          r.title.toLowerCase().replace(/^\$/, '').includes(needle) ||
          r.ref.id.startsWith(needle) ||
          !!l?.tags.some((t) => t.startsWith(needle)))
      );
    });
    // Pinned first (right swipe), then favourites, then the board's own order (trending, then most used).
    const byFav = [...hits.filter((r) => favs.includes(r.ref.id)), ...hits.filter((r) => !favs.includes(r.ref.id))];
    const inFolder = folder.kind === 'album' ? filterView(byFav, (r) => exchangeKey(r.ref.id), albums, folder) : byFav;
    return arrangeRows(inFolder, (r) => r.ref.id, prefs, showHidden);
  }, [all, labels, domains, filter, q, onlyFavs, onlyMine, heldIds, favs, prefs, showHidden, folder, albums]);
  const folderCounts = useMemo(
    () => ({ ...viewCounts(all, (r) => exchangeKey(r.ref.id), albums), hidden: 0 }),
    [all, albums],
  );
  const nHidden = useMemo(() => hiddenCount(all, (r) => r.ref.id, prefs), [all, prefs]);
  // The list view loads its own row stats; the card board loads its own prices (TokenBoard), so none here.
  const visible = useMemo(() => (cardsView ? [] : list.slice(0, shown)), [cardsView, list, shown]);
  // Tickers more than one token uses: those rows show their short token id so copies can be told apart.
  const shared = useMemo(() => {
    const out = new Set<string>();
    for (const [t, g] of groupByTicker(all.map((r) => ({ id: r.ref.id, ticker: r.title }))))
      if (g.length > 1) out.add(t);
    return out;
  }, [all]);

  // Price, listings and 24h stats for the rows on screen, a few at a time (cached by the indexer).
  const visibleKey = visible.map((r) => r.ref.id).join(',');
  useEffect(() => {
    let live = true;
    // Directory-only tokens (directoryOnly.ts): their market is never read, so their row shows no price.
    const todo = visible.filter((r) => !extra[r.ref.id] && !isDirectoryOnly(r.ref.id));
    void (async () => {
      const tip = await chainTip();
      const queue = [...todo];
      const worker = async () => {
        for (let r = queue.shift(); r && live; r = queue.shift()) {
          const ref = r.ref;
          const [m, trades] = await Promise.all([roomMarket(ref).catch(() => null), tokenTrades(ref.id)]);
          if (!live) return;
          setExtra((e) => ({
            ...e,
            [ref.id]: { floor: m?.floorSats ?? null, live: m?.live ?? 0, stats: dayStats(trades, tip), trades },
          }));
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleKey]);

  const loading = board === null;
  return (
    <div className="flex flex-col gap-3 w-full">
      <div className="flex gap-2 items-center">
        <label className="flex-1 flex items-center gap-2 rounded-xl bg-[var(--bw-surface)] border border-[#2b2f36] px-3 py-2">
          <Search size={16} color={MUTED} />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search tokens ($SYMBOL, id or #tag)"
            className="flex-1 bg-transparent border-0 outline-none text-sm text-white"
          />
        </label>
        <button
          type="button"
          onClick={() => setOnlyFavs((v) => !v)}
          aria-pressed={onlyFavs}
          className="flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-bold border cursor-pointer"
          style={{
            background: onlyFavs ? '#2a2100' : '#17191E',
            borderColor: onlyFavs ? GOLD : '#2b2f36',
            color: GOLD,
          }}
        >
          <Star size={14} color={GOLD} fill={onlyFavs ? GOLD : 'none'} /> Favourites
        </button>
        <button
          type="button"
          onClick={() => setOnlyMine((v) => !v)}
          aria-pressed={onlyMine}
          className="flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-bold border cursor-pointer"
          style={{
            background: onlyMine ? '#2a2100' : '#17191E',
            borderColor: onlyMine ? GOLD : '#2b2f36',
            color: GOLD,
          }}
        >
          <MessageCircle size={14} color={GOLD} /> My rooms
        </button>
        <button
          type="button"
          onClick={openNames}
          className="flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-bold border cursor-pointer"
          style={{ background: '#17191E', borderColor: '#2b2f36', color: GOLD }}
        >
          <AtSign size={14} color={GOLD} /> Names
        </button>
      </div>

      {registry && labels.length > 0 && (
        <FilterBar
          labels={labels}
          filter={filter}
          registry={registry}
          onChange={setFilter}
          onNames={openNames}
          shares={shares}
          onShares={SharesMarket ? setShares : undefined}
          domainsKnown={domains !== null}
          onOpen={() => setDomainsWanted(true)}
        />
      )}
      {!shares && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-xl border border-[#2b2f36] overflow-hidden" role="group" aria-label="Layout">
            {(
              [
                [true, 'Cards', LayoutGrid],
                [false, 'List', List],
              ] as const
            ).map(([v, label, Icon]) => (
              <button
                key={label}
                type="button"
                aria-pressed={cardsView === v}
                onClick={() => pickView(v)}
                className="flex items-center gap-1.5 min-h-[44px] px-3 text-xs font-bold border-0 cursor-pointer"
                style={{ background: cardsView === v ? '#2a2100' : '#17191E', color: cardsView === v ? GOLD : MUTED }}
              >
                <Icon size={14} /> {label}
              </button>
            ))}
          </div>
          <HiddenChip count={nHidden} on={showHidden} onToggle={() => setShowHidden((v) => !v)} />
        </div>
      )}
      {!shares && albums.albums.length > 0 && (
        <AlbumBar
          state={albums}
          update={updateAlbums}
          view={folder.kind === 'hidden' ? ALL_VIEW : folder}
          onView={setFolder}
          counts={folderCounts}
          word="folder"
        />
      )}
      {shares && SharesMarket ? (
        <Suspense fallback={null}>
          <SharesMarket />
        </Suspense>
      ) : (
        <>
          {loading ? (
            <Loading text="Loading markets…" />
          ) : filter.domains && domains === null ? (
            <Loading text="Looking for domain tokens…" />
          ) : !list.length ? (
            <p className="text-sm text-center py-8" style={{ color: MUTED }}>
              {showHidden
                ? 'Nothing hidden.'
                : filter.domains
                  ? 'No domain tokens yet. Own a domain? Mint its token with Mint › A domain.'
                  : onlyMine
                    ? 'Buy a token to join its room; it shows here.'
                    : onlyFavs
                      ? 'Star a token to keep it here.'
                      : 'No tokens match.'}
            </p>
          ) : cardsView ? (
            <TokenBoard
              list={list}
              rate={rate}
              settled={settled}
              orderKey={JSON.stringify([q, onlyFavs, onlyMine, filter, folder, showHidden, favs])}
            />
          ) : (
            <div className="rounded-2xl bg-[var(--bw-surface)] border border-[#2b2f36] overflow-hidden">
              <div className="w-full text-sm" role="list" aria-label="Tokens">
                <div className={`${ROW_GRID} text-xs font-semibold py-2`} style={{ color: MUTED }} aria-hidden>
                  <span />
                  <span className="text-left">Token</span>
                  <span className="text-right">Price / token</span>
                  <span className="text-right">24h</span>
                  <span className="text-right hidden md:block">24h volume</span>
                  <span className="text-right hidden md:block pr-3">For sale</span>
                </div>
                {visible.map((r) => {
                  const dir = isDirectoryOnly(r.ref.id);
                  const x = dir ? undefined : extra[r.ref.id];
                  const price = x?.stats?.last ?? x?.floor ?? null;
                  const ch = x?.stats?.change ?? null;
                  const fav = favs.includes(r.ref.id);
                  return (
                    <div key={r.ref.id} role="listitem" className="border-t border-[#2b2f36]">
                      <TokenSwipeRow {...rowActions.rowFor(r.ref.id, r.title)} title={r.title} rowId={r.ref.id}>
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => navigate(tradeRoute(r.ref.id))}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') navigate(tradeRoute(r.ref.id));
                          }}
                          className={`${ROW_GRID} min-h-[48px] cursor-pointer bg-[var(--bw-surface)] hover:bg-[#1e2127]`}
                        >
                          <span className="pl-2">
                            <button
                              type="button"
                              data-swipe-ignore
                              aria-label={fav ? 'Remove from favourites' : 'Add to favourites'}
                              onClick={(e) => {
                                e.stopPropagation();
                                onFav(r.ref.id);
                              }}
                              className="w-7 h-7 grid place-items-center bg-transparent border-0 cursor-pointer"
                            >
                              <Star size={15} color={GOLD} fill={fav ? GOLD : 'none'} />
                            </button>
                          </span>
                          <span className="py-2 min-w-0">
                            <span className="flex items-center gap-2 min-w-0">
                              <TokenIcon icon={r.icon} sym={r.title} size={28} />
                              <span className="flex flex-col min-w-0">
                                <span className="font-bold text-white truncate max-w-[160px]">{r.title}</span>
                                {shared.has(normTicker(r.title)) && (
                                  <span className="text-[10px] font-mono" style={{ color: MUTED }}>
                                    {shortTokenId(r.ref.id)}
                                  </span>
                                )}
                              </span>
                              {x && (
                                <span className="ml-auto hidden sm:inline-flex">
                                  <Sparkline series={chartSeries(x.trades.slice(-30), { lowestAsk: x.floor })} />
                                </span>
                              )}
                              {registry && (
                                <span className="text-[11px] hidden md:inline" style={{ color: MUTED }}>
                                  {categoryLabel(registry.labels(r.ref.id).category)}
                                </span>
                              )}
                            </span>
                          </span>
                          <span className="text-right text-white whitespace-nowrap">
                            {dir ? 'Not priced' : x ? (price === null ? '—' : unitPriceLabel(price)) : '…'}
                            {price !== null && fiatLabel(price, rate) && (
                              <span className="block text-[11px]" style={{ color: MUTED }}>
                                {fiatLabel(price, rate)}
                              </span>
                            )}
                          </span>
                          <span
                            className="text-right font-semibold whitespace-nowrap"
                            style={{ color: ch === null ? MUTED : ch >= 0 ? GREEN : RED }}
                          >
                            {dir ? '—' : x ? changeLabel(ch) : '…'}
                          </span>
                          <span className="text-right text-white whitespace-nowrap hidden md:block">
                            {dir ? '—' : x?.stats ? (x.stats.volume ? bsvLabel(x.stats.volume) : '—') : '…'}
                          </span>
                          <span className="text-right whitespace-nowrap hidden md:block pr-3" style={{ color: MUTED }}>
                            {dir ? '—' : x ? x.live : '…'}
                          </span>
                        </div>
                      </TokenSwipeRow>
                    </div>
                  );
                })}
              </div>
              {list.length > shown && (
                <button
                  type="button"
                  onClick={() => setShown((n) => n + 40)}
                  className="w-full py-3 text-xs font-bold border-0 bg-transparent cursor-pointer"
                  style={{ color: GOLD }}
                >
                  Show more ({list.length - shown})
                </button>
              )}
            </div>
          )}
          <p className="text-[11px]" style={{ color: MUTED }}>
            {cardsView
              ? 'Prices are recent 1Sat trades. Market cap = last trade × supply not burned, shown only with 3+ trades in 30 days; otherwise "Thin market". 24h = the last 144 blocks.'
              : 'Prices are live 1Sat listings and recent trades. 24h = the last 144 blocks. Swipe a row left for Buy, Sell and Chat, right to Pin or Hide (or long-press it for everything, with Info).'}
          </p>
          {rowActions.sheet}
        </>
      )}
    </div>
  );
};

/** My orders: your token listings and your buys made here (this device). */
const Orders = () => {
  const navigate = useNavigate();
  const buys = loadHistory();
  const rowActions = useTokenRowActions();
  return (
    <div className="flex flex-col gap-4 w-full max-w-[720px]">
      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-bold text-white m-0">Open orders</h2>
        <MyTokenListings emptyText="You have no token listings. Open a token and tap Sell to list some." />
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-bold text-white m-0">Buys</h2>
        {!buys.length ? (
          <p className="text-xs" style={{ color: MUTED }}>
            Tokens you buy in the Market show here.
          </p>
        ) : (
          buys.slice(0, 30).map((b) => (
            <TokenSwipeRow
              key={b.txid}
              actions={rowActions.actionsFor(b.tokenId, b.amountLabel)}
              menuActions={[...rowActions.actionsFor(b.tokenId, b.amountLabel), rowActions.infoAction(b.tokenId)]}
              title={b.amountLabel}
              rowId={b.txid}
            >
              <button
                type="button"
                onClick={() => navigate(tradeRoute(b.tokenId))}
                className="w-full flex justify-between items-center rounded-xl bg-[var(--bw-surface)] border border-[#2b2f36] px-3 py-2.5 text-left cursor-pointer"
              >
                <span className="text-sm text-white min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                  {b.amountLabel}
                </span>
                <span className="text-xs shrink-0" style={{ color: MUTED }}>
                  {bsvLabel(b.totalSats)} · {new Date(b.at).toLocaleDateString()}
                </span>
              </button>
            </TokenSwipeRow>
          ))
        )}
        {rowActions.sheet}
      </section>
    </div>
  );
};

/**
 * The Market page (every build since 9 Dec 2026, storeBuild.ts MARKET_PAGE_ENABLED; a store build gets the browse-only
 * tabs, STORE_EXCHANGE_TABS): Markets · Swap · OpNS names ·
 * My orders · Collectibles, and /exchange/<token> to trade one token. Router paths live under /m/exchange (publicUrl.ts maps
 * them to /exchange…).
 *
 * UK shape (region.ts exchangeShape 'uk': the UK or an unknown region; ruling of 4 Dec 2026, ukShape.ts): the page
 * shows with Markets as a token directory (names only, alphabetical), a token opening its UkTokenCard (no price, no
 * Buy / Sell, "Contact the issuer" for verified over-18s), and Names, Podcasts and Collectibles trading normally. The
 * other tabs are left out; a deep link to one gets the plain not-available screen.
 */
const ExchangePage = () => {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const rest = pathname.startsWith(EXCHANGE_ROUTE) ? pathname.slice(EXCHANGE_ROUTE.length) : '';
  const view = exchangeView(rest);
  const rate = useRate();
  const uk = useExchangeShape() === 'uk';
  const region = useRegionStatus();
  const [favs, setFavs] = useState<string[]>(loadFavs);
  const onFav = useCallback((id: string) => setFavs((f) => toggleFav(f, id)), []);
  useTabHome('market', () => navigate(EXCHANGE_ROUTE));
  const registry = useRegistry();
  const { board, settled: boardSettled } = useBoard(
    registry,
    view.tab === 'markets' ||
      view.tab === 'games' ||
      view.tab === 'platforms' ||
      view.tab === 'platform' ||
      (uk && view.tab === 'trade'),
  );

  // "Buy in Market" from a token room in Chat: tokens open their trade screen, collections the Collectibles tab.
  useEffect(() => {
    const want = takeMarketToken();
    if (!want) return;
    if (want.kind === 'bsv21') navigate(tradeRoute(want.id), { replace: true });
    else {
      requestMarketToken(want);
      navigate(`${EXCHANGE_ROUTE}/collectibles`, { replace: true });
    }
  }, [navigate]);

  // `url`: opens a site instead of a tab here (bVoucherX's market; RB, 24 Dec 2026: "vouchers should be in the market").
  const allTabs: { id: string; label: string; to?: string; url?: string }[] = [
    { id: 'markets', label: 'Markets', to: EXCHANGE_ROUTE },
    ...(MARKET_ENABLED ? [{ id: 'vouchers', label: 'Vouchers', url: VOUCHERS_URL }] : []),
    { id: 'games', label: 'Games', to: `${EXCHANGE_ROUTE}/games` },
    { id: 'bapps', label: 'bApps', to: `${EXCHANGE_ROUTE}/bapps` },
    ...(SwapLinkCard ? [{ id: 'swap', label: 'Swap', to: `${EXCHANGE_ROUTE}/swap` }] : []),
    { id: 'platforms', label: 'Platforms', to: platformRoute() },
    { id: 'names', label: 'Names', to: `${EXCHANGE_ROUTE}/names` },
    { id: 'movies', label: 'Movies', to: `${EXCHANGE_ROUTE}/movies` },
    { id: 'podcasts', label: 'Podcasts', to: `${EXCHANGE_ROUTE}/podcasts` },
    { id: 'memepool', label: 'Memepool', to: `${EXCHANGE_ROUTE}/memepool` },
    { id: 'launchpad', label: 'Launchpad', to: `${EXCHANGE_ROUTE}/launchpad` },
    { id: 'orders', label: 'My orders', to: `${EXCHANGE_ROUTE}/orders` },
    { id: 'more', label: 'Collectibles', to: `${EXCHANGE_ROUTE}/collectibles` },
  ];
  // A store build (one app, 9 Dec 2026) browses only: Markets and Collectibles, with no Buy (marketTradingEnabled).
  // MARKET_ENABLED is the literal store flag, so the trading tabs' code is not in a store bundle at all.
  const storeOk = (tab: string) => MARKET_ENABLED || STORE_EXCHANGE_TABS.has(tab);
  const tabs = allTabs.filter((t) => storeOk(t.id) && (!uk || UK_EXCHANGE_TABS.has(t.id)));
  const storeBlocked = view.tab !== 'trade' && !storeOk(view.tab);
  // UK: a deep link to a tab the UK shape leaves out (Swap, Launchpad, My orders…) gets the not-available screen.
  const ukBlocked = uk && view.tab !== 'trade' && !UK_EXCHANGE_TABS.has(view.tab);
  const ukTrade = uk && view.tab === 'trade' ? view.id : null;
  const ukRoom = ukTrade ? (board?.find((r) => r.ref.id === ukTrade) ?? null) : null;
  const ukDirectoryEntry = ukTrade ? directoryEntry(ukTrade) : null;
  const active =
    view.tab === 'trade'
      ? 'markets'
      : view.tab === 'platform'
        ? 'platforms'
        : view.tab === 'launch'
          ? 'launchpad'
          : view.tab;

  // A store build's deep link to a trading tab (Swap, Memepool, Launchpad…) lands on Markets instead.
  if (storeBlocked) return <Navigate to={EXCHANGE_ROUTE} replace />;

  return (
    <div
      className="bw-exchange flex w-full flex-col items-center overflow-y-auto pb-36"
      style={{ height: '100%', background: 'var(--bw-bg)' }}
    >
      <div className="w-full max-w-[1100px] px-4 pt-4 flex flex-col gap-4">
        <div className="flex items-end justify-between gap-3 flex-wrap">
          <h1 className="text-2xl font-extrabold text-white m-0">Market</h1>
          {/* No BSV price for a restricted visitor (same rule as the wallet's price charts, useChartsAllowed). */}
          {!uk && (
            <span className="text-xs" style={{ color: MUTED }}>
              BSV {rate > 0 ? fiatLabel(1e8, rate) : '…'}
            </span>
          )}
        </div>
        <nav className="flex flex-wrap gap-1 border-b border-[#2b2f36]" aria-label="Market">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => (t.url ? void openDappBrowser(t.url) : navigate(t.to ?? EXCHANGE_ROUTE))}
              aria-current={active === t.id ? 'page' : undefined}
              className="shrink-0 whitespace-nowrap px-3 py-2 text-sm font-bold bg-transparent border-0 cursor-pointer -mb-px"
              style={{
                color: active === t.id ? GOLD : MUTED,
                borderBottom: `2px solid ${active === t.id ? GOLD : 'transparent'}`,
              }}
            >
              {t.label}
            </button>
          ))}
        </nav>

        {ukBlocked && <RegionBlocked view={region === 'allowed' ? 'uk' : region} />}
        {uk &&
          view.tab === 'markets' &&
          (board === null ? (
            <Loading text="Loading the token directory…" />
          ) : (
            <UkTokenDirectory
              rows={board.map((r) => ({ id: r.ref.id, title: r.title, icon: r.icon }))}
              onOpen={(id) => navigate(tradeRoute(id))}
            />
          ))}
        {ukTrade &&
          (ukDirectoryEntry ? (
            <DirectoryCard entry={ukDirectoryEntry} onBack={() => navigate(EXCHANGE_ROUTE)} />
          ) : (
            <UkTokenCard
              tokenId={ukTrade}
              title={ukRoom?.title}
              icon={ukRoom?.icon}
              onBack={() => navigate(EXCHANGE_ROUTE)}
            />
          ))}
        {!uk && view.tab === 'markets' && (
          <Markets rate={rate} favs={favs} onFav={onFav} board={board} settled={boardSettled} registry={registry} />
        )}
        {MARKET_ENABLED &&
          !uk &&
          (view.tab === 'platforms' || view.tab === 'platform') &&
          (!registry || !board ? (
            <Loading text="Loading platforms…" />
          ) : view.tab === 'platform' ? (
            <PlatformPage slug={view.slug} registry={registry} board={board} />
          ) : (
            <PlatformsView registry={registry} board={board} />
          ))}
        {!uk && view.tab === 'trade' && (
          <TradeView
            id={view.id}
            rate={rate}
            fav={favs.includes(view.id)}
            onFav={() => onFav(view.id)}
            onBack={() => navigate(EXCHANGE_ROUTE)}
            onPick={(id) => navigate(tradeRoute(id))}
          />
        )}
        {/* Old swap links (/exchange/swap?…) land here too; nothing in the link is read. */}
        {MARKET_ENABLED && !uk && view.tab === 'swap' && (
          <Suspense fallback={<Loading text="Loading…" />}>
            {SwapLinkCard ? (
              <div className="w-full max-w-[560px]">
                <SwapLinkCard inline getAddress={swapAddress} />
              </div>
            ) : (
              <p className="text-sm" style={{ color: MUTED }}>
                Swap isn't available in this edition.
              </p>
            )}
          </Suspense>
        )}
        {MARKET_ENABLED && !uk && view.tab === 'orders' && <Orders />}
        {MARKET_ENABLED && view.tab === 'games' && (
          <GamesMarket tokens={board ?? []} onOpenToken={(r) => navigate(tradeRoute(r.ref.id))} uk={uk} />
        )}
        {MARKET_ENABLED && view.tab === 'bapps' && <UkApps />}
        {MARKET_ENABLED && view.tab === 'names' && <OpnsMarket rate={rate} />}
        {MARKET_ENABLED && !uk && view.tab === 'movies' && <MoviesMarket rate={rate} />}
        {MARKET_ENABLED && view.tab === 'podcasts' && <PodcastMarket rate={rate} />}
        {MARKET_ENABLED && !uk && view.tab === 'memepool' && <MemepoolMarket rate={rate} />}
        {/* In-app launchpad (owner, 14 Oct 2026: the Exchange must not send people to tokenblaster.lol). */}
        {MARKET_ENABLED && !uk && view.tab === 'launchpad' && <LaunchpadPanel />}
        {MARKET_ENABLED && !uk && view.tab === 'launch' && <LaunchCoin />}
      </div>
      {view.tab === 'more' && (
        <div className="w-full flex-1 min-h-[70vh]">
          <Suspense fallback={<Loading text="Loading collectibles…" />}>
            <MarketPage />
          </Suspense>
        </div>
      )}
    </div>
  );
};

export default ExchangePage;
