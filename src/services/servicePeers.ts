/**
 * Signing in to a service through a site (BRC-103, "auth message signature"). The service is only known by its key, and
 * nothing says whose server that is, so a site can ask to speak as the user to a service that belongs to somebody else.
 * What the wallet does know is which other sites already use the same service for this person: then the line says so, in
 * red, and is not ticked (permissionBundle.ts).
 */
import { isAnyoneCounterparty } from './sharedKeySigning';
import { AUTH_MESSAGE_PROTOCOL, isAuthMessageArgs } from './ownBackendKeys';
import { sameSite } from './crossSiteSignGuard';
import { bareHost } from './signDataScan';

type Asked = { type?: string; protocolID?: unknown; counterparty?: string };
type Held = {
  key: { type: string; originator: string; protocolLevel?: number; protocolName?: string; counterparty?: string };
  expiry: number;
};

/** The key of the one service a request would sign in to, or null when it is any other request. */
export const serviceKeyOf = (r: Asked): string | null => {
  if (r.type !== 'protocol' || !isAuthMessageArgs(r)) return null;
  const key = r.counterparty;
  return key && key !== 'self' && !isAnyoneCounterparty(key) ? key.trim().toLowerCase() : null;
};

export type SharedService = { name: string; key: string; why: string };
/**
 * Services made to be used from any site, such as a public message relay: that another site uses one too says nothing,
 * so it is no reason to warn. Each is listed by its exact host name with the key that host itself answers with in a
 * BRC-103 handshake, and why it is here. Short on purpose: on a service kept for one site's users, the warning is the
 * only sign that another site is asking to act as them. Never add a key taken from a site's request.
 *
 * Our own servers and 1Sat's are not here: no site may sign in to those at all (ownBackendKeys.ts).
 */
export const SHARED_SERVICES: readonly SharedService[] = [];

/** Hosts of the other sites that may sign in to the same service now, or null when the request is not such a sign-in. */
export const otherSitesAt = (
  r: Asked & { originator: string },
  held: readonly Held[],
  now = Date.now(),
  shared: readonly SharedService[] = SHARED_SERVICES,
) => {
  const key = serviceKeyOf(r);
  if (!key) return null;
  if (shared.some((s) => s.key.toLowerCase() === key)) return [];
  const me = bareHost(r.originator);
  const hosts = held
    .filter(
      (g) =>
        g.key.type === 'protocol' &&
        g.key.protocolLevel === 2 &&
        g.key.protocolName?.trim().toLowerCase().replace(/\s+/g, ' ') === AUTH_MESSAGE_PROTOCOL &&
        g.key.counterparty?.trim().toLowerCase() === key &&
        (g.expiry === 0 || g.expiry * 1000 > now),
    )
    .map((g) => bareHost(g.key.originator))
    .filter((h): h is string => !!h && !(me && sameSite(h, me)));
  return [...new Set(hosts)];
};
