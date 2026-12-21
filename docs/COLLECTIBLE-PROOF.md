# Proving a collectible is held

A shop sells a record, a ticket or a picture as a 1Sat ordinal. Whoever holds it now, even if it was sent on, should be
able to open what goes with it. `proveCollectible` is how a site asks bWalletX to prove that.

Code: `src/services/collectibleProof.ts`. Tests: `src/services/collectibleProof.test.ts`.

## Ask

```ts
// challenge: made by YOUR SERVER, random, used once, short-lived. 16 to 200 of A-Z a-z 0-9 . _ ~ -
const proof = await window.CWI.proveCollectible({ outpoint: '<txid>_<vout>', challenge });
// → { outpoint, site, publicKey, signature }
```

- `outpoint` is where the collectible is **now**, not its origin. Get it from your indexer, or from
  [`listOutputs({ basket: '1sat' })`](./gitbook/concepts/permissions.md), which asks the person separately.
- The first call from a site shows one line, unticked: "Prove a collectible is yours". It is remembered for that site and
  account, and Disconnect or Forget site removes it.
- Other paths: `bwxProveCollectible` with `{ outpoint, challenge }`, in the wallet's frame (XDM) and over a phone pairing.

## Check, on your server

The wallet signs exactly this text (UTF-8), hashed once with SHA-256:

```
bwalletx collectible proof v1|<site>|<txid>_<vout>|<challenge>
```

`<site>` is your page's host as the browser reports it, in lower case, with the port when it has one.

```ts
import { Hash, PublicKey, Signature, Utils } from '@bsv/sdk';

const text = `bwalletx collectible proof v1|${MY_HOST}|${outpoint}|${challenge}`; // built from YOUR values
const signed = PublicKey.fromString(proof.publicKey).verify(
  Utils.toArray(text, 'utf8'),
  Signature.fromDER(proof.signature, 'hex'),
);
const keyHash = Utils.toHex(Hash.hash160(proof.publicKey, 'hex'));
```

All of these must hold:

1. The challenge is one you gave this visitor, not used before and not expired. Mark it used.
2. `signed` is true for the text **you** built. Never check a text or a site the page sent you.
3. `keyHash` is the key hash in the P2PKH that locks that outpoint, read from the chain. Read the P2PKH that runs: not one
   inside the inscription, nor anything after an `OP_RETURN`.
4. The outpoint is unspent now.
5. The collectible is one of yours: follow the outpoint back to its origin with an indexer and compare it with what you
   sold. The wallet does not vouch for this.

The proof says who held the item at that moment. If it is sold the next day, the buyer proves it instead, so ask again
from time to time rather than giving access for good.

## Refusals

| Code                                    | Meaning                                                                |
| --------------------------------------- | ---------------------------------------------------------------------- |
| `INVALID_REQUEST`                       | The outpoint or challenge is not in the form above. No sheet was shown |
| `ERR_PERMISSION_DENIED`                 | Not now, or the site is blocked                                        |
| `LOCKED` / `ACCOUNT_CHANGED` / `ORIGIN` | As for the [read-only summaries](./gitbook/concepts/permissions.md)    |
| `NOT_HELD`                              | Not in this account, or it arrived unasked and is still in Quarantine  |
| `LISTED`                                | In a sale listing: it has to come off sale first                       |
| `NOT_ON_CHAIN`                          | Its transaction is not on chain yet. Try again in a minute             |
| `NOT_READY`                             | The wallet's screen has not loaded for this account yet                |
| `UNSUPPORTED`                           | Locked by a script or key the wallet does not sign for                 |

## Why it is safe

- The site never gets the wallet's ordinals key (`[0,'onesat']` stays reserved) and never chooses what is signed.
- The text is signed as data and is longer than a hash, so the signature can never be a spend.
- The site's name comes from the browser, so a proof made for one site is refused by another.
- The wallet signs only with a key that locks that coin on chain, whatever the record on the coin says.
- What the site learns: that this account holds that coin, and the public key it sits under, which is on chain once the
  coin is spent anyway. A site could connect several items it asks about to the same person.

## Limits

- **Paired phones.** A site paired by QR has a host like `<host>.c<id>.paired.invalid`, because the wallet can't prove which
  site is at the other end ([PAIRING-ORIGIN-PROOF.md](./PAIRING-ORIGIN-PROOF.md)). Use `proof.site` only to recognise that
  form, and accept it only for the pairing you made yourself.
- **Other wallets** don't have this call. Check `typeof window.CWI?.proveCollectible === 'function'` first.

## Delivering a collectible

To put a copy in the buyer's wallet, ask for a `bwalletx ordinal receive` key: [SITE-TOKENS.md, section 6](./SITE-TOKENS.md).
