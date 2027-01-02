/**
 * Screens a tapped notification can open when it isn't about a room. Each is a name this wallet knows; its address is
 * always built here, from that name and at most one checked id. Nothing the notification carries is opened as a link.
 */
import { documentsRoute } from '../bmail/documents';

export type PlaceId = 'inbox' | 'signed' | 'support' | 'review' | 'invites' | 'identity' | 'wallet';
export type Place = { place: PlaceId; id?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TICKET_RE = /^\d{1,12}$/;
/** The places that can name one thing, and what its id looks like. */
const IDS: Partial<Record<PlaceId, RegExp>> = { signed: UUID_RE, support: TICKET_RE };
const PLACES: readonly PlaceId[] = ['inbox', 'signed', 'support', 'review', 'invites', 'identity', 'wallet'];

/** A place with its id checked (a bad id is dropped: the place's own list opens), or null for a name we don't know. */
export const placeOf = (place: unknown, id?: unknown): Place | null => {
  const p = PLACES.find((x) => x === place);
  if (!p) return null;
  return typeof id === 'string' && IDS[p]?.test(id) ? { place: p, id } : { place: p };
};

/** Push kinds with no room → the nearest screen. */
export const placeFromData = (data: Record<string, unknown>): Place | null => {
  switch (data.kind) {
    case 'co_sign_request':
      return placeOf('inbox');
    case 'licence_signed':
      return placeOf('signed', data.documentId);
    case 'support_reply':
      // The ticket's number is only on its link ("/support/T-1001"): the number is read, the link is not used.
      return placeOf('support', /^\/support\/T-(\d{1,12})$/.exec(typeof data.url === 'string' ? data.url : '')?.[1]);
    case 'job_review':
      return placeOf('review');
    case 'invite_declined':
      return placeOf('invites');
    case 'kyc':
      return placeOf('identity');
    case 'paymail_received':
      return placeOf('wallet');
    default:
      return null;
  }
};

/** Where a place lives inside the wallet; null for the two the tab bar opens (identity, wallet). */
export const placeRoute = ({ place, id }: Place): string | null => {
  switch (place) {
    case 'inbox':
      return documentsRoute('/contracts/mine/inbox');
    case 'signed':
      return documentsRoute(id ? `/contracts/signed/${id}` : '/contracts/mine/signed');
    case 'support':
      return documentsRoute(id ? `/support/T-${id}` : '/support');
    case 'review':
      return documentsRoute('/contracts/review');
    case 'invites':
      return documentsRoute('/invite');
    default:
      return null;
  }
};

// PushEngine sits outside the router, so it only records the request; OpenPlace (inside the router) goes there.
const EVENT = 'bwallet:open-place';
let pending: string | null = null;

export const requestPlaceRoute = (route: string) => {
  pending = route;
  try {
    window.dispatchEvent(new Event(EVENT));
  } catch {
    /* no window (tests) */
  }
};
export const takePlaceRoute = (): string | null => {
  const r = pending;
  pending = null;
  return r;
};
export const onPlaceRoute = (fn: () => void) => {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
};
