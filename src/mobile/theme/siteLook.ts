import { BASE_LOOK, accentById, type Accent, type AccentId } from './accents';
import { builtinPackForSite } from './themeSites';
import { contrast, ensureContrast, mix } from './colour';
import {
  CONNECT_THEME_EVENT,
  ensureSiteConnected,
  loadConnectTheme,
  rememberSitePath,
  siteGone,
  siteNewsRead,
  siteThemeAllowed,
  siteThemesOn,
  type WornTheme,
} from './connectSiteTheme';
import { wearConnectedSiteTheme, wearSiteLook, wearingSiteLook } from './accent';
import { guardLook } from './contrastGuard';
import { setActiveSiteRoom } from '../chat/siteRoom';
import { rememberRoomSite } from '../chat/roomLook';
import { STORE_BUILD } from '../storeBuild';

/**
 * The whole extension view in a connected site's colours (docs/SITE-THEME.md "The whole view"). Built only from a
 * theme that already passed parseConnectTheme (#RRGGBB colours, contrast checked): no CSS, fonts or images from the
 * site reach the page. Derived shades are checked again so secondary text stays readable.
 *
 * Light themes (COO report, 7 Nov 2026, ArtechEx): the look starts from the dark Gold base, so a light theme must also
 * replace the base's dark-ground parts: a light card design (not the dark topo under a dark shade), a soft shadow, and
 * success / danger dark enough for paper. Every pair then goes through the contrast guard (contrastGuard.ts). Dark
 * themes are left exactly as before.
 */
export function siteLookAccent(t: WornTheme): Accent {
  const light = t.mode === 'light';
  const lifted = mix(t.surface, t.text, 0.06);
  const surface2 = contrast(t.text, lifted) >= 4.5 ? lifted : t.surface;
  const look: Accent = {
    ...BASE_LOOK,
    id: 'custom',
    kind: 'theme',
    label: t.name,
    scheme: t.mode,
    ...(light ? { paper: true, pattern: 'paper', shadow: LIGHT_SHADOW } : {}),
    accent: t.accent,
    hi: t.accentHi,
    lo: mix(t.accent, t.bg, 0.3),
    on: t.onAccent,
    bg: t.bg,
    surface: t.surface,
    surface2,
    nav: t.bg,
    text: t.text,
    muted: ensureContrast(mix(t.text, t.surface, 0.35), [t.bg, t.surface, surface2], 4.5),
    line: mix(t.surface, t.text, 0.15),
  };
  return light ? guardLook(look) : look;
}

/** The paper packs' soft shadow (the base's 50% black shadow is for a black page). */
const LIGHT_SHADOW = '0 1px 2px rgb(0 0 0 / 0.05), 0 6px 18px rgb(0 0 0 / 0.08)';

/** Hosts that hold wallet permissions (History › Connections' list), from the background. Empty on any failure. */
async function grantHosts(): Promise<string[]> {
  const c = (globalThis as { chrome?: { runtime?: { sendMessage?: (m: unknown) => Promise<unknown> } } }).chrome;
  if (!c?.runtime?.sendMessage) return [];
  const r = (await c.runtime.sendMessage({ action: 'PERMISSIONS_LIST_ALL' })) as {
    success?: boolean;
    data?: { groups?: { originator?: unknown }[] };
  } | null;
  if (!r?.success) return [];
  return (r.data?.groups ?? []).map((g) => g.originator).filter((o): o is string => typeof o === 'string' && !!o);
}

let shown: string | null = null;
let shownPath: string | null = null;
let seq = 0;

/**
 * The panel's active tab is this connected site (origin from Chrome via the background), or null. Wears its look
 * while the user has the site connected and its theme switched on; anything else puts the user's own theme back.
 */
export async function wearActiveSite(origin: string | null, path: string | null = null): Promise<void> {
  shown = origin;
  shownPath = path;
  if (origin) rememberSitePath(origin, path);
  const mine = ++seq;
  const on = !!origin && siteThemesOn() && siteThemeAllowed(origin) && (await ensureSiteConnected(origin, grantHosts));
  if (mine !== seq) return;
  if (!origin || !on) {
    setActiveSiteRoom(null);
    return wearSiteLook(null);
  }
  const t = await loadConnectTheme(origin, { path }).catch(() => null);
  if (mine !== seq) return;
  // b0ase.com: the built-in b0ase pack (its slanted shapes need data-bw-theme='b0ase'), not just the JSON colours.
  const builtin = builtinPackForSite(origin);
  wearSiteLook(builtin ? accentById(builtin) : t ? siteLookAccent(t) : null);
  // The game's room follows the same root / path sub-theme (store builds never open one).
  setActiveSiteRoom(t?.room && !STORE_BUILD ? { ticker: t.room, origin } : null);
  // The room keeps the site's look after the tab changes (chat/roomLook.ts), while the site stays connected.
  if (t?.room && !STORE_BUILD) rememberRoomSite(t.room, origin, path);
}

/** The site in the active tab, as the background last said: the bundled pack its page names, its origin and path. */
type SiteTab = { pack: AccentId | null; origin: string | null; path: string | null };
let tab: SiteTab | null = null;
let packWorn: AccentId | null = null;

/** Puts on what that tab's site may wear now. `said`: the background has just told us, so a pack goes on again. */
function wearTab(said: boolean): Promise<void> {
  if (!tab) return wearActiveSite(shown, shownPath);
  const { origin, path } = tab;
  // A page goes on naming its pack after the site was disconnected here: it isn't worn then.
  const pack = tab.pack && !(origin && siteGone(origin)) ? tab.pack : null;
  const same = pack === packWorn;
  packWorn = pack;
  // A bundled pack the page names wins; otherwise the site's own v2 file.
  if (pack) {
    if (same && !said) return Promise.resolve(); // the person may have picked their own since
    const off = wearActiveSite(null);
    wearConnectedSiteTheme(pack);
    return off;
  }
  // Only one of the two is ever worn: drop a pack first, then (maybe) wear the site's file.
  if (!wearingSiteLook()) wearConnectedSiteTheme(null);
  return wearActiveSite(origin, path);
}

/** SITE_THEME from the background (App.tsx): a connected site is the active tab, or none is and ours goes back on. */
export async function wearSiteTab(msg: { theme?: unknown; origin?: unknown; path?: unknown }): Promise<void> {
  await siteNewsRead;
  const { theme: t, origin: o, path: p } = msg;
  tab = {
    pack: typeof t === 'string' && accentById(t).id === t ? t : null,
    origin: typeof o === 'string' ? o : null,
    path: typeof p === 'string' ? p : null,
  };
  return wearTab(true);
}

// A switch flipped, a site no longer connected (or back), or its theme arrived: look again.
if (typeof window !== 'undefined') {
  try {
    window.addEventListener(CONNECT_THEME_EVENT, () => void wearTab(false));
  } catch {
    /* no window */
  }
}
