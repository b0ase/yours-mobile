/**
 * bMailX as an app of its own (RB, 29 Dec 2026): the web wallet opened at /bmailx is the mailbox alone, installable
 * with its own name and icon. It is the same wallet on the same origin, so no website is ever given the bMail keys
 * (services/reservedProtocols.ts). Decided once at load; the window keeps it through reloads and unlocks.
 */
export const BMAILX_PATH = '/bmailx';
export const BMAIL_HOME = '/m/bmail';
const KEY = 'bwx.app';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** `type` is how the page load began (url/resume.ts navType): the wallet's front page, typed or clicked, ends it. */
export const decideBMailX = (pathname: string, type: string, store: Store | null): boolean => {
  const path = pathname.replace(/\/+$/, '').toLowerCase() || '/';
  try {
    if (path === BMAILX_PATH) {
      store?.setItem(KEY, 'bmailx');
      return true;
    }
    if (path === '/' && type === 'navigate') store?.removeItem(KEY);
    return store?.getItem(KEY) === 'bmailx';
  } catch {
    return path === BMAILX_PATH; // storage blocked: this load only
  }
};

const now = (): boolean => {
  if (typeof window === 'undefined' || !window.location) return false;
  let type = 'navigate';
  try {
    type = (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type ?? type;
  } catch {
    /* no timing: a plain visit */
  }
  let store: Store | null = null;
  try {
    store = window.sessionStorage;
  } catch {
    /* blocked */
  }
  return decideBMailX(window.location.pathname, type, store);
};

export const BMAILX_APP = now();

/** The mailbox, and what comes before a page is open (unlock, set-up), stand alone. Every other page needs the bars. */
export const standsAlone = (route: string, onboarding: ReadonlySet<string>): boolean =>
  route === '/' || route === BMAIL_HOME || onboarding.has(route);

/** Hides the wallet's bars (mobile.css), or shows them. url/UrlSync.tsx says which on every change of page. */
export const showAlone = (on: boolean) => {
  if (on) document.documentElement.dataset.bwApp = 'bmailx';
  else delete document.documentElement.dataset.bwApp;
};
if (BMAILX_APP) showAlone(true); // from the first paint, unlock screen included
