/** Deny by default: every storage key in the source is on the saved list, or on the other one with a reason. */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SAVED } from './keys';
import { scanKeys } from './scanKeys';

/**
 * Every storage key the backup does NOT save, and why. In a test file, so none of these names is in the app.
 *
 * The tests below scan the source (scanKeys.ts) and fail when it finds a key that is neither here nor in keys.ts. New key?
 * If a person would miss it on a new phone and it can't unlock, sign in, allow or pay for anything, add it to keys.ts.
 * Otherwise add it here, under the reason that fits. `*` is the part that varies; `?file: text` is a call that is handed
 * its key from elsewhere (the keys it is handed are listed on their own).
 */
const lines = (s: string): string[] =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

const NOT_SAVED: Record<string, string[]> = {
  'Keys, recovery words, passwords, unlock keys and salts, or something that helps get at them': lines(`
    chrome accounts
    chrome Account.encryptedKeys
    chrome Account.pubKeys
    chrome Account.keyEpoch
    chrome Account.derivationTags
    chrome keyEpoch
    chrome keyRecovery
    chrome keyRekey
    chrome kdfPending
    chrome salt
    chrome usbBackupStatus
    chrome usbSecurity
    chrome bwx.siteIdentitySeed
    local secure:*
    local bshares-investor-key:*
    local bshares-treasury:*
    local bwx-own-backend-keys
    local bwx.own-server-keys
    local bwx.subMerchantKeys.v1
    local bwallet.links.*
    local bwallet.links.unfinished
    local bwx:passkey-seed-backups
    local bwx:passkey-unlock
    local yours-usb-last-attempt
    local yours-usb-last-present
    named bwx.ownServerKeys.
    named bwx.ownServerKeys.*
    idb yours-usb-handles
    idb yours-wallet-pending-restore
    session passKey
    session sweepExternalWif
    session usbBackupConfirmedAt
    session usbGrantAttemptAt
    session usbLastSeenAt
    session usbRecoverySessionAt
  `),
  'Permission for a site, an app or an agent to see, sign or spend. Given again on each device': lines(`
    chrome bwallet.pair.mirror
    chrome bwx.leftUnticked
    chrome bwx.reconnectGate
    chrome bwx.siteIdentityChoices
    chrome bwxConnectionLog
    chrome bwxEnvelopes:*
    chrome bwxFramePairs
    chrome bwxProveGrant.*
    chrome bwxStreamGrants
    chrome bwxThemeOffers
    chrome Account.settings
    local bw.bapps.adultOk
    local bwallet.agent.consent
    local bwallet.agentAccounts
    local bwallet.agentsStopAll
    local bwallet.bizAgent
    local bwallet.bpositive.adult
    local bwallet.bweb
    local bwallet.pair.sessions
    local bwallet.pair.revokeQueue
    local bwallet.pair.sweptBareHostGrants.v1
    local bwallet.pair.sweptHostPairedKeys.v1
    local bwallet.strategy.*
    local bwallet.strategySendPins.*
    local bwallet.signAs.next
    local bwallet.names.forwardSigners
    local bwallet.names.proofKeys
    local bwallet.names.providerKeys
    local bwallet.names.seenKeys
    local bwx.adult18
    local bwx.cards.18ok
    local bwx.connectTheme.cache
    local bwx.connectTheme.connected
    local bwx.connectTheme.off
    local bwx.connectTheme.path
    local bwx.connectTheme.siteOff
    local bwx:notify:previews
    named bwallet.terms.accepted
    named bwalletx.call-session
    named bwalletx.siteTokenListConsent
    named bwalletx.siteTokenListConsent.v2
    named bwalletxPairRids
    named bwx-key-only-grants-v1:*
    named bwx.connectedSites
    named bwx-pinned-mint-grants-revoked-v1:*
    named bwx-shared-key-grants-revoked-v1:*
    named bwx-shared-account-request:
    named bwxEnvelopes:
    named bwxProveGrant.
    named bwxRevokeGen:
    named bwxRevokeGen:*
    named bwxSiteSubCounts
    named bwxStoppedSites
    session bwx.basketReadDenials
    session bwx.onceDenials
    session bwxRepeatGuard
    session bwxRungCalls
    session bwxThemeOfferShown
  `),
  'A sign-in, a token, or a link that is only good once. The other device signs in for itself': lines(`
    chrome bwalletxPendingAuthLink
    chrome bwalletxPendingPairLink
    chrome bwxCallDevice
    chrome bwxCallSessions
    chrome deviceId
    chrome storageIdentityKey
    local bwallet.bchat.session
    local bwallet.bchat.session:*
    local bwallet.bchat.sessionVersion
    local bwallet.bchat.walletAddress.default
    local bwallet.bchatHandle.refused.*
    local bwallet.bchatOrigin
    local bwallet.calls.session
    local bwallet.createXHandle
    local bwallet.linkedHandles.*
    local bwallet.linkedSocial.*
    local bwallet.push
    local bwallet.social
    local bwx.bmusic.sessions
    local bwx.library.session.v1
    local bwx.subNonces.v2:*
    local bwx:handcash-web-handle
    local bwx:xclaim-nonce
    local bwx:xclaim-result
    named bwallet.bchat.walletAddress.
    named bwallet.testerInstallId
    named bwallet.testerLastCheckin
    named bwallet.testerLink
    named bwallet.testerStatus
    named bwx.subNonces.v2:
    named bwxExtHandoff
    idb bwx-push-passes
    session bwx:handcash-web-verifier
  `),
  'A payment, mint, sale or claim on its way, or the record that stops it happening twice. Two devices must never both finish it':
    lines(`
    chrome bwxHeldFailed:*
    chrome bwxHeldTokenRecheckAt:*
    chrome bwxMovedOutpoints
    chrome bwxSwap.*.*
    chrome bwxSwapRate
    chrome bwxSwapRes.*
    chrome tokenSendJournal
    chrome changeUnbacked:*
    chrome releaseMarks:*
    local bshares-claim-failed:*
    local bshares-claim-probe
    local bshares-claim:*
    local bshares-intent:*
    local btrust-test
    local btrust.plans.v1
    local bw-bmail-pending:*
    local bw.mintPrivate.*
    local bw.feed.fundLikes.v1
    local bw-wages:*
    local bwallet.agent.pending
    local bwallet.contactJoin.v1
    local bwallet.createAgent
    local bwallet.createPot
    local bwallet.dnsdex.pending
    local bwallet.fundIntent
    local bwallet.indexFund.*
    local bwallet.launches
    local bwallet.names.sent.*
    local bwallet.offerWithdrawNotices
    local bwallet.opnsAutoList
    local bwallet.opnsBatch.*
    local bwallet.opnsSell.*
    local bwallet.opnsTree.*
    local bwallet.opnsVault.*
    local bwallet.payPending.*
    local bwallet.pendingPay
    local bwallet.potLowNotified
    local bwallet.pots.claims
    local bwallet.pots.pending
    local bwallet.pots.subscribeRequest
    local bwallet.sell.listings
    local bwallet.send.paid.*
    local bwallet.strategy.proposal.*
    local bwallet.strategy.proposalAt.*
    local bwallet.sweep.pending
    local bwx-store-claimed:*
    local bwx-store-outbox:*
    local bwx.bavatar.pending.*
    local bwx.bizSentUnrecorded
    local bwx.bmail.pending.*
    local bwx.bsvLocks.retry.*
    local bwx.cards.inflight
    local bwx.contracts.pendingPublish.v1
    local bwx.drops.*
    local bwx.holderdrop.*
    local bwx.holderdrop.paid.*
    local bwx.lockPlans.*
    local bwx.nativeSeal.claims
    local bwx.nativeSeal.drawings
    local bwx.nativeSeal.pending
    local bwx.nativeSeal.sealed
    local bwx.offer.pending.*
    local bwx.royaltygrants.*
    local bwx.sealNow.held.v1
    local bwx.sharedAccount.*
    local bwx.spacedoor.*
    local bwx.spacedoor.pending.*
    local bwx.storeCreated.v1.*
    local bwx.tips.log
    local bwx.vestPlan.*
    named bw-nft-hold-mirror:
    named bw-quarantine-mirror:
    named bwx-call:
    named bwx.holderdrop.
    named bwx.holderdrop.paid.
    named bwx.mayBeOut.v1
    named bwx.royaltygrants.
    named bwx.storagePayLedger
    named bwx.storageTopUpRefused
    named bwxMintPrivateReq.
    named bwxMintPrivateSeq
    named bwxOrphanSuspects
    named bwxProofLog
    named bwxUncertainSends
    idb bwx-bmint-notes
    idb bwx-inbound-admission-*
  `),
  'What was spent, for a daily limit on this device': lines(`
    local bwallet.agent.spend
    local bwallet.agentLog.*
    local bwallet.agentSpend.*
    local bwallet.bizAgentLog.*
    local bwallet.bizAgentSpend.*
    local bwallet.bmovies.swipeBudget
    local bwallet.bmovies.swipeTrades
    local bwallet.paper.*
    local bwallet.strategySpend.*
    local bwx.roomSpend.*
    named bwalletx-spend-ledger:
    idb bwalletx-spend-ledger:*
  `),
  'Comes back by itself from the 12 words, the chain, or the server that keeps it': lines(`
    chrome Account.addresses
    chrome Account.balance
    chrome Account.dataVersion
    chrome Account.mneeBalance
    chrome Account.network
    chrome Account.primaryAddress
    chrome Account.storageConfig
    chrome accountNumber
    chrome bwxCallNames
    chrome exchangeRateCache
    local bw-airdrops-items:*
    local bw-airdrops-solicited:*
    local bw-bmail-relay:*
    local bw-owned-themes:*
    local bw-poison:*
    local bw-card-balances
    local bw.paymailDomains.live.v1
    local bw.relayx.jigs.v1
    local bw.relayx.lastsearch.v1
    local bw.relayx.lastsearch.v1.*
    local bw.relayx.tx.*
    local bw.relayx.txcache.index
    local bwallet.avatar.*
    local bwallet.bphone.me.*
    local bwallet.bphone.ownerCard.*
    local bwallet.bradio.rss
    local bwallet.bureau.scan.*
    local bwallet.calls.friends.*
    local bwallet.calls.friends.state.*
    local bwallet.chatAvatarPublished.*
    local bwallet.chatAvatars.v1
    local bwallet.created.*
    local bwallet.deployKeys.v1
    local bwallet.exchange.domainTags.v2
    local bwallet.exchange.history
    local bwallet.feed.bookmarkOps
    local bwallet.feed.bookmarksSynced
    local bwallet.feed.leaderboard.*
    local bwallet.feed.liked
    local bwallet.feed.locks
    local bwallet.feedAuthor.*
    local bwallet.feedPosted.*
    local bwallet.iconoverride.v2.*
    local bwallet.iconoverride.v2.*:*
    local bwallet.issuer.v2.*
    local bwallet.issuerTokens.*
    local bwallet.kyc.audit.*
    local bwallet.kyc.certifiers
    local bwallet.kyc.investor.*
    local bwallet.kyc.summary.*
    local bwallet.lastBalance.*
    local bwallet.lastBalance.*.at
    local bwallet.market.remoteBlocklist
    local bwallet.nameRooms.*
    local bwallet.names.seenSeqs
    local bwallet.names.seenSubs
    local bwallet.offers.scan.*
    local bwallet.opns.*
    local bwallet.ordMeta
    local bwallet.ownTokens
    local bwallet.paymail.*
    local bwallet.personalToken.*
    local bwallet.personalTokens.known
    local bwallet.picture.*
    local bwallet.profile.*
    local bwallet.remoteConfig
    local bwallet.signed.*
    local bwallet.signed.sync.*
    local bwallet.tickets.heldIds
    local bwallet.tickets.mine
    local bwallet.userApps.*
    local bwallet.vouchers.*
    local bwallet:bsv21-cache:*
    local bwallet:list-cache:chat:dms:*
    local bwallet:list-cache:chat:holdings:*
    local bwallet:list-cache:chat:rooms:*
    local bwallet:list-cache:feed:*
    local bwallet:list-cache:feed:bnews
    local bwallet:list-cache:feed:following
    local bwallet:list-cache:feed:foryou
    local bwallet:mnee-balance
    local bwallet:thread-cache
    local bwx-tx-first-seen
    local bwx.bchat.follow:*
    local bwx.bchat.handles:*
    local bwx.bsvLocks.scanned.*
    local bwx.exchangeRate.v1
    local bwx.exchangeRate.woc.v1
    local bwx.fx.bsvusd
    local bwx.fx.usdpergbp
    local bwx.issuer.register.v1
    local bwx.legacy.takenInOther
    local bwx.legacyOrd.takenIn
    local bwx.nullTxidMissing.v1.*
    local bwx.origin.v1.*
    local bwx.origins.v1.*
    local bwx.region.v1
    local bwx.roomLook.server
    local bwx.roomLook.sites
    local bwx.tokenLocks.*
    local bwx.tokenLocks.scanned.*
    local memepool.pending.v1
    local memepool.pending.v1:*
    named bwallet.iconoverride.v2.
    named bwallet.issuer.v2.
    named bwallet:list-cache:
    named bwalletx.balance-read
    named bwalletx.collectible-proof
    named bwalletx.collectibles-read
    named bwalletx.contacts-read
    named bwalletx.mail-read
    session bwxContactSaves
    idb bwallet-3d-thumbs
    idb bwallet-thread-cache
  `),
  'Contacts: the address book brings these in and hands them over itself (addressBook.ts)': lines(`
    local bwallet.calls.favourites.*
    local bwallet.friends.local.*
    local bwallet.send.recents.*
    local ?mobile/book/bring.ts: store.key(n)
    local bwallet.book.*
    local bwallet.book.device
    local bwallet.book.marks
    local bwallet.book.owner
    named bw-bmail-blocked-mirror:
    named bwallet.abook.notes.*.
  `),
  "The person's own, but not in this version (docs/WALLET-BACKUP.md says why for each)": lines(`
    local bw-card-img:*
    local bw-card-lib:*
    local bw-sent-key-notes
    local bwallet.agent.chats.*
    local bwallet.askb.cards.*
    local bwallet.bnews.hidden
    local bwallet.bpics.hidden
    local bwallet.bureau.archived.*
    local bwallet.market.hidden
    local bwallet.myStrategies
    local bwallet.names.denied.*
    local bwallet.notify.items
    local bwx.bavatar.variant.*
    local bwx.siteThemes
    named bwallet.agent.chats.
    named bwallet.askb.cards.
  `),
  'How this device was left: what was open, seen, dismissed, asked or folded away': lines(`
    chrome bwalletxTakeCwi
    chrome broadcastRequest
    chrome colorTheme
    chrome counterpartyPermissionRequest
    chrome groupedPermissionRequest
    chrome isLocked
    chrome lastActiveTime
    chrome oneSatPermissionRequest
    chrome permissionRequest
    chrome popupWindowId
    chrome selectedAccount
    chrome sendMNEERequest
    chrome showWelcome
    chrome transactionApprovalRequest
    local bw-airdrops:*
    local bw-bmail-example-swipe-hint
    local bw-bmail-examples-hidden
    local bw-bmail-examples-hidden:*
    local bw-bmail-examples-hidden:one:*
    local bw-name-account-dismissed:*
    local bw.chat.roomFilter
    local bw.linkCardDismissed.*
    local bw.nfts.source
    local bw.noVoiceNote
    local bwallet.accounts.recent
    local bwallet.agent
    local bwallet.agent.disclosureSeen
    local bwallet.agent.keyNudgeDismissed
    local bwallet.agent.reportOutbox
    local bwallet.appLayout.*
    local bwallet.backup.imported.*
    local bwallet.backup.importedFile.*
    local bwallet.backupPrompt.balanceShown
    local bwallet.backupPrompt.pending
    local bwallet.backupPrompt.reminderShown
    local bwallet.bavatarShimmer
    local bwallet.bchat.bountySeen
    local bwallet.calls.hiddenRecents.*
    local bwallet.calls.seenAt
    local bwallet.cardSigHintSeen
    local bwallet.chat.invites.accepted.*
    local bwallet.chat.invites.ignored.*
    local bwallet.chat.recentEmoji
    local bwallet.exchange.view
    local bwallet.feed.bnews
    local bwallet.feed.seenAt
    local bwallet.handlePrompt.dismissed.*
    local bwallet.handlePrompt.pending
    local bwallet.helpdesk.unpinned.v1
    local bwallet.market.kind
    local bwallet.notify.asked
    local bwallet.notify.state
    local bwallet.phone.pullHint
    local bwallet.roomSetup.*
    local bwallet.roomSetup.dismissed.*
    local bwallet.roomWelcome.*
    local bwallet.sell.messageMe
    local bwallet.spaces.batteryAsked.v1
    local bwallet.update.bannerSeen
    local bwallet.update.notice.check
    local bwallet.update.notice.dismissed
    local bwallet:bapps-family-groups:v1
    local bwallet:bapps-one-section:v1
    local bwallet:bapps-standard-tiles:v1
    local bwallet:bapps-wallet-screens:v1
    local bwallet:chat-archived-open:*
    local bwallet:favourite-apps:extra
    local bwallet:native-chat
    local bwallet:open-restore
    local bwallet:phone-layout
    local bwallet:recent-sites
    local bwallet:resume
    local bwallet:room-player:*
    local bwx.accent.boot
    local bwx.accent.pending
    local bwx.artist.slug
    local bwx.bchat.pref:*
    local bwx.bmail.host
    local bwx.bmusic.board.*
    local bwx.home.collapsed.*
    local bwx.media.view
    local bwx.mix.boot
    local bwx.nativeSeal.support
    local bwx.pack.boot
    local bwx.partnership.declined
    local bwx.siteThemes.notNow
    local bwx.theme.url.seen
    local bwx.web.activeTab
    local bwx.web.handedOver
    local bwx.web.tabMessage
    local bwx.web.takeover
    local walletImporting
    named bwallet.roomSetup.dismissed.
    named bwx-web-tab:
    named bwx.home.collapsed.
    named bwxOtherExtension
    named bwxOtherExtensionWarned
    session bw.signupLinkSkipped
    session bw.webBanner.dismissed
    session bwallet.agentDraft
    session bwallet.agentDraftSend
    session bwallet.agentNote
    session bwallet.launchUrl.done
    session bwallet.reloadedForDeploy
    session bwallet.switchLanded
    session bwallet:apps-page
    session bwallet:open-restore
    session bwx-history:*
    session bwx-just-b-intro
    session bwx:restored-ping
    session openWalletFor
  `),
  "The wallet's own upkeep on this device: syncing, repairs, versions, logs": lines(`
    chrome accountSync
    chrome walletBackup
    chrome bwxWalletHeal.*
    chrome deviceSyncPull:*
    chrome storageReconcileLastRun
    chrome syncHealth:*
    chrome version
    local bwallet.backup.seen
    local bw.storage.lastLocalOutputCount
    local bwallet.bootTrace
    local bwallet.bootTrace.prev
    local bwallet.calls.paidWith
    local bwx.diag.syncLog
    local bwx.funnel.pending
    local bwx.funnel.v1
    local bwx.seedChange.v1.*
    local bwx.unsentExpiry.v1.*
    named bwx.moveFailureReports:
    named bwx.moveFailureReports:*
    named bwx.walletReport:
    named bwxAutoCoinResync
    named bwxSelfCheck
    named bwxSpendableFirstRestore
    named bwxSpendableSnapshot:*
    named bwxWalletHeal
    named yours-*
    idb sync-processed-*
  `),
  'Not a key: the start of keys that are listed on their own': lines(`
    named bwallet:chat-list-prefs:
    named bwx:albums:
    named bwx:xrows:
  `),
  'A call that is handed its key from elsewhere': lines(`
    chrome ?background.ts: items
    chrome ?background.ts: k
    chrome ?background.ts: new Set([ proveGrantKeyFor(undefined), ...chromeStorageServi
    chrome ?initWallet.ts: items
    chrome ?initWallet.ts: k
    chrome ?services/ChromeStorage.service.ts: keyOrKeys
    chrome ?services/ChromeStorage.service.ts: obj
    chrome ?services/revokeGeneration.ts: key
    chrome ?services/tokenRecoveryWallet.ts: key
    chrome 
    chrome key
    local *
    local chrome.storage.session
    session chrome.storage.session
    local ?mobile/BrowserPage.tsx: a.flag
    local ?mobile/atomicStorage.ts: [...new Set([...Object.keys(sets), ...removes])].map((k) => 
    local ?mobile/atomicStorage.ts: a
    local ?mobile/atomicStorage.ts: b
    local ?mobile/atomicStorage.ts: k
    local ?mobile/bmail/examples.ts: k
    local ?mobile/placement/payClaim.ts: key
    local ?mobile/sweep/RelayxRecoverScreen.tsx: Object.keys(store)
    local ?mobile/testers/checkin.ts: k
    local ?mobile/theme/connectSiteTheme.ts: k
    local ?mobile/ugc/ugc.ts: k
    local ?mobile/wallet/connectionLog.ts: localStorage.key(i)
    local ?pair/returnTo.ts: k
    local ?mobile/walletBackup/local.ts: key
    local ?mobile/walletBackup/local.ts: p.key
    local ?mobile/walletBackup/local.ts: p.source.also
    session ?mobile/friends/FriendsPage.tsx: data.histKey
  `),
};

