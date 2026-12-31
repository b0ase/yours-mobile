/**
 * The readable registry behind services/reservedProtocols.ts (security audit 19 Oct 2026, C1). Only tests import
 * this file: the runtime checks hashes, so store builds never carry the names of store-hidden features
 * (release-bwallet STORE-AUDIT). reservedProtocols.test.ts checks the hashes match this list and scans src so a
 * new internal protocol fails the tests until it is classified here.
 */

type Protocol = readonly [number, string];

/**
 * Protocols only the wallet itself may use. Default for anything the wallet derives keys under. The level is the one the
 * wallet uses; the name is refused to apps at every level, except 'message signing' at level 2 (reservedProtocols.ts).
 */
export const RESERVED_PROTOCOLS: readonly Protocol[] = [
  // Funds, ordinals, Locks, vesting, NFT ownership, deposit keys (utils/onesatKeys.ts).
  [0, 'onesat'],
  // The same families in newer 1Sat libraries: not used by this wallet, kept for the wallet itself.
  [1, 'onesat'],
  [1, 'opns name'],
  // xInvites vault keys (src/mobile/chat/xInvites.ts).
  [0, 'bwx xinvites'],
  // bTrust owner / heir keys (src/mobile/btrust/inheritance.ts).
  [1, 'btrust'],
  // Token registry manifest signer (src/mobile/exchange/registry/manifest.ts).
  [1, 'bsv tokens manifest'],
  // Atomic swap payee proof (src/mobile/p2p/swap/swap.ts): "the price pays THIS wallet". A site must never mint one.
  [1, 'bwx swap payee'],
  // The wallet's identity signatures (chat signer, name proofs, identity map).
  [1, 'message signing'],
  // Pre-signed payments / pots / subscriptions (src/mobile/presign/keys.ts).
  [2, 'bwalletx presign'],
  // bChatX / bit-sign sign-in for the wallet itself (src/mobile/auth/authApi.ts).
  [2, 'bwalletx auth'],
  // Continue with X link statement (src/mobile/auth/xLink.ts): "my key ↔ X user …". Reserved so no site can link the
  // user's key to the site's own X login.
  [2, 'bwalletx x link'],
  [2, 'bwalletx business agent'],
  [2, 'bwallet calls'],
  // Letting our phone app's page call as the user (src/services/callSession.ts): whoever can sign this can call as them.
  [2, 'bwallet call apps'],
  // dns-dex.com domain token requests (src/mobile/domains/dnsdex.ts): an app must not sign these as the user.
  [2, 'dnsdex domain'],
  // bDNSx domain link record (src/mobile/domains/bdnsx.ts): the signature in _bdnsx.<domain> that links it to the user.
  [2, 'bdnsx link'],
  // Seller note on a token listing (src/mobile/sell/sellerNote.ts): "I listed this, message me". Reserved so no site
  // can attach the user's identity to a listing it builds.
  [2, 'bwallet listing seller'],
  [2, 'bwallet issuer'],
  [2, 'bwallet paymail'],
  // Contract listing author signature (src/mobile/contracts/contractNft.ts): "I listed this contract, pay me here".
  [2, 'bwallet contract'],
  // Feed-author binding (src/mobile/feed/authorBinding.ts): "these feed posts are by this $name". Reserved so no
  // site can attach its own posting address to the user's name.
  [2, 'bwallet feed author'],
  [2, 'bwallet agreement'],
  // Company offers (src/mobile/offer/offer.ts): seal, director and subscriber signatures over the document hash.
  [2, 'bcorp offer'],
  [2, 'bwx partnership'],
  [2, 'bwx escrow'],
  [2, 'bwx commission terms'],
  // Private token deal lock keys and the holder's seed-only beacon keys (src/mobile/deals/dealLock.ts). A site that
  // could sign with them could co-sign a move of the user's deal-locked tokens.
  [2, 'bwx deal'],
  [2, 'bwx deal beacon'],
  [2, 'bwx offer withdraw'],
  // bcorp@'s signature over a $SCAMMERS Royalty Token grant card (src/mobile/deals/royaltyGrant.ts): the lock keys a
  // grant sends to. A site that could mint one could steer a grant into a lock it controls.
  [2, 'bwx grant card'],
  [2, 'bshares director'],
  [2, 'bshares treasury'],
  [2, 'bshares partner'],
  [2, 'bshares lock'],
  [2, 'bitsign kyc certificate'],
  [2, 'bitsign investor self cert'],
  [2, 'bitsign share offer event'],
  [2, 'bitsign account delete'],
  [2, 'bitsign handle claim'],
  [2, 'bmail'],
  [2, 'bmusic session'],
  [2, 'bmusic artist'],
  [2, 'bmusic listen claim'],
  [2, 'bpositive'],
  // b-Aware payout address proof (src/mobile/kyc/payoutProof.ts). Reserved so no app can forge one.
  [2, 'bwalletx payout proof'],
  // Account syncing (src/mobile/accountSync): signs the requests and derives the key that opens the saved copy of the
  // user's accounts, 12 words included. A site or paired app that could use it could read every account.
  [2, 'bwallet account sync'],
  // Signed notes / IOUs (src/mobile/notes/signedNote.ts). Reserved so no app can sign a note in your name.
  [2, 'bwalletx signed note'],
  // Pay statements and pay disputes (src/mobile/wages/statement.ts). Reserved so no app can sign one in your name.
  [2, 'bwalletx pay statement'],
  // The legacy ordinals key (addresses.ordAddress), watched by the sync (src/services/legacyOrd.ts).
  [2, 'bwalletx legacy ord'],
  // The legacy pay key (addresses.bsvAddress), whose BSV, tokens and NFTs the sync takes in (src/services/legacyOrd.ts).
  [2, 'bwalletx legacy pay'],
  // Deterministic change (toolbox patch; src/services/seedChange.ts): its HMAC key makes every change prefix. An app
  // allowed createHmac / encrypt under it could compute those prefixes and link this wallet's change addresses.
  [2, 'bwx change recovery'],
  // Scam City drops (src/mobile/drops/api.ts): the dropper's list request and "paid" report to the game. Reserved so
  // no site, the game's own page included, can sign them as the user.
  [2, 'scamcity drops'],
];

