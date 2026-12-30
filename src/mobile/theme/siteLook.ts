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
import { onOtherAccountAccent, wearConnectedSiteTheme, wearSiteLook, wearingSiteLook } from './accent';
import { guardLook } from './contrastGuard';
import { onOwnLook, ownLookHeld } from './ownLook';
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

let seq = 0;

/** The site is connected, and its theme is switched off nowhere. */
const mayWear = async (origin: string): Promise<boolean> =>
  siteThemesOn() && siteThemeAllowed(origin) && (await ensureSiteConnected(origin, grantHosts));

/**
 * The panel's active tab is this connected site (origin from Chrome via the background), or null. Wears its look
 * while the user has the site connected and its theme switched on; anything else puts the user's own theme back.
 */
export async function wearActiveSite(front: string | null, path: string | null = null): Promise<void> {
  const origin = ownLookHeld() ? null : front; // a screen with a secret on it (ownLook.ts)
  if (origin) rememberSitePath(origin, path);
  const mine = ++seq;
  const on = !!origin && (await mayWear(origin));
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
async function wearTab(said: boolean): Promise<void> {
  if (ownLookHeld()) return ownLookOn();
  if (!tab) return;
  const { origin, path } = tab;
  // A page goes on naming its pack after the site was disconnected here: it isn't worn then.
  const named = tab.pack && origin && !siteGone(origin) ? tab.pack : null;
  // A bundled pack the page names wins; otherwise the site's own v2 file. Both need the same leave.
  if (named && origin) {
    const mine = ++seq;
    const may = await mayWear(origin);
    if (mine !== seq) return;
    if (!may) return ownLookOn();
    const same = named === packWorn;
    packWorn = named;
    if (same && !said) return; // the person may have picked their own since
    const off = wearActiveSite(null);
    wearConnectedSiteTheme(named);
    return off;
  }
  packWorn = null;
  // Only one of the two is ever worn: drop a pack first, then (maybe) wear the site's file.
  if (!wearingSiteLook()) wearConnectedSiteTheme(null);
  return wearActiveSite(origin, path);
}

/** The person's own look, at once: a site's pack and a site's file both off, and any on its way dropped. */
function ownLookOn(): Promise<void> {
  packWorn = null;
  if (!wearingSiteLook()) wearConnectedSiteTheme(null);
  return wearActiveSite(null);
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

// Another account's own theme has just gone on: the site in front goes on over it. The background says whose it is when
// the account changes, before this (background.ts switchAccount).
onOtherAccountAccent(() => void wearTab(true));
onOwnLook(() => void wearTab(true));

// A switch flipped, a site no longer connected (or back), or its theme arrived: look again.
if (typeof window !== 'undefined') {
  try {
    window.addEventListener(CONNECT_THEME_EVENT, () => void wearTab(false));
  } catch {
    /* no window */
  }
}
