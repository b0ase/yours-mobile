import { createPortal } from 'react-dom';
import {
  Box,
  ChevronRight,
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
import type { Detail, MintedItem, MintedKind, Seen } from './types';
import {
  countLabel,
  dateLabel,
  EMPTY_TEXT,
  EMPTY_TITLE,
  MEANING,
  nounFor,
  PAYMENT_NOTE,
  PUBLIC_VIEW,
  RULE,
  seenLabel,
} from './words';

const ICON: Record<MintedKind, typeof Lock> = {
  picture: ImageIcon,
  music: Music,
  video: Video,
  document: FileText,
  sheet: SheetIcon,
  other: Box,
};
const SEEN: Record<Seen, typeof Lock> = { private: Lock, encrypted: KeyRound, public: Globe };

export const Row = ({
  item,
  detail,
  onOpen,
  position,
  total,
}: {
  item: MintedItem;
  detail: Detail | undefined;
  onOpen: () => void;
  position: number;
  total: number;
}) => {
  const Icon = ICON[item.kind];
  const Eye = SEEN[item.seen];
  // Until a private name is opened (or when it can't be), the row says what it is, never a guess at its name.
  const title = item.title ?? detail?.title ?? nounFor(item);
  const size = formatBytes(detail?.bytes);
  const count = countLabel(item);
  return (
    <li className="mt-item" aria-posinset={position} aria-setsize={total}>
      <button type="button" className="mt-row" onClick={onOpen} data-kind={item.kind}>
        <span className="mt-icon" aria-hidden>
          <Icon size={18} />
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
    <p>
      <b>Minted.</b> {MEANING.minted}
      <br />
      <b>Published.</b> {MEANING.published}
    </p>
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
    <p>{RULE}</p>
  </div>
);
