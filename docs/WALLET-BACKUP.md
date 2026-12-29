# Automatic backup

The wallet keeps a locked copy of what the 12 words don't bring back: contacts, marks on bMail and sent letters, saved
posts, pots and subscriptions (stopped), card designs, names, layout, notes and display settings. It is **not** a backup
of money, keys or words, and is never called one. The settings row is **Settings › Backup**.

Nothing leaves the device before the person has seen the notice on Home (`WalletBackupNote.tsx`, once, one line) or opened
the screen. Home also warns after three days without a good backup, but not while the server answers 503 `not-available`.

Off unless the build sets `VITE_WALLET_BACKUP=1` (`src/mobile/walletBackup/flag.ts`). With it off nothing is shown, read
or sent.

## The files (`src/mobile/walletBackup/`)

- `keys.ts`: everything that is saved. `keys.test.ts`: every other storage key, with why. It scans the
  source (`scanKeys.ts`) and fails until a new key is on one of the two lists.
- `sources.ts`, `mail.ts`, `payments.ts`: how a stored value becomes records and back.
- `records.ts`: merging. `local.ts`: this device as records, and records written back. `seal.ts`, `client.ts`,
  `protocol.ts`: the lock and the requests. `engine.ts`: one backup. `runner.ts`, `start.ts`: when.
- `addressBook.ts`: the only thing the address book and the backup share. The address book calls `setAddressBook` before
  the wallet is unlocked.

## Whose, and what is in it

The key is the main account's: the one picked in account syncing while that is on, otherwise the first account on the
device that isn't an agent account or a pot. It is remembered. If it leaves the device the backup stops and says so; it
never moves by itself to another account. Picking another main account starts a new backup with that account's key. Once
that one is saved and read back, the screen offers to delete the old account's copies; they stay unless the person does.

Only that account's data and the accounts account syncing would include (made here, or picked by the person) are in it.
An account that was restored or imported may be someone else's, so it is left out until the person taps
"This one is mine too, include it".

## Records

`{ id, v, at, dev }`, id `<storage key>|<account address or empty>|<item>`, or `contact||<id>` for the address book.
`bookLink.ts` hands over the person's own book (`book/store.ts` `personRecs`, `takeRecs`), also while an agent account or
a pot is open, whose contacts are never in it. Blocked and trusted senders are on their cards.
Cards are merged by the address book's own rules (below), never here, and handed on whole: lists stay lists and unknown
fields stay. A card's record also has `f`: when each field was changed, and by which device.
For everything else the newest `at` wins, ties by `dev`; `v: null` is a delete, kept 180 days; a time in the future becomes now. Records this
version doesn't know, or for an account that isn't here, are carried along untouched and never written to the device.

### Contacts (`book/edits.ts`)

- Every field has its own dates. A person's edit replaces what that device had seen. Two edits made apart are both kept:
  of a note or number both texts are shown (the later where it was typed, the other in the notes), and a block stays.
- What the wallet does by itself (a name from the friends list, a picture, a proven key) has no date. It never beats a
  person's edit, clears a text or lifts a block.
- Removing erases. What is left in the record is the dates and any block (with the key and name it needs), no text. An
  edit made later on a device that didn't know of the removal brings that device's whole card back.
- A device that hears of a removal made elsewhere tells the person once, whichever of the backup and the friends list says
  so first, and keeps its own full card until they answer, or for 30 days. "Bring back" uses that. A device that never
  had the card, or answers later, brings back the name only. The kept card is never in the backup.
- Removed and then added again is somebody new: the old notes don't come back. A removal also records the last edit it had
  seen of each device (`was|`). A device that wrote something later than that, or never seen there, says so ("Removed and
  added again on another of your devices"), backed up or not, and keeps its own card for "Put it back" or "OK".
- What was kept stays until that answer, or for 30 days. Editing, blocking or adding the person meanwhile doesn't end it,
  and if they go once more what this device had then is joined to it.
- Two cards of one person are joined by the wallet once a shared key, paymail or $name is proven. The emptied card's record
  says which one it went into (`was|>`). What another device wrote on it meanwhile waits in that record and is added to
  that card by the first device that sees both. A card the person removed is not one of these: its text isn't passed on,
  and the device that wrote it asks.
- That record is kept for good, unlike other removals (180 days). Its date tells the edits of one join from those of the
  next, when the same card is made and joined again: without it a later note would replace one it had never seen.
- A note changed on one device while another joined its card can come out with the older text beside it. Nothing is lost.
- So after a removal, a text only one device had is on that device alone until its person answers.
- Copies saved before the removal still hold what was erased, until they go. The question before a removal says so.
- Still in the friends list after a removal: when the server's own time of saving is the one that was removed, the removal
  is finished there; when it is another, they were added again and are back; when nothing says, the person is asked.
- An older copy brought back adds to a card: today's text stays, the older one goes to the notes, blocks stay as they are.
- A card that is only in accounts that are left out isn't in the copy, and of other cards their part isn't.

The wallet's stores don't keep edit times. The device remembers a hash of each item under `bwallet.backup.seen`: a
different hash is an edit, dated when the wallet notices: within ten seconds while it is open, and on open for anything
else, network or not (`note`). An edit counts as sent only when the server has it (`rev`, `sent`). A list that is missing or can't be read is a loss, not a delete, and comes back.

Pots and subscriptions come back stopped / paused, without progress, and only to an account on the device. One already
there is never changed, except that cancelled elsewhere becomes cancelled here.

Which device runs a pot or subscription is a record of its own (`#run`). Resume reads the newest copy and asks when that is
another device; going on moves it here, and the other one stops when it next reads the backup
or when it is about to pay: before each automatic payment it reads the newest copy, and doesn't pay if another device's
claim is the later one. When it can't check (over 8 seconds, no server, or a copy with a lower number than one seen before) it pays as before if
the backup never held anything from another device, or the person said this is their only one. Otherwise the payment stays due and is tried again every five minutes
while the wallet is open; after a day the person is told and can pay it by hand.

Where the first copy a device reads already has things from another one (a second device, or this one after a reinstall),
Home asks once "Is this your only device?" if there are subscriptions. Yes: no answer doesn't stop a payment (`only`, with
the last date seen from every device then), until anything later, or from a device not in it, turns up. No: it waits.

