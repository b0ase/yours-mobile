# Phone pairing: proving a site's origin

> **Review 3, 22 Nov 2026: origin proofs (`s`, `s2`) are no longer trusted, and the wallet ignores them.** A site's
> proof route signs for any caller that sets an `Origin` header, which a script outside a browser can do, so a proof
> made a phisher's relay session look clean. Every pairing now shows "a site that claims to be <host>"; the wallet
> returns only to the ROOT of the exact origin the relay saw (when the link asks with `ret` + `rid`); the one-tap
> sign-in needs only that return, because its signature travels ONLY in the return fragment, never over the relay, and
> arms no silent follow-up. The history below is kept for reference.

## Return to the site (v2), quick reference

Add these four optional fields to the pairing link, next to the fields you already send. Keep `v=1` and keep `s`:
older wallets ignore the new fields and still see your v1 proof.

| Field | Value                                                                                                                                                                                                                      |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ret` | The https URL to send the user back to after Allow. Exactly the origin `o` (no subdomains, since 22 Nov 2026). At most 512 bytes. No userinfo, no port. Without a valid `s2` the wallet returns to the origin's root only. |
| `rid` | A one-time request id: 16 random bytes, base64url (22 chars; 16–64 `[A-Za-z0-9_-]` accepted). New for every link.                                                                                                          |
| `b`   | Browser hint: `safari`, `chrome`, `firefox`, `samsung`, `edge`, `brave` or `other`. Optional.                                                                                                                              |
| `s2`  | The v2 proof: DER signature (hex), by a key in your `/.well-known/bwalletx-pair.json`, over the UTF-8 string below.                                                                                                        |
| `cd`  | Comparison-code length: `8` (BRC-185). Optional; without it the wallet shows the legacy 4 digits.                                                                                                                          |

```
bwallet-pair-v2|proof|<c>|<k lowercase>|<o>|<e>|<ret>|<rid>|<b, or empty>[|cd=<cd>]
```

The `|cd=<cd>` suffix is added only when the link carries `cd`, so a link without it signs exactly the old string.

**Comparison code (`cd`).** Both screens show a code derived from the shared secret. With `cd=8` it is 8 digits:
HKDF-SHA256(ikm = the compressed ECDH point, salt = channel bytes, info = `bwallet-pair-code-v2`, 64 bits), first 5
bytes as a big-endian integer, mod 10^8, zero-padded, shown as `1234 5678`. Without `cd` (sites on older
`@bwalletx/connect`, older CLIs) it is the legacy 4 digits: first 2 bytes of SHA-256(AES key bits) mod 10^4. The two
codes use independent bytes, so a link whose `cd` was stripped shows a code that doesn't match, never a matching
prefix. A wallet that understands `cd=8` says so in its hello frame (`{"t":"hello",…,"cd":8}`). A wallet that predates
`cd` sends no `cd` and shows 4 digits, so a site that asked for 8 shows the 4-digit code when the hello has no `cd`.
Negotiation is per link: new site + new wallet = 8 digits, anything older = 4.

`signPairProofV2` in `src/pair/protocol.ts` builds it. Example link (line breaks added):

```
https://www.bwallet.space/pair?v=1&r=relay.bwallet.space&c=Q2hhbm5lbElkMTIzNDU2Nw
  &k=02a1…&o=https%3A%2F%2Fwww.tokenblaster.lol&e=1793000000
  &s=3044…                       (v1 proof, unchanged)
  &ret=https%3A%2F%2Fwww.tokenblaster.lol%2Fterrornode
  &rid=Zm9vYmFyYmF6cXV4MTIzNA
  &b=chrome
  &s2=3045…                      (v2 proof over the string above)
