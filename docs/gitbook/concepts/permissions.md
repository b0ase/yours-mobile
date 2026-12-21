---
description: Every wallet operation may prompt the user. How to handle approval, denial, and account switches.
icon: shield-halved
---

# Permissions

Yours Wallet uses a `WalletPermissionsManager` to gate every operation that signs, creates, or modifies state. From the user's perspective they see in-wallet prompts; from the dApp's perspective they get either a successful result or an error.

## The model

Operations fall into permission buckets:

| Bucket               | When prompted                                           |
| -------------------- | ------------------------------------------------------- |
| `createAction`       | Any action that creates / broadcasts a transaction      |
| `createSignature`    | Message signing, encryption                             |
| `getPublicKey`       | First time accessing a derived key for a protocol/keyID |
| `acquireCertificate` | Certificate operations                                  |
| `revealKeyLinkage`   | Privacy-sensitive linkage proofs                        |

Each prompt may be a one-time grant or a session-long grant, depending on the user's choice in the wallet UI.

## Handling rejection

When the user declines (Not now, Deny, closing the sheet, or a request a remembered answer refuses), every
BRC-100 call rejects with one standard error, so a site can tell "the user said no" from "the wallet failed":

```ts
{
  message: 'Permission denied.',   // unchanged, for sites that match on text
  code: 'ERR_PERMISSION_DENIED',   // stable machine code (the same code @bsv/wallet-toolbox uses)
  status: 403,
  isError: true,
}
```

The same code is used on every path: the extension (`window.CWI`), the phone and web in-app browser, bApps in a
frame (XDM reply `{ status: 'error', code: 'ERR_PERMISSION_DENIED', description: 'Permission denied.' }`) and
phone-paired sessions (`{ t: 'res', error: { code: 'ERR_PERMISSION_DENIED', message: 'Permission denied.' } }`).
Anything else (insufficient funds, locked wallet, network) never carries this code. Every failed BRC-100 call also has
a `class` (`permission-denied`, `insufficient-funds`, `locked`, `uncertain-delivery`…), `fault` and `retry`; the list of
codes and classes is in [`docs/BRC-100.md`](../../BRC-100.md).

Phone-paired sessions have one more code: `REPAIR_NEEDED`. It means the pairing itself has ended (24 hours idle, an
agent grant expired, Disconnect on the phone, or a different wallet account), not that the user said no. A call on such
a session answers `{ t: 'res', error: { code: 'REPAIR_NEEDED', message: 'This pairing has ended. Scan the QR code on the
site again to reconnect.' } }` and the phone then sends `{ t: 'close', reason: 'REPAIR_NEEDED' }`. Show the QR code
again; don't retry the call. A pairing that is still current keeps its grants across the phone sleeping: the phone
reopens its relay socket when it comes back to the foreground, so a call that got no answer while it slept can be
re-sent with the same id (it is answered, never run twice).
When the phone rejoins the relay it sends `{ t: 'ready' }` again: resend anything still waiting. A paired session
that already approved its identity key gets it with no sheet (the reconnect sheet never applies to a phone pairing).

To open a pairing straight in bWalletX, link to `https://www.bwallet.space/pair?…` with the same query as the QR code
(iOS universal link / Android app link). If the app isn't installed, that page offers the app, the web wallet and
the store on a phone (never a QR).

To open your page inside bWallet's own browser (no app switching for connect or pay), link to
`https://www.bwallet.space/browse?url=<your https URL, URL-encoded>`. The app shows your host and opens the page
on a tap; nothing is connected until the page asks as usual. Without the app, the link shows a Get bWallet banner and
a button to continue in the phone's browser. App-scheme form: `bwalletx://browse?url=<…>`.

When the phone's socket was dropped and the site rejoins the channel, the phone sends `{ t: 'ready' }` again as soon
as the relay reports the site joined, so resume on that rather than relying on the relay's 60-second queue.

To bring the user back to your page after they tap Connect, add `ret`, `rid`, `b` and the v2 proof `s2` to the link
(keep `v=1` and `s`). The wallet then opens `ret#bwx=ok&rid=<rid>` in the browser named by `b`. Field names, the
signed string, an example link and the exact rules are at the top of
[`docs/PAIRING-ORIGIN-PROOF.md`](../../PAIRING-ORIGIN-PROOF.md).

