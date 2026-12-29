# Known computers: connecting our own apps without asking every time

Status: DESIGN ONLY. Nothing here is built. The security review comes before any code.

## The problem

bWriterX, bSheetsX and bOfficeX keep a person's documents locked with the person's own wallet keys. When one of them
runs beside the wallet in the same browser, the browser tells the wallet which site is asking. When it reaches the
wallet through a pairing (a scanned code, or a link), nothing does: the relay repeats an `Origin` header, and a script
can write anything there. So a pairing that says "bWriterX" is a claim.

Today (`services/outsiderWarning.ts`) such a pairing gets one line on the connect card. It says the name is only a
claim, it is never ticked for the person, and the permission belongs to that pairing and ends with it, or after 7 days.
A pairing also ends after 24 hours unused. So an honest person ticks the same line again and again, and learns to tick
it without reading.

**What this leaves open today:** somebody who gets a person to scan their code, says they are bWriterX, and gets the
person to tick the line, can open that person's documents until the pairing ends.

## Why proofs were switched off (22 November 2026)

A site used to be able to prove its address: it published a key at `/.well-known/bwalletx-pair.json` and signed the
pairing link with it. The signing had to be done by the site's server for whoever opened the page, because nobody is
signed in yet at that point. The server judged the caller by its `Origin` header. A script sets that header freely, so a
stranger could ask the real site to sign the stranger's own link, and the wallet then showed it as proven. A false proof
is worse than none, so the wallet ignores them all (`docs/PAIRING-ORIGIN-PROOF.md`, `mobile/pair/sessions.ts`).

**What it takes to bring them back.** The proof has to come from something only a page at that address can do in a real
browser, not from what a server is told:

1. **Same device, website and wallet.** The wallet opens the site's true https address with a one-time secret after the
   `#`. The browser takes it to that address and nowhere else. The page sends the secret back through the pairing, sealed
   and bound to the channel and both pairing keys. A script that only said it was the site never sees it. The wallet
   already opens such a return for the one-tap sign-in, so most of the parts exist. Only plain https returns and Android
   links that name the browser count; never a custom scheme another app can register.
2. **Computer with the Chrome extension.** The extension sees the page's real address, so it could sign "this channel
   was opened by a page at app.bwriterx.com" for a phone that already knows that extension. Of little use alone: a person
   with the extension can use the wallet in it.
3. **Website on a computer, wallet on a phone, no extension.** We know of no proof today. Known computers (below) is the
   answer for this case.
4. **The Mac apps.** `desktop.bwriterx.com` and `desktop.bsheetsx.com` are names the apps use for themselves, not
   websites. There is no address to prove, and a secret shipped inside an app can be taken out of it. Known computers is
   the answer here too.

A brought-back proof must set `provenPairing.ts` for one pairing, end with it, and never be inferred from a stored flag.

## The design

### 1. First time on a computer: a code to compare

A computer's own key says "the same computer as before". It says nothing the first time, because a forger's machine
makes a key too. So the first pairing keeps a check by the person, and it comes first in the build:

- After Connect, the app keeps showing the pairing's code until the wallet says the documents line was answered. Today
  the window closes as soon as the pairing is made, so there is nothing left to compare.
- The card's line shows the same code: "Check it matches the code in bWriterX on this computer."
- 8 digits (`cd=8`), never the old 4.

**What the code does and doesn't do.** Both ends of a pairing always show the same code, a forger's too. It stops a code
that reached the person some other way: a picture in a message, a code swapped on a page, a pairing begun by somebody
else. It doesn't stop a fake "bWriterX" page the person opened themselves and is looking at, because that page shows the
right code as well. In the Mac apps the code must therefore be drawn in the app's own window frame, outside the web
page, and the card should say to look there.

### 2. The computer's key

- Made on first use, one for each app on each computer (for a website, one for each browser profile). Never sent
  anywhere, never backed up, never shared between apps.
