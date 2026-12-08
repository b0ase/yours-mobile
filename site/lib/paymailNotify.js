'use strict';
/**
 * Instant paymail receipts (owner, 6 Dec 2026: "It MUST be instant"). After `receive` stores a payment, two
 * best-effort calls to bwalletx-push (push.bwalletx.com), HMAC-signed with the scheme the offer receipts already use
 * (lib/offerReceipts.js notifyDirector; x-b-signature over `<unix s>.<body>` with PUSH_EVENTS_SECRET):
 *
 *   1. POST /v1/paymail/events {identityKey}: every open wallet of that key holds a stream there
 *      (bwalletx-push src/paymail/live.ts) and collects its inbox at once. Sent first, nothing to wait for.
 *   2. POST /v1/push/events {handles, payload}: a phone notification, "$2.00, sender says boase@handcash.io", to the
 *      bChat handles this key owns (devices register under the bChat handle). A handle goes in only when bit-sign
 *      says this key owns it, so a payment to alice@ never rings a stranger's bChat account called "alice".
 *
 * Neither carries a secret or anything that lets anyone collect: collecting still takes the wallet's signed inbox
 * request. Nothing here may fail or slow the receive (see `inBackground`).
 *
 * Env: PUSH_EVENTS_URL (e.g. https://push.bwalletx.com/v1/push/events), PUSH_EVENTS_SECRET (= the push server's
 * BWALLETX_AGENT_SECRET), PAYMAIL_LIVE_EVENTS_URL (optional; default: /v1/paymail/events on PUSH_EVENTS_URL's host).
 */
const { createHmac } = require('node:crypto');

const LIVE_TIMEOUT_MS = 2500;
const PUSH_TIMEOUT_MS = 4000;
const RATE_TIMEOUT_MS = 1500;
const OWNER_TIMEOUT_MS = 3000;
/** Without Vercel's waitUntil, the most the receive waits for the notifications before it answers anyway. */
const FALLBACK_WAIT_MS = 800;
const ALIAS_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

