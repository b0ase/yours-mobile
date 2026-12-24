import { useNavigate } from 'react-router-dom';
import { AppWindow } from 'lucide-react';
import { BAPPS, type BApp } from '../bapps';
import { openBapp } from '../bappFrame/bappFrame';
import { storeBannedWord } from '../storeBuild';

/**
 * Market › bApps for a UK visitor (exchange/ukShape.ts; RB, 24 Dec 2026: "where have all our other tabs gone?"): the
 * apps, as apps. A name, what it does and a tap to open it; no token, price or "not launched". Members-only and
 * restricted apps (bShares) stay on the Apps page, and a line that talks of trading or backing is left out.
 */
export const ukApps = (apps: readonly BApp[] = BAPPS): BApp[] =>
  apps.filter((a) => a.status === 'live' && !a.privateOnly && !a.restricted);

export const ukAppLine = (a: Pick<BApp, 'verb'>): string => (storeBannedWord(a.verb) ? 'Open the app' : a.verb);

export const UkAppsView = ({ apps, onOpen }: { apps: readonly BApp[]; onOpen: (a: BApp) => void }) => (
  <section className="flex flex-col gap-2" aria-label="bApps">
    {apps.map((a) => (
      <button
        key={a.name}
        type="button"
        onClick={() => onOpen(a)}
        className="flex min-h-14 items-center gap-3 rounded-xl border-0 bg-[var(--bw-surface)] px-3 py-2.5 text-left"
      >
        {a.icon ? (
          <img src={a.icon} alt="" className="h-10 w-10 shrink-0 rounded-lg object-cover" />
        ) : (
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-[#2b2f36]">
            <AppWindow size={18} color="#98A2B3" aria-hidden />
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-semibold text-white">{a.name}</span>
          <span className="text-[11px] leading-snug text-[#98A2B3]">{ukAppLine(a)}</span>
        </span>
      </button>
    ))}
  </section>
);

export const UkApps = () => {
  const navigate = useNavigate();
  // Our own tools are routes in the wallet; the rest open as the Apps page opens them.
  const open = (a: BApp) => (a.url.startsWith('/') ? navigate(a.url) : void openBapp(a.name, a.url));
  return <UkAppsView apps={ukApps()} onOpen={open} />;
};