```ts
try {
  await window.CWI.createAction(args);
} catch (e) {
  if ((e as { code?: string }).code === 'ERR_PERMISSION_DENIED') {
    // the user said no: say nothing alarming, offer to try again
    return;
  }
  throw e; // a real failure
}
```

Older 1sat-actions helpers may still report `error: 'user-rejected'`.

{% hint style="info" %}
Always design your UI to recover gracefully. Users sometimes click reject by mistake, or want to inspect the prompt and try again.
{% endhint %}

## Read-only summaries: balance and collectibles

Two calls let a site show what the person holds without listing coins or seeing an address. Both are opt-in per site:
the first call opens one line on the wallet's connect sheet, the line starts **unticked**, and a site that never makes
the call never gets the line. The person ticks it and presses Allow; leaving it unticked is a Not now. Each call has
its own line and its own grant, so allowing one never allows the other.

```ts
const balance = await window.CWI.getBalanceSummary();
// → { sats: number, tokens: [{ id: string, sym: string, dec: number, amountRaw: string }] }

const collectibles = await window.CWI.getCollectiblesSummary();
// → {
//     items: [{
//       origin: string,                       // '<txid>_<vout>', the inscription's first outpoint (its permanent id)
//       name: string | null,                  // the name the wallet already knows, else null
//       image: string,                        // 'https://ordfs.network/<origin>'
//       collection: { origin: string, name: string | null } | null,
//     }],
//     more: boolean,                          // true when the person holds more than the items returned
//   }
```

| Call                       | Sheet line                          | What it never returns                                               |
| -------------------------- | ----------------------------------- | ------------------------------------------------------------------- |
| `getBalanceSummary()`      | "See your balance (read-only)"      | outpoints, addresses, keys, scripts, labels, history                |
| `getCollectiblesSummary()` | "See your collectibles (read-only)" | current outpoints, addresses, transfer txids, values, tags, history |

- `sats` is the balance the wallet card shows; `amountRaw` is a base-10 string in the token's smallest unit (it can
  exceed 2^53), `dec` the decimals to show.
