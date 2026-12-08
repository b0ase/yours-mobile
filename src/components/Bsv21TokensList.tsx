import { IssuerBadge } from '../mobile/issuer/IssuerBadge';
import { IndexChip } from '../mobile/tokens/IndexChip';
import { useOwnPersonalTokenId, useTokenIcon } from '../mobile/tokens/tokenIcon';
import { normId } from '../mobile/names/personalToken';
import { AnimatePresence, motion } from 'framer-motion';
import { Coins } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { DragDropContext, Draggable, Droppable, DropResult } from '@hello-pangea/dnd';
import { type Bsv21Balance } from '@1sat/actions';
import { useServiceContext } from '../hooks/useServiceContext';
import { ChromeStorageObject } from '../services/types/chromeStorage.types';
import { Theme } from '../theme.types';
import { BSV_DECIMAL_CONVERSION } from '../utils/constants';
import { tokenIconUrl } from '../mobile/tokens/officialTokens';
import { showAmount } from '../utils/format';
import { fetchExchangeRate } from '../utils/wallet';
import { AssetRow } from './AssetRow';
import { Show } from './Show';
import { IS_EXTENSION } from '../mobile/extension';
import { TokenSwipe } from '../mobile/wallet/TokenSwipe';
import { useNavigate } from 'react-router-dom';
import { SELL_ENABLED } from '../mobile/sell/sell';
import { marketTradingEnabled } from '../mobile/storeBuild';
import { buyRoute } from '../mobile/exchange/rowActions';
import { isDirectoryOnly } from '../mobile/exchange/directoryOnly';
import { useSellSheet } from '../mobile/sell/useSellSheet';
import { TokenRowPanel, rowPanelActions } from '../mobile/wallet/TokenRowPanel';
import { UndoToastHost } from '../mobile/swipe/undo';
import { arrange, useTokenRows } from '../mobile/wallet/tokenRows';
import { useAlbums } from '../mobile/albums/useAlbums';
import { AddToAlbumSheet, AlbumBar } from '../mobile/albums/AlbumSheets';
import { ALL_VIEW, filterView, liveView, tokenKey, viewCounts, type AlbumView } from '../mobile/albums/albums';
import { useListCoin } from '../mobile/wallet/useListCoin';
import { rowMatchesCoin } from '../mobile/wallet/cardFilter';
import { clearFocusedToken, getFocusedToken, hasFocusHost, setFocusedToken } from '../mobile/wallet/cardFocus';
import { useMarketAllowed } from '../mobile/region/useRegion';


type PriceData = {
  id: string;
  satPrice: number;
};

export type Bsv21TokensListProps = {
  tokens: Bsv21Balance[];
  theme: Theme;
  hideStatusLabels?: boolean;
  onTokenClick: (token: Bsv21Balance) => void;
  /** Swipe actions (phone and web wallet; not the extension). */
  onReceive?: () => void;
  onChat?: (token: Bsv21Balance) => void;
  onLock?: (token: Bsv21Balance) => void;
};

const getTokenName = (b: Bsv21Balance): string => b.sym || 'Null';

/** Your own personal token: pinned under BSV and MNEE, marked YOURS (owner, 4 Oct 2026). */
const YoursChip = () => (
  <span
    className="text-[9px] font-bold rounded px-1.5 py-0.5 mr-1.5"
    style={{ background: 'rgb(var(--bw-accent-rgb)/0.13)', color: 'var(--bw-accent)', letterSpacing: '0.04em' }}
  >
    YOURS
  </span>
);

/** Token icon: a personal token shows its creator's profile picture (mobile/tokens/tokenIcon). */
const TokenAssetRow = ({ t, usdBalance, still }: { t: Bsv21Balance; usdBalance: number; still?: boolean }) => {
  const icon = useTokenIcon(t.id, getTokenName(t), tokenIconUrl(t.id, getTokenName(t), t.icon));
  return (
    <AssetRow
      animate
      still={still}
      balance={Number(showAmount(t.all.confirmed, t.dec))}
      decimals={t.dec}
      showPointer={true}
      icon={icon.url}
      ticker={getTokenName(t)}
      subline={
        <span className="inline-flex items-center">
          {icon.own && <YoursChip />}
          <IssuerBadge tokenId={t.id} compact />
          {/* Own token 1Sat doesn't list yet: "Not indexed · Index" opens the pay sheet (mobile/tokens/IndexChip). */}
          <IndexChip tokenId={t.id} ticker={t.sym || getTokenName(t)} />
        </span>
      }
      usdBalance={usdBalance}
    />
  );
};

