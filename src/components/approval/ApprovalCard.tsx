import { useAboutToPay } from '../../hooks/useAboutToPay';
import { useKeepOpen } from '../../services/keepOpen';
import type { CSSProperties, ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { CARD, CARD_FONT } from './cardTheme';
import { SaidText } from './SaidText';

/**
 * The approval card shell (owner-approved designs, 11 Oct 2026): site row, a hero art panel that looks
 * different per kind, a short headline, one big button, small "Not now" and "Details". Shared by the
 * one-sheet permission prompt and the bAvatar mint sheet. Heroes live next to it in ApprovalHeroes.tsx.
 */

export type CardTone = 'gold' | 'red';

export const Check = ({ color = CARD.green, size = 16 }: { color?: string; size?: number }) => (
  <svg
    aria-hidden="true"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke={color}
    strokeWidth="2.4"
    strokeLinecap="round"
  >
    <path d="m5 12 5 5 9-10" />
  </svg>
);

export const Cross = ({ size = 20 }: { size?: number }) => (
  <svg
    aria-hidden="true"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="#FF6B6B"
    strokeWidth="2.2"
    strokeLinecap="round"
  >
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
);

export const Info = () => (
  <svg
    aria-hidden="true"
    width={20}
    height={20}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
  >
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5M12 7.6v.1" />
  </svg>
);

/** Rounded pill, e.g. "No password", "FREE". */
export const Chip = (props: { children: ReactNode; solid?: boolean; tone?: CardTone }) => (
  <span
    className="flex items-center gap-1.5"
    style={{
      padding: '8px 12px',
      borderRadius: 999,
      fontSize: 13,
      fontWeight: props.solid ? 800 : 400,
      background: props.solid ? CARD.gold : props.tone === 'red' ? CARD.redChip : CARD.chip,
      color: props.solid ? CARD.bg : undefined,
    }}
  >
    {props.children}
  </span>
);

/** First letters of the site for its tile ("twetch.com" → "Tw"). */
const siteInitials = (site: string) => {
  const s = site.replace(/^www\./i, '').replace(/[^a-z0-9]/gi, '');
  return s ? s[0].toUpperCase() + (s[1] ?? '').toLowerCase() : '?';
};

export const SiteTile = (props: { site: string; size?: number; tone?: CardTone; ours?: boolean }) => {
  const size = props.size ?? 32;
  const red = props.tone === 'red';
  return (
    <div
      aria-hidden="true"
      className="flex items-center justify-center flex-shrink-0"
      style={{
        width: size,
        height: size,
        borderRadius: size >= 64 ? size / 2 : 10,
        background: red ? '#3A1414' : props.ours ? CARD.gold : '#E8E2D2',
        color: red ? CARD.redSoft : CARD.bg,
        fontWeight: 800,
        fontSize: Math.round(size * (props.ours ? 0.56 : 0.42)),
      }}
    >
      {red ? '?' : props.ours ? 'b' : siteInitials(props.site)}
    </div>
  );
};

export interface CardButton {
  label: string;
  /** A site's own name in the label: kept in its own direction (SaidText.tsx). */
  name?: string;
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  ariaLabel?: string;
}

export interface ApprovalCardProps {
  tone?: CardTone;
  /** Domain shown top-left (or "bWalletX" for the wallet's own sheets). */
  site: string;
  siteSub?: string;
  /** The site tile shows the gold b (the wallet's own sheets). */
  ours?: boolean;
  onClose?: () => void;
  closeLabel?: string;
  closeDisabled?: boolean;
  hero: ReactNode;
  title: ReactNode;
  /** A smaller headline, for a card that needs the room (default 36, or 34 on red). */
  titleSize?: number;
  /** Short, visual body: chips, tiles, a recipient row. */
  children?: ReactNode;
  /** A card with ticks to make (BundleSheet): tighter all round, so the lines and both buttons are on screen. */
  compact?: boolean;
  /** Compact cards: Details (an ⓘ beside the close button), and Back on a later step. */
  onDetails?: () => void;
  back?: CardButton;
  /** Compact cards: the size of the heading's and buttons' text (pages/requests/choiceSteps.ts caps it). */
  px?: (px: number) => number;
  primary?: CardButton;
  /** "Not now" (gold tone) or "I trust it, allow" (red tone). */
  secondary?: CardButton;
  /** A third, small choice next to secondary (the careful card's "Block this site"). */
  tertiary?: CardButton;
  /** Expanded under "Details": the per-permission lines, options and technical detail. */
  details?: ReactNode;
  detailsOpen?: boolean;
  onToggleDetails?: () => void;
  /** Error text above the buttons (USB check, mint failure). */
  error?: string;
  testId?: string;
}

const btnBase: CSSProperties = { fontFamily: CARD_FONT, border: 0, cursor: 'pointer' };

export const ApprovalCard = (p: ApprovalCardProps) => {
  useKeepOpen(true);
  useAboutToPay();
  const red = p.tone === 'red';
  const ink = red ? CARD.redInk : CARD.ink;
  const tight = !!p.compact;
  const px = p.px ?? ((n: number) => n);
  return (
    <div
      data-testid={p.testId}
      data-approval-scroll
      className="flex flex-col w-full h-full overflow-y-auto"
      style={{
        background: red ? CARD.redBg : CARD.bg,
        color: ink,
        fontFamily: CARD_FONT,
        boxShadow: red ? `inset 0 0 0 2px ${CARD.redLine}` : undefined,
        minHeight: '100%',
      }}
    >
      <div
        className="flex items-center flex-shrink-0"
        style={{ gap: tight ? 2 : 10, padding: tight ? '6px 8px 2px 16px' : '14px 16px 10px 20px' }}
      >
        {!tight && <SiteTile site={p.site} tone={p.tone} ours={p.ours} />}
        {tight && (
          // One heading: what is asked, then the whole site name (it wraps, never cut).
          <div className="flex flex-col flex-1 min-w-0" style={{ lineHeight: 1.2, overflowWrap: 'anywhere' }}>
            <h1 className="m-0" style={{ fontSize: px(18), lineHeight: 1.15, fontWeight: 800, letterSpacing: -0.3 }}>
              {p.title}
            </h1>
            <span style={{ fontSize: px(12), color: red ? CARD.redSoft : CARD.muted }}>
              {p.site}
              {p.siteSub && ` · ${p.siteSub}`}
            </span>
          </div>
        )}
        <div className="flex flex-col min-w-0" style={{ lineHeight: 1.2, display: tight ? 'none' : undefined }}>
          <span className="truncate" style={{ fontSize: 15, fontWeight: 600 }}>
            {p.site}
          </span>
          {p.siteSub && (
            <span className="truncate" style={{ fontSize: 12, color: red ? CARD.redSoft : CARD.muted }}>
              {p.siteSub}
            </span>
          )}
        </div>
        {tight && p.onDetails && (
          <button
            type="button"
            aria-label="Details"
            onClick={p.onDetails}
            className="flex items-center justify-center flex-shrink-0"
            style={{
              ...btnBase,
              width: 44,
              height: 44,
              background: 'transparent',
              color: CARD.gold,
            }}
          >
            <Info />
          </button>
        )}
        {p.onClose && (
          <button
            type="button"
            aria-label={p.closeLabel ?? 'Close'}
            disabled={p.closeDisabled}
            onClick={p.onClose}
            className="flex items-center justify-center flex-shrink-0"
            style={{
              ...btnBase,
              marginLeft: 'auto',
              width: 44,
              height: 44,
              borderRadius: 22,
              background: red ? CARD.redChip : CARD.chip,
              color: red ? '#D9A5A5' : CARD.muted,
              fontSize: 20,
            }}
          >
            ×
          </button>
        )}
      </div>

      {p.hero}

      <div
        className="flex flex-col flex-shrink-0"
        style={{ padding: tight ? '2px 16px 0' : '20px 22px 0', gap: tight ? 4 : 12 }}
      >
        {!tight && (
          <h1
            className="m-0"
            style={{
              fontSize: p.titleSize ?? (red ? 34 : 36),
              lineHeight: 1.05,
              fontWeight: 800,
              letterSpacing: -1,
              overflowWrap: 'anywhere', // a long site name wraps; it was cut off at the window's edge
            }}
          >
            {p.title}
          </h1>
        )}
        {p.children}
      </div>

      {/* The choices stick to the bottom: on a short window (392×540) the user sees them without scrolling. */}
      <div
        className="flex flex-col flex-shrink-0"
        data-testid="approval-choices"
        style={{
          position: 'sticky',
          bottom: 0,
          zIndex: 1,
          margin: red ? 'auto 2px 0' : 'auto 0 0',
          padding: tight ? '8px 16px 6px' : '14px 20px 16px',
          gap: tight ? 4 : 10,
          background: red ? CARD.redBg : CARD.bg,
          boxShadow: tight ? undefined : `0 -12px 24px ${red ? CARD.redBg : CARD.bg}`,
        }}
      >
        {p.error && (
          <p className="m-0 text-center" role="alert" style={{ fontSize: px(13), color: CARD.redSoft }}>
            {p.error}
          </p>
        )}
        {p.primary && (
          <button
            type="button"
            data-approval-main={red ? 'red' : 'accent'}
            aria-label={p.primary.ariaLabel}
            disabled={p.primary.disabled}
            onClick={p.primary.onClick}
            className="flex items-center justify-center gap-2 w-full"
            style={{
              ...btnBase,
              minHeight: tight ? 48 : 64,
              padding: '8px 16px',
              borderRadius: tight ? 16 : 20,
              fontSize: tight ? px(p.primary.label.length > 22 ? 16 : 19) : p.primary.label.length > 22 ? 17 : 22,
              lineHeight: 1.2,
              overflowWrap: 'anywhere',
              fontWeight: 800,
              background: red ? CARD.redInk : 'linear-gradient(180deg, var(--bw-accent-hi), var(--bw-accent))',
              color: red ? CARD.redBg : `var(--bw-on-accent, ${CARD.bg})`,
              boxShadow: red ? undefined : '0 12px 40px rgb(var(--bw-accent-rgb) / 0.35)',
              opacity: p.primary.disabled ? 0.6 : 1,
            }}
          >
            {p.primary.busy && <Loader2 size={20} className="animate-spin" />}
            <span>
              <SaidText text={p.primary.label} name={p.primary.name} />
            </span>
          </button>
        )}
        <div className="flex flex-wrap justify-between items-center" style={{ gap: tight ? 4 : 0 }}>
          {p.secondary ? (
            <button
              type="button"
              aria-label={p.secondary.ariaLabel}
              disabled={p.secondary.disabled}
              onClick={p.secondary.onClick}
              className="flex items-center gap-2"
              style={{
                ...btnBase,
                minHeight: 44,
                maxWidth: '100%',
                textAlign: 'left',
                overflowWrap: 'anywhere',
                padding: red ? '0 12px' : '0 8px',
                borderRadius: 12,
                background: 'transparent',
                border: red ? `1px solid ${CARD.redLine}` : 0,
                color: red ? CARD.redSoft : CARD.muted,
                fontSize: px(red ? 14 : 15),
                opacity: p.secondary.disabled ? 0.6 : 1,
              }}
            >
              {p.secondary.busy && <Loader2 size={14} className="animate-spin" />}
              <span>
                <SaidText text={p.secondary.label} name={p.secondary.name} />
              </span>
            </button>
          ) : (
            <span />
          )}
          {p.back && (
            <button
              type="button"
              disabled={p.back.disabled}
              onClick={p.back.onClick}
              style={{
                ...btnBase,
                minHeight: 44,
                padding: '0 10px',
                borderRadius: 12,
                background: 'transparent',
                color: red ? CARD.redSoft : CARD.gold,
                fontSize: px(15),
              }}
            >
              {p.back.label}
            </button>
          )}
          {p.tertiary && (
            <button
              type="button"
              aria-label={p.tertiary.ariaLabel}
              disabled={p.tertiary.disabled}
              onClick={p.tertiary.onClick}
              className="flex items-center gap-2"
              style={{
                ...btnBase,
                minHeight: 44,
                maxWidth: '100%',
                overflowWrap: 'anywhere',
                padding: '0 12px',
                borderRadius: 12,
                background: 'transparent',
                border: `1px solid ${red ? CARD.redLine : CARD.muted}`,
                color: red ? CARD.redSoft : CARD.muted,
                fontSize: px(14),
                opacity: p.tertiary.disabled ? 0.6 : 1,
              }}
            >
              {p.tertiary.busy && <Loader2 size={14} className="animate-spin" />}
              {p.tertiary.label}
            </button>
          )}
          {p.details && (
            <button
              type="button"
              aria-expanded={!!p.detailsOpen}
              onClick={p.onToggleDetails}
              style={{
                ...btnBase,
                minHeight: 44,
                padding: '0 8px',
                background: 'transparent',
                color: CARD.gold,
                fontSize: 14,
                textDecoration: 'underline',
              }}
            >
              {p.detailsOpen ? 'Hide details' : 'Details'}
            </button>
          )}
        </div>
      </div>
      {p.detailsOpen && p.details && (
        <div style={{ padding: '0 20px 20px' }}>
          <div
            className="w-full"
            style={{
              borderRadius: 16,
              padding: '10px 14px',
              background: red ? CARD.redChip : CARD.chip,
              fontSize: 13,
              color: red ? CARD.redInk : CARD.soft,
            }}
          >
            {p.details}
          </div>
        </div>
      )}
    </div>
  );
};
