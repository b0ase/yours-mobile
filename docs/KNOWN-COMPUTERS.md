# Known computers: connecting our own apps without asking every time

Status: DESIGN ONLY. Nothing here is built. Updated 29 December 2026 with the security review's decisions; it is reviewed
again before any code.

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
   links that name the browser count; never a custom scheme another app can register. Three rules go with it:
   - The page takes the secret out of the address bar before any other script on it runs.
   - Only a page with no outside scripts takes part: no analytics, no tag manager, nothing from another address.
   - The secret works once, and for a minute at most.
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
  anywhere, never backed up, never shared between apps. A counter is kept with it (section 3).
- **Mac apps:** the app's main process makes the computer's key **and** every pairing's own key and channel, and holds the
  connection to the relay. It signs only a pairing it made itself, from its own values. The page may say "sign the
  current pairing" and nothing more: it never passes a channel, a key or a text, so a page that has been tampered with
  can't get another pairing signed. The computer's key is kept with Electron `safeStorage` (the Mac's Keychain). If that
  isn't available, the app makes no key and is asked every time, as today.
- **Websites:** a WebCrypto key marked not extractable, in the site's IndexedDB. The connector signs only pairings it
  created, and only when it runs in the top page, never in a frame. Clearing site data removes the key, and that browser
  is new again. **A website's key counts as known only after two other things are done:** our sites set `hosted: false`,
  so their connector comes with the site and not from another address, and signed update channels exist for it. Until
  then a website is asked as today. Even then it says "the same address as last time", no more.

### 3. Each pairing is signed, and counted

After both sides have the shared key, and inside the sealed channel, so the relay sees nothing:

    { t: 'known', p: <public key>, n: <counter>, s: <signature> }
    signed: bwallet-known-v1|<channel>|<site's pairing key>|<wallet's pairing key>|<claimed origin>|<counter>

It names this channel and both pairing keys, so it can't be used again for another pairing or passed on by somebody in
the middle. A missing or wrong signature means "not known", never an error the person sees.

**The counter finds copied keys.** It is kept with the computer's key and raised, and written down, before every pairing
is signed. The wallet remembers the highest it has seen for that key. A number that repeats or goes back means two
machines hold the same key:

- That key is no longer known. The pairing that sent it and any other live pairing of that key lose their document
  permissions, and both computers start as new.
- The person is told: "Two computers used the same key for bWriterX. Both have to be allowed again."

A copy that is used first, before the real computer pairs again, isn't noticed until the real one does. A gap in the
numbers is fine: a pairing that was started and never finished uses one up. A Mac put back from a backup also goes back
in its count, and is asked again; the words above are true enough for that case, and safe.

### 4. What the wallet keeps

For each account, in the wallet's own storage (never in a permission's words, as `services/allowedByHand.ts`): the
public key's fingerprint, the origin it claimed, the highest counter seen, and when it was first and last used.

A known computer is a fourth answer beside `proven`, `claimed` and `other` (`pinStanding`): **`known`**. It must never be
treated as `proven`: the wallet knows it is the same computer, not that it is bWriterX.

- Known, and the same claimed origin: the documents line isn't shown again. The new pairing gets the same permission, for
  itself, for 7 days at most. The connect card still appears, so nothing connects without the person.
- Known, but now claiming another origin: treated as new.
- Forgotten after 30 days without use, and after 180 days whatever the use. Then it is new, and the code is compared
  again.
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
can't connect without a scan and a tap, and is no use against anybody else's wallet. At that moment the person sees one
more pairing in the list and no "new connection" note, because the wallet can't tell. The next time the real computer
pairs, the counter shows it, both are dropped, and the person is told.

Getting the key out of a Mac app needs a program already running as that person, which can also read the documents in the
open app. So the key raises what a thief can do later, from another machine. The counter, 30 days without use and 180
days at most are the limits on that.

## What changes where

| Where                          | Change                                                                                                                                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Wallet, `src/pair/protocol.ts` | The `known` message with its counter, its signed text, and checking it                                                                                                                                                                           |
| Wallet, `mobile/pair`          | Checks it before the first request is answered; the list and Forget; the code on the documents line                                                                                                                                              |
| Wallet, `services`             | `known` in `pinStanding`; the record with the highest counter; dropping a copied key and telling the person; the permission for a known computer's new pairing, written by `outsiderWarning.ts` only                                             |
| `@bwalletx/connect`            | Keeps the code on screen until the wallet says it was answered; asks for `cd=8`; later, makes and keeps the website key and signs only pairings it created, only from the top page                                                               |
| bWriterX and bSheetsX for Mac  | The pairing itself moves to the main process: its keys, its channel and the relay connection. The computer's key and counter there too; "sign the current pairing" for the page; the code in the window frame; "Forget this computer" in the app |
| Our websites                   | `hosted: false`; no outside scripts on a page that takes part in the same-device proof                                                                                                                                                           |

Older wallets ignore the message. Older apps send none and stay as today. Neither side needs the other to go first.

## Order

1. The code in the window frame: the Mac apps and `@bwalletx/connect` keep it on screen, then the wallet shows it on the
   documents line.
2. Keys for the Mac apps, with the counter, the wallet's list and Forget.
3. Keys for the websites, once `hosted: false` and signed channels are in place.
4. Proof for website and wallet on one device.

## Decided in review, 29 December 2026

- A website's key counts, but only as "same address as last time", and only after step 3's two conditions.
- A counter finds copied keys, not two pairings at once: two windows of one Mac app are normal.
- 30 days without use, 180 days at most.
- No monthly reminder line for a known computer.
