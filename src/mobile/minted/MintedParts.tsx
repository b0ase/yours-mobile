import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Box,
  ChevronRight,
  CircleHelp,
  FileText,
  Globe,
  Image as ImageIcon,
  KeyRound,
  Lock,
  Music,
  Sheet as SheetIcon,
  Video,
  X,
} from 'lucide-react';
import { useBackClose } from '../backStack';
import { formatBytes } from '../nfts/nftLibrary';
import { STORE_BUILD } from '../storeBuild';
import documentsTile from './tiles/documents.svg';
import spreadsheetsTile from './tiles/spreadsheets.svg';
import { THUMB_PX } from './thumb';
import type { Detail, MintedItem, MintedKind, Seen } from './types';
import {
  countLabel,
  dateLabel,
  EMPTY_TEXT,
  EMPTY_TITLE,
  NAME,
  nounFor,
  PAYMENT_NOTE,
  PUBLIC_VIEW,
  SEEN_MEANS,
  seenLabel,
  titleOf,
} from './words';

const ICON: Record<MintedKind, typeof Lock> = {
  picture: ImageIcon,
  music: Music,
  video: Video,
  document: FileText,
  sheet: SheetIcon,
  other: Box,
};
const SEEN: Record<Seen, typeof Lock> = { private: Lock, encrypted: KeyRound, public: Globe, unchecked: CircleHelp };

/** The app a document or a spreadsheet belongs to, by its own tile. */
const tileFor = (i: MintedItem): string | undefined =>
  i.source === 'documents' ? documentsTile : !STORE_BUILD && i.source === 'sheets' ? spreadsheetsTile : undefined;

/** The page's title. The first letter is our b (the app glyph's path), so the whole name is given to screen readers. */
export const VaultName = () => (
  <h1 aria-label={NAME}>
    <svg viewBox="23 8 74 100" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M45 12V44.5A33 33 0 1 1 27 72V30L45 12ZM60 57A15 15 0 1 0 60.01 57Z"
      />
    </svg>
    <span aria-hidden="true">
      {NAME.slice(1, -1)}
      <b>{NAME.slice(-1)}</b>
    </span>
  </h1>
);

/** Painted from memory: it has no address that could be copied, cached or opened. */
const Thumb = ({ picture }: { picture: ImageBitmap }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    try {
      ref.current?.getContext('2d')?.drawImage(picture, 0, 0);
    } catch {
      // Closed already: the row is on its way out.
    }
  }, [picture]);
  return <canvas ref={ref} className="mt-thumb" width={THUMB_PX} height={THUMB_PX} />;
};

const Mark = ({ item, thumb }: { item: MintedItem; thumb: ImageBitmap | null | undefined }) => {
  const Icon = ICON[item.kind];
  const tile = tileFor(item);
  if (tile) return <img className="mt-tile" src={tile} alt="" width={40} height={40} />;
  if (!thumb) return <Icon size={18} />;
  return (
    <>
      <Thumb picture={thumb} />
      {item.kind === 'video' && <Icon className="mt-is-video" size={12} />}
    </>
  );
};

export const Row = ({
  item,
  detail,
  thumb,
  onOpen,
  position,
  total,
}: {
  item: MintedItem;
  detail: Detail | undefined;
  thumb?: ImageBitmap | null;
  onOpen: () => void;
  position: number;
  total: number;
}) => {
  const Eye = SEEN[item.seen];
  // Until a private name is opened (or when it can't be), the row says what it is, never a guess at its name.
  const title = titleOf(item, detail) ?? nounFor(item);
  const size = formatBytes(detail?.bytes);
  const count = countLabel(item);
  return (
    <li className="mt-item" aria-posinset={position} aria-setsize={total}>
      <button type="button" className="mt-row" onClick={onOpen} data-kind={item.kind}>
        <span className="mt-icon" aria-hidden>
          <Mark item={item} thumb={thumb} />
        </span>
        <span className="mt-name">
          <span className="mt-title" dir="auto">
            {title}
          </span>
          {(count || item.pending) && <span className="mt-count">{item.pending ? 'Going on chain' : count}</span>}
        </span>
        <span className="mt-meta">
          <span className={`mt-seen mt-${item.seen}`}>
            <Eye size={12} aria-hidden /> {seenLabel(item)}
          </span>
          <span className="mt-date">{dateLabel(item.at)}</span>
          <span className="mt-size">{size}</span>
        </span>
        <ChevronRight className="mt-go" size={16} aria-hidden />
      </button>
    </li>
  );
};

export const Empty = ({ onMint }: { onMint: () => void }) => (
  <div className="mt-empty" data-testid="minted-empty">
    <span className="mt-empty-art" aria-hidden>
      <ImageIcon size={20} />
      <Lock size={26} />
      <FileText size={20} />
    </span>
    <b>{EMPTY_TITLE}</b>
    <p>{EMPTY_TEXT}</p>
    <button type="button" className="mt-btn mt-gold" onClick={onMint}>
      Mint something
    </button>
  </div>
);

/** What other people can see, for each kind of thing. */
export const PublicViewSheet = ({ onClose }: { onClose: () => void }) => {
  useBackClose(true, onClose);
  return createPortal(
    <div className="mt-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="mt-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mt-sheet-title"
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
      >
        <header>
          <h2 id="mt-sheet-title">What other people can see</h2>
          <button type="button" className="mt-iconbtn" aria-label="Close" onClick={onClose} autoFocus>
            <X size={18} />
          </button>
        </header>
        <PublicView />
      </div>
    </div>,
    document.body,
  );
};

export const PublicView = () => (
  <div className="mt-sheet-body">
    <ul className="mt-means">
      {SEEN_MEANS.map(({ seen, label, means }) => {
        const Eye = SEEN[seen];
        return (
          <li key={seen}>
            <Eye size={14} aria-hidden />
            <span>
              <b>{label}.</b> {means}
            </span>
          </li>
        );
      })}
    </ul>
    {PUBLIC_VIEW.map((v) => (
      <section key={v.id}>
        <h3>{v.title}</h3>
        <dl>
          <dt>Hidden</dt>
          <dd>{v.hidden}</dd>
          <dt>Anyone can see</dt>
          <dd>{v.shows}</dd>
        </dl>
      </section>
    ))}
    <p>{PAYMENT_NOTE}</p>
  </div>
);