const sign = (body, secret, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

function liveUrl(env) {
  if (env.PAYMAIL_LIVE_EVENTS_URL) return env.PAYMAIL_LIVE_EVENTS_URL;
  if (!env.PUSH_EVENTS_URL) return '';
  try {
    return new URL('/v1/paymail/events', env.PUSH_EVENTS_URL).toString();
  } catch {
    return '';
  }
}

async function postSigned(f, url, secret, payload, timeoutMs) {
  const body = JSON.stringify(payload);
  try {
    const r = await f(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-b-signature': sign(body, secret) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** Resolve within `ms` with the value, or with `fallback`; never rejects. */
const within = (p, ms, fallback) =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    Promise.resolve(p)
      .then(resolve, () => resolve(fallback))
      .finally(() => clearTimeout(t));
  });

/** "$2.00" with a USD rate (USD per BSV), else "0.0004 BSV". */
function amountText(satoshis, rate) {
  const sats = Math.max(0, Math.floor(Number(satoshis) || 0));
  if (Number.isFinite(rate) && rate > 0) {
    const usd = (sats / 1e8) * rate;
    return usd > 0 && usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`;
  }
  const bsv = sats / 1e8;
  return `${bsv >= 0.01 ? bsv.toFixed(4) : bsv.toFixed(8).replace(/0+$/, '').replace(/\.$/, '')} BSV`;
}

/** The sender's own words (paymail metadata): printable, one line, short. Empty when nothing usable is left. */
// Control characters, zero-width marks and bidi overrides: they could hide or reorder what the notification says.
const HIDDEN = (c) =>
  c < 0x20 ||
  (c >= 0x7f && c <= 0x9f) ||
  (c >= 0x200b && c <= 0x200f) ||
  (c >= 0x202a && c <= 0x202e) ||
  (c >= 0x2066 && c <= 0x2069);

function cleanSender(s) {
  return Array.from(String(s || ''))
    .filter((ch) => !HIDDEN(ch.codePointAt(0)))
    .join('')
    .trim()
    .slice(0, 64);
}

/**
 * Nobody checks the sender name (the payer types it into the paymail metadata), so the text never presents it as who
 * paid: it is shown only when it is shaped like a paymail or a $handle, and only as the sender's own claim. Free text
 * ("Your bank: call …") is left out. The amount is real: the payment is on the network before anyone is told.
 */
const CLAIMED_SENDER = /^(?:\$[a-z0-9][a-z0-9._-]{0,62}|[a-z0-9][a-z0-9._+-]{0,62}@[a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i;

const notificationText = (satoshis, rate, sender) => {
  const who = cleanSender(sender);
  const claim = CLAIMED_SENDER.test(who) ? `, sender says ${who}` : '';
  return { title: 'Payment received', body: `${amountText(satoshis, rate)}${claim}` };
};

/**
 * Tell the recipient's wallets and phones. Resolves { live, push } (true = the push server took it); never rejects.
 * `handleOwner(alias, key)` → { matches, active } (bit-sign); `rate()` → USD per BSV or null.
 */
async function notifyPaymailReceived(
  { identityKey, aliases = [], satoshis, sender },
  { env = process.env, f = fetch, rate = async () => null, handleOwner } = {},
) {
  const secret = env.PUSH_EVENTS_SECRET;
  const out = { live: false, push: false };
  if (!secret || !identityKey) return out;
  const lurl = liveUrl(env);
  const live = lurl ? postSigned(f, lurl, secret, { identityKey }, LIVE_TIMEOUT_MS) : Promise.resolve(false);
  const push = (async () => {
    if (!env.PUSH_EVENTS_URL || !handleOwner) return false;
    const names = [...new Set(aliases.map((a) => String(a || '').toLowerCase()))].filter((a) => ALIAS_RE.test(a));
    const [owned, usd] = await Promise.all([
      Promise.all(
        names.map((a) =>
          within(
            Promise.resolve(handleOwner(a, identityKey)).then((o) => (o && o.matches && o.active ? a : null)),
            OWNER_TIMEOUT_MS,
            null,
          ),
        ),
      ),
      within(rate(), RATE_TIMEOUT_MS, null),
    ]);
    const handles = owned.filter(Boolean);
    if (!handles.length) return false;
    const { title, body } = notificationText(satoshis, usd, sender);
    return postSigned(
      f,
      env.PUSH_EVENTS_URL,
      secret,
      // kind paymail_received: the wallet collects at once when it shows or opens this (src/mobile/names/paymailLive.ts).
      { handles, payload: { title, body, data: { kind: 'paymail_received' } } },
      PUSH_TIMEOUT_MS,
    );
  })().catch(() => false);
  [out.live, out.push] = await Promise.all([live, push]);
  return out;
}

/**
 * Run `p` after the response. On Vercel, the request context's waitUntil (what @vercel/functions waitUntil calls)
 * keeps the function alive for it while the receive answers at once. Elsewhere, wait at most `maxWaitMs` so a slow
 * push server can never hold up a payment. Never rejects.
 */
function inBackground(p, maxWaitMs = FALLBACK_WAIT_MS) {
  const safe = Promise.resolve(p).catch(() => undefined);
  let ctx = null;
  try {
    ctx = globalThis[Symbol.for('@vercel/request-context')]?.get?.() ?? null;
  } catch {
    ctx = null;
  }
  if (ctx && typeof ctx.waitUntil === 'function') {
    try {
      ctx.waitUntil(safe);
      return Promise.resolve();
    } catch {
      /* fall through to the bounded wait */
    }
  }
  return within(safe, maxWaitMs, undefined);
}

module.exports = {
  FALLBACK_WAIT_MS,
  amountText,
  cleanSender,
  notificationText,
  liveUrl,
  notifyPaymailReceived,
  inBackground,
};