```

After the user taps Connect, the wallet opens `ret` with the result in the fragment, so it never reaches your server:

```
https://www.tokenblaster.lol/terrornode#bwx=ok&rid=Zm9vYmFyYmF6cXV4MTIzNA
```

Since 22 Nov 2026 the fragment also carries `wk` (the wallet's pairing public key) and `f` (its sealed `ready`,
base64url of the frame's JSON): `#bwx=ok&rid=<rid>&wk=<02…>&f=<…>`. It is a CLAIM, not proof: the link carries the
channel, the site's pairing key and the rid, so anyone holding the link can seal their own `ready` (and their own
sign-in) and build this fragment. A page uses it only once the relay's wallet says hello with the same `wk` (the relay
binds one wallet to the channel). Then it saves a tab that slept through the relay (iOS freezes it while the user is
in bWallet, often swallowing hello and ready with its frozen socket), or a NEW tab, from waiting on frames already
spent. With `ln`/`lx` (the site's sign-in nonce and ISO expiry) on a PROVEN link (a valid `s2`; review 2, 22 Nov 2026), Connect also signs the standard sign-in
text for the relay-verified origin, so the user is sent to the wallet once, not twice. That signature travels ONLY in
the return's frame (CTO 22 Nov 2026); over the relay the `ready` says `ls: 1` ("signed in, see the return") and
carries no signature, because whoever holds the site end of the channel (a script can, even with a valid `s2` it
obtained for its own link) must never see it. No return possible: no fold, and the site asks on the separate sheet. An unproven link never gets that: its sign-in comes as the usual separate request and sheet ("a site that
claims to be <host>"), because an unproven "site" may be a script relaying a real site's challenge. Without a valid
`s2` the wallet returns to the origin's ROOT only (the relay's origin is the WebSocket
`Origin` header: honest from a browser, but any other client can set it), so an unproven link can't pick a path.
`@bwalletx/connect` 0.9.0 does all of this (`resumeReturnedPairing`, which hands back the starting page).

On that page: check `rid` is the one you issued (then forget it), restore the pairing you saved before navigating
(`restorePairing`) and carry on. Save the pairing state in **localStorage keyed by `rid`**, not only sessionStorage: the
web wallet returns in a new tab (below). The fragment carries no secret; sign the user in with your own
challenge/verify over the relay as today.

**When the wallet returns.** Only when all of these hold; otherwise it shows the usual "switch back to your browser"
screen and nothing else changes:

- the link carries no `s2`, or its `s2` verifies against a key at `https://<o>/.well-known/bwalletx-pair.json` (it
  binds `c`, `k`, `o`, `e`, `ret`, `rid` and `b`, so none of them can be swapped). Since 22 Nov 2026 (P0: phone
  sign-in never came back) a link without any proof returns too: sites on `@bwalletx/connect` have no well-known key,
  and the rules below already keep the return on the site the user came from. A link whose `s2` fails never returns;
- `ret` is https on exactly the origin `o` (no subdomains, never a parent domain or a look-alike), no userinfo, no
  port, at most 512 bytes; and the relay's origin equals `o`;
- `rid` has not been used on that device in the last 24 hours.

A link with only `s` (v1) still pairs and shows the host plainly, just without a return. A link with only `s2` also
counts as proven.

**Which browser.** Send `b` for the browser that opened the link (the wallet can't tell from the app):

| Where the wallet runs | `b`                                             | Opens                                                                                                                                        |
| --------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| iOS app               | `safari`, `other`, none                         | the https URL (the default browser)                                                                                                          |
| iOS app               | `chrome`                                        | `googlechromes://<host><path>…`                                                                                                              |
| iOS app               | `firefox`                                       | `firefox://open-url?url=<https URL>`                                                                                                         |
| Android app           | `chrome`, `samsung`, `firefox`, `edge`, `brave` | `intent://<host><path>…#Intent;scheme=https;package=<browser>;S.browser_fallback_url=<https URL>;end`                                        |
| Android app           | `other`, none                                   | the https URL (the default browser)                                                                                                          |
| Web wallet            | any                                             | the https URL in a new tab, after the user taps **Return** (browsers block untapped popups); the wallet tab must stay open for your requests |

Android packages: chrome `com.android.chrome`, samsung `com.sec.android.app.sbrowser`, firefox `org.mozilla.firefox`,
edge `com.microsoft.emmx`, brave `com.brave.browser`, opera `com.opera.browser`.

**Which returns carry the one-tap sign-in** (CTO 22 Nov 2026): a plain https return, or an Android explicit-package
`intent://` (scheme https, a package from this table, fallback on the same origin root): Android delivers it only to
that installed browser. Never an iOS custom scheme (`googlechromes://`, `firefox://`): any app may register those, so
on iOS Chrome/Firefox the sign-in comes as the separate sheet.

**No app installed.** `www.bwallet.space/pair` (site/pair.html) on a phone offers **Open in the bWallet app**
(`bwalletx://pair?<same params>`), **Use the web wallet**
(`https://web.bwalletx.com/m/settings?bwxpair=1&<same params>`, same request and same return) and **Get bWallet**
(`/get`). It never shows a QR or mentions a computer on a phone.

Security audit 19 Oct 2026, finding H1 (and C2/M4 on the seedless branches).

## The number on the page (`nm`)

A link with `nm=1` says: this page shows two digits when the wallet can ask for them. Both sides work them out from the
secret they share, and they are never sent: HKDF-SHA256(ikm = the compressed ECDH point, salt = channel bytes, info =
`bwallet pair number v1`, 32 bits) as a big-endian integer, mod 100, always two digits (`derivePairNumber`). Shared test
value: site key `11` × 32, wallet key `22` × 32, channel `AAECAwQFBgcICQoLDA0ODw` → `29`.

- The wallet says `nm: 1` in its hello only when its card really asks. The page then shows the digits instead of the code.
- The person types them on the card. Right: every sealed `ready` of that pairing carries `nm: 1`. A page that showed the
  number takes no `ready` without it.
- Wrong: the wallet sends a sealed `{t:'close', reason:'wrong number'}`, stores nothing and is done with that code. There
  is no second try, and the relay refuses the code to any other wallet.
- A stored pairing that reconnects never asks.
- A link never has both `nm` and `ret` or `rid`; the wallet refuses one that does.
- Without `nm` the card shows the comparison code, as before, with a box to tick.

`src/mobile/pair/numberSites.ts` lists sites that always need the number, checked against the origin the relay saw. A
listed site's link without `nm` is refused before the wallet says hello, also when it has `ret` and `rid`. The list is
empty until a site's page shows the number for every link it makes. A page on the wallet's own device has no second screen
to read from, so a site that signs people in there can't be listed yet.

## The problem

A paired site talks to the phone through relay.bwallet.space. The relay tells the phone which origin opened the
channel, but it reads that from the WebSocket `Origin` header. Browsers set that header honestly; any other client
(Node, curl, a script) can set it to anything. The comparison code doesn't help: it comes from the attacker's own key,
so the attacker's screen shows the same code.

## What ships now

1. **Pinned relay.** Pairing links must name `relay.bwallet.space` (loopback only in dev builds). Links naming any
   other relay are refused, and stored pairings that point elsewhere are dropped on load and never reconnected.
2. **No inherited trust.** A paired session runs under its own permission key, `<host>.paired.invalid`
   (`.invalid` never resolves, so no real site can hold it). It does not get the site's saved grants, its monthly
   allowance or its "Don't ask again". Everything the paired page asks for gets a fresh approval sheet, and anything
   the user grants there belongs to the paired key only.
3. The relay's origin is still checked against the QR, but only to catch honest mistakes. It is a hint, not proof.

Side effect: level-2 keys (protocol keys bound to the originator) differ between the in-app browser and a paired
session for the same site. That is deliberate.

## Origin proof (shipped 25 Oct 2026, display only)

A site may prove its origin so the phone shows its host plainly. Without a proof the phone says
**"a site that claims to be <host>"** in amber (pair screen, done screen, Paired websites).

1. Publish `https://<origin>/.well-known/bwalletx-pair.json` = `{"keys":["02…"]}` (up to 8 compressed secp256k1
   public keys; served directly, no redirect, ≤ 8 KB).
2. Add `s=<DER signature hex>` to the pairing QR: the signature by one of those keys over the UTF-8 string
   `bwallet-pair-v1|proof|<channel>|<k lowercase>|<origin>|<expiry>` (`signPairProof` in `src/pair/protocol.ts`).
   It binds the channel and the site's ephemeral key, so it can't be replayed.

A proven pairing still runs under its own `.paired.invalid` key: the proof changes what is shown, not grants.

## Sharing the site's grants (not built yet)

Let a site prove it controls its origin before a paired session can share that origin's grants:

- **Well-known key.** The site publishes a pairing public key at `https://<origin>/.well-known/bwallet-pair.json`
  (fetched by the phone over TLS, so only the real origin can publish it). The site signs
  `bwallet-pair-v1|<channel>|<site ephemeral key k>|<expiry>` with that key and sends the signature in its first
  sealed frame. The phone fetches the key itself, verifies the signature, and only then maps the session to the
  real originator. A forger can't sign without the origin's key.
- **Or a server attestation.** bwalletx.com (or the relay operator) issues a short-lived signed statement binding
  `k` to an origin, issued only after an https callback to that origin; the phone checks the signature against a
  key pinned in the app.

Either way the binding covers the channel and the ephemeral key, so a proof can't be replayed onto another channel.
Until then, paired sessions stay on their own key.

## CLI pairing

`https://cli.bwalletx.com` has no web origin to prove. A CLI session is bound to an agent account with scopes the
user picks on the phone, and the pinned relay closes the attacker-relay case. Spoofing the CLI origin on the real
relay is still possible, so the CLI confirm screen must keep treating the request as untrusted (user picks scopes,
caps and expiry).
