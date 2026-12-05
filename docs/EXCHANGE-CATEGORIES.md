# Exchange categories, platforms and tags

The Exchange (`/exchange`, Desktop and web; not in the store edition: `MARKET_ENABLED`) sorts BSV-21 tokens
three ways:

- **Category**: one per token, from a fixed list.
- **Platform**: which launcher or app made the token.
- **Tags**: free-form labels, shown as chips.

Code: `src/mobile/exchange/registry/` (data + logic) and `src/mobile/exchange/Categories.tsx` (UI).

## Categories

Games · Social · Music · Video & Film · Art & Collectibles · Creators & Fans · Communities · Apps & Utility ·
AI & Agents · Tickets & Access · Stablecoins · Memes · Charity · Other.

Slugs: `games social music video art creators communities apps ai tickets stablecoins memes charity other`.

There are no investment categories (no "Investments", "Shares", "Yield"). $403 securities are not live. A
platform or issuer that sends a category outside this list gets "Other". Only categories that have tokens
show as chips.

## Platforms

Built in (`registry/platforms.json`):

| slug           | name         | where its tokens come from                                                                                                                                                                             |
| -------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bwalletx`     | bWalletX     | `registry/tokens.json` (PNEE today; personal tokens once their ids are published)                                                                                                                      |
| `tokenblaster` | TokenBlaster | `registry/tokens.json` (the four arcade game coins, from tokenblaster.lol `src/lib/gameCoins.ts`) and BlastPad's live board `GET https://www.tokenblaster.lol/api/launch/coins` (read-only, CORS open) |
| `1sat`         | 1Sat         | default: any token on the 1Sat board that no other platform lists                                                                                                                                      |

Only platforms that have tokens show in the filter and on the Platforms tab.

### Registering a platform (signed manifest)

A platform with many tokens publishes one file:

```
https://<platform-domain>/.well-known/bsv-tokens.json
```

```json
{
  "version": 1,
  "platform": { "slug": "gameland", "name": "Gameland", "url": "https://gameland.example" },
  "identityKey": "02…33-byte compressed public key…",
  "issuedAt": "2026-10-12T00:00:00Z",
  "tokens": [{ "id": "<txid>_<vout>", "category": "games", "tags": ["arcade", "racing"] }],
  "signature": "<hex DER>"
}
```

Signing, with any BRC-100 wallet:

```ts
const data = signedBytes(manifestWithoutSignature); // UTF-8 of canonical JSON: keys sorted, no "signature"
const { signature } = await wallet.createSignature({
  data,
  protocolID: [1, 'bsv tokens manifest'],
  keyID: '1',
  counterparty: 'anyone',
});
```

`identityKey` is the wallet's identity key (`getPublicKey({ identityKey: true })`). Anyone can verify with
`new ProtoWallet('anyone').verifySignature({ …, counterparty: identityKey })`.

The Exchange accepts a manifest only when:

1. the shape is right (version 1, slug `[a-z0-9-]`, at most 50,000 tokens);
2. `platform.url` is https and on the same domain the file was served from;
3. the identity key matches the one we pinned for that domain, if we pinned one;
4. the signature verifies.

Anything else is ignored. Bad token ids inside a good manifest are skipped. Tokens from a verified manifest
show the platform badge with a tick.

To list a platform, add it to `overrides.json → remotePlatforms` (`{ "domain": "gameland.example",
"identityKey": "02…" }`). Each manifest is fetched once per session.

### Issuer metadata

If the BSV-21 deploy inscription carries `category` (or `cat`) and `tags`, the token page uses them. They rank
lowest.

### Who wins