export const Bsv21TokensList = (props: Bsv21TokensListProps) => {
  const navigate = useNavigate();
  // UK gate (region/region.ts): no buying or selling for a restricted visitor (fail closed).
  const market = useMarketAllowed();
  const { tokens: tokensProp, theme, onTokenClick, hideStatusLabels = false } = props;
  const { chromeStorageService, apiContext } = useServiceContext();
  const [priceData, setPriceData] = useState<PriceData[]>([]);
  const [tokens, setTokens] = useState<Bsv21Balance[]>([]);
  const [exchangeRate, setExchangeRate] = useState<number>(0);
  const ownId = useOwnPersonalTokenId();
  // Sell opens the sell sheet right here (owner, 13 Nov 2026), not the trade screen's order book.
  const { openSell, sellSheet } = useSellSheet();

  useEffect(() => {
    const loadExchangeRate = async () => {
      const rate = await fetchExchangeRate(apiContext.chain, apiContext.wocApiKey);
      setExchangeRate(rate);
    };
    loadExchangeRate();
  }, [apiContext]);

  useEffect(() => {
    const loadSavedTokens = async () => {
      if (!tokensProp.length) {
        setTokens([]);
        return;
      }
      const { account } = chromeStorageService.getCurrentAccountObject();
      if (!account) return;
      const favoriteTokenIds = account?.settings?.favoriteTokens || [];

      const orderedTokens = favoriteTokenIds
        .map((id) => tokensProp.find((token) => token.id === id))
        .filter(Boolean) as Bsv21Balance[];

      // TODO: Re-implement token price fetching with new API
      const data: PriceData[] = [];
      // Favourites first, then every other held token (new ones, e.g. a fresh $NAME, must show too).
      const rest = tokensProp.filter((t) => !orderedTokens.includes(t));
      // Your own personal token always first, under BSV and MNEE.
      const all = [...orderedTokens, ...rest];
      const mine = all.filter((t) => ownId && normId(t.id) === ownId);
      setTokens([...mine, ...all.filter((t) => !mine.includes(t))]);
      // A directory-only token (exchange/directoryOnly.ts) never gets a price or a fiat value: balance only.
      setPriceData(data.filter((p) => !isDirectoryOnly(p.id)));
    };

    // Re-run when the parent's list changes (e.g. favorites edited in Manage Tokens).
    loadSavedTokens();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokensProp, ownId]);

  const handleOnDragEnd = async (result: DropResult) => {
    if (!result.destination) return;

    const reorderedTokens = Array.from(tokens);
    const [removed] = reorderedTokens.splice(result.source.index, 1);
    reorderedTokens.splice(result.destination.index, 0, removed);
    await saveOrder(reorderedTokens);
  };

  /** Persist the list order (this account's favoriteTokens, on this device). */
  const saveOrder = async (reorderedTokens: Bsv21Balance[]) => {
    setTokens(reorderedTokens);
    const { account } = chromeStorageService.getCurrentAccountObject();
    if (!account) return;
    const key: keyof ChromeStorageObject = 'accounts';

    const favoriteTokens = reorderedTokens.map((t) => t.id).filter((t) => t) as string[];

    const update: Partial<ChromeStorageObject['accounts']> = {
      [account.addresses.identityAddress]: {
        ...account,
        settings: {
          ...account.settings,
          favoriteTokens,
        },
      },
    };

    await chromeStorageService.updateNested(key, update);
  };

  // The MNEE / PNEEs balance card narrows the list to its coin (mobile/wallet/cardFilter.ts).
  const coin = useListCoin();
  const confirmedTokens = tokens.filter((t) => t.all.confirmed > 0n && rowMatchesCoin(t.id, coin));
  const pendingTokens = tokensProp.filter((d) => d.all.pending > 0n && rowMatchesCoin(d.id, coin));
  const rowsState = useTokenRows();
  // Folders (albums.ts, 24 Oct 2026): swipe right › Folder files a token; the folder row narrows the list.
  // Hiding a token stays Archive (Wallet › Hidden tokens).
  const [albums, updateAlbums] = useAlbums();
  const [pickedView, setView] = useState<AlbumView>(ALL_VIEW);
  const folderView = liveView(albums, pickedView);
  const [filing, setFiling] = useState<Bsv21Balance | null>(null);
  const usdOf = (t: Bsv21Balance) =>
    (priceData.find((p) => p.id === t.id)?.satPrice ?? 0) *
    (exchangeRate / BSV_DECIMAL_CONVERSION) *
    Number(showAmount(t.all.confirmed, t.dec));

  // Tap a row: it expands in place with its actions (owner, 13 Nov 2026), a second tap closes it. With the
  // balance cards on screen it also becomes the front card (owner, 15 Oct 2026; × or a swipe puts the normal card
  // back). Only one row is open at a time.
  const [expanded, setExpanded] = useState<string | null>(null);
  const toggleRow = (t: Bsv21Balance) => {
    if (expanded === t.id) {
      setExpanded(null);
      if (getFocusedToken()?.id === t.id) clearFocusedToken();
      return;
    }
    setExpanded(t.id);
    if (hasFocusHost()) openRow(t);
  };
  const openRow = (t: Bsv21Balance) => {
    if (!hasFocusHost()) return onTokenClick(t);
    const name = getTokenName(t);
    setFocusedToken({
      id: t.id,
      name,
      icon: tokenIconUrl(t.id, name, t.icon),
      amount: `${showAmount(t.all.confirmed, t.dec)} ${t.sym || name}`,
      qty: Number(t.all.confirmed) / 10 ** (t.dec ?? 0),
      symbol: t.sym || name,
      decimals: t.dec ?? 0,
      onSend: () => onTokenClick(t),
      onReceive: props.onReceive,
      onLock: props.onLock ? () => props.onLock?.(t) : undefined,
      onRoom: props.onChat ? () => props.onChat?.(t) : undefined,
    });
  };

  // Phone / web wallet: swipe actions, pinned group, archive, iPhone-style reorder (owner, 15 Oct 2026).
  if (!IS_EXTENSION && tokens.length > 0) {
    const folderKey = (t: Bsv21Balance) => tokenKey(t.id);
    const listed = confirmedTokens.filter((t) => !rowsState.archived.includes(t.id));
    const inFolder = folderView.kind === 'album' ? filterView(listed, folderKey, albums, folderView) : listed;
    const groups = arrange(inFolder, (t) => t.id, rowsState.pinned, rowsState.archived);
    const trading = market && marketTradingEnabled();
    const row = (t: Bsv21Balance) => {
      // A directory-only token (exchange/directoryOnly.ts): no Buy, no Sell; Send, Receive, Chat and Lock stay.
      const dir = isDirectoryOnly(t.id);
      const onSell =
        SELL_ENABLED && trading && !dir
          ? () =>
              void openSell(t.id, getTokenName(t), {
                tokenId: t.id,
                symbol: getTokenName(t),
                dec: t.dec,
                heldRaw: t.all.confirmed,
              })
          : undefined;
      const open = expanded === t.id;
      const panelId = `token-panel-${t.id}`;
      return (
        <>
          <TokenSwipe
            id={t.id}
            label={getTokenName(t)}
            pinned={rowsState.pinned.includes(t.id)}
            onSend={() => onTokenClick(t)}
            onReceive={() => props.onReceive?.()}
            onChat={() => props.onChat?.(t)}
            onLock={() => props.onLock?.(t)}
            onSell={onSell}
            onFolder={() => setFiling(t)}
          >
            <div
              role="button"
              tabIndex={0}
              aria-expanded={open}
              aria-controls={panelId}
              aria-label={`${getTokenName(t)}: ${open ? 'hide' : 'show'} actions`}
              style={{ display: 'flex', justifyContent: 'center', width: '100%' }}
              onClick={() => toggleRow(t)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  toggleRow(t);
                }
              }}
            >
              <TokenAssetRow t={t} usdBalance={usdOf(t)} still />
            </div>
          </TokenSwipe>
          {open && (
            <TokenRowPanel
              id={panelId}
              tokenId={t.id}
              balance={`${showAmount(t.all.confirmed, t.dec)} ${t.sym || getTokenName(t)}`}
              actions={rowPanelActions({
                onBuy: trading && !dir ? () => navigate(buyRoute(t.id)) : undefined,
                onSell,
                onSend: () => onTokenClick(t),
                onReceive: props.onReceive,
                onChat: props.onChat ? () => props.onChat?.(t) : undefined,
                onLock: props.onLock ? () => props.onLock?.(t) : undefined,
              })}
            />
          )}
        </>
      );
    };
    const label = (text: string) => (
      <div className="w-full px-5 pt-3 pb-1">
        <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: theme.color.global.gray }}>
          {text}
        </span>
      </div>
    );
    return (
      <div className="flex flex-col items-center w-full">
        {albums.albums.length > 0 && (
          <div className="w-full px-4 pt-2">
            <AlbumBar
              state={albums}
              update={updateAlbums}
              view={folderView.kind === 'hidden' ? ALL_VIEW : folderView}
              onView={setView}
              counts={{ ...viewCounts(listed, folderKey, albums), hidden: 0 }}
              word="folder"
            />
          </div>
        )}
        {folderView.kind === 'album' && !inFolder.length && (
          <p className="w-full px-5 pt-3 text-xs" style={{ color: theme.color.global.gray }}>
            Nothing in this folder yet. Swipe a token right and tap Folder.
          </p>
        )}
        {groups.pinned.length > 0 && (
          <>
            {label('Pinned')}
            {groups.pinned.map((t) => (
              <div key={t.id} className="w-full">
                {row(t)}
              </div>
            ))}
          </>
        )}
        {groups.pinned.length > 0 && groups.rest.length > 0 && label('Tokens')}
        {groups.rest.map((t) => (
          <div key={t.id} className="w-full">
            {row(t)}
          </div>
        ))}
        {pendingTokens.length > 0 && label('Pending')}
        {pendingTokens.map((b) => (
          <div
            key={b.id}
            style={{ display: 'flex', justifyContent: 'center', width: '100%' }}
            onClick={() => onTokenClick(b)}
          >
            <AssetRow
              animate
              balance={Number(showAmount(b.all.pending, b.dec))}
              decimals={b.dec}
              showPointer={true}
              icon={tokenIconUrl(b.id, getTokenName(b), b.icon)}
              ticker={getTokenName(b)}
              subline={
                <span className="inline-flex items-center">
                  <IssuerBadge tokenId={b.id} compact />
                  <IndexChip tokenId={b.id} ticker={b.sym || getTokenName(b)} />
                </span>
              }
              usdBalance={usdOf(b)}
            />
          </div>
        ))}
        {sellSheet}
        {/* Archived rows live in Wallet › Hidden tokens (HiddenTokens.tsx). */}
        {filing && (
          <AddToAlbumSheet
            state={albums}
            update={updateAlbums}
            keys={[tokenKey(filing.id)]}
            title={`Add ${getTokenName(filing)} to folder`}
            word="folder"
            noHide
            onClose={() => setFiling(null)}
          />
        )}
        <UndoToastHost />
      </div>
    );
  }

  return (
    <>
      <Show
        when={tokens.length > 0 || hideStatusLabels}
        whenFalseContent={
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex flex-col items-center justify-center mt-32 w-full gap-3"
          >
            <div
              className="flex items-center justify-center w-12 h-12 rounded-full"
              style={{ backgroundColor: theme.color.global.row }}
            >
              <Coins size={20} style={{ color: theme.color.global.gray }} />
            </div>
            <p className="text-sm text-center" style={{ color: theme.color.global.gray }}>
              {theme.settings.services.bsv21
                ? "You don't have any tokens"
                : 'Wallet configuration does not support tokens!'}
            </p>
          </motion.div>
        }
      >
        <DragDropContext onDragEnd={handleOnDragEnd}>
          <Droppable droppableId="bsv21-list">
            {(provided) => (
              <div
                ref={provided.innerRef}
                {...provided.droppableProps}
                className="flex flex-col items-center overflow-y-auto overflow-x-hidden w-full"
                style={hideStatusLabels ? undefined : { height: 'calc(100% - 4rem)' }}
              >
                {/* Confirmed section */}
                <Show when={!hideStatusLabels && confirmedTokens.length > 0}>
                  <div className="w-full px-5 pt-3 pb-1">
                    <span
                      className="text-[10px] font-semibold uppercase tracking-wider"
                      style={{ color: theme.color.global.gray }}
                    >
                      Confirmed
                    </span>
                  </div>
                </Show>

                <div className="w-full">
                  <AnimatePresence initial={false}>
                    {confirmedTokens.map(
                      (t, index) =>
                        t.id && (
                          <Draggable key={t.id} draggableId={t.id} index={index}>
                            {(provided, snapshot) => {
                              // While dragging, dnd sets position:fixed on the row. Inside a
                              // transformed ancestor (framer-motion) that resolves against the
                              // ancestor, so a held tap made the row jump to the top of the list
                              // and draw over it. Portal the dragged row to <body> instead.
                              const row = (
                              <div
                                ref={provided.innerRef}
                                {...provided.draggableProps}
                                {...provided.dragHandleProps}
                                style={{
                                  ...provided.draggableProps.style,
                                  display: 'flex',
                                  justifyContent: 'center',
                                  width: '100%',
                                }}
                                onClick={() => onTokenClick(t)}
                              >
                                <TokenAssetRow
                                  t={t}
                                  usdBalance={
                                    (priceData.find((p) => p.id === t.id)?.satPrice ?? 0) *
                                    (exchangeRate / BSV_DECIMAL_CONVERSION) *
                                    Number(showAmount(t.all.confirmed, t.dec))
                                  }
                                />
                              </div>
                              );
                              return snapshot.isDragging ? createPortal(row, document.body) : row;
                            }}
                          </Draggable>
                        ),
                    )}
                  </AnimatePresence>
                </div>

                {/* Pending section */}
                <Show when={pendingTokens.length > 0}>
                  <Show when={!hideStatusLabels}>
                    <div className="w-full px-5 pt-4 pb-1">
                      <span
                        className="text-[10px] font-semibold uppercase tracking-wider"
                        style={{ color: theme.color.global.gray }}
                      >
                        Pending
                      </span>
                    </div>
                  </Show>

                  <div className="w-full">
                    {pendingTokens.map((b) => (
                      <div
                        key={b.id}
                        style={{ display: 'flex', justifyContent: 'center', width: '100%' }}
                        onClick={() => onTokenClick(b)}
                      >
                        <AssetRow
                          animate
                          balance={Number(showAmount(b.all.pending, b.dec))}
                          decimals={b.dec}
                          showPointer={true}
                          icon={tokenIconUrl(b.id, getTokenName(b), b.icon)}
                          ticker={getTokenName(b)}
                          subline={
                            <span className="inline-flex items-center">
                              <IssuerBadge tokenId={b.id} compact />
                              <IndexChip tokenId={b.id} ticker={b.sym || getTokenName(b)} />
                            </span>
                          }
                          usdBalance={
                            (priceData.find((p) => p.id === b.id)?.satPrice ?? 0) *
                            (exchangeRate / BSV_DECIMAL_CONVERSION) *
                            Number(showAmount(b.all.confirmed, b.dec))
                          }
                        />
                      </div>
                    ))}
                  </div>
                </Show>

                {provided.placeholder}
              </div>
            )}
          </Droppable>
        </DragDropContext>
      </Show>
    </>
  );
};