/**
 * Protocols the wallet uses that outside apps legitimately need too. Still prompted (never auto-granted),
 * and hashToDirectlySign is refused for the ones in NO_RAW_HASH.
 */
export const EXTERNAL_OK: readonly (readonly [number, string, string])[] = [
  // Sign-in protocols: createSignature only over the caller's own challenge, bound to its real origin
  // (services/signInBinding.ts).
  [2, 'bwallet sign in', 'Sign in with bWalletX (bwalletx-connect, bit-sign, bChatX): origin-bound (signInBinding.ts)'],
  [
    2,
    'bwalletx id sign in',
    'The b*X sign-on hub: pinned to id.bwalletx.com only (pinnedProtocols.ts, signInBinding.ts)',
  ],
  [2, 'message signing', 'BRC-77 signed messages (any app, one sheet each time): only at this level (OPEN_AT_LEVEL)'],
  // Level 0: apps may verify it; a site's level-0 signature asks every time, naming the site (sharedKeySigning.ts,
  // 30 Nov 2026). The Fwetch post proof is exactly that, so a site can sign one only on its own sheet.
  [0, 'fwetch identity', 'Fwetch feed signatures (one sheet per signature for apps)'],
  [1, 'bsheetsx', 'bSheetsX spreadsheets saved on chain: pinned to bsheetsx.com only (pinnedProtocols.ts)'],
  [1, 'bitcoin writer', 'bWriterX documents saved on chain: pinned to bwriterx.com only (pinnedProtocols.ts)'],
  [2, 'bitcoin writer chain', 'bWriterX save history: pinned to bwriterx.com only (pinnedProtocols.ts)'],
  [1, 'boffice titles', 'Names of bWriterX and bSheetsX saves: pinned to the bOffice apps (pinnedProtocols.ts)'],
  [2, '3241645161d8', 'BRC-29 payments: every BRC-100 payer derives these keys'],
  [2, 'bmintx archive', 'bMintX private archive: pinned to bmintx.com only (pinnedProtocols.ts)'],
  [2, 'bvideox records', 'bVideoX private video records: pinned to bvideox.com only (pinnedProtocols.ts)'],
  [2, 'bjobsx records', 'bJobsX private profile records: pinned to bjobsx.com only (pinnedProtocols.ts)'],
  [2, 'bdrivex records', 'bDriveX private file records: pinned to bdrivex.com only (pinnedProtocols.ts)'],
  [2, 'bcalx records', 'bCalX private calendar records: pinned to bcalx.com only (pinnedProtocols.ts)'],
  [2, 'bchatx chat key', 'bChatX DM key backup: pinned to the bChatX room hosts only (pinnedProtocols.ts)'],
  [2, 'bchat documents', 'bChatX / Bit-Sign documents key: pinned to the sites that keep them (pinnedProtocols.ts)'],
  [
    2,
    'bchatx room sig',
    'bChatX encrypted-room message signature: pinned to the bChatX room hosts only (pinnedProtocols.ts)',
  ],
  [
    2,
    'bchatx room owner',
    'bChatX encrypted-room owner actions (turn on, delete history): pinned to the bChatX room hosts only',
  ],
  [2, 'scammers battle', 'Battle for BSV fight keys: pinned to scammerscartel.com only (pinnedProtocols.ts)'],
  [1, 'scam city dm', 'Scam City player messages: pinned to scammerscartel.com only (pinnedProtocols.ts)'],
  // Token receive keys for sites (services/siteTokens.ts, docs/SITE-TOKENS.md): getPublicKey only, answered with a
  // fresh wallet token key the wallet picks; every signing/crypto method with it is refused for apps.
  [1, 'bwalletx token receive', 'Site token receive keys: getPublicKey only (siteTokens.ts)'],
  // Ordinal (token icon) receive keys for sites, the same way: getPublicKey only (siteTokens.ts).
  [1, 'bwalletx ordinal receive', 'Site ordinal receive keys: getPublicKey only (siteTokens.ts)'],
  [1, 'sigma', 'SIGMA post signatures: the wallet asks for it with a first post (permissionBundle.ts POST_PROTOCOL)'],
  [2, 'bitsign seal', "bit-sign's document seal: one Seal sheet for its sign and its payment (sealPass.ts)"],
  // BRC-103 mutual auth: every @bsv/sdk Peer / AuthFetch signature. The cross-site guard reads AuthFetch frames under
  // it as naming no site (crossSiteSignGuard.ts, signDataScan.ts).
  [2, 'auth message signature', 'BRC-103 Peer / AuthFetch message signatures (any BRC-103 app)'],
  // A key for one site only, asked for openly (docs/SITE-IDENTITY.md): keyID must be the caller's own host and the
  // counterparty 'self'; linkage reveals refused (siteKeys.ts). Still asks on the normal sheet.
  [2, 'site identity key', "A site's own key: keyID = the caller's host, counterparty self (siteKeys.ts)"],
];