- **Mac apps:** made and used in the app's main process and kept with Electron `safeStorage` (the Mac's Keychain). The
  page can ask "sign this pairing" and nothing else. If `safeStorage` isn't available, the app makes no key and is asked
  every time, as today.
- **Websites:** a WebCrypto key marked not extractable, in the site's IndexedDB. Clearing site data removes it, and that
  browser is new again.

### 3. Each pairing is signed

After both sides have the shared key, and inside the sealed channel, so the relay sees nothing:

    { t: 'known', p: <public key>, s: <signature> }
    signed: bwallet-known-v1|<channel>|<site's pairing key>|<wallet's pairing key>|<claimed origin>

It names this channel and both pairing keys, so it can't be used again for another pairing or passed on by somebody in
the middle. A missing or wrong signature means "not known", never an error the person sees.

### 4. What the wallet keeps

For each account, in the wallet's own storage (never in a permission's words, as `services/allowedByHand.ts`): the
public key's fingerprint, the origin it claimed, when it was first and last used, and the ID of the wallet account.

A known computer is a fourth answer beside `proven`, `claimed` and `other` (`pinStanding`): **`known`**. It must never be
treated as `proven`: the wallet knows it is the same computer, not that it is bWriterX.

- Known, and the same claimed origin: the documents line isn't shown again. The new pairing gets the same permission, for
  itself, for 7 days at most. The connect card still appears, so nothing connects without the person.
- Known, but now claiming another origin: treated as new.
- 90 days without use: forgotten.
- A new account in the wallet starts with no known computers.
- The first document opened through a **new** computer is mentioned once, as today. Through a known one, never.

### 5. Seeing and removing them

Settings › Paired websites gets a second part, "Known computers": the app's name as claimed, "first connected 29 Dec 2026",
"last used today", and **Forget**. Forget ends its live pairings and their permissions at once, and the next connection is
new. "Forget all" is there too. Signing out of the wallet or removing the account forgets them.

A computer's name is written by the app, so it is shown as its words, in quotes, and never decides anything.

### 6. What a stolen key could do

With a copy of the key and a person who scans the thief's code and taps Connect, the thief's pairing skips the documents
line and can open that person's documents until the pairing ends. It can't spend, can't sign in as the person elsewhere,
can't connect without a scan and a tap, and is no use against anybody else's wallet. The person sees one more pairing in
the list, but no "new connection" note, because the wallet can't tell.

Getting the key out of a Mac app needs a program already running as that person, which can also read the documents in the
open app. So the key raises what a thief can do later, from another machine. Two limits follow: known computers lapse
after 90 days unused, and two live pairings from one key at the same time drop it back to "new" for both.

## What changes where

| Where                          | Change                                                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Wallet, `src/pair/protocol.ts` | The `known` message, its signed text, and checking it                                                                                |
| Wallet, `mobile/pair`          | Checks it before the first request is answered; the list and Forget; the code on the documents line                                  |
| Wallet, `services`             | `known` in `pinStanding`; the record; the permission for a known computer's new pairing, written by `outsiderWarning.ts` only        |
| `@bwalletx/connect`            | Makes and keeps the website key; signs each pairing; keeps the code on screen until the wallet says it was answered; asks for `cd=8` |
| bWriterX and bSheetsX for Mac  | Key in the main process; "sign this pairing" for the page; the code in the window frame; "Forget this computer" in the app           |

Older wallets ignore the message. Older apps send none and stay as today. Neither side needs the other to go first.

## Order

1. The code: `@bwalletx/connect` and the apps keep it on screen, then the wallet shows it on the line.
2. The key in the Mac apps and the wallet's list with Forget.
3. The key for the websites.
4. Proof for website and wallet on one device.

## Questions for the review

1. Should a website's key count at all? Any script running on that site can use it while the page is open.
2. Is "two pairings at once" a fair sign of a copied key, or will two windows of one Mac app set it off?
3. Is 90 days right, or should it match the 7 days of the permission?
4. Should a known computer still show the line, already explained but unticked, once a month?
