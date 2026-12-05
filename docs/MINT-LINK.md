# Mint links: mint a token from a game or site

A trusted site (first: Scam City, scammerscartel.com) sends the player to bWalletX with the "Mint a token" form
filled in. The player checks or edits it, confirms in their own wallet, and goes back to the site with the new token
id. Code: `src/mobile/tokens/mintLink.ts` (parsing, allow-list, return URL, icon fetch), wired through
`bmint/BmintPage.tsx` → `mint/MintButton.tsx` (`MintSheet tokenLink`) → `tokens/TokenMint.tsx`.

## Link format

```
https://web.bwalletx.com/mint/coin?ticker=SCAM&name=Scam%20Coin&supply=1000000000&dec=0
  &icon=https%3A%2F%2Fscammerscartel.com%2Ficons%2Fscam.png
  &return=https%3A%2F%2Fscammerscartel.com%2Fcity
```

`/mint/coin` opens `/m/bmint/mint/coin` (url/publicUrl.ts, tabs/MobileRoutes.tsx). Every parameter is optional.
URL-encode each value.

| Param    | Rule (same as the form, tokens/token.ts)                                                   | If invalid   |
| -------- | ------------------------------------------------------------------------------------------ | ------------ |
| `ticker` | `A-Z 0-9 - _`, 1–32 characters; a leading `$` and lower case are tidied                    | left empty   |
| `name`   | 1–64 characters, no control or text-direction characters                                   | left empty   |
| `supply` | whole number, 1 to 10^15 (commas allowed)                                                  | form default |
| `dec`    | 0–18, and supply × 10^dec must fit a u64                                                   | 0            |
| `icon`   | https image URL: PNG, WebP or JPEG, at most 100 KB                                         | no icon      |
| `return` | exactly `https://scammerscartel.com` or `https://www.scammerscartel.com` + path/query/hash | no button    |

An invalid value is dropped without a message; a bad link never errors the page. A link with no parameters behaves
exactly as before.

## What the player sees

1. The usual Mint a token form, filled in. Every field stays editable; the icon can be changed or removed.
2. **Review token**, then the usual confirmation sheet with the fees. Nothing is minted or spent before they confirm.
3. After the mint, the usual success screen (token id, list, room, wallet) plus **Back to Scam City**. The wallet
   never redirects by itself.
4. On the form (before minting, or after a failed attempt) a **Back to Scam City** link reports a cancel.

## What the game gets back

- Minted: `<return>?token=<txid>_<vout>&ticker=<TICKER>`. `token` is the BSV-21 deploy outpoint (the token id
  returned by `deployBsv21`), always 64 hex + `_` + vout.
- Cancelled or failed: `<return>?cancelled=1`.

The return page's own query and hash are kept; `token`, `ticker` and `cancelled` replace any it already had.

The return is a plain link from the player's browser, so **treat it as a hint, not proof**: before crediting
anything, look the token up on chain (e.g. `https://api.1sat.app/1sat/bsv21/<token id>`) and check its ticker and
supply.

## Rules for the calling site

- **Return origins** are an exact allow-list (`RETURN_ORIGINS` in mintLink.ts): https only, default port, no user
  info, written exactly (`https://scammerscartel.com…`, lower case, no encoded characters). Lookalike hosts,
  subdomains (admin., radio.), other ports, `http:` and `javascript:` are refused. Adding a site means a code change
  and a release.
- **Icon:** fetched by the wallet from the player's browser, without cookies or referrer and without following
  redirects, so the image must be served directly with `Access-Control-Allow-Origin: *` (or
  `https://web.bwalletx.com`). If the fetch fails for any reason the form just has no icon.
- **Supply on bWalletX:** every bWalletX launch is 1,000,000,000 tokens on a launch curve (curves/curveChoice.ts),
  and the player ticks "permanent" under the curve. Leave `supply` out (or send `1000000000`); another supply is
  prefilled but Review asks the player to change it.

## Where it works

- **Web wallet** (web.bwalletx.com): yes, including after create or unlock (url/UrlSync.tsx keeps the link).
- **Phone apps:** not app-linked. Neither app routes `web.bwalletx.com/mint/*` (only `/bapp/*` and specific link types
  are handled natively), so the association files are unchanged and the link opens the web wallet in the browser.
- **Store builds** (App Store / Google Play): no Mint a token at all (`FUNGIBLE_MINT_ENABLED`, storeBuild.ts); the
  link opens the Mint chooser without it.
