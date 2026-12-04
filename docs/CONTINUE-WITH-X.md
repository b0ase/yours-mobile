# Continue with X

A site sends the user to `auth.bwalletx.com/x`. They sign in to X, unlock (or create in one step) a passkey bWalletX
web wallet, and the wallet signs "my key is linked to X user 123 (@alice)". The site gets back a signed **link
attestation**: this bWalletX identity key is linked to this X account.

Owner rules (RB, IDENTITY-KEY-ROOT-DESIGN 23 Nov 2026, §2 and §4):

- The bWalletX **identity key is the account**. X is a linked proof only. There is never an X-only account and never
  a magic link.
- We witness the X login and the wallet signs the link. Both are needed.
- On chain, X links are only ever written as **salted hashes**. The X id never goes on chain in clear.

Server: `site/lib/xFront.js`, routed through `site/api/auth.js` (`site/vercel.json`, host `auth.bwalletx.com`).
Wallet side: `src/mobile/auth/xLink.ts` (statement, signing, API calls). Tests: `site/test/xFront.test.js`,
`src/mobile/auth/xLink.test.ts`.

## Status

- [x] Server: start, X OAuth 2.0 + PKCE, witnessed login, signed link, attestation, verify, key file (tests)
- [x] Wallet: link statement and signing (`xLink.ts`, protocol reserved so sites can't request it)
- [x] Client `scammerscartel` registered (`site/lib/authClients.js`)
- [ ] Coming: env set on Vercel (see Owner setup)
- [ ] Coming: migration `site/migrations-proposed/20261202_x_links.sql` approved and run
- [ ] Coming: web wallet `?bwxx=1` landing: passkey unlock, or one-step passkey create, then sign and return
- [ ] Coming: pairing the web wallet with the site on the way back (`pair`)
- [ ] Coming: salted-hash anchoring of links on chain (daily, with the rest of the identity log)

Treat it as live only once every Coming item is ticked. Until the landing ships, keep `BWALLETX_X_FRONT_DOOR` unset:
`/x` then sends users straight back with `bwx_x_error=unavailable`.

## For sites

### 1. Send the user to

```
https://auth.bwalletx.com/x?client=<client id>&return=<url>[&nonce=<nonce>][&pair=<pairing params>]
```

| Param    | Required | Rule                                                                                                                                                                                                                              |
| -------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client` | yes      | Your id in `site/lib/authClients.js`, e.g. `scammerscartel`.                                                                                                                                                                      |
| `return` | yes      | Absolute URL, at most 1024 chars. `https`, no port, no user:password. Its origin must be exactly one of your registered `origins` (or, for OAuth clients, the origin of one of your `redirectUris`). Any `#fragment` is replaced. |
| `nonce`  | no       | 8 to 128 chars `[A-Za-z0-9._~-]`. Put a fresh random value in your session; it comes back inside the signed attestation.                                                                                                          |
| `pair`   | no       | Your connector's pairing parameters (what @bwalletx/connect puts after `web.bwalletx.com/m/settings?bwxpair=1&`). Its `o` must be your return origin. At most 1200 chars. Used once the wallet landing ships.                     |

A bad client or return shows an error page on auth.bwalletx.com. It never redirects anywhere.

### 2. The user comes back to

Success:

```
<return>#bwx_x=<base64url(JSON attestation)>
```

Failure:

```
<return>#bwx_x_error=<code>
```

| Code           | Meaning                                            |
| -------------- | -------------------------------------------------- |
| `cancelled`    | The user said no on X.                             |
| `x_error`      | X failed (token exchange or profile read).         |
| `unavailable`  | Continue with X is switched off or not configured. |
| `rate_limited` | Too many starts from this network.                 |
| `bad_request`  | Bad `nonce` or `pair`.                             |

The result is in the **fragment**. It never reaches a server or a `Referer`. Read it in the page, then remove it with
`history.replaceState`.

### 3. The attestation

```json
{
  "v": 1,
  "type": "x-link",
  "identityKey": "02…66 hex…",
  "x": { "id": "1234567890", "username": "alice" },
  "aud": "scammerscartel",
  "nonce": "the nonce you sent, or empty",
  "issuedAt": "2026-12-02T12:00:00.000Z",
  "signedBy": "03…attestation public key…",
  "sig": "3044…DER hex…"
}
```

`sig` is ECDSA secp256k1 over SHA-256 of this UTF-8 text (lines joined with `\n`, field order fixed):

```
bwalletx attestation v1
type=x-link
identityKey=<identityKey>
x.id=<x.id>
x.username=<x.username>
aud=<aud>
nonce=<nonce>
issuedAt=<issuedAt>
signedBy=<signedBy>
```

`signedBy` must be a key listed at `https://auth.bwalletx.com/.well-known/bwalletx-attest.json`:

```json
{
  "v": 1,
  "issuer": "https://auth.bwalletx.com",
  "keys": [{ "publicKey": "03…", "curve": "secp256k1", "types": ["x-link"] }],
  "signature": "…",
  "verify": "https://auth.bwalletx.com/x/verify"
}
```

### 4. Verify it

Easiest, from your server:

```
POST https://auth.bwalletx.com/x/verify
Content-Type: application/json

{ "attestation": "<the bwx_x value, or the JSON object>" }
→ { "valid": true, "current": true, "attestation": { … } }
→ { "valid": false, "error": "bad signature" }
```

`current` is `true` while that X account is still linked to that key, `false` once it moved, and `null` if the
server couldn't tell.

Or verify offline with `@bsv/sdk`:

```js
import { PublicKey, Signature, Utils } from '@bsv/sdk';
const text = [
  'bwalletx attestation v1',
  `type=${a.type}`,
  `identityKey=${a.identityKey}`,
  `x.id=${a.x.id}`,
  `x.username=${a.x.username}`,
  `aud=${a.aud}`,
  `nonce=${a.nonce}`,
  `issuedAt=${a.issuedAt}`,
  `signedBy=${a.signedBy}`,
].join('\n');
const ok =
  publishedKeys.includes(a.signedBy) &&
  PublicKey.fromString(a.signedBy).verify(Utils.toArray(text, 'utf8'), Signature.fromDER(Utils.toArray(a.sig, 'hex')));
```

**To use it as a sign-in**, also check `aud` is your client id, `nonce` is the one in this browser's session (then
forget it), and `issuedAt` is within the last few minutes. Without the nonce check an attestation is a public fact
("key K is linked to @alice"), not proof that the person in this browser holds K.

