import { useEffect, useState, type CSSProperties } from 'react';
import { ChevronLeft, ChevronRight, ExternalLink, Ticket } from 'lucide-react';
import { QrCode } from '../../components/QrCode';
import { hiddenText, qrText, statusLine, type Voucher } from './api';

/** The Vouchers card's markup, without data loading (VouchersModule.tsx) so it renders on its own. */

// ── Preview art ───────────────────────────────────────────────────────────────────────────────────────────────

/** Gold by default: the empty state's card. */
export const GoldCard = () => (
  <div className="bw-vx-card bw-vx-gold" aria-hidden="true">
    <span className="bw-vx-eyebrow">GIFT VOUCHER</span>
    <Ticket size={22} />
  </div>
);

/** The shop's card art, or a card drawn from the voucher's own fields (gold when nothing else is known). */
export const Art = ({ v, big = false }: { v: Voucher; big?: boolean }) => {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [v.preview.image]);
  if (v.preview.image && !broken)
    return (
      <img
        className={big ? 'bw-vx-art big' : 'bw-vx-art'}
        src={v.preview.image}
        alt={big ? `${v.shop.name} gift voucher, ${v.value}` : ''}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
      />
    );
  const gold = v.preview.design === 'gold';
  const style = (gold ? undefined : { '--vx-c': v.preview.accent.c, '--vx-d': v.preview.accent.d }) as
    | CSSProperties
    | undefined;
  return (
    <div className={`bw-vx-card ${gold ? 'bw-vx-gold' : 'bw-vx-accent'} ${big ? 'big' : ''}`} style={style}>
      {big && <span className="bw-vx-eyebrow">GIFT VOUCHER</span>}
      <span className="bw-vx-amount">{v.value}</span>
      {big && <span className="bw-vx-cardshop">{v.shop.name}</span>}
    </div>
  );
};

export const Thumb = ({ v }: { v: Voucher }) => (
  <span className="bw-vx-thumb">
    <Art v={v} />
  </span>
);

const copy = (text: string) => {
  try {
    void navigator.clipboard?.writeText(text);
  } catch {
    /* no clipboard */
  }
};

export const VoucherRows = ({ list, onOpen }: { list: Voucher[]; onOpen: (id: string) => void }) => (
  <ul className="bw-home-list bw-vx-list">
    {list.map((v) => (
      <li key={v.id}>
        <button type="button" className="bw-vx-row" onClick={() => onOpen(v.id)}>
          <Thumb v={v} />
          <span className="bw-home-tiletext">
            <span className="bw-home-line bw-vx-shop">{v.shop.name}</span>
            <span className="bw-home-sub bw-home-line">
              {v.title} · {v.value}
            </span>
            <span className={`bw-home-sub bw-home-line ${v.status === 'issued' ? '' : 'bw-vx-past'}`}>
              {statusLine(v)}
              {!v.livemode && <span className="bw-vx-test">Test voucher</span>}
            </span>
          </span>
          <ChevronRight size={16} className="bw-home-muted" aria-hidden="true" />
        </button>
      </li>
    ))}
  </ul>
);

export const VoucherDetailView = ({
  v,
  onClose,
  onRefresh,
  onOpenSite,
}: {
  v: Voucher;
  onClose: () => void;
  onRefresh: () => void;
  onOpenSite: () => void;
}) => {
  const hidden = hiddenText(v);
  return (
    <div className="bw-vx-detail" role="dialog" aria-modal="true" aria-label={`${v.shop.name} voucher`}>
      <header className="bw-vx-dhead">
        <button type="button" className="bw-home-round ghost" aria-label="Back" onClick={onClose}>
          <ChevronLeft size={18} />
        </button>
        <span className="bw-home-title">{v.shop.name}</span>
      </header>
      <div className="bw-vx-dbody">
        <Art v={v} big />
        <div className="bw-vx-dtitle">
          <span>{v.title}</span>
          <span className="bw-vx-dvalue">{v.value}</span>
        </div>
        <div className={`bw-home-sub ${v.status === 'issued' ? '' : 'bw-vx-past'}`}>
          {statusLine(v)}
          {!v.livemode && <span className="bw-vx-test">Test voucher</span>}
        </div>
        {v.code ? (
          <div className="bw-vx-code">
            <span className="bw-home-sub">Show this code at {v.shop.name}</span>
            <span className="bw-vx-codetext" aria-label={`Code ${v.code}`}>
              {v.code}
            </span>
            <QrCode link={qrText(v.code)} alt={`QR code for ${v.code}`} onClick={() => copy(v.code!)} />
          </div>
        ) : hidden ? (
          <div className="bw-vx-code">
            <span className="bw-home-sub">{hidden}</span>
            {!v.codeHidden && (
              <button type="button" className="bw-vx-btn" onClick={onRefresh}>
                Show code
              </button>
            )}
          </div>
        ) : null}
        <button type="button" className="bw-vx-btn ghost" onClick={onOpenSite}>
          <ExternalLink size={15} aria-hidden="true" /> Open in bVoucherX
        </button>
      </div>
    </div>
  );
};