1. Our curated overrides (`registry/overrides.json → tokens`).
2. The platform: our built-in list (`tokens.json`) or a verified manifest.
3. A live platform feed (BlastPad's board): platform only, no tick.
4. The issuer's deploy inscription.

Tags merge in the same order, at most 8 per token, lowercase, `a-z 0-9 -`, 32 characters max.

`overrides.json → hidden` hides spam and scam tokens everywhere in the Exchange (TokenBlaster's `$TBTEST`
today). The existing safety list (`market/safety.ts`) still applies too.

## People (personal tokens)

Platform `bwalletx-people` ("bWalletX people"), category Social, tag `people`, fed by bit-sign's public
`GET https://www.bit-sign.online/api/public/people-tokens` (`src/mobile/exchange/people.ts`). Markets → **Friends**
chip (`?people=1`): your Friends' tokens first, then everyone else's ("People"); `.gmail` names masked. Each row has
**Buy & chat**: buy the cheapest OrdLock v2 listing in one sheet, then open their room. No listings → "No one is
selling yet" (+ "Open their room" when the room is open to non-holders). The Friends page shows a friend's token
the same way (lazy chunk, MARKET_ENABLED only). Pricing rule per token (bit-sign `lib/people-tokens.ts`): gentle
curve by default (1¢ × 2^(distinct holders / 10,000): doubling every 10,000 supporters, decided 14 Oct 2026; one
curve buy per identity key, owner can't buy, Supporter
#1–100), flat opt-in, or off ("Ask to join").

### Curve sales (live 13 Oct 2026)

Design: **the person's own wallet pre-lists a tranche of their supply**; bit-sign never holds their token keys.

- Seller (`SellMyToken.tsx`, the "Your token · Sales" card at the top of Markets → Friends): mode (gentle price
  default / fixed price / ask to join), fixed price, joins on offer at a time (tranche, 1–50), open/close sales,
  supporters list with Supporter #n. Opening sales makes the wallet lock `tranche` OrdLock v2 listings of `pack`
  tokens (default 1) in one tx (`sellActions.createTranche`) at the current price in sats, and register the
  outpoints with bit-sign (`POST /api/bitsign/people-tokens/settings`). The OrdLock pays the person directly, so
  they don't need to be online. When their wallet opens the Friends market it refills sold slots and re-prices
  when ≥100 new holders have joined (≈0.7% on the curve; `curveSales.refillPlan`); closing sales cancels the
  listings. The schedule in plain words, with a chart: https://bwalletx.com/token-curves.
- Buyer (`BuyAndChat`): when `sales_open`, ask `GET .../quote` first (own/linked token → refused; already joined →
  opens the room), buy one of the person's registered listings with `buyBsv21` in one sheet
  ("Join $kim's room — 1¢ (Supporter #3)"), then `POST .../purchase { txid }` — bit-sign verifies the tx on
  chain and records Supporter #n — and open the room. No curve listing → the cheapest resale, as before.
- On chain an OrdLock is permissionless; a buy made around the wallet still moves tokens (the person was paid)
  but earns no Supporter number and doesn't move the curve. Full notes: bit-sign `docs/PERSONAL-TOKEN-SALES.md`.
- Copy: "join their room", never profit/price-going-up wording (tested in `curveSales.test.ts`).

## Exchange UI

- Markets: category chips with counts, a Platform row (multi-select, counts), and tag search (`#tag` or
  `tag:x` in the search box, or tap a tag chip). The filter lives in the URL:
  `/exchange?cat=games&platform=tokenblaster,bwalletx&tag=launchpad`.
- Platforms tab (`/exchange/platform`): each platform and its token count.
- `/exchange/platform/<slug>`: the platform's whole catalogue, 50 rows at a time; names and icons for tokens
  not on the 1Sat board load only for the rows on screen.
- Token page: category, platform badge (ticked when verified) and tags.
- Domains (1 Dec 2026): a cell in the filter grid, URL `/exchange?filter=domains` (public link for dns-dex.com:
  `https://web.bwalletx.com/exchange?filter=domains`; old `/market?filter=domains` links open it too). It lists the
  tokens minted with Mint › "A domain" (`exchange/domainTokens.ts`): the deploy tx (bytes checked against the token
  id) carries DomainMint's tag `MAP SET app bWallet type domain domain <d>`, and `<d>` still publishes a valid bDNSx
  link record (`_bdnsx.<d>` TXT). The deploy answer is kept on the device; the DNS answer is rechecked each session.
  The scan runs only when the filter grid opens or Domains is picked.
- Message the seller (1 Dec 2026): the Sell sheet's "Let buyers message me" (on by default, remembered per device)
  adds a 0-sat seller note to the listing tx, signed by the seller's identity key over the token id and the SHA-256
  of the listing script (`sell/sellerNote.ts`). The trade screen and the phone Market's token page check the note
  inside the listing's own tx and show "Message the seller" only when it verifies and the key has a $name; it opens
  a Chat DM. No server is involved; listings without a note (other wallets, or opted out) get no button.

Performance: the registry JSON is a separate chunk loaded on first use; the 1Sat board is fetched once (as
before) and the table renders 40 rows at a time; prices load only for visible rows.

## Not done yet

- bWalletX personal-token ids live in each owner's wallet and in bit-sign's room metadata. bit-sign has no
  public list endpoint, so they aren't in `tokens.json` yet. When one exists, add it as a feed or publish a
  signed manifest at `bwalletx.com/.well-known/bsv-tokens.json`.
- BlastPad coins have no category on the board API; they show as "Other" + `#launchpad` until TokenBlaster
  publishes a manifest with categories.
- A server-side index (paged search across hundreds of thousands of tokens) for when platforms list more
  than the client can hold. A migration sketch is not needed until then.
