# $SCAMMERS Royalty Token grant tool (design, 4 Dec 2026)

Cartel Licence v0.6 clause 2.1: bCorp grants a member N $SCAMMERS ("Royalty Tokens"), free, held in a two-key lock
(the member's key and bCorp's company key) and recorded with their outpoints on bCorp's royalty register. This tool
makes that grant: **one transaction from scammers@**, N tokens into a 2-of-2 deal lock (PR #595), and one register row.
Every token move is RB's, done on his phone. Agents never broadcast.

Code: `src/mobile/deals/royaltyGrant.ts` (pure), `royaltyGrantApi.ts` (wallet), `RoyaltyGrantsPage.tsx` (UI at
`/m/royalty-grants`, entry row on the Locks tab for bcorp@ and scammers@ only), `grantDesk.ts` (the identities).
Register SQL (NOT RUN): `docs/deals/royalty-register.DRAFT.sql`.

## Who signs what

| Account                     | Role                                            | Signs                                                           |
| --------------------------- | ----------------------------------------------- | --------------------------------------------------------------- |
| scammers@ (`02125821…6446`) | Holds the $SCAMMERS. **Sends** the grant.       | The grant transaction only. Never a lock signer.                |
| bcorp@ (`03c96b37…943880`)  | bCorp's company key.                            | The **grant card** (lock keys for one grant). Co-signs returns. |
| $boase (`0266c150…7c83`)    | Named successor to bcorp@, own device and seed. | Co-signs if bcorp@ is lost.                                     |
| Member                      | Holder.                                         | Co-signs every move of their lock (return, re-issue, rotation). |

Identity keys are from the bwalletx.com PKI (binding seq 1) on 4 Dec 2026. **RB to confirm them before the first real
grant.**

## Keys: why bcorp@ signs a card first

The lock is the #595 deal lock, `<holder> CHECKSIGVERIFY 1 <issuer> <successor> 2 CHECKMULTISIG`, with BRC-42 keys
under `[2,'bwx deal']`, keyID = ref:

| Script slot | Key                         | Who can derive the private key                |
| ----------- | --------------------------- | --------------------------------------------- |
| holder      | member, counterparty bcorp@ | member (seed)                                 |
| issuer      | bcorp@, counterparty member | bcorp@ (seed)                                 |
| successor   | $boase, counterparty bcorp@ | $boase (seed), needs only bcorp@'s public key |

Each key needs a private key of one side to compute, so **scammers@ can't work out any of them**, and it must never
sign for bCorp. So bcorp@ works out all three (its own, the member's and $boase's, from public identity keys) and signs
a **grant card** over them plus the grant facts, under the wallet-only protocol `[2,'bwx grant card']`. scammers@ checks
that signature against bcorp@'s identity key before it builds anything.

Why not BRC-42 `'anyone'` keys that scammers@ could compute alone? Anyone could then link a member's identity key (public
via PKI) to their lock and amount. Members can choose not to be listed (`public: false`), so the lock must not leak it.

- **ref** = `scr.<first 16 hex of sha256(docId)>.<seq>`: fresh keys per lock. The Licence id never goes on chain.
- **termsHash** = the sealed Licence's docHash (sha-256 of the signed copy). Anyone holding the Licence can check it.
- The member checks their own key and bCorp's from their seed: `dealKeys(root, ref, bcorp@)`.

## The flow on RB's phone

1. **bcorp@ › Locks › Royalty grants › Company keys.** Enter the Licence document id, its hash, the member's handle
   and identity key (from their signature), the tokens, what the person and their connected persons already hold
   (register), the lock number (1) and the test box. **One sheet** ("Sign company keys"), then copy the card. This
   moves nothing.
2. **scammers@ › Locks › Royalty grants.** Paste the card and tap Check card. It's checked against bcorp@'s key, the
   cap, the ref, $boase as successor, and distinct keys.
3. **Review grant: one sheet.** It shows the amount, the person, the lock (2-of-2: member + bCorp, successor $boase),
   both lock keys, the Licence hash and the indexer fee. Tap **Grant** and the one transaction is broadcast.
4. **Copy register entry** and record it in bit-sign within 5 working days (Holder Terms 7.3A).

When bit-sign has the register (below), steps 1 and 4 come from bit-sign: the signed Licences waiting for a grant are
listed with their facts and group totals, and the outpoint is posted back. Typing is only for the first test.

## The transaction

`sendBsv21` from scammers@ (token selection, change, overlay fee and submission, as any token send):

