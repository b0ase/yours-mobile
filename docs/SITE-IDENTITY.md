# Your identity, and a key for one site only

Spec for site developers. bWalletX, 14 Dec 2026. Licence: CC BY 4.0 (like the other Open Kit specs).

Code: `src/services/siteIdentity.ts` (the new-site question), `src/services/siteKeys.ts` (the site-only key),
`src/background.ts` (wiring). Tests: `src/services/siteIdentity.test.ts`, `src/services/siteKeys.test.ts`.

## Status

- [x] The wallet never fakes the identity key. `getPublicKey({ identityKey: true })` returns the real key or the normal
      BRC-100 denial.
- [x] A third-party site that is new on this device sees a plain-words identity line on the sheet. It is pre-ticked and
      can be unticked.
- [x] Family sites and sites already used on this device see the sheet exactly as before.
- [x] Revoke all for a site clears its recorded choice.
- [x] The site-only key protocol, `[2, 'site identity key']`, with the wallet enforcing `keyID` = the caller's host.
- [ ] Other BRC-100 wallets: this protocol name is a convention, not a BRC yet. Another wallet derives the same BRC-42
      key from the same call, but it may not enforce the `keyID` rule.

## Why

> "Do not silently substitute a derived public key where the other party expects the BRC-100 master identity or a
> certificate bound to it. That breaks interoperability and may invalidate verification. Any pairwise mechanism must be
> negotiated and tested as part of the protocol, with a clearly defined trust and recovery model."
>
> Craig Wright, "Build Your Own Bitcoin Wallet: Privacy, ECDH and the Power of BRC-100", 5 Dec 2026

So the wallet does two separate things:

1. When a site asks for **your identity**, you get a clear choice. The site gets either the real identity key or a
   denial it already knows how to handle. It never gets some other key in its place.
2. A site that only needs to recognise you **on its own site** can ask for a key made for that site alone, openly, with
   its own protocol name. Nothing is swapped behind the site's back.

## 1. The identity key

### What the site calls

```js
const { publicKey } = await wallet.getPublicKey({ identityKey: true });
```

Unchanged BRC-100. The result is the user's real identity key (the one their certificates and paymail bind to), or a
rejection with `code: 'ERR_PERMISSION_DENIED'`.

### What the user sees

| Site                                            | Identity line on the sheet                                                                |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Family site, or one already used on this device | See your public identity (the key that names you)                                         |
| Third-party site new on this device             | Share your identity with `<site>`. Sites that have it can recognise you across each other |

On a new site the line stands on its own above "This lets `<site>`:" and the other lines. It is pre-ticked, so an
ordinary sign-in is still one tap on Allow.

- **Allow, line ticked:** the site gets the identity key. The choice is remembered, so later sheets use the usual wording.
- **Allow, line unticked:** the identity request is denied (`ERR_PERMISSION_DENIED`). Everything else ticked on the sheet
  is still allowed. The choice is remembered: later identity-key requests from that site are denied without a sheet,
  until the user chooses Revoke all for the site in Settings › Permissions.
- **Not now:** the whole sheet is declined for now. Nothing is remembered.

When the sheet's Remember switch is off, nothing about the identity line is remembered either.

**Handle the denial.** A site should treat `ERR_PERMISSION_DENIED` on the identity key as "this person didn't share
who they are". Either carry on as a guest, or offer the site-only key below.

### Which sites are "family"

`bwalletx.com` and `bchatx.com` with every subdomain, the b\*X theme sites and `tokenblaster.lol`, `bitcoinchat.online`,
and `localhost` / `127.0.0.1` for development.

### Which sites count as "already used on this device"

When this version first runs, the wallet takes a one-time list of every site the device had already used:

- sites in the connection log first seen before then;
- sites in the reconnect records;
- both sides of approved framed-site pairs;
- and, checked at ask time per account, any site holding a permission grant from before then.

A site the person used only on another device, or before a restore, is new here. It sees the new wording, still
pre-ticked, so nothing breaks.

## 2. The site-only key

For a site that wants to recognise a returning user on its own site without learning their identity key.

### The call

| Field          | Value                                                                        |
| -------------- | ---------------------------------------------------------------------------- |
| `protocolID`   | `[2, 'site identity key']`                                                   |
| `keyID`        | your site's own host: `location.host` lower case (port kept, `:443` dropped) |
| `counterparty` | `'self'`                                                                     |

```js
const SITE_KEY = { protocolID: [2, 'site identity key'], keyID: location.host.toLowerCase(), counterparty: 'self' };

// The key that stands for this person on your site only.
const { publicKey } = await wallet.getPublicKey(SITE_KEY);

// Sign in: sign your server's challenge with it.
const { signature } = await wallet.createSignature({ ...SITE_KEY, data: challengeBytes });
```

Your server checks the signature with the public key alone. The signature is ECDSA over SHA-256 of `data`, DER-encoded:

```js
import { PublicKey, Signature } from '@bsv/sdk';
const ok = PublicKey.fromString(publicKey).verify(challengeBytes, Signature.fromDER(signature));
```

`encrypt`, `decrypt`, `createHmac`, `verifyHmac` and `verifySignature` work the same way with the same three fields, for
data only your site and this person should read. The first call shows the normal sheet, with the line
"Use a key made only for `<site>`. Other sites can't use it to recognise you".

### What the wallet enforces

Checked before any sheet, on every path into the wallet. A call that breaks a rule is refused with a plain message
(`code: 'ERR_PROTOCOL_REFUSED'` where the transport carries codes):

1. `keyID` must equal the caller's own host. The refusal names the value it expected. So site A can never get, sign
   with or decrypt under site B's key.
2. `counterparty` must be `'self'`.
3. Security level 2 only.
4. Not `privileged`.
5. `createSignature` signs `data`; `hashToDirectlySign` is refused.
6. `revealSpecificKeyLinkage` is refused on this protocol.

Certificates and BRC-29 payments don't use this protocol, and the wallet offers neither on it.

### The key itself

It is the BRC-42 child of the user's root key for invoice `2-site identity key-<host>`, with counterparty `self`.
Nothing is substituted: it is exactly the key any BRC-100 wallet derives for this call.

### Recovery

The key comes from the user's 12 words and the host alone. A restore on any device gives the same key for the same
host, with no records needed. Consequences:

- Changing your site's host (or port) changes the key. Link the old and new keys yourself, while signed in on both.
- On a phone paired through a relay, whose origin the wallet can't prove, the caller's host is
  `<host>.paired.invalid`. That is a different key from the browser one. The refusal message tells the site the
  `keyID` the wallet expects.

### Trust model

- The site learns only its own key. Two sites with site-only keys can't match the person from their keys.
- The site can't prove the key belongs to any identity, certificate or paymail. If you need that, ask for the identity
  key and let the person choose.
- Anyone who has the 12 words can produce the key. Treat it like any account credential.

## When to use which

| You need                                                     | Ask for                         |
| ------------------------------------------------------------ | ------------------------------- |
| A returning user on your own site                            | the site-only key               |
| Their paymail, certificates, or a name other sites also know | the identity key                |
| Payments to them                                             | BRC-29 against the identity key |