**Accepted gap:** a phone that has never heard of a second device pays when the server doesn't answer. If a second device
took the payment over and the first has not read a copy since, both can pay that once. From the first copy it reads with
anything from another device, it waits instead.

Another device's claim, and no claim of this device's own (both ran it before there was a backup, or this one's was lost):
nothing is paid here and the person is asked once which device should (`potsEngine.ts` `choosePayer`), for the whole pot.
The same after the backup was deleted elsewhere. When another device takes over, the one that stopped says so: a
notification, Home until it is closed, and the subscription itself.

Anything new that looks like recovery words or holds a private key is left out of the copy and stays on the device: that
card or item, not the rest. A private key counts only when its checksum is right, because one public key in about 2,000
has the look of one. As plain hex it has no checksum and can't be told from a transaction id: it is left out only when a
word like key, private, secret, seed or wif is within 40 characters. **One without such a word goes into the sealed copy.** What was left out is named under "Last backed up" for as long as it is, and on Home until that is
closed. An earlier version that was saved without it stays saved.

## The sealed copy

JSON `{ kind: 'bwallet-backup', v: 1, key, n, salt, iv, ct }`:

- key: BRC-42/43 symmetric key, protocol `[2, 'bwallet backup']` (reserved for the wallet), keyID `seal 1`, counterparty
  `self`, then HKDF-SHA256 (salt; info `bwallet backup v1 aes-256-gcm`) to an AES-256-GCM key
- additional data: `JSON.stringify([kind, v, key, n, salt])`
- plaintext: `{ "v": 1, "records": [...] }` padded with spaces to a multiple of 16 KB
- `n`: the number the server gives it, `expect + 1`

## The server

`POST https://files.bdrivex.com/v1/wallet-backup` with `{ op, identityKey, timestamp, nonce, payload, signature }`.
Signed with keyID `request 1`, counterparty `anyone`, over
`bwallet-backup|v1|POST|<origin>|<path>|<op>|<key>|<timestamp>|<nonce>|<sha256 of payload>`.
Ops: `head`, `get { n? }`, `list`, `put { expect, bundle, shrunk? }` (409 when another device saved first), `delete`.
Tests use `testServer.ts`, a pretend one in memory.

`deleted: true` means the person deleted the backup: the wallet turns it off until they turn it on, and Home says so
unless it was deleted on this device. The highest number seen is remembered: a lower one is an old copy and is never used,
also after off and on. If the server stays there it has lost the newer ones: "Start again from this device" (Settings ›
Backup, two taps) merges what it has with this device and goes on from its number. Every copy stays. Another device that
saw the lost ones needs the same two taps, until the number has passed theirs. Deleting every backup from this device also
starts the count again. A newest copy that
can't be opened is never written over by itself: the person can pick an older one to start from, which is merged with the
device and saved as the newest, also when the server's newest number is lower than one seen before. Every copy stays. Any 503 is "try later" and never shown as something wrong. `shrunk: true` goes with a copy that has under half the contacts or records of
the one before; the person is told and can bring that one back.

## Proposal, not built: a bill is paid once, whichever devices are awake

This would close the accepted gap above. Nothing in the code does it yet.

### A lease alone doesn't hold

The idea: a device pays only within 24 hours of reading a copy that says the bill is its own; another that takes it over
waits until the first has said so, or until its time has run out.

| Case                                                                    | Holds?                                                                                                                                                                 |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clock wrong when the copy is read                                       | Yes. The server refuses a request more than 5 minutes off, so each answer also checks the clock.                                                                       |
| Two take over at once                                                   | Yes. The server takes one copy per number; the other reads again and sees it lost.                                                                                     |
| An older copy restored, or the server went back                         | Yes, if a lower number never gives or lengthens a lease.                                                                                                               |
| Clock put back after the copy was read, and the server can't be reached | **No.** A web page has no clock that runs on through sleep and restarts, so it can't tell.                                                                             |
| Asleep between the check and the sending, awake days later              | **No.** The last check is always before the sending, and nothing checks the lease where the payment arrives. A signed payment that is sent again has the same trouble. |

The last one can't be mended with a longer margin. It needs something that refuses the late payment itself, and only the
network can. With that, the lease isn't needed. It would also stop somebody with one device after a day without the server.

### A ticket: one coin that each payment has to spend

- Each subscription has one small coin of the pot's, its ticket. It is on an address made from the pot's key, the
  subscription's id and the number of the period: `ticket(sub, k)`.
- The payment for period `k` spends `ticket(sub, k)` and makes `ticket(sub, k + 1)`, in the same transaction as the
  payment. Paying three missed periods makes `k + 3`. Skipping some goes straight to the one after those paid.
- Two devices that both pay period `k` spend the same coin, so the network keeps one of the two. It doesn't matter
  which device, when it was signed, what its clock says or whether the backup server answers.
- A device that finds its ticket spent looks for the one that is there now, at the periods up to the next one due. What is
  before that was paid or skipped: it moves on and pays nothing for it. No ticket found, or no answer: it waits.
- Periods are counted in UTC from `start`, which is in the copy, so `k` means the same on every device.

Who runs a subscription (`#run`) stays, for the person: which device they expect to pay, and what is shown. Whether a bill
is paid twice no longer depends on it, so no answer from the server would no longer hold a payment up.

| Case                                                 | What happens                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------ |
| Clocks wrong                                         | A bill can be early or late, as now. Not twice.              |
| Asleep in the middle of paying                       | Its ticket was spent meanwhile: the late payment is refused. |
| An older copy, or an older state of the device       | The chain has the ticket's real place, not the copy.         |
| Two take over at once                                | One ticket, one payment.                                     |
| Backup server down for a week                        | Every device can go on paying.                               |
| The list of coins is behind and shows a spent ticket | The payment is refused; the device looks again later.        |

### Where the first ticket comes from

Two first tickets would mean two payments, so this is the part to get right.

1. Before a subscription is in any copy, its one device pays as it does today.
2. From the first copy it is in, it is only ever paid with a ticket, and only with the one the copy names. The server takes
   one copy per number, so when two devices each offer a first ticket, one is named and the other is never used.
3. A named ticket is never replaced. A new device uses the same one: it has the pot's key.
4. An older copy might not name it. So before making a first ticket a device also looks on the chain for any
   `ticket(sub, k)` there has ever been, and makes none if there was one or if it gets no answer.

So making the first ticket needs the server once. After that nothing does.

### What it asks of the rest

- A ticket counts only if the transaction that made it is the named one, or itself spent an earlier ticket of this
  subscription. A used address is public, and a payee could send a coin to it to be paid again.
- "Refused" is no failure to show at once: look where the ticket is first. The same for a payment waiting to be sent again.
- A payment is final when it is mined. If the other device's was mined instead, this one's receipt is corrected, and
  whatever was paid from its change is looked at again.
- Moving a subscription to another pot spends the ticket of the old pot and makes one of the new, in one transaction.
- "Pay now" by hand uses the ticket too.
- Tickets are more than 1 sat, so nothing takes them for a token, and pot balances and withdrawals leave them alone.
- Cost: about 180 bytes more in each payment, and the few sats in the ticket. An empty pot can't make its first one.
- On the chain, the payments of one subscription are linked to each other. A pot's payments already are, by its address.

### What it rests on, and what to try first

- That the network mines only one of two payments that spend the same coin. Everything above rests on this.
- That a coin on an address this wallet has never used is found, spent or not (`potSend.ts` `allCoins` finds unspent ones).
- What the sending service answers for a payment that lost, straight away and days later (`REFUSED`, `potTxKnown`). A refused
  one may be kept there and still be mined, which is safe here: it is one or the other.
- The one way left to pay twice: a copy that doesn't name the ticket, and at the same time a list of coins that wrongly
  answers that there never was one. Asking two such services before making a first ticket would narrow that.
- Two subscriptions set up by hand for the same bill are two subscriptions. This doesn't see that.

## Not in this version

- Card pictures (`bw-card-img`, `bw-card-lib`): each can be bigger than everything else together; a copy is at most 4 MB.
- What went with a sent letter (NFT, agreement, offer, signed note).
- Account pictures kept as data (from the person's photos): too big. Names and picture links are saved.
- Agent chats and cards: they can hold anything a person pasted.
- Hidden stories, pictures and listings, archived bureau items, own strategies, notes on keys paid, name offers denied,
  notifications, worn site themes, bAvatar variant: candidates for later.
- Calendars: nothing about them is kept on the device today. The place for it is the list in `keys.ts`.