- out: 1 sat, `BSV21 transfer {id, amt: N}` + the deal lock + `OP_RETURN "bwx-deal" <ref> <licenceHash>`;
- out: 1 sat beacon to the member's seed-only beacon key, only when the card carries one;
- token change to scammers@, the indexer fee (capped, only to the token's own fee address), BSV change.

The wallet refuses to sign unless exactly one output is the reviewed lock at 1 sat (`withGrantOutputGuard`), plus the
usual token-send guard (no payee the sheet didn't show). A per-ref ledger on the device stops a second send of the same
grant, and an interrupted send says "check History" before it can be retried.

sendBsv21 wraps a `lockingScript` destination in the BSV-21 envelope itself, so the tool passes the bare lock
(`dealLockSuffix`, added to dealLock.ts). Passing the full script would inscribe twice (side finding:
`locks/tokenLockApi.ts` `createTokenLock` does exactly that today; `decodeTokenLock` tolerates it, the strict deal
parser wouldn't).

## Cap (Licence 2.2)

Royalty + Qualifying Tokens per person, with their connected persons, ≤ 50,000,000. Checked three times:

1. bcorp@ refuses to sign a card over the cap (group total + N), and a test card over 10 tokens;
2. scammers@ refuses a card over the cap;
3. **the register function refuses the row** (`record_scammers_holding`), with an advisory lock per group so two grants
   can't race. This is the authoritative check. A stale group total on the card can't get past it.

The largest row in the split (`content/cartel-split.json`, 46 people, 967M) is 42,000,000, so the cap only bites when
connected persons or Qualifying Tokens add up.

## Register: recommendation

**Recommend: a bit-sign table (private, service role only), with the chain as evidence.**

- Holder Terms 7.1 and 7.5: the Register holds names and is open to inspection only as the Companies Act requires. A
  name on chain can't be corrected or erased. bit-sign already holds the Licence, the signature, KYC and sanctions
  results, and the connected-person facts the cap needs.
- The register must change: void on re-issue (7.3), new outpoints on rotation (7.4), a returned flag (4.2). A table with
  an append-only events log does that cleanly. The cap is enforced in the same transaction that records the outpoint.
- The chain already carries the evidence: each lock's script has the ref and the Licence hash, and anyone with the
  outpoint can check the amount, the keys and that it's unspent. Optional later: anchor a daily hash of the events
  log on chain from bcorp@.

**Alternative: an on-chain register** (bcorp@ inscribes each entry). It needs no migration, but it's public and permanent,
can't hold names, and voiding means more inscriptions. Not recommended.

The SQL is `docs/deals/royalty-register.DRAFT.sql`: `scammers_register` (both kinds, one row per outpoint),
`scammers_connected_persons`, `scammers_register_events` (append-only) and the functions `record_scammers_holding` (cap

- insert + event) and `void_scammers_holding`. **Not run. It needs RB's approval and goes into bit-sign's migrations.**

## Withdrawal return (Licence 4.2), built as pure code, UI designed

Once the member's royalties are paid, the member co-signs the return of their Royalty Tokens to bCorp:

1. bcorp@ builds the return (`royaltyReturnPlan`): input 0 the lock, input 1 a bcorp@ fee coin; output 0 **all** N
   tokens to scammers@'s token address, then the indexer fee and bcorp@'s change.
2. It goes to the member through the escrow mailbox (milestone 8). The member's wallet shows "Return N $SCAMMERS to bCorp
   (Licence 4.2)" in one sheet and signs with `dealSignArgs(ref, bcorp@)`.
3. bcorp@ (or $boase if bcorp@ is lost) runs `returnProblem` first: the lock is a live $SCAMMERS grant, the outpoint is
   not void on the register, output 0 returns every token to scammers@, and nothing else carries tokens. It signs with
   `dealSignArgs(ref, member)`, and `finalizeDealCoSpend` checks both signatures through the interpreter before
   broadcasting.
4. bit-sign marks the outpoint returned (a `returned` event).

Tests run a full return through the script interpreter: member + bcorp@ works, member + $boase works, either alone
fails, and scammers@ is not a signer.

**Re-issue (Holder Terms 7.3) and rotation (7.4)** use the same pieces: a new card with seq + 1 (fresh keys), a co-signed
move into the new lock, and the register voids the old outpoint. bCorp never co-signs a void outpoint.

## Gates outside the wallet

Grant gates (plan, CEO 4 Dec): the sweep is done, the company lock key exists, 18+ declared and sanctions screened (no ID
check to receive, Licence v0.6), and the Licence is signed in the member's room. bit-sign enforces these before a Licence
is listed as ready for a grant. Until then, RB checks them by hand before step 1. The wallet enforces only what it can
see: bcorp@'s signature, the cap, the keys and the outputs.

## The 1p test path (first, before any real grant)

1. Use a test member that is RB's own account (not bcorp@, $boase or scammers@), and a test Licence signed in bit-sign
   (any sealed doc works for the hash).
2. bcorp@: a card with **Test grant ticked and 1 token**.
3. scammers@: grant it. Cost: 1 sat for the lock, about 1,000 sats indexer fee, and a few sats network fee.
4. Check on chain: the output parses as the lock, and **the BSV-21 overlay and 1Sat indexer still count the 1 token**
   with the `OP_RETURN "bwx-deal"` suffix (the open M1 question). If they don't, stop. Real grants wait for a fix.
5. Return it: until the return UI ships, this step needs a small script run by RB on his own machine with the two
   wallets (`royaltyReturnPlan` → member signs → bcorp@ signs → `finalizeDealCoSpend`). Check the token is back at
   scammers@.

## Built vs designed

| Piece                                                                                    | State                                                                                                      |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Card, keys, cap, ref, lock, output guard, register entry                                 | Built, tested                                                                                              |
| bcorp@ "Company keys" screen and scammers@ "Grant" screen                                | Built, behind `ROYALTY_GRANTS_ENABLED` (not in store builds), only on those two accounts                   |
| `[2,'bwx grant card']` reserved for the wallet; `src/mobile/deals/` added to money-paths | Built                                                                                                      |
| Withdrawal return                                                                        | Pure plan + check + signing helpers built and interpreter-tested; the mailbox UI is designed (milestone 8) |
| Register                                                                                 | SQL drafted, not run; bit-sign API (list ready Licences, post outpoints) designed                          |
| Re-issue / rotation                                                                      | Designed (seq + 1, void old)                                                                               |

## Open for RB

1. Confirm the three identity keys above.
2. Which device holds bcorp@, and where its seed backup is (plan, still unknown). The test can't run without it.
3. Approve the register migration (bit-sign).
4. Members' beacon keys: should the Licence signing flow ask the member's wallet for its next beacon key, so seed-only
   recovery finds the lock? Until then the register and the member's room are the record.