- `items` holds at most **200** collectibles, newest first (the wallet's NFT library order). `origin` is the only id:
  it stays the same however often the NFT moves, so use it as your key. Load the picture from `image`.
- Left out of both: anything that arrived unasked and was not kept (the wallet's Quarantine), so an airdrop can't be
  used to recognise a person across sites. Collectibles also leave out NFTs locked in a sale listing, mints not yet on
  chain, OpNS names, token inscriptions, and any NFT whose origin the wallet can't tell. Until the wallet's screen has
  loaded once for the account, `tokens` and `items` come back empty rather than unfiltered.
- A ticked Allow is remembered for that site and that account only, for the usual grant length (an hour if the sheet's
  Remember is off). Disconnect or Forget site removes it; a site that has disconnected is asked again.
- Calls that arrive while the sheet is open share its one answer. The answer is reused for a few seconds per site
  (8 s for the balance, 30 s for collectibles), so polling is cheap.
- Refusals reject with the wallet's own `code`: `ERR_PERMISSION_DENIED` (Not now, or a blocked site), `LOCKED` (the
  wallet is locked: the call never opens the unlock window, so tell the person to unlock and call again),
  `ACCOUNT_CHANGED` (the account switched while the sheet was open: ask again), `ORIGIN` (no site origin).

The same calls work on every path a site reaches the wallet by:

| Path                                    | How to call                                                                                                                                                                                                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Chrome extension                        | `window.CWI.getBalanceSummary()` / `window.CWI.getCollectiblesSummary()`                                                                                                                                                                                           |
| bWalletX app's in-app browser           | the same `window.CWI` methods (injected into every page)                                                                                                                                                                                                           |
| bApp in the wallet's frame (XDM)        | post `{ type: 'CWI', isInvocation: true, id, call: 'bwxBalanceSummary' \| 'bwxCollectiblesSummary', args: {} }` to `window.parent`; the reply is `{ type: 'CWI', isInvocation: false, id, status: 'success', result }` or `{ status: 'error', code, description }` |
| Phone pairing (QR, also the web wallet) | send `{ t: 'req', id, action: 'bwxBalanceSummary' \| 'bwxCollectiblesSummary', params: {} }`; the reply is `{ t: 'res', id, result }` or `{ t: 'res', id, error: { code, message } }`                                                                              |

The frame and pairing paths keep the same codes. A frame answers a coded refusal twice, once with the string code and
once with a number for `@bsv/sdk`; see [`docs/BRC-100.md`](../../BRC-100.md#each-transport). Older versions of bWalletX sent
`LOCKED`, `ACCOUNT_CHANGED` and `ORIGIN` there as `1` in a frame and `REJECTED` on a pairing.

On a phone pairing the grant belongs to that pairing (it is never shared with the site's own grants on other paths).

### Reading the ordinals basket (BRC-147)

Games and apps built to [BRC-147](https://github.com/bsv-blockchain/BRCs/blob/master/tokens/0147.md) list the NFTs a
person holds with the standard call, and it works in bWalletX on every path above:

```ts
const { totalOutputs, outputs } = await wallet.listOutputs({
  basket: '1sat',
  includeTags: true,
  includeCustomInstructions: true,
  // optional: tags: ['collection:<txid_vout>'], tagQueryMode: 'any' | 'all', limit (default 10), offset
});
// outputs: [{
//   outpoint: '<txid>.<vout>',                // where the NFT is now
//   satoshis: 1,
//   spendable: true,
//   tags: ['ordinal', 'origin:<txid_vout>', 'type:image/png', 'collection:<txid_vout>', 'content:<txid_vout>'],
//   customInstructions: '{"origin":"<txid_vout>","name":"…","content":"<txid_vout>"}',
// }]
```

- It sits behind the same line as `getCollectiblesSummary()`: "See your collectibles (read-only)". One Allow covers
  both calls; Not now, Disconnect and Forget site cover both too, and the refusal codes are the same.
- The outputs are the same NFTs `getCollectiblesSummary()` returns (Quarantine, sale listings, mints not yet on chain,
  OpNS names and token inscriptions left out), in the NFT library's order. `totalOutputs` counts those only.
- Tags and custom instructions are rebuilt in BRC-147's vocabulary: never the wallet's own tags, labels, scripts,
  BEEF or stored custom instructions. `tags` filters match these public tags only.
- Unlike `getCollectiblesSummary()`, each output carries its current outpoint, so a site can look it up on chain.
- Reading is all: the basket's NFTs can't be spent, relinquished or used as inputs by a site, and no other wallet
  basket can be listed.
  bWalletX Desktop has no bridge of its own: links open in the default browser, where the site uses the extension or
  pairing.

## Proving a collectible is held

`window.CWI.proveCollectible({ outpoint, challenge })` asks the wallet to sign a short note that the person holds one
collectible your site names, for example to open the full record to whoever holds the copy now. It has its own line,
"Prove a collectible is yours", unticked at first, and its own grant: it doesn't let the site list anything. How to ask, and
what your server must check: [`docs/COLLECTIBLE-PROOF.md`](../../COLLECTIBLE-PROOF.md).

## Account switching

If the user switches accounts in the wallet (multi-account is supported), a `switchAccount` event fires:

```tsx
useEffect(() => {
  const handler = (e: any) => {
    const { action } = e.detail;
    if (action === 'switchAccount') {
      disconnect();
      setTimeout(() => connect(), 500);
    }
    if (action === 'signedOut') disconnect();
  };
  window.addEventListener('YoursEmitEvent', handler);
  return () => window.removeEventListener('YoursEmitEvent', handler);
}, [disconnect, connect]);
```

See [Events](../reference/events.md) for the full event reference and [Multi-Account Handling](../cookbook/multi-account-handling.md) for a complete recipe.

## Sign-out

The user can sign out of the wallet at any time. A `signedOut` event fires; respond by calling `disconnect()` and clearing any in-memory user state.

## Detecting connection state

`useWallet()` exposes `status`:

```ts
type WalletStatus = 'disconnected' | 'detecting' | 'selecting' | 'connecting' | 'connected';
```

Check `status === 'connected'` before calling any action.

## Storage payment

A subtle permission case: if the wallet's remote storage is metered and the user runs out of paid storage, the SDK throws `storage-payment-failed`. The user needs to top up their BSV balance.

```tsx
try {
  const r = await sendBsv.execute(ctx, { requests: [...] });
} catch (err) {
  if ((err as any)?.code === 'storage-payment-failed') {
    // ask user to add funds
  }
}
```

## Related

- [Errors](../reference/errors.md) — `user-rejected`, `storage-payment-failed`, etc.
- [Events](../reference/events.md) — `signedOut`, `switchAccount`
- [Multi-Account Handling](../cookbook/multi-account-handling.md) — keying caches by identityKey
- [Event Listening](../cookbook/event-listening.md) — listener patterns
