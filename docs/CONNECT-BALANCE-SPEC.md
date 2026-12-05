# Balance summary for connected apps (spec for `@bwalletx/connect`)

vexvoid-1a, 21 Nov 2026. The wallet half is built (`src/services/balanceSummary.ts`). The `@bwalletx/connect` half lives in
the separate repo `bwalletx-connect`, which a build run may not touch, so the spec is here.

## Wallet call

`window.CWI.getBalanceSummary()` resolves `{ sats: number, tokens: [{ id, sym, dec, amountRaw }] }`.

- `sats`: the balance the wallet card shows (`balanceSplit().total`: spendable coins, deposits waiting to be swept and
  change on its way), the same number the app shows the person.
- `tokens[].amountRaw`: the amount the wallet's own token list shows (`getBsv21Balances`), a base-10 string in the
  token's smallest step (it can pass 2^53). `dec` is how many decimals to show.
- Tokens that arrived unasked (the wallet's Quarantine) are never listed: an airdropped token id could be used to link
  a person across sites. The wallet's page mirrors its quarantine list into storage for the background to read; until
  that has been written once for the account, `tokens` is empty (no tokens rather than unfiltered ones).
- The first call per site opens one line, "See your balance (read-only)", on the connect sheet. If the app calls
  `connect()` and `balance()` together, both lines land on the same sheet (the wallet's merge window). Calls that
  arrive while the sheet is open share its one answer.
- The line starts unticked. Only a site that calls `getBalanceSummary()` gets it. The person ticks it and then
  presses the button; leaving it unticked is a Not now.
- A ticked Allow is remembered for that site only, for the usual grant length (an hour if the sheet's Remember is off). It is
  removed by Disconnect or Forget site, and a site that has disconnected is asked again.
- A blocked site is refused without a sheet. Not now stands for the browser session (cleared by Forget site).
- The grant belongs to the account that was active when the sheet opened. If the account changed before Allow, nothing
  is granted (`ACCOUNT_CHANGED`).
- The answer is reused for a few seconds per account and site, so a page that polls does not re-read the wallet.
- Locked: the call answers `LOCKED` at once. It never opens the unlock window or waits for one (unlike calls that need
  the wallet to sign), so the app should tell the person to unlock and call again.
- Never in the answer: outpoints, addresses, keys, scripts, labels or history.
- Refusals reject with the wallet's own code: `ERR_PERMISSION_DENIED` (Not now, or a blocked site), `LOCKED` (unlock
  first), `ACCOUNT_CHANGED` (ask again), `ORIGIN`. In a bApp frame and on a phone pairing only `ERR_PERMISSION_DENIED`
  keeps its code; the others arrive as the generic code (`1` in a frame, `REJECTED` on a pairing) with the message.
- Stores: the call stays available in store builds (owner decision pending; not changed here).

## `@bwalletx/connect` to add

1. `balance(): Promise<{ sats: number; tokens: { id: string; sym: string; dec: number; amountRaw: string }[] }>`
   wraps `window.CWI.getBalanceSummary()` on the wallet the library already picked (extension, phone browser or frame).
   Rejects with the wallet's error, keeping its `code`.
2. `connect(): Promise<{ identityKey: string; paymail: string | null }>` returns a promise: resolves once the wallet
   answers the identity request, rejects with `{ code, message }` from the wallet (same codes as above) if the person
   says Not now or the wallet is locked.
3. `collectibles(): Promise<{ items: { origin: string; name: string | null; image: string; collection: { origin: string; name: string | null } | null }[]; more: boolean }>`
   wraps `window.CWI.getCollectiblesSummary()` the same way (see below).
4. Tests: `balance()` and `collectibles()` reject `ERR_PERMISSION_DENIED` when the wallet declines; `connect()`
   resolves with both fields; `connect()` rejects with the wallet's code.

Phone dApp browser, in-app frames (XDM `call`) and phone pairings (`action`) use the same call names
(`bwxBalanceSummary`, `bwxCollectiblesSummary`) through the existing bridges. Site-facing reference:
[`docs/gitbook/concepts/permissions.md`](gitbook/concepts/permissions.md#read-only-summaries-balance-and-collectibles).

## Collectibles (5 Dec 2026, Scam City)

`window.CWI.getCollectiblesSummary()` (`src/services/collectiblesSummary.ts`) resolves
`{ items: [{ origin, name, image, collection: { origin, name } | null }], more }`, on the same flow as the balance
(`src/services/siteRead.ts`) with its own line, "See your collectibles (read-only)", unticked, only for a site that
calls it, granted per site and account under its own record (`bwalletx.collectibles-read`).

- `origin` is the inscription's first outpoint (`<txid>_<vout>`), never the current one. `image` is
  `https://ordfs.network/<origin>`. `name` is the wallet's own name for it (MAP name / tag, or the indexer's), else
  null. `collection.origin` is the collection id the wallet tagged; `collection.name` is null (the wallet holds no
  collection names).
- At most 200 items, newest first (the NFT library's order); `more` is true when there are others.
- Left out: airdropped NFTs not kept (Quarantine, mirrored per account into storage as `bw-nft-hold-mirror:<account>`;
  until written the answer is empty), NFTs taken in from the legacy ord address until kept, OrdLock listings, mints not
  on chain or still going out, OpNS names, token inscriptions and wallet tags, and any NFT whose origin is unknown.
  Only the ordinals basket is read.
- Never in the answer: current outpoints, addresses, transfer txids, values, scripts, tags, labels or history.
- Cached 30 s per account and site.