Use `identityKey` as the user id. `@username` can change on X. `x.id` can't.

### Register your site

Open a PR adding your site to `site/lib/authClients.js`, with `origins` (exact https origins, no wildcards):

```js
scammerscartel: {
  name: 'ScammersCartel',
  site: 'scammerscartel.com',
  redirectUris: [],
  origins: ['https://scammerscartel.com', 'https://www.scammerscartel.com'],
},
```

## How it works

1. **`GET /x`** checks the client and the return URL. It seals the flow (a random id, the PKCE verifier, client,
   return, nonce, pair, 10-minute expiry) with AES-256-GCM into an HttpOnly, Secure, SameSite=Lax cookie `bwx_x` on
   `auth.bwalletx.com` (Path `/x`). Then it redirects to `x.com/i/oauth2/authorize` with scope
   `users.read tweet.read`, `state` = the flow id, PKCE S256.
2. **`GET /x/callback`** needs the cookie, and `state` must equal its flow id. So a login started in another
   browser, or a forged callback, gets nowhere. It exchanges the code server-side (confidential client, Basic
   auth), reads `users/me` (id, username), revokes the token and drops it. The cookie is re-sealed with the
   **witnessed** X account and a new one-time link id. Then the browser goes to `https://web.bwalletx.com/m/settings?bwxx=1`.
3. **`GET /x/pending`**: the web wallet reads what to sign. It is the same site as auth.bwalletx.com, so the cookie
   is sent with `credentials: 'include'`. CORS allows only the exact web wallet origins (web, beta, desktop
   `.bwalletx.com`), with credentials. The answer includes `linkedKey` if this X account is already linked to
   another key.
4. The wallet signs, with BRC-100 `createSignature` (protocol `[2, 'bwalletx x link']`, key id `1`, counterparty
   `anyone`):

   ```
   bWalletX X link v1
   My key <identityKey> is linked to X user <id> (@<username>) at <ISO time>.
   Flow: <one-time link id>
   Replaces: <old identity key, or none>
   ```

   The protocol is reserved in the wallet (`services/reservedProtocolList.ts`), so no site can ask a user's wallet
   to sign one.

5. **`POST /x/link`** `{ identityKey, timestamp, signature, replace? }` with the cookie. It is refused from any
   Origin but the web wallet's. The server checks that the signature is by that key, over the witnessed X account
   and this login's link id, and made within 5 minutes. It applies the rules below, stores the link, signs the
   attestation, clears the cookie, and answers
   `{ ok, attestation, redirect: "<return>#bwx_x=…", pair }`. The wallet then opens `redirect`.

### Rules

