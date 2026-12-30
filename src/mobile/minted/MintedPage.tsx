import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Info, RefreshCw, Search, X } from 'lucide-react';
import { TopNav } from '../../components/TopNav';
import { BPulse } from '../../components/BPulse';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useSnackbar } from '../../hooks/useSnackbar';
import { openDappBrowser } from '../dappBrowser';
import { kindOf } from '../media/media';
import { MediaViewer } from '../media/MediaViewer';
import { pauseAudio } from '../media/player';
import { playMusic, type MediaItem } from '../media/useWalletMedia';
import { visibleRows } from '../nfts/nftLibrary';
import { WIDE_ON } from '../wide/flag';
import { appLink } from './openItem';
import { Empty, PublicViewSheet, Row, VaultName } from './MintedParts';
import { openPrivate } from './readers/private';
import type { MintedItem, ReadWallet } from './types';
import { useMinted } from './useMinted';
import { detailKey, failedText, FILTERS, nounFor, search, SUB, unopenedText, type Filter } from './words';
import './minted.css';

const NftDetail = lazy(() => import('../media/NftDetail').then((m) => ({ default: m.NftDetail })));

/** Every row is this tall (minted.css .mt-item), so only the rows on screen are drawn, however long the list is. */
const ROW = 65;

/** Which rows are on screen, for a list inside a scrolling page. */
function useWindow(count: number) {
  const page = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [range, setRange] = useState({ first: 0, last: 20 });
  useLayoutEffect(() => {
    const el = page.current;
    if (!el) return;
    const measure = () => {
      const top = list.current
        ? list.current.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
        : 0;
      const r = visibleRows(Math.max(0, el.scrollTop - top), el.clientHeight, ROW, count);
      setRange((was) => (was.first === r.first && was.last === r.last ? was : r));
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      el.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [count]);
  return { page, list, range };
}

type Viewing = {
  account: string;
  item: MediaItem;
  /** Public already: the wallet's usual collectible sheet. Otherwise a file opened here, in memory. */ shared: boolean;
};

const MintedPage = () => {
  const { apiContext } = useServiceContext();
  const navigate = useNavigate();
  const { addSnackbar } = useSnackbar();
  const { phase, items, failed, waiting, details, thumbs, account, locked, gaveUp, reload, want } = useMinted();
  const [filter, setFilter] = useState<Filter>('all');
  const [info, setInfo] = useState(false);
  const [opening, setOpening] = useState('');
  const [seeing, setViewing] = useState<Viewing | null>(null);
  const [typed, setTyped] = useState({ account: '', text: '' });
  // What was typed or opened belongs to one account: with another one it isn't there, from the first frame.
  const query = account && typed.account === account ? typed.text : '';
  const viewing = account && seeing?.account === account ? seeing : null;
  const current = useRef(account);
  useLayoutEffect(() => void (current.current = account), [account]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: items.length };
    for (const i of items) c[i.kind] = (c[i.kind] ?? 0) + 1;
    return c;
  }, [items]);
  const listed = useMemo(() => (filter === 'all' ? items : items.filter((i) => i.kind === filter)), [items, filter]);
  const { found: shown, unopened } = useMemo(() => search(listed, details, query), [listed, details, query]);
  const { page, list, range } = useWindow(shown.length);
  const first = Math.min(range.first, shown.length);
  const rows = useMemo(() => shown.slice(first, range.last), [shown, first, range.last]);
  useEffect(() => want(rows), [rows, want]);

  // A private file is only in memory while it is open; a lock or another account closes it.
  const url = seeing && !seeing.shared ? seeing.item.url : '';
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);
  useEffect(() => {
    setViewing(null);
    setTyped({ account: '', text: '' });
  }, [account]);

  const openFile = async (item: MintedItem) => {
    if (opening) return;
    setOpening(item.key);
    try {
      const f = await openPrivate(apiContext.wallet as ReadWallet, item);
      if (current.current !== account) return;
      if (!f) return addSnackbar("This couldn't be opened. It is still on chain; try again in a moment.", 'error');
      pauseAudio();
      setViewing({
        account,
        shared: false,
        item: {
          output: { outpoint: item.outpoint, satoshis: 1, spendable: true },
          name: details.get(detailKey(item))?.title ?? nounFor(item),
          type: f.header.mime,
          kind: kindOf(f.header.mime),
          origin: item.outpoint,
          url: URL.createObjectURL(new Blob([f.file], { type: f.header.mime })),
          flagged: false,
        },
      });
    } catch {
      addSnackbar("This couldn't be opened. It is still on chain; try again in a moment.", 'error');
    } finally {
      setOpening('');
    }
  };

  const open = (item: MintedItem) => {
    const link = appLink(item);
    if (link)
      return void openDappBrowser(link.url).catch(() => addSnackbar(`${link.name} couldn't be opened.`, 'error'));
    if (item.source === 'private') return void openFile(item);
    const origin = item.ref?.id ?? item.outpoint;
    const media: MediaItem = {
      output: {
        outpoint: item.outpoint,
        satoshis: 1,
        spendable: true,
        tags: [`type:${item.mime ?? ''}`, `origin:${origin}`],
      },
      name: item.title ?? nounFor(item),
      type: item.mime,
      kind: kindOf(item.mime),
      origin,
      url: `${apiContext.services!.ordfs.getContentUrl(origin)}?outpoint=${item.outpoint}`,
      flagged: false,
      pending: item.pending,
    };
    if (media.kind === 'music') return playMusic([media], media);
    if (media.kind === 'video') pauseAudio();
    setViewing({ account, shared: true, item: media });
  };

  const body = () => {
    if (locked) return <p className="mt-note">Unlock your wallet to see what you have minted.</p>;
    if (gaveUp)
      return (
        <p className="mt-note" role="alert">
          Your wallet hasn't finished changing account.{' '}
          <button type="button" className="mt-link" onClick={reload}>
            Try again
          </button>
        </p>
      );
    if (phase !== 'ready')
      return (
        <div className="mt-loading" role="status" aria-label="Loading">
          <BPulse size={20} />
        </div>
      );
    if (!items.length && !failed.length && !waiting) return <Empty onMint={() => navigate('/m/bmint')} />;
    return (
      <>
        {!shown.length && !waiting && items.length > 0 && (
          <p className="mt-note">{query.trim() && listed.length ? 'No title matches.' : 'Nothing here yet.'}</p>
        )}
        <ul
          className="mt-list"
          ref={list}
          style={{ paddingTop: first * ROW, paddingBottom: Math.max(0, shown.length - first - rows.length) * ROW }}
          aria-busy={waiting}
        >
          {rows.map((i, n) => (
            <Row
              key={i.key}
              item={i}
              detail={details.get(detailKey(i))}
              thumb={thumbs.get(i.key)}
              onOpen={() => open(i)}
              position={first + n + 1}
              total={shown.length}
            />
          ))}
        </ul>
      </>
    );
  };

  return (
    <div className="mt" ref={page} data-testid="minted-page">
      {!WIDE_ON && <TopNav />}
      <div className="mt-col">
        <header className="mt-head">
          <div>
            <VaultName />
            <p>{SUB}</p>
          </div>
          <button
            type="button"
            className="mt-iconbtn"
            aria-label="What other people can see"
            onClick={() => setInfo(true)}
          >
            <Info size={18} />
          </button>
          <button type="button" className="mt-iconbtn" aria-label="Refresh" onClick={reload}>
            <RefreshCw size={17} />
          </button>
          <button type="button" className="mt-btn mt-gold" onClick={() => navigate('/m/bmint')}>
            Mint
          </button>
        </header>
        {items.length > 0 && (
          <div className="mt-search">
            <Search size={16} aria-hidden />
            {/* No spelling help or suggestions: some browsers send what is typed away for them. */}
            <input
              type="text"
              enterKeyHint="search"
              aria-label="Search by title"
              placeholder="Search by title"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={query}
              onChange={(e) => setTyped({ account, text: e.target.value })}
            />
            {query && (
              <button type="button" aria-label="Clear" onClick={() => setTyped({ account, text: '' })}>
                <X size={16} />
              </button>
            )}
          </div>
        )}
        {items.length > 0 && (
          <div className="mt-filters" role="group" aria-label="Show">
            {FILTERS.map((f) => (
              <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                {f.label}
                {counts[f.id] ? <span>{counts[f.id]}</span> : null}
              </button>
            ))}
          </div>
        )}
        {failed.length > 0 && (
          <p className="mt-failed" role="alert">
            <span>{failedText(failed.map((f) => f.label))}</span>
            <button type="button" className="mt-btn" onClick={reload}>
              Try again
            </button>
          </p>
        )}
        {unopened > 0 && (
          <p className="mt-unopened" role="status">
            {unopenedText(unopened)}
          </p>
        )}
        {body()}
      </div>
      {opening && (
        <div className="mt-opening" role="status">
          <BPulse size={16} /> Opening…
        </div>
      )}
      {info && <PublicViewSheet onClose={() => setInfo(false)} />}
      {viewing &&
        (viewing.shared ? (
          <Suspense fallback={null}>
            <NftDetail item={viewing.item} all={[viewing.item]} onClose={() => setViewing(null)} onSent={reload} />
          </Suspense>
        ) : (
          <MediaViewer item={viewing.item} onClose={() => setViewing(null)} />
        ))}
    </div>
  );
};

export default MintedPage;
