// Sign in with bWalletX: the apps allowed to ask (docs/SIGN-IN-WITH-BWALLETX.md).
// A static allowlist for now. Every client is a PUBLIC client (no secret): PKCE S256 is required instead.
// To add an app: give it a short id, the name and site the wallet shows, and its exact redirect URIs
// (exact string match, no wildcards). Ship it in a PR; there is no self-serve registration yet.
// Continue with X (lib/xFront.js) returns only to a client's `origins` (exact https origins), or, when a client
// lists none, to the origins of its redirect URIs. A client that only uses Continue with X has no redirect URIs.
'use strict';

/** @type {Record<string, { name: string, site: string, redirectUris: string[], origins?: string[] }>} */
const CLIENTS = {
  bchatx: {
    name: 'bChatX',
    site: 'bchatx.com',
    redirectUris: ['https://bchatx.com/auth/bwalletx/callback', 'https://www.bchatx.com/auth/bwalletx/callback'],
  },
  'bit-sign': {
    name: 'bit-sign',
    site: 'bit-sign.online',
    redirectUris: [
      'https://bit-sign.online/auth/bwalletx/callback',
      'https://www.bit-sign.online/auth/bwalletx/callback',
    ],
  },
  dnsdex: {
    name: 'DNS DEX',
    site: 'dns-dex.com',
    redirectUris: [
      'https://www.dns-dex.com/api/auth/callback/bwalletx',
      'https://dns-dex.com/api/auth/callback/bwalletx',
    ],
  },
  clawdex: {
    name: 'CLAW DEX',
    site: 'claw-dex.com',
    redirectUris: [
      'https://claw-dex.com/api/auth/callback/bwalletx',
      'https://www.claw-dex.com/api/auth/callback/bwalletx',
    ],
  },
  // Continue with X only (no OAuth redirect URIs): the Scam City / ScammersCartel site.
  scammerscartel: {
    name: 'ScammersCartel',
    site: 'scammerscartel.com',
    redirectUris: [],
    origins: ['https://scammerscartel.com', 'https://www.scammerscartel.com'],
  },
  // Continue with X only: the web wallet's own pages, e.g. claiming a name reserved for an X account
  // (/claim/<alias>, src/mobile/names/xClaim.ts). Returns only to the wallet's own origins.
  bwalletx: {
    name: 'bWalletX',
    site: 'bwalletx.com',
    redirectUris: [],
    origins: ['https://web.bwalletx.com', 'https://beta.bwalletx.com', 'https://desktop.bwalletx.com'],
  },
  // For developers trying the flow on their own machine. Redirects only ever land on the user's own localhost.
  'local-dev': {
    name: 'Local test app',
    site: 'localhost',
    redirectUris: ['http://localhost:3000/callback', 'http://127.0.0.1:3000/callback'],
  },
};

module.exports = { CLIENTS };