- **One X account → one identity key at a time.** If it is linked to another key, `/x/link` answers 409
  `X_LINKED_ELSEWHERE` with `linkedKey`. To move it, the user taps Replace. The wallet signs again with
  `Replaces: <old key>` and sends `replace`. That is a fresh X login plus an explicit, signed replace. The old
  attestation still verifies, but `/x/verify` then says `current: false`. (Release signed by the old key alone is
  not offered: every move goes through a fresh X login.)
- **One link per X login.** The link id is burned on success (primary key on the events table). A refused attempt
  (conflict, rate limit) does not burn it, so the user can confirm Replace.
- **Abuse limits:** at most 5 links from never-seen identity keys (≈ new wallets) per IP per hour, at most 3 key
  changes per X account per day, at most 30 starts per IP per hour (per server instance), plus the auth server's
  60 requests per minute per IP. IPs are stored only as a keyed hash.
- **No X tokens are kept.** The access token is used for one `users/me` read and revoked.

### What is stored

`bwallet_x_links` (current link per X id): `x_id`, `x_username`, `identity_key`, the signed `statement` and
`signature`, `signed_at`, `replaced_key`, `created_at`, `updated_at`. `bwallet_x_link_events`: one row per link
(`flow`, `x_id`, `identity_key`, `new_key`, `changed`, `ip_hash`, `created_at`). Both RLS on, service role only.
Migration: `site/migrations-proposed/20261202_x_links.sql` (**not run**).

## Owner setup

All on the Vercel project **`bwallet`** (`site/.vercel/project.json`), which serves `auth.bwalletx.com`:

1. `X_OAUTH_CLIENT_ID`, `X_OAUTH_CLIENT_SECRET`: the "bWalletX" X app (OAuth 2.0, Web App / confidential client),
   callback `https://auth.bwalletx.com/x/callback`. (The older `X_CLIENT_ID` / `X_CLIENT_SECRET` belong to the
   in-wallet social sign-in and are not used here.)
2. `AUTH_ATTEST_PRIVATE_KEY_WIF`: a new secp256k1 key, used only for attestations. Make it offline, paste the WIF,
   keep no copy on disk. Its public key appears at `/.well-known/bwalletx-attest.json`.
3. `SOCIAL_SEAL_KEY` is already set (used by `/api/social`). The flow cookie uses a key derived from it, so the two
   can't open each other's data.
4. Run `site/migrations-proposed/20261202_x_links.sql` on the Hetzner Supabase after review.
5. `BWALLETX_X_FRONT_DOOR=1`: the switch. Set it only once the web wallet landing has shipped.

Rotating the attestation key: replace the env var and redeploy. Attestations signed by the old key stop verifying,
because only the current key is published. Sites should re-verify with `/x/verify` rather than store a trust bit
forever.

## Names reserved for an X account

Owner, 3 Dec 2026: "hooligan@bwalletx.com, so only @fthooligan can claim it". A reservation is an X hold
(`bwallet_paymail_x_holds`, `site/lib/xHolds.js`): one plain alias kept for one X account by its **numeric id**. While
it is live, register and names-add refuse the alias (and names that read as it) to every wallet that can't prove that
X account. Continue with X adds two proofs to the older ones (in-app X link, X ticket):

- the current `bwallet_x_links` row for that X id names the wallet's identity key, or
- the request carries the signed x-link attestation (`xAttestation`, the `#bwx_x` value): ours, for that X id AND the
  wallet's key, at most 30 minutes old, and the link hasn't moved to another key since.

A different X account gets "This name is reserved for its X owner." The first claim is recorded once
(`claimed_key`, `claimed_at`); after that the name is the claimant's like any other (a key change needs a fresh X
login before the new key can claim an unclaimed reservation; a claimed name moves only by the normal signed handover).

- Claim link: `https://web.bwalletx.com/claim/<alias>` (router `/m/claim/<alias>`, `src/mobile/names/ClaimXNamePage.tsx`,
  client id `bwalletx` in `site/lib/authClients.js`). A wallet with a name gets it as an extra name; one without, as its
  name. Free.
- Reserve one: `node site/scripts/reserve-x-name.mjs <alias> <@xname> [--id <numeric id>]` prints the SQL and the admin
  call (dry run). Migration: `site/migrations-proposed/20261203_x_reserved_names.sql` (adds `reserved_by`).

## Store builds

Nothing here ships in the store app. The server is site-only. `xLink.ts` is not imported by any app code yet. When
the landing ships, it must sit behind the web-only `VITE_SEEDLESS` flag (forced off in store builds). The store grep
should then also check `bwalletx x link|bwxx=1|x/pending`. The claim page is behind `X_NAME_CLAIM_ENABLED` (literal,
off in store builds); store grep `xclaim|reserved for its X owner|bwx_x`.
