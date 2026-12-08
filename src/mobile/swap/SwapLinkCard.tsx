import { useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { openDappBrowser } from '../dappBrowser';
import { gateView } from '../region/region';
import { RegionBlocked } from '../region/RegionGate';
import { useRegionStatus } from '../region/useRegion';
import { CHANGENOW_SWAP_URL, SWAP_COPY_LABEL, SWAP_DISCLAIMER, SWAP_LINK_SUB, SWAP_LINK_TITLE } from './changeNow';

/**
 * Swap other coins into BSV: a plain card that opens ChangeNOW's own site (changeNow.ts), the "Copy my BSV address"
 * action beside it, and one line saying ChangeNOW is a separate service. Nothing is swapped, quoted or tracked in the
 * app. Used by the wallet's row under the balance, Exchange › Swap and the onboarding funnel. bWalletX only: callers
 * load it as a lazy chunk behind SWAP_ENABLED, so a store build has no swap card (App Review 3.1.5(iii)).
 *
 * UK gate (region/region.ts): the card shows only after a positive "not UK" answer; otherwise `inline` callers get
 * the plain region screen and the rest nothing.
 */
const GOLD = 'var(--bw-accent)';
const MUTED = '#98A2B3';

// Drawn in-app: three coin logos, no network fetch.
const svg = (body: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${body}</svg>`)}`;
const LOGOS: readonly string[] = [
  svg(
    '<circle cx="16" cy="16" r="16" fill="#F7931A"/><text x="16" y="22.5" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-size="19" font-weight="700" fill="#fff">₿</text>',
  ),
  svg(
    '<circle cx="16" cy="16" r="16" fill="#627EEA"/><path fill="#fff" fill-opacity=".6" d="M16 4v8.9l7.5 3.3z"/><path fill="#fff" d="M16 4 8.5 16.2l7.5-3.3z"/><path fill="#fff" fill-opacity=".6" d="M16 22v6l7.5-10.4z"/><path fill="#fff" d="M16 28v-6l-7.5-4.4z"/><path fill="#fff" fill-opacity=".2" d="m16 20.6 7.5-4.4L16 12.9z"/><path fill="#fff" fill-opacity=".6" d="m8.5 16.2 7.5 4.4v-7.7z"/>',
  ),
  svg(
    '<circle cx="16" cy="16" r="16" fill="#26A17B"/><path fill="#fff" d="M17.9 17.4v0c-.1 0-.7.1-1.9.1-1 0-1.7 0-1.9-.1v0c-3.8-.2-6.6-.8-6.6-1.6s2.8-1.5 6.6-1.6v2.6c.3 0 1 .1 1.9.1 1.1 0 1.7-.1 1.9-.1v-2.6c3.8.2 6.6.8 6.6 1.6s-2.8 1.4-6.6 1.6m0-3.5V11.6h5.3V8H8.8v3.6h5.3v2.3c-4.3.2-7.5 1-7.5 2s3.2 1.8 7.5 2v7.3h3.8v-7.3c4.3-.2 7.5-1 7.5-2s-3.2-1.8-7.5-2"/>',
  ),
];

/**
 * Opens ChangeNOW the way the app opens every other outside service (the Buy BSV sheet's on-ramps): a new tab on the
 * web and in the extension, the wallet's browser on the phone.
 */
const openChangeNow = () => void openDappBrowser(CHANGENOW_SWAP_URL).catch(() => undefined);

const CopyAddress = ({ getAddress }: { getAddress: () => Promise<string> }) => {
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'error'>('idle');
  const copy = async () => {
    setState('busy');
    try {
      const a = await getAddress();
      if (!a) throw new Error('no address');
      await navigator.clipboard?.writeText(a);
      setState('done');
      setTimeout(() => setState('idle'), 1500);
    } catch {
      setState('error');
    }
  };
  return (
    <button
      type="button"
      onClick={() => void copy()}
      disabled={state === 'busy'}
      className="shrink-0 min-h-[36px] px-3 rounded-lg border-0 flex items-center gap-1.5 text-xs font-bold cursor-pointer"
      style={{ background: 'var(--bw-surface)', color: GOLD, border: '1px solid #2b2f36' }}
    >
      {state === 'done' ? <Check size={14} /> : <Copy size={14} />}
      {state === 'done'
        ? 'Copied'
        : state === 'error'
          ? 'Couldn’t read it. Open Receive'
          : state === 'busy'
            ? 'Getting it…'
            : SWAP_COPY_LABEL}
    </button>
  );
};

/** The card itself, ungated (the theme preview fixture draws it); app code uses SwapLinkCard. */
export const SwapLinkCardView = ({ getAddress }: { getAddress?: () => Promise<string> }) => (
  <div className="flex-1 min-w-0 flex flex-col gap-2">
    <button
      type="button"
      onClick={openChangeNow}
      aria-label={`${SWAP_LINK_TITLE}. ${SWAP_LINK_SUB}`}
      className="w-full min-h-[52px] pl-3 pr-3 py-2 rounded-xl border flex items-center gap-3 text-left cursor-pointer"
      style={{ background: 'var(--bw-surface)', borderColor: '#2b2f36' }}
    >
      <span className="flex items-center shrink-0" aria-hidden="true">
        {LOGOS.map((src, i) => (
          <img
            key={i}
            src={src}
            alt=""
            width={22}
            height={22}
            className="rounded-full object-contain relative"
            style={{ marginLeft: i ? -7 : 0, zIndex: 3 - i, border: '2px solid #17191E', background: '#fff' }}
          />
        ))}
      </span>
      <span className="flex-1 min-w-0 flex flex-col leading-tight">
        <span className="text-[14px] font-bold text-white">{SWAP_LINK_TITLE}</span>
        <span className="text-[11px] truncate" style={{ color: MUTED }}>
          {SWAP_LINK_SUB}
        </span>
      </span>
      <ExternalLink size={16} color={MUTED} aria-hidden="true" className="shrink-0" />
    </button>
    <div className="flex items-center gap-2 flex-wrap">
      {getAddress && <CopyAddress getAddress={getAddress} />}
      <p className="m-0 flex-1 min-w-[160px] text-[11px] leading-snug" style={{ color: MUTED }}>
        {SWAP_DISCLAIMER}
      </p>
    </div>
  </div>
);

export const SwapLinkCard = ({
  getAddress,
  inline = false,
}: {
  getAddress?: () => Promise<string>;
  inline?: boolean;
}) => {
  const view = gateView('swap', useRegionStatus());
  if (view === 'page') return <SwapLinkCardView getAddress={getAddress} />;
  if (view === 'off' || !inline) return null;
  return <RegionBlocked view={view} />;
};

export default SwapLinkCard;
