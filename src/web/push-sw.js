/* bWalletX web wallet: Web Push service worker (served as /push-sw.js, vite.config.web.ts).
 * Shows what push.bwalletx.com sends ({title, body, tag, data, urgent}) and, on a click, focuses the wallet
 * and opens the room: an open tab gets a message, otherwise a new one opens with ?push=<rooms|dms>:<TICKER>.
 * Mirrors src/mobile/push/logic.ts (webNotification, routeFromData, routeToQuery); keep them in step. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let p = {};
  try {
    p = event.data ? event.data.json() : {};
  } catch (_) {
    p = {};
  }
  const data = p && typeof p.data === 'object' && p.data ? p.data : {};
  event.waitUntil(
    self.registration.showNotification(typeof p.title === 'string' && p.title ? p.title : 'bWalletX', {
      body: typeof p.body === 'string' ? p.body : '',
      tag: typeof p.tag === 'string' && p.tag ? p.tag : undefined,
      data,
      icon: './icons/icon192.png',
      requireInteraction: p.urgent === true,
    }),
  );
  // A paymail receipt (src/mobile/names/paymailLive.ts): open wallet tabs collect at once (PushEngine.tsx).
  if (data.kind === 'paymail_received')
    event.waitUntil(
      self.clients
        .matchAll({ type: 'window', includeUncontrolled: true })
        .then((cs) => cs.forEach((c) => c.postMessage({ type: 'bwallet-paymail' })))
        .catch(() => undefined),
    );
});

const routeQuery = (d) => {
  if (!d || d.kind === 'call') return '';
  // "New sign-in to bChat" → Settings › Chat › Recent sign-ins (src/mobile/push/logic.ts).
  if (d.kind === 'sign_in') return 'push=signins:';
  // Meeting invite (owner, 26 Oct 2026; logic.ts meetingRoute): live → the room, otherwise the bMail Inbox on it.
  if (d.kind === 'meeting_invite') {
    let mt = typeof d.ticker === 'string' ? d.ticker : '';
    if (!mt && typeof d.url === 'string') {
      const mm = /^https:\/\/(?:www\.)?bchatx\.com\/room\/([^/?#]+)/.exec(d.url);
      if (mm) mt = decodeURIComponent(mm[1]);
    }
    mt = mt.trim().replace(/^\$/, '').toUpperCase();
    if (!/^[A-Z0-9_.-]{1,64}$/.test(mt)) return '';
    const start = typeof d.startsAt === 'string' ? Date.parse(d.startsAt) : NaN;
    const mins = Number(d.durationMin) > 0 ? Number(d.durationMin) : 60;
    const now = Date.now();
    const live = Number.isFinite(start) && now >= start && now < start + mins * 60000;
    return `push=${live ? 'rooms' : 'mail'}:${encodeURIComponent(mt)}`;
  }
  let t = typeof d.ticker === 'string' ? d.ticker : typeof d.room === 'string' ? d.room : '';
  if (!t && typeof d.url === 'string') {
    const m = /\/room\/([^/?#]+)/.exec(d.url);
    if (m) t = decodeURIComponent(m[1]);
  }
  t = t.trim().replace(/^\$/, '').toUpperCase();
  if (!/^[A-Z0-9_.-]{1,64}$/.test(t)) return '';
  const dm = d.dm === true || d.dm === 'true' || d.dm === '1';
  // A document to sign in that room (bit-sign sign_request): data.documentId, else ?doc=<id> on its url.
  let doc = typeof d.documentId === 'string' ? d.documentId : '';
  if (!doc && typeof d.url === 'string') {
    const dm2 = /[?&]doc=([A-Za-z0-9-]{1,64})(?:[&#]|$)/.exec(d.url);
    if (dm2) doc = dm2[1];
  }
  const docPart = /^[A-Za-z0-9-]{1,64}$/.test(doc) ? `/${doc}` : '';
  return `push=${dm ? 'dms' : 'rooms'}:${encodeURIComponent(t)}${docPart}`;
};

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const query = routeQuery(event.notification.data);
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const own = wins.find((c) => new URL(c.url).origin === self.location.origin);
      if (own) {
        await own.focus();
        if (query) own.postMessage({ type: 'bwallet-push-route', query: `?${query}` });
        return;
      }
      await self.clients.openWindow(`./${query ? `?${query}` : ''}`);
    })(),
  );
});
