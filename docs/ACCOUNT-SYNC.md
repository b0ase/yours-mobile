# Account syncing

"Keep my accounts on all my devices." Off until the user turns it on, and not shown at all until a build sets
`VITE_ACCOUNT_SYNC=1`.

Every account has its own 12 words, and they were only ever kept on the device that made the account. With this on, the
user's accounts are sealed with their **main account's** key and one sealed copy is kept on our server. Each device
that has the main account reads the copy, adds what it doesn't have, and sends what the copy doesn't have.

**Anyone with the main account's 12 words can open every account in the copy.** The screens say so.

## Which accounts

- **Main account:** the one the user picks when turning it on (the open account by default). The same one must be
  picked on every device. Agent accounts and pots can't be it, because an agent account's keys are made to be exported.
- **Ticked to begin with:** accounts made by Add account › New account, agent accounts and pots. Each can be unticked
  before syncing is turned on, and one left out stays out until the user includes it: on a shared device an account made
  here can be someone else's. One made later, while syncing is on, goes in by itself.
- **Asked first:** everything else. A restored or imported account, or one that was here before this feature, stays on
  this device until the user taps Include. It may be someone else's.
- **Removed on a device** (Delete account): stays removed there, stays in the copy and on other devices, and "Bring
  back" undoes it.
- **Lost by a device** (gone without Delete account): the next sync puts it back.
  This is only noticed while syncing is on: turning syncing on again adds everything in the copy.

## What is in the copy

Per account: the 12 words and paths (or the three private keys when there are no words), its addresses, name, picture
link, order, agent flag, labels, Stop, daily cap, ghost colour, and a pot's name, emoji and unit.

Never: the main account's own keys, passwords, the unlock key, salt, USB data, site permissions, strategies, pairings,
spend logs, subscriptions, a linked Twetch key, or a picture stored inside the account.

## Nothing runs twice

Subscriptions and strategies keep their progress on one device only (`pots.ts` periods, claims and pending payments;
`strategy.ts`), so two devices would each pay or trade. So:

- subscriptions, strategies and pairings are not copied;
- an agent account or pot always arrives **stopped**, and `checkAgentSpend` refuses it until the user resumes it there;
- Stop on one device stops the others. Resume counts only on the device where it was tapped.

If the user resumes the same agent account on two devices, each keeps its own spend log, so the daily cap applies per
device.

## Format

`src/mobile/accountSync/seal.ts`. JSON `{ kind, v: 1, key, n, salt, iv, ct }`:

- key: BRC-42/43 symmetric key, protocol `[2, 'bwallet account sync']`, keyID `seal 1`, counterparty `self`, from the
  main identity key; then HKDF-SHA256 with the random salt; then AES-256-GCM.
- additional data: kind, format, main identity key, copy number `n`, salt.
- the text is padded to 4 KB steps.

The protocol is reserved (`reservedProtocolList.ts`), so no site or paired app can sign or decrypt with it.

## Server

`POST /api/account-sync` (`site/api/account-sync.js`, `site/lib/accountSync.js`): `get`, `put`, `delete`. Every request
is signed by the main identity key over the method, our own origin and path, the operation, the key, a timestamp
(±5 minutes), a one-time nonce and the SHA-256 of the body. A nonce works once, checked in the database. A save names the
copy number it read; if another device saved first the client reads again, merges and retries. Limits: 256 KB a copy, 60
requests per key per 11 minutes, 30 a minute per address. Bodies are never logged. A delete keeps the row's key and
number, so other devices see "deleted" and turn syncing off instead of putting the copy back.

## Adding an account

`accounts.ts`. The keys are rebuilt and must give the exact addresses claimed. They are encrypted under this device's
unlock key, only while unlocked, never during a re-key (`keyRekey`) or an unfinished password change (`kdfPending`), and
only if the unlock key opens the main account as stored at that moment. An account already on the device is never
written over. The selected account, salt and unlock key don't change.

## USB security key

The copy opens without the USB key, so the two can't be on together. Turning the USB key on deletes the copy first, and
stops if it can't. While the USB key is on, syncing is refused with a sentence saying why. The accounts already on other
devices stay there: the USB key protects this device only.

## Threat model

| Who                            | What they get                                                                                        |
| ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Our server, or a database leak | Sealed text, the main identity key, rough size and times. Not the accounts.                          |
| A server that lies             | Can hide or refuse the copy. An old, altered or swapped copy is refused by a device that has synced. |
| Someone replaying a request    | Nothing: one-time nonce, short window, our origin in the signature.                                  |
| A site or paired app           | Nothing: the protocol is reserved.                                                                   |
| The main account's 12 words    | **Every account in the copy.** Accepted by the owner, 24 Dec 2026.                                   |
| An unlocked device             | The same as before: its accounts are already open.                                                   |

Known limits:

- A device turning it on for the first time has no copy number to compare, so a lying server could give it an old (but
  genuine) copy. It would miss newer accounts; nothing is lost.
- "Deleted" means gone from the live table. Database backups can hold the sealed text until they expire.
- Leaked words can't be undone by turning this off: someone may already have read the copy. Move the money.
- Anyone can make a key and store up to 256 KB. The per-address limit is per server process.

## Switching it on (owner)

1. Run `migrations/20261224_account_sync.sql` (the command is in the file).
2. On the site's Vercel project (`pay.bwallet.space`) set `ACCOUNT_SYNC_ENABLED=1`. `SUPABASE_URL` and
   `SUPABASE_SERVICE_ROLE_KEY` are already there for paymail. `ACCOUNT_SYNC_ORIGIN` is needed only if the wallet's
   `BWALLET_PAYMAIL_API` is not `https://pay.bwallet.space`; the two must match exactly.
3. Deploy the site.
4. Build the wallets with `VITE_ACCOUNT_SYNC=1`, all channels, so the phone and Chrome both have it. A build that
   sets neither that nor `VITE_ACCOUNT_SYNC=0` (left out on purpose) stops.
5. Check on two devices with test accounts, then release. The store privacy answers should mention the sealed copy.

To stop it: unset `ACCOUNT_SYNC_ENABLED`. Wallets say they couldn't sync and keep all their accounts. A build without
`VITE_ACCOUNT_SYNC=1` makes no request at all, so while a copy exists it also can't delete it when the USB key goes on.