const found = scanKeys(new URL('../..', import.meta.url).pathname);
const saved = new Set(SAVED.map((s) => s.key));
const not = Object.values(NOT_SAVED).flat();
const notSaved = new Set(not.map((k) => k.trim()));
const nameOf = (k: string) => k.slice(k.indexOf(' ') + 1);

describe('every storage key is listed', () => {
  test('as saved, or as not saved because…', () => {
    const unknown = [...found]
      .filter(([k]) => !saved.has(nameOf(k)) && !notSaved.has(k.trim()))
      .map(([k, files]) => `${k}  (${[...files].join(', ')})`);
    // A key here? Add it to keys.ts (saved) or NOT_SAVED above (with the reason).
    expect(unknown).toEqual([]);
  });

  test('once, and never on both lists', () => {
    expect(not.filter((k, i) => not.indexOf(k) !== i)).toEqual([]);
    expect(SAVED.length).toBe(saved.size);
    expect(not.filter((k) => saved.has(nameOf(k)))).toEqual([]);
  });

  test('and nothing is listed that the wallet no longer has', () => {
    const now = new Set([...found.keys()].map((k) => k.trim()));
    expect([...notSaved].filter((k) => !now.has(k))).toEqual([]);
    const names = new Set([...found.keys()].map(nameOf));
    expect([...saved].filter((k) => !names.has(k))).toEqual([]);
  });

  test('a new key of any kind is found', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keys-'));
    try {
      writeFileSync(
        join(dir, 'a.ts'),
        `const KEY = 'new.plain'; const of = (id: string) => \`new.per.\${id}\`;
         export const f = (id: string, x: string) => {
           localStorage.setItem(KEY, '1'); localStorage.getItem(of(id)); sessionStorage.setItem('new.session', '1');
           void chrome.storage.local.set({ newRoot: 1 }); indexedDB.open('new-db'); localStorage.setItem(x + 1, '');
         };`,
      );
      const keys = [...scanKeys(dir).keys()];
      for (const k of ['local new.plain', 'local new.per.*', 'session new.session', 'chrome newRoot', 'idb new-db'])
        expect(keys).toContain(k);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

test('nothing on the saved list looks like a key, a session or a permission', () => {
  for (const k of saved)
    expect(k).not.toMatch(/session|token(?!-rows)|secret|seed|passk|salt|grant|pair|consent|spend|pending/i);
});
