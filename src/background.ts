/* global chrome */
import './utils/abortSignalPolyfill'; // AbortSignal.timeout / any on iOS 15 (utils/abortTimeout.ts): before anything else
import { siteAfterNavigation } from './mobile/theme/tabSiteNav';
import { SITE_LOOK_ASK_ACTION, SiteLook } from './services/siteLookTab';
import { SITE_NEWS_KEY, siteIsOff } from './services/siteNews';
import { IS_EXTENSION } from './mobile/extension';
import { CLOSE_FOR_RELOAD_ACTION, CLOSE_FOR_RELOAD_CAP_MS, settleWithin } from './mobile/account/closeForReload';
import { SheetFirstGate } from './services/sheetFirst';
import { chromeConsentStore } from './services/siteTokens';
import {
  RECONNECT_ID_PREFIX,
  RECONNECT_STATE_KEY,
  isReconnectRequestId,
  gatesConnect,
  needsReconnect,
  IDENTITY_SHEET_LINE,
  reconnectRequest,
  throughReconnect,
  leaveStands,
  ReconnectAsks,
  noteCall,
  noteDisconnect,
  noteReconnected,
  parseReconnectState,
  type ReconnectState,
} from './services/reconnectGate';
import { siteThemeFor } from './mobile/theme/connectTheme';
import {
  isBasketRead,
  ManifestOnce,
  ONCE_DENIALS_KEY,
  OnceDenials,
  SessionBasketDenials,
  SESSION_DENIALS_KEY,
  wantsManifestSheet,
} from './services/sessionDenials';
import { LEFT_UNTICKED_KEY, leftKey } from './services/leftUnticked';
import { DISMISSED, LeftOut, earlierAnswer, leftNotice, personRefused } from './services/leftOut';
import { SheetExpiry } from './services/sheetExpiry';
import { takeLabelsForSheet } from './services/labelsOnSpend';
import {
  NO_PAYEES_REFUSAL,
  outputsHash,
  recipientsForSheet,
  releaseSpendRuns,
  spendApprovalMatches,
} from './services/spendRecipients';
import { hostKey, permissionSite } from './services/permissionSite';
import type { AccentId } from './mobile/theme/accents';
import { revokeOriginatorInAccounts } from './services/accountPermissionStore';
import { routeBchatUrl } from './services/bchatOrigin';
import { createMasterBackupGate } from './services/masterBackupGate';
import {
  allAskers,
  AskingTabs,
  endsWithPage,
  mayShow,
  panelFor,
  pageOrigin,
  panelSurface,
  promptKey,
  surfaceOf,
  type Asker,
  type PlacedPrompt,
  type Surface,
} from './services/promptPlace';
import { couldAsk } from './services/lineCalls';
import { allowedPrompt, PAGE_GONE_SAID_MS, PAGE_THERE_ACTION, pageThere } from './services/pageThere';
import { SHEET_THERE_ACTION, SheetPage } from './services/sheetPage';
import { WalletPages } from './services/walletPages';
import { WalletToggle } from './services/walletToggle';
import { ConnectedSites, isConnectedNow, isIdentityGrant } from './services/connectedSites';
import { isFullscreenWindow, openPromptWindowId, promptForNewPanel } from './services/panelPrompt';
import { SHEET_TAMPERED_ACTION, tamperedSheetTab } from './services/inPageTamper';
import { isSessionExpired } from './utils/lockTimeout';
import { originatorForOrigin } from './services/originKey';
import {
  FramePairs,
  FramedContext,
  framePolicy,
  frameSignInRefusal,
  FRAMED_SIGN_IN_REFUSAL,
  isFamilyPair,
  isTopPageOnly,
  needsPairApproval,
  pairKey,
} from './services/frameAccess';
import { PAIR_MIRROR_KEY, isPairedOriginator, pairedGrantAllowed, setPairMirror, takePendingFor } from './services/pairedPromptGuard';
import {
  addGrant,
  isSpendingAuthAction,
  newGrantId,
  outputSats,
  streamProtocolOption,
  withoutStreamOption,
  parseSpendingAuthRequest,
  parseStreamState,
  publicGrant,
  failedStreamSpend,
  reserveStream,
  settleHold,
  revokeGrant,
  revokeGrantsForOriginator,
  SPENDING_AUTH_REQUEST,
  SPENDING_AUTH_REVOKE,
  SPENDING_AUTH_STATUS,
  SPENDING_AUTH_VERSION,
  spentLastHour,
  STREAM_GRANTS_KEY,
  tidy,
  type StreamPass,
  type StreamState,
} from './services/streamGrants';
import type {
  MintPrivatePrompt,
  OutsiderPrompt,
  ProveHoldingsPrompt,
  StreamGrantPrompt,
  SwapPrompt,
  ThemeOfferPrompt,
  TwetchPrompt,
} from './promptProtocol';
import { noteOpened, openAccountId, openedWords } from './services/openedNotice';
import { byHand, setOpenedNotice, setOutsiderAsk } from './services/outsiderWarning';
import { isProveHoldingsAction, runSiteProveHoldings } from './services/proveHoldingsSite';
import {
  BALANCE_READ_BASKET,
  BALANCE_READ_PROTOCOL_NAME,
  BALANCE_REQUEST_PREFIX,
  BALANCE_SUMMARY_ACTION,
  BalanceSummaryMemory,
  isBalanceReadRequestId,
  readBalanceSummary,
  runBalanceSummary,
  type BalanceAnswer,
} from './services/balanceSummary';
import {
  COLLECTIBLES_GRANT_REASON,
  COLLECTIBLES_READ_BASKET,
  COLLECTIBLES_READ_PROTOCOL_NAME,
  COLLECTIBLES_REQUEST_PREFIX,
  COLLECTIBLES_SUMMARY_ACTION,
  CollectiblesSummaryMemory,
  isCollectiblesReadRequestId,
  isCurrentCollectiblesGrant,
  readCollectiblesSummary,
  runCollectiblesSummary,
} from './services/collectiblesSummary';
import {
  COLLECTIBLE_PROOF_BASKET,
  COLLECTIBLE_PROOF_PROTOCOL_NAME,
  COLLECTIBLE_PROOF_REASON,
  COLLECTIBLE_PROOF_REQUEST_PREFIX,
  CollectibleProofMemory,
  PROVE_COLLECTIBLE_ACTION,
  isCollectibleProofRequestId,
  runCollectibleProof,
} from './services/collectibleProof';
import {
  GET_MAIL_ACTION,
  MAIL_READ_BASKET,
  MAIL_READ_PROTOCOL_NAME,
  MAIL_READ_REASON,
  MAIL_READ_REQUEST_PREFIX,
  MailReadMemory,
  isMailReadRequestId,
  runMailRead,
} from './services/mailRead';
import {
  CONTACTS_READ_BASKET,
  CONTACTS_READ_PROTOCOL_NAME,
  CONTACTS_READ_REASON,
  CONTACTS_READ_REQUEST_PREFIX,
  CONTACT_SAVE_PROTOCOL_NAME,
  CONTACT_SAVE_REQUEST_PREFIX,
  ContactsReadMemory,
  GET_CONTACTS_ACTION,
  NameChecks,
  SAVE_CONTACT_ACTION,
  SaveLimit,
  isContactsAction,
  isContactsReadRequestId,
  runContactSave,
  runContactsRead,
  type ContactSaveSheet,
} from './services/contactsRead';
import { WalletClosedError } from './services/siteRead';
import {
  CALL_APPS_ACTIONS,
  CALL_APPS_END,
  CALL_APPS_END_HERE,
  CALL_APPS_HANG_UP,
  CALL_APPS_LIST,
  CALL_APPS_PATH,
  CALL_APPS_RUNNING,
  CALL_APP_SIGN_KEY_ID,
  CALL_APP_SIGN_PROTOCOL,
  CALL_SESSION_BASKET,
  CALL_SESSION_PROTOCOL_NAME,
  CALL_SESSION_REASON,
  CALL_SESSION_REQUEST_PREFIX,
  CallSessionMemory,
  CallSessions,
  GET_CALL_SESSION_ACTION,
  callAppRows,
  isCallSessionAction,
  isCallSessionRequestId,
  randomHex,
  runCallSession,
  thisDeviceName,
  type CallAppRow,
} from './services/callSession';
import {
  CONNECT_REFUSED,
  CONNECT_WITH_ACTION,
  isConnectWithAction,
  mayAskFor,
  keyForConnect,
  runConnectWith,
  SiteSignal,
  type ConnectExtra,
  type ConnectLine,
} from './services/connectWith';
import { CALL_NAMES_KEY, callNameIn } from './services/callName';
import { resolveCallee } from './mobile/calls/peer';
import { myKey, openMail, peekMail, stampClaim } from './mobile/bmail/client';
import { readBlockedMirror } from './mobile/bmail/store';
import {
  ORDINALS_BASKET,
  OrdinalsBasketMemory,
  isOrdinalsBasketRead,
  readOrdinalsBasket,
  runOrdinalsBasketRead,
} from './services/ordinalsBasketRead';
import { heldBsv21BalancesWithout } from './mobile/airdrops/heldBalances';
import { readNftHoldMirror, readQuarantineMirror } from './mobile/airdrops/inbox';
import { walletTxStates } from './mobile/media/unbroadcast';
import { cachedMeta, resolveMeta } from './mobile/media/resolveMeta';
import { proveHoldings } from './mobile/chat/holdings';
import { BchatClient, defaultHttp } from './mobile/chat/api';
import { walletSigner } from './mobile/chat/signer';
import { makeSwapQuote } from './services/swapQuote';
import { isSwapAction, runSiteSwap } from './services/swapSite';
import { isThemeOfferAction, runThemeOffer } from './services/themeOfferSite';
import {
  chromeOpenWalletDeps,
  isOpenWalletAction,
  isWalletWindowUrl,
  OPEN_WALLET_PAGE,
  OpenWalletLimiter,
  runOpenWallet,
  walletWindowUrl,
  type OpenWalletChrome,
} from './services/openWalletSite';
import { showWalletFor, watchAppTabs, type AppIconChrome } from './services/appIcon';
import { EMPTY_MEMORY, type OfferMemory, type ThemeOfferResult } from './mobile/theme/themeOffer';
import {
  WITHDRAW_FEE_UNCONFIRMED,
  withdrawFee,
  withdrawSwap,
  type SwapRecord,
  type SwapReservation,
} from './mobile/p2p/swap/swapActions';
import { PRIVATE_OFFER_HELD, PRIVATE_OFFER_WITHDRAW, confirmedWithdrawFee } from './services/swapAction';
import { isTwetchAction, routeTwetchMessage } from './services/twetchSite';
import { loginSitesPatch, twetchStoreFor } from './mobile/twetch/twetchLink';
import type { TwetchAsk, TwetchRead, TwetchWallet } from './mobile/twetch/twetchCalls';
import {
  forgetSiteSequences,
  isMintPrivateAction,
  runSiteMintPrivate,
  type Kv as MintKv,
} from './services/mintPrivateSite';
import { createContext, listOrdinals, type OneSatContext } from '@1sat/actions';
import { everyOutput } from './services/everyOutput';
import { ALLOWANCES_ENABLED } from './services/allowanceFlag';
import { APP_NAME, ENVELOPES_ENABLED, PRIVATE_OFFERS_ENABLED } from './mobile/storeBuild';
import {
  DEFAULT_ENVELOPE_USD,
  ENVELOPE_PRESETS_USD,
  isMicropaymentSite,
  markMicropayments,
  closeEnvelopeInAccounts,
} from './services/envelopes';
import { rejectStillPending } from './services/everyStep';
import {
  ADDRESS_RESYNC_ALARM,
  ADDRESS_RESYNC_PERIOD_MINUTES,
  pageHidden,
  refreshShouldSync,
  shouldResync,
} from './services/addressResync';
import { arrivingSats } from './services/receiveGuard';
import { abortTargetKnownOnChain, recoverySummary } from './services/recoverFailed';
import { timedStep, txidRecoverySummary } from './services/recoverByTxid';
import { storeFingerprint } from './services/lockScanStore';
import { searchForChange, verdict } from './services/changeSearch';
import { changeSearchStore } from './services/changeSearchStore';
import { checkedLately, lastChecked } from './services/spendingHold';
import { phoneOnBattery } from './services/onBattery';
import { keepOnlyIds, seedChangeSummary, wocChainLookups } from './services/seedChange';
import { seedChangeKV } from './services/seedChangeWiring';
import { recoverOnDevice } from './services/recoverOnDevice';
import { foundHeadline, restoredLine, scanNote, type ScanReport } from './services/findMissingCoins';
import { collectPaymailInbox, paymailRestoreSummary } from './mobile/names/paymail';
import { setBackgroundPaymailCollector } from './mobile/names/paymailArrive';
import {
  actionsOnDevice,
  isEmpty,
  outpointsOnDevice,
  summarizeActive,
  switchChecked,
  switchToLocalVerified,
  type SwitchDeps,
  verifiedSwitchRunning,
} from './services/restoreFromRemote';
import { asRestore, restoreRunning } from './services/fullPass';
import {
  PREVIEW_CALL_MS,
  BACKUP_READ_TRIES,
  PREVIEW_PAGE,
  boundCopyRequests,
  boundRemoteCalls,
  clearRestoreView,
  getRestoreView,
  noteRestoreProgress,
  setRestoreView,
  withTimeout,
} from './services/restoreProgress';
import { isUncheckedPage } from './services/inboundSync';
import {
  SEND_WAIT_MS,
  buildsTransaction,
  ensureLocalStore,
  joinOrStartMove,
  paymentHold,
  moveProgressTracker,
  retryMoveAnswer,
  type EnsureLocalResult,
} from './services/localFirst';
import {
  recordMoveOutcome,
  reportMoveFailure,
  sameAccountStillOpen,
  type MoveReportStore,
} from './services/moveFailureReport';
import { reportFromWallet } from './services/reportSink';
import {
  SNAPSHOT_SEND_WAIT,
  addRemoteRefusal,
  isOurServer,
  normalizeStoreConfig,
  spendableFirstOn,
  withSnapshotRemote,
} from './services/spendableFirst';
import { ourBackupAttempt, ourBackupRetryTimer } from './services/spendableFirstWiring';
import { ourServerControls, signOutStores } from './services/ourServerControls';
import { markMayBeOut } from './services/refusalRecheck';
import {
  fundingTimeoutError,
  SingleFlight,
  STEP_TIMEOUT_MS,
  walletWithDeadline,
  withStepTimeout,
  walletNotReadyError,
} from './services/preApprovalTimeout';
import { setupHost, waitForWalletSetup, walletSetupClosedError } from './services/walletSetupWait';
import { insufficientFundsMessage, isInsufficientFunds, prepareFunding, type FundingSnapshot } from './services/fundingPrep';
import { mirrorToMiner } from './mobile/minerMirror';
import {
  panelUnlockMessages,
  pendingSheetsFor,
  sheetQueueFullReason,
  shouldPushPrompt,
  type ShownPrompt,
} from './services/promptQueue';
import {
  blockGateOriginator,
  blockUnknownError,
  isBlockKey,
  proveGrantKey as proveGrantKeyFor,
  readSiteBlock,
  revokeGrantByToken,
  revokeGrantsKeepingBlock,
  revokeSiteGrants,
  sameSite,
  siteHoldsGrant,
  siteKey,
  withoutSite,
} from './services/siteBlockGate';
import { RevokeGenerations, chromeRevokeGenBackend, runSiteRevoke, type RevokeKind } from './services/revokeGeneration';
import { CreateActionDedupe, createActionKey } from './services/createActionDedupe';
import { AccountAsks, accountAskRefusal, accountAskReply, type AccountAsk } from './services/forAccount';
import {
  PROMPT_EXPIRY_MS,
  PromptWatchdog,
  PAGE_GONE_CODE,
  promptBusyError,
  pageGoneError,
  promptExpiredError,
  promptNotShownError,
  rejectManagerRequest,
  withPromptNotShownCode,
  type WatchedPrompt,
} from './services/promptWatchdog';
import { RequestParams, ResponseEventDetail, YoursEventName } from './inject';
import {
  CONNECTION_LOG_KEY,
  recordCall,
  recordPayment,
  recordRevoke,
  requestedSats,
  updateConnectionLog,
} from './mobile/wallet/connectionLog';
import { CWIEventName } from './cwi';
import { describeWalletError } from './brand/walletError';
import type { NotSentProof } from './services/notSent';
import { answerOf, ApprovedOnce, approvedNotes, isApprovalId, whatItPays } from './services/approvedOnce';
import { RECONNECT_DENIED_MESSAGE, UNLOCK_DISMISSED_MESSAGE, USER_DENIED_CODE, USER_DENIED_FIELDS, isUserDenied, userDeniedError, withDenialCode } from './services/userDenied';
import {
  internalRefusal,
  pairingEndedError,
  leftUntickedError,
  promptStaleError,
  sealApprovalEndedError,
  sealNotCoveredError,
  sheetBuildRefusal,
  SITE_BLOCKED_CODE,
  siteBlockedError,
  withRefusalCode,
} from './services/refusalCodes';
import { HANDOFF_ENABLED } from './mobile/passkey/extHandoff';
import { HANDOFF_ALARM, handleExternalHandoff, sweepExpiredHandoff } from './mobile/passkey/extHandoffStore';
import { isInvalidTxReview, resyncMessage, resyncSpent, type HealReport } from './services/invalidSendHeal';
import { createExcludingUnprovable } from './services/unprovableCoinRetry';
import { siteActionError } from './services/siteActionError';
import { noteStoppedSite } from './services/stoppedSites';
import { ORIGIN_CODE, REPEAT_PAYMENT_CODE, SEND_QUEUED_CODE } from './services/failureClass';
import {
  errorCode,
  errorText,
  payFailure,
  siteFailure,
  withFailureFields,
  type FailurePhase,
} from './services/siteError';
import { retryEligible } from './services/spentRetry';
import {
  chainKnowsTx,
  healRefusedInputs,
  sendFailureText,
  sendWithChecks,
  type SendChecksContext,
} from './services/ownSend';
import {
  createWithStorageFailover,
  failoverEligible,
  maybeSentAfterProcess,
  processActionStarts,
} from './services/storageFailover';
import { isTruthyRequiredError } from './services/nullTxidRepair';

/** Set once the message handlers are built (switchActiveStorage below); used by the createAction failover. */
let switchActiveStorageRef: ((ctx: AccountContext, target: 'local' | string) => Promise<StorageConfig>) | undefined;
import {
  AUTO_RESYNC_DELAY_MS,
  AUTO_RESYNC_LIGHT_GAP_MS,
  OWN_PENDING_STATUSES,
  readAutoResyncCoins,
  runAutoResyncIfDue,
  type AutoResyncDeps,
  type AutoResyncReader,
  type WocAnswer,
} from './services/autoCoinResync';
import {
  SELF_CHECK_EVENT,
  createSelfCheckRunner,
  readSelfCheck,
  type SelfCheckRead,
  type SelfCheckResult,
} from './services/selfCheck';
import {
  HEAL_EVENT,
  healChanged,
  healKey,
  runWalletHeal,
  type HealAmount,
  type HealRunOptions,
  type HealState,
  type WalletHealResult,
} from './services/walletHeal';
import { recoveryChangedCoins } from './services/recoveryChanged';
import { cleanCommit, manifestVersion } from './utils/versionLabel';
import { withCoinResyncLock } from './services/coinResyncLock';
import { payTimer } from './services/payTiming';
import { aboutToPay } from './services/aboutToPay';
import { ownPayments } from './services/ownPayments';
import type {
  ListOutputsArgs,
  RelinquishOutputArgs,
  ListActionsArgs,
  GetPublicKeyArgs,
  GetHeaderArgs,
  CreateHmacArgs,
  CreateSignatureArgs,
  VerifySignatureArgs,
  VerifyHmacArgs,
  CreateActionArgs,
  SignActionArgs,
  AbortActionArgs,
  InternalizeActionArgs,
  WalletEncryptArgs,
  WalletDecryptArgs,
  RevealCounterpartyKeyLinkageArgs,
  RevealSpecificKeyLinkageArgs,
  AcquireCertificateArgs,
  ListCertificatesArgs,
  ProveCertificateArgs,
  RelinquishCertificateArgs,
  DiscoverByIdentityKeyArgs,
  DiscoverByAttributesArgs,
  WalletInterface,
} from '@bsv/sdk';
import type {
  PermissionRequest,
  GroupedPermissionRequest,
  GroupedPermissions,
  CounterpartyPermissionRequest,
  CounterpartyPermissions,
} from '@bsv/wallet-toolbox-client';
import type { LocalWalletPermissionsManager } from '@1sat/wallet-browser';
import { isCoinRefusal } from './services/moduleSignatures';
import { revokeOnChainGrantsFor } from './services/onChainGrants';
import { endListAccess, revokeLater } from './services/revokeLater';
import { deriveDepositAddresses } from '@1sat/actions';
import { removeWindow } from './utils/chromeHelpers';
import { promptCloseTarget } from './utils/promptCloseTarget';
import { Account, ChromeStorageObject, StorageConfig } from './services/types/chromeStorage.types';
import { ChromeStorageService } from './services/ChromeStorage.service';
import {
  denyAllOneSatPrompts,
  denyOneSatPrompt,
  pendingOneSatPromptIDs,
  denyOneSatPromptsFor,
  getPendingOneSatPrompt,
  handleOneSatPermissionResponse,
  initOneSatPromptBridge,
} from './services/oneSatPrompt';
import type { PromptKind, UsbCheckRequest } from './promptProtocol';
import {
  allowanceGranted,
  allowanceSats,
  DEFAULT_ALLOWANCE_USD,
  hasLastingAnswer,
  PermissionBundler,
  TRUST_SITE_BASKET,
  BLOCK_SITE_BASKET,
  blockActive,
  trustCovers,
  trustedBasketsFrom,
  sheetCanTrust,
  POST_BASKET,
  POST_REASONS,
  POST_PROTOCOL,
  postPackCompanions,
  isIdentityKeyRequest,
  type BundleRequest,
} from './services/permissionBundle';
import {
  buildSeed,
  choiceFor,
  forgetChoice,
  grantedBefore,
  identitySite,
  identityStatus,
  parseSeed,
  SITE_IDENTITY_CHOICES_KEY,
  SITE_IDENTITY_SEED_KEY,
  withChoice,
  type IdentityChoice,
  type IdentityStatus,
  type SiteIdentitySeed,
} from './services/siteIdentity';
import { siteKeyRefusal } from './services/siteKeys';
import { normalizeOriginator } from '@1sat/wallet';
import { withDefaultExpiry } from './services/grantExpiry';
import { markPayeeMismatch, parsePayees, payeesAllowed } from './services/allowanceGuard';
import { accountChangedReply, isAccountChanged, PagePayments } from './services/pageAccount';
import { ADMIN_ORIGINATOR, initWallet, lastCloseSteps, openAccountStorageForBackup, type AccountContext } from './initWallet';
import { isExtensionSender, reservedOriginatorRefusal } from './services/adminOriginator';
import { answerFeedAuthorRelay, FEED_AUTHOR_RELAY_ACTION } from './services/feedAuthorRelay';
import { ROOM_PLAYING_ACTION, ROOM_QUERY_ACTION, ROOM_TAB_ACTION, parseRoomPlaying, roomTabOrigin } from './mobile/chat/gameRoomLive';
import { isReservedBasket, RESERVED_BASKET_REFUSAL, revokeBasketGrantsForOriginator } from './services/reservedBaskets';
import {
  isReservedLabelProtocol,
  reservedLabelRefusal,
  RESERVED_LABEL_REFUSAL,
  withoutReservedLabels,
} from './services/reservedLabels';
import { otherSitesAt, serviceKeyOf } from './services/servicePeers';
import { claimedApp, pinnedProtocol, pinnedProtocolRefusal, PINNED_PROTOCOLS_VERSION, versionWithPins } from './services/pinnedProtocols';
import {
  DeferredEncrypts,
  mintIntentFor,
  mintSheetFor,
  ProtocolCalls,
  type MintIntent,
  type MintSheet,
} from './services/pinnedMint';
import { oneUseGrant } from './services/oneShotGrant';
import { isBoundSignCall, signInBindingRefusal } from './services/signInBinding';
import { signInRefused, tellSignInRefused, type SignInRefused } from './services/signInRefused';
import { answerWithoutSheet, type SheetlessRequest } from './services/sheetlessAnswer';
import { isOneUseRequestID } from './services/sharedKeySigning';
import {
  SEAL_PROTOCOL,
  SEAL_REQUEST_PREFIX,
  SealPasses,
  isSealProtocol,
  isSealRequestId,
  readSealSign,
  sealSheetFor,
  type SealSheet,
} from './services/sealPass';
import { oneOpening } from './services/oneOpening';
import { sealFirst } from './services/sealFirst';
import { crossSiteSignRefusal } from './services/crossSiteSignGuard';
import { runSeal, type SealSigner } from './services/sealSign';
import {
  isReservedProtocol,
  refusalCode,
  reservedProtocolRefusal,
  RESERVED_REFUSAL,
  withoutReservedProtocols,
} from './services/reservedProtocols';
import { healIndexFundActions } from './mobile/tokens/indexFundHeal';
import { chainMark, continuesChain, endChain, isAlreadyProcessedAbort, markChainStep, startsChain } from './services/dappChain';
import { actionStatusByTxid, type TxidStatusStorage } from './services/actionStatusByTxid';
import { sealTxSpends, type SealTxSpendsStorage } from './services/sealTxSpends';
import { withDeadline, wocSpentWithin } from './services/coinPreflight';
import { HOSTED_YOURS_IMAGE } from './utils/constants';
import { WalletBackupService } from './backup/WalletBackupService';
import { repairStaleAccounts, usbRekey, type UsbRekeyRequest } from './services/usbRekeyBackground';
import { finishInterruptedReconcile, reconcileStorage } from './services/storageReconcileBackground';
import { RECONCILE_RECORD_KEY, reconcileOutcome, type ReconcileRecord } from './services/storageReconcile';
import { USB_HANDLE_DB_NAME } from './services/UsbKey.service';
import {
  QUEUED_MESSAGE,
  RepeatGuard,
  queuedResult,
  queuedSend,
  repeatRefusal,
  repeatFingerprints,
} from './services/repeatGuard';
import { releasedMessage, releasedTitle } from './services/stuckSends';
import { createSendRetry, SEND_RETRY_ALARM } from './services/sendRetry';
import {
  createActionBytes,
  kickSendWaiting,
  resultIsQueued,
  withBroadcastNow,
  pendingShape,
  shouldDelay,
  signActionBytes,
  withDelayedBroadcast,
} from './services/bigDelayed';
import { CALL_NOTIFICATION_PREFIX, CALL_RING_ALARM, RING_ORIGIN, callNotification, callsRequest, callsToAnnounce, fetchIncoming } from './services/callRinger';
import { openCallsWindow } from './mobile/calls/popout';
import {
  isUsbRecoverySession,
  readUsbLastSeen,
  USB_KEY_ABSENT_MESSAGE,
  USB_SEEN_MAX_AGE_MS,
} from './services/usbPresence';
import {
  closeUsbBackupReader,
  usbBackupChunk,
  usbBackupSettings,
  type UsbBackupChunkRequest,
} from './services/usbBackupBackground';
import { installWocLimiter } from './services/wocLimiter';

// Every WhatsOnChain request from this worker shares one ~3/s limit (services/wocLimiter.ts; review 17, F5). Before
// the wallet's services are built, so the toolbox's own WhatsOnChain client is covered too.
installWocLimiter(globalThis, { localPerSecond: 2 });

let chromeStorageService = new ChromeStorageService();
const isInServiceWorker = self?.document === undefined;

// Account context - null if locked or not initialized
let accountContext: AccountContext | null = null;
/** Our own pages' payments, each for the account its page was opened for (services/pageAccount.ts). */
const pagePayments = new PagePayments(() => {
  if (accountContext) return accountContext.accountId;
  try {
    return chromeStorageService.getCurrentAccountObject().selectedAccount;
  } catch {
    return undefined; // storage not read yet
  }
});
/** Our storage server's rules for store switches, remote picks, Settings › Storage and sign-out. */
const ourControls = ourServerControls({
  flagOn: () => spendableFirstOn(chrome.storage?.local as never),
  kv: { get: (k) => chrome.storage.local.get(k) as Promise<Record<string, unknown>> },
  identityAddress: () => chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress,
  ctx: () => accountContext,
});

/** chrome.storage.local, where the automatic coin check keeps its throttle and cleared list (autoCoinResync.ts). */
const autoResyncKV = {
  get: (k: string) => chrome.storage.local.get(k),
  set: (items: Record<string, unknown>) => chrome.storage.local.set(items),
};

/** WhatsOnChain's spender for an outpoint (confirmed or mempool); null when unspent (404), throws when it can't tell. */
async function wocSpend(outpoint: string): Promise<string | null> {
  const [txid, vout] = outpoint.split('_');
  const r = await fetch(`https://api.whatsonchain.com/v1/bsv/main/tx/${txid}/${vout}/spent`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`woc ${r.status}`);
  const j = (await r.json()) as { txid?: string };
  return typeof j.txid === 'string' ? j.txid : null;
}

/** One WhatsOnChain look-up of the coin check, its wait for a place in the queue included. */
const WOC_CHECK_MS = 10_000;
/** WhatsOnChain's spender and whether that spend is mined; null when unspent (404); throws when it can't tell. */
async function wocSpendStatus(outpoint: string): Promise<WocAnswer> {
  const [txid, vout] = outpoint.split('_');
  // A look-up that never ended would hold up every later coin check.
  return withDeadline(async (signal) => {
    const r = await fetch(`https://api.whatsonchain.com/v1/bsv/main/tx/${txid}/${vout}/spent`, { signal });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`woc ${r.status}`);
    const j = (await r.json()) as { txid?: string; status?: string };
    if (typeof j.txid !== 'string') throw new Error('woc: no spender');
    return { txid: j.txid, confirmed: j.status === 'confirmed' };
  }, WOC_CHECK_MS);
}


/** The account's chain; WhatsOnChain lookups here are mainnet only. */
const ctxChain = (ctx: AccountContext): string =>
  (ctx.syncContext as unknown as { chain?: string }).chain ??
  (ctx.syncContext.services as unknown as { chain?: string }).chain ??
  'main';

/** invalidSendHeal against this account's storage, the 1sat spend index, then WhatsOnChain. Never throws. */
const NOTHING_SET_ASIDE = { count: 0, restore: async () => {} };
/**
 * Set aside (spendable=false) this account's spendable change outputs of one transaction, for one retry; restore puts
 * back exactly those (services/unprovableCoinRetry.ts). Called after createAction failed, so no storage lock is held.
 */
async function setAsideChangeOf(ctx: AccountContext, txid: string): Promise<{ count: number; restore: () => Promise<void> }> {
  const { account } = chromeStorageService.getCurrentAccountObject();
  const identityKey = account?.pubKeys?.identityPubKey || '';
  if (!identityKey) return NOTHING_SET_ASIDE;
  const ids = await ctx.storage.runAsStorageProvider(async (sp) => {
    const user = (await sp.findUsers({ partial: { identityKey } }))[0];
    if (!user) return [] as number[];
    const out: number[] = [];
    for (const o of await sp.findOutputs({ partial: { userId: user.userId, txid, spendable: true, change: true } }))
      if (await sp.updateOutput(o.outputId, { spendable: false })) out.push(o.outputId);
    return out;
  });
  return {
    count: ids.length,
    restore: async () => {
      if (!ids.length) return;
      await ctx.storage.runAsStorageProvider(async (sp) => {
        for (const id of ids) await sp.updateOutput(id, { spendable: true });
      });
    },
  };
}
/** This account's storage and services for the send checks (services/ownSend.ts); null while not ready. */
const sendChecksContext = (ctx: AccountContext | null): SendChecksContext | null =>
  ctx
    ? {
        storage: ctx.storage,
        services: ctx.syncContext.services,
        identityKey: chromeStorageService.getCurrentAccountObject().account?.pubKeys?.identityPubKey || '',
        mainnet: ctxChain(ctx) === 'main',
        kv: autoResyncKV,
        log: (m, d) => console.warn(m, d ?? ''),
      }
    : null;
/**
 * After a refusal (invalidTx or doubleSpend): clear the inputs the chain proves spent, recorded for undo. A coin the
 * toolbox already set unspendable counts as cleared (ownSend.ts healRefusedInputs isSpendable; sign-and-seal 5cd462ce).
 */
const healRejectedInputs = (ctx: AccountContext, error: unknown): Promise<HealReport | null> =>
  healRefusedInputs(sendChecksContext(ctx), error);
/**
 * Clear every coin storage lists as spendable that the chain proves was spent (resyncSpent, fail closed: only coins
 * with a named spending txid). Owner's iPhone, 19 Oct 2026: ~$51 of coins spent from another device holding the same
 * seed still showed as balance; the toolbox's sync only adds outputs and never re-checks ones it holds, so they were
 * found one failed send at a time. Returns null when storage/services aren't ready. Never throws.
 */
async function resyncAccountCoins(
  ctx: AccountContext,
  identityKey: string,
  onStep?: (step: string) => void,
): Promise<HealReport | null> {
  const txo = (ctx.syncContext.services as unknown as { txo?: { getSpend: (o: string) => Promise<string | null> } }).txo;
  if (!identityKey || !txo) return null;
  try {
    const outpoints = await ctx.storage.runAsStorageProvider(async (sp) => {
      const user = (await sp.findUsers({ partial: { identityKey } }))[0];
      if (!user) return [] as string[];
      return (await sp.findOutputs({ partial: { userId: user.userId, spendable: true } }))
        .filter((o) => !!o.txid)
        .map((o) => `${o.txid}_${o.vout}`);
    });
    onStep?.(`Checking ${outpoints.length} coins…`);
    return await resyncSpent(outpoints, (o) => txo.getSpend(o), markSpentStore(ctx, identityKey), {
      fallback: ctxChain(ctx) === 'main' ? wocSpend : undefined,
      onProgress: (done) => onStep?.(`Checked ${done} of ${outpoints.length} coins…`),
    });
  } catch (err) {
    console.error('[resyncCoins] failed:', err);
    return null;
  }
}

/** HealStore over this account's storage: spendable → false for one outpoint. */
const markSpentStore = (ctx: AccountContext, identityKey: string) => ({
  markSpent: (txid: string, vout: number) =>
    ctx.storage.runAsStorageProvider(async (sp) => {
      const user = (await sp.findUsers({ partial: { identityKey } }))[0];
      if (!user) return 0;
      let n = 0;
      for (const o of await sp.findOutputs({ partial: { userId: user.userId, txid, vout, spendable: true } }))
        n += await sp.updateOutput(o.outputId, { spendable: false });
      return n;
    }),
});

const AUTO_COIN_RESYNC_ALARM = 'auto-coin-resync';

/** Unfinished actions: their txids are not "spenders", and the coins they hold are not checked. */
const PENDING_STATUSES = OWN_PENDING_STATUSES;

/** WhatsOnChain's word on many coins at once, for those the 1Sat index can't answer for; the rest are left out. */
const wocSpentMany = async (outpoints: string[]): Promise<Map<string, 'spent' | 'unspent'>> => {
  const look = wocChainLookups().look;
  const out = new Map<string, 'spent' | 'unspent'>();
  for (let i = 0; i < outpoints.length; i += 20)
    for (const [op, s] of await look(outpoints.slice(i, i + 20).map((o) => o.replace('_', '.'))))
      if (s.state === 'spent' || s.state === 'unspent') out.set(op.replace('.', '_'), s.state);
  return out;
};
/** Inputs for autoCoinResync from this account's storage: default-basket coins, pending actions. */
async function autoResyncDeps(
  ctx: AccountContext,
  identityKey: string,
  cleared: Record<string, string>,
  onRead?: (read: SelfCheckRead) => void,
): Promise<AutoResyncDeps | null> {
  const txo = (
    ctx.syncContext.services as unknown as {
      txo?: { getSpends: (o: string[]) => Promise<(string | null | undefined)[]> };
    }
  ).txo;
  if (!identityKey || !txo?.getSpends) return null;
  // The device's own store must be active: with a remote (1Sat) store active, as on web before the switch to this
  // device, there is no StorageProvider to repair ("WalletStorageProvider does not support StorageProvider", web,
  // 19 Oct 2026). Skip (not due-stamped), the next unlock tries again.
  if (!ctx.storage.isActiveStorageProvider()) return null;
  const read = await readAutoResyncCoins(
    {
      runAsReader: (f) => ctx.storage.runAsReader((r) => f(r as unknown as AutoResyncReader)),
      isActiveStorageProvider: () => ctx.storage.isActiveStorageProvider(),
    },
    identityKey,
    [...PENDING_STATUSES],
  );
  if (!read) return null;
  onRead?.(read);
  const { userId } = read;
  const setSpendable = (outpoint: string, spendable: boolean, spender?: string) =>
    ctx.storage.runAsStorageProvider(async (sp) => {
      const [txid, vout] = outpoint.split('_');
      const spentBy = spender ? (await sp.findTransactions({ partial: { userId, txid: spender }, noRawTx: true }))[0] : undefined;
      let n = 0;
      for (const o of await sp.findOutputs({ partial: { userId, txid, vout: Number(vout), spendable: !spendable }, noScript: true }))
        n += await sp.updateOutput(o.outputId, { spendable, spentBy: spendable ? undefined : spentBy?.transactionId });
      return n;
    });
  return {
    coins: read.coins,
    // The biggest coins are checked on WhatsOnChain even when the index says unspent (autoCoinResync.ts bigCoins);
    // paced by the worker-wide WhatsOnChain limiter (services/wocLimiter.ts).
    sats: read.sats,
    cleared,
    ownPendingTxids: read.ownPendingTxids,
    ownPendingInputs: read.ownPendingInputs,
    getSpends: (b) => txo.getSpends(b),
    woc: ctxChain(ctx) === 'main' ? wocSpendStatus : undefined,
    many: ctxChain(ctx) === 'main' ? wocSpentMany : undefined,
    markSpent: (o, by) => setSpendable(o, false, by),
    markUnspent: (o) => setSpendable(o, true),
    // A coin set aside for a parent the network couldn't find comes back once that parent is seen (17d M1).
    txSeen: (txid) => chainKnowsTx(sendChecksContext(ctx), txid),
  };
}
// Set while wallet is reinitializing (e.g. account switch) to prevent
// ensureWallet from launching a popup during the transition.
let reinitPromise: Promise<WalletInterface | null> | null = null;
// Tracks active extension popup connections via chrome.runtime.onConnect.
// When the browser-action popup opens, it connects with name 'extension-popup'.
// When it closes, the port disconnects automatically. No timers needed.
const activePopupPorts = new Set<chrome.runtime.Port>();
/** The same pages, with their window: for a site's button that closes the wallet again (services/walletToggle.ts). */
const walletPages = new WalletPages<chrome.runtime.Port>();
const walletToggle = new WalletToggle(walletPages);
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'extension-popup') {
    activePopupPorts.add(port);
    // Only a side panel has no tab: the wallet's own window and a wallet tab also connect here, and a prompt drawn
    // there was behind the browser, unseen (PR 766).
    const isPanel = !port.sender?.tab && hasSidePanel();
    // A panel that just (re)connected gets what belongs to it, at once: the prompt we opened it for, else the oldest
    // queued one from its browser window. It announces PANEL_READY, with its window, once its listener is attached
    // (App.tsx keepPanelPort). Never waits on a click in the page.
    port.onMessage.addListener((m: unknown) => {
      if (walletPages.answered(m) || (m as { action?: string })?.action !== 'PANEL_READY') return;
      const { windowId, born } = m as { windowId?: unknown; born?: unknown };
      if (typeof windowId === 'number')
        walletPages.add(port, { windowId, panel: isPanel, born: typeof born === 'number' ? born : 0 });
      if (isPanel && typeof windowId === 'number') {
        panelWindows.set(port, windowId);
        const on = panelSurface(windowId);
        const opened = panelPromptOnConnect?.on === on ? panelPromptOnConnect : undefined;
        if (opened) panelPromptOnConnect = undefined;
        const p = promptForNewPanel(opened && isPromptPending(opened) ? opened : undefined, getNextPendingPrompt(on));
        if (p) showInPanel(on, p as { kind: PromptKind; requestID?: string });
        else if (unlockWaitsIn(on)) postToPanel(on, ...panelUnlockMessages());
      }
      void pushSiteTheme(true);
    });
    // A panel opening while a themed site is active wears its theme straight away.
    setTimeout(() => void pushSiteTheme(true), 300);
    port.onDisconnect.addListener(() => {
      activePopupPorts.delete(port);
      walletPages.remove(port);
      const windowId = panelWindows.get(port);
      panelWindows.delete(port);
      if (windowId === undefined || [...panelWindows.values()].includes(windowId)) return;
      // The person closed the panel: what was in it is refused, and nothing else (another window's, an app's).
      const on = panelSurface(windowId);
      const had = [...placed].some(([, at]) => at === on);
      shownOn.delete(on);
      if (!had) return;
      // A site's button was closing it and one came in at that moment: it is asked somewhere else, not refused.
      if (walletToggle.leaving(windowId)) showAgain((q) => placed.get(promptKey(q)) === on);
      else denyPrompts((q) => placed.get(promptKey(q)) === on);
    });
  }
});

/**
 * Instant receive (services/receiveWatch.ts): the wallet's pages say when they are in front (APP_FOREGROUND, repeated
 * every 30 s while visible) and when they are not (APP_BACKGROUND), next to COIN_CHECK_DUE (App.tsx). The extension's
 * service worker has no document to ask. Kept here too, for a wallet context that opens after the page said so.
 */
let appFrontUntil = 0;
const APP_FRONT_LEASE_MS = 75_000;
const appInFront = () => appFrontUntil > Date.now() && pageHidden() !== true;
const setAppFront = (on: boolean) => {
  appFrontUntil = on ? Date.now() + APP_FRONT_LEASE_MS : 0;
  accountContext?.receiveWatch.foreground(on && pageHidden() !== true);
};

/**
 * Send a balance update notification to the popup.
 * Uses the SYNC_STATUS_UPDATE event which useSyncTracker listens for.
 */
const notifyBalanceUpdate = () => {
  chrome.runtime
    .sendMessage({
      action: YoursEventName.SYNC_STATUS_UPDATE,
      data: { status: 'complete' },
    })
    .catch(() => {
      // Ignore errors if popup is not open
    });
};

// Drop live context immediately; destroy in background (never block lock on hung close).
/**
 * Bumped on every lock/drop. An initialisation that started before a lock
 * must not publish its wallet afterwards: `runInitializeWallet` compares the
 * generation it started under with the current one before assigning.
 */
let lockGeneration = 0;

/** The sessions our phone app has to call as the person (services/callSession.ts), kept over a restart of the worker. */
const CALL_SESSIONS_KEY = 'bwxCallSessions';
const callSessions = new CallSessions({
  load: async () => (await chrome.storage.local.get(CALL_SESSIONS_KEY))[CALL_SESSIONS_KEY],
  save: (all) => chrome.storage.local.set({ [CALL_SESSIONS_KEY]: all }),
  post: async (path, body) => {
    const r = await fetch(await routeBchatUrl(`${RING_ORIGIN}${path}`), {
      method: 'POST',
      headers: { 'content-type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CALLS_WAIT_MS),
    });
    return { status: r.status, data: await r.json().catch(() => null) };
  },
});

/** Drops the live context at once and returns its close, for the one caller that waits on it (close for reload). */
const dropWalletContextAndClose = (reason: string): Promise<void> => {
  lockGeneration++;
  void closeUsbBackupReader();
  const ctx = accountContext;
  accountContext = null;
  // Running site actions stop holding their sites (services/spendRecipients.ts); none of them is ever shown again.
  releaseSpendRuns();
  sealFirst.clear();
  // An app's page may not call as an account that is no longer open. A call that is on goes on (services/callSession.ts).
  void callSessions.end((s) => !s.ending, reason === 'switchAccount' ? 'switched' : 'locked');
  if (!ctx) return Promise.resolve();
  console.log(`[background] dropWalletContext (${reason}): gone immediately`);
  return ctx.close().catch((err) => console.error(`[background] close after ${reason}:`, err));
};
const dropWalletContext = (reason: string) => {
  void dropWalletContextAndClose(reason);
};

/**
 * Set when the page is about to reload into another account (WALLET_CLOSE_FOR_RELOAD, in-page backgrounds only):
 * nothing may open the wallet again before the reload ends this background (owner's iPhone, 13 Nov 2026: a switch
 * during the first account's boot left a permanent black screen).
 */
let closedForReload = false;

// Initialize wallet on startup (will be null if locked)
/**
 * The initialization currently in flight, whoever started it (startup, unlock,
 * account switch, restore). ensureWallet() waits on it so popup calls that arrive
 * while the wallet is being built are queued instead of failing with
 * "Wallet not available" — which left the first MNEE lookup after an unlock at zero.
 */
let initInFlight: Promise<WalletInterface | null> | null = null;

/** The stuck-send review, with a notification for any send it released (services/stuckSends.ts). */
const reviewQueuedSends = async (ctx: AccountContext) => {
  const r = await ctx.releaseStuckSends();
  if (r.queued || r.error) console.log('[background] queued-send review:', r);
  if (r.released.length)
    chrome.notifications?.create(`bwx-released-${Date.now()}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: releasedTitle(r.released),
      message: releasedMessage(r.released),
    });
  return r;
};

/** Retries queued sends every few minutes while any exist (services/sendRetry.ts). */
const sendRetry = createSendRetry({
  sendWaiting: async () => (accountContext ? await accountContext.sendWaitingNow() : ''),
  review: async () => (accountContext ? await reviewQueuedSends(accountContext) : { queued: 1, error: 'wallet closed' }),
  alarms: chrome.alarms,
});
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== SEND_RETRY_ALARM) return;
  if (!accountContext) {
    // Worker woke for the alarm: open the wallet if it is unlocked; a locked wallet keeps the alarm for later.
    const ok = await ensureWallet(true).then(
      () => true,
      () => false,
    );
    if (!ok || !accountContext) return;
  }
  await sendRetry.tick();
});
(globalThis as { document?: Document }).document?.addEventListener('visibilitychange', () => {
  if (pageHidden() === false && sendRetry.armed() && accountContext) void sendRetry.tick();
});

const initializeWallet = (): Promise<WalletInterface | null> => {
  const run = runInitializeWallet();
  initInFlight = run;
  return run.finally(() => {
    if (initInFlight === run) initInFlight = null;
  });
};

/** Set by the service-worker block so the pending import can stream progress to a restore window. */
let restoreProgressFn: ((message: string) => void) | undefined;
/**
 * Holds the address/message syncs and the storage switch back while a site waits for its approval sheet, so a
 * cold-woken worker shows the sheet first (services/sheetFirst.ts; cold connect 2.1 s -> 1.0 s, 28 Oct 2026).
 */
const sheetFirst = new SheetFirstGate();
/** In-flight pending-restore imports by identity key, so a second init joins rather than duplicates. */
const pendingImports = new Map<string, Promise<void>>();

const runInitializeWallet = async (): Promise<WalletInterface | null> => {
  console.log('[background] initializeWallet: starting, current accountContext:', !!accountContext);
  if (closedForReload) {
    console.log('[background] initializeWallet: closed for an account-switch reload; not opening');
    return null;
  }
  // Stage timings (owner, 6 Oct 2026: a restore took ~50 s); read them in the service worker console.
  const t0 = Date.now();
  const stage = (name: string) => console.log(`[background] initializeWallet: ${name} at ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (accountContext) {
    dropWalletContext('before-init');
  }
  // USB key security: finish any re-key whose read-back never ran, so no
  // account is left under a previous epoch's key.
  try {
    await repairStaleAccounts(chromeStorageService);
  } catch (err) {
    console.error('[background] repairStaleAccounts failed:', err);
  }

  console.log('[background] initializeWallet: calling initWallet...');
  // Pending restore data for the CURRENT account (Phase 2 of two-phase restore).
  // Each account's data is stored separately — syncFromReader only accepts the
  // authenticated account's identityKey. Other accounts' data stays in IndexedDB
  // until they are switched to and initializeWallet runs again.
  //
  // This runs via `beforeSync`, i.e. before initWallet starts the address and
  // message syncs. The import needs the toolbox's exclusive sync lock, which
  // waits for all reader/writer locks; once the address sync is running it
  // holds those almost continuously and the import never starts, and every
  // wallet read (balance, storage info) then queues behind it.
  const PENDING_IMPORT_MAX_ATTEMPTS = 3;
  const runPendingImport = async (
    storage: import('@1sat/wallet-browser').WalletStorageManager,
    currentIdentityKey: string,
  ) => {
    // A timed-out import keeps running; a later init must join it, not start
    // a second writer for the same account.
    const existing = pendingImports.get(currentIdentityKey);
    if (existing) {
      console.log('[background] initializeWallet: pending import already running for this account; joining it');
      await existing.catch(() => undefined);
      return;
    }
    console.log('[background] initializeWallet: Found pending restore data, importing...');
    // Watchdog: say so every 10 s while the import is in flight, so a hang is visible.
    const started = Date.now();
    const watchdog = setInterval(() => {
      console.warn(`[background] PendingRestore: still importing after ${Math.round((Date.now() - started) / 1000)}s`);
    }, 10_000);
    // Hard cap, generous: the import must never take the wallet down with it.
    // Balance reads queue behind the import anyway (it holds the sync lock),
    // so a short cap only hides the wait; this one exists for a wedged import.
    // On timeout the wallet initialises without it and the parked data stays.
    const IMPORT_TIMEOUT_MS = 10 * 60_000;
    let timedOut = false;
    const importPromise = WalletBackupService.importPendingWalletData(
      storage as unknown as Parameters<typeof WalletBackupService.importPendingWalletData>[0],
      currentIdentityKey,
      (event) => {
        console.log('[background] PendingRestore:', event.message);
        restoreProgressFn?.(event.message);
      },
    ).finally(() => pendingImports.delete(currentIdentityKey));
    pendingImports.set(currentIdentityKey, importPromise);
    try {
      await Promise.race([
        importPromise,
        new Promise<void>((resolve) =>
          setTimeout(() => {
            timedOut = true;
            resolve();
          }, IMPORT_TIMEOUT_MS),
        ),
      ]);
      if (timedOut) {
        console.error(
          `[background] initializeWallet: Pending restore timed out after ${IMPORT_TIMEOUT_MS / 1000}s; continuing without it`,
        );
      } else {
        console.log('[background] initializeWallet: Pending restore complete');
      }
    } catch (error) {
      console.error('[background] initializeWallet: Pending restore failed:', error);
      // The parked chunks may be the whole wallet: keep them for another try
      // (a transient failure, a worker killed mid-import). Give up only after
      // repeated failures so a broken backup cannot stall every unlock.
      // WhatsOnChain unreachable while the backup's rows were being checked (services/inboundSync.ts) is a pause, not
      // a broken backup: it never counts toward giving up, so the parked data is not deleted over an outage (review 16 F5).
      const attempts = isUncheckedPage(error) ? 0 : await WalletBackupService.notePendingRestoreAttempt(currentIdentityKey);
      if (attempts >= PENDING_IMPORT_MAX_ATTEMPTS) {
        console.error(`[background] initializeWallet: giving up on pending restore after ${attempts} attempts`);
        await WalletBackupService.clearAccountPendingRestore(currentIdentityKey);
      }
    } finally {
      clearInterval(watchdog);
    }
  };

  /**
   * Runs before the address sync (see initWallet's beforeSync). With a local
   * active store the parked chunks are the wallet and must land first. With a
   * remote active store the import is a no-op that clears the parked data.
   */
  const importPendingRestore = async ({
    storage,
  }: {
    storage: import('@1sat/wallet-browser').WalletStorageManager;
  }) => {
    const { account: currentAccount } = chromeStorageService.getCurrentAccountObject();
    const currentIdentityKey = currentAccount?.pubKeys?.identityPubKey || '';
    if (!currentIdentityKey) return;
    const hasPending = await WalletBackupService.hasPendingRestore(currentIdentityKey);
    console.log(
      '[background] initializeWallet: hasPendingRestore for',
      currentIdentityKey.slice(0, 8) + '...:',
      hasPending,
    );
    if (!hasPending) return;
    await runPendingImport(storage, currentIdentityKey);
    if (!(await WalletBackupService.hasPendingRestore(currentIdentityKey))) pendingUtxoReview.add(currentIdentityKey);
  };

  /**
   * Once the address sync has finished after a restore, release outputs the
   * chain says were spent since the backup. Runs after the sync, not before:
   * it takes the manager's exclusive locks and does one network lookup per
   * change output.
   */
  const pendingUtxoReview = new Set<string>();
  const reviewRestoredUtxos = async ({ storage }: { storage: import('@1sat/wallet-browser').WalletStorageManager }) => {
    const { account } = chromeStorageService.getCurrentAccountObject();
    const identityKey = account?.pubKeys?.identityPubKey || '';
    if (!identityKey || !pendingUtxoReview.delete(identityKey)) return;
    await WalletBackupService.reviewRestoredUtxos(
      storage as unknown as Parameters<typeof WalletBackupService.reviewRestoredUtxos>[0],
      identityKey,
    );
  };

  const startedUnder = lockGeneration;
  // One decision per open, taken when the wallet is ready (by then the site call that woke the worker has
  // arrived): both the syncs (inside initWallet) and the storage switch below wait for it.
  let heavyWorkGate: Promise<void> | undefined;
  const heavyWorkMayStart = () => (heavyWorkGate ??= sheetFirst.wait());
  // Filled in once initWallet returns; the broadcast callback reads it lazily.
  const mirror: { services?: Parameters<typeof mirrorToMiner>[0] } = {};
  const ctx = await initWallet(chromeStorageService, {
    onTransactionBroadcasted: (txid: string) => {
      console.log('[background] Transaction broadcasted:', txid);
      notifyBalanceUpdate();
      // Also hand it straight to a miner (mobile/minerMirror.ts).
      void mirrorToMiner(mirror.services as Parameters<typeof mirrorToMiner>[0], txid);
    },
    onTransactionProven: (txid: string) => {
      console.log('[background] Transaction proven:', txid);
      notifyBalanceUpdate();
    },
    beforeSync: async (a) => {
      stage('storage ready, before sync');
      await importPendingRestore(a);
    },
    afterSync: async (a) => {
      stage('address sync done');
      await reviewRestoredUtxos(a);
      addressesChecked = startedUnder;
      lookForOlderChange();
    },
    startSyncsAfter: heavyWorkMayStart,
    // No payment builds change on the remote store: this device's store first (services/localFirst.ts, P0 3 Nov 2026).
    ensureLocalStore: () => ensureLocalForPayment(),
    accountAsks: { asks: accountAsks, openKey: () => unlockedIdentityKey() },
    pagePayments,
    // An instant restore's first pages are still coming in: a short wait, never "Retry moving…" (spendableFirst.ts).
    refusal: () => (accountContext?.snapshotLoading() ? SNAPSHOT_SEND_WAIT : moveProgress.message()),
    // The restore's own coin checks: "N of M" on a send refused while the move runs (task 70 review, B2).
    onAdmitReport: (r) => moveProgress.admission(r),
    // One line on the balance card's sync label (a full re-pull over mobile data: services/fullPass.ts).
    notice: (message) => {
      chrome.runtime
        .sendMessage({
          action: YoursEventName.SYNC_STATUS_UPDATE,
          data: { status: 'progress', pending: 0, done: 0, failed: 0, message },
        })
        .catch(() => undefined);
    },
  });
  if (lockGeneration !== startedUnder || !(await chromeStorageService.getPassKey())) {
    // Locked while we were initialising (a restore's detached init can run
    // for minutes). Storage and UI say locked; do not hand out a live wallet.
    console.log('[background] initializeWallet: locked during init; discarding the wallet');
    await ctx.close().catch((err) => console.error('[background] close after late lock:', err));
    return null;
  }
  stage('initWallet done');
  accountContext = ctx;
  // The page said it was in front before this wallet existed: start watching the receive addresses now.
  if (appInFront()) ctx.receiveWatch.foreground(true);
  mirror.services = ctx.syncContext.services as unknown as Parameters<typeof mirrorToMiner>[0];
  console.log('[background] initializeWallet: initWallet returned, accountContext:', !!accountContext);

  if (accountContext) {
    bindPermissionCallbacks(accountContext.wallet);
    console.log('[background] initializeWallet: bound permission callbacks');
    // Abort token-indexing payments that were built but never sent (bounded, never throws).
    void healIndexFundActions(accountContext.baseWallet).then((r) => {
      if (r.aborted.length || r.pending.length || r.errors.length) console.log('[background] indexFund heal:', r);
    });
    // Release a site's inscription chain that broke part-way and still holds change (services/streamHeal.ts).
    // The stranded-stream auto-abort (services/streamHeal.ts) is off (audit, 11 Oct 2026): it ran on every
    // service-worker restart and could abort an action whose transaction had gone out. The toolbox's own
    // no-send expiry releases genuinely abandoned steps.
    // Restore any mined transaction storage holds as failed, so its change counts again ($vexvoid, 11 Oct 2026).
    // Order matters (owner, 14 Oct 2026): both repairs need this device's storage active, so switch first.
    const ctx = accountContext;
    // After the site's sheet is up (services/sheetFirst.ts): the switch holds storage locks the sheet's check needs.
    const localReady = heavyWorkMayStart().then(() =>
      lockGeneration !== startedUnder || accountContext !== ctx ? undefined : preferLocalStorage(ctx),
    );
    storageSwitch = localReady;
    void localReady.finally(() => {
      if (storageSwitch === localReady) storageSwitch = null;
    });
    // Coins spent elsewhere (another device, same seed) stay "spendable" here until checked: check the default and
    // deposit baskets: at least a light run at every unlock (the self-check, services/selfCheck.ts), a full one at
    // most every 30 minutes per account (persisted), fail closed (services/autoCoinResync.ts). Off the unlock path:
    // after this device's store is active, and a while after unlock so the first balance read and the address sync
    // are not queued behind its scan of every coin (owner's big wallet, 19 Oct 2026).
    {
      const gen = lockGeneration;
      void localReady
        .then(() => new Promise((r) => setTimeout(r, AUTO_RESYNC_DELAY_MS)))
        // Locked or switched account since: skip (the timer and the next foreground try again).
        .then(() =>
          lockGeneration !== gen || accountContext !== ctx ? undefined : maybeHeal({ unlock: true }),
        );
    }
    void (async () => {
      await localReady;
      // A backup file's records that waited for this device's own store (WalletBackupService onlyCopy).
      if (lockGeneration === startedUnder && accountContext === ctx && ctx.storage.isActiveStorageProvider())
        await importPendingRestore({ storage: ctx.storage as never }).catch((err: unknown) =>
          console.warn('[background] backup file records not added yet:', err),
        );
      // Paymail receipts whose derivation only the server recorded (restore from seed, 14 Oct 2026). Idempotent.
      await ctx
        .restorePaymails()
        .then((p) => (p.restored || p.errors.length ? console.log('[background] paymail restore:', p) : undefined))
        .catch((err: unknown) => console.warn('[background] paymail restore failed:', err));
      const r = await ctx.recoverFailed();
      if (r.failed || r.error || r.skipped) console.log('[background] failed-action review:', r);
      // bMail postage broadcast by the recipient while our row still says nosend (Bureau retest, 18 Oct 2026).
      await ctx
        .reconcilePostage()
        .then((p) => (p.settled.length || p.errors.length ? console.log('[background] postage reconcile:', p) : undefined))
        .catch((err: unknown) => console.warn('[background] postage reconcile failed:', err));
      // Unbroadcast (nosend) payments past their deadline: released only once the chain shows they never went out
      // (BRC-177, services/unsentExpiry.ts). Rate-limited inside.
      // Never while storage is switching (the detach and abort must land on this device's store).
      await (storageSwitching() ? Promise.resolve(null) : ctx.expireUnsent(false, { storageBusy: storageSwitching }))
        .then((x) => {
          if (!x) return;
          if (!x.released.length && !x.settled.length && !x.lateSeen.length) return;
          console.log('[background] nosend expiry:', x);
          notifyBalanceUpdate();
        })
        .catch((err: unknown) => console.warn('[background] nosend expiry failed:', err));
      // Give up on queued sends that never reached the network, and give the money back (services/stuckSends.ts).
      // Anything still queued keeps the send-retry alarm on (services/sendRetry.ts).
      const q = await reviewQueuedSends(ctx);
      if (q.queued > 0 || q.error) sendRetry.arm();
    })().catch((err: unknown) => console.error('[background] startup storage repairs failed:', err));
  }

  return accountContext?.wallet ?? null;
};

/**
 * bWallet: keep the wallet's main copy on the device, 1Sat storage as the backup (owner, 4 Oct 2026).
 * 1Sat's remote storage caps BEEF depth at 12, so token buys with a deep ancestry fail while it is
 * active ("Maximum BEEF depth exceeded"). On every open, switch a remote-active wallet to local,
 * but only after verifying the device holds everything the remote holds (services/restoreFromRemote.ts;
 * restore incident 14 Oct 2026). Short → stay remote-active and retry next open. Since 3 Nov 2026 this applies to
 * every account, including one that picked remote before: no payment builds change on the remote store
 * (services/localFirst.ts).
 */
/**
 * Wallets whose switch to this device failed in this session (22 Oct 2026: a brand-new wallet's switch broke the
 * toolbox's storage, "not initialized" on every read, and the balance never loaded). They stay on the backup store
 * until the next service-worker start, so a rebuild after the failure can't loop back into the same switch.
 */
const switchFailedThisSession = new Set<string>();
/**
 * Review 4 Nov 2026 (F4): a failed move to this device is retried with backoff (1, 2, 5, 10, 30 minutes), and the user
 * can retry at once ("Retry moving this account to this device": STORAGE_MOVE_TO_DEVICE). Never a silent permanent
 * refusal: payments say why they wait and where the retry is.
 */
const MOVE_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000, 1_800_000];
const moveFailures = new Map<string, { failures: number; nextAt: number; reason?: string }>();
const moveInBackoff = (id: string) => (moveFailures.get(id)?.nextAt ?? 0) > Date.now();
const noteMoveFailed = (id: string, reason?: string) => {
  const failures = (moveFailures.get(id)?.failures ?? 0) + 1;
  const wait = MOVE_BACKOFF_MS[Math.min(failures - 1, MOVE_BACKOFF_MS.length - 1)];
  moveFailures.set(id, { failures, nextAt: Date.now() + wait, reason: reason ?? moveFailures.get(id)?.reason });
};

/**
 * The switch to this device's store while it runs. A master backup closes the live wallet to export each account;
 * doing that mid-switch left the switch working on a closed wallet ("makeAvailable" / "not initialized", reproduced
 * 22 Oct 2026 by making backups during sign-up), so the backup waits for it and a switch never starts during one.
 */
let storageSwitch: Promise<void> | null = null;
/** A switch of this account's storage is under way (read fresh: unsentExpiry's detach and abort wait for it). */
const storageSwitching = (): boolean => storageSwitch !== null;

/** After a failed switch: if the active store no longer answers, rebuild the wallet once (it stays on the backup). */
const recoverAfterFailedSwitch = async (ctx: NonNullable<typeof accountContext>, id: string) => {
  switchFailedThisSession.add(id);
  noteMoveFailed(id);
  const works = await summarizeActive(ctx.baseWallet as never).then(
    () => true,
    () => false,
  );
  if (works || accountContext !== ctx) return;
  console.warn('[background] storage: the store is unusable after a failed switch; reopening the wallet on the backup');
  await initializeWallet().catch((e) => console.error('[background] storage: reopening the wallet failed:', e));
  notifyBalanceUpdate();
};

/**
 * Every open, every account: this device's store is the active one, the remote only the backup (P0, 3 Nov 2026;
 * services/localFirst.ts). An account still on the remote store, whatever its old localFirst flag, gets its device copy
 * verified (or created) and switched to; an already-local account with an empty device store is pulled in.
 */
const settleLocalStore = async (ctx: NonNullable<typeof accountContext>): Promise<EnsureLocalResult> => {
  const { account } = chromeStorageService.getCurrentAccountObject();
  const config = account?.storageConfig as (StorageConfig & { localFirst?: boolean }) | undefined;
  // Instant restore (services/spendableFirst.ts): offered only with its flag on; off, the call below is as before.
  const instant = (await spendableFirstOn(chrome.storage?.local as never))
    ? { spendableFirst: (remoteUrl: string) => ctx.spendableFirst(remoteUrl) }
    : {};
  return ensureLocalStore({
    ...instant,
    account: () => (account ? { id: account.addresses.identityAddress, config } : null),
    // Backoff, not a lockout: the next open, payment or the user's Retry tries again (review F4).
    failedThisSession: (id) => moveInBackoff(id),
    backupInFlight: () => masterBackupInFlight,
    isLocalActive: () => ctx.storage.isActiveStorageProvider(),
    // A failed switch can leave the manager closed; reopen it before reading which store is active (F-533).
    ready: async () => void (await ctx.storage.makeAvailable()),
    // Never our server unless the flag, the hold-out and the active store allow it (review of a95a1ff0, 1).
    pickRemote: (c) => ourControls.pickRemote(c as StorageConfig | undefined),
    switchVerified: (remoteUrl) => {
      console.log('[background] storage: switching active to this device after a verified copy of the backup');
      return switchToLocalVerified(restoreDeps(ctx, remoteUrl)).then((r) => {
        console.log('[background] storage: verified switch', r);
        return r;
      });
    },
    localIsEmpty: async () => isEmpty(await summarizeActive(ctx.baseWallet as never)),
    // An empty device store: copy the backup in while this device stays active (never a switch to the remote).
    pullIntoLocal: (remoteUrl) => {
      console.log('[background] storage: this device is empty; pulling the backup into it (it stays active)');
      return restoreDeps(ctx, remoteUrl).pullRemote();
    },
    save: (storageConfig) =>
      chromeStorageService.updateNested('accounts', {
        [account!.addresses.identityAddress]: { storageConfig } as unknown as Account,
      }),
    onFailed: (id) => recoverAfterFailedSwitch(ctx, id),
    status: (m) => sendRestoreStatus(m),
    log: (...a) => console.log(...a),
  });
};

/**
 * Where "already reported to b" is kept for move failures (services/moveFailureReport.ts): chrome.storage.local, so a
 * service-worker start or app launch doesn't report the same failure again (review of #557, M1); memory only where
 * there is no storage.
 */
const moveReportMemory = new Map<string, unknown>();
const moveReportStore = (): MoveReportStore => {
  const local = chrome.storage?.local;
  if (local)
    return {
      get: (key) => local.get(key) as Promise<Record<string, unknown>>,
      set: (items) => local.set(items),
    };
  return {
    get: async (key) => ({ [key]: moveReportMemory.get(key) }),
    set: async (items) => void Object.entries(items).forEach(([k, v]) => moveReportMemory.set(k, v)),
  };
};
const currentAccountId = () => chromeStorageService.getCurrentAccountObject().account?.addresses.identityAddress;
const preferLocalStorage = (ctx: NonNullable<typeof accountContext>) =>
  moveProgress.track(() => preferLocalStorageOnce(ctx));
const preferLocalStorageOnce = async (ctx: NonNullable<typeof accountContext>) => {
  // The account this move runs under, read BEFORE it starts: a switch, lock or sign-out mid-move must not file this
  // account's failure (or its backoff reason) under the next one (review of #557, M2). A failed switch reopening the
  // wallet for the same account (recoverAfterFailedSwitch) is still this account: reported (N1).
  const id = currentAccountId();
  const stillCurrent = sameAccountStillOpen(currentAccountId, () => accountContext !== null);
  const r = await settleLocalStore(ctx);
  // In the background: our server's first fill can take a while, and nothing here waits for it.
  if (r.ok) void addSnapshotRemote(ctx).catch((e) => console.warn('[background] storage: our server not added:', e));
  if (!r.ok) console.warn('[background] storage: this device is not the active store yet:', r);
  // b hears why a move failed (5.2.62: the owner's Retry ended back on the button with no reason anywhere): once per
  // account and reason a day, at most 3 a day, kept in storage (services/moveFailureReport.ts).
  void recordMoveOutcome({
    r,
    account: id,
    stillCurrent,
    failures: moveFailures,
    report: (account, failures) =>
      reportMoveFailure({
        r,
        account,
        failures,
        store: moveReportStore(),
        send: (a, text, reportId) => reportFromWallet(a, text, reportId),
      }),
  }).catch((e) => console.warn('[background] storage: move outcome not recorded:', e));
};

/**
 * With the instant-restore flag on, our storage server is a BACKUP beside 1Sat for an account on this device (README
 * Phase 1). Its user row is pointed here, it is filled (services/backupFill.ts: the bulk outside the storage locks) and
 * registered for this session; only then is it saved in the account's remotes, so a later open never connects a
 * half-filled one whose first ordinary push would send everything inside the locks. Flag off: nothing.
 */
const addSnapshotRemote = async (ctx: NonNullable<typeof accountContext>) => {
  if (!(await spendableFirstOn(chrome.storage?.local as never))) return;
  if (!ctx.storage.isActiveStorageProvider()) return;
  const before = chromeStorageService.getCurrentAccountObject().account;
  const config = normalizeStoreConfig(before?.storageConfig as StorageConfig | undefined);
  if (!before || !config) return;
  if (withSnapshotRemote(config, true) === config) {
    // Our server saved as a backup but left out of this session at init: the once-per-device check (and any repair)
    // runs, then it joins (spendableFirstWiring ensureOurBackup). A repair that didn't finish arms the retry alarm.
    if (!config.activeRemote && config.remotes?.some(isOurServer))
      await ourBackupAttempt({
        add: () => ctx.ensureOurBackup(),
        timer: ourBackupTimer,
        log: (...a) => console.warn('[background]', ...a),
      })();
    return;
  }
  const tryAdd = ourBackupAttempt({
    add: () => ctx.addOurBackup(),
    timer: ourBackupTimer,
    log: (...a) => console.warn('[background]', ...a),
  });
  if (!(await tryAdd())) return;
  // Read again: the account may have changed while the fill ran.
  const account = chromeStorageService.getCurrentAccountObject().account;
  if (account?.addresses.identityAddress !== before.addresses.identityAddress) return;
  const saved = normalizeStoreConfig(account.storageConfig as StorageConfig | undefined);
  const next = withSnapshotRemote(saved, true);
  if (!next || next === saved) return;
  await chromeStorageService.updateNested('accounts', {
    [account.addresses.identityAddress]: { storageConfig: next } as unknown as Account,
  });
};

/**
 * Our server's first fill didn't finish (refused, stalled or failed; mainnet 1p test, 22 Nov 2026): try again once its
 * back-off (or the server's Retry-After) is over, from where it stopped. A chrome.alarms alarm, not a setTimeout: the
 * extension's service worker sleeps long before a minute-plus timer would fire (review of f2de21bd, 4); the alarm wakes
 * it. A worker woken with no open wallet does nothing, and the next open tries anyway (preferLocalStorage). One alarm;
 * never sooner than the first back-off step (ourBackupRetryTimer).
 */
const OUR_BACKUP_RETRY_ALARM = 'bwx-our-backup-retry';
const retryOurBackupNow = () => {
  const ctx = accountContext;
  if (ctx) void addSnapshotRemote(ctx).catch((e) => console.warn('[background] storage: our server not added:', e));
};
const ourBackupTimer = ourBackupRetryTimer({
  retryAt: () => accountContext?.ourBackupRetryAt(),
  run: retryOurBackupNow,
  setTimer: (_run, ms) => {
    void chrome.alarms.create(OUR_BACKUP_RETRY_ALARM, { delayInMinutes: ms / 60_000 });
    return OUR_BACKUP_RETRY_ALARM;
  },
  clearTimer: () => void chrome.alarms.clear(OUR_BACKUP_RETRY_ALARM),
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === OUR_BACKUP_RETRY_ALARM) retryOurBackupNow();
});

/** Where the move to this device stands, for the "Retry moving this account to this device" notice. */
const moveStatus = () => {
  const ctx = accountContext;
  const id = chromeStorageService.getCurrentAccountObject().account?.addresses.identityAddress ?? '';
  const f = moveFailures.get(id);
  const backup = ctx?.backupState() ?? {
    backupConfigured: false,
    pendingPush: false,
    failures: 0,
    lastPushOkAt: 0,
    paused: false,
    storageBusy: false,
  };
  return {
    // Not "on this device" while a verified switch still runs: the device store is active during its check, and a short
    // copy puts the backup back at the end (the notice hid, then came back: RB, 12 Dec 2026).
    onDevice: !!ctx?.storage.isActiveStorageProvider() && !verifiedSwitchRunning(),
    // An instant restore is loading: the notice stays hidden (no "Retry moving…" while it runs).
    snapshotLoading: !!ctx?.snapshotLoading(),
    moving: !!storageSwitch || restoreRunning() || verifiedSwitchRunning(),
    // A move or restore copy holds the storage right now, whichever store is active: payments wait, so the wallet home
    // says so even with this device active (RB, 6 Dec 2026: "still sending" with nothing on screen to say why).
    copying: restoreRunning(),
    failures: f?.failures ?? 0,
    nextRetryAt: f?.nextAt ?? 0,
    reason: f?.reason ?? null,
    // The move's own counts while it runs ("Still moving: N of M"), null when none are known yet.
    progress: moveProgress.current(),
    // A move to this device holds the storage too (the seal's coin wait skips itself then, chat/coinWait.ts).
    backup: { ...backup, storageBusy: backup.storageBusy || !!storageSwitch || restoreRunning() },
  };
};

/**
 * A payment would build change while the remote store is active: make this device's store active first, joining a
 * switch already running (services/localFirst.ts). True once it is; the payment is refused otherwise.
 */
const ensureLocalForPayment = async (waitMs = SEND_WAIT_MS): Promise<boolean> => {
  const ctx = accountContext;
  if (!ctx) return false;
  // Join the copy already running; never start a second one beside it.
  return joinOrStartMove({
    isLocal: () => ctx.storage.isActiveStorageProvider(),
    running: () => storageSwitch,
    start: () => {
      const run = preferLocalStorage(ctx);
      storageSwitch = run;
      void run.finally(() => {
        if (storageSwitch === run) storageSwitch = null;
      });
      return run;
    },
    waitMs,
  });
};

/**
 * The one payment hold (services/localFirst.ts paymentHold), as the background asks it before a payment's funding read:
 * this device's store active (joining or starting the move, SEND_WAIT_MS at most), and no move or restore copy holding
 * the storage. The storage-queue check runs inside createAction itself.
 */
const paymentHoldNow = (): Promise<void> => {
  const ctx = accountContext;
  if (!ctx) return Promise.resolve();
  return paymentHold({
    isLocal: () => ctx.storage.isActiveStorageProvider(),
    ensureLocal: () => ensureLocalForPayment(),
    busy: () => restoreRunning() || verifiedSwitchRunning(),
    refusal: () => (ctx.snapshotLoading() ? SNAPSHOT_SEND_WAIT : moveProgress.message()),
  });
};

/** The wallet's own funding read ran past its cap: the payment carries on without its snapshot. */
class FundingPrepLate extends Error {}

/**
 * How far the move and its coin checks have got, for the message a refused send shows. Counts come from the admission
 * runs while a move runs (onAdmitReport) and are cleared when it ends, however it ends.
 */
const moveProgress = moveProgressTracker();

/**
 * Move this account to this device now, whatever the backoff says: "Retry moving this account to this device" and
 * Recover change from my 12 words (services/recoverOnDevice.ts). True once this device's store is active. Waits at
 * most `waitMs`; the move carries on in the background after that. Retry answers in localFirst RETRY_ANSWER_MS (the notice then
 * shows "Still moving: N of M"); Recover change keeps the long wait, behind its "Waiting for your backup…".
 */
const moveToDeviceNow = async (waitMs = 90_000): Promise<boolean> => {
  const id = chromeStorageService.getCurrentAccountObject().account?.addresses.identityAddress;
  if (id) {
    const f = moveFailures.get(id);
    if (f) f.nextAt = 0;
  }
  return ensureLocalForPayment(waitMs);
};

/** "Loading your wallet from backup…" on the balance card; undefined = done, null = done without the copy. */
const sendRestoreStatus = (message: string | undefined | null) => {
  chrome.runtime
    .sendMessage({
      action: YoursEventName.SYNC_STATUS_UPDATE,
      data: message ? { status: 'restoring', message } : { status: 'restored', ok: message === undefined },
    })
    .catch(() => undefined);
};

/** Production wiring of services/restoreFromRemote.ts. */
/** The backup stores connected to this account's storage (each with an endpoint): what a move's calls go to. */
const remoteStoresOf = (storage: unknown): object[] =>
  ((storage as { _stores?: { storage?: { endpointUrl?: string } }[] })._stores ?? [])
    .map((s) => s.storage)
    .filter((st): st is { endpointUrl?: string } => !!st && typeof st.endpointUrl === 'string' && !!st.endpointUrl);

const restoreDeps = (ctx: NonNullable<typeof accountContext>, remoteUrl: string): SwitchDeps => {
  const activeRemoteUrl = () => ctx.storage.getStores().find((s) => s.isActive && !s.isConflicting)?.endpointURL;
  return {
    remoteUrl,
    // One switch at a time for this account's store, whoever asks (restoreFromRemote.ts, task 70 review B1).
    key: ctx.storage,
    activeRemoteUrl,
    // A restore's merges run whole, whatever re-pull is under way (services/fullPass.ts, re-check N2).
    setActiveStorage: (target) =>
      asRestore(async () => {
        // The copy to this device asks the backup for small pages, each with a deadline, and counts them for the card.
        const remote = (
          ctx.storage as unknown as { _stores: { storage: { endpointUrl?: string } }[] }
        )._stores.find((s) => s.storage.endpointUrl === remoteUrl)?.storage;
        const unbound =
          target === 'local' && remote
            ? boundCopyRequests(remote as never, { onRows: (n) => noteRestoreProgress((getRestoreView()?.done ?? 0) + n) })
            : () => undefined;
        // Every backup call the switch makes has a deadline too: making the backup active again pushes this device's
        // records to it, and the switch tells each backup which store is active (RB, 6 Dec 2026: a payment waited
        // behind a switch for ever).
        const unboundAll = remoteStoresOf(ctx.storage).map((st) => boundRemoteCalls(st));
        try {
          // Never our server unless its whole fill ran here (review of a95a1ff0, 1): a failed restore would leave it active.
          await ourControls.guardSetActive((t) => ctx.setActiveStorage(t))(target);
        } finally {
          for (const u of unboundAll.reverse()) u();
          unbound();
        }
      }),
    summarize: () => summarizeActive(ctx.baseWallet as never),
    // The backup's first read: small pages, a deadline on each request (shown on the card before the copy starts).
    summarizeBackup: () =>
      summarizeActive(ctx.baseWallet as never, {
        callMs: PREVIEW_CALL_MS,
        pageSize: PREVIEW_PAGE,
        tries: BACKUP_READ_TRIES,
      }),
    onPreview: (r) =>
      setRestoreView({
        phase: 'copying',
        arrivingSats: r.spendableSats,
        done: 0,
        total: r.outputs + r.actions,
      }),
    onChecking: () => {
      const v = getRestoreView();
      if (v) setRestoreView({ ...v, phase: 'checking', done: v.total });
    },
    onFinished: () => clearRestoreView(),
    pullRemote: async () => {
      const store = (
        ctx.storage as unknown as { _stores: { storage: { endpointUrl?: string } }[] }
      )._stores.find((s) => s.storage.endpointUrl === remoteUrl)?.storage;
      if (!store) throw new Error('backup store not connected');
      const { identityKey } = await ctx.storage.getAuth();
      // Small pages, each with a deadline, like the switch's copy (RB, 6 Dec 2026: this pull had none, held every storage
      // lock, and a stalled backup kept it, and every payment behind it, waiting for ever).
      const unbound = boundCopyRequests(store as never, {
        onRows: (n) => noteRestoreProgress((getRestoreView()?.done ?? 0) + n),
      });
      const unboundRest = boundRemoteCalls(store);
      try {
        await asRestore(() => ctx.storage.syncFromReader(identityKey, store as never));
      } finally {
        unboundRest();
        unbound();
      }
    },
    // Coins the inbound check held back are on the device, just not spendable: not "missing". Read from the device's
    // store, so an interrupted restore retried after a restart still completes (review 16 F5, 16b R1).
    deviceHolds: outpointsOnDevice(ctx.storage as never),
    // Payments the device holds in any state, failed included: a failed one is on the device, not missing (2 Dec 2026).
    deviceActions: actionsOnDevice(ctx.storage as never),
    // What the copy left for the chain to settle, worked through on the device's store (inboundSync.admitPending).
    admit: () => ctx.admitBackupRows(),
    onSwitched: () => void ctx.syncDevices?.().catch(() => undefined),
    progress: (m) => sendRestoreStatus(m),
    log: (...a) => console.log(...a),
  };
};

// Start initialization — clean up stale popup windows then initialize wallet.
// ensureWallet() awaits this so CWI messages don't launch popups during init.
const startupInitPromise = chromeStorageService
  .getAndSetStorage()
  .then(async () => {
    // Before any wallet init can start a new repair run.
    await finishInterruptedReconcile().catch((err) =>
      console.error('[background] could not close out an interrupted storage repair:', err),
    );

    // Close any orphaned extension popup windows from a previous session/reload.
    // The USB key window is a user-driven multi-step flow, not a prompt: the
    // worker idles out and restarts while the user reads or writes a recovery
    // code, and closing it here would abort enrolment mid-way.
    const extOrigin = chrome.runtime.getURL('');
    const usbUrl = chrome.runtime.getURL('usb.html');
    const setupUrl = chrome.runtime.getURL('index.html?setupFor=');
    const allWindows = await chrome.windows.getAll({ populate: true });
    for (const w of allWindows) {
      if (w.tabs?.some((t) => t.url?.startsWith(usbUrl))) continue;
      // The wallet setup window (Create / Restore for a site, showWalletSetupUi): the worker can restart while the
      // person writes down their words; closing it here threw them out of onboarding.
      if (w.tabs?.some((t) => t.url?.startsWith(setupUrl))) continue;
      // The wallet's own window, opened for a site's "Open wallet" (services/openWalletSite.ts): the person's wallet,
      // not a prompt left over from before.
      if (w.tabs?.some((t) => isWalletWindowUrl(t.url, walletWindowUrl(chrome as unknown as OpenWalletChrome)))) continue;
      if (w.type === 'popup' && w.id && w.tabs?.some((t) => t.url?.startsWith(extOrigin))) {
        try {
          await chrome.windows.remove(w.id);
        } catch {
          // Window already gone
        }
      }
    }
    await chrome.storage.local.remove('popupWindowId');

    // One-time migration: prompts now live in memory + prompt.html windows,
    // so drop request entries persisted by older versions.
    await chrome.storage.local.remove([
      'permissionRequest',
      'groupedPermissionRequest',
      'counterpartyPermissionRequest',
      'oneSatPermissionRequest',
      'transactionApprovalRequest',
      'sendMNEERequest',
    ]);

    // Only initialize wallet if it's within the active session window.
    // If locked (inactive or manual lock), keys stay encrypted until the user unlocks.
    await chromeStorageService.getAndSetStorage();
    const { account, lastActiveTime } = chromeStorageService.getCurrentAccountObject();
    const passKey = await chromeStorageService.getPassKey();
    const isUnlocked =
      passKey && account?.encryptedKeys && !isSessionExpired(lastActiveTime, getInactivityLimit());

    if (isUnlocked) {
      try {
        await initializeWallet();
      } catch (error) {
        console.error('[background] Failed to initialize wallet on startup — locking:', error);
        await chromeStorageService.clearPassKey();
        await chromeStorageService.update({ isLocked: true, lastActiveTime: 0 });
      }
    } else if (account?.encryptedKeys) {
      // Wallet exists but can't initialize (no passKey or timed out) — ensure locked state
      await chromeStorageService.clearPassKey();
      await chromeStorageService.update({ isLocked: true, lastActiveTime: 0 });
    }
  })
  .catch((error) => {
    console.error('[background] Startup initialization failed:', error);
  });

/**
 * Get the current wallet instance (WalletPermissionsManager).
 * Returns null if wallet is locked or not initialized.
 */
export const getWallet = (): WalletInterface | null => {
  console.log('[background] getWallet called, accountContext:', !!accountContext, 'wallet:', !!accountContext?.wallet);
  return accountContext?.wallet ?? null;
};

/**
 * Ensure the wallet is available, prompting user to unlock if needed.
 * Waits for startup initialization first so we don't launch a popup
 * while the wallet is still auto-initializing from a persisted passKey.
 */
/** ensureWallet for a site's request, with the pre-approval deadlines (services/preApprovalTimeout.ts). */
const walletForSiteRequest = (originator?: string): Promise<WalletInterface> =>
  walletWithDeadline<WalletInterface>({
    ready: () => (masterBackupGate.active ? undefined : accountContext?.wallet),
    open: () => ensureWallet(false, originator),
    awaitingUnlock: () => pendingWalletWaiters.length > 0,
    awaitingSetup: () => walletSetupActive && pendingWalletWaiters.length > 0,
    initializing: () => Boolean(reinitPromise ?? initInFlight),
    // A cold-woken worker is not charged for its wake: the settle clock starts after its startup read answers.
    warmUp: () => startupInitPromise,
  });

/**
 * No wallet yet and a site asked (services/walletSetupWait.ts): true while its call waits on Create / Restore.
 * Cleared when a wallet comes up, the setup window closes, or a locked-wallet wait starts.
 */
let walletSetupActive = false;
let walletSetupWindowId: number | undefined;
const NO_WALLET_MESSAGE = 'No wallet exists - create wallet first';

const isOwnPage = (originator?: string) => originator === ADMIN_ORIGINATOR;
/**
 * The answer to a BRC-100 call whose handler threw (services/siteError.ts, docs/BRC-100.md). A site gets the sentence
 * plus the error's machine code and its BRC-326 class; our own pages get exactly what they always did.
 */
const cwiFailure = (type: string, error: unknown, originator?: string, phase?: FailurePhase): ResponseEventDetail =>
  isOwnPage(originator)
    ? { type, success: false, error: error instanceof Error ? error.message : JSON.stringify(error) }
    : siteFailure(type, error, phase);

/** Opens the wallet's start screen (Create / Restore) in its own window, saying which site asked. */
const showWalletSetupUi = (originator?: string) => {
  walletSetupActive = true;
  sheetFirst.notePromptShown();
  // The toolbar popup or side panel is open: it already shows Create / Restore (pages/onboarding/Start.tsx).
  if (hasSidePanel() ? unlockPlaces().window === false : activePopupPorts.size > 0) return;
  const create = (chrome as unknown as { windows?: { create?: typeof chrome.windows.create } }).windows?.create;
  if (!create) {
    // No windows here (phone / web build): fail the way it always did, at once.
    walletSetupActive = false;
    for (const waiter of pendingWalletWaiters.splice(0)) waiter.reject(new Error(NO_WALLET_MESSAGE));
    return;
  }
  const host = setupHost(originator);
  const url = chrome.runtime.getURL(`index.html?setupFor=${host ? encodeURIComponent(host) : ''}`);
  create({ url, type: 'popup', width: 392, height: 600 }, (w) => {
    walletSetupWindowId = w?.id;
  });
};

/** A wallet is open (created, restored or switched to): every site call waiting on it carries on. */
const resolveWalletWaiters = () => {
  const wallet = accountContext?.wallet;
  if (!wallet) return;
  walletSetupActive = false;
  for (const waiter of pendingWalletWaiters.splice(0)) waiter.resolve(wallet);
};

const ensureWallet = async (suppressPopup = false, originator?: string): Promise<WalletInterface> => {
  await startupInitPromise;
  // During a master backup, wait for it (and the original account to reopen) instead of failing (masterBackupGate.ts).
  if (masterBackupGate.active) await masterBackupGate.wait();
  if (accountContext?.wallet) {
    return accountContext.wallet;
  }

  // If wallet is currently initializing (startup, unlock, account switch, restore),
  // wait for that instead of rejecting or launching a popup.
  const inFlight = reinitPromise ?? initInFlight;
  if (inFlight) {
    const wallet = await inFlight.catch(() => null);
    if (wallet) return wallet;
  }

  // Still no context — check again after reinit may have completed
  if (accountContext?.wallet) {
    return accountContext.wallet;
  }

  // No accountContext — passKey is cleared on lock, so the user must enter their password.
  // Check if a wallet exists to unlock (encryptedKeys must be present).
  await chromeStorageService.getAndSetStorage();
  const { account } = chromeStorageService.getCurrentAccountObject();

  if (!account?.encryptedKeys) {
    // Our own pages handle "no wallet" themselves.
    if (suppressPopup) return Promise.reject(new Error(NO_WALLET_MESSAGE));
    // A site asked before any wallet exists (fresh install): open Create / Restore and wait, instead of failing
    // with an error the person never sees. The call resumes after setup and still meets every permission sheet.
    return waitForWalletSetup<WalletInterface>({
      waiters: pendingWalletWaiters,
      openSetup: () => showWalletSetupUi(originator),
    });
  }

  // Wallet exists but is locked — prompt user to unlock via popup
  // (unless suppressed, e.g. when called from the extension popup itself)
  if (suppressPopup) {
    return Promise.reject(new Error('Wallet not available'));
  }
  walletSetupActive = false;
  return new Promise((resolve, reject) => {
    pendingWalletWaiters.push({ resolve, reject });
    // Each later caller too, in the extension: it may be in another window, where nothing asks for the password yet.
    if (pendingWalletWaiters.length === 1) {
      unlockAskedFor.clear();
      showUnlockUi();
    } else if (hasSidePanel()) {
      showUnlockUi(true);
    }
  });
};

/**
 * Instant paymail receipts (names/paymailLive.ts): a paymail push woke the extension's worker, so collect the inbox
 * here, and the balance is right when the wallet opens. Opens an unlocked wallet like the send-retry alarm (never a
 * popup); does nothing while locked, mid account switch or closing for a reload, and tells the pages only if the same
 * account is still open when it finishes.
 */
setBackgroundPaymailCollector(async () => {
  if (closedForReload || reinitPromise) return 0;
  if (!accountContext) await ensureWallet(true).catch(() => null);
  const ctx = accountContext;
  if (!ctx || reinitPromise || closedForReload) return 0;
  const gen = lockGeneration;
  const services = ctx.syncContext.services;
  const r = await collectPaymailInbox(
    (u, i) => fetch(u, i),
    ctx.baseWallet,
    services ? async (txid) => (await services.getBeefForTxid(txid)).toBinary() : undefined,
  );
  if (r.collected > 0 && gen === lockGeneration && accountContext === ctx) notifyBalanceUpdate();
  return r.collected;
});

console.log('Yours Wallet Background Script Running!');

type CallbackResponse = (response: ResponseEventDetail) => void;

// Pending permission requests waiting for user approval
const pendingPermissionRequests = new Map<
  string,
  {
    request: PermissionRequest & { requestID: string };
    resolve: () => void;
    reject: (error: Error) => void;
  }
>();

// One sheet per action (docs/ONE-SHEET-PERMISSIONS.md): single permission requests from one site are
// merged into one bundle and shown as one sheet. Each request stays in pendingPermissionRequests and is
// still answered through the manager's grantPermission / denyPermission.
type BundledRequest = PermissionRequest & { requestID: string };
/**
 * A sheet is about to show (the bundler's onReady: new, carried or promoted from the site's queue). One with
 * one-signature lines takes a slot of the per-minute cap (services/sessionDenials.ts ONCE_SHEETS_PER_MINUTE); past
 * the cap its one-signature lines are refused without a sheet (the standard "Permission denied."). Counted here, after
 * the blocked and trusted checks and only for what is really shown, so a blocked site or a long queue can't use the
 * cap up for everyone (review of 276ee663). True when the sheet still has lines to show.
 */
const onceSheetAllowed = (bundle: { id: string; items: { requestID: string }[] }): boolean => {
  const once = bundle.items.filter((i) => isOneUseRequestID(i.requestID));
  if (once.length === 0 || onceDenials.allowSheet()) return true;
  for (const r of once) {
    const pending = pendingPermissionRequests.get(r.requestID);
    pendingPermissionRequests.delete(r.requestID);
    permissionBundler.removeRequest(r.requestID);
    accountContext?.wallet.denyPermission(r.requestID).catch(() => undefined);
    pending?.reject(userDeniedError());
  }
  return (permissionBundler.get(bundle.id)?.items.length ?? 0) > 0;
};
const permissionBundler = new PermissionBundler<BundledRequest & BundleRequest>({
  onReady: (bundle) => {
    if (onceSheetAllowed(bundle)) showPromptUi('bundle', bundle.id);
  },
  // Requests that waited behind the site's last sheet get their own sheet now, with their companions.
  onPromote: (bundle) => askCompanionsFor(bundle),
  // Live sheet: a line joined the open sheet; it reloads, marks it "New" and holds its button for a moment.
  // Once the line is noted down as waiting (right after add): where the card belongs goes by who asked for each line.
  onUpdate: (bundle) => queueMicrotask(() => notifyPromptUpdated('bundle', bundle.id)),
  // A card with money on it stays where it is: what another tab may have asked would make it nobody's page's
  // (services/promptPlace.ts), and it would have to move.
  mayJoin: (bundle, request) => {
    if (!bundle.items.some((i) => i.type === 'spending')) return true;
    const on = new Set(askersFor('bundle', bundle.id).map((a) => a.tabId));
    return !on.size || askingTabs.whoCanAsk(bundle.originator, couldAsk(request)).every((a) => on.has(a.tabId));
  },
  // A request that waits behind the site's open sheet, perhaps from another window: the sheet comes to the front.
  onQueue: (bundle, request) => bringSheetForward(bundle.id, request.requestID),
});
let notifyPromptUpdated: (kind: PromptKind, requestID: string) => void = () => undefined;
let bringSheetForward: (bundleID: string, requestID: string) => void = () => undefined;
let bringSharedForward: (call: object, site: string, asker: Asker) => void = () => undefined;

// Phone pairings (services/pairedPromptGuard.ts): the phone's background is a worker with no localStorage, so it reads
// the page's session mirror from chrome.storage.local. Without it every Allow for a paired site was denied.
void chrome.storage.local
  .get(PAIR_MIRROR_KEY)
  .then((got) => setPairMirror((got as Record<string, unknown>)[PAIR_MIRROR_KEY]))
  .catch(() => undefined);
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === 'local' && changes[PAIR_MIRROR_KEY]) setPairMirror(changes[PAIR_MIRROR_KEY].newValue);
});

// Re-ask on reconnect (services/reconnectGate.ts): after a site's Disconnect, or a day of silence, its next
// identity-key request opens the reconnect sheet instead of being answered silently.
let reconnectWrites: Promise<unknown> = Promise.resolve();
const updateReconnectState = <T>(fn: (s: ReconnectState) => { state?: ReconnectState; result: T }): Promise<T> => {
  const run = reconnectWrites.then(async () => {
    const got = await chrome.storage.local.get(RECONNECT_STATE_KEY).catch(() => ({}) as Record<string, unknown>);
    const out = fn(parseReconnectState((got as Record<string, unknown>)[RECONNECT_STATE_KEY]));
    if (out.state) await chrome.storage.local.set({ [RECONNECT_STATE_KEY]: out.state }).catch(() => undefined);
    return out.result;
  });
  reconnectWrites = run.catch(() => undefined);
  return run;
};
/** Records a site's call; true when it is an identity-key request that must ask first. */
const reconnectGate = (originator: string, action: string, params: unknown): Promise<boolean> => {
  // Only a real connect may ask; every other call just keeps the site's "last seen" fresh. A phone pairing is never
  // gated: the pairing is the connection (it lapses after 24 h idle and Disconnect forgets it), so an approved paired
  // session's identity-key request is answered by its grant, with no sheet.
  const identity = gatesConnect(action, params) && !isPairedOriginator(originator);
  const now = Date.now();
  return updateReconnectState((s) => ({
    state: noteCall(s, originator, now),
    result: identity && needsReconnect(s, originator, now),
  })).catch(() => false);
};
/** A liveness call (isAuthenticated, getVersion) from a site: refreshes its last-seen time, never asks. */
const reconnectSeen = (originator: string): void => {
  const now = Date.now();
  void updateReconnectState((s) => ({ state: noteCall(s, originator, now), result: null })).catch(() => undefined);
};
// Fewer prompts (services/sessionDenials.ts, TokenBlaster playtest 25 Oct 2026): a No to reading a basket stands
// for the browser session, and a site's manifest shows as one sheet on its first identity-key request.
const basketDenials = new SessionBasketDenials({
  load: async () => {
    const got = await chrome.storage.session.get(SESSION_DENIALS_KEY);
    const v = (got as Record<string, unknown>)[SESSION_DENIALS_KEY];
    return Array.isArray(v) ? (v as string[]) : [];
  },
  save: async (keys) => {
    await chrome.storage.session.set({ [SESSION_DENIALS_KEY]: keys });
  },
});
const manifestOnce = new ManifestOnce();
// Lines left unticked on a sheet the person allowed (services/leftOut.ts): the site's repeat of the same request waits
// for a tap on the page, then gets one card for that one thing. Listed in Settings › Permissions.
const leftOut = new LeftOut({
  load: async () => ((await chrome.storage.local.get(LEFT_UNTICKED_KEY)) as Record<string, unknown>)[LEFT_UNTICKED_KEY],
  save: async (all) => chrome.storage.local.set({ [LEFT_UNTICKED_KEY]: all }),
  account: () => unlockedIdentityKey(),
  notify: (site, line) =>
    void chrome.notifications?.create('bwx-left-unticked', {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      ...leftNotice(siteHost(site), line),
    }),
});
/** When each read-only line that had been left unticked was asked for again (account, site and key). */
const leftAskedAt = new Map<string, number>();
const leftAskKey = (originator: string, key: string) => [unlockedIdentityKey(), permissionSite(originator), key].join('\n');
// A "Not now" to a one-signature request stands for that site for 10 minutes (services/sessionDenials.ts OnceDenials):
// a site can't wear the user down with SIGN ONCE sheets one after another.
const onceDenials = new OnceDenials({
  load: async () => {
    const got = await chrome.storage.session.get(ONCE_DENIALS_KEY);
    const v = (got as Record<string, unknown>)[ONCE_DENIALS_KEY];
    return Array.isArray(v) ? (v as [string, number][]) : [];
  },
  save: async (entries) => {
    await chrome.storage.session.set({ [ONCE_DENIALS_KEY]: entries });
  },
});
/** A one-signature request the user refused (services/sharedKeySigning.ts): remember it for the site. */
const noteOnceDenial = (r: { requestID?: string; originator?: string }) => {
  if (r.originator && r.originator !== ADMIN_ORIGINATOR && isOneUseRequestID(r.requestID))
    void onceDenials.note(normalizeOriginator(r.originator));
};
/** A basket read the user refused: remember it for the session. */
const noteBasketDenial = (r: { type?: string; basket?: unknown; usageType?: unknown; originator?: string }) => {
  if (r.originator && r.originator !== ADMIN_ORIGINATOR && isBasketRead(r))
    void basketDenials.add(normalizeOriginator(r.originator), r.basket);
};

/** The read-only lines' keys in the left-unticked record, by the basket their grant is stored under. */
const SITE_READ_LEFT_KEYS: Record<string, string> = {
  [BALANCE_READ_BASKET]: 'read:balance',
  [COLLECTIBLES_READ_BASKET]: 'read:collectibles',
  [COLLECTIBLE_PROOF_BASKET]: 'read:proof',
  [MAIL_READ_BASKET]: 'read:mail',
  [CONTACTS_READ_BASKET]: 'read:contacts',
  [CALL_SESSION_BASKET]: 'read:calls',
};

/** One reconnect sheet per site: identity calls that arrive while it is open share its answer. */
const reconnectAsks = new ReconnectAsks();
let reconnectCounter = 0;
/** Shows "Reconnect to <site>?" (the connect sheet); resolves on Reconnect, rejects on Not now. */
const askReconnect = (originator: string): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const requestID = `${RECONNECT_ID_PREFIX}${Date.now().toString(36)}-${(reconnectCounter++).toString(36)}`;
    const request = reconnectRequest(originator, requestID) as unknown as BundledRequest & BundleRequest;
    pendingPermissionRequests.set(requestID, {
      request,
      resolve: () => {
        void updateReconnectState((s) => ({ state: noteReconnected(s, originator, Date.now()), result: null }));
        resolve();
      },
      reject,
    });
    permissionBundler.add(request);
    identityLineShown(originator);
  });
/** Site → who waits for its "who you are" line to go on a card, to join it (services/connectWith.ts). */
const identityLineWaits = new Map<string, Set<() => void>>();
const identityLineShown = (originator: string) => {
  for (const join of identityLineWaits.get(normalizeOriginator(originator)) ?? []) join();
};
/** The person allowed a site's own "who you are" permission. Being shown is not that, nor is a reconnect line. */
const identityGrants = new SiteSignal();

/** Who may close the wallet with its own button (services/walletToggle.ts): a site this account is connected to now. */
const connectedSites = new ConnectedSites(() => chrome.storage.local);
/** `look`: asked only to wear its look. One that was taken off is not back by a permission it still holds (siteNews.ts). */
const connectedNow = async (site: string, look = false): Promise<boolean> => {
  await chromeStorageService.getAndSetStorage();
  const now = Date.now();
  return isConnectedNow(site, unlockedIdentityKey(), {
    sites: connectedSites,
    blockState: siteBlockState,
    needsReconnect: (o) => updateReconnectState((s) => ({ result: needsReconnect(s, o, now) })),
    holdsIdentity: async (o) => {
      if (look && siteIsOff((await chrome.storage.local.get(SITE_NEWS_KEY))[SITE_NEWS_KEY], o)) return false;
      const grants = (await accountContext?.permissionStore?.listGrants()) ?? [];
      return grants.some((g) => sameSite(g.key.originator, o) && isIdentityGrant(g, now));
    },
  });
};
/** The other sites that already sign in to the service this request is for; null when it isn't such a request. */
const serviceSites = async (r: BundleRequest): Promise<string[] | null> =>
  serviceKeyOf(r) ? otherSitesAt(r, (await accountContext?.permissionStore?.listGrants().catch(() => [])) ?? []) : null;
/** Call it before asking for the key; what it returns, with the answer. */
const connecting = (originator: string | undefined): (() => void) => {
  if (!originator || originator === ADMIN_ORIGINATOR) return () => undefined;
  const site = normalizeOriginator(originator);
  const stamp = connectedSites.stamp(site);
  return () =>
    void connectedSites
      .note(site, unlockedIdentityKey(), stamp)
      .catch(() => undefined)
      .then(() => pushSiteTheme());
};
const noLongerConnected = (originator: string | undefined) => {
  // A look that was looked up goes as soon as it is written (services/siteLookTab.ts).
  if (originator)
    void connectedSites
      .forget(originator)
      .catch(() => undefined)
      .then(() => pushSiteTheme());
};

let siteReadCounter = 0;
/**
 * A read-only "See your …" line on the site's connect sheet (services/siteRead.ts): the balance
 * (services/balanceSummary.ts) or the collectibles (services/collectiblesSummary.ts), or the collectible proof line
 * (services/collectibleProof.ts). Rides the reconnect request
 * plumbing (RECONNECT_ID_PREFIX: answered here, never sent to the permission manager). Resolves with the expiry the
 * sheet's Remember choice gives the grant on Allow, false on Not now, close or timeout. A blocked site is refused before
 * any sheet, like every other sheet path.
 */
const askSiteReadLine = async (
  originator: string,
  prefix: string,
  protocolName: string,
  reason: string,
  flag: {
    balanceRead?: true;
    collectiblesRead?: true;
    collectibleProof?: true;
    mailRead?: true;
    contactsRead?: true;
    callSession?: true;
    contactSave?: ContactSaveSheet;
    connectWith?: true;
  },
): Promise<BalanceAnswer> => {
  if (await siteBlocked(originator)) return false;
  const key = leftKey({ requestID: '', type: 'protocol', originator, ...flag });
  const leftBefore = (await leftOut.status(originator, key)) === 'ask';
  const askedAt = Date.now();
  return new Promise<BalanceAnswer>((resolve) => {
    const requestID = `${prefix}${Date.now().toString(36)}-${(siteReadCounter++).toString(36)}`;
    const request = {
      requestID,
      type: 'protocol',
      originator,
      // Display only: the sheet reads the flag. No key is derived from it.
      protocolID: [1, protocolName],
      counterparty: 'self',
      ...flag,
      ...(leftBefore ? { leftBefore } : {}),
      reason,
    } as unknown as BundledRequest & BundleRequest;
    const cardSettled = leftOut.taps.cardOpen(originator);
    pendingPermissionRequests.set(requestID, {
      request,
      resolve: ((expiry?: number) => {
        cardSettled();
        resolve({ expiry });
      }) as () => void,
      reject: (error?: unknown) => {
        cardSettled();
        const e = error as { message?: string; code?: unknown } | undefined;
        // Only the person's own No is remembered (noteDenied); a card that expired or never showed says so.
        const onScreen = sheetOnScreen(requestID);
        if (!e || personRefused(e, onScreen) || typeof e.code !== 'string') return resolve(false);
        if (leftBefore && key) void leftOut.cameBack(originator, key, askedAt, e, onScreen);
        resolve({ failed: { message: e.message ?? '', code: e.code } });
      },
    });
    // Unanswered, it expires like every other sheet (nothing was read).
    expireUnanswered(requestID, false);
    try {
      permissionBundler.add(request);
    } catch (error) {
      cardSettled();
      pendingPermissionRequests.delete(requestID);
      // No card was shown, so nobody said no: its own code, and nothing is remembered.
      const { message, code } = sheetBuildRefusal(error);
      resolve({ failed: { message, code: String(code) } });
    }
  });
};
/** "See your balance (read-only)" (services/balanceSummary.ts). */
const askBalanceRead = (originator: string) =>
  askSiteReadLine(originator, BALANCE_REQUEST_PREFIX, BALANCE_READ_PROTOCOL_NAME, 'Read your balance', {
    balanceRead: true,
  });
/** "See your collectibles (read-only)" (services/collectiblesSummary.ts). */
const askCollectiblesRead = (originator: string) =>
  askSiteReadLine(
    originator,
    COLLECTIBLES_REQUEST_PREFIX,
    COLLECTIBLES_READ_PROTOCOL_NAME,
    'See your collectibles',
    { collectiblesRead: true },
  );
/** "Prove a collectible is yours" (services/collectibleProof.ts). */
const askCollectibleProof = (originator: string) =>
  askSiteReadLine(
    originator,
    COLLECTIBLE_PROOF_REQUEST_PREFIX,
    COLLECTIBLE_PROOF_PROTOCOL_NAME,
    COLLECTIBLE_PROOF_REASON,
    { collectibleProof: true },
  );
/** "Read your mail", for bMailX (services/mailRead.ts). */
const askMailRead = (originator: string) =>
  askSiteReadLine(originator, MAIL_READ_REQUEST_PREFIX, MAIL_READ_PROTOCOL_NAME, MAIL_READ_REASON, { mailRead: true });
/** "Use your contacts", for our own apps (services/contactsRead.ts). */
const askContactsRead = (originator: string, connectWith?: true) =>
  askSiteReadLine(originator, CONTACTS_READ_REQUEST_PREFIX, CONTACTS_READ_PROTOCOL_NAME, CONTACTS_READ_REASON, {
    contactsRead: true,
    ...(connectWith ? { connectWith } : {}),
  });
/** "Make and answer calls as you", for bPhoneX (services/callSession.ts). */
const askCallSession = (originator: string, connectWith?: true) =>
  askSiteReadLine(originator, CALL_SESSION_REQUEST_PREFIX, CALL_SESSION_PROTOCOL_NAME, CALL_SESSION_REASON, {
    callSession: true,
    ...(connectWith ? { connectWith } : {}),
  });
/** One contact an app asks to save: its own sheet each time, and nothing is stored about the site. */
const askContactSave = (originator: string, contactSave: ContactSaveSheet) =>
  askSiteReadLine(originator, CONTACT_SAVE_REQUEST_PREFIX, CONTACT_SAVE_PROTOCOL_NAME, contactSave.text, { contactSave });

/**
 * One Seal sheet for bit-sign's sign-and-seal (services/sealPass.ts, owner 2 Nov 2026). sealPasses: per site, the
 * approval that lets exactly that seal's sign and its very next matching payment through. The sheet is a synthetic
 * line (never sent to the permissions manager) carrying the seal's words; it stores nothing.
 */
// Null in a store build (as storeBuild.ts NATIVE_SEAL_ENABLED, review 24 S1): no seal pass exists there, even as code.
// NATIVE_SEAL_ENABLED written out (literal env) so the minifier drops the seal pass from a store bundle.
const sealPasses: SealPasses | null = !(
  import.meta.env.VITE_STORE_BUILD === '1' ||
  import.meta.env.VITE_CHANNEL === 'ios-store' ||
  import.meta.env.VITE_CHANNEL === 'android-play'
)
  ? // Every seal payment the pass does not cover is logged with its reason ([bwx-seal], services/sealPass.ts).
    new SealPasses(Date.now, (line) => console.log(line))
  : null;
let sealSheetCounter = 0;
const askSealSheet = (originator: string, seal: SealSheet): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const requestID = `${SEAL_REQUEST_PREFIX}${Date.now().toString(36)}-${(sealSheetCounter++).toString(36)}`;
    const request = {
      requestID,
      type: 'protocol',
      originator,
      protocolID: [...SEAL_PROTOCOL],
      counterparty: 'anyone',
      reason: seal.title,
      seal,
    } as unknown as BundledRequest & BundleRequest;
    pendingPermissionRequests.set(requestID, { request, resolve, reject });
    // Unanswered, it expires like every other sheet (nothing was signed or paid).
    setTimeout(() => {
      if (pendingPermissionRequests.has(requestID)) expireSpendRequest(requestID);
    }, PROMPT_EXPIRY_MS);
    try {
      permissionBundler.add(request);
    } catch (error) {
      pendingPermissionRequests.delete(requestID);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });

// Framed sites (services/frameAccess.ts): approved (frame origin, top origin) pairs, and which parents each site was
// recently framed by, so every sheet for it says "inside <top>".
const FRAME_PAIRS_KEY = 'bwxFramePairs';
const framePairs = new FramePairs({
  load: async () => {
    const got = await chrome.storage.local.get(FRAME_PAIRS_KEY);
    const v = (got as Record<string, unknown>)[FRAME_PAIRS_KEY];
    return Array.isArray(v) ? (v as string[]) : [];
  },
  save: async (keys) => {
    await chrome.storage.local.set({ [FRAME_PAIRS_KEY]: keys });
  },
});
const framedContext = new FramedContext();

// Ask before sharing your identity with a new site (services/siteIdentity.ts, docs/SITE-IDENTITY.md; RB, 14 Dec 2026).
// The seed of sites already used on this device is taken once, the first time this code runs: only what happened
// before this worker started counts (a call logged meanwhile is newer than SITE_IDENTITY_BOOT and stays out).
const SITE_IDENTITY_BOOT = Date.now();
let identitySeedRun: Promise<SiteIdentitySeed | null> | null = null;
const identitySeed = (): Promise<SiteIdentitySeed | null> => {
  identitySeedRun ??= (async () => {
    const got = (await chrome.storage.local.get([
      SITE_IDENTITY_SEED_KEY,
      CONNECTION_LOG_KEY,
      RECONNECT_STATE_KEY,
      FRAME_PAIRS_KEY,
    ])) as Record<string, unknown>;
    const stored = parseSeed(got[SITE_IDENTITY_SEED_KEY]);
    if (stored) return stored;
    const seed = buildSeed(SITE_IDENTITY_BOOT, {
      connectionLog: got[CONNECTION_LOG_KEY],
      reconnect: got[RECONNECT_STATE_KEY],
      framePairs: got[FRAME_PAIRS_KEY],
    });
    await chrome.storage.local.set({ [SITE_IDENTITY_SEED_KEY]: seed });
    console.log(`[bwx-req] site identity seed taken: ${seed.hosts.length} sites already used`);
    return seed;
  })().catch((error: unknown) => {
    console.warn('[background] site identity seed failed:', error);
    identitySeedRun = null;
    return null;
  });
  return identitySeedRun;
};
void identitySeed();
/** Serialised read-modify-write of the per-account choices record. */
let identityChoiceWrites: Promise<unknown> = Promise.resolve();
const updateIdentityChoices = (fn: (all: unknown) => unknown): Promise<void> => {
  const run = identityChoiceWrites.then(async () => {
    const got = (await chrome.storage.local.get(SITE_IDENTITY_CHOICES_KEY)) as Record<string, unknown>;
    await chrome.storage.local.set({ [SITE_IDENTITY_CHOICES_KEY]: fn(got[SITE_IDENTITY_CHOICES_KEY]) });
  });
  identityChoiceWrites = run.catch(() => undefined);
  return run;
};
const noteIdentityChoice = (originator: string, choice: IdentityChoice) => {
  const account = unlockedIdentityKey();
  if (!account || !originator) return;
  console.log(`[bwx-req] identity ${choice} host=${identitySite(originator)}`);
  void updateIdentityChoices((all) => withChoice(all, account, originator, choice)).catch((error: unknown) =>
    console.warn('[background] identity choice not saved:', error),
  );
};
/**
 * What an identity-key request from a site gets (services/siteIdentity.ts identityStatus). Anything but an
 * identity-key request from an outside site is 'known' (no change). A failure to read is 'new': the person is asked.
 */
const identityStatusFor = async (request: PermissionRequest): Promise<IdentityStatus> => {
  const originator = request.originator;
  if (!originator || originator === ADMIN_ORIGINATOR || !isIdentityKeyRequest(request as BundleRequest)) return 'known';
  try {
    const [seed, got] = await Promise.all([
      identitySeed(),
      chrome.storage.local.get(SITE_IDENTITY_CHOICES_KEY) as Promise<Record<string, unknown>>,
    ]);
    const choice = choiceFor(got[SITE_IDENTITY_CHOICES_KEY], unlockedIdentityKey(), originator);
    let hadOldGrant = false;
    const store = accountContext?.permissionStore;
    if (seed && store && !choice) {
      const forms = [...new Set([identitySite(originator), normalizeOriginator(originator)])].filter(Boolean);
      const lists = await Promise.all(forms.map((o) => store.listGrants({ originator: o }).catch(() => [])));
      hadOldGrant = grantedBefore(lists.flat(), seed.since);
    }
    return identityStatus({ originator, choice, seed, hadOldGrant });
  } catch (error) {
    console.warn('[background] identity status unreadable; asking:', error);
    return 'new';
  }
};
/** One pair sheet at a time per pair: calls that arrive while it is open share its answer. */
const framePairAsks = new Map<string, Promise<void>>();
/** Messages already let through the pair gate (by object identity, never by anything a page can set). */
const framePairPassed = new WeakSet<object>();
/** Messages already let through the Block-this-site gate in onRuntimeMessage (same pattern as framePairPassed). */
const siteBlockPassed = new WeakSet<object>();
let framePairCounter = 0;
/**
 * "Let <frame> use your wallet inside <top>?" The first spend/sign from a new (frame, top) pair. Rides the reconnect
 * request plumbing (RECONNECT_ID_PREFIX: answered here, never sent to the permission manager, never a grant).
 */
/** A refused sign-in: logged, and one line to the person (services/signInRefused.ts). */
const noteSignInRefused = (r: SignInRefused | null) =>
  tellSignInRefused(r, (message) => {
    void chrome.notifications?.create('bwx-sign-in-refused', {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: APP_NAME,
      message,
    });
  });

const askFramePair = (originator: string, topHost: string): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const requestID = `${RECONNECT_ID_PREFIX}frame-${Date.now().toString(36)}-${(framePairCounter++).toString(36)}`;
    const request = {
      requestID,
      type: 'protocol',
      originator,
      protocolID: [1, IDENTITY_SHEET_LINE],
      counterparty: 'self',
      reconnect: true,
      framePair: topHost,
      reason: `Use your wallet inside ${topHost}`,
    } as unknown as BundledRequest & BundleRequest;
    pendingPermissionRequests.set(requestID, { request, resolve, reject });
    permissionBundler.add(request);
  });

// Pending wallet initialization waiters (for ensureWallet when service worker wakes without passKey)
const pendingWalletWaiters: {
  resolve: (wallet: WalletInterface) => void;
  reject: (error: Error) => void;
}[] = [];

/**
 * Gated dApp calls (sign, spend, reveal) waiting for the user to confirm a
 * registered USB key is present. One prompt serves every call queued behind it.
 */
const pendingUsbChecks = new Map<
  string,
  { request: UsbCheckRequest; resolve: () => void; reject: (e: Error) => void }
>();
let usbCheckInFlight: Promise<void> | null = null;
/** No prompt window can answer: refuse every waiting call rather than hold them forever. */
const failPendingUsbChecks = (message: string) => {
  for (const pending of pendingUsbChecks.values()) pending.reject(new Error(message));
  pendingUsbChecks.clear();
};
/** A confirm prompt nobody answers must not hold dApp and popup calls open indefinitely. */
const USB_CHECK_TIMEOUT_MS = 3 * 60_000;

/**
 * Streaming spending grants (services/streamGrants.ts, bMovies watch-to-pay). State lives in chrome.storage.local;
 * every write goes through one queue so a tick's spend and a revoke never overwrite each other.
 */
let streamWrites: Promise<unknown> = Promise.resolve();
const readStreamState = async (): Promise<StreamState> => {
  const got = await chrome.storage.local.get(STREAM_GRANTS_KEY).catch(() => ({}) as Record<string, unknown>);
  return parseStreamState((got as Record<string, unknown>)[STREAM_GRANTS_KEY]);
};
const updateStreamState = <T>(fn: (s: StreamState) => { state?: StreamState; result: T }): Promise<T> => {
  const run = streamWrites.then(async () => {
    const out = fn(await readStreamState());
    if (out.state) await chrome.storage.local.set({ [STREAM_GRANTS_KEY]: tidy(out.state, Date.now()) });
    return out.result;
  });
  streamWrites = run.catch(() => undefined);
  return run;
};
/**
 * One sheet for a pinned site's paid action (services/pinnedMint.ts). protocolCalls: protocol calls each site has
 * running. deferredEncrypts: rate cap for self-encrypts let through. mintIntents: the mint createAction running per
 * site (spendSeen once its spend reached a sheet; after that nothing more is let through). mintBundles: the sheet
 * words for a bundle holding a mint's spend.
 */
const protocolCalls = new ProtocolCalls();
const deferredEncrypts = new DeferredEncrypts();
const mintIntents = new Map<string, MintIntent & { spendSeen?: boolean }>();
const mintBundles = new Map<string, MintSheet>();

/** One in-flight stream-approved createAction per originator (see StreamPass). */
type StreamPassRun = StreamPass & { holdId: string; settled?: boolean; done: Promise<void>; finish: () => void };
const streamPasses = new Map<string, StreamPassRun>();
/** Swap a pass's budget hold for what it really spent (or drop it with proof nothing went out). Once per pass. */
const settleStreamPass = (pass: StreamPassRun, spend: { at: number; sats: number; txid?: string } | NotSentProof) => {
  if (pass.settled) return Promise.resolve();
  pass.settled = true;
  return updateStreamState((st) => ({
    state: settleHold(st, pass.grantId, pass.holdId, spend),
    result: undefined,
  })).catch((e: unknown) => console.warn('[createAction] stream hold not settled:', e));
};
/**
 * Has a signed payment reached this account's storage since now? Yes whenever it can't be counted: no processAction to
 * watch, or the open account is not the one this call signs with.
 */
const reachedStorage = (ctx: typeof accountContext, w: WalletInterface, starts: () => number): (() => boolean) => {
  const storage = ctx?.storage as { processAction?: unknown } | undefined;
  if (ctx?.wallet !== w || typeof storage?.processAction !== 'function') return () => true;
  const before = starts();
  return () => starts() > before;
};
/** Sites waiting on the "Allow <site> to stream up to $X/hour" sheet. */
const pendingStreamGrantRequests = new Map<
  string,
  { request: StreamGrantPrompt; resolve: (capSatsPerHour: number | null) => void }
>();
/** Sites waiting on the "Lock N posts to you" sheet (services/mintPrivateSite.ts). Resolves true only on Allow. */
const pendingMintPrivateRequests = new Map<string, { request: MintPrivatePrompt; resolve: (allow: boolean) => void }>();
/** Sites waiting on the Twetch sign-in / post sheet (services/twetchSite.ts). Resolves true only on Allow. */
const pendingTwetchRequests = new Map<string, { request: TwetchPrompt; resolve: (allow: boolean) => void }>();
/** bChatX / bit-sign waiting on the link-addresses sheet (services/proveHoldingsSite.ts). True only on Allow. */
const pendingProveHoldings = new Map<string, { request: ProveHoldingsPrompt; resolve: (allow: boolean) => void }>();
/** Another site waiting on the document-keys warning (services/outsiderWarning.ts). True only on a typed Allow. */
const pendingOutsiders = new Map<string, { request: OutsiderPrompt; shown: () => void; resolve: (allow: boolean) => void }>();
/** bChatX waiting on the swap sheet (services/swapSite.ts). Resolves true only on Approve. */
const pendingSwapRequests = new Map<string, { request: SwapPrompt; resolve: (allow: boolean) => void }>();
/** A family site waiting on the theme offer sheet (services/themeOfferSite.ts). Resolves with the user's answer. */
const pendingThemeOffers = new Map<string, { request: ThemeOfferPrompt; resolve: (a: ThemeOfferResult) => void }>();
const failPendingStreamGrants = () => {
  for (const p of pendingStreamGrantRequests.values()) p.resolve(null);
  pendingStreamGrantRequests.clear();
  // The private-mint sheet too: lock, account switch or a closed window answers "declined".
  for (const p of pendingMintPrivateRequests.values()) p.resolve(false);
  pendingMintPrivateRequests.clear();
  for (const p of pendingTwetchRequests.values()) p.resolve(false);
  pendingTwetchRequests.clear();
  for (const p of pendingSwapRequests.values()) p.resolve(false);
  pendingSwapRequests.clear();
  for (const p of pendingProveHoldings.values()) p.resolve(false);
  pendingProveHoldings.clear();
  for (const p of pendingOutsiders.values()) p.resolve(false);
  pendingOutsiders.clear();
  for (const p of pendingThemeOffers.values()) p.resolve('declined');
  pendingThemeOffers.clear();
};

/**
 * A master backup closes the live wallet and walks every account's storage
 * in turn. Nothing else may bring a wallet up meanwhile: a dApp call landing
 * then would initialise whichever account the export had selected last.
 */
let masterBackupInFlight = false;
/** Wallet requests that land during the backup wait here; released once the original account is open again. */
const masterBackupGate = createMasterBackupGate();

const pendingGroupedPermissionRequests = new Map<
  string,
  {
    request: GroupedPermissionRequest;
    resolve: () => void;
    reject: (error: Error) => void;
  }
>();

const pendingCounterpartyPermissionRequests = new Map<
  string,
  {
    request: CounterpartyPermissionRequest;
    resolve: () => void;
    reject: (error: Error) => void;
  }
>();

/**
 * The site already has MAX_PENDING_SHEETS_PER_SITE sheets waiting (services/promptQueue.ts): the refusal for one more,
 * else null. Every sheet map counts. Call it right before the sheet's map entry is added, with no await in between,
 * so a burst of calls cannot all pass the count before any of them is added.
 */
const sheetRoomError = (originator: string | undefined): Error | null => {
  if (!originator || originator === ADMIN_ORIGINATOR) return null;
  const count = pendingSheetsFor(
    [
      pendingPermissionRequests,
      pendingGroupedPermissionRequests,
      pendingCounterpartyPermissionRequests,
      pendingStreamGrantRequests,
      pendingMintPrivateRequests,
      pendingTwetchRequests,
      pendingProveHoldings,
      pendingOutsiders,
      pendingSwapRequests,
      pendingThemeOffers,
    ] as Iterable<Map<string, { request: { originator?: string } }>>,
    originator,
    sameSite,
  );
  const reason = sheetQueueFullReason(count, siteKey(originator), APP_NAME);
  return reason ? internalRefusal(reason) : null;
};

let popupWindowId: number | undefined;
let denyAllPendingPrompts: () => void = () => undefined;
let denyPrompts: (which: (p: PlacedPrompt) => boolean, from?: { kind: PromptKind; requestID: string }[]) => void = () =>
  undefined;
/** Show these prompts again, wherever they can be shown now. Set in the worker. */
let showAgain: (which: (p: PlacedPrompt) => boolean) => void = () => undefined;
/** Deny every open permission sheet, leaving sites that wait for an unlock waiting (the account is changing). */
let denyPermissionSheets: (reason: string) => void = () => undefined;
/** Deny the open prompts of one originator (its grants were just revoked: Forget, unpair, lapse). */
let denyPendingPromptsFor: (originator: string) => void = () => undefined;

// bWalletX: when the wallet's side panel is open, approval prompts render inside it (an overlay of
// prompt.html) instead of a separate popup window (owner, 6 Oct 2026). panelWindows are the open side panels and
// their browser windows; a panel gets only what was asked from its own window (services/promptPlace.ts). The wallet's
// own window remains the fallback.
const hasSidePanel = (): boolean => !!(chrome as unknown as { sidePanel?: unknown }).sidePanel;
const panelWindows = new Map<chrome.runtime.Port, number>();
/** Where each waiting prompt was put, and what each surface is showing (set when it loads the payload). */
const placed = new Map<string, Surface>();
const shownOn = new Map<Surface, ShownPrompt>();
// Set when the background opened the side panel itself: the prompt shows once the panel connects.
let panelPromptOnConnect: { kind: PromptKind; requestID?: string; on: Surface } | undefined;
/** The browser window the person last used, when Chrome has said. */
let focusedWindowId: number | undefined;
/** Tabs the unlock screen was already shown for, so more calls from one don't keep pulling it to the front. */
const unlockAskedFor = new Set<number>();

// In-page sheet (docs/ONE-SHEET-PERMISSIONS.md §3d): prompt.html in an iframe the content script puts over
// the site, used when the side panel is closed and Chrome won't open it without a click in the wallet.
/** Which tab each waiting call came from: one site can be open in a tab and as an app (services/promptPlace.ts). */
const askingTabs = new AskingTabs(normalizeOriginator);
/** A call whose own page is still there may be asked again when another page's going ended its sheet; not for ever. */
const ASK_AGAIN_MAX = 5;
const askedAgain = new WeakMap<object, number>();
const askAgain = (call: unknown): boolean => {
  if (!call || typeof call !== 'object' || !askingTabs.isWaiting(call)) return false;
  const times = askedAgain.get(call) ?? 0;
  askedAgain.set(call, times + 1);
  return times < ASK_AGAIN_MAX;
};
/** Chrome's own word for whether a window is an installed app's: true in fullscreen too. A window never changes type. */
const appWindows = new Map<number, Promise<boolean>>();
const isAppWindow = (windowId: number): Promise<boolean> => {
  let known = appWindows.get(windowId);
  if (!known) {
    const get = chrome.windows?.get as ((id: number) => Promise<{ type?: string }>) | undefined;
    known = get ? get(windowId).then((w) => w?.type === 'app', () => false) : Promise.resolve(false);
    appWindows.set(windowId, known);
  }
  return known;
};
/** window.CWI.openWallet(): one limit for every site (services/openWalletSite.ts). */
const openWalletLimiter = new OpenWalletLimiter();
// Chrome 142 and later says so itself; before that the panel's port going is what tells.
(chrome as unknown as { sidePanel?: { onClosed?: { addListener: (f: (i: { windowId: number }) => void) => void } } }).sidePanel?.onClosed?.addListener(
  ({ windowId }) => walletToggle.panelClosed(windowId),
);
/** The same for the wallet's own windows. */
const waitsInWindow = (): boolean =>
  promptIn((at) => at === 'window') || (!hasSidePanel() && hasQueuedDappUi()) || (pendingWalletWaiters.length > 0 && unlockPlaces().window);
/** Something in that window's panel waits for the person: a site's button may not close it. */
const waitsInPanel = (windowId: number): boolean => {
  const on = panelSurface(windowId);
  return (
    panelPromptOnConnect?.on === on ||
    promptIn((at) => at === on) ||
    unlockWaitsIn(on) ||
    pendingPrompts().some((p) => mayShowOn(on, p))
  );
};
let inPageSheet: { tabId: number; token: string; page?: string; doc?: string } | undefined;
/**
 * A tab's page closed or loaded again (`left`: closed, or another site; `now`: the new page, when it is what told us):
 * what waited for it ends. Set in the worker.
 */
let pageGone: (tabId: number, left: boolean, now?: string, at?: string) => void = () => undefined;
const sheetPage = new SheetPage({
  sheet: () => inPageSheet,
  ask: (tabId, token) => chrome.tabs.sendMessage(tabId, { action: SHEET_THERE_ACTION, token }, { frameId: 0 }),
  loading: async (tabId) => (await chrome.tabs.get(tabId)).status === 'loading',
  gone: (tabId) => pageGone(tabId, false),
});
/** Tabs whose page hid an in-page sheet (services/inPageTamper.ts): their prompts use the wallet's window from now on. */
const inPageTamperedTabs = new Set<number>();
const hideInPageSheet = () => {
  if (!inPageSheet) return;
  const { tabId } = inPageSheet;
  inPageSheet = undefined;
  shownOn.delete('sheet');
  chrome.tabs?.sendMessage(tabId, { action: 'BWX_INPAGE_SHEET_HIDE' }).catch(() => undefined);
};
// Connected-site themes (mobile/theme/connectTheme.ts, docs/SITE-THEME.md "The whole view"): the open panel wears the
// site of the tab in front, the bundled pack its page declared or its own theme file, and goes back to the person's own
// theme on any other tab. A connected site whose page said nothing is looked up (services/siteLookTab.ts).
const siteLook = new SiteLook<AccentId>({
  front: async () => {
    try {
      return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    } catch {
      return undefined;
    }
  },
  watched: () => activePopupPorts.size > 0,
  connected: (site) => connectedNow(normalizeOriginator(site), true),
  ask: (tabId) => chrome.tabs.sendMessage(tabId, { action: SITE_LOOK_ASK_ACTION }, { frameId: 0 }),
  show: (look) => postToPanels({ action: 'SITE_THEME', ...look }),
});
const pushSiteTheme = (force = false, askAgain = false) => siteLook.push(force, askAgain);
chrome.tabs?.onActivated?.addListener(() => void pushSiteTheme());
chrome.windows?.onFocusChanged?.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) focusedWindowId = windowId;
  void pushSiteTheme();
});
chrome.tabs?.onRemoved?.addListener((tabId) => {
  inPageTamperedTabs.delete(tabId);
  pageGone(tabId, true); // first: it needs to know who asked
  askingTabs.forgetTab(tabId);
  if (roomTabs.delete(tabId)) postToPanels({ action: ROOM_TAB_ACTION, closed: true, tabId });
  siteLook.left(tabId);
});
chrome.tabs?.onUpdated?.addListener((tabId, info, tab) => {
  if (info.url || info.status === 'loading') {
    const page = pageOrigin(info.url ?? tab?.url);
    const left = askingTabs.leaves(tabId, page);
    if (left) pageGone(tabId, true); // first: it needs to know who asked
    askingTabs.navigated(tabId, page);
  }
  // The same site: its page may have loaded again, or only changed its address or a frame (services/sheetPage.ts).
  if (info.url || info.status) void sheetPage.check(tabId);
  // Its page is all there: one that calls nothing is asked for the pack it names, if its site is connected.
  if (info.status === 'complete') void pushSiteTheme(false, true);
  if (info.status !== 'loading') return;
  // A same-origin navigation (bmarketx.com → /my right after sign-in) keeps the site's look and moves to the new
  // path (mobile/theme/tabSiteNav.ts); another origin forgets it, and that page declares again once it connects.
  const nav = siteAfterNavigation(siteLook.originOf(tabId), info.url ?? tab?.url);
  if (nav.keep) siteLook.moved(tabId, nav.path);
  else siteLook.left(tabId);
});
/** Tabs that announced a game room's live video (gameRoomLive.ts), so a closed one clears the panel's chip. */
const roomTabs = new Set<number>();
const postToPanels = (msg: unknown) =>
  activePopupPorts.forEach((p) => {
    try {
      p.postMessage(msg);
    } catch {
      /* panel closing */
    }
  });
/** To the side panel in one browser window. */
const postToPanel = (on: Surface, ...msgs: unknown[]) => {
  for (const [port, windowId] of panelWindows) {
    if (panelSurface(windowId) !== on) continue;
    for (const m of msgs)
      try {
        port.postMessage(m);
      } catch {
        /* panel closing */
      }
  }
};
// Always tell an open panel to drop its prompt overlay: a stale one (its request gone) would otherwise sit over
// the panel's own screens, e.g. hiding the unlock screen a waiting site needs.
const hidePanelPrompt = (on: Surface) => {
  shownOn.delete(on);
  postToPanel(on, { action: 'HIDE_PROMPT_PANEL' });
};
const hidePanelPrompts = () => {
  for (const windowId of panelWindows.values()) hidePanelPrompt(panelSurface(windowId));
};
const showInPanel = (on: Surface, { kind, requestID }: { kind: PromptKind; requestID?: string }) => {
  placed.set(promptKey({ kind, requestID }), on);
  postToPanel(on, { action: 'SHOW_PROMPT_PANEL', kind, requestID, on });
};
const promptIn = (test: (s: Surface) => boolean): boolean =>
  [...placed].some(([key, at]) => test(at) && surfaceLive(at) && pendingKeys().has(key));
const surfaceLive = (s: Surface): boolean =>
  s === 'window'
    ? true
    : s === 'sheet'
      ? !!inPageSheet
      : [...panelWindows.values()].some((w) => panelSurface(w) === s) || panelPromptOnConnect?.on === s;
const isPromptPending = (p: PlacedPrompt): boolean => !!getPendingPromptPayloadRaw(p.kind, p.requestID);

/** The tabs a prompt was asked from: none when nobody is known to have (the wallet's own pages). */
const askersFor = (kind: string, requestID?: string): Asker[] => {
  if (!requestID) return [];
  if (kind === 'bundle') {
    const bundle = permissionBundler.get(requestID);
    return bundle
      ? allAskers(bundle.items.map((i) => lineAskers(i.requestID, bundle.originator)))
      : [];
  }
  if (kind === 'permission') return lineAskers(requestID, promptRequest(kind, requestID)?.originator);
  const asked = promptRequest(kind, requestID);
  return askingTabs.askersOf(asked, asked?.originator);
};
/** Who asked for one permission request: the calls that can have asked for just that (services/lineCalls.ts). */
const lineAskers = (requestID: string, site: string | undefined): Asker[] => {
  const pending = pendingPermissionRequests.get(requestID);
  return askingTabs.askersOf(pending, site, pending && couldAsk(pending.request));
};
/** A payment, a signature, a swap…: never kept or moved for another page (services/promptPlace.ts endsWithPage). */
const PLAIN_PROMPTS: ReadonlySet<string> = new Set(['groupedPermission', 'counterpartyPermission', 'themeOffer']);
const isLasting = (kind: string, requestID: string): boolean => {
  if (kind === 'bundle') return (permissionBundler.get(requestID)?.items ?? []).some(hasLastingAnswer);
  if (kind !== 'permission') return !PLAIN_PROMPTS.has(kind);
  const r = pendingPermissionRequests.get(requestID)?.request;
  return !!r && hasLastingAnswer(r as BundledRequest & BundleRequest);
};
/** Who asked for the lasting part of a prompt, when it has one. */
const lastingAskers = (kind: string, requestID: string): Asker[] => {
  if (kind !== 'bundle') return isLasting(kind, requestID) ? askersFor(kind, requestID) : [];
  const bundle = permissionBundler.get(requestID);
  const lines = bundle?.items.filter(hasLastingAnswer) ?? [];
  return allAskers(lines.map((i) => lineAskers(i.requestID, bundle?.originator)));
};
/** Those of them whose page or frame is no longer there. */
const goneAskers = async (askers: Asker[]): Promise<Asker[]> => {
  const there = await Promise.all(
    askers.map(({ tabId, at }) =>
      at
        ? pageThere(() => chrome.tabs.sendMessage(tabId, { action: PAGE_THERE_ACTION }, { documentId: at } as object))
        : true,
    ),
  );
  return askers.filter((_, i) => !there[i]);
};
/** Allows already checked against their page (services/pageThere.ts). */
const pageChecked = new WeakSet<object>();
/** The waiting request itself, the same object each time (a 1Sat prompt is wrapped anew). */
const promptRequest = (kind: string, requestID: string): { originator?: string } | undefined => {
  const payload = getPendingPromptPayloadRaw(kind, requestID) as { originator?: string; request?: object } | undefined;
  return payload?.request ?? payload;
};
/** The waiting entries behind a prompt: each line of a site's sheet, or the one request. */
const promptEntries = (kind: string, requestID: string): object[] =>
  (kind === 'bundle'
    ? (permissionBundler.get(requestID)?.items ?? []).map((i) => pendingPermissionRequests.get(i.requestID))
    : [kind === 'permission' ? pendingPermissionRequests.get(requestID) : promptRequest(kind, requestID)]
  ).filter((e): e is NonNullable<typeof e> => !!e);
const siteOfPrompt = (kind: string, requestID: string): string | undefined =>
  kind === 'bundle' ? permissionBundler.get(requestID)?.originator : promptRequest(kind, requestID)?.originator;
/** How long a call may wait before the sheet it may be waiting behind, in another window, is brought forward. */
const SAME_QUESTION_MS = 1000;
/** The panel or sheet a prompt with no place yet belongs in, if it is open. */
const belongsIn = (kind: string, requestID?: string): Surface | undefined => {
  if (!hasSidePanel()) return undefined;
  const askers = askersFor(kind, requestID);
  const panel = panelFor(askers, [...panelWindows.values()], focusedWindowId);
  if (panel) return panel;
  return inPageSheet && sheetTab(kind, requestID)?.tabId === inPageSheet.tabId ? 'sheet' : undefined;
};
/**
 * The tab whose page may have this prompt as a sheet over it, or undefined: then it goes to the wallet's own window. The
 * one rule for every place a sheet is chosen, opened, reused or answered from. Not for
 *  - a prompt asked from two tabs, or by nobody known; or a security key check (a page can't reach the key),
 *  - a site framed by a parent outside the family: the sheet would lie in the parent's page, which could cover it
 *    (services/frameAccess.ts); a prompt that names no site can't be told apart from one,
 *  - a tab whose page hid a sheet once (services/inPageTamper.ts),
 *  - a tab that has gone to another site since it asked.
 */
const sheetTab = (kind: string, requestID?: string): Asker | undefined => {
  const askers = askersFor(kind, requestID);
  const site = requestID ? promptRequest(kind, requestID)?.originator : undefined;
  if (kind === 'usbCheck' || askers.length !== 1 || !site) return undefined;
  if (framedContext.framedByStranger(site, Date.now())) return undefined;
  if (inPageTamperedTabs.has(askers[0].tabId) || !askingTabs.stillThere(askers[0])) return undefined;
  return askers[0];
};
const mayShowOn = (on: Surface, p: PlacedPrompt): boolean =>
  mayShow(
    on,
    placed.get(promptKey(p)),
    (s) => surfaceLive(s) && (s !== 'sheet' || sheetTab(p.kind, p.requestID)?.tabId === inPageSheet?.tabId),
    () => belongsIn(p.kind, p.requestID),
  );

/** Where the password must be asked for: the panels of the windows that are waiting, and the wallet's own window. */
const unlockPlaces = (): { panels: Surface[]; window: boolean; tabs: number[] } => {
  const open = [...panelWindows.values()];
  const waiting = askingTabs.waiting();
  if (!waiting.length) {
    const panel = panelFor([], open, focusedWindowId);
    return { panels: panel ? [panel] : [], window: !panel, tabs: [] };
  }
  const outside = waiting.filter((a) => !panelFor([a], open, undefined));
  const panels = new Set(waiting.flatMap((a) => panelFor([a], open, undefined) ?? []));
  return { panels: [...panels], window: outside.length > 0, tabs: outside.map((a) => a.tabId) };
};
const unlockWaitsIn = (on: Surface): boolean =>
  pendingWalletWaiters.length > 0 && !walletSetupActive && unlockPlaces().panels.includes(on);

// In-flight dApp CWI requests that may have opened (or reused) the floating popup.
let inFlightDappRequests = 0;

// Window ids the background closed itself. windows.onRemoved treats any other
// close of the prompt window as the user dismissing it and denies every pending
// prompt; a background-initiated close already checked that nothing was pending.
const selfClosedWindowIds = new Set<number>();

const hasQueuedDappUi = (): boolean =>
  pendingUsbChecks.size > 0 ||
  pendingStreamGrantRequests.size > 0 ||
  pendingMintPrivateRequests.size > 0 ||
  pendingTwetchRequests.size > 0 ||
  pendingProveHoldings.size > 0 ||
  pendingOutsiders.size > 0 ||
  pendingPermissionRequests.size > 0 ||
  pendingGroupedPermissionRequests.size > 0 ||
  pendingCounterpartyPermissionRequests.size > 0 ||
  getPendingOneSatPrompt() !== undefined;

/**
 * Close only the prompt surface we opened (utils/promptCloseTarget.ts): our popup window when every tab in it
 * is ours, else just the prompt tab, and an in-page sheet is hidden. Never a window holding other tabs.
 */
const closePromptSurface = async (windowId: number | undefined, sender?: chrome.runtime.MessageSender) => {
  let window: chrome.windows.Window | undefined;
  if (windowId !== undefined) window = await chrome.windows.get(windowId, { populate: true }).catch(() => undefined);
  const target = promptCloseTarget({
    windowId,
    window,
    senderTab: sender?.tab,
    senderFrameId: sender?.frameId,
    extOrigin: chrome.runtime.getURL(''),
    promptUrl: chrome.runtime.getURL('prompt.html'),
  });
  if (target.type === 'window') {
    selfClosedWindowIds.add(target.windowId);
    removeWindow(target.windowId);
  } else if (target.type === 'tab') {
    await chrome.tabs.remove(target.tabId).catch(() => undefined);
  } else if (target.type === 'sheet') {
    chrome.tabs?.sendMessage(target.tabId, { action: 'BWX_INPAGE_SHEET_HIDE' }).catch(() => undefined);
  }
  if (windowId !== undefined && windowId === popupWindowId) {
    popupWindowId = undefined;
    chrome.storage.local.remove('popupWindowId');
  }
};

const closeDappPopup = (): void => {
  hidePanelPrompts();
  hideInPageSheet();
  if (!popupWindowId) return;
  const id = popupWindowId;
  popupWindowId = undefined;
  chrome.storage.local.remove('popupWindowId');
  void closePromptSurface(id);
};

/**
 * Close the floating dApp popup when no permission/approval UI is queued.
 * Ignores in-flight CWI work so unlock and permission screens dismiss as
 * soon as their UI is done; a later prompt reopens via showPromptUi.
 * Never touches the browser-action popup (activePopupPorts).
 */
/**
 * Until this time, nothing closes the dApp popup on its own: a sheet is showing why an answer was refused
 * ("This request changed while you were answering…"). The sheet closes it itself (CLOSE_PROMPT_WINDOW).
 */
let holdPopupOpenUntil = 0;
const STALE_NOTICE_MS = 5000;

const closeDappPopupIfNoUi = (): void => {
  if (Date.now() < holdPopupOpenUntil) return;
  if (!popupWindowId && !panelWindows.size && !inPageSheet) return;
  if (pendingWalletWaiters.length > 0) return;
  if (hasQueuedDappUi()) return;
  closeDappPopup();
};

/**
 * Close the floating dApp popup only when fully idle: no queued UI, no
 * unlock waiters, and no in-flight dApp CWI requests.
 */
const closeDappPopupIfIdle = (): void => {
  if (Date.now() < holdPopupOpenUntil) return;
  if (!popupWindowId && !panelWindows.size && !inPageSheet) return;
  if (inFlightDappRequests > 0) return;
  if (pendingWalletWaiters.length > 0) return;
  if (hasQueuedDappUi()) return;
  closeDappPopup();
};

/** Look up a queued prompt payload for the prompt window by kind/requestID. */
const getPendingPromptPayload = (kind: string, requestID?: string): unknown => {
  const payload = getPendingPromptPayloadRaw(kind, requestID);
  // A site seen inside another site's frame: its sheets name the parent(s) too (services/frameAccess.ts).
  if (payload && typeof payload === 'object' && requestID) {
    const tops = framedContext.topsFor(promptRequest(kind, requestID)?.originator, Date.now());
    if (tops.length) return { ...(payload as object), embeddedIn: tops };
  }
  return payload;
};
const getPendingPromptPayloadRaw = (kind: string, requestID?: string): unknown => {
  switch (kind) {
    case 'permission':
      return requestID ? pendingPermissionRequests.get(requestID)?.request : undefined;
    case 'bundle': {
      const bundle = requestID ? permissionBundler.get(requestID) : undefined;
      const mint = bundle ? mintBundles.get(bundle.id) : undefined;
      return bundle
        ? { bundleID: bundle.id, originator: bundle.originator, items: bundle.items, ...(mint ? { mint } : {}) }
        : undefined;
    }
    case 'groupedPermission':
      return requestID ? pendingGroupedPermissionRequests.get(requestID)?.request : undefined;
    case 'counterpartyPermission':
      return requestID ? pendingCounterpartyPermissionRequests.get(requestID)?.request : undefined;
    case 'oneSatPermission':
      return getPendingOneSatPrompt(requestID);
    case 'usbCheck':
      return requestID ? pendingUsbChecks.get(requestID)?.request : undefined;
    case 'streamGrant':
      return requestID ? pendingStreamGrantRequests.get(requestID)?.request : undefined;
    case 'mintPrivate':
      return requestID ? pendingMintPrivateRequests.get(requestID)?.request : undefined;
    case 'twetch':
      return requestID ? pendingTwetchRequests.get(requestID)?.request : undefined;
    case 'swap':
      return requestID ? pendingSwapRequests.get(requestID)?.request : undefined;
    case 'outsider':
      return requestID ? pendingOutsiders.get(requestID)?.request : undefined;
    case 'proveHoldings':
      return requestID ? pendingProveHoldings.get(requestID)?.request : undefined;
    case 'themeOffer':
      return requestID ? pendingThemeOffers.get(requestID)?.request : undefined;
    default:
      return undefined;
  }
};

/** Every queued prompt, in the order they are shown. */
const pendingPrompts = (): { kind: PromptKind; requestID: string }[] => {
  const all = (kind: PromptKind, ids: Iterable<string>) => [...ids].map((requestID) => ({ kind, requestID }));
  return [
    // A key check is holding up a call that already passed permission: first.
    ...all('usbCheck', pendingUsbChecks.keys()),
    ...all('streamGrant', pendingStreamGrantRequests.keys()),
    ...all('swap', pendingSwapRequests.keys()),
    ...all('mintPrivate', pendingMintPrivateRequests.keys()),
    ...all('proveHoldings', pendingProveHoldings.keys()),
    ...all('outsider', pendingOutsiders.keys()),
    ...all('twetch', pendingTwetchRequests.keys()),
    ...all('themeOffer', pendingThemeOffers.keys()),
    ...all('bundle', permissionBundler.list().map((b) => b.id)),
    // Not one that is a line on a sheet, or waits for the site's next one, while a sheet can still show it.
    ...(permissionBundler.list().length ? [] : all('permission', pendingPermissionRequests.keys())),
    ...all('groupedPermission', pendingGroupedPermissionRequests.keys()),
    ...all('counterpartyPermission', pendingCounterpartyPermissionRequests.keys()),
    ...all('oneSatPermission', pendingOneSatPromptIDs()),
  ];
};
// A site's request on screen may be a payment: no backup push is begun meanwhile (services/aboutToPay.ts).
aboutToPay.alsoWhile(() => pendingPrompts().length > 0);
const pendingKeys = (): Set<string> => new Set(pendingPrompts().map(promptKey));

/** The oldest queued prompt that this surface may show, if any. */
const getNextPendingPrompt = (on: Surface = 'window'): { kind: PromptKind; requestID: string } | undefined => {
  const next = pendingPrompts().find((p) => mayShowOn(on, p));
  if (next?.kind === 'bundle') permissionBundler.flush(next.requestID); // the sheet is asking now: no need to wait out the merge window
  return next;
};

/** Read the user's configured lock timeout in ms (Infinity = Never, the default). */
const getInactivityLimit = () => chromeStorageService.getLockTimeout();

// Periodic inactivity check — destroys decrypted keys when session expires.
// This runs even when the popup is closed, ensuring keys don't linger in the service worker.
chrome.alarms.create('inactivity-lock', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'inactivity-lock' || !accountContext) return;
  await chromeStorageService.getAndSetStorage();
  const { lastActiveTime } = chromeStorageService.getCurrentAccountObject();
  // Never (the default): only a deliberate lock, which writes lastActiveTime 0, gets here.
  if (isSessionExpired(lastActiveTime, getInactivityLimit())) {
    console.log('[background] Inactivity detected — wallet gone, clearing passKey');
    dropWalletContext('inactivity');
    await chromeStorageService.clearPassKey();
    await chromeStorageService.update({ isLocked: true });
  }
});

// Keep the address sync running while the wallet is open (services/addressResync.ts): a payment that lands while
// the wallet is open shows within about a minute, not only after a refresh or unlock. Quiet (no spinner); shares
// one in-flight run with the startup sync and the refresh button. On web and phones (chromeShim alarms) it skips
// while the page is hidden and runs straight away when the page comes back.
const maybeResyncAddresses = () => {
  const ctx = accountContext;
  if (
    !ctx ||
    !shouldResync({
      unlocked: true,
      hidden: pageHidden(),
      busy: ctx.addressSyncBusy(),
      lastFinishedAt: ctx.lastAddressSyncAt(),
      now: Date.now(),
    })
  )
    return;
  ctx.resyncAddresses({ quiet: true }).catch((err) => console.error('[background] address resync failed:', err));
};
/*
 * After a restore from the 12 words: the wallet looks for its own older change by itself (services/changeSearch.ts).
 * Once the first address check of this opening is done; then the timer, so a run cut off goes on and one that got no
 * answer is tried again. Does nothing at all for an account that wasn't just brought back. Never throws.
 */
let addressesChecked = -1;
let changeSearch: Promise<unknown> | null = null;
const lookForOlderChange = () => {
  const ctx = accountContext;
  const key = unlockedIdentityKey();
  const gen = lockGeneration;
  if (!ctx || !key || changeSearch || addressesChecked !== gen || storageSwitching()) return;
  const here = () => lockGeneration === gen && accountContext === ctx;
  const run = searchForChange({
    store: changeSearchStore(key),
    here,
    // Nor while an instant restore is still bringing the rest of them in.
    onDevice: () => ctx.storage.isActiveStorageProvider() && !ctx.snapshotLoading(),
    online: () => navigator.onLine !== false,
    run: (since) => ctx.recoverSeedChange(undefined, { restartFor: since, stop: () => !here() }),
    added: () => notifyBalanceUpdate(),
    onBattery: () => phoneOnBattery(),
    stopped: () => keepOnlyIds(key, seedChangeKV(key)),
  })
    .then((r) => (r === 'nothing' ? undefined : console.log('[changeSearch]', r)))
    .catch((e: unknown) => console.warn('[changeSearch]', e))
    .finally(() => {
      if (changeSearch === run) changeSearch = null;
    });
  changeSearch = run;
};
chrome.alarms.create(ADDRESS_RESYNC_ALARM, { periodInMinutes: ADDRESS_RESYNC_PERIOD_MINUTES });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ADDRESS_RESYNC_ALARM) return;
  maybeResyncAddresses();
  lookForOlderChange();
});
(globalThis as { document?: Document }).document?.addEventListener('visibilitychange', () => {
  if (pageHidden() === false) maybeResyncAddresses();
});

/*
 * Coins spent elsewhere (another device, same seed) stay "spendable" here until checked (services/autoCoinResync.ts).
 * A full check at most every 30 min, a light batched-index check at most every 5 min, per account (persisted). Runs
 * after unlock, on a timer, and when the app or popup comes to the front (COIN_CHECK_DUE), so the balance drops by
 * itself without REFRESH WALLET (owner, 29 Oct 2026: phone $3.47 vs extension $1.95, same account). Never throws.
 */
/** The self-check's build stamp (services/selfCheck.ts fingerprint): the version, and the commit where known. */
const selfCheckBuildId = () => {
  const commit = typeof __BUILD_COMMIT__ === 'string' ? cleanCommit(__BUILD_COMMIT__) : '';
  return commit ? `${manifestVersion()} · ${commit}` : manifestVersion();
};
const unlockedIdentityKey = (): string => {
  try {
    return chromeStorageService.getCurrentAccountObject().account?.pubKeys?.identityPubKey || '';
  } catch {
    return '';
  }
};
const selfCheckKv = {
  get: (k: string) => chrome.storage.local.get(k),
  set: (items: Record<string, unknown>) => chrome.storage.local.set(items),
};
/**
 * The coin check and its self-check result (services/selfCheck.ts createSelfCheckRunner): one run at a time, a call
 * while busy queues one follow-up, the result is stored per account and announced to open pages only while that
 * account is still the unlocked one.
 * foreground: the app/popup came to the front; with no run due, the biggest coins are still checked (≤ once a minute).
 * unlock: a light run when the last one is older than AUTO_RESYNC_UNLOCK_FLOOR_MS, else the stored result again.
 */
const runSelfCheck = createSelfCheckRunner<AccountContext>({
  kv: selfCheckKv,
  current: () => {
    const ctx = accountContext;
    const key = unlockedIdentityKey();
    return ctx && key ? { key, ctx } : null;
  },
  isCurrent: (key, ctx) => accountContext === ctx && unlockedIdentityKey() === key,
  run: (key, ctx, o, onRead) =>
    runAutoResyncIfDue(
      key,
      selfCheckKv,
      (cleared) => (accountContext === ctx ? autoResyncDeps(ctx, key, cleared, onRead) : Promise.resolve(null)),
      Date.now(),
      o,
    ),
  buildId: selfCheckBuildId,
  announce: (result) => {
    if (result.differsBySats || result.unsentHolds.count || result.stuckSyncs)
      console.warn('[background] self-check:', {
        differsBySats: result.differsBySats,
        mismatches: result.mismatchCount,
        unsentHolds: result.unsentHolds,
        stuckSyncs: result.stuckSyncs,
      });
    chrome.runtime.sendMessage({ action: SELF_CHECK_EVENT, data: result }).catch(() => undefined);
  },
  onChanged: (r) => {
    console.warn('[background] auto coin resync:', { released: r.released, restored: r.restored });
    notifyBalanceUpdate();
  },
  accounts: () =>
    Object.values(chromeStorageService.storage?.accounts ?? {})
      .map((a) => a?.pubKeys?.identityPubKey)
      .filter((k): k is string => !!k),
  onError: (err) => console.error('[background] auto coin resync failed:', err),
});
const maybeAutoCoinResync = (foreground = false, unlock = false): Promise<void> => runSelfCheck({ foreground, unlock });
// The connection is back: coins not checked for a day are checked at once, not at the next timer (spendingHold.ts).
globalThis.addEventListener?.('online', () => {
  const key = unlockedIdentityKey();
  if (key)
    void lastChecked(selfCheckKv, key)
      .then((at) => (checkedLately(at, Date.now()) ? undefined : maybeAutoCoinResync(false, true)))
      .catch(() => undefined);
});
chrome.alarms.create(AUTO_COIN_RESYNC_ALARM, { periodInMinutes: AUTO_RESYNC_LIGHT_GAP_MS / 60_000 });
chrome.alarms.onAlarm.addListener((alarm) => {
  // The wallet heal (coin check included) while the wallet is open and in front; paused when locked or hidden.
  if (alarm.name === AUTO_COIN_RESYNC_ALARM && pageHidden() !== true) void maybeHeal();
  // Coins from the backup waiting on the chain: their next try, even if the worker slept through its timer (16d D2).
  if (alarm.name === AUTO_COIN_RESYNC_ALARM) void accountContext?.admitBackupRows().catch(() => undefined);
  // Unsent payments (services/unsentExpiry.ts) are looked at again while the wallet stays open, not only at unlock: a
  // check the network or the Store couldn't answer (timeout, 429) is retried here instead of holding the coins until
  // the next unlock (13 Nov 2026). At most every 10 minutes (rate-limited inside); never while storage is switching.
  if (alarm.name === AUTO_COIN_RESYNC_ALARM && pageHidden() !== true) void maybeExpireUnsent();
});
const maybeExpireUnsent = async (): Promise<void> => {
  const ctx = accountContext;
  if (!ctx || storageSwitching()) return;
  try {
    const x = await ctx.expireUnsent(false, { storageBusy: storageSwitching });
    if (x.released.length || x.settled.length || x.lateSeen.length) {
      console.log('[background] nosend expiry:', x);
      notifyBalanceUpdate();
    }
  } catch (err) {
    console.warn('[background] nosend expiry failed:', err);
  }
};
/*
 * The wallet heals itself (services/walletHeal.ts, owner 14 Dec 2026): on unlock, on the 5-minute alarm and when the
 * app comes to the front, in every edition. Rules 3 and 4 (never-signed payments, broken records), the coin check
 * (rule 2) and, at most every 30 minutes, the missing-coins and broken-record lookups (rules 1 and 4b). Read only on
 * chain; never broadcasts. Paused while locked (no account), hidden (callers) or while storage is switching. Not due:
 * the plain coin check still runs with its own pacing, as before.
 */
let healRun: Promise<WalletHealResult | null> | null = null;
const readHealResult = async (): Promise<WalletHealResult | null> => {
  const key = unlockedIdentityKey();
  if (!key) return null;
  const k = healKey(key);
  return ((await chrome.storage.local.get(k))[k] as HealState | undefined)?.result ?? null;
};
const healAmount = (r: SelfCheckResult, kind: string): HealAmount => {
  const m = r.mismatches.filter((x) => x.kind === kind);
  return { count: m.length, sats: m.reduce((n, x) => n + x.sats, 0) };
};
const maybeHeal = (o: HealRunOptions = {}): Promise<WalletHealResult | null> => {
  if (healRun) return o.force ? healRun.then(() => maybeHeal(o)) : healRun;
  const ctx = accountContext;
  const key = unlockedIdentityKey();
  if (!ctx || !key) return Promise.resolve(null);
  if (storageSwitching()) return maybeAutoCoinResync(!!o.foreground, !!o.unlock).then(() => null);
  const run = (async () => {
    const hd = ctx.healDeps();
    const k = healKey(key);
    const r = await runWalletHeal(
      {
        now: Date.now,
        load: async () => ((await chrome.storage.local.get(k))[k] as HealState | undefined) ?? null,
        save: (st) => chrome.storage.local.set({ [k]: st }),
        isLocal: hd.isLocal,
        // "Wallet still loading": start the existing move to this device (its own backoff), never wait on it.
        moveToDevice: () => {
          const id = chromeStorageService.getCurrentAccountObject().account?.addresses.identityAddress;
          if (id && moveInBackoff(id)) return 'moving your wallet to this device (retrying shortly)';
          void ensureLocalForPayment(0).catch(() => false);
          return 'moving your wallet to this device';
        },
        records: () => ctx.repairNullTxids(),
        coins: async (ro) => {
          const before = await readSelfCheck(selfCheckKv, key);
          await maybeAutoCoinResync(!!ro.foreground || !!ro.force, !!ro.unlock);
          const after = await readSelfCheck(selfCheckKv, key);
          if (!after || after.checkedAt === before?.checkedAt) return null;
          return { markedSpent: healAmount(after, 'marked-spent'), restored: healAmount(after, 'restored') };
        },
        scan: hd.scan,
        restore: hd.restore,
        brokenRows: hd.brokenRows,
        scriptUtxos: hd.scriptUtxos,
        log: (m, d) => console.log(m, d ?? ''),
      },
      o,
    );
    if (!r) {
      await maybeAutoCoinResync(!!o.foreground, !!o.unlock);
      return null;
    }
    if (accountContext === ctx && unlockedIdentityKey() === key) {
      chrome.runtime.sendMessage({ action: HEAL_EVENT, data: r }).catch(() => undefined);
      if (healChanged(r)) notifyBalanceUpdate();
    }
    return r;
  })()
    .catch((err: unknown) => {
      console.error('[background] wallet heal failed:', err);
      return null;
    })
    .finally(() => {
      healRun = null;
    });
  healRun = run;
  return run;
};
(globalThis as { document?: Document }).document?.addEventListener('visibilitychange', () => {
  if (pageHidden() === false) void maybeHeal({ foreground: true });
  if (pageHidden() === false) void accountContext?.admitBackupRows().catch(() => undefined);
});

// Ring when the side panel is closed (services/callRinger.ts): every 30 s while unlocked and no
// panel or calls window is open, a notification per new incoming call; clicking opens the Calls window.
chrome.alarms.create(CALL_RING_ALARM, { periodInMinutes: 0.5 });
type OpenWallet = AccountContext['baseWallet'];
const signAsMe = async (base: OpenWallet, protocolID: [2, string], keyID: string, message: string): Promise<string> => {
  const data = Array.from(new TextEncoder().encode(message));
  const { signature } = await base.createSignature({ data, protocolID, keyID, counterparty: 'anyone' });
  return signature.map((b) => b.toString(16).padStart(2, '0')).join('');
};
/** The calls server, asked as the open account. */
const callsSigner = (base: OpenWallet) => ({
  identityKey: async () => (await base.getPublicKey({ identityKey: true })).publicKey,
  sign: (message: string) => signAsMe(base, [2, 'bwallet calls'], '1', message),
});
/** A calls server that doesn't answer in this long is treated as not reached: what matters is kept and sent again. */
const CALLS_WAIT_MS = 10_000;
const callsFetch = async (u: string, i?: RequestInit) =>
  fetch(await routeBchatUrl(u), { signal: AbortSignal.timeout(CALLS_WAIT_MS), ...i });
/** Is the site's leave to call as the open account still there? One that has only run out is: its session does too. */
const mayCallAs = async (app: string): Promise<boolean> => {
  const store = accountContext?.permissionStore;
  if (!store) return true; // not open yet: asked again
  const key = { type: 'basket', originator: normalizeOriginator(app), basket: CALL_SESSION_BASKET };
  return !!(await store.findGrant(key as never));
};
// Sessions of an account that isn't open are ended, and what couldn't be sent is sent again (services/callSession.ts).
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== CALL_RING_ALARM || !(await callSessions.all()).length) return;
  try {
    await chromeStorageService.getAndSetStorage();
    const { isLocked } = chromeStorageService.getCurrentAccountObject();
    await callSessions.tick(isLocked ? null : unlockedIdentityKey().toLowerCase() || null, mayCallAs);
  } catch (e) {
    console.warn('[background] call sessions not checked:', e instanceof Error ? e.message : e);
  }
});
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== CALL_RING_ALARM || !accountContext) return;
  const base = accountContext.baseWallet;
  try {
    const incoming = await fetchIncoming(callsFetch, callsSigner(base));
    const stored = await chrome.storage.session.get('bwxRungCalls').catch(() => ({}) as Record<string, unknown>);
    const seen = new Set<string>(Array.isArray(stored.bwxRungCalls) ? (stored.bwxRungCalls as string[]) : []);
    const fresh = callsToAnnounce(incoming, seen, activePopupPorts.size > 0);
    for (const c of fresh) {
      const n = callNotification(c);
      chrome.notifications?.create(n.id, n.options);
      seen.add(c.id);
    }
    if (fresh.length) await chrome.storage.session.set({ bwxRungCalls: [...seen].slice(-50) }).catch(() => undefined);
  } catch (e) {
    console.warn('[background] call ring check failed:', e instanceof Error ? e.message : e);
  }
});
chrome.notifications?.onClicked?.addListener((id) => {
  if (!id.startsWith(CALL_NOTIFICATION_PREFIX)) return;
  chrome.notifications.clear(id);
  openCallsWindow(chrome as never);
});

// Forward declarations for the prompt-window launchers (defined inside the
// isInServiceWorker block below).
let showPromptUi: (kind: PromptKind, requestID?: string, call?: object) => void = () => {
  console.warn('showPromptUi called before initialization');
};
/** `more`: another call while the password is already being asked for. */
let showUnlockUi: (more?: boolean) => void = () => {
  console.warn('showUnlockUi called before initialization');
};
// Prompt watchdog (services/promptWatchdog.ts): set up with the prompt UI in the service worker.
let watchPrompt: (p: WatchedPrompt) => void = () => undefined;
/** The request is on the card the person has in front of them (not queued behind it, not still being put together). */
const sheetOnScreen = (requestID: string): boolean => {
  const bundle = permissionBundler.findByRequest(requestID);
  return !!bundle && [...shownOn.values()].some((p) => p.kind === 'bundle' && p.requestID === bundle.id);
};
/** Permission sheets expire unanswered, but not while the person is going through one (services/sheetExpiry.ts). */
const sheetExpiry = new SheetExpiry((id) => {
  if (pendingPermissionRequests.has(id)) expireSpendRequest(id);
});
const expireUnanswered = (requestID: string, paying: boolean) => sheetExpiry.watch(requestID, paying);
// A payment sheet not answered within PROMPT_EXPIRY_MS expires (services/promptWatchdog.ts). Set in the worker.
let expireSpendRequest: (requestID: string, kind?: 'permission' | 'groupedPermission' | 'counterpartyPermission') => void =
  () => undefined;
/**
 * The phone/web bridge gave up on a site's call (ERR_WALLET_TIMEOUT, mobile/siteGate.ts): close that site's open
 * sheets so none can be approved late. `committed`: a createAction/signAction of that site is still running with no
 * sheet left to close, i.e. it was already approved, so the bridge waits for its real answer instead of saying
 * "timed out" while a payment may still go out. Set in the worker.
 */
let cancelSitePrompts: (originator: string) => { cancelled: number; committed: boolean } = () => ({
  cancelled: 0,
  committed: false,
});
/** Running calls that named the account they are for (services/forAccount.ts); the wallet checks them as it signs. */
const accountAsks = new AccountAsks();
// Running createAction / signAction calls per site originator (for cancelSitePrompts).
const payCallsInFlight = new Map<string, number>();
const trackPayCall = (originator: unknown): (() => void) => {
  if (typeof originator !== 'string') return () => undefined;
  // The manager's site key: the seal pass looks these up by the request's hostname (services/permissionSite.ts).
  const o = permissionSite(originator);
  payCallsInFlight.set(o, (payCallsInFlight.get(o) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (payCallsInFlight.get(o) ?? 1) - 1;
    if (n > 0) payCallsInFlight.set(o, n);
    else payCallsInFlight.delete(o);
  };
};

/**
 * Bind permission callbacks to the WalletPermissionsManager.
 * These callbacks are triggered when an external app needs permission.
 */
/** Host only, for [bwx-req] trace lines. */
const siteHost = (o: string) => o.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0];

const bindPermissionCallbacks = (manager: LocalWalletPermissionsManager) => {
  // Protocol permission (signing, encrypting, HMAC, etc.)
  manager.bindCallback('onProtocolPermissionRequested', async (request: PermissionRequest & { requestID: string }) => {
    console.log('Protocol permission requested:', request);
    await showPermissionPrompt(request);
  });

  // Basket access permission (listing, inserting, removing outputs)
  manager.bindCallback('onBasketAccessRequested', async (request: PermissionRequest & { requestID: string }) => {
    console.log('Basket access requested:', request);
    await showPermissionPrompt(request);
  });

  // Certificate access permission
  manager.bindCallback('onCertificateAccessRequested', async (request: PermissionRequest & { requestID: string }) => {
    console.log('Certificate access requested:', request);
    await showPermissionPrompt(request);
  });

  // Spending authorization
  manager.bindCallback(
    'onSpendingAuthorizationRequested',
    async (request: PermissionRequest & { requestID: string }) => {
      console.log('Spending authorization requested:', request);
      await showPermissionPrompt(request);
    },
  );

  // Grouped permission (all permissions from manifest.json bundled)
  manager.bindCallback('onGroupedPermissionRequested', async (request: GroupedPermissionRequest) => {
    console.log('Grouped permission requested:', request);
    await showGroupedPermissionPrompt(request);
  });

  // Counterparty pact (level-2 protocols for a specific counterparty)
  manager.bindCallback('onCounterpartyPermissionRequested', async (request: CounterpartyPermissionRequest) => {
    console.log('Counterparty permission requested:', request);
    await showCounterpartyPermissionPrompt(request);
  });
};

/**
 * Show a permission prompt popup and wait for user response.
 * Returns a promise that resolves when user grants permission or rejects when denied.
 */
/**
 * The wallet refuses a site's permission request on its own (not the person's No): the manager's waiting call is
 * settled with `err`, which carries its own code (services/refusalCodes.ts), never the toolbox's ERR_PERMISSION_DENIED
 * that denyPermission would give it. One [bwx-req] line with the reason. Rejects with `err`.
 */
const refuseRequest = (request: { requestID: string; type?: string; originator?: string }, err: Error): Promise<never> => {
  console.warn(
    `[bwx-req] refused ${request.type ?? 'request'} host=${siteHost(request.originator ?? '')} ` +
      `code=${String((err as { code?: unknown }).code)} reason=${err.message}`,
  );
  const wallet = accountContext?.wallet;
  if (wallet) rejectManagerRequest(wallet, request.requestID, err).catch(() => undefined);
  return Promise.reject(err);
};

const showPermissionPrompt = (request: PermissionRequest & { requestID: string }): Promise<void> => {
  console.log('[background] showPermissionPrompt called, requestID:', request.requestID, 'type:', request.type);
  if (request.type === 'protocol' && isReservedProtocol(request.protocolID) && request.originator !== ADMIN_ORIGINATOR) {
    return refuseRequest(request, internalRefusal(RESERVED_REFUSAL));
  }
  // The wallet's own action labels (bMail's stamp record) are never offered to a site (services/reservedLabels.ts).
  if (
    request.type === 'protocol' &&
    isReservedLabelProtocol(request.protocolID) &&
    request.originator !== ADMIN_ORIGINATOR
  ) {
    return refuseRequest(request, internalRefusal(RESERVED_LABEL_REFUSAL));
  }
  // The wallet's own baskets (coins, ordinals, tokens, locks, names) are never offered to a site.
  if (request.type === 'basket' && isReservedBasket(request.basket) && request.originator !== ADMIN_ORIGINATOR) {
    return refuseRequest(request, internalRefusal(RESERVED_BASKET_REFUSAL));
  }
  // A pinned site's paid action (services/pinnedMint.ts): its self-encrypts, and its own label while its
  // createAction runs, go through for that one request only (oneUseGrant: nothing stored, so a decrypt, signature or
  // HMAC on the same protocol right after still asks; b-Aware row 207); its spend is the one sheet.
  const mintSite = request.originator && request.originator !== ADMIN_ORIGINATOR ? normalizeOriginator(request.originator) : '';
  // The manager's own site key (hostname only, services/permissionSite.ts): the seal pass, protocol and pay calls,
  // spend recipients and labels are all keyed with it, so a port never makes a second site.
  const permSite = mintSite ? permissionSite(request.originator) : '';
  // A stream-approved createAction is running for this site: its spend (within the budget) and its label are
  // answered here too (services/streamGrants.ts passCovers). Nothing else is.
  // Streaming grants are allowances: with envelopes (the default) no pass ever answers a spend (allowanceFlag.ts).
  // NO await may come before this call, here or above it in this function (services/sheetlessAnswer.ts): the answer
  // must be decided and released in one turn, or a decrypt could join the encrypt's request and ride its answer.
  const sheetless = answerWithoutSheet(request as SheetlessRequest, {
    wallet: accountContext?.wallet,
    mintSite,
    protocolCalls,
    deferredEncrypts,
    mintIntents,
    streamPass:
      ALLOWANCES_ENABLED && request.originator ? streamPasses.get(normalizeOriginator(request.originator)) : undefined,
    paysOf: (r) => {
      const of = recipientsForSheet(permSite, r as Parameters<typeof recipientsForSheet>[1]);
      return of && 'hash' in of ? of.hash : undefined;
    },
    normalize: normalizeOriginator,
  });
  if (sheetless) return sheetless;
  // The one Seal sheet already approved this seal's sign or its matching payment (services/sealPass.ts). Answered
  // below, after the blocked-site check, for a current pairing only.
  // Not in a store build (storeBuild.ts NATIVE_SEAL_ENABLED written out, literal env, so the minifier drops it; review
  // 24 S1): there a seal gets its two usual sheets.
  const sealCovered =
    !(
    import.meta.env.VITE_STORE_BUILD === '1' ||
    import.meta.env.VITE_CHANNEL === 'ios-store' ||
    import.meta.env.VITE_CHANNEL === 'android-play'
  ) &&
    sealPasses !== null &&
    !!permSite &&
    !!accountContext?.wallet &&
    pairedGrantAllowed(request.originator) &&
    (sealPasses.coversProtocol(
      { ...request, originator: permSite },
      protocolCalls.count(permSite, [SEAL_PROTOCOL[0], SEAL_PROTOCOL[1]]),
    ) ||
      sealPasses.coversSpend({ ...request, originator: permSite }, payCallsInFlight.get(permSite) ?? 0));
  const deniedThisSession =
    request.originator && request.originator !== ADMIN_ORIGINATOR && isBasketRead(request)
      ? basketDenials.has(normalizeOriginator(request.originator), request.basket)
      : // A one-signature request from a site whose last one the user refused minutes ago: no new sheet
        // (services/sessionDenials.ts OnceDenials). The per-minute cap is counted only when a sheet really shows
        // (onceSheetAllowed, the bundler's onReady), never for a blocked site or a queued request.
        request.originator && request.originator !== ADMIN_ORIGINATOR && isOneUseRequestID(request.requestID)
        ? onceDenials.active(normalizeOriginator(request.originator))
        : Promise.resolve(false);
  return Promise.all([
    siteBlocked(request.originator),
    siteTrustedFor(request),
    deniedThisSession,
    identityStatusFor(request),
    leftOut.status(
      request.originator === ADMIN_ORIGINATOR ? undefined : request.originator,
      leftKey(request as BundleRequest),
    ),
    serviceSites(request as BundleRequest),
  ]).then(
    ([blocked, trusted, refusedBefore, identity, left, usedBy]) =>
      new Promise<void>((settleYes, settleNo) => {
        const askedAt = Date.now();
        const site = request.originator ?? '';
        const key = leftKey(request as BundleRequest);
        // Reading our card never makes the tap that led to it stale.
        let cardSettled = () => {};
        const resolve = () => {
          cardSettled();
          settleYes();
        };
        const reject = (error: unknown) => {
          cardSettled();
          if (left === 'ask' && key)
            void leftOut.cameBack(site, key, askedAt, error, sheetOnScreen(request.requestID));
          settleNo(error);
        };
        // The person's own earlier answer, given again without a card (services/leftOut.ts earlierAnswer):
        // - left unticked on a card they allowed, and nothing they did since needs it: its own code and sentence;
        // - refused earlier this browser session, or "Share your identity" unticked for this site: the normal BRC-100
        //   denial, never another key, until Revoke all clears it (services/siteIdentity.ts).
        const earlier = earlierAnswer({ blocked, left, refusedBefore, identityDeclined: identity === 'declined' });
        if (earlier) {
          console.log(`[bwx-req] answered as before (${earlier}) host=${siteHost(site)}`);
          if (earlier === 'left') {
            if (key) void leftOut.refusedQuietly(site, key);
            refuseRequest(request, leftUntickedError()).catch(reject);
            return;
          }
          accountContext?.wallet.denyPermission(request.requestID).catch(() => undefined);
          reject(userDeniedError());
          return;
        }
        if (blocked) {
          refuseRequest(request, siteBlockedError()).catch(reject);
          return;
        }
        if (sealCovered && accountContext?.wallet) {
          console.log(`[bwx-req] seal pass covers ${request.type} host=${siteHost(request.originator)}`);
          // This one request only: the next seal-protocol signature asks (oneUseGrant, b-Aware triage 6 Nov 2026).
          accountContext.wallet
            .grantPermission(oneUseGrant(request.requestID))
            .then(() => resolve())
            .catch((error: unknown) => reject(error instanceof Error ? error : new Error(String(error))));
          return;
        }
        if (trusted && accountContext?.wallet) {
          // A site the user said "don't ask again" for: routine requests go through without a sheet.
          accountContext.wallet
            .grantPermission({ requestID: request.requestID, expiry: withDefaultExpiry(0) })
            .then(() => resolve())
            .catch((error: unknown) => reject(error instanceof Error ? error : new Error(String(error))));
          return;
        }
        let bundle;
        try {
          // New labels of this payment's action go on its sheet (services/labelsOnSpend.ts), not a sheet of their own.
          if (request.type === 'spending' && permSite) {
            // Where THIS payment goes: its own action's outputs, bound to this request, never the site's latest
            // (services/spendRecipients.ts, N3-3; 0xrard 6 Nov 2026). Refused when the wallet cannot tell which, and
            // a paying sheet always lists its payees: none bound, no sheet.
            const shown = recipientsForSheet(permSite, request as BundleRequest);
            if (shown && 'refuse' in shown) throw new Error(shown.refuse);
            if (!shown && (request.spending?.satoshis ?? 0) > 0) throw new Error(NO_PAYEES_REFUSAL);
            if (shown) {
              (request as BundleRequest).recipients = shown.recipients;
              (request as BundleRequest).recipientsHash = shown.hash;
            }
            // Its own action's new labels (services/labelsOnSpend.ts), matched the same way.
            const labels = takeLabelsForSheet(permSite, request as BundleRequest);
            if (labels.length > 0) (request as BundleRequest).labels = labels;
          }
          // A pairing that only says it is one of our apps, asking for that app's keys: its line says so and starts
          // unticked. Display only; the manager takes no other yes (services/outsiderWarning.ts).
          if (request.type === 'protocol' && permSite && !request.privileged)
            (request as BundleRequest).claims = claimedApp(request.protocolID, permSite);
          // Which calls raised a protocol request (decrypt, encrypt, sign...), so its line names the operation it is
          // for (permissionBundle.ts keyOperation; Juann E-2, 13 Nov 2026). Display only.
          if (request.type === 'protocol' && permSite && Array.isArray(request.protocolID))
            (request as BundleRequest).calls = protocolCalls.methods(permSite, [
              Number(request.protocolID[0]),
              String(request.protocolID[1]),
            ]);
          // A request arriving while this site's sheet is open joins it live as a "New" line, unticked (a payment never
          // does: it waits for its own PAY sheet), or after the user touched it waits for its own sheet (permissionBundle.ts).
          // A third-party site new on this device asks for the identity key: its line says what sharing means
          // (services/siteIdentity.ts newSiteIdentityLine). Display only; the answer is the usual grant or denial.
          if (identity === 'new') (request as BundleRequest).newSiteIdentity = true;
          if (left === 'ask') (request as BundleRequest).leftBefore = true;
          if (usedBy) (request as BundleRequest).service = { usedBy };
          // Too many sheets already waiting for this site (services/promptQueue.ts): refused, no sheet.
          const full = sheetRoomError(request.originator);
          if (full) throw full;
          bundle = permissionBundler.add(request as BundledRequest & BundleRequest);
        } catch (error) {
          // The wallet could not put this sheet together (payees unreadable, queue full…): its own code, never "denied".
          refuseRequest(request, sheetBuildRefusal(error)).catch(reject);
          return;
        }
        pendingPermissionRequests.set(request.requestID, { request, resolve, reject });
        // On a card with money: who asked is settled now, before another tab asks the same (mayJoin above).
        if (bundle?.items.some((i) => i.type === 'spending')) lineAskers(request.requestID, request.originator);
        cardSettled = leftOut.taps.cardOpen(site);
        if (site && isIdentityKeyRequest(request as BundleRequest)) {
          identityLineShown(site);
          const pending = pendingPermissionRequests.get(request.requestID)!;
          pending.resolve = () => {
            identityGrants.happened(normalizeOriginator(site));
            resolve();
          };
        }
        // Unanswered sheets expire: a retried call (TokenBlaster #105) never meets an old sheet still open, and a
        // site's sign never waits for ever on a sheet (bChatX "Sealing…", 29 Oct 2026: protocol, basket and
        // certificate sheets too, not only payments). This rejects the permission request only; nothing has been
        // built or signed yet.
        expireUnanswered(request.requestID, request.type === 'spending');
        if (!bundle) {
          // Queued behind this site's open sheet: companions are asked when its sheet opens (askCompanionsFor).
          // That sheet must really be on screen, or this request would wait forever (TokenBlaster, 26 Oct 2026):
          // the watchdog re-shows it in the wallet's window and, failing that, closes it so the queue moves on.
          const blocking = permissionBundler
            .list()
            .find((b) => b.originator === request.originator && b.state === 'shown');
          if (blocking) console.log(`[bwx-req] queued behind bundle=${blocking.id} host=${siteHost(request.originator)}`);
          if (blocking) watchPrompt({ kind: 'bundle', requestID: blocking.id });
          return;
        }
        askPostCompanions(request.originator, bundle.items);
        askMintCompanions(mintSite, request, bundle.id);
      }),
  );
};

/**
 * A pinned site's mint spend reached a sheet: ask, on the SAME sheet, for the pinned protocol (so its records open
 * later without a sheet) and the action's own labels (so it can list them). The manager only asks for what the site
 * has not been granted. The sheet gets the mint's words ("Mint 3 videos, locked to you on bvideox.com").
 */
/** A bundle opened from a site's queue: ask for its post and mint companions, as add() does for a new request. */
const askCompanionsFor = (bundle: { id: string; originator: string; items: (BundledRequest & BundleRequest)[] }) => {
  askPostCompanions(bundle.originator, bundle.items);
  const site =
    bundle.originator && bundle.originator !== ADMIN_ORIGINATOR ? normalizeOriginator(bundle.originator) : '';
  for (const r of bundle.items) askMintCompanions(site, r, bundle.id);
};

const askMintCompanions = (site: string, request: PermissionRequest & { requestID: string }, bundleID: string) => {
  const wallet = accountContext?.wallet;
  const intent = site ? mintIntents.get(site) : undefined;
  if (!wallet || !intent || intent.spendSeen || request.type !== 'spending') return;
  intent.spendSeen = true;
  mintBundles.set(bundleID, mintSheetFor(intent, request.spending?.satoshis ?? 0));
  const reason = pinnedProtocol(intent.protocolID)?.label ?? intent.description;
  const asks = [
    { protocolID: intent.protocolID as [0 | 1 | 2, string], usageType: 'encrypting' as const },
    ...intent.labels.map((l) => ({ protocolID: [1, `action label ${l}`] as [0 | 1 | 2, string], usageType: 'generic' as const })),
  ];
  for (const a of asks)
    wallet
      .ensureProtocolPermission({
        originator: request.originator,
        privileged: false,
        protocolID: a.protocolID,
        counterparty: 'self',
        usageType: a.usageType,
        reason,
      })
      .catch(() => undefined);
};

/**
 * A site's first post: when one of the first-post set (identity basket "bap", post signature "sigma") reaches a
 * sheet, ask for the others at the same moment, so they join the SAME sheet ("Allow <site> to post for you")
 * instead of arriving one after another. The manager only asks for what the site has not been granted, and the
 * site's later real call finds the grant (or joins the pending request). A refusal here only rejects this
 * pre-ask; the site still gets the standard denial on its own call.
 */
const postAskedAt = new Map<string, number>();
const askPostCompanions = (originator: string, items: BundleRequest[]) => {
  const wallet = accountContext?.wallet;
  if (!wallet || !originator || originator === ADMIN_ORIGINATOR) return;
  if (postPackCompanions(items).length === 0) return;
  // Once per site per minute: the companions' own sheets come back through here.
  const last = postAskedAt.get(originator);
  if (last !== undefined && Date.now() - last < 60_000) return;
  postAskedAt.set(originator, Date.now());
  for (const kind of postPackCompanions(items)) {
    const ask =
      kind === 'basket'
        ? wallet.ensureBasketAccess({ originator, basket: POST_BASKET, usageType: 'listing', reason: POST_REASONS.basket })
        : wallet.ensureProtocolPermission({
            originator,
            privileged: false,
            protocolID: POST_PROTOCOL,
            counterparty: 'self',
            usageType: 'signing',
            reason: POST_REASONS.signature,
          });
    ask.catch(() => undefined);
  }
};

/**
 * True when the user ticked "Don't ask again" for this site and this request is a routine kind that the approved
 * sheet covered (a basket only if it was one shown on that sheet).
 */
/**
 * The user chose "Block this site" on a sheet (BundleSheet): every request from it is refused without a sheet. A block
 * store that can't be read counts as blocked (fail closed, CTO audit 16 Dec 2026): the gate in onRuntimeMessage says
 * so with its own message (blockUnknownError); the handlers' second-line checks just refuse.
 */
const siteBlockState = (originator: string | undefined) =>
  readSiteBlock(accountContext?.permissionStore, originator, ADMIN_ORIGINATOR);
const siteBlocked = async (originator: string | undefined): Promise<boolean> =>
  (await siteBlockState(originator)) !== 'open';

/**
 * Revoke generations (services/revokeGeneration.ts): bumped FIRST by Revoke all, Block and Coin return, so an action a
 * site built before can't be signed after. Device-wide in chrome.storage.local; works while the wallet is locked.
 */
const revokeGenerations = new RevokeGenerations(chromeRevokeGenBackend());
/** Log a revoke's request and effective times on the site's Connections entry (connectionLog.ts recordRevoke). */
const logRevoke = (site: string) => (r: Parameters<typeof recordRevoke>[2]) => {
  console.log(
    `[revoke] ${r.kind} host=${siteHost(site)} requested=${r.requestedAt} effective=${r.effectiveAt ?? '-'}${r.failed?.length ? ` failed=${r.failed.length}` : ''}`,
  );
  return updateConnectionLog((l) => recordRevoke(l, site, r));
};

/**
 * Coin return for one site (Settings › Envelopes, Connections, or the site's own revoke): the generation first, then the
 * envelope, then the site's unsigned actions are aborted. Resolves to the sats released; a failed close rejects.
 */
const coinReturn = async (site: string): Promise<number> => {
  let returned = 0;
  let closeError: unknown;
  await runSiteRevoke({
    kind: 'coinReturn',
    bump: () => revokeGenerations.bump(hostKey(site)),
    steps: [
      [
        'envelope',
        async () => {
          const store = accountContext?.envelopes;
          if (!store) throw new Error('Wallet is locked');
          try {
            returned = await store.close(site);
          } catch (e) {
            closeError = e;
            throw e;
          }
        },
      ],
    ],
    abortPending: () => accountContext?.siteActions.abortPending(site) ?? Promise.resolve(0),
    record: logRevoke(site),
  });
  if (closeError) throw closeError;
  return returned;
};

/**
 * Every wallet-owned site sheet outside the permission manager (mintPrivate, Twetch, proveHoldings, swaps, theme
 * offers) opens through here: refused for a blocked site (a second line behind the gate in onRuntimeMessage, which
 * cannot read the block while the wallet is locked) and for a site that already has too many sheets waiting.
 * `open` must add its sheet to its pending map synchronously (a Promise executor does), so the count and the add
 * happen with no await between them.
 */
const openSiteSheet = async <T,>(originator: string, open: () => Promise<T>): Promise<T> => {
  if (await siteBlocked(originator)) throw siteBlockedError();
  const full = sheetRoomError(originator);
  if (full) throw full;
  return open();
};

const siteTrustedFor = async (request: PermissionRequest & { requestID: string }): Promise<boolean> => {
  const store = accountContext?.permissionStore;
  if (!store || !request.originator) return false;
  try {
    const grant = await store.findGrant({
      type: 'basket',
      originator: normalizeOriginator(request.originator),
      basket: TRUST_SITE_BASKET,
    });
    return trustCovers(grant as { expiry: number; baskets?: unknown } | null, request as BundledRequest & BundleRequest);
  } catch {
    return false;
  }
};

/**
 * Forget site, basket part: see revokeBasketGrantsForOriginator. Also clears the manager's recent-grant cover. With
 * `keepBlock` (Block this site) the block record stays.
 */
const revokeBasketGrantsFor = async (originator: string, keepBlock = false): Promise<void> => {
  const store = accountContext?.permissionStore;
  if (!store || !originator) return;
  await revokeBasketGrantsForOriginator(store, originator, hostKey, (basket) =>
    keepBlock && isBlockKey({ type: 'basket', basket }),
  );
  const recent = (accountContext?.wallet as unknown as { recentGrants?: unknown } | undefined)?.recentGrants;
  if (recent instanceof Map) recent.clear();
};

const showGroupedPermissionPrompt = async (request: GroupedPermissionRequest): Promise<void> => {
  if (await siteBlocked(request.originator)) {
    return refuseRequest({ ...request, type: 'grouped' }, siteBlockedError());
  }
  const full = sheetRoomError(request.originator);
  if (full) return refuseRequest({ ...request, type: 'grouped' }, full);
  return new Promise((resolve, reject) => {
    pendingGroupedPermissionRequests.set(request.requestID, { request, resolve, reject });
    // The manifest sheet expires like every other sheet (29 Oct 2026).
    setTimeout(() => {
      if (pendingGroupedPermissionRequests.has(request.requestID))
        expireSpendRequest(request.requestID, 'groupedPermission');
    }, PROMPT_EXPIRY_MS);
    showPromptUi('groupedPermission', request.requestID);
  });
};

const showCounterpartyPermissionPrompt = async (request: CounterpartyPermissionRequest): Promise<void> => {
  if (await siteBlocked(request.originator)) {
    return refuseRequest({ ...request, type: 'counterparty' }, siteBlockedError());
  }
  const full = sheetRoomError(request.originator);
  if (full) return refuseRequest({ ...request, type: 'counterparty' }, full);
  return new Promise((resolve, reject) => {
    pendingCounterpartyPermissionRequests.set(request.requestID, { request, resolve, reject });
    setTimeout(() => {
      if (pendingCounterpartyPermissionRequests.has(request.requestID))
        expireSpendRequest(request.requestID, 'counterpartyPermission');
    }, PROMPT_EXPIRY_MS);
    showPromptUi('counterpartyPermission', request.requestID);
  });
};

// only run in background worker
if (isInServiceWorker) {
  const deleteAllIDBDatabases = async () => {
    const dbs = await indexedDB.databases();
    for (const db of dbs) {
      if (db.name?.startsWith('block')) continue;
      if (db.name) {
        indexedDB.deleteDatabase(db.name);
        console.log(`Deleted database: ${db.name}`);
      }
    }

    console.log('All IndexedDB databases deleted.');
  };

  const signOut = async () => {
    // Before the end codes are deleted with everything else. Not waited for longer than this.
    const ended = callSessions.end(() => true, 'ended');
    await Promise.race([ended, new Promise((go) => setTimeout(go, 3000))]);
    // The stores are deleted: so are the install's key and the repair records made for them (review of 6888544a, 3).
    return signOutStores({
      dropWallet: () => dropWalletContext('signOut'),
      clearPassKey: () => chromeStorageService.clearPassKey(),
      deleteDatabases: deleteAllIDBDatabases,
      area: chrome.storage.local as never,
      cache: () => chromeStorageService.storage,
    });
  };

  const switchAccount = async () => {
    console.log('[background] switchAccount: starting');
    const doSwitch = async () => {
      try {
        // An envelope sheet asked under the old account must not be answered on the new one.
        failPendingStreamGrants();
        // Nor a permission sheet: Allow would write the grant to the account just opened.
        denyPermissionSheets('The account was changed');
        dropWalletContext('switchAccount');
        // Loaded before it replaces the old one: a message handled while this read is in flight used to meet a service
        // with no storage yet and throw "Storage is not initialized." (seen on the web wallet's Enter, 16 Nov 2026).
        const loaded = new ChromeStorageService();
        await loaded.getAndSetStorage();
        chromeStorageService = loaded;
        console.log('[background] switchAccount: storage loaded, initializing wallet');
        siteLook.otherAccount();
        await initializeWallet();
        console.log('[background] switchAccount: wallet initialized successfully');
        // Opened: mark it unlocked and active (as WALLET_UNLOCKED does), so auto-lock Never keeps it open.
        if ((accountContext as AccountContext | null)?.wallet)
          await chromeStorageService.update({ isLocked: false, lastActiveTime: Date.now() });
        // Create and Restore both end in this switch: a site that asked before the wallet existed carries on.
        resolveWalletWaiters();
        return (accountContext as AccountContext | null)?.wallet ?? null;
      } catch (error) {
        console.error('[background] switchAccount: failed to initialize wallet:', error);
        return null;
      } finally {
        reinitPromise = null;
      }
    };
    reinitPromise = doSwitch();
    await reinitPromise;
  };

  const popupOpening = oneOpening();
  const createNewPopup = (kind?: PromptKind, requestID?: string) => {
    if (!popupOpening.begin()) return; // the window already opening takes this prompt too (services/oneOpening.ts)
    console.log('[background] createNewPopup called', kind, requestID);
    const params = new URLSearchParams();
    if (kind) params.set('kind', kind);
    if (requestID) params.set('requestID', requestID);
    const query = params.toString();
    chrome.windows.create(
      {
        url: chrome.runtime.getURL('prompt.html') + (query ? `?${query}` : ''),
        type: 'popup',
        width: 392,
        height: 567,
      },
      (window) => {
        popupOpening.end();
        popupWindowId = window?.id;
        if (popupWindowId) {
          chrome.storage.local.set({
            popupWindowId,
          });
        } else if (kind === 'usbCheck') {
          failPendingUsbChecks(USB_KEY_ABSENT_MESSAGE);
        }
      },
    );
  };

  const notifyPromptWindow = (kind: PromptKind, requestID?: string, on: Surface = 'window') => {
    // One approval at a time on each surface: a prompt still being answered is never replaced; this one waits in the
    // queue and the UI loads it next (prompt-tab advance → GET_NEXT_PROMPT).
    const shown = shownOn.get(on);
    const stillPending = !!shown && isPromptPending(shown);
    if (!shouldPushPrompt(shown, stillPending, { kind, requestID })) return;
    chrome.runtime.sendMessage({ action: 'SHOW_PROMPT', kind, requestID, on }).catch(() => {
      // No listener (window still booting); it reads its URL params on mount
    });
  };

  /** Take a prompt off the panel or sheet it is on and put it in the wallet's own window, in front. */
  const moveToWindow = (kind: PromptKind, requestID: string) => {
    const at = placed.get(promptKey({ kind, requestID }));
    placed.set(promptKey({ kind, requestID }), 'window');
    if (at === 'sheet') hideInPageSheet();
    else if (at && at !== 'window') hidePanelPrompt(at);
    showPromptWindow(kind, requestID);
    // What else waited for that surface shows there now.
    if (at && at !== 'window') showNextOn(at);
  };
  /** The sheet over a page can't be used: everything on it goes to the wallet's own window. Nothing is refused. */
  const sheetToWindow = () => {
    for (const [key, at] of placed) if (at === 'sheet') placed.set(key, 'window');
    hideInPageSheet();
    const next = pendingPrompts().find((p) => placed.get(promptKey(p)) === 'window');
    if (next) showPromptWindow(next.kind, next.requestID);
    else createNewPopup();
  };
  /** The surface's sheet was taken away: the next prompt that belongs there, if any, is shown. */
  const showNextOn = (on: Surface) => {
    const next = pendingPrompts().find(
      (p) => placed.get(promptKey(p)) === on || (!placed.has(promptKey(p)) && belongsIn(p.kind, p.requestID) === on),
    );
    if (next) showPromptUi(next.kind, next.requestID);
  };
  /** A request from another window joined a prompt that is already up: neither person may be able to see it there. */
  const movedForward = (kind: PromptKind, requestID: string, also: Asker[] = []): boolean => {
    const at = placed.get(promptKey({ kind, requestID }));
    if (!hasSidePanel() || !at) return false;
    const askers = allAskers([askersFor(kind, requestID), also]);
    const stays =
      at === 'sheet'
        ? askers.length === 1 && !!sheetTab(kind, requestID)
        : at !== 'window' && panelFor(askers, [...panelWindows.values()], focusedWindowId) === at;
    if (stays || (at === 'window' && !also.length)) return false;
    moveToWindow(kind, requestID);
    return true;
  };
  bringSheetForward = (bundleID, requestID) => {
    const bundle = permissionBundler.get(bundleID);
    const askers = lineAskers(requestID, bundle?.originator);
    const forward = () => void movedForward('bundle', bundleID, askers);
    if (!bundle?.items.some((i) => i.type === 'spending')) return forward();
    void moneyInView(bundleID, askers).then((stays) => {
      if (!stays) return forward();
      behindMoney.set(requestID, { bundleID, tabs: askers.map((a) => a.tabId) });
    });
  };
  /** Is this card with money on it over the page the person is looking at, and does nobody they can see wait behind it? */
  const moneyInView = async (bundleID: string, behind: Asker[]): Promise<boolean> => {
    const on = placed.get(promptKey({ kind: 'bundle', requestID: bundleID })) === 'sheet' ? inPageSheet?.tabId : undefined;
    if (on === undefined) return false;
    const inFront = (id: number) => chrome.tabs.get(id).then((t) => !!t.active, () => false);
    const others = behind.filter((a) => a.tabId !== on);
    return (await inFront(on)) && !(await Promise.all(others.map((a) => inFront(a.tabId)))).some(Boolean);
  };
  /** What waits behind a card with money on it that stayed where it is: that card comes to them when they look. */
  const behindMoney = new Map<string, { bundleID: string; tabs: number[] }>();
  chrome.tabs?.onActivated?.addListener(({ tabId }) => {
    for (const [requestID, { bundleID, tabs }] of behindMoney) {
      const waits = pendingPermissionRequests.has(requestID) && !!permissionBundler.get(bundleID);
      if (waits && !tabs.includes(tabId)) continue;
      behindMoney.delete(requestID);
      if (waits) bringSheetForward(bundleID, requestID);
    }
  });
  // The same question asked from a second window (Connect in a tab, then in the app) makes no new request: the wallet
  // answers both calls with the one sheet, which this person can't see. Once for each window.
  bringSharedForward = (call, site, asker) => {
    if (!askingTabs.isWaiting(call)) return;
    const own = normalizeOriginator(site);
    const theirs = pendingPrompts().filter(({ kind, requestID }) => {
      const of = siteOfPrompt(kind, requestID);
      return !!of && normalizeOriginator(of) === own;
    });
    const sees = (p: PlacedPrompt) => askersFor(p.kind, p.requestID).some((a) => a.tabId === asker.tabId);
    if (!theirs.length || theirs.some(sees)) return;
    const [first] = theirs;
    // Only when the wallet really answers both with this one sheet: another question of the site waits for its own.
    const { kind, requestID } = first;
    if (!askingTabs.sameQuestion(call, askersFor(kind, requestID), isLasting(kind, requestID))) return;
    for (const e of promptEntries(first.kind, first.requestID)) askingTabs.join(e, asker);
    void movedForward(first.kind, first.requestID, [asker]);
  };

  notifyPromptUpdated = (kind, requestID) => {
    // A line joined an open sheet: that sheet must reload it, or the new request (a payment) waits unseen.
    promptWatchdog.watch({ kind, requestID });
    if (movedForward(kind, requestID)) return;
    notifyPromptWindow(kind, requestID, placed.get(promptKey({ kind, requestID })));
  };

  showPromptUi = (kind, requestID, call) => {
    const made = call && requestID ? promptRequest(kind, requestID) : undefined;
    if (made && call) askingTabs.askedBy(made, call);
    console.log('[background] showPromptUi called', kind, requestID);
    sheetFirst.notePromptShown();
    if (requestID && kind !== 'unlock') promptWatchdog.watch({ kind, requestID });
    const askers = askersFor(kind, requestID);
    // Its page went away before the wallet got to asking (it was locked, say): refused, not shown for nobody.
    if (requestID && !askers.length && askingTabs.askedByGonePage(siteOfPrompt(kind, requestID))) {
      console.log('[background] prompt for a page that has gone: refused', kind, requestID);
      queueMicrotask(() => endPrompts([{ kind, requestID }]));
      return;
    }
    const tab = kind !== 'usbCheck' && askers.length === 1 ? askers[0] : undefined;
    void surfaceOverFullscreen(tab);
    // Extension only: the phone and web wallet also connect an 'extension-popup' port, but their UI has no
    // PanelPrompt, so a prompt sent there was never drawn and the site waited forever (bChatX in the bApp
    // frame stuck on "Connecting", 14 Oct 2026). They show prompts as overlays (windows.create below). A password is
    // never typed into a sheet over a site; the panel's own unlock screen is showUnlockUi's.
    if (!hasSidePanel() || kind === 'unlock') return showPromptWindow(kind, requestID);
    const pending = pendingKeys();
    for (const key of placed.keys()) if (!pending.has(key)) placed.delete(key);

    // A side panel is open in the window that asked: show the prompt inside it.
    const panel = panelFor(askers, [...panelWindows.values()], focusedWindowId);
    if (panel) {
      showInPanel(panel, { kind, requestID });
      notifyPromptWindow(kind, requestID, panel); // an overlay that is already up loads the next prompt
      return;
    }

    // A sheet is already over the page that asked: it loads the next prompt in place.
    if (inPageSheet && sheetTab(kind, requestID)?.tabId === inPageSheet.tabId) {
      placed.set(promptKey({ kind, requestID }), 'sheet');
      notifyPromptWindow(kind, requestID, 'sheet');
      return;
    }

    if (tab && !inPageSheet) {
      // The unlock window is still open (a locked wallet asked for the password first): carry on in it, so the
      // approval never opens as a sheet in the site's tab behind that window (services/panelPrompt.ts).
      void promptWindowOpen().then((open) =>
        open
          ? showPromptWindow(kind, requestID)
          : openInsideWallet(kind, requestID, tab).then((shown) => {
              if (!shown) showPromptWindow(kind, requestID);
            }),
      );
      return;
    }
    // Asked from two windows, a sheet over another page, or nobody known: the wallet's own window, in front.
    showPromptWindow(kind, requestID);
  };

  /** True when the wallet's own approval window is open (openPromptWindowId). */
  const promptWindowOpen = async (): Promise<boolean> => {
    try {
      const windows = await chrome.windows.getAll({ populate: true });
      return openPromptWindowId(windows, chrome.runtime.getURL('prompt.html')) !== undefined;
    } catch {
      return false;
    }
  };

  /**
   * A site in fullscreen (a game) hides the panel, the in-page sheet and any popup window until the user scrolls,
   * clicks or presses Esc (TokenBlaster, 25 Oct 2026). Ask the page to leave fullscreen, then raise the approval
   * window if one is up, and leave a notification as the last resort.
   */
  const surfaceOverFullscreen = async (tab?: { tabId: number; windowId: number }) => {
    if (!tab || !chrome.windows?.get) return;
    try {
      // Always ask (a no-op unless the page has an element in fullscreen; window state may not say so).
      const r = (await chrome.tabs
        .sendMessage(tab.tabId, { action: 'BWX_EXIT_FULLSCREEN' })
        .catch(() => undefined)) as { wasFullscreen?: boolean } | undefined;
      const w = await chrome.windows.get(tab.windowId);
      if (!isFullscreenWindow(w) && !r?.wasFullscreen) return;
      if (popupWindowId) await chrome.windows.update(popupWindowId, { focused: true, drawAttention: true }).catch(() => undefined);
      chrome.notifications?.create('bwalletx-approval', {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: `${APP_NAME} needs your approval`,
        message: 'A site is waiting for you to approve a request.',
      });
    } catch {
      /* window gone */
    }
  };

  /**
   * Try the side panel (Chrome may refuse without a click in the wallet), then the in-page sheet.
   * Resolves false when neither showed, so the caller falls back to the separate window.
   */
  const openInsideWallet = async (
    kind: PromptKind,
    requestID: string | undefined,
    tab: Asker,
  ): Promise<boolean> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sp = (chrome as any).sidePanel;
    try {
      // In an installed app's window the panel would open in a browser window behind it (services/appWindow.ts).
      if (tab.app || (await isAppWindow(tab.windowId))) throw new Error('No side panel in an installed app');
      const on = panelSurface(tab.windowId);
      await sp.open({ tabId: tab.tabId, windowId: tab.windowId });
      // The panel connects its port in a moment; show the prompt there once it does (or now, if it already has).
      placed.set(promptKey({ kind, requestID }), on);
      if ([...panelWindows.values()].includes(tab.windowId)) showInPanel(on, { kind, requestID });
      else panelPromptOnConnect = { kind, requestID, on };
      return true;
    } catch {
      /* no user gesture: fall through to the in-page sheet */
    }
    // Another prompt's sheet went up meanwhile: over this page it takes this one too, over another page it can't.
    if (inPageSheet) {
      if (sheetTab(kind, requestID)?.tabId !== inPageSheet.tabId) return false;
      placed.set(promptKey({ kind, requestID }), 'sheet');
      notifyPromptWindow(kind, requestID, 'sheet');
      return true;
    }
    if (!sheetTab(kind, requestID)) return false;
    // Chrome's word for the page in that tab at this moment; the content script compares once more before it shows.
    const there = await chrome.tabs.get(tab.tabId).then((t) => pageOrigin(t.url), () => '');
    if (there !== tab.page || !sheetTab(kind, requestID) || inPageSheet) return false;
    // The wallet's window was open and has taken it meanwhile: no empty frame over the page.
    const inWindow = shownOn.get('window');
    if (inWindow && promptKey(inWindow) === promptKey({ kind, requestID })) return false;
    const token = crypto.randomUUID();
    const params = new URLSearchParams({ kind, inpage: token });
    if (requestID) params.set('requestID', requestID);
    inPageSheet = { tabId: tab.tabId, token, page: tab.page, doc: tab.doc }; // before the frame loads: it checks the token on boot
    placed.set(promptKey({ kind, requestID }), 'sheet');
    try {
      const res = (await chrome.tabs.sendMessage(tab.tabId, {
        action: 'BWX_INPAGE_SHEET_SHOW',
        query: params.toString(),
        page: tab.page,
      })) as { ok?: boolean } | undefined;
      if (res?.ok) {
        // It went to the window while the frame was opening.
        if (inPageSheet?.token === token && placed.get(promptKey({ kind, requestID })) === 'window') hideInPageSheet();
        return true;
      }
    } catch {
      /* no content script here (chrome://, Web Store, tab gone) */
    }
    if (inPageSheet?.token === token) inPageSheet = undefined;
    return false;
  };

  const showPromptWindow = (kind: PromptKind, requestID?: string) => {
    if (hasSidePanel() && kind !== 'unlock') placed.set(promptKey({ kind, requestID }), 'window');
    // Check if any popup window with our extension URL is already open
    chrome.windows.getAll({ populate: true }, (windows) => {
      const promptUrl = chrome.runtime.getURL('prompt.html');
      const existingPopup = windows.find(
        (w) => w.type === 'popup' && w.tabs?.some((tab) => tab.url?.startsWith(promptUrl)),
      );

      if (existingPopup) {
        // Focus existing popup and push the new prompt into it
        chrome.windows.update(existingPopup.id!, { focused: true, drawAttention: true });
        popupWindowId = existingPopup.id;
        notifyPromptWindow(kind, requestID);
        return;
      }

      // Fast path: module-level variable still has the popup ID
      if (popupWindowId) {
        chrome.windows
          .update(popupWindowId, { focused: true })
          .then(() => notifyPromptWindow(kind, requestID))
          .catch(() => {
            popupWindowId = undefined;
            createNewPopup(kind, requestID);
          });
        return;
      }

      // Module-level var is lost after service worker suspension; check storage
      chrome.storage.local.get('popupWindowId', (result) => {
        if (result.popupWindowId) {
          chrome.windows
            .update(result.popupWindowId, { focused: true })
            .then(() => {
              popupWindowId = result.popupWindowId;
              notifyPromptWindow(kind, requestID);
            })
            .catch(() => {
              chrome.storage.local.remove('popupWindowId');
              createNewPopup(kind, requestID);
            });
        } else {
          createNewPopup(kind, requestID);
        }
      });
    });
  };

  /** Fail one prompt that could not be shown: the site's call rejects with ERR_PROMPT_NOT_SHOWN (no Deny stored). */
  const failUnshownPrompt = ({ kind, requestID }: WatchedPrompt, err: Error = promptNotShownError()) => {
    const wallet = accountContext?.wallet;
    const failPermission = (id: string) => {
      const pending = pendingPermissionRequests.get(id);
      pendingPermissionRequests.delete(id);
      if (!isReconnectRequestId(id) && !isSealRequestId(id)) rejectManagerRequest(wallet, id, err).catch(() => undefined);
      pending?.reject(err);
    };
    switch (kind) {
      case 'bundle': {
        const bundle = permissionBundler.get(requestID);
        for (const item of bundle?.items ?? []) failPermission(item.requestID);
        permissionBundler.drop(requestID); // the site's queued requests get their own sheet next
        break;
      }
      case 'permission':
        permissionBundler.removeRequest(requestID);
        failPermission(requestID);
        break;
      case 'groupedPermission': {
        const pending = pendingGroupedPermissionRequests.get(requestID);
        pendingGroupedPermissionRequests.delete(requestID);
        rejectManagerRequest(wallet, requestID, err).catch(() => undefined);
        pending?.reject(err);
        break;
      }
      case 'counterpartyPermission': {
        const pending = pendingCounterpartyPermissionRequests.get(requestID);
        pendingCounterpartyPermissionRequests.delete(requestID);
        rejectManagerRequest(wallet, requestID, err).catch(() => undefined);
        pending?.reject(err);
        break;
      }
      default:
        // Key checks, envelopes, private mints and 1Sat sheets keep waiting for their own answer.
        return;
    }
    for (const [on, p] of shownOn) if (p.kind === kind && p.requestID === requestID) shownOn.delete(on);
    closeDappPopupIfNoUi();
  };

  const promptWatchdog: PromptWatchdog = new PromptWatchdog({
    isPending: ({ kind, requestID }) => getPendingPromptPayload(kind, requestID) !== undefined,
    waitingBehindShown: ({ kind, requestID }): boolean => {
      const shown = shownOn.get(placed.get(promptKey({ kind, requestID })) ?? 'window');
      return (
        !!shown &&
        !(shown.kind === kind && shown.requestID === requestID) &&
        isPromptPending(shown) &&
        !promptWatchdog.watching({ kind: shown.kind, requestID: shown.requestID ?? '' })
      );
    },
    // Whatever the panel / in-page sheet flags say, nothing loaded this prompt: take it off them and use the window.
    escalate: ({ kind, requestID }) => moveToWindow(kind as PromptKind, requestID),
    fail: failUnshownPrompt,
    // Queued > PROMPT_BUSY_MS behind a visible sheet: reject (never approve); the visible sheet stays as it is.
    failBusy: (p) => failUnshownPrompt(p, promptBusyError()),
    log: (msg, p) => console.warn(msg, p.kind, p.requestID),
  });
  watchPrompt = (p) => promptWatchdog.watch(p);
  expireSpendRequest = (id, kind = 'permission') => {
    const bundle = kind === 'permission' ? permissionBundler.findByRequest(id) : undefined;
    const p: WatchedPrompt = bundle ? { kind: 'bundle', requestID: bundle.id } : { kind, requestID: id };
    console.warn('[background] sheet expired unanswered', p.kind, p.requestID);
    promptWatchdog.forget(p);
    const at = placed.get(promptKey(p));
    failUnshownPrompt(p, promptExpiredError());
    // An open sheet reloads and finds its request gone, so its Allow can no longer approve it.
    notifyPromptWindow(p.kind as PromptKind, p.requestID, at);
  };

  cancelSitePrompts = (originator) => {
    const site = normalizeOriginator(originator);
    const mine = (o: unknown) => typeof o === 'string' && normalizeOriginator(o) === site;
    const prompts: WatchedPrompt[] = [];
    const bundles = new Set<string>();
    for (const [id, { request }] of pendingPermissionRequests) {
      if (!mine(request.originator)) continue;
      const bundle = permissionBundler.findByRequest(id);
      if (bundle) {
        if (!bundles.has(bundle.id)) prompts.push({ kind: 'bundle', requestID: bundle.id });
        bundles.add(bundle.id);
      } else prompts.push({ kind: 'permission', requestID: id });
    }
    for (const [id, { request }] of pendingGroupedPermissionRequests)
      if (mine(request.originator)) prompts.push({ kind: 'groupedPermission', requestID: id });
    for (const [id, { request }] of pendingCounterpartyPermissionRequests)
      if (mine(request.originator)) prompts.push({ kind: 'counterpartyPermission', requestID: id });
    for (const p of prompts) {
      promptWatchdog.forget(p);
      const at = placed.get(promptKey(p));
      failUnshownPrompt(p, promptExpiredError());
      notifyPromptWindow(p.kind as PromptKind, p.requestID, at);
    }
    const running = payCallsInFlight.get(permissionSite(originator)) ?? 0;
    console.warn('[background] site call timed out: closed', prompts.length, 'sheet(s); pay calls running', running);
    // Each closed sheet stops at most one payment; any running beyond that were already approved.
    return { cancelled: prompts.length, committed: running > prompts.length };
  };

  showUnlockUi = (more = false) => {
    sheetFirst.notePromptShown();
    // The panel in the window that asked shows its own unlock screen, but only if told (it may think it is unlocked
    // after the inactivity lock) and only if no stale prompt overlay covers it. A caller with no panel in its window
    // (an installed app, another browser window) gets the unlock window: it can't see a panel elsewhere (PR 766).
    if (hasSidePanel()) {
      const { panels, window, tabs } = unlockPlaces();
      for (const on of panels) {
        shownOn.delete(on);
        postToPanel(on, ...panelUnlockMessages());
      }
      const asked = more && tabs.length > 0 && tabs.every((t) => unlockAskedFor.has(t));
      tabs.forEach((t) => unlockAskedFor.add(t));
      if (window && !asked) showPromptUi('unlock');
      return;
    }
    // The phone and web wallet's page renders its own unlock UI; never force a window over it just to unlock.
    if (activePopupPorts.size > 0) {
      shownOn.clear();
      panelUnlockMessages().forEach((m) => postToPanels(m));
      return;
    }
    showPromptUi('unlock');
  };

  // Wire the 1Sat permission module's prompt bridge into the prompt flow.
  // Done once during background init so showOneSatPrompt has a working
  // bridge before initWallet (called on unlock) registers the module.
  initOneSatPromptBridge({
    showPrompt: (requestID) => showPromptUi('oneSatPermission', requestID),
  });

  // Passkey hand-off from web.bwalletx.com (VITE_SEEDLESS=1 builds only; notes/extension-passkey-handoff.md). The
  // manifest lets only that exact page message the extension; this re-checks sender.origin anyway. The words are
  // parked in chrome.storage.session and are NEVER restored here or logged: the popup releases them after the
  // person types the code the web page shows. Anything refused gets the same generic answer.
  if (HANDOFF_ENABLED) {
    void sweepExpiredHandoff();
    chrome.alarms?.onAlarm.addListener((a) => a.name === HANDOFF_ALARM && void sweepExpiredHandoff());
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  chrome.runtime.onMessage.addListener(function onRuntimeMessage(message: any, sender, answer: CallbackResponse) {
    // Every refusal by the user carries code ERR_PERMISSION_DENIED (services/userDenied.ts), so a site can tell
    // "declined" from "failed" on every path (extension, phone dApp browser, bApp frames, pairing).
    // A site's failure also says what kind it is (class, fault, retry: services/siteError.ts, docs/BRC-100.md).
    const toSite = !isExtensionSender(sender, chrome.runtime.id);
    const sendResponse: CallbackResponse = (response) => {
      const coded = withPromptNotShownCode(withRefusalCode(withDenialCode(response)));
      // It ended with another page's sheet, and its own page is still there: nobody has answered it. It is asked again
      // from the start, so it gets a sheet of its own (services/promptPlace.ts endsWithPage).
      if (toSite && (coded as { code?: unknown } | undefined)?.code === PAGE_GONE_CODE && askAgain(message)) {
        setTimeout(() => onRuntimeMessage(message, sender, answer), 0);
        return;
      }
      if (toSite && message && typeof message === 'object') askingTabs.end(message);
      answer(toSite ? withFailureFields(message?.action, coded) : coded);
    };
    console.log(
      '[background] Received message:',
      message.action,
      'originator:',
      message.originator,
      'from:',
      sender.origin,
    );
    // A site's wallet call: the wallet's background syncs hold off until its sheet is up (services/sheetFirst.ts).
    if (message?.originator && !isExtensionSender(sender, chrome.runtime.id)) sheetFirst.noteSiteRequest();
    // Whether a site's call followed a tap (never the wallet's own pages asking about a site).
    if (typeof message?.originator === 'string' && !isExtensionSender(sender, chrome.runtime.id))
      leftOut.taps.note(message.originator, message.tap);

    // Passkey hand-off from web.bwalletx.com, forwarded by content.ts (VITE_SEEDLESS=1 only). sender.origin is Chrome's
    // own value for the tab; handleExternalHandoff accepts exactly https://web.bwalletx.com plus the one-time nonce.
    if (HANDOFF_ENABLED && message?.action === 'bwxExtHandoff') {
      void handleExternalHandoff(message.data, sender.origin).then((ok) => (sendResponse as (r: unknown) => void)({ ok }));
      return true;
    }

    // Live-balance messages are for the wallet page (src/mobile/wallet/live/liveBus.ts), not the wallet: never
    // answer them here, so a page's session report can never reach a wallet method or a connect prompt.
    if (message?.action === 'bwxSessionSpend' || message?.action === 'bwxLiveSpend') return false;
    // A sub-frame's content script asks whether to expose window.CWI there (services/frameAccess.ts). Answered from
    // Chrome's sender only; every later wallet call is checked again the same way, so this is a courtesy, not the gate.
    if (message?.action === 'bwxFrameCheck') {
      const f = sender.id === chrome.runtime.id ? framePolicy(sender) : undefined;
      answer({ ok: !!f && f.ok && f.framed } as unknown as Parameters<CallbackResponse>[0]);
      return false;
    }
    // Feed-author binding (services/feedAuthorRelay.ts): the panel's signed claim is sent from here, because bChatX's
    // CORS doesn't allow chrome-extension://. Only for the wallet's own pages, only to that one URL.
    if (message?.action === FEED_AUTHOR_RELAY_ACTION) {
      void answerFeedAuthorRelay(message, isExtensionSender(sender, chrome.runtime.id)).then((a) =>
        answer(a as unknown as Parameters<CallbackResponse>[0]),
      );
      return true;
    }
    // Connected-site theme (mobile/theme/connectTheme.ts): the id comes from the page, the origin from Chrome.
    if (message?.action === 'bwxSiteTheme') {
      if (sender.id === chrome.runtime.id && sender.tab?.id !== undefined && sender.frameId === 0) {
        // The page's path, from Chrome's sender.url (never from the message), picks a path sub-theme.
        let path: string | null = null;
        try {
          const u = sender.url ? new URL(sender.url) : null;
          if (u && u.origin === sender.origin) path = u.pathname;
        } catch {
          /* no path */
        }
        if (sender.origin)
          siteLook.announced(
            sender.tab.id,
            { theme: siteThemeFor(sender.origin, message.theme), origin: sender.origin, path },
            message.asked === true, // our content script's word, never the page's
          );
      }
      return false;
    }
    // One player at a time (mobile/chat/gameRoomLive.ts): a bChatX room tab playing its live video. The origin is
    // Chrome's, the shape re-checked; panels get only { room, playing, visible, tabId }.
    if (message?.action === ROOM_PLAYING_ACTION) {
      if (sender.id === chrome.runtime.id && sender.frameId === 0 && sender.tab?.id !== undefined && roomTabOrigin(sender.origin)) {
        const data = parseRoomPlaying(message.data);
        if (data) {
          roomTabs.add(sender.tab.id);
          postToPanels({ action: ROOM_TAB_ACTION, ...data, tabId: sender.tab.id });
        }
      }
      return false;
    }
    // A newly opened panel asks open room tabs to re-announce (content.ts forwards it to bChatX pages only).
    if (message?.action === ROOM_QUERY_ACTION) {
      if (isExtensionSender(sender, chrome.runtime.id)) {
        chrome.tabs?.query({}, (tabs) => {
          for (const t of tabs || []) {
            if (t.id === undefined) continue;
            chrome.tabs.sendMessage(t.id, { action: ROOM_QUERY_ACTION })?.catch(() => undefined);
          }
        });
      }
      return false;
    }
    // content.ts: the page masked, clipped, faded or removed the in-page sheet (services/inPageTamper.ts). The pending
    // request moves to the wallet's own window, nothing is denied, and this tab gets no in-page sheet again. Answered
    // here, before the wallet-pages-only list: a content script's sender.origin is the site's, so that list refused
    // every report (b-Aware, 19 Dec 2026).
    if (message?.action === SHEET_TAMPERED_ACTION) {
      const tabId = tamperedSheetTab(sender, chrome.runtime.id, inPageSheet?.tabId);
      if (tabId !== undefined) {
        inPageTamperedTabs.add(tabId);
        sheetToWindow();
      }
      sendResponse({ type: SHEET_TAMPERED_ACTION, success: tabId !== undefined });
      return true;
    }
    // A site's own Disconnect (content.ts): the origin comes from Chrome, never from the page.
    if (message?.action === 'bwxSiteDisconnect') {
      if (sender.id === chrome.runtime.id && sender.frameId === 0 && sender.origin) {
        const { originator } = originatorForOrigin(sender.origin);
        if (originator) {
          void updateReconnectState((s) => ({ state: noteDisconnect(s, originator, Date.now()), result: null }));
          noLongerConnected(originator);
          // Disconnect revokes the site's balance read too: its grant is deleted, and until it reconnects the grant
          // reads as absent (needsReconnect) even where the store was not open to delete it.
          void revokeBalanceGrant(originator);
          void endSiteLists(originator).catch((e: unknown) => console.warn('[disconnect] lists not ended:', e));
          void endCallApp(originator, 'disconnected');
        }
        // Disconnected: the panel drops the site's look, its bundled pack and its path sub-theme too (the pack was
        // left on before 27 Nov). content.ts stops re-announcing the page until it talks to the wallet again.
        if (sender.tab?.id !== undefined) siteLook.signedOut(sender.tab.id);
      }
      return false;
    }
    // Subscribe requests are answered by the wallet page (src/mobile/pots/siteSubscribe.ts), never by a wallet method.
    // SUBSCRIPTIONS_ENABLED written out (literal env) so the minifier drops it from a store bundle.
if (!(
  import.meta.env.VITE_STORE_BUILD === '1' ||
  import.meta.env.VITE_CHANNEL === 'ios-store' ||
  import.meta.env.VITE_CHANNEL === 'android-play'
) && message?.action === 'bwxSubscribe') return false;

    // Check if message is from our own extension pages. Admin status follows from THIS, never from an
    // originator string a page supplies (security review H1).
    const isFromExtension = isExtensionSender(sender, chrome.runtime.id);

    // Just before something with a lasting effect is done: is the page that asked still there to hear of it
    // (services/pageThere.ts)? Gone: nothing is done, its call ends with ERR_PAGE_GONE, and another page's is asked again.
    const yes = isFromExtension && hasSidePanel() && !pageChecked.has(message) ? allowedPrompt(message) : undefined;
    const askers = yes ? lastingAskers(yes.kind, yes.requestID) : [];
    if (askers.length) {
      void goneAskers(askers).then((gone) => {
        pageChecked.add(message);
        if (!gone.length) return void onRuntimeMessage(message, sender, answer);
        const { message: error, code } = pageGoneError();
        sendResponse({ type: message.action, success: false, error, code });
        const end = () => gone.forEach((a) => pageGone(a.tabId, false, undefined, a.at));
        // A site's card says so first (BundleSheet.tsx holds it on screen); ending it closes the window.
        if (yes?.kind === 'bundle') setTimeout(end, PAGE_GONE_SAID_MS);
        else end();
      });
      return true;
    }

    // A web page whose host is the bare extension id (http://<extid>/) would pass the host cross-check below
    // and become the wallet itself. Refuse the admin originator from anything but our own pages.
    const reserved = reservedOriginatorRefusal(isFromExtension, message?.originator, ADMIN_ORIGINATOR);
    if (reserved) {
      sendResponse({ type: message?.action, success: false, error: reserved, code: ORIGIN_CODE });
      return true;
    }

    // A page message with no claimed originator takes the sender's real one, so it is never checked (or granted)
    // as "no site" (payment-safety audit 24 Oct 2026, B1 Low).
    if (!isFromExtension && message && typeof message === 'object' && !message.originator && sender.origin) {
      const filled = originatorForOrigin(sender.origin);
      if (filled.originator) message.originator = filled.originator;
    }

    // Cross-validate originator against sender.origin for external messages
    if (!isFromExtension && message.originator && sender.origin) {
      // The originator must be the one derived from the sender's origin; plain-http (non-loopback) senders are
      // refused so they never share an https site's grants or allowances (security review M3).
      const expected = originatorForOrigin(sender.origin);
      if (!expected.originator) {
        sendResponse({ type: message.action, success: false, error: expected.error, code: ORIGIN_CODE });
        return true;
      }
      if (message.originator !== expected.originator) {
        sendResponse({ type: message.action, success: false, error: 'Origin mismatch', code: ORIGIN_CODE });
        return true;
      }
    }

    // Remember which tab each waiting call came from, so its sheet opens where the person is. Before every gate, as a
    // gate can ask too (a framed site), and until its answer goes back. Chrome's sender, never the page's word; `app`
    // is our content script's. A session-spend note gets no answer, so it is not a call.
    if (
      !isFromExtension &&
      message &&
      typeof message === 'object' &&
      message.originator &&
      sender.tab?.id !== undefined &&
      message.action !== 'bwxSessionSpend'
    ) {
      const asker: Asker = {
        tabId: sender.tab.id,
        windowId: sender.tab.windowId,
        app: message.app === true,
        page: sender.frameId === 0 ? sender.origin : pageOrigin(sender.tab.url),
        doc: sender.frameId === 0 ? sender.documentId : undefined,
        at: sender.documentId,
      };
      // The page loaded again and already asks: the sheet over the old one, and what that one asked, went with it.
      const newer = inPageSheet?.tabId === asker.tabId && !!inPageSheet.doc && inPageSheet.doc !== asker.doc;
      if (asker.doc && (newer || askingTabs.loadedAgain(asker.tabId, asker.doc)))
        pageGone(asker.tabId, false, asker.doc);
      if (!askingTabs.isWaiting(message) && hasSidePanel())
        setTimeout(() => bringSharedForward(message, message.originator, asker), SAME_QUESTION_MS);
      askingTabs.begin(message, message.originator, asker);
      void isAppWindow(asker.windowId);
    }

    // window.CWI.openWallet() (services/openWalletSite.ts): a site's "Open wallet" tap shows the person's own wallet.
    // Before the framed-site check, so a frame is refused here instead of getting a pair sheet. Only `toggle` is
    // read from the message (may this press close it again?): the frame, tab and window are Chrome's. The side panel is opened before any await (it needs the tap).
    if (isOpenWalletAction(message?.action)) {
      if (isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      const from = {
        topFrame: sender.frameId === 0,
        tabId: sender.tab?.id,
        windowId: sender.tab?.windowId,
        app: message.app === true, // our content script's word, never the page's (services/appWindow.ts)
        site: normalizeOriginator(originatorForOrigin(sender.origin).originator ?? ''),
      };
      const deps = { ...chromeOpenWalletDeps(chrome as unknown as OpenWalletChrome), waitsInPanel, waitsInWindow, mayClose: () => connectedNow(from.site) };
      void (
        message.params?.toggle === true
          ? walletToggle.press(from, openWalletLimiter, deps)
          : runOpenWallet(from, openWalletLimiter, deps)
      ).then((r) => sendResponse({ type: message.action, ...r }));
      return true;
    }

    // Sign-in signatures are bound to the caller's real origin (services/signInBinding.ts, security review 2 Nov 2026):
    // createSignature under a sign-in protocol must sign exactly this origin's challenge, and the SSO hub's protocol is
    // for id.bwalletx.com only. sender.origin is Chrome's (or the native WebView's / the bApp frame's), never the page's.
    // Before the frame sheet below, any unlock and any permission sheet.
    if (!isFromExtension && message?.originator !== ADMIN_ORIGINATOR) {
      const refusal = signInBindingRefusal(String(message?.action ?? ''), message?.params, sender.origin);
      if (refusal) {
        noteSignInRefused(signInRefused(String(message?.action ?? ''), message?.params, sender.origin, refusal));
        sendResponse({ type: message?.action, success: false, error: refusal, code: refusalCode(refusal) });
        return true;
      }
    }

    // Framed sites (services/frameAccess.ts). Everything comes from Chrome's sender (frameId, origin, tab.url,
    // documentLifecycle), never from the message: an https frame under an https top only, and the first spend/sign
    // from a new (frame origin, top origin) pair asks afresh. Grants stay keyed to the frame's own origin.
    if (!isFromExtension) {
      // Our own apps' mail and contacts are for their own page, never a frame (services/contactsRead.ts): refused before
      // the sheet about using the wallet inside another site.
      if (isTopPageOnly(message?.action) && sender.frameId !== 0) {
        sendResponse({ type: message.action, success: false, error: 'Open the app on its own page', code: 'ORIGIN' });
        return true;
      }
      const frame = framePolicy(sender);
      if (!frame.ok) {
        sendResponse({ type: message?.action, success: false, error: frame.error, code: ORIGIN_CODE });
        return true;
      }
      // A framed page signs nobody in, but for the exact cases in frameAccess.ts. Before the pair sheet.
      const signInTop = isBoundSignCall(String(message?.action ?? ''), message?.params) ? frameSignInRefusal(sender) : null;
      if (signInTop) {
        noteSignInRefused(
          signInRefused(message.action, message.params, sender.origin, FRAMED_SIGN_IN_REFUSAL, signInTop),
        );
        sendResponse({ type: message.action, success: false, error: FRAMED_SIGN_IN_REFUSAL, code: ORIGIN_CODE });
        return true;
      }
      if (frame.framed) {
        const originator = typeof message?.originator === 'string' ? message.originator : frame.frameHost;
        framedContext.note(originator, frame.topHost, Date.now());
        const { frameHost, topHost } = frame;
        if (
          message &&
          typeof message === 'object' &&
          !framePairPassed.has(message) &&
          needsPairApproval(message.action) &&
          !isFamilyPair(frameHost, topHost)
        ) {
          const key = pairKey(frameHost, topHost);
          void framePairs
            .has(frameHost, topHost)
            .then(async (approved) => {
              if (approved) return;
              // A blocked site gets no pair sheet either (the Block gate further down runs after this one).
              if (await siteBlocked(originator)) throw siteBlockedError();
              let ask = framePairAsks.get(key);
              if (!ask) {
                ask = askFramePair(originator, topHost)
                  .then(() => framePairs.add(frameHost, topHost))
                  .finally(() => framePairAsks.delete(key));
                framePairAsks.set(key, ask);
              }
              await ask;
            })
            .then(
              () => {
                framePairPassed.add(message);
                onRuntimeMessage(message, sender, answer);
              },
              (e: unknown) =>
                sendResponse(
                  (e as { code?: unknown } | null)?.code === SITE_BLOCKED_CODE
                    ? { type: message.action, success: false, error: (e as Error).message, code: SITE_BLOCKED_CODE }
                    : { type: message.action, success: false, error: 'Permission denied by user' },
                ),
            );
          return true;
        }
      }
    }

    // Wallet-internal protocols (bTrust, Locks, funds, presign…) are never available to an outside site or app,
    // and the refusal comes before any unlock or permission sheet (services/reservedProtocols.ts, audit C1).
    if (!isFromExtension && message?.originator !== ADMIN_ORIGINATOR) {
      const refusal =
        reservedProtocolRefusal(String(message?.action ?? ''), message?.params) ??
        // The wallet's own action labels (services/reservedLabels.ts): refused the same way, before any sheet.
        reservedLabelRefusal(String(message?.action ?? ''), message?.params) ??
        // Protocols pinned to their home site (services/pinnedProtocols.ts): a user's private archive keys.
        pinnedProtocolRefusal(
          String(message?.action ?? ''),
          message?.params,
          sender.origin ? normalizeOriginator(sender.origin) : undefined,
        ) ??
        // The site-only key (services/siteKeys.ts): keyID must be this site's own host, counterparty self, and no
        // linkage reveal. Also enforced on the wallet itself (initWallet.ts guardSiteKeys); refused here before a sheet.
        siteKeyRefusal(
          String(message?.action ?? ''),
          message?.params,
          typeof message?.originator === 'string' ? message.originator : '',
        );
      if (refusal) {
        sendResponse({ type: message.action, success: false, error: refusal, code: refusalCode(refusal) });
        return true;
      }
    }

    // Block this site (BundleSheet): ONE gate for every site call (b-Aware, 15 Dec 2026). A blocked site's message is
    // refused here, before any per-action handler, sheet, unlock window or standing grant: envelopes and streaming,
    // mintPrivate, twetch.*, proveHoldings, swaps, theme offers and every CWI call alike. The listener is synchronous,
    // so the store is read first and the message then re-enters this listener (the framePairPassed pattern above).
    // The handlers' own siteBlocked checks stay as a second line.
    const blockSite = blockGateOriginator(isFromExtension, message?.originator, ADMIN_ORIGINATOR);
    if (blockSite && message && typeof message === 'object' && !siteBlockPassed.has(message)) {
      const pass = () => {
        siteBlockPassed.add(message);
        onRuntimeMessage(message, sender, answer);
      };
      // A block store that can't be read refuses too (fail closed, CTO audit 16 Dec 2026), with its own message.
      const refuse = (err: Error & { code?: string }) =>
        sendResponse({ type: message.action, success: false, error: err.message, code: err.code });
      void siteBlockState(blockSite).then(
        (state) => {
          if (state === 'open') return pass();
          if (state === 'blocked') return refuse(siteBlockedError());
          refuse(blockUnknownError());
        },
        () => refuse(blockUnknownError()),
      );
      return true;
    }

    // Streaming spending grants (services/streamGrants.ts). A site's request/revoke/status: the originator is
    // always Chrome's (or the native WebView's) sender.origin, never anything the page put in the message.
    if (!isFromExtension && isSpendingAuthAction(message?.action)) {
      const derived = originatorForOrigin(sender.origin);
      if (!derived.originator) {
        sendResponse({ type: message.action, success: false, error: derived.error });
        return true;
      }
      void handleSpendingAuth(String(message.action), derived.originator, message.params, sendResponse, message);
      return true;
    }
    // wallet.mintPrivate (services/mintPrivateSite.ts). Same rule: the originator is the browser's sender.origin.
    // Extension pages never use this route (the wallet's own vault mints directly).
    if (isMintPrivateAction(message?.action)) {
      if (isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      const derived = originatorForOrigin(sender.origin);
      if (!derived.originator) {
        sendResponse({ type: message.action, success: false, error: derived.error });
        return true;
      }
      void handleMintPrivateSite(normalizeOriginator(derived.originator), message.params, message).then((r) =>
        sendResponse({ type: message.action, ...r }),
      );
      return true;
    }
    // twetch.* (services/twetchSite.ts, window.CWI.twetch.*): same rules as the paired phone's twetchCalls.ts. The
    // origin is Chrome's sender.origin; extension pages are refused inside routeTwetchMessage.
    if (isTwetchAction(message?.action)) {
      void routeTwetchMessage(message, { origin: sender.origin, isFromExtension }, (action, origin) => twetchDeps(action, origin, message)).then((r) =>
        sendResponse({ type: message.action, ...r }),
      );
      return true;
    }
    // The Twetch sheet's answer. Extension pages only: a site can never answer its own sheet.
    if (message?.action === 'TWETCH_RESPONSE') {
      if (!isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      const requestID = String((message as { requestID?: unknown }).requestID ?? '');
      const pending = pendingTwetchRequests.get(requestID);
      pendingTwetchRequests.delete(requestID);
      pending?.resolve((message as { allow?: unknown }).allow === true && !!pending);
      sendResponse({ type: message.action, success: !!pending });
      closeDappPopupIfNoUi();
      return true;
    }
    // The link-addresses sheet's answer. Extension pages only: a site can never answer its own sheet.
    if (message?.action === 'PROVE_HOLDINGS_RESPONSE') {
      if (!isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      const requestID = String((message as { requestID?: unknown }).requestID ?? '');
      const pending = pendingProveHoldings.get(requestID);
      pendingProveHoldings.delete(requestID);
      pending?.resolve((message as { allow?: unknown }).allow === true && !!pending);
      sendResponse({ type: message.action, success: !!pending });
      closeDappPopupIfNoUi();
      return true;
    }
    // The document-keys warning is on screen: from here it counts as the site's one for the day.
    if (message?.action === 'OUTSIDER_SHOWN') {
      if (isFromExtension) pendingOutsiders.get(String((message as { requestID?: unknown }).requestID ?? ''))?.shown();
      sendResponse({ type: message.action, success: isFromExtension });
      return true;
    }
    // The document-keys warning's answer. Extension pages only: a site can never answer its own.
    if (message?.action === 'OUTSIDER_RESPONSE') {
      if (!isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      const requestID = String((message as { requestID?: unknown }).requestID ?? '');
      const pending = pendingOutsiders.get(requestID);
      pendingOutsiders.delete(requestID);
      pending?.resolve((message as { allow?: unknown }).allow === true);
      sendResponse({ type: message.action, success: !!pending });
      closeDappPopupIfNoUi();
      return true;
    }
    // window.CWI.proveHoldings() (services/proveHoldingsSite.ts): bChatX / bit-sign only, origin from Chrome.
    if (isProveHoldingsAction(message?.action)) {
      if (isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      void runSiteProveHoldings(sender.origin, proveHoldingsDeps(message)).then((r) =>
        sendResponse({ type: message.action, ...r }),
      );
      return true;
    }
    // window.CWI.swap.{offer, accept} (services/swapSite.ts): bChatX only, origin from Chrome's sender.origin.
    if (isSwapAction(message?.action)) {
      if (isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      // Store editions have no swaps (STORE-AUDIT A7.10). The literal flag folds, so the swap code (offer, accept,
      // withdraw) is left out of the store bundle; since #702 the release path reaches the withdraw code.
      if (!PRIVATE_OFFERS_ENABLED) {
        sendResponse({ type: message.action, success: false, error: 'Unsupported request' });
        return true;
      }
      void runSiteSwap(String(message.action), sender.origin, message.params, () => swapDeps(message)).then((r) =>
        sendResponse({ type: message.action, ...r }),
      );
      return true;
    }
    // window.CWI.theme.offer (services/themeOfferSite.ts): family sites only, top frame, origin from Chrome.
    if (isThemeOfferAction(message?.action)) {
      if (isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      void runThemeOffer(sender.origin, sender.frameId === 0, message.params, themeOfferDeps(message)).then(
        (r) => sendResponse({ type: message.action, ...r }),
        // A refused sheet (blocked site, too many waiting) throws from its ask: the site still gets an answer.
        (e: unknown) =>
          sendResponse({ type: message.action, success: false, error: e instanceof Error ? e.message : String(e) }),
      );
      return true;
    }
    // The theme offer sheet's answer. Extension pages only: a site can never answer its own sheet.
    if (message?.action === 'THEME_OFFER_RESPONSE') {
      if (!isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      const requestID = String((message as { requestID?: unknown }).requestID ?? '');
      const pending = pendingThemeOffers.get(requestID);
      pendingThemeOffers.delete(requestID);
      const a = (message as { answer?: unknown }).answer;
      pending?.resolve(a === 'used' || a === 'never' ? a : 'declined');
      sendResponse({ type: message.action, success: !!pending });
      closeDappPopupIfNoUi();
      return true;
    }
    // Private offers held on this device (the room's seller banner asks before it shows Withdraw), and Withdraw itself:
    // the held token output is spent back to this wallet so the signed half can never complete (swapActions
    // withdrawSwap). The wallet's own pages only, after the person confirmed on the banner; bWalletX only (literal).
    if (PRIVATE_OFFERS_ENABLED && (message?.action === PRIVATE_OFFER_HELD || message?.action === PRIVATE_OFFER_WITHDRAW)) {
      if (!isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      const ref = String((message as { ref?: unknown }).ref ?? '');
      void (async () => {
        const d = await swapDeps();
        if (message.action === PRIVATE_OFFER_HELD) {
          const held = (await d.reservations.list()).map((r) => ({ ref: r.ref, tokenId: r.tokenId, expiresAt: r.expiresAt }));
          // With a ref: the indexer fee withdrawing it pays, for the confirm step (b-Aware 881). null = can't be read.
          const feeSats =
            ref && held.some((h) => h.ref === ref)
              ? await withdrawFee(d.ctx, d.reservations, ref).catch(() => null)
              : undefined;
          return { success: true, data: { held, ...(feeSats !== undefined ? { feeSats } : {}) } };
        }
        if (!/^[\w.:-]{1,100}$/.test(ref)) return { success: false, error: 'ref missing' };
        // The fee the confirm step showed. Without one the person never saw a fee, so nothing goes (b-Aware 15 Dec 2026).
        const maxFee = confirmedWithdrawFee((message as { maxFeeSats?: unknown }).maxFeeSats);
        if (maxFee === null) return { success: false, error: WITHDRAW_FEE_UNCONFIRMED };
        return { success: true, data: await withdrawSwap(d.ctx, d.reservations, ref, maxFee) };
      })()
        .catch((e: unknown) => ({ success: false, error: e instanceof Error ? e.message : String(e) }))
        .then((r) => sendResponse({ type: message.action, ...r }));
      return true;
    }
    // The swap sheet's answer. Extension pages only: a site can never answer its own sheet.
    if (message?.action === 'SWAP_RESPONSE') {
      if (!isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      const requestID = String((message as { requestID?: unknown }).requestID ?? '');
      const pending = pendingSwapRequests.get(requestID);
      pendingSwapRequests.delete(requestID);
      pending?.resolve((message as { allow?: unknown }).allow === true && !!pending);
      sendResponse({ type: message.action, success: !!pending });
      closeDappPopupIfNoUi();
      return true;
    }
    // The private-mint sheet's answer. Extension pages only: a site can never answer its own sheet.
    if (message?.action === 'MINT_PRIVATE_RESPONSE') {
      if (!isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      const requestID = String((message as { requestID?: unknown }).requestID ?? '');
      const pending = pendingMintPrivateRequests.get(requestID);
      pendingMintPrivateRequests.delete(requestID);
      const allow = (message as { allow?: unknown }).allow === true && !!pending && pairedGrantAllowed(pending.request.originator);
      pending?.resolve(allow);
      sendResponse({ type: message.action, success: !!pending });
      closeDappPopupIfNoUi();
      return true;
    }
    // Settings › Envelopes and Coin return. Extension pages only.
    if (typeof message?.action === 'string' && message.action.startsWith('ENVELOPE')) {
      if (!isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      // Store builds have no envelopes (storeBuild.ts ENVELOPES_ENABLED).
      if (!ENVELOPES_ENABLED) {
        sendResponse({ type: message.action, success: false, error: 'Not supported' });
        return true;
      }
      void handleEnvelopesInternal(message as { action: string } & Record<string, unknown>, sendResponse);
      return true;
    }
    // The wallet's own Streaming permissions screen and the grant sheet. Extension pages only.
    if (typeof message?.action === 'string' && message.action.startsWith('STREAM_GRANT')) {
      if (!isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      void handleStreamGrantInternal(message as { action: string } & Record<string, unknown>, sendResponse);
      return true;
    }

    // Queued sends the network has not accepted (services/stuckSends.ts resolveUnsent): list them, send one now, or
    // cancel one the network never got (releases its inputs). Extension pages only; never a site.
    if (message?.action === 'UNSENT_SENDS') {
      if (!isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }
      void (async () => {
        const ctx = accountContext;
        if (!ctx) throw new Error('Unlock your wallet first');
        const m = message as { txid?: string; how?: 'send' | 'cancel'; confirmed?: boolean };
        if (!m.txid) return { queued: await ctx.listUnsent(), notSent: await ctx.listNotSent() };
        if (m.how !== 'send' && m.how !== 'cancel') throw new Error('Say send or cancel');
        // `confirmed`: a held payment's Send now after the wallet's confirmation sheet (components/HeldPayments.tsx).
        const out = await ctx.resolveUnsent(m.txid, m.how, { confirmed: m.confirmed === true });
        if (out.ok && out.result === 'cancelled') notifyBalanceUpdate();
        if (out.ok && out.result === 'still-queued') sendRetry.arm();
        return out;
      })()
        .then((data) => sendResponse({ type: 'UNSENT_SENDS', success: true, data }))
        .catch((e: unknown) =>
          sendResponse({ type: 'UNSENT_SENDS', success: false, error: e instanceof Error ? e.message : String(e) }),
        );
      return true;
    }

    // Actions that don't require authorization
    const noAuthRequired = [
      YoursEventName.SWITCH_ACCOUNT,
      YoursEventName.SIGNED_OUT,
      // CWI auth check (no auth required - just checks status)
      CWIEventName.IS_AUTHENTICATED,
      // CWI discovery (no auth required - substrate detection ping)
      CWIEventName.GET_VERSION,
      // Permission responses from popup
      'PERMISSION_RESPONSE',
      'BUNDLE_PERMISSION_RESPONSE',
      'BUNDLE_SHEET_FREEZE',
      'BUNDLE_SHEET_ACTIVE',
      'GET_BUNDLE_ALLOWANCE',
      'GROUPED_PERMISSION_RESPONSE',
      'COUNTERPARTY_PERMISSION_RESPONSE',
      'ONE_SAT_PERMISSION_RESPONSE',
      'USB_CHECK_RESPONSE',
      // Prompt window flow queries
      'GET_PROMPT_PAYLOAD',
      'GET_NEXT_PROMPT',
      'CLOSE_PROMPT_WINDOW',
      'INPAGE_SHEET_CHECK',
      // The in-page sheet's "Open in bWalletX" and ✕ (prompt-tab.tsx, PanelPrompt.tsx). Their cases below were
      // unreachable without these entries: the message fell through to the CWI path, never answered, so no window
      // opened and the caller got "message channel closed" (bChatX /welcome fresh-install test, 30 Oct 2026).
      'MOVE_PROMPT_TO_WINDOW',
      'DISMISS_PROMPT_PANEL',
      // Internal UI requests (no external domain)
      YoursEventName.GET_BALANCE,
      YoursEventName.GET_PUB_KEYS,
      YoursEventName.GET_LEGACY_ADDRESSES,
      YoursEventName.GET_RECEIVE_ADDRESS,
      YoursEventName.GET_SOCIAL_PROFILE,
      // Wallet lock/unlock
      'WALLET_LOCKED',
      'WALLET_UNLOCKED',
      // The page reloads into another account next (mobile/account/closeForReload.ts). Wallet pages only.
      CLOSE_FOR_RELOAD_ACTION,
      // Master backup/restore
      'MASTER_BACKUP',
      'MASTER_RESTORE',
      // USB key security (popup / USB window internal)
      'USB_REKEY',
      'USB_PING',
      'USB_BACKUP_CHUNK',
      'USB_BACKUP_SETTINGS',
      // Storage management (popup internal)
      'STORAGE_GET_INFO',
      'STORAGE_SYNC_BACKUPS',
      'STORE_BACKUP_BEFORE_SEND',
      'STORE_MAY_BE_OUT',
      'STORE_ACTION_STATUS',
      // A held seal's own transaction and its inputs' spenders (services/sealTxSpends.ts): read only.
      'SEAL_TX_SPENDS',
      'STORAGE_MOVE_STATUS',
      'STORAGE_MOVE_TO_DEVICE',
      // The balance card's truth lines (services/balanceTruth.ts): read only.
      'BALANCE_TRUTH',
      // How far the check of the wallet's own coins has got (utils/coinCheck.ts): read only.
      'COIN_CHECK',
      // What the 12 words would find again, before anything is removed (services/wordsAnswer.ts): read only.
      'WORDS_CHECK',
      // Whether an account's records changed since then: read only.
      'WORDS_STAMP',
      'STORAGE_REPAIR_WALLET',
      'STORAGE_REPAIR_SYNC',
      'STORAGE_RECOVER_MINED',
      'STORAGE_RECOVER_TXID',
      'LOCK_SCAN_STORE',
      'STORAGE_RECOVER_SEED_CHANGE',
      'STORAGE_FIND_MISSING_COINS',
      'STORAGE_RESTORE_MISSING_COINS',
      'STORAGE_RECONCILE_POSTAGE',
      'STORAGE_RESYNC_COINS',
      'COIN_CHECK_DUE',
      // The wallet heal (services/walletHeal.ts): Check my wallet now, and the stored result for the quiet line.
      'WALLET_HEAL_NOW',
      'WALLET_HEAL_GET',
      // The wallet's own pages in front / not (services/receiveWatch.ts). Extension pages only.
      'APP_FOREGROUND',
      'APP_BACKGROUND',
      // A Send page or an approval is open, or has closed (services/aboutToPay.ts).
      'ABOUT_TO_PAY',
      'STORAGE_RESTORE_BACKUP',
      'BSV21_FIX_STALE',
      'BSV21_FIX_UNSEEN',
      'STORAGE_SET_ACTIVE_STORAGE',
      'STORAGE_ADD_REMOTE',
      'STORAGE_REMOVE_REMOTE',
      // Permissions management (popup internal)
      'PERMISSIONS_LIST_ALL',
      'PERMISSIONS_QUERY_SPENT',
      'PERMISSIONS_REVOKE_ONE',
      'PERMISSIONS_REVOKE_ALL',
      'PERMISSIONS_LEFT_LIST',
      'PERMISSIONS_LEFT_FORGET',
      'SITE_TOKEN_CONSENT_LIST',
      'SITE_TOKEN_CONSENT_REVOKE',
      // Apps that can call as the person, and calls that went on after a lock (services/callSession.ts).
      ...CALL_APPS_ACTIONS,
      // Settings (popup internal)
      'UPDATE_FEE_RATE',
      // Address management (popup internal)
      'GET_DEPOSIT_ADDRESSES',
      'GENERATE_NEW_ADDRESS',
      // The Wallet home's refresh: its handler below was unreachable without this entry (the message fell through
      // to the CWI switch, which never answered, so every refresh waited out its 15 s timeout).
      'RESYNC_ADDRESSES',
      // The phone/web bridge gave up on a site's call: close its sheets (cancelSitePrompts). Wallet pages only.
      'SITE_CALL_TIMED_OUT',
    ];

    if (noAuthRequired.includes(message.action)) {
      // IS_AUTHENTICATED and GET_VERSION are read-only discovery endpoints safe for any caller.
      // Everything else is an internal popup→background message that requires the sender
      // to be the extension itself (not a web page proxied through the content script).
      const openToAll = [CWIEventName.IS_AUTHENTICATED, CWIEventName.GET_VERSION];
      if (!openToAll.includes(message.action) && !isFromExtension) {
        sendResponse({ type: message.action, success: false, error: 'Unauthorized' });
        return true;
      }

      // A site's liveness check keeps it "in use" for the reconnect gate (never opens a sheet).
      if (
        openToAll.includes(message.action) &&
        !isFromExtension &&
        typeof message.originator === 'string' &&
        message.originator !== ADMIN_ORIGINATOR
      )
        reconnectSeen(message.originator);
      switch (message.action) {
        case YoursEventName.SWITCH_ACCOUNT:
          switchAccount()
            .then(() => {
              sendResponse({ type: YoursEventName.SWITCH_ACCOUNT, success: true });
            })
            .catch((error) => {
              sendResponse({ type: YoursEventName.SWITCH_ACCOUNT, success: false, error: String(error) });
            });
          return true;
        case YoursEventName.SIGNED_OUT:
          return signOut();
        // CWI auth check
        case CWIEventName.IS_AUTHENTICATED:
          return processCWIIsAuthenticated(sendResponse);
        // CWI discovery - substrate detection ping, no wallet needed
        case CWIEventName.GET_VERSION:
          sendResponse({
            type: CWIEventName.GET_VERSION,
            success: true,
            // pinnedProtocols: sites can tell this wallet keeps pinned protocols (services/pinnedProtocols.ts) to their home site.
            data: { version: versionWithPins(`yours-wallet-${chrome.runtime.getManifest().version}`), pinnedProtocols: PINNED_PROTOCOLS_VERSION },
          });
          return true;
        // Permission responses from popup UI
        case 'PERMISSION_RESPONSE':
          return processPermissionResponse(message as { requestID: string; granted: boolean; expiry?: number });
        case 'BUNDLE_PERMISSION_RESPONSE':
          return processBundlePermissionResponse(
            message as {
              bundleID: string;
              decisions: Record<string, boolean>;
              allowanceUsd?: number;
              allowancePerPaymentUsd?: number;
              allowancePayees?: string[];
              envelopeUsd?: number;
              remember?: boolean;
              trustSite?: boolean;
              block?: boolean;
              seenHash?: string;
              seenIDs?: string[];
            },
            sendResponse,
          );
        case 'BUNDLE_SHEET_FREEZE':
          // The user touched the sheet: anything arriving now gets its own sheet.
          permissionBundler.freeze((message as { bundleID: string }).bundleID);
          sendResponse({ type: 'BUNDLE_SHEET_FREEZE', success: true });
          return true;
        case 'BUNDLE_SHEET_ACTIVE':
          // The person is going through the card's steps: it does not expire under them (services/sheetExpiry.ts).
          for (const i of permissionBundler.get((message as { bundleID: string }).bundleID)?.items ?? [])
            sheetExpiry.active(i.requestID);
          sendResponse({ type: 'BUNDLE_SHEET_ACTIVE', success: true });
          return true;
        case 'GET_BUNDLE_ALLOWANCE':
          getBundleAllowance((message as { originator: string }).originator)
            .then((data) => sendResponse({ type: 'GET_BUNDLE_ALLOWANCE', success: true, data }))
            .catch((error) => sendResponse({ type: 'GET_BUNDLE_ALLOWANCE', success: false, error: String(error) }));
          return true;
        case 'GROUPED_PERMISSION_RESPONSE':
          return processGroupedPermissionResponse(
            message as { requestID: string; granted: Partial<GroupedPermissions> | null; expiry?: number },
          );
        case 'COUNTERPARTY_PERMISSION_RESPONSE':
          return processCounterpartyPermissionResponse(
            message as { requestID: string; granted: Partial<CounterpartyPermissions> | null; expiry?: number },
          );
        case 'ONE_SAT_PERMISSION_RESPONSE': {
          const { requestID, approved } = message as { requestID: string; approved: boolean };
          const handled = handleOneSatPermissionResponse(requestID, !!approved);
          sendResponse({ type: 'ONE_SAT_PERMISSION_RESPONSE', success: handled });
          return true;
        }
        case 'USB_CHECK_RESPONSE': {
          const { requestID, ok } = message as { requestID: string; ok: boolean };
          const pending = pendingUsbChecks.get(requestID);
          pendingUsbChecks.delete(requestID);
          if (pending) {
            if (ok) pending.resolve();
            else pending.reject(new Error(USB_KEY_ABSENT_MESSAGE));
          }
          sendResponse({ type: 'USB_CHECK_RESPONSE', success: !!pending });
          return true;
        }
        // Prompt window payload/flow queries
        case 'GET_PROMPT_PAYLOAD': {
          const { kind, requestID } = message as { kind: string; requestID?: string };
          const on = surfaceOf(message.on);
          // One prompt on one surface: one that was moved is no longer this page's to answer.
          const payload = mayShowOn(on, { kind, requestID }) ? getPendingPromptPayload(kind, requestID) : undefined;
          if (payload) {
            if (hasSidePanel()) placed.set(promptKey({ kind, requestID }), on);
            shownOn.set(on, { kind, requestID });
            if (requestID) promptWatchdog.confirm({ kind, requestID });
          }
          // A frame over a page with nothing to show dims it for nothing: the card is in the window, or is answered.
          // What was in the frame and still waits goes to the window at once.
          else if (on === 'sheet' && !pendingPrompts().some((p) => mayShowOn('sheet', p))) {
            const left = pendingPrompts().find((p) => placed.get(promptKey(p)) === 'sheet');
            hideInPageSheet();
            if (left) showPromptWindow(left.kind, left.requestID);
          }
          console.log('[background] GET_PROMPT_PAYLOAD', kind, requestID, 'found:', !!payload);
          sendResponse({ type: 'GET_PROMPT_PAYLOAD', success: !!payload, data: payload });
          return true;
        }
        case 'GET_NEXT_PROMPT': {
          const on = surfaceOf(message.on);
          sendResponse({
            type: 'GET_NEXT_PROMPT',
            success: true,
            // Locked: the calls wait for the password, so the window asks to close at once and is handed the unlock screen.
            data: {
              prompt: getNextPendingPrompt(on),
              busy:
                inFlightDappRequests > 0 &&
                !(pendingWalletWaiters.length > 0 && !walletSetupActive) &&
                (on === 'window' || askingTabs.busy(on, inPageSheet?.tabId)),
            },
          });
          return true;
        }
        // The prompt window never closes itself. It asks here, and the background
        // closes it only if nothing is pending at that instant; otherwise it hands
        // back the next prompt to render. This removes the race where a prompt
        // queued between "nothing pending" and the actual close was denied as a
        // user dismissal by windows.onRemoved.
        case 'INPAGE_SHEET_CHECK': {
          // The in-page sheet proves it was put there by us (token from showInPageSheet), not framed by the site.
          const { token } = message as { token?: string };
          const ok = !!token && !!inPageSheet && token === inPageSheet.token;
          sendResponse({ type: 'INPAGE_SHEET_CHECK', success: ok });
          return true;
        }
        case 'RESYNC_ADDRESSES': {
          // The refresh button's address sync runs here, sharing the one in-flight run with the startup sync and
          // the alarm (services/addressResync.ts), so two syncs never overlap.
          const ctx = accountContext;
          if (!ctx) {
            sendResponse({ type: 'RESYNC_ADDRESSES', success: false, error: 'locked' });
            return true;
          }
          const manual = message.manual === true;
          if (
            !refreshShouldSync({
              manual,
              busy: ctx.addressSyncBusy(),
              lastFinishedAt: ctx.lastAddressSyncAt(),
              now: Date.now(),
            })
          ) {
            // An automatic refresh right after a finished run: storage is already current.
            sendResponse({ type: 'RESYNC_ADDRESSES', success: true });
            return true;
          }
          ctx
            // A manual refresh (the refresh button, "Tap to retry") shows its progress; the card's timer stays quiet.
            .resyncAddresses({ quiet: !manual })
            .then(() => sendResponse({ type: 'RESYNC_ADDRESSES', success: true }))
            .catch((err: unknown) =>
              sendResponse({
                type: 'RESYNC_ADDRESSES',
                success: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          return true;
        }
        case 'MOVE_PROMPT_TO_WINDOW': {
          // The in-page sheet couldn't arm its buttons (visibility check never passed): answer the
          // same pending request in the wallet's own popup window instead. Nothing is denied.
          sheetToWindow();
          sendResponse({ type: 'MOVE_PROMPT_TO_WINDOW', success: true });
          return true;
        }
        case 'DISMISS_PROMPT_PANEL': {
          // ✕ on a panel's or a page's sheet refuses what that sheet shows, and nothing else that is waiting: a request
          // from another window or an app is not on it (PR 766). What waited behind it is asked next.
          const on = surfaceOf(message.on);
          const said = { kind: String(message.kind ?? ''), requestID: message.requestID as string | undefined };
          const shown = shownOn.get(on) ?? (said.requestID ? said : undefined);
          if (on === 'sheet') hideInPageSheet();
          else hidePanelPrompt(on);
          denyPrompts((q) => (shown ? promptKey(q) === promptKey(shown) : placed.get(promptKey(q)) === on));
          showNextOn(on);
          sendResponse({ type: 'DISMISS_PROMPT_PANEL', success: true });
          return true;
        }
        case 'CLOSE_PROMPT_WINDOW': {
          const on = surfaceOf(message.on);
          const next = getNextPendingPrompt(on);
          if (next) {
            sendResponse({ type: 'CLOSE_PROMPT_WINDOW', success: false, data: { prompt: next } });
            return true;
          }
          // The password is asked for in the wallet's own window or panel, never on a sheet over a site.
          if (on === 'window' && pendingWalletWaiters.length > 0 && !walletSetupActive) {
            sendResponse({ type: 'CLOSE_PROMPT_WINDOW', success: false, data: { prompt: { kind: 'unlock' } } });
            return true;
          }
          shownOn.delete(on);
          if (on !== 'window') {
            if (on === 'sheet') hideInPageSheet();
            else hidePanelPrompt(on);
            if (pendingWalletWaiters.length > 0 && !walletSetupActive) showUnlockUi();
            sendResponse({ type: 'CLOSE_PROMPT_WINDOW', success: true });
            return true;
          }
          // Was `removeWindow(popupWindowId ?? sender.tab?.windowId)`: with the prompt in a normal tab that
          // removed the user's whole browser window (site tab included). Close only our own surface.
          void closePromptSurface(popupWindowId ?? sender.tab?.windowId, sender);
          sendResponse({ type: 'CLOSE_PROMPT_WINDOW', success: true });
          return true;
        }
        // Internal UI requests (no external domain, direct from popup)
        case YoursEventName.GET_BALANCE:
          processGetBalanceRequest(sendResponse);
          return true;
        case YoursEventName.GET_PUB_KEYS:
          processGetPubKeysRequest(sendResponse);
          return true;
        case YoursEventName.GET_LEGACY_ADDRESSES:
          processGetLegacyAddressesRequest(sendResponse);
          return true;
        case YoursEventName.GET_RECEIVE_ADDRESS:
          processGetReceiveAddressRequest(sendResponse);
          return true;
        case YoursEventName.GET_SOCIAL_PROFILE:
          processGetSocialProfileRequest(sendResponse);
          return true;
        case 'SITE_CALL_TIMED_OUT': {
          const originator = (message as { originator?: unknown }).originator;
          if (typeof originator !== 'string' || !originator) {
            sendResponse({ type: 'SITE_CALL_TIMED_OUT', success: false, error: 'originator required' });
            return true;
          }
          sendResponse({ type: 'SITE_CALL_TIMED_OUT', success: true, data: cancelSitePrompts(originator) });
          return true;
        }
        case 'WALLET_LOCKED': {
          // Gone immediately so lock never waits on hung AuthFetch/storage close.
          dropWalletContext('WALLET_LOCKED');
          chromeStorageService.clearPassKey().catch(() => {});
          sendResponse({ type: 'WALLET_LOCKED', success: true });
          return true;
        }
        case CLOSE_FOR_RELOAD_ACTION: {
          // In-page backgrounds only (phone, web, Desktop): the reload that follows ends this background, so close the
          // wallet's stores now instead of tearing them down mid-write. The extension's service worker outlives the
          // page and SWITCH_ACCOUNT reopens it, so it never closes for good there.
          if (IS_EXTENSION) {
            sendResponse({ type: CLOSE_FOR_RELOAD_ACTION, success: false, error: 'Not used in the extension' });
            return true;
          }
          closedForReload = true;
          failPendingStreamGrants();
          const opening = reinitPromise ?? initInFlight;
          const closing = dropWalletContextAndClose(CLOSE_FOR_RELOAD_ACTION);
          // An init still running (a switch during boot) closes its own wallet when it sees the bumped generation.
          void settleWithin(
            () => Promise.all([closing, opening?.catch(() => null)]),
            CLOSE_FOR_RELOAD_CAP_MS - 250,
          ).then((how) => {
            console.log(`[background] ${CLOSE_FOR_RELOAD_ACTION}: ${how}`, lastCloseSteps);
            sendResponse({ type: CLOSE_FOR_RELOAD_ACTION, success: true, data: { how, steps: [...lastCloseSteps] } });
          });
          return true;
        }
        case 'WALLET_UNLOCKED':
          // If wallet context already exists and has pending requests, skip reinitialization
          // to preserve active CWI operations (e.g., createAction waiting for permission)
          if (accountContext && pendingPermissionRequests.size > 0) {
            console.log(
              '[background] WALLET_UNLOCKED: skipping reinitialization, pending requests:',
              pendingPermissionRequests.size,
            );
            sendResponse({ type: 'WALLET_UNLOCKED', success: true });
            return true;
          }
          // Reinitialize wallet after user unlocks with password
          chromeStorageService.getAndSetStorage().then(() => {
            initializeWallet()
              .then(async (wallet) => {
                // Mark wallet as unlocked in storage BEFORE resolving waiters,
                // so requests resolved from the queue see the unlocked state.
                await chromeStorageService.update({ isLocked: false, lastActiveTime: Date.now() });

                sendResponse({ type: 'WALLET_UNLOCKED', success: !!wallet });

                // Resolve any CWI handlers waiting for the wallet
                if (wallet && pendingWalletWaiters.length > 0) {
                  for (const waiter of pendingWalletWaiters.splice(0)) {
                    waiter.resolve(wallet);
                  }
                }
                // Close the unlock popup only once fully idle: in-flight dApp
                // calls resumed by this unlock may still raise an approval
                // screen in this window; silent calls close it via their
                // completion hook moments later. Deferred so the resumed
                // handlers (microtasks behind the waiters above) can register
                // as in-flight before the idle check runs; a synchronous check
                // always saw zero and closed the window under the next prompt.
                setTimeout(closeDappPopupIfIdle, 50);
              })
              .catch((error: Error) => {
                console.error('Failed to initialize wallet:', error);
                sendResponse({ type: 'WALLET_UNLOCKED', success: false, error: error.message });
                for (const waiter of pendingWalletWaiters.splice(0)) {
                  waiter.reject(error);
                }
              });
          });
          return true;
        case 'MASTER_BACKUP':
          processMasterBackup(message.passwordKey, sendResponse);
          return true;
        case 'USB_PING':
          // Keeps the worker from idling out while the USB window is open.
          sendResponse({ type: 'USB_PING', success: true });
          return true;
        case 'USB_BACKUP_CHUNK':
        case 'USB_BACKUP_SETTINGS': {
          // Read-only view of the shared local database for the popup's USB sync.
          // Refused while locked: no session, no backup.
          const storageIdentityKey = chromeStorageService.storage?.storageIdentityKey;
          chromeStorageService
            .getPassKey()
            .then(async (passKey) => {
              if (!passKey || !storageIdentityKey) {
                sendResponse({ type: message.action, success: false, error: 'Wallet is locked' });
                return;
              }
              // Never open a second connection to the local database while the
              // wallet is initialising: a pending backup import writes to it
              // then, and a competing open can stall those transactions.
              if (initInFlight || reinitPromise || masterBackupInFlight) {
                sendResponse({
                  type: message.action,
                  success: false,
                  error: masterBackupInFlight ? 'Master backup in progress' : 'Wallet is starting up',
                  data: { busy: true },
                });
                return;
              }
              const res =
                message.action === 'USB_BACKUP_CHUNK'
                  ? await usbBackupChunk(storageIdentityKey, message as UsbBackupChunkRequest)
                  : await usbBackupSettings(storageIdentityKey);
              sendResponse({ type: message.action, ...res });
            })
            .catch((err: Error) => sendResponse({ type: message.action, success: false, error: err.message }));
          return true;
        }
        case 'USB_REKEY':
          usbRekey(chromeStorageService, message as UsbRekeyRequest, { lockGeneration: () => lockGeneration })
            .then((res) => sendResponse({ type: 'USB_REKEY', ...res }))
            .catch((err: Error) => sendResponse({ type: 'USB_REKEY', success: false, error: err.message }));
          return true;
        case 'MASTER_RESTORE':
          processMasterRestore(message, sendResponse);
          return true;
        case 'STORAGE_GET_INFO':
          processStorageGetInfo(sendResponse);
          return true;
        case 'STORAGE_SYNC_BACKUPS':
          processStorageSyncBackups(sendResponse);
          return true;
        case 'STORE_MAY_BE_OUT':
          // A Store payment about to be re-posted after the app died mid-post may already be out: a refusal of it
          // must never free its coin on "missing" alone (services/refusalRecheck.ts, 06c M1).
          void markMayBeOut(String((message as { txid?: unknown }).txid ?? '')).then(
            () => sendResponse({ type: 'STORE_MAY_BE_OUT', success: true }),
            (e: unknown) => sendResponse({ type: 'STORE_MAY_BE_OUT', success: false, error: String(e) }),
          );
          return true;
        case 'STORE_ACTION_STATUS':
          // A Store payment's status read by txid, not from the last 300 actions (services/actionStatusByTxid.ts).
          // Any failure is an error answer: the Store then reads "can't tell", never "released".
          (async () => {
            try {
              await ensureWallet(true);
              if (!accountContext) throw new Error('Wallet not initialized');
              const status = await actionStatusByTxid(
                accountContext.storage as unknown as TxidStatusStorage,
                String((message as { txid?: unknown }).txid ?? ''),
              );
              sendResponse({ type: 'STORE_ACTION_STATUS', success: true, data: { status } });
            } catch (error) {
              sendResponse({
                type: 'STORE_ACTION_STATUS',
                success: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
          return true;
        case 'SEAL_TX_SPENDS':
          // A seal refused as a double spend: its own signed transaction (any status) and who spent each input on chain
          // (services/sealTxSpends.ts; chat/nativeSeal.ts sealTxsDead decides). Mainnet only; any failure answers
          // "can't tell" (data null), so the seal stays held.
          (async () => {
            try {
              await ensureWallet(true);
              if (!accountContext) throw new Error('Wallet not initialized');
              const ctx = accountContext;
              const data =
                ctxChain(ctx) === 'main'
                  ? await sealTxSpends(
                      ctx.storage as unknown as SealTxSpendsStorage,
                      String((message as { txid?: unknown }).txid ?? ''),
                      (op) => wocSpentWithin(op),
                    )
                  : null;
              sendResponse({ type: 'SEAL_TX_SPENDS', success: true, data });
            } catch (error) {
              sendResponse({
                type: 'SEAL_TX_SPENDS',
                success: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
          return true;
        case 'STORAGE_MOVE_STATUS':
          // Not before the wallet is open: without an account context the store looked "not on this device", so the
          // notice showed on every open for up to a minute (release click-through, 4 Nov 2026).
          if (!accountContext) {
            sendResponse({ type: 'STORAGE_MOVE_STATUS', success: false, error: 'The wallet is still opening' });
            return true;
          }
          sendResponse({ type: 'STORAGE_MOVE_STATUS', success: true, data: moveStatus() });
          return true;
        case 'WORDS_CHECK':
          (async () => {
            try {
              if (!isExtensionSender(sender, chrome.runtime.id)) throw new Error('Wallet pages only');
              await ensureWallet(true);
              if (!accountContext) throw new Error('Wallet not initialized');
              sendResponse({ type: 'WORDS_CHECK', success: true, data: await accountContext.wordsCheck() });
            } catch (error) {
              sendResponse({
                type: 'WORDS_CHECK',
                success: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
          return true;
        case 'WORDS_STAMP':
          (async () => {
            try {
              if (!isExtensionSender(sender, chrome.runtime.id)) throw new Error('Wallet pages only');
              await ensureWallet(true);
              if (!accountContext) throw new Error('Wallet not initialized');
              const stamp = await accountContext.wordsStamp(String((message as { identityKey?: string }).identityKey ?? ''));
              sendResponse({ type: 'WORDS_STAMP', success: true, data: stamp ?? null });
            } catch (error) {
              sendResponse({
                type: 'WORDS_STAMP',
                success: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
          return true;
        case 'COIN_CHECK':
          (async () => {
            try {
              await ensureWallet(true);
              if (!accountContext) throw new Error('Wallet not initialized');
              sendResponse({ type: 'COIN_CHECK', success: true, data: (await accountContext.coinCheck()) ?? null });
            } catch (error) {
              sendResponse({
                type: 'COIN_CHECK',
                success: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
          return true;
        case 'BALANCE_TRUTH':
          // Unsent payments holding coins, coins arriving from the other device, the last device-sync pull. Reads
          // only. Waits for the wallet to open, as GET_BALANCE does (the card shows nothing until it knows).
          (async () => {
            try {
              await ensureWallet(true);
              const ctx = accountContext;
              if (!ctx) throw new Error('Wallet not initialized');
              // The card's own line while a restored wallet moves to this device: from memory, so it never waits behind
              // the copy's storage lock. The wallet's own reads get a few seconds, then the line stands alone.
              const restore = getRestoreView();
              const truth = restore
                ? await withTimeout(ctx.balanceTruth(), 3_000, 'the wallet').catch(() => ({
                    held: [],
                    arrivingSats: 0,
                    syncApplies: false,
                  }))
                : await ctx.balanceTruth();
              sendResponse({ type: 'BALANCE_TRUTH', success: true, data: { ...truth, restore } });
            } catch (error) {
              sendResponse({
                type: 'BALANCE_TRUTH',
                success: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
          return true;
        case 'STORAGE_MOVE_TO_DEVICE':
          // "Retry moving this account to this device": now, whatever the backoff says (review F4).
          (async () => {
            try {
              await ensureWallet(true);
              // Answers in about 2 s; a move still running carries on and the notice shows how far it has got.
              const answer = await retryMoveAnswer({ moveNow: moveToDeviceNow, status: moveStatus });
              sendResponse({ type: 'STORAGE_MOVE_TO_DEVICE', ...answer });
            } catch (error) {
              sendResponse({ type: 'STORAGE_MOVE_TO_DEVICE', success: false, error: error instanceof Error ? error.message : String(error) });
            }
          })();
          return true;
        case 'STORE_BACKUP_BEFORE_SEND':
          // A Store payment is broadcast only after its rows (change derivation) are in the backup (P0, 3 Nov 2026;
          // mobile/themeOrder/storePay.ts). Fails closed: no wallet, no answer, or a failed push = don't broadcast.
          (async () => {
            try {
              await ensureWallet(true);
              if (!accountContext) throw new Error('Wallet not initialized');
              const r = await accountContext.backupBeforeSend();
              sendResponse({ type: 'STORE_BACKUP_BEFORE_SEND', success: r.ok, data: r, error: r.ok ? undefined : r.error });
            } catch (error) {
              sendResponse({
                type: 'STORE_BACKUP_BEFORE_SEND',
                success: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
          return true;
        case 'STORAGE_REPAIR_WALLET':
          (async () => {
            try {
              await ensureWallet(true);
              if (!accountContext) throw new Error('Wallet not initialized');
              const data = await accountContext.repairNullTxids();
              if (recoveryChangedCoins('repair', data)) notifyBalanceUpdate();
              sendResponse({ type: 'STORAGE_REPAIR_WALLET', success: true, data });
            } catch (error) {
              sendResponse({
                type: 'STORAGE_REPAIR_WALLET',
                success: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
          return true;
        case 'STORAGE_REPAIR_SYNC':
          processStorageRepairSync(sendResponse, Array.isArray(message.tokenIds) ? message.tokenIds : undefined);
          return true;
        case 'STORAGE_RECOVER_MINED':
          processRecoverMined(sendResponse);
          return true;
        case 'STORAGE_RECONCILE_POSTAGE':
          void (async () => {
            try {
              await ensureWallet(true);
              if (!accountContext) throw new Error('Wallet not initialized');
              const data = await accountContext.reconcilePostage(message.force === true);
              if (data.settled.length || data.errors.length) console.log('[STORAGE_RECONCILE_POSTAGE]', data);
              sendResponse({ type: 'STORAGE_RECONCILE_POSTAGE', success: true, data });
            } catch (err) {
              sendResponse({
                type: 'STORAGE_RECONCILE_POSTAGE',
                success: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          })();
          return true;
        case 'STORAGE_RECOVER_TXID':
          processRecoverTxid(typeof message.txid === 'string' ? message.txid : '', sendResponse);
          return true;
        case 'LOCK_SCAN_STORE':
          processLockScanStore(sendResponse);
          return true;
        case 'STORAGE_RECOVER_SEED_CHANGE':
          processRecoverSeedChange({ fresh: message.fresh === true, freshAnyway: message.anyway === true }, sendResponse);
          return true;
        case 'STORAGE_FIND_MISSING_COINS':
          processFindMissingCoins(sendResponse);
          return true;
        case 'STORAGE_RESTORE_MISSING_COINS':
          processRestoreMissingCoins(Array.isArray(message.txids) ? message.txids.map(String) : [], sendResponse);
          return true;
        case 'STORAGE_RESYNC_COINS':
          processResyncCoins(sendResponse);
          return true;
        case 'COIN_CHECK_DUE':
          // The app/popup came to the front: the heal when due, else a throttled coin check; with none due, its
          // biggest coins on both sources (at most once a minute; services/autoCoinResync.ts foreground mode).
          void maybeHeal({ foreground: true });
          sendResponse({ type: 'COIN_CHECK_DUE', success: true });
          return true;
        case 'WALLET_HEAL_NOW':
          void (async () => {
            try {
              await ensureWallet(true);
              const data = await maybeHeal({ force: true });
              sendResponse({ type: 'WALLET_HEAL_NOW', success: !!data, data, ...(data ? {} : { error: 'Not now' }) });
            } catch (err) {
              sendResponse({ type: 'WALLET_HEAL_NOW', success: false, error: err instanceof Error ? err.message : String(err) });
            }
          })();
          return true;
        case 'WALLET_HEAL_GET':
          void readHealResult()
            .then((data) => sendResponse({ type: 'WALLET_HEAL_GET', success: true, data }))
            .catch(() => sendResponse({ type: 'WALLET_HEAL_GET', success: true, data: null }));
          return true;
        case 'ABOUT_TO_PAY':
          if (typeof message.id === 'string') aboutToPay.set(message.id, message.open === true);
          sendResponse({ type: 'ABOUT_TO_PAY', success: true });
          return true;
        case 'APP_FOREGROUND':
        case 'APP_BACKGROUND':
          // The receive watcher looks every ~3 s while a wallet page is in front (services/receiveWatch.ts).
          setAppFront(message.action === 'APP_FOREGROUND');
          sendResponse({ type: message.action, success: true });
          return true;
        case 'STORAGE_RESTORE_BACKUP':
          processRestoreBackup(sendResponse);
          return true;
        case 'BSV21_FIX_STALE':
          processBsv21FixStale(typeof message.tokenId === 'string' ? message.tokenId : '', sendResponse);
          return true;
        case 'BSV21_FIX_UNSEEN':
          processBsv21FixUnseen(
            typeof message.tokenId === 'string' ? message.tokenId : '',
            message.keysOnly === true,
            sendResponse,
          );
          return true;
        case 'STORAGE_SET_ACTIVE_STORAGE':
          processStorageSetActiveStorage(message.target, sendResponse);
          return true;
        case 'STORAGE_ADD_REMOTE':
          processStorageAddRemote(message.url, message.plainOk, sendResponse);
          return true;
        case 'STORAGE_REMOVE_REMOTE':
          processStorageRemoveRemote(message.url, sendResponse);
          return true;
        case 'UPDATE_FEE_RATE': {
          const rate = message.feeRate;
          if (typeof rate === 'number' && rate >= 1 && accountContext) {
            // Access the internal storage provider to update fee model at runtime.
            // This reaches into WalletStorageManager internals — if the SDK changes
            // its structure, the guard below will catch it and log a warning.
            const active = (
              accountContext.storage as unknown as { _active?: { storage?: { feeModel?: unknown } } }
            )._active;
            if (active?.storage?.feeModel) {
              active.storage.feeModel = { model: 'sat/kb', value: rate };
            } else {
              console.warn(
                '[background] UPDATE_FEE_RATE: could not resolve storage._active.storage.feeModel —',
                'fee rate will apply on next wallet initialization',
              );
            }
          }
          sendResponse({ type: 'UPDATE_FEE_RATE', success: true });
          return true;
        }
        case 'PERMISSIONS_LIST_ALL':
          // The user opened Permissions in the wallet: a refused SIGN ONCE may ask again (sessionDenials.ts).
          if (isFromExtension) void onceDenials.clear();
          processPermissionsListAll(sendResponse);
          return true;
        case 'PERMISSIONS_QUERY_SPENT':
          processPermissionsQuerySpent(message, sendResponse);
          return true;
        case 'PERMISSIONS_REVOKE_ONE':
          processPermissionsRevokeOne(message, sendResponse);
          return true;
        case 'PERMISSIONS_REVOKE_ALL':
          processPermissionsRevokeAll(message, sendResponse);
          return true;
        // What was left unticked, and "Let it ask again" (services/leftUnticked.ts).
        case 'PERMISSIONS_LEFT_LIST':
          void leftOut
            .list()
            .then((data) => sendResponse({ type: message.action, success: true, data } as never))
            .catch((error) => sendResponse({ type: message.action, success: false, error: String(error) } as never));
          return true;
        case 'PERMISSIONS_LEFT_FORGET': {
          const site = String(message.originator ?? '');
          void Promise.all([
            leftOut.letAskAgain(site, String(message.key ?? '')),
            // Its session No's too, or a basket would stay refused until the browser closes.
            basketDenials.forget(site),
          ])
            .then(() => sendResponse({ type: message.action, success: true } as never))
            .catch((error) => sendResponse({ type: message.action, success: false, error: String(error) } as never));
          return true;
        }
        // Connections: which sites may see which token balances (services/siteTokens.ts), and revoking that alone.
        case CALL_APPS_LIST:
        case CALL_APPS_END:
        case CALL_APPS_RUNNING:
        case CALL_APPS_HANG_UP:
        case CALL_APPS_END_HERE:
          answerCallApps(message).then(
            (data) => sendResponse({ type: message.action, success: true, data }),
            (e: unknown) => sendResponse({ type: message.action, success: false, error: errorText(e) }),
          );
          return true;
        case 'SITE_TOKEN_CONSENT_LIST':
          // The active account's answers only (the same id initWallet files them under).
          chromeConsentStore(
            undefined,
            chromeStorageService.getCurrentAccountObject().selectedAccount ||
              chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress ||
              'no-account',
          )
            .list()
            .then((data) => sendResponse({ type: message.action, success: true, data }))
            .catch((e: unknown) => sendResponse({ type: message.action, success: false, error: String(e) }));
          return true;
        case 'SITE_TOKEN_CONSENT_REVOKE': {
          const o = (message as { originator?: unknown }).originator;
          if (typeof o !== 'string' || !o) {
            sendResponse({ type: message.action, success: false, error: 'No site' });
            return true;
          }
          // No account id: Revoke drops the site's answers on every account (it must ask again everywhere).
          chromeConsentStore()
            .forget(normalizeOriginator(o))
            .then(() => sendResponse({ type: message.action, success: true }))
            .catch((e: unknown) => sendResponse({ type: message.action, success: false, error: String(e) }));
          return true;
        }
        case 'GET_DEPOSIT_ADDRESSES': {
          startupInitPromise.then(() => {
            if (!accountContext) {
              sendResponse({ type: 'GET_DEPOSIT_ADDRESSES', success: false, error: 'Wallet not initialized' });
              return;
            }
            const am = accountContext.syncContext.addressManager;
            const addresses = [];
            for (let i = 0; i <= am.getMaxKeyIndex(); i++) {
              const d = am.getAddressAtIndex(i);
              if (d) addresses.push(d);
            }
            sendResponse({ type: 'GET_DEPOSIT_ADDRESSES', success: true, data: addresses });
          });
          return true;
        }
        case 'GENERATE_NEW_ADDRESS': {
          if ((globalThis as { __generatingAddress?: boolean }).__generatingAddress) {
            sendResponse({
              type: 'GENERATE_NEW_ADDRESS',
              success: false,
              error: 'Address generation already in progress',
            });
            return true;
          }
          (globalThis as { __generatingAddress?: boolean }).__generatingAddress = true;
          startupInitPromise.then(async () => {
            try {
              if (!accountContext) {
                sendResponse({ type: 'GENERATE_NEW_ADDRESS', success: false, error: 'Wallet not initialized' });
                return;
              }
              const am = accountContext.syncContext.addressManager;
              const newIndex = am.getMaxKeyIndex() + 1;
              const { derivations } = await deriveDepositAddresses.execute(
                { wallet: accountContext.baseWallet, chain: 'main', isBaseWallet: true },
                { startIndex: newIndex, count: 1 },
              );
              const newDerivation = derivations[0];

              // Persist BEFORE updating in-memory state so a crash can't lose the index
              const { account, selectedAccount } = chromeStorageService.getCurrentAccountObject();
              if (account && selectedAccount) {
                const key: keyof ChromeStorageObject = 'accounts';
                await chromeStorageService.updateNested(key, {
                  [selectedAccount]: {
                    settings: { ...account.settings, maxKeyIndex: newIndex },
                  } as unknown as Account,
                });
              }

              am.addAddress(newDerivation);

              sendResponse({ type: 'GENERATE_NEW_ADDRESS', success: true, data: newDerivation });
            } catch (error) {
              sendResponse({
                type: 'GENERATE_NEW_ADDRESS',
                success: false,
                error: error instanceof Error ? error.message : String(error),
              });
            } finally {
              (globalThis as { __generatingAddress?: boolean }).__generatingAddress = false;
            }
          });
          return true;
        }
        default:
          break;
      }

      return;
    }

    // If message is from our own extension popup, check wallet state without launching popup.
    // The popup handles its own UI (unlock/create wallet pages).
    if (isFromExtension) {
      const { account } = chromeStorageService.getCurrentAccountObject();
      if (!account?.encryptedKeys) {
        sendResponse({
          type: message.action,
          success: false,
          error: 'Wallet not available',
        });
        return true;
      }
      // Wallet credentials exist, continue to ensureWallet (which won't launch popup
      // because suppressPopup flag is set for this call).
    }

    // Track dApp CWI work so the floating popup closes when the request is
    // done and no approval UI remains. Extension-internal callers skip this —
    // they use suppressPopup and must not own popupWindowId lifecycle.
    // Which protocol calls a site has running (services/pinnedMint.ts): a pinned site's self-encrypt is only let
    // through while nothing else on that protocol is in flight. Counted from the call's start to its end.
    const trackProtocolCall = (run: () => Promise<unknown>): Promise<unknown> => {
      const end =
        !isFromExtension && typeof message?.originator === 'string' && message.originator !== ADMIN_ORIGINATOR
          ? protocolCalls.start(String(message.action), permissionSite(message.originator), message.params)
          : () => undefined;
      return Promise.resolve()
        .then(run)
        .finally(end);
    };
    const runDappRequest = (work: Promise<unknown>) => {
      if (isFromExtension) {
        void work;
        return;
      }
      inFlightDappRequests++;
      void Promise.resolve(work)
        .catch(() => {})
        .finally(() => {
          inFlightDappRequests--;
          void closeDappPopupIfIdle();
        });
    };

    // The balance read has its own path (services/balanceSummary.ts), ahead of the wallet-open below: a locked wallet
    // answers LOCKED at once, so this call never opens the unlock window or waits the pre-approval 60 s.
    if (!isFromExtension && message?.action === BALANCE_SUMMARY_ACTION) {
      if (typeof message.originator === 'string' && message.originator !== ADMIN_ORIGINATOR) {
        const origin = message.originator;
        void updateConnectionLog((l) => recordCall(l, origin, String(message.action)));
      }
      runDappRequest(processCWIBalanceSummary(message, sendResponse));
      return true;
    }
    // The collectibles read likewise (services/collectiblesSummary.ts): its own path, LOCKED at once when locked.
    if (!isFromExtension && message?.action === COLLECTIBLES_SUMMARY_ACTION) {
      if (typeof message.originator === 'string' && message.originator !== ADMIN_ORIGINATOR) {
        const origin = message.originator;
        void updateConnectionLog((l) => recordCall(l, origin, String(message.action)));
      }
      runDappRequest(processCWICollectiblesSummary(message, sendResponse));
      return true;
    }
    // The collectible proof likewise (services/collectibleProof.ts): its own path, LOCKED at once when locked.
    if (!isFromExtension && message?.action === PROVE_COLLECTIBLE_ACTION) {
      if (typeof message.originator === 'string' && message.originator !== ADMIN_ORIGINATOR) {
        const origin = message.originator;
        void updateConnectionLog((l) => recordCall(l, origin, String(message.action)));
      }
      runDappRequest(processCWIProveCollectible(message, sendResponse));
      return true;
    }

    // The mail read likewise (services/mailRead.ts): bMailX only, LOCKED at once when locked.
    if (!isFromExtension && message?.action === GET_MAIL_ACTION) {
      if (typeof message.originator === 'string' && message.originator !== ADMIN_ORIGINATOR) {
        const origin = message.originator;
        void updateConnectionLog((l) => recordCall(l, origin, String(message.action)));
      }
      runDappRequest(processCWIGetMail(message, sender, sendResponse));
      return true;
    }
    // The contacts likewise (services/contactsRead.ts): our own apps only, LOCKED at once when locked.
    if (!isFromExtension && isContactsAction(message?.action)) {
      if (typeof message.originator === 'string' && message.originator !== ADMIN_ORIGINATOR) {
        const origin = message.originator;
        void updateConnectionLog((l) => recordCall(l, origin, String(message.action)));
      }
      runDappRequest(processCWIContacts(message, sender, sendResponse));
      return true;
    }

    // Calls as the person (services/callSession.ts): bPhoneX only, LOCKED at once when locked.
    if (!isFromExtension && isCallSessionAction(message?.action)) {
      if (typeof message.originator === 'string' && message.originator !== ADMIN_ORIGINATOR) {
        const origin = message.originator;
        void updateConnectionLog((l) => recordCall(l, origin, String(message.action)));
      }
      runDappRequest(processCWICallSession(message, sender, sendResponse));
      return true;
    }
    // Connect with calls and contacts on the one card (services/connectWith.ts): bPhoneX only. A connect, so a locked
    // wallet shows its unlock, as for getPublicKey.
    if (!isFromExtension && isConnectWithAction(message?.action)) {
      if (typeof message.originator === 'string' && message.originator !== ADMIN_ORIGINATOR) {
        const origin = message.originator;
        void updateConnectionLog((l) => recordCall(l, origin, String(message.action)));
      }
      runDappRequest(processCWIConnectWith(message, sender, sendResponse));
      return true;
    }

    let gateAsk: Promise<boolean> | undefined;
    // A site's call never waits silently on the wallet: settling is capped at 5 s, a locked wallet shows its unlock
    // UI at once and the person has 60 s to unlock (services/preApprovalTimeout.ts). Our own pages wait as before.
    (isFromExtension ? ensureWallet(true) : walletForSiteRequest(message.originator))
      .then(() => {
        console.log('[background] ensureWallet resolved for action:', message.action);
        // Connections log (History › Connections): which outside site or app called, and what.
        if (!isFromExtension && typeof message.originator === 'string' && message.originator !== ADMIN_ORIGINATOR) {
          const origin = message.originator;
          void updateConnectionLog((l) => recordCall(l, origin, String(message.action)));
          gateAsk = reconnectGate(origin, String(message.action), message.params);
        }
        // A paired site's payment for one account: another one open, or too late, and nothing is asked
        // (services/forAccount.ts). Checked again right before signing.
        const accountAsk = isFromExtension ? undefined : (message.accountAsk as AccountAsk | undefined);
        const notNow = accountAsk && accountAskRefusal(accountAsk, { key: unlockedIdentityKey() });
        if (notNow) {
          sendResponse({ type: message.action, ...notNow });
          void closeDappPopupIfIdle();
          return;
        }
        // One of our own pages, opened for another account than the one open now: nothing is asked, paid or signed.
        if (isFromExtension) pagePayments.check(message);
        const endPagePayment = isFromExtension ? pagePayments.begin(message) : () => undefined;
        const endAsk = accountAsk ? accountAsks.begin(message.originator, accountAsk, message.params) : () => undefined;
        switch (message.action) {
          // CWI (BRC-100) handlers - direct passthrough to wallet
          // WalletPermissionsManager handles permission prompts internally
          case CWIEventName.WAIT_FOR_AUTHENTICATION:
            runDappRequest(processCWIWaitForAuthentication(message, sendResponse));
            return true;
          case CWIEventName.LIST_OUTPUTS:
            runDappRequest(processCWIListOutputs(message, sendResponse));
            return true;
          case CWIEventName.GET_NETWORK:
            runDappRequest(processCWIGetNetwork(message, sendResponse));
            return true;
          case BALANCE_SUMMARY_ACTION:
            // A site only; our own pages have their own balance code.
            if (isFromExtension) {
              sendResponse({ type: BALANCE_SUMMARY_ACTION, success: false, error: 'Unauthorized', code: 'ORIGIN' });
              return true;
            }
            runDappRequest(processCWIBalanceSummary(message, sendResponse));
            return true;
          case COLLECTIBLES_SUMMARY_ACTION:
            // A site only; our own pages have their own NFT library.
            if (isFromExtension) {
              sendResponse({ type: COLLECTIBLES_SUMMARY_ACTION, success: false, error: 'Unauthorized', code: 'ORIGIN' });
              return true;
            }
            runDappRequest(processCWICollectiblesSummary(message, sendResponse));
            return true;
          case PROVE_COLLECTIBLE_ACTION:
            // A site only (answered above); the wallet's own pages sign with their own keys.
            sendResponse({ type: PROVE_COLLECTIBLE_ACTION, success: false, error: 'Unauthorized', code: 'ORIGIN' });
            return true;
          case GET_MAIL_ACTION:
            // bMailX only (answered above); the wallet's own pages have the mailbox itself.
            sendResponse({ type: GET_MAIL_ACTION, success: false, error: 'Unauthorized', code: 'ORIGIN' });
            return true;
          case GET_CONTACTS_ACTION:
          case SAVE_CONTACT_ACTION:
            // Our own apps only (answered above); the wallet's own pages have the address book itself.
            sendResponse({ type: message.action, success: false, error: 'Unauthorized', code: 'ORIGIN' });
            return true;
          case GET_CALL_SESSION_ACTION:
            // bPhoneX only (answered above); the wallet's own pages have their own calls.
            sendResponse({ type: GET_CALL_SESSION_ACTION, success: false, error: 'Unauthorized', code: 'ORIGIN' });
            return true;
          case CONNECT_WITH_ACTION:
            sendResponse({ type: CONNECT_WITH_ACTION, success: false, error: 'Unauthorized', code: 'ORIGIN' });
            return true;
          case CWIEventName.GET_HEIGHT:
            runDappRequest(processCWIGetHeight(message, sendResponse));
            return true;
          case CWIEventName.GET_HEADER_FOR_HEIGHT:
            runDappRequest(processCWIGetHeaderForHeight(message, sendResponse));
            return true;
          case CWIEventName.GET_PUBLIC_KEY:
            runDappRequest(
              throughReconnect<unknown>(gateAsk ?? Promise.resolve(false), {
                ask: () => reconnectAsks.ask(message.originator, () => askReconnect(message.originator)),
                refuse: (e) => {
                  // The person's No carries the standard code; a sheet that could not be shown or expired keeps its own.
                  const coded = errorCode(e);
                  sendResponse(
                    coded && coded !== USER_DENIED_CODE
                      ? cwiFailure(CWIEventName.GET_PUBLIC_KEY, e, message.originator, 'before')
                      : {
                          type: CWIEventName.GET_PUBLIC_KEY,
                          success: false,
                          error: RECONNECT_DENIED_MESSAGE,
                          ...USER_DENIED_FIELDS,
                        },
                  );
                },
                answer: async () => {
                  // First identity-key request this session: the site's manifest as ONE sheet, before the key.
                  if (wantsManifestSheet(message.params, message.originator, ADMIN_ORIGINATOR)) {
                    const site = message.originator;
                    await manifestOnce.run(site, async () => (await ensureWallet()).waitForAuthentication({}, site));
                  }
                  return trackProtocolCall(() => processCWIGetPublicKey(message, sendResponse));
                },
              }),
            );
            return true;
          case CWIEventName.LIST_ACTIONS:
            runDappRequest(processCWIListActions(message, sendResponse));
            return true;
          case CWIEventName.VERIFY_SIGNATURE:
            runDappRequest(trackProtocolCall(() => processCWIVerifySignature(message, sendResponse)));
            return true;
          case CWIEventName.VERIFY_HMAC:
            runDappRequest(trackProtocolCall(() => processCWIVerifyHmac(message, sendResponse)));
            return true;
          case CWIEventName.CREATE_HMAC:
            runDappRequest(trackProtocolCall(() => processCWICreateHmac(message, sendResponse)));
            return true;
          case CWIEventName.CREATE_SIGNATURE:
            runDappRequest(
              trackProtocolCall(() =>
                isFromExtension
                  ? underApproval(message, sendResponse, (r) => processCWICreateSignature(message, r))
                  : processCWICreateSignature(message, sendResponse),
              ).finally(endPagePayment),
            );
            return true;
          case CWIEventName.ENCRYPT:
            runDappRequest(trackProtocolCall(() => processCWIEncrypt(message, sendResponse)));
            return true;
          case CWIEventName.DECRYPT:
            runDappRequest(trackProtocolCall(() => processCWIDecrypt(message, sendResponse)));
            return true;
          case CWIEventName.CREATE_ACTION: {
            // An identical call already running for this site (a site's Retry) joins it: one sheet, one
            // transaction, the same answer for both (services/createActionDedupe.ts, TokenBlaster #105).
            if (isFromExtension) {
              runDappRequest(
                underApproval(message, sendResponse, (r) => processCWICreateAction(message, r)).finally(endPagePayment),
              );
              return true;
            }
            const key = createActionKey(message.originator, message.params ?? {});
            // A call that joins another keeps its own account and time until both have the answer: the strictest holds.
            const respond = createActionDedupe.begin(key, (r) => {
              endAsk();
              sendResponse(r);
            });
            if (!respond) {
              console.log('[createAction] identical call already running: joined it');
              return true;
            }
            const donePayCall = trackPayCall(message.originator);
            // The site's next payment after a Seal sheet: its spend rides that sheet only if it is that seal
            // (services/sealPass.ts). Either way this call uses the pass up.
            const sealSiteKey =
              sealPasses !== null && typeof message.originator === 'string' && message.originator !== ADMIN_ORIGINATOR
                ? permissionSite(message.originator)
                : '';
            const isSeal = !!sealSiteKey && !!sealPasses?.beginAction(sealSiteKey, message.params);
            if (isSeal)
              console.log(`[createAction] seal pass: this is the approved seal of ${siteHost(sealSiteKey)}`);
            const donePay = () => {
              endAsk();
              if (sealSiteKey) sealPasses?.endAction(sealSiteKey);
              if (isSeal) sealFirst.release(sealSiteKey);
              donePayCall();
            };
            runDappRequest(processCWICreateAction(message, respond).finally(donePay));
            return true;
          }
          case CWIEventName.SIGN_ACTION:
            {
              const donePay = isFromExtension ? () => undefined : trackPayCall(message.originator);
              runDappRequest(
                (isFromExtension
                  ? underApproval(message, sendResponse, (r) => processCWISignAction(message, r))
                  : processCWISignAction(message, sendResponse)
                ).finally(() => {
                  endAsk();
                  endPagePayment();
                  donePay();
                }),
              );
            }
            return true;
          case CWIEventName.ABORT_ACTION:
            runDappRequest(processCWIAbortAction(message, sendResponse));
            return true;
          case CWIEventName.INTERNALIZE_ACTION:
            runDappRequest(processCWIInternalizeAction(message, sendResponse));
            return true;
          case CWIEventName.RELINQUISH_OUTPUT:
            runDappRequest(processCWIRelinquishOutput(message, sendResponse));
            return true;
          case CWIEventName.REVEAL_COUNTERPARTY_KEY_LINKAGE:
            runDappRequest(processCWIRevealCounterpartyKeyLinkage(message, sendResponse));
            return true;
          case CWIEventName.REVEAL_SPECIFIC_KEY_LINKAGE:
            runDappRequest(trackProtocolCall(() => processCWIRevealSpecificKeyLinkage(message, sendResponse)));
            return true;
          case CWIEventName.ACQUIRE_CERTIFICATE:
            runDappRequest(processCWIAcquireCertificate(message, sendResponse));
            return true;
          case CWIEventName.LIST_CERTIFICATES:
            runDappRequest(processCWIListCertificates(message, sendResponse));
            return true;
          case CWIEventName.PROVE_CERTIFICATE:
            runDappRequest(processCWIProveCertificate(message, sendResponse));
            return true;
          case CWIEventName.RELINQUISH_CERTIFICATE:
            runDappRequest(processCWIRelinquishCertificate(message, sendResponse));
            return true;
          case CWIEventName.DISCOVER_BY_IDENTITY_KEY:
            runDappRequest(processCWIDiscoverByIdentityKey(message, sendResponse));
            return true;
          case CWIEventName.DISCOVER_BY_ATTRIBUTES:
            runDappRequest(processCWIDiscoverByAttributes(message, sendResponse));
            return true;

          default:
            break;
        }
      })
      .catch((error: Error) => {
        // The wallet never opened for this call (locked, still starting, not set up), so nothing was begun.
        const unavailable = error.message || 'Wallet unavailable';
        sendResponse(
          isAccountChanged(error)
            ? { type: message.action, ...accountChangedReply() }
            : isFromExtension
            ? { type: message.action, success: false, error: unavailable, notSent: true }
            : siteFailure(message.action, error.message ? error : new Error(unavailable), 'before'),
        );
        if (!isFromExtension) void closeDappPopupIfIdle();
      });

    return true;
  });

  // STORAGE MANAGEMENT HANDLERS ********************************

  const processStorageGetInfo = async (sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
    } catch (err) {
      sendResponse({
        type: 'STORAGE_GET_INFO',
        success: false,
        error: err instanceof Error ? err.message : 'Wallet not available',
      });
      return;
    }
    if (!accountContext) {
      sendResponse({ type: 'STORAGE_GET_INFO', success: false, error: 'Wallet not initialized' });
      return;
    }
    const { storage, remoteStorage } = accountContext;
    (async () => {
      try {
        const stores = storage.getStores();
        const settings = storage.getSettings();
        const activeStore = stores.find((s) => s.isActive);
        const backupStores = stores.filter((s) => s.isBackup);
        // Surface the persisted per-account config so the UI can render
        // from the same source of truth used at init time.
        const { account } = chromeStorageService.getCurrentAccountObject();
        const storageConfig: StorageConfig = normalizeStoreConfig(account?.storageConfig) ?? {
          remotes: [],
        };
        // Remotes whose "Make active" is refused (our server not whole on this device): the row shows why instead.
        const refusedActive = await ourControls.refusedActive(storageConfig);

        let outputCount = 0;
        let transactionCount = 0;
        try {
          const userId = await storage.getUserId();
          outputCount = await storage.runAsStorageProvider(async (sp) => sp.countOutputs({ partial: { userId } }));
          transactionCount = await storage.runAsStorageProvider(async (sp) =>
            sp.countTransactions({ partial: { userId } }),
          );
        } catch {
          // Counts may not be available during initialization
        }

        let syncStates: Array<{
          storageIdentityKey: string;
          storageName: string;
          status: string;
          when?: string;
        }> = [];
        try {
          const states = await storage.runAsStorageProvider(async (sp) => sp.findSyncStates({ partial: {} }));
          syncStates = states.map((s) => ({
            storageIdentityKey: s.storageIdentityKey,
            storageName: s.storageName,
            status: s.status,
            when: s.when?.toISOString(),
          }));
        } catch {
          // findSyncStates may not be available
        }

        sendResponse({
          type: 'STORAGE_GET_INFO',
          success: true,
          data: {
            activeStore: activeStore
              ? {
                  storageIdentityKey: activeStore.storageIdentityKey,
                  storageName: activeStore.storageName,
                  endpointURL: activeStore.endpointURL,
                  isEnabled: activeStore.isEnabled,
                }
              : null,
            backupStores: backupStores.map((s) => ({
              storageIdentityKey: s.storageIdentityKey,
              storageName: s.storageName,
              endpointURL: s.endpointURL,
            })),
            storageIdentityKey: settings.storageIdentityKey,
            remoteUrl: remoteStorage?.endpointUrl,
            outputCount,
            transactionCount,
            syncStates,
            refusedActive,
            storageConfig,
          },
        });
      } catch (error) {
        sendResponse({
          type: 'STORAGE_GET_INFO',
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  };

  const processStorageSyncBackups = async (sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
    } catch (err) {
      sendResponse({
        type: 'STORAGE_SYNC_BACKUPS',
        success: false,
        error: err instanceof Error ? err.message : 'Wallet not available',
      });
      return;
    }
    if (!accountContext) {
      sendResponse({ type: 'STORAGE_SYNC_BACKUPS', success: false, error: 'Wallet not initialized' });
      return;
    }
    // "Sync with my other devices": pull the backup's changes, then push this device's (services/deviceSync.ts).
    // A remote-active wallet has nothing to pull; it keeps the plain push to its backups.
    const ctx = accountContext;
    ctx
      .syncDevices()
      .then(async (r) => {
        if (!r.ok) throw new Error(r.error);
        const log = r.pushed ? 'Synced with your backup' : await ctx.storage.updateBackups();
        sendResponse({ type: 'STORAGE_SYNC_BACKUPS', success: true, data: { log, pulled: r.pulled } });
      })
      .catch((error: unknown) => {
        console.error('[STORAGE_SYNC_BACKUPS] updateBackups failed:', error);
        sendResponse({
          type: 'STORAGE_SYNC_BACKUPS',
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };

  /** Reconcile local and remote storage to the union of both; see storageReconcileBackground. */
  /**
   * Settings › Troubleshooting › Find mined payments: the same mined-but-stuck repair the worker runs at startup
   * (services/recoverFailed.ts), on demand, with a one-line result (dkg sweep, 14 Oct 2026).
   */
  /** Live step text for Settings › Troubleshooting (owner, 15 Oct 2026: no more silent "Checking…"). */
  const sendRecoverProgress = (kind: 'txid' | 'mined' | 'seed', step: string) => {
    chrome.runtime.sendMessage({ action: 'RECOVER_PROGRESS', data: { kind, step } }).catch(() => undefined);
  };

  /** Settings › Troubleshooting › Resync coins: clear coins the chain proves were spent elsewhere (resyncSpent). */
  const processResyncCoins = async (sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
      if (!accountContext) throw new Error('Wallet not initialized');
      const ctx = accountContext;
      const identityKey = chromeStorageService.getCurrentAccountObject().account?.pubKeys?.identityPubKey || '';
      const report = await withCoinResyncLock(() =>
        resyncAccountCoins(ctx, identityKey, (step) => sendRecoverProgress('txid', step)),
      );
      if (!report) throw new Error('Wallet services are not ready yet. Try again in a moment.');
      console.log('[STORAGE_RESYNC_COINS]', report);
      if (recoveryChangedCoins('resync', report)) notifyBalanceUpdate();
      sendResponse({ type: 'STORAGE_RESYNC_COINS', success: true, data: { report, summary: resyncMessage(report) } });
    } catch (err) {
      sendResponse({ type: 'STORAGE_RESYNC_COINS', success: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  /** Settings › Troubleshooting › Recover a payment by transaction ID (services/recoverByTxid.ts). */
  const processRecoverTxid = async (txid: string, sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
      if (!accountContext) throw new Error('Wallet not initialized');
      const report = await accountContext.recoverTxid(txid, (step) => sendRecoverProgress('txid', step));
      console.log('[STORAGE_RECOVER_TXID]', report);
      if (recoveryChangedCoins('txid', report)) notifyBalanceUpdate();
      sendResponse({
        type: 'STORAGE_RECOVER_TXID',
        success: report.result === 'restored' || report.result === 'already',
        data: { report, summary: txidRecoverySummary(report) },
      });
    } catch (err) {
      sendResponse({ type: 'STORAGE_RECOVER_TXID', success: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  /** Find my locks (mobile/locks/lockFinder.ts): which store a scan files into, so a recreated store is scanned again. */
  const processLockScanStore = async (sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
      if (!accountContext) throw new Error('Wallet not initialized');
      const identityKey = chromeStorageService.getCurrentAccountObject().account?.pubKeys?.identityPubKey || '';
      const store = await storeFingerprint(accountContext.storage as never, identityKey);
      sendResponse({ type: 'LOCK_SCAN_STORE', success: true, data: { store } });
    } catch (err) {
      sendResponse({ type: 'LOCK_SCAN_STORE', success: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  /**
   * Settings › Troubleshooting › Recover change from my 12 words (services/seedChange.ts). Read only on chain; adds
   * only change it can prove is this wallet's. Resumable: a run that hits its time budget carries on next tap.
   * It runs on this device's store only: "Waiting for your backup…" while the account moves here, never a refusal
   * and never the toolbox's raw store error (services/recoverOnDevice.ts, release click-through 4 Nov 2026).
   */
  const processRecoverSeedChange = async (how: { fresh: boolean; freshAnyway: boolean }, sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
      if (!accountContext) throw new Error('Wallet not initialized');
      const progress = (step: string) => sendRecoverProgress('seed', step);
      // After a restore the search may not have run yet: this one begins the new scan then (services/changeSearch.ts).
      const owed = changeSearchStore(accountContext.baseWallet.keyDeriver.identityKey);
      const restartFor = (await owed.load().catch(() => null))?.since;
      const gate = await recoverOnDevice({
        isLocal: () => !!accountContext?.storage.isActiveStorageProvider(),
        moveNow: () => moveToDeviceNow(),
        run: () => {
          if (!accountContext) throw new Error('Wallet not initialized');
          return accountContext.recoverSeedChange(progress, { ...how, restartFor });
        },
        progress,
        log: (...a) => console.warn(...a),
      });
      if (!gate.ran) {
        sendResponse({ type: 'STORAGE_RECOVER_SEED_CHANGE', success: false, data: { summary: gate.message, paused: true } });
        return;
      }
      const report = gate.report;
      if (recoveryChangedCoins('seed', report)) notifyBalanceUpdate();
      // Done by hand: nothing is left for the search after a restore to do.
      const search = verdict(report) === 'complete' ? await owed.load().catch(() => null) : null;
      if (search && search.state !== 'done') await owed.save({ ...search, state: 'done', at: Date.now() });
      sendResponse({
        type: 'STORAGE_RECOVER_SEED_CHANGE',
        success: !report.error,
        data: { report, summary: seedChangeSummary(report), paused: report.paused || !report.done, damaged: !!report.damaged },
      });
    } catch (err) {
      sendResponse({
        type: 'STORAGE_RECOVER_SEED_CHANGE',
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /**
   * Settings › Storage › Find missing coins (services/findMissingCoins.ts). The scan is read only; its result is
   * kept here, and a restore only acts on coins this scan found (the page passes txids, never coin data).
   */
  let lastMissingScan: ScanReport | null = null;
  const processFindMissingCoins = async (sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
      if (!accountContext) throw new Error('Wallet not initialized');
      const report = await accountContext.findMissingCoins();
      lastMissingScan = report;
      console.log('[bwx-recover] scan', report);
      sendResponse({
        type: 'STORAGE_FIND_MISSING_COINS',
        success: true,
        data: { report, headline: foundHeadline(report), note: scanNote(report) },
      });
    } catch (err) {
      sendResponse({ type: 'STORAGE_FIND_MISSING_COINS', success: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
  const processRestoreMissingCoins = async (txids: string[], sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
      if (!accountContext) throw new Error('Wallet not initialized');
      const want = new Set(txids.map((t) => t.toLowerCase()));
      const coins = (lastMissingScan?.found ?? []).filter((c) => want.has(c.txid));
      if (!coins.length) throw new Error('Scan again first: nothing from the last scan matches.');
      const report = await accountContext.restoreMissingCoins(coins);
      lastMissingScan = null;
      console.log('[bwx-recover] restore', report);
      if (recoveryChangedCoins('restore-missing', report)) notifyBalanceUpdate();
      sendResponse({
        type: 'STORAGE_RESTORE_MISSING_COINS',
        success: report.restored.length > 0 && !report.notRestored.length,
        data: { report, summary: restoredLine(report) },
      });
    } catch (err) {
      sendResponse({ type: 'STORAGE_RESTORE_MISSING_COINS', success: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  const processRecoverMined = async (sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
      if (!accountContext) throw new Error('Wallet not initialized');
      const ctx = accountContext;
      const say = (step: string) => sendRecoverProgress('mined', step);
      say('Checking payments that didn’t finish…');
      let report = await timedStep('find mined', 60_000, 'Checking unfinished payments took too long', () =>
        ctx.recoverFailed(),
      );
      let switchNote = '';
      // Remote-active wallets were skipped (the repair needs this device's store). Copy the backup in, verified,
      // and run again on the device's store (dkg, 15 Oct 2026: a restored account starts remote-active).
      if (report.skipped) {
        const { account } = chromeStorageService.getCurrentAccountObject();
        const config = account?.storageConfig as (StorageConfig & { localFirst?: boolean }) | undefined;
        const remoteUrl = await ourControls.pickRemote(config);
        if (account && config && remoteUrl) {
          say('Copying your backup to this device…');
          const r = await timedStep(
            'switch to device',
            90_000,
            'Copying the backup to this device took too long',
            () => moveProgress.track(() => switchToLocalVerified(restoreDeps(ctx, remoteUrl))),
          ).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));
          console.log('[STORAGE_RECOVER_MINED] verified switch', r);
          if (r.ok) {
            const remotes = config.remotes?.includes(remoteUrl) ? config.remotes : [...(config.remotes ?? []), remoteUrl];
            await chromeStorageService.updateNested('accounts', {
              [account.addresses.identityAddress]: {
                storageConfig: { ...config, activeRemote: undefined, remotes, localFirst: true },
              } as unknown as Account,
            });
            say('Checking payments that didn’t finish…');
            report = await timedStep('find mined (device)', 60_000, 'Checking unfinished payments took too long', () =>
              ctx.recoverFailed(),
            );
          } else {
            // Say exactly what stopped the switch (owner to dkg, 15 Oct 2026). The by-txid pass below still runs:
            // it repairs in this device's store and merges into the remote with the toolbox's sync.
            switchNote = `This device's storage couldn't take over from the backup: ${r.reason}.`;
          }
        }
      }
      // Sweeps in this wallet's own records whose output storage never recorded as ours (dkg 9f66943b): try each by
      // txid; recoverByTxid only adds an output a stored derivation proves is ours.
      const extra: string[] = [];
      let extraRestored = false;
      const done = new Set([...report.restored, ...(report.notRestored ?? []).map((n) => n.txid)]);
      say('Looking for sweeps in your history…');
      const cands = await timedStep('sweep candidates', 20_000, 'Reading your sweeps took too long', () =>
        ctx.sweepCandidates(),
      ).catch(() => [] as string[]);
      for (const [i, txid] of cands.entries()) {
        if (done.has(txid)) continue;
        const t = await ctx.recoverTxid(txid, (step) => say(`Sweep ${i + 1} of ${cands.length}: ${step}`));
        if (t.result === 'restored' || t.result === 'error') extra.push(txidRecoverySummary(t));
        if (recoveryChangedCoins('txid', t)) extraRestored = true;
      }
      const base = switchNote && report.skipped ? '' : recoverySummary(report);
      const parts = [switchNote, base === 'Nothing to restore' && (extra.length || switchNote) ? '' : base, ...extra];
      const summary = parts.filter(Boolean).join(' ') || 'Nothing to restore';
      console.log('[STORAGE_RECOVER_MINED]', report, extra);
      if (extraRestored || recoveryChangedCoins('mined', report)) notifyBalanceUpdate();
      sendResponse({ type: 'STORAGE_RECOVER_MINED', success: !report.error, data: { report, summary } });
    } catch (err) {
      sendResponse({
        type: 'STORAGE_RECOVER_MINED',
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /**
   * Settings › Troubleshooting › Restore from backup: pull the remote store in (verified) and re-internalize paymail
   * receipts the device lacks (restore from seed, 14 Oct 2026). Merge only; never deletes.
   */
  const processRestoreBackup = async (sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
      const ctx = accountContext;
      if (!ctx) throw new Error('Wallet not initialized');
      const { account } = chromeStorageService.getCurrentAccountObject();
      const config = account?.storageConfig;
      const remoteUrl = await ourControls.pickRemote(config);
      const parts: string[] = [];
      let ok = true;
      if (remoteUrl) {
        const r = await moveProgress.track(() => switchToLocalVerified(restoreDeps(ctx, remoteUrl)));
        sendRestoreStatus(r.ok ? undefined : null);
        console.log('[STORAGE_RESTORE_BACKUP] store', r);
        if (r.ok) {
          parts.push(
            `Backup copied (${r.local.outputs} coins, ${r.local.spendableSats.toLocaleString()} sats)` +
              (r.held ? `. ${r.held} more can't be spent here: spent already, or still being checked` : ''),
          );
          if (account && config?.activeRemote) {
            await chromeStorageService.updateNested('accounts', {
              [account.addresses.identityAddress]: {
                storageConfig: { ...config, activeRemote: undefined, localFirst: true },
              } as unknown as Account,
            });
          }
        } else {
          ok = false;
          parts.push(`Backup not copied: ${r.reason}`);
        }
      }
      const p = await ctx.restorePaymails().catch((e: unknown) => {
        ok = false;
        return e instanceof Error ? e.message : String(e);
      });
      parts.push(typeof p === 'string' ? `Paymail: ${p}` : paymailRestoreSummary(p));
      void ctx.resyncAddresses({ quiet: true });
      sendResponse({ type: 'STORAGE_RESTORE_BACKUP', success: ok, data: { summary: parts.join('. ') } });
    } catch (err) {
      sendResponse({
        type: 'STORAGE_RESTORE_BACKUP',
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const processStorageRepairSync = async (sendResponse: CallbackResponse, tokenIds?: string[]) => {
    try {
      await ensureWallet(true);
    } catch (err) {
      sendResponse({
        type: 'STORAGE_REPAIR_SYNC',
        success: false,
        error: err instanceof Error ? err.message : 'Wallet not available',
      });
      return;
    }
    if (!accountContext) {
      sendResponse({ type: 'STORAGE_REPAIR_SYNC', success: false, error: 'Wallet not initialized' });
      return;
    }

    try {
      const { account } = chromeStorageService.getCurrentAccountObject();
      const config: StorageConfig = normalizeStoreConfig(account?.storageConfig) ?? { remotes: [] };
      // Never our server while it is held out of the session for its one-time repair.
      const remoteUrl = await ourControls.pickRemote(config);
      // After the reconcile (or alone, with no remote): token outputs on chain
      // that no store recorded, searched over the wider window too. Then a final
      // pass relinquishes token outputs the overlay or chain reports spent: the
      // merge is a union and can bring a spent one back (TERANODE, 12 Oct 2026).
      const tokenPass = async (): Promise<NonNullable<ReconcileRecord['tokens']>> => {
        const errors: string[] = [];
        let recovered = 0;
        try {
          const r = await accountContext!.recoverTokens({ thorough: true, tokenIds });
          recovered = r.imported.length;
        } catch (err) {
          console.error('[STORAGE_REPAIR_SYNC] token recovery failed:', err);
          errors.push(`recover: ${err instanceof Error ? err.message : String(err)}`);
        }
        let staleDropped: NonNullable<ReconcileRecord['tokens']>['staleDropped'] = [];
        try {
          const pass = await accountContext!.dropSpentTokens();
          staleDropped = pass.dropped;
          errors.push(...pass.errors);
        } catch (err) {
          console.error('[STORAGE_REPAIR_SYNC] token spend pass failed:', err);
          errors.push(`spend pass: ${err instanceof Error ? err.message : String(err)}`);
        }
        // Outputs the overlay has never seen: submit mined ones, rebroadcast unfinished ones (SCAM, 16 Oct 2026).
        let unseenFixed = 0;
        try {
          const u = await accountContext!.healUnseenTokens();
          unseenFixed = u.submitted.length + u.rebroadcast.length + (u.keysRepaired ?? 0);
          staleDropped = [...staleDropped, ...u.dropped];
          if (u.keysDropped) errors.push(`${u.keysDropped} token output(s) this wallet can't sign were removed`);
          errors.push(...u.errors);
        } catch (err) {
          console.error('[STORAGE_REPAIR_SYNC] unseen token pass failed:', err);
          errors.push(`unseen pass: ${err instanceof Error ? err.message : String(err)}`);
        }
        return { recovered, staleDropped, ...(unseenFixed ? { unseenFixed } : {}), ...(errors.length ? { errors } : {}) };
      };
      // The Repair Log shows the token pass too; without a remote it is the whole record.
      const saveTokenRecord = async (tokens: NonNullable<ReconcileRecord['tokens']>, base?: ReconcileRecord) => {
        const now = new Date().toISOString();
        const record: ReconcileRecord = base
          ? { ...base, tokens }
          : {
              startedAt: now,
              finishedAt: now,
              trigger: 'manual',
              appVersion: chrome.runtime.getManifest().version,
              remoteUrl: '',
              verify: { onlyLocal: 0, onlyRemote: 0, mismatched: [] },
              tokens,
            };
        await chrome.storage.local.set({ [RECONCILE_RECORD_KEY]: record });
      };
      if (!remoteUrl) {
        const tokens = await tokenPass();
        await saveTokenRecord(tokens).catch(() => undefined);
        sendResponse({
          type: 'STORAGE_REPAIR_SYNC',
          success: true,
          data: { tokensRecovered: tokens.recovered, staleDropped: tokens.staleDropped.length, noRemote: true },
        });
        return;
      }

      const record = await reconcileStorage(
        accountContext.storage,
        accountContext.syncContext.services,
        remoteUrl,
        'manual',
      );
      const tokens = await tokenPass();
      await saveTokenRecord(tokens, record).catch(() => undefined);

      sendResponse({
        type: 'STORAGE_REPAIR_SYNC',
        success: true,
        data: {
          outcome: reconcileOutcome(record),
          tokensRecovered: tokens.recovered,
          staleDropped: tokens.staleDropped.length,
        },
      });
    } catch (error) {
      console.error('[STORAGE_REPAIR_SYNC] reconcile failed:', error);
      sendResponse({
        type: 'STORAGE_REPAIR_SYNC',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** "Fix and send" (SendBsv21View unseen prompt): get this token's unknown outputs in front of the overlay. */
  const processBsv21FixUnseen = async (tokenId: string, keysOnly: boolean, sendResponse: CallbackResponse) => {
    if (!/^[0-9a-f]{64}[._]\d+$/i.test(tokenId)) {
      sendResponse({ type: 'BSV21_FIX_UNSEEN', success: false, error: 'Invalid token ID' });
      return;
    }
    try {
      await ensureWallet(true);
      if (!accountContext) throw new Error('Wallet not initialized');
      const data = await accountContext.healUnseenTokens(tokenId, keysOnly);
      sendResponse({ type: 'BSV21_FIX_UNSEEN', success: true, data });
    } catch (error) {
      console.error('[BSV21_FIX_UNSEEN] failed:', error);
      sendResponse({
        type: 'BSV21_FIX_UNSEEN',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** "Fix and send" (SendBsv21View stale prompt): one token's local records made to match the overlay. */
  const processBsv21FixStale = async (tokenId: string, sendResponse: CallbackResponse) => {
    if (!/^[0-9a-f]{64}[._]\d+$/i.test(tokenId)) {
      sendResponse({ type: 'BSV21_FIX_STALE', success: false, error: 'Invalid token ID' });
      return;
    }
    try {
      await ensureWallet(true);
      if (!accountContext) throw new Error('Wallet not initialized');
      const data = await accountContext.fixStaleToken(tokenId);
      sendResponse({ type: 'BSV21_FIX_STALE', success: true, data });
    } catch (error) {
      console.error('[BSV21_FIX_STALE] failed:', error);
      sendResponse({
        type: 'BSV21_FIX_STALE',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** Patch and persist the current account's storageConfig. */
  const updateStorageConfig = async (patch: (current: StorageConfig) => StorageConfig): Promise<StorageConfig> => {
    const { account } = chromeStorageService.getCurrentAccountObject();
    if (!account) throw new Error('No account loaded');
    const identityAddress = account.addresses.identityAddress;
    // Our server in any spelling as its one URL (review of 6888544a, 2): saved that way from here on.
    const existing: StorageConfig = normalizeStoreConfig(account.storageConfig) ?? { remotes: [] };
    const next = patch(existing);
    await chromeStorageService.updateNested('accounts', {
      [identityAddress]: { storageConfig: next } as unknown as Account,
    });
    return next;
  };

  /** Make `target` the active store (toolbox merge-then-flip) and persist it in the account's storageConfig. */
  /** Settings › Storage "Make active" for `url`: why it can't be (our server not whole here), else undefined. */
  const switchActiveStorage = async (ctx: AccountContext, target: 'local' | string): Promise<StorageConfig> => {
    // Never our server unless its whole fill ran on this device (review of 6888544a, 1): the toolbox's switch copies
    // only from the last sync point, so a half-filled server would become the account's store.
    const setActive = ourControls.guardSetActive((t) => ctx.setActiveStorage(t));
    const from = ctx.storage.getStores().find((s) => s.isActive && !s.isConflicting)?.endpointURL;
    if (target === 'local' && from) {
      // Checked the way the move at every open is: the backup stays active unless this device has it all.
      const r = await switchToLocalVerified(restoreDeps(ctx, from));
      if (!r.ok) throw new Error(`This device doesn't have your whole wallet yet: ${r.reason}`);
    } else if (target !== 'local' && target !== from) {
      const summarize = () => summarizeActive(ctx.baseWallet as never);
      await switchChecked({ target, previous: from ?? 'local', setActiveStorage: setActive, summarize });
    } else await setActive(target);
    return updateStorageConfig((current) => {
      if (target === 'local') {
        return { ...current, activeRemote: undefined, remotes: current.remotes ?? [] };
      }
      const remotes = current.remotes ?? [];
      const withTarget = remotes.includes(target) ? remotes : [...remotes, target];
      return { ...current, activeRemote: target, remotes: withTarget };
    });
  };
  switchActiveStorageRef = switchActiveStorage;

  const processStorageSetActiveStorage = async (target: 'local' | string, sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
    } catch (err) {
      sendResponse({
        type: 'STORAGE_SET_ACTIVE_STORAGE',
        success: false,
        error: err instanceof Error ? err.message : 'Wallet not available',
      });
      return;
    }
    if (!accountContext) {
      sendResponse({
        type: 'STORAGE_SET_ACTIVE_STORAGE',
        success: false,
        error: 'Wallet not initialized',
      });
      return;
    }
    try {
      const nextConfig = await switchActiveStorage(accountContext, target);
      sendResponse({
        type: 'STORAGE_SET_ACTIVE_STORAGE',
        success: true,
        data: { storageConfig: nextConfig },
      });
    } catch (error) {
      sendResponse({
        type: 'STORAGE_SET_ACTIVE_STORAGE',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const processStorageAddRemote = async (url: string, plainOk: unknown, sendResponse: CallbackResponse) => {
    // Our server joins only through its fill and hold-out (spendableFirstWiring), never by hand (review of f42df01f, 3).
    // Nor an unencrypted one, unless the person read the warning and chose it (ProviderPicker).
    const refused = addRemoteRefusal(url, plainOk);
    if (refused) {
      sendResponse({ type: 'STORAGE_ADD_REMOTE', success: false, error: refused });
      return;
    }
    try {
      await ensureWallet(true);
    } catch (err) {
      sendResponse({
        type: 'STORAGE_ADD_REMOTE',
        success: false,
        error: err instanceof Error ? err.message : 'Wallet not available',
      });
      return;
    }
    if (!accountContext) {
      sendResponse({
        type: 'STORAGE_ADD_REMOTE',
        success: false,
        error: 'Wallet not initialized',
      });
      return;
    }
    try {
      await accountContext.addRemote(url);
      const nextConfig = await updateStorageConfig((current) => {
        const remotes = current.remotes ?? [];
        return {
          ...current,
          remotes: remotes.includes(url) ? remotes : [...remotes, url],
        };
      });
      sendResponse({
        type: 'STORAGE_ADD_REMOTE',
        success: true,
        data: { storageConfig: nextConfig },
      });
    } catch (error) {
      sendResponse({
        type: 'STORAGE_ADD_REMOTE',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /**
   * Remove a remote from the configured list. Pure config persistence —
   * the SDK does not support detaching a live connection, so the removed
   * remote stays connected for this session and will simply not be
   * reconnected on next unlock. Refuses if the URL is the current active.
   */
  const processStorageRemoveRemote = async (url: string, sendResponse: CallbackResponse) => {
    try {
      const nextConfig = await updateStorageConfig((current) => {
        if (current.activeRemote === url) {
          throw new Error('Cannot remove the active remote — switch active to local or another remote first.');
        }
        return {
          ...current,
          remotes: (current.remotes ?? []).filter((r) => r !== url),
        };
      });
      sendResponse({
        type: 'STORAGE_REMOVE_REMOTE',
        success: true,
        data: { storageConfig: nextConfig },
      });
    } catch (error) {
      sendResponse({
        type: 'STORAGE_REMOVE_REMOTE',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  // PERMISSIONS MANAGEMENT HANDLERS ********************************

  // WPM token shapes vary by kind; tag each with the kind it was listed under.
  type PermissionToken = Parameters<LocalWalletPermissionsManager['revokePermission']>[0] & {
    type?: string;
    rawOriginator?: string;
  };

  const processPermissionsListAll = async (sendResponse: CallbackResponse) => {
    try {
      const wpm = (await ensureWallet(true)) as LocalWalletPermissionsManager;

      const [protocols, baskets, spending, certificates] = await Promise.all([
        wpm.listProtocolPermissions({}),
        wpm.listBasketAccess({}),
        wpm.listSpendingAuthorizations({}),
        wpm.listCertificateAccess({}),
      ]);

      // Tag each token with its type, pass everything else through as-is
      const allTokens: PermissionToken[] = [
        ...protocols.map((t: PermissionToken) => ({ ...t, type: 'protocol' })),
        ...baskets.map((t: PermissionToken) => ({ ...t, type: 'basket' })),
        ...spending.map((t: PermissionToken) => ({ ...t, type: 'spending' })),
        ...certificates.map((t: PermissionToken) => ({ ...t, type: 'certificate' })),
      ];

      // Group by originator
      const groupMap = new Map<string, PermissionToken[]>();
      for (const token of allTokens) {
        const key = token.originator ?? token.rawOriginator ?? '';
        if (!groupMap.has(key)) groupMap.set(key, []);
        groupMap.get(key)!.push(token);
      }

      const groups = Array.from(groupMap.entries()).map(([originator, permissions]) => ({
        originator,
        permissions,
      }));

      sendResponse({ type: 'PERMISSIONS_LIST_ALL', success: true, data: { groups } });
    } catch (error) {
      console.error('[PERMISSIONS_LIST_ALL] Error:', error);
      sendResponse({
        type: 'PERMISSIONS_LIST_ALL',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const processPermissionsQuerySpent = async (message: { token: PermissionToken }, sendResponse: CallbackResponse) => {
    try {
      const wpm = (await ensureWallet(true)) as LocalWalletPermissionsManager;
      const satoshisSpent = await wpm.querySpentSince(message.token);
      sendResponse({ type: 'PERMISSIONS_QUERY_SPENT', success: true, data: { satoshisSpent } });
    } catch (error) {
      console.error('[PERMISSIONS_QUERY_SPENT] Error:', error);
      sendResponse({
        type: 'PERMISSIONS_QUERY_SPENT',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const processPermissionsRevokeOne = async (message: { token: PermissionToken }, sendResponse: CallbackResponse) => {
    try {
      const wpm = (await ensureWallet(true)) as LocalWalletPermissionsManager;
      noLongerConnected((message.token as { originator?: string }).originator);
      // By the grant itself: the manager reads the token's id back wrongly when the site has a port.
      if (!(await revokeGrantByToken(accountContext?.permissionStore as never, message.token)))
        await wpm.revokePermission(message.token);
      (wpm as unknown as { clearPermissionCache?: () => void }).clearPermissionCache?.();
      // It may have been the leave to call as the person: what was open under it ends now.
      await callSessions.endWithoutLeave(unlockedIdentityKey().toLowerCase(), mayCallAs).catch(() => undefined);
      sendResponse({ type: 'PERMISSIONS_REVOKE_ONE', success: true });
    } catch (error) {
      console.error('[PERMISSIONS_REVOKE_ONE] Error:', error);
      sendResponse({
        type: 'PERMISSIONS_REVOKE_ONE',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** Revoke All: the site leaves the proveHoldings allow-list of this account, or of every account (allAccounts). */
  const forgetProveGrantsFor = async (originator: string, allAccounts: boolean): Promise<void> => {
    const keys = allAccounts
      ? [
          ...new Set([
            proveGrantKeyFor(undefined),
            ...chromeStorageService.getAllAccounts().map((a) => proveGrantKeyFor(a.pubKeys?.identityPubKey)),
          ]),
        ]
      : [proveGrantKey()];
    const stored = (await chrome.storage.local.get(keys)) as Record<string, unknown>;
    const patch: Record<string, string[]> = {};
    for (const k of keys) {
      const list = stored[k];
      if (!Array.isArray(list)) continue;
      const strings = list.filter((x): x is string => typeof x === 'string');
      const next = withoutSite(strings, originator);
      if (next.length !== list.length) patch[k] = next;
    }
    if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  };
  /** Revoke All: the site leaves the Twetch sign-in approvals of this account, or of every account (allAccounts). */
  const forgetTwetchLoginSites = async (originator: string, allAccounts: boolean): Promise<void> => {
    const current = chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress;
    const accounts = chromeStorageService
      .getAllAccounts()
      .map((a) => ({
        id: a.addresses?.identityAddress,
        settings: a.settings as { twetch?: { loginSites?: string[] } } | undefined,
      }))
      .filter((a) => allAccounts || (!!current && a.id === current));
    const patch = loginSitesPatch(accounts, (o) => sameSite(o, originator));
    if (Object.keys(patch).length) await chromeStorageService.updateNested('accounts', patch as never);
  };

  /**
   * Revoke all (and Forget site / unpair). With `block` (Block this site on a sheet) the block is written right after
   * the generation and kept through the rest, instead of being removed with the site's other grants.
   *
   * Order (CTO audit, 16 Dec 2026; services/revokeGeneration.ts runSiteRevoke): the site's revoke generation is bumped
   * FIRST, before the wallet is even opened, so an action the site built earlier can't be signed from that moment; then
   * the block (Block only); then grants, envelope and the other per-site records; then the site's unsigned actions are
   * aborted. The request and effective times go on the site's Connections entry.
   */
  const processPermissionsRevokeAll = async (
    message: { originator: string; allAccounts?: boolean; block?: boolean },
    sendResponse: CallbackResponse,
  ) => {
    const requestedAt = Date.now();
    const kind: RevokeKind = message.block ? 'block' : 'revokeAll';
    let bumpSite = '';
    try {
      bumpSite = hostKey(message.originator);
    } catch {
      bumpSite = '';
    }
    const bumped = bumpSite ? revokeGenerations.bump(bumpSite) : Promise.reject(new Error('no site'));
    bumped.catch(() => undefined);
    try {
      const wpm = (await ensureWallet(true)) as LocalWalletPermissionsManager;
      // Open sheets for this originator are denied first, so approving one afterwards writes nothing.
      denyPendingPromptsFor(message.originator);
      noLongerConnected(message.originator);
      // Envelopes and streaming grants are spend rights too: Forget site / Revoke all / unpair ends them (Coin
      // return) and revokes the site's streaming grants (b-Aware rows 53, 62, 24 Oct 2026).
      const site = normalizeOriginator(message.originator);
      const ids = message.allAccounts
        ? chromeStorageService
            .getAllAccounts()
            .map((a) => a.addresses?.identityAddress)
            .filter((x): x is string => !!x)
        : [];
      let revokedCount = 0;
      // Every step runs whatever the others do, and the failures are reported at the end (review F2, 13 Nov 2026):
      // one step that throws (an envelope close on a web wallet without Web Locks) never leaves grants in place.
      const failed = await runSiteRevoke({
        kind,
        requestedAt,
        bump: () => bumped,
        // Block: the block itself, right after the generation and before any grant goes, so the site is never unblocked.
        first: message.block
          ? [
              [
                'block',
                async () => {
                  const store = accountContext?.permissionStore;
                  if (!store) throw new Error('Wallet is locked');
                  await store.putGrant({
                    // Under the hostname, so it holds on every port of the site.
                    key: { type: 'basket', originator: hostKey(site), basket: BLOCK_SITE_BASKET },
                    expiry: 0,
                    grantedAt: Date.now(),
                    reason: 'Blocked: every request is refused',
                  } as Parameters<typeof store.putGrant>[0]);
                },
              ],
            ]
          : [],
        // Then the site's unsigned actions are aborted (accountContext.siteActions, services/revokeGeneration.ts).
        abortPending: () => accountContext?.siteActions.abortPending(site) ?? Promise.resolve(0),
        record: logRevoke(site),
        steps: [
          [
            'site grants',
            async () => {
              const store = accountContext?.permissionStore;
              // Block keeps its own block record; Revoke all on its own removes it too (that is how a site is unblocked).
              if (message.block && store) {
                revokedCount = await revokeGrantsKeepingBlock(store as never, message.originator);
                (wpm as unknown as { clearPermissionCache?: () => void }).clearPermissionCache?.();
              } else {
                revokedCount = (await wpm.revokeAllForOriginator(message.originator)).length;
                // And what the site holds under another port, which the line above matches exactly.
                if (store) revokedCount += await revokeSiteGrants(store as never, message.originator);
              }
            },
          ],
          // Pact grants are minted on chain and the checks fall back to the chain, which the line above never touches
          // (b-Aware 898): the site's on-chain permission tokens are spent too.
          ['on-chain grants', () => revokeOnChainGrantsFor(wpm, message.originator)],
          // Forget site removes its basket grants and site-trust record too, whatever form the originator was
          // stored under, and drops the manager's short-lived memory of recent grants. Block keeps the block.
          ['basket grants', () => revokeBasketGrantsFor(message.originator, !!message.block)],
          // Session memory too: its basket-read No's and its manifest sheet (services/sessionDenials.ts).
          ['basket answers', () => basketDenials.forget(site)],
          ['one-signature answers', () => onceDenials.forget(site)],
          // What was left unticked for it (services/leftUnticked.ts): this account's, or every account's on an unpair.
          ['unticked lines', () => leftOut.forget(message.originator, !!message.allAccounts)],
          ['manifest sheet', () => manifestOnce.forget(site)],
          // Its "allow inside <parent>" answers (services/frameAccess.ts): framed again, it asks the pair question afresh
          // (b-Aware, 8 Dec 2026: they outlived Revoke All and Forget site). Device-wide, like the pairs themselves.
          ['frame pairs', () => framePairs.forgetFrame(site)],
          // "Let this site see my $SYM balance" answers (services/siteTokens.ts) go too: it must ask again.
          ['token consent', () => chromeConsentStore().forget(site)],
          // Its "Share your identity" choice (services/siteIdentity.ts): this account's, or every account's when the
          // pairing is withdrawn device-wide. Asked afresh next time.
          [
            'identity choice',
            () => {
              const account = unlockedIdentityKey();
              if (!message.allAccounts && !account) return Promise.resolve();
              return updateIdentityChoices((all) =>
                forgetChoice(all, message.originator, message.allAccounts ? undefined : [account]),
              );
            },
          ],
          [
            'streaming grants',
            () => updateStreamState((st) => ({ state: revokeGrantsForOriginator(st, site, Date.now()), result: undefined })),
          ],
          // Per-site records kept outside the permission store (b-Aware, 15 Dec 2026): each asks afresh after Revoke All.
          // This account's, or every account's for the device-wide unpair (allAccounts).
          // window.CWI.proveHoldings allow-list (chrome.storage.local bwxProveGrant.<identity>).
          ['address-proof sites', () => forgetProveGrantsFor(message.originator, !!message.allAccounts)],
          // wallet.mintPrivate sequence approvals (services/mintPrivateSite.ts MINT_SEQUENCES_KEY): a later chunk shows
          // its sheet again instead of running on the old approval.
          [
            'private-mint runs',
            () =>
              forgetSiteSequences(
                mintKv,
                (o) => sameSite(o, message.originator),
                message.allAccounts ? undefined : [unlockedIdentityKey()],
              ),
          ],
          // twetch.loginSign: the sites that may sign in to Twetch without a sheet (settings.twetch.loginSites).
          ['Twetch sign-ins', () => forgetTwetchLoginSites(message.originator, !!message.allAccounts)],
          // Its subscriptions (mobile/pots, kept by the wallet page): cancelled there before anything more is paid.
          ['subscriptions', () => noteStoppedSite(chrome.storage.local, message.originator)],
          // An approved Seal sheet's pass (services/sealPass.ts) and the read-only answers cached for the site.
          ['seal pass', () => sealPasses?.drop(permissionSite(message.originator))],
          [
            'read-only answers',
            () => {
              balanceMemory.forget(site);
              collectiblesMemory.forget(site);
              ordinalsBasketMemory.forget(site);
              mailReadMemory.forget(site);
              contactsMemory.forget(site);
              callMemory.forget(site);
            },
          ],
          // Its session to call as the person, and a call it is in (services/callSession.ts).
          ['calls', () => endCallApp(message.originator, 'disconnected', !!message.allAccounts)],
          // Grants are per account; a device-wide pairing is withdrawn from the other accounts' stores too.
          ...(message.allAccounts ? ([['other accounts', () => revokeOriginatorInAccounts(ids, site)]] as const) : []),
          // Only an account's own keys can spend its on-chain permissions: each does when it is next opened.
          ...(message.allAccounts
            ? ([
                [
                  'other accounts\' on-chain grants',
                  () => {
                    const open = chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress;
                    return revokeLater(chrome.storage.local, ids.filter((i) => i !== open), 'chain', message.originator);
                  },
                ],
              ] as const)
            : []),
          // Envelopes last: no grant waits on them.
          ['envelope', () => accountContext?.envelopes.closeSite(site)],
          ...(message.allAccounts ? ([['other accounts\' envelopes', () => closeEnvelopeInAccounts(ids, site)]] as const) : []),
        ],
      });
      if (failed.length)
        sendResponse({
          type: 'PERMISSIONS_REVOKE_ALL',
          success: false,
          error: `Everything else was revoked, but these steps failed: ${failed.join('; ')}`,
          data: { revokedCount },
        });
      else sendResponse({ type: 'PERMISSIONS_REVOKE_ALL', success: true, data: { revokedCount } });
    } catch (error) {
      console.error('[PERMISSIONS_REVOKE_ALL] Error:', error);
      // The generation was still bumped (before the wallet was opened): log when, and whether, that took effect.
      if (bumpSite) {
        const took = await bumped.then(
          () => true,
          () => false,
        );
        void logRevoke(bumpSite)({
          kind,
          requestedAt,
          ...(took && !message.block ? { effectiveAt: Date.now() } : {}),
          failed: [error instanceof Error ? error.message : String(error)],
        });
      }
      sendResponse({
        type: 'PERMISSIONS_REVOKE_ALL',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  // PERMISSION RESPONSE HANDLER ********************************

  const processPermissionResponse = (response: { requestID: string; granted: boolean; expiry?: number }) => {
    const pending = pendingPermissionRequests.get(response.requestID);
    if (!pending) {
      console.warn('No pending permission request found for:', response.requestID);
      return;
    }

    pendingPermissionRequests.delete(response.requestID);
    permissionBundler.removeRequest(response.requestID);

    if (isReconnectRequestId(response.requestID) || isSealRequestId(response.requestID)) {
      if (response.granted) pending.resolve();
      else pending.reject(isSealRequestId(response.requestID) ? userDeniedError() : new Error('Permission denied by user'));
      closeDappPopupIfNoUi();
      return true;
    }

    // A paired originator is granted only while its pairing is current (checked at approve time).
    if (response.granted && !pairedGrantAllowed(pending.request.originator)) {
      const err = pairingEndedError();
      refuseRequest(pending.request, err).catch(() => undefined);
      pending.reject(err);
      closeDappPopupIfNoUi();
      return true;
    }

    // A payment's answer pays only the outputs its sheet listed (services/spendRecipients.ts, review of 0xrard).
    if (response.granted && !spendApprovalMatches(pending.request as BundleRequest)) {
      console.warn(`[bwx-req] payment list no longer its own action host=${siteHost(pending.request.originator)}`);
      const err = promptStaleError();
      refuseRequest(pending.request, err).catch(() => undefined);
      pending.reject(err);
      closeDappPopupIfNoUi();
      return true;
    }

    if (response.granted) {
      // Grant the permission through the manager
      // No expiry given: the grant lasts GRANT_DEFAULT_DAYS (services/grantExpiry.ts, audit 24 Oct B1), never for ever.
      // A one-signature request (services/sharedKeySigning.ts) answers that signature only, whatever expiry came back.
      accountContext?.wallet
        .grantPermission(
          isOneUseRequestID(response.requestID)
            ? oneUseGrant(response.requestID)
            : { requestID: response.requestID, expiry: withDefaultExpiry(response.expiry) },
        )
        .then(() => {
          pending.resolve();
        })
        .catch((error) => {
          pending.reject(error);
        });
    } else {
      noteBasketDenial(pending.request);
      noteOnceDenial(pending.request);
      // Deny the permission
      accountContext?.wallet
        .denyPermission(response.requestID)
        .then(() => {
          pending.reject(userDeniedError());
        })
        .catch((error) => {
          pending.reject(error);
        });
    }

    closeDappPopupIfNoUi();
    return true;
  };

  /** USD per BSV from the wallet's price cache, if it has one. */
  const cachedUsdPerBsv = async (): Promise<number | undefined> => {
    // Callback form: the phone build's chrome shim may not return a promise.
    const r = await new Promise<Record<string, unknown>>((res) =>
      chrome.storage.local.get('exchangeRateCache', (v) => res(v ?? {})),
    );
    const rate = (r?.exchangeRateCache as { rate?: number } | undefined)?.rate;
    return typeof rate === 'number' && rate > 0 ? rate : undefined;
  };

  /** A sheet nobody answers must not hold the site's request open forever. */
  const STREAM_GRANT_TIMEOUT_MS = 3 * 60_000;

  /** chrome.storage.local as the async store mintPrivate keeps its request and sequence records in. */
  const mintKv: MintKv = {
    get: (k) => new Promise((res) => chrome.storage.local.get(k, (v) => res((v ?? {})[k]))),
    set: (k, v) => new Promise((res) => chrome.storage.local.set({ [k]: v }, () => res())),
  };

  /**
   * wallet.mintPrivate from a site (originator already derived from the browser). The mint runs as the wallet
   * itself (admin originator, so the private archive keys are the wallet's own and never granted to a site); the
   * site only ever gets ids and outpoints back. The one sheet is the wallet's own prompt page.
   */
  const handleMintPrivateSite = async (originator: string, params: unknown, call: object) => {
    try {
      const wpm = (await ensureWallet()) as unknown as Record<string, (args: unknown, o?: string) => unknown>;
      const identityKey = chromeStorageService.getCurrentAccountObject().account?.pubKeys?.identityPubKey || '';
      // Every wallet method called with the admin originator: no permission sheet per output, the one sheet below
      // is the approval. Bound to this call only; nothing outside it holds this object.
      const admin = new Proxy(
        {},
        { get: (_t, m: string) => (typeof wpm[m] === 'function' ? (args: unknown) => wpm[m](args, ADMIN_ORIGINATOR) : wpm[m]) },
      );
      const usdPerBsv = await cachedUsdPerBsv().catch(() => undefined);
      return await runSiteMintPrivate({
        ctx: { wallet: admin } as unknown as OneSatContext,
        originator,
        identityKey,
        satsPerKb: chromeStorageService.getCustomFeeRate(),
        params,
        kv: mintKv,
        ask: (sheet) =>
          openSiteSheet(sheet.originator, () => new Promise<boolean>((resolve) => {
            const requestID = `mintpriv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            const timer = setTimeout(() => {
              if (pendingMintPrivateRequests.delete(requestID)) resolve(false);
            }, STREAM_GRANT_TIMEOUT_MS);
            pendingMintPrivateRequests.set(requestID, {
              request: { requestID, ...sheet, usdPerBsv },
              resolve: (v) => {
                clearTimeout(timer);
                resolve(v);
              },
            });
            showPromptUi('mintPrivate', requestID, call);
          })),
      });
    } catch (e) {
      const code = isUserDenied(e) ? USER_DENIED_CODE : 'ERROR'; // the unlock window was closed: a No
      return { success: false as const, error: e instanceof Error ? e.message : String(e), code };
    }
  };

  /**
   * What window.CWI.swap needs (services/swapSite.ts). The swap runs as the wallet itself (admin originator), so the
   * swap sheet below is the one approval and it shows every amount. Swap records (save-before-commit) live in
   * chrome.storage.local under bwxSwap.<ref>, per account.
   */
  /**
   * What window.CWI.theme.offer needs (services/themeOfferSite.ts). Offers shown this session live in
   * chrome.storage.session; "Never for this site" and looks already taken in chrome.storage.local. A locked wallet
   * gets no offer (never an unlock sheet just for colours).
   */
  const THEME_OFFER_SESSION_KEY = 'bwxThemeOfferShown';
  const THEME_OFFER_LOCAL_KEY = 'bwxThemeOffers';
  const themeOfferDeps = (call: object) => ({
    locked: async () => !(await checkIsAuthenticated()),
    load: async (): Promise<OfferMemory> => {
      const s = await chrome.storage.session.get(THEME_OFFER_SESSION_KEY).catch(() => ({}) as Record<string, unknown>);
      const l = await chrome.storage.local.get(THEME_OFFER_LOCAL_KEY).catch(() => ({}) as Record<string, unknown>);
      const shown = (s as Record<string, unknown>)[THEME_OFFER_SESSION_KEY];
      const local = ((l as Record<string, unknown>)[THEME_OFFER_LOCAL_KEY] ?? {}) as Partial<OfferMemory>;
      return {
        shown: Array.isArray(shown) ? shown.filter((x): x is string => typeof x === 'string') : [],
        never: Array.isArray(local.never) ? local.never.filter((x): x is string => typeof x === 'string') : [],
        used: local.used && typeof local.used === 'object' ? (local.used as Record<string, string>) : EMPTY_MEMORY.used,
      };
    },
    save: async (m: OfferMemory) => {
      await chrome.storage.session.set({ [THEME_OFFER_SESSION_KEY]: m.shown }).catch(() => undefined);
      await chrome.storage.local.set({ [THEME_OFFER_LOCAL_KEY]: { never: m.never, used: m.used } }).catch(() => undefined);
    },
    ask: ({ host, pack }: { host: string; pack: ThemeOfferPrompt['pack'] }) =>
      openSiteSheet(host, () => new Promise<ThemeOfferResult>((resolve) => {
        const requestID = `theme-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const timer = setTimeout(() => {
          if (pendingThemeOffers.delete(requestID)) resolve('declined');
        }, STREAM_GRANT_TIMEOUT_MS);
        pendingThemeOffers.set(requestID, {
          request: { requestID, originator: host, pack },
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
        });
        showPromptUi('themeOffer', requestID, call);
      })),
  });

  /**
   * What window.CWI.proveHoldings needs (services/proveHoldingsSite.ts). Allowed sites are remembered per account in
   * chrome.storage.local (bwxProveGrant.<identity>). The proof runs as the wallet itself (admin originator): it signs
   * in to bit-sign with the wallet's identity and posts address proofs (mobile/chat/holdings.ts). Signatures only.
   */
  const proveGrantKey = () =>
    proveGrantKeyFor(chromeStorageService.getCurrentAccountObject().account?.pubKeys?.identityPubKey);
  const proveGrants = async (): Promise<string[]> => {
    const k = proveGrantKey();
    const v = await chrome.storage.local.get(k).catch(() => ({}) as Record<string, unknown>);
    const list = (v as Record<string, unknown>)[k];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  };
  /**
   * What the read-only site calls need (services/siteRead.ts): window.CWI.getBalanceSummary (services/balanceSummary.ts)
   * and window.CWI.getCollectiblesSummary (services/collectiblesSummary.ts). Each grant is a record under the site's own
   * originator in the account's permission store, under its own name, so it is per site, per account and per call.
   * Disconnect and Forget site remove them (revokeBalanceGrant, revokeBasketGrantsFor), and a site that has disconnected
   * reads as ungranted until the connect sheet is answered again (needsReconnect).
   */
  const balanceMemory = new BalanceSummaryMemory();
  const collectiblesMemory = new CollectiblesSummaryMemory();
  // A site's listOutputs({ basket: '1sat' }) (services/ordinalsBasketRead.ts): the same grant and sheet as the summary.
  const ordinalsBasketMemory = new OrdinalsBasketMemory(collectiblesMemory);
  const collectibleProofMemory = new CollectibleProofMemory();
  const mailReadMemory = new MailReadMemory();
  const contactsMemory = new ContactsReadMemory();
  const callMemory = new CallSessionMemory();
  const contactNames = new NameChecks(async (label) => (await resolveCallee((u, i) => fetch(u, i), label)).key);
  const contactSaves = new SaveLimit({
    load: async () => (await chrome.storage.session.get('bwxContactSaves')).bwxContactSaves,
    save: (v) => chrome.storage.session.set({ bwxContactSaves: v }),
  });
  const balanceAccountId = () =>
    chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress ?? '';
  const siteReadGrantDeps = (
    basket: string,
    reason: string,
    ask: (o: string) => Promise<BalanceAnswer>,
    // A stored grant that was allowed on an older sheet does not answer (collectibles: b-Aware 924).
    current: (grant: { reason?: unknown } | null) => boolean = () => true,
  ) => ({
    locked: async () => !(await checkIsAuthenticated()),
    account: balanceAccountId,
    // Goes up on every lock and account switch: away and back again is not the same session.
    session: () => lockGeneration,
    blocked: (o: string) => siteBlocked(o),
    granted: async (o: string) => {
      const store = accountContext?.permissionStore;
      if (!store) return false;
      const now = Date.now();
      const grant = await store.findGrant({
        type: 'basket',
        originator: normalizeOriginator(o),
        basket,
      });
      // Disconnected: only what was allowed after that counts.
      const grantedAt = (grant as { grantedAt?: number } | null)?.grantedAt;
      if (!(await updateReconnectState((s) => ({ result: leaveStands(s, o, grantedAt, now) })).catch(() => false)))
        return false;
      return blockActive(grant as { expiry: number } | null) && current(grant);
    },
    grant: async (o: string, expiry: number | undefined, account: string) => {
      const store = accountContext?.permissionStore;
      if (!store) throw new WalletClosedError();
      // The sheet was about `account`: never store its Allow in another account's store (b-Aware 922). switchAccount
      // swaps the storage service before the new accountContext exists, so a mismatch here means the store is stale.
      if (balanceAccountId() !== account) throw new Error('The account changed. Ask again.');
      await store.putGrant({
        key: { type: 'basket', originator: normalizeOriginator(o), basket },
        // The sheet's Remember choice: an hour when off, the usual grant length when on.
        expiry: withDefaultExpiry(expiry ?? 0),
        grantedAt: Date.now(),
        reason,
      } as Parameters<typeof store.putGrant>[0]);
      // Not a reconnect: only a yes to "who you are" is (askReconnect).
    },
    // Left unticked on an Allow: it waits for a tap, then may ask again (services/leftUnticked.ts).
    denied: async (o: string) => {
      const key = SITE_READ_LEFT_KEYS[basket];
      const left = await leftOut.status(o, key);
      if (left === 'ask') leftAskedAt.set(leftAskKey(o, key), Date.now());
      if (left === 'none') return basketDenials.has(normalizeOriginator(o), basket);
      if (left === 'ask') return false;
      void leftOut.refusedQuietly(o, key);
      return leftUntickedError();
    },
    noteDenied: (o: string) => {
      const asked = leftAskKey(o, SITE_READ_LEFT_KEYS[basket]);
      const askedAt = leftAskedAt.get(asked);
      leftAskedAt.delete(asked);
      if (askedAt !== undefined)
        void leftOut.cameBack(o, SITE_READ_LEFT_KEYS[basket], askedAt, userDeniedError(), true);
      return basketDenials.add(normalizeOriginator(o), basket);
    },
    ask,
  });
  /** The open wallet, every call made as the wallet itself (never as a site): the readers' own view of it. */
  const adminReadContext = async () => {
    const ctx = accountContext;
    if (!ctx) throw new Error('The wallet is still starting up. Try again in a moment.');
    const wpm = (await ensureWallet()) as unknown as Record<string, unknown>;
    const admin = new Proxy(
      {},
      {
        get: (_t, m: string) =>
          typeof wpm[m] === 'function'
            ? (args: unknown) => (wpm[m] as (a: unknown, o?: string) => unknown)(args, ADMIN_ORIGINATOR)
            : wpm[m],
      },
    ) as unknown as Parameters<typeof createContext>[0];
    const services = ctx.syncContext.services;
    if (!services) throw new Error('The wallet is still starting up. Try again in a moment.');
    return { admin, oneSat: createContext(admin, { chain: 'main', services }) };
  };
  const balanceSummaryDeps = () => ({
    ...siteReadGrantDeps(BALANCE_READ_BASKET, 'See your balance (read-only)', (o) => askBalanceRead(o)),
    read: () => {
      const ctx = accountContext;
      if (!ctx) throw new Error('The wallet is still starting up. Try again in a moment.');
      return readBalanceSummary({
        // The number the wallet card shows (funding basket, deposits waiting, change on its way), not the basket alone.
        total: async () => (await ctx.balanceSplit()).total,
        // The phone background has no localStorage: the UI mirrors the quarantined ids into storage.
        quarantined: () => readQuarantineMirror(balanceAccountId()),
        // The held amounts as the wallet's own token list shows them (getBsv21Balances, quarantine removed).
        held: async (quarantined) => heldBsv21BalancesWithout((await adminReadContext()).oneSat, quarantined),
      });
    },
  });
  /** The sources behind both collectibles reads: the summary and a site's listOutputs of the ordinals basket. */
  const collectiblesSources = async () => {
    const { admin, oneSat } = await adminReadContext();
    return {
        // The phone background has no localStorage: the UI mirrors what is still in Quarantine into storage.
        hold: () => readNftHoldMirror(balanceAccountId()),
        // Mints that never reached the chain, or are still going out, are not the person's yet (media/unbroadcast.ts).
        txStates: () => walletTxStates(admin as never),
        // The NFT library's own listing: the ordinals basket only, as the wallet itself (media/useWalletMedia.ts).
        page: async (offset, limit) => (await listOrdinals.execute(oneSat, { limit, offset })).outputs,
        // Untagged NFTs (from other sites and markets): their origin, type and name from the indexer, as the library does.
        meta: async (outpoints) => {
          await resolveMeta(outpoints);
          const out = new Map<string, { origin?: string; type?: string; name?: string }>();
          for (const o of outpoints) {
            const m = cachedMeta(o);
            if (m) out.set(o, m);
          }
          return out;
        },
    } satisfies Parameters<typeof readCollectiblesSummary>[0];
  };
  const collectiblesSummaryDeps = () => ({
    ...siteReadGrantDeps(
      COLLECTIBLES_READ_BASKET,
      COLLECTIBLES_GRANT_REASON,
      (o) => askCollectiblesRead(o),
      isCurrentCollectiblesGrant,
    ),
    read: async () => readCollectiblesSummary(await collectiblesSources()),
  });
  const ordinalsBasketDeps = () => ({
    ...siteReadGrantDeps(
      COLLECTIBLES_READ_BASKET,
      COLLECTIBLES_GRANT_REASON,
      (o) => askCollectiblesRead(o),
      isCurrentCollectiblesGrant,
    ),
    read: async () => readOrdinalsBasket(await collectiblesSources()),
  });
  /** What window.CWI.proveCollectible needs (services/collectibleProof.ts): its own grant, and the wallet's own keys. */
  const collectibleProofDeps = () => ({
    ...siteReadGrantDeps(COLLECTIBLE_PROOF_BASKET, COLLECTIBLE_PROOF_REASON, (o) => askCollectibleProof(o)),
    sources: async () => {
      const { hold, txStates, meta } = await collectiblesSources();
      const { admin } = await adminReadContext();
      const list = (a: Record<string, unknown>) => admin.listOutputs(a as unknown as Parameters<typeof admin.listOutputs>[0]);
      const basket = ORDINALS_BASKET;
      return {
        hold,
        txStates,
        rows: () =>
          everyOutput<{ outpoint: string; tags?: string[]; customInstructions?: string }>(
            admin,
            list,
            { basket, includeTags: true, includeCustomInstructions: true },
            ADMIN_ORIGINATOR,
          ),
        // The script of that one coin only: an inscription's script holds its whole picture or song.
        coinAt: async (offset: number) =>
          (await list({ basket, include: 'locking scripts', limit: 1, offset })).outputs[0],
        meta: async (outpoint: string) => (await meta([outpoint])).get(outpoint),
        getPublicKey: (k: unknown) => admin.getPublicKey(k as Parameters<typeof admin.getPublicKey>[0]),
        createSignature: (k: unknown) => admin.createSignature(k as Parameters<typeof admin.createSignature>[0]),
      };
    },
  });
  /** What window.CWI.getMail needs (services/mailRead.ts): its own grant; the wallet lists and opens the letters itself. */
  const mailReadDeps = () => ({
    ...siteReadGrantDeps(MAIL_READ_BASKET, MAIL_READ_REASON, (o) => askMailRead(o)),
    owner: unlockedIdentityKey,
    sources: async () => {
      const { admin } = await adminReadContext();
      const wallet = admin as unknown as Parameters<typeof peekMail>[0];
      return {
        me: () => myKey(wallet),
        // Nothing is acknowledged or taken in: the wallet's own mailbox still gets every letter and its stamp.
        list: async (me: string) => (await peekMail(wallet, me, { checks: 0 })).map((m) => m.env),
        // The list of used stamps is the mailbox screen's (localStorage); the wallet's own record of them is not.
        stamp: (env: Parameters<typeof openMail>[1]) => stampClaim(wallet, env),
        blocked: readBlockedMirror,
        open: (env: Parameters<typeof openMail>[1]) => openMail(wallet, env),
      };
    },
  });
  /** What window.CWI.getContacts and saveContact need (services/contactsRead.ts). Only the first has a grant. */
  const contactsReadDeps = () => ({
    ...siteReadGrantDeps(CONTACTS_READ_BASKET, CONTACTS_READ_REASON, (o) => askContactsRead(o)),
    owner: unlockedIdentityKey,
    names: contactNames,
  });
  const contactSaveDeps = () => {
    const { locked, account, session, blocked } = contactsReadDeps();
    return { locked, account, session, blocked, owner: unlockedIdentityKey, ask: askContactSave };
  };
  /** Disconnect: the site's read-only grants are deleted (when the account is open) and their cached answers dropped. */
  const revokeBalanceGrant = async (originator: string): Promise<void> => {
    balanceMemory.forget(normalizeOriginator(originator));
    collectiblesMemory.forget(normalizeOriginator(originator));
    ordinalsBasketMemory.forget(normalizeOriginator(originator));
    mailReadMemory.forget(normalizeOriginator(originator));
    contactsMemory.forget(normalizeOriginator(originator));
    callMemory.forget(normalizeOriginator(originator));
    const store = accountContext?.permissionStore;
    if (!store) return;
    for (const basket of [BALANCE_READ_BASKET, COLLECTIBLES_READ_BASKET, COLLECTIBLE_PROOF_BASKET, MAIL_READ_BASKET, CONTACTS_READ_BASKET, CALL_SESSION_BASKET])
      await store
        .deleteGrant({ type: 'basket', originator: normalizeOriginator(originator), basket } as never)
        .catch(() => undefined);
  };
  /** Disconnect: the site's leave to read lists goes too; with the account locked, as soon as it opens. */
  const endSiteLists = async (originator: string): Promise<void> => {
    const store = accountContext?.permissionStore;
    if (store) {
      await endListAccess(store, originator);
      const w = accountContext?.wallet as unknown as { clearPermissionCache?: () => void; recentGrants?: unknown };
      w?.clearPermissionCache?.();
      if (w?.recentGrants instanceof Map) w.recentGrants.clear();
      return;
    }
    const at = chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress;
    if (at) await revokeLater(chrome.storage.local, [at], 'lists', originator);
  };
  /** This browser's own id for the calls server's list: made once, kept, and nothing else is known by it. */
  const callDevice = async (): Promise<string> => {
    const { bwxCallDevice } = await chrome.storage.local.get('bwxCallDevice');
    if (typeof bwxCallDevice === 'string') return bwxCallDevice;
    const made = randomHex(16);
    await chrome.storage.local.set({ bwxCallDevice: made });
    return made;
  };
  /** What window.CWI.getCallSession needs (services/callSession.ts). */
  const callSessionDeps = () => ({
    ...siteReadGrantDeps(CALL_SESSION_BASKET, CALL_SESSION_REASON, (o) => askCallSession(o)),
    sessions: callSessions,
    owner: unlockedIdentityKey,
    revoke: revokeCallGrant,
    who: async () => {
      const base = accountContext?.baseWallet;
      if (!base) throw new WalletClosedError();
      const [me, names] = [unlockedIdentityKey(), await chrome.storage.local.get(CALL_NAMES_KEY)];
      return {
        me: me.toLowerCase(),
        name: callNameIn(names[CALL_NAMES_KEY], balanceAccountId()),
        device: await callDevice(),
        deviceName: thisDeviceName(),
        sign: (message: string) => signAsMe(base, CALL_APP_SIGN_PROTOCOL, CALL_APP_SIGN_KEY_ID, message),
      };
    },
  });
  /** The site's leave to call as this account is taken away: next time it asks. */
  const revokeCallGrant = async (originator: string): Promise<void> => {
    callMemory.forget(normalizeOriginator(originator));
    await accountContext?.permissionStore
      ?.deleteGrant({ type: 'basket', originator: normalizeOriginator(originator), basket: CALL_SESSION_BASKET } as never)
      .catch(() => undefined);
  };
  /** Ends what a site has open to call as the person: this account's, or every account's. */
  const endCallApp = (originator: string, reason: 'ended' | 'disconnected', everyAccount = false): Promise<void> => {
    const me = unlockedIdentityKey().toLowerCase();
    return callSessions.end((s) => sameSite(s.app, originator) && (everyAccount || s.me === me), reason);
  };
  /** The wallet's own pages: "Apps that can call as you", and calls that went on after a lock or a switch. */
  let callsLookedAt = 0;
  const answerCallApps = async (message: { action: string; id?: unknown; me?: unknown }): Promise<unknown> => {
    if (message.action === CALL_APPS_END_HERE) {
      const me = typeof message.me === 'string' ? message.me.toLowerCase() : undefined;
      return callSessions.end((s) => me === undefined || s.me === me, 'disconnected');
    }
    if (message.action === CALL_APPS_RUNNING) {
      if ((await callSessions.running()).length && Date.now() - callsLookedAt > 8000) {
        callsLookedAt = Date.now();
        await callSessions.look();
      }
      return callSessions.running();
    }
    if (message.action === CALL_APPS_HANG_UP) return callSessions.hangUp(String(message.id ?? ''));
    const base = accountContext?.baseWallet;
    if (!base) throw new WalletClosedError();
    const device = await callDevice();
    const list = async (): Promise<CallAppRow[]> => {
      const r = await callsRequest(callsFetch, callsSigner(base), CALL_APPS_PATH);
      // An older server has no list: nothing can be open there.
      if (r.status === 404 || r.status === 503) return [];
      if (r.status !== 200) throw new Error('Could not load the apps that can call as you.');
      return callAppRows(r.data, device);
    };
    if (message.action === CALL_APPS_LIST) return list();
    // End: one, or all of them. What this browser opened loses its leave too, or its page would start again by itself.
    const rows = await list();
    const which = typeof message.id === 'string' ? rows.filter((x) => x.id === message.id) : rows;
    for (const x of which) if (x.here) await revokeCallGrant(x.app);
    const r = await callsRequest(callsFetch, callsSigner(base), `${CALL_APPS_PATH}/end`, {
      ...(typeof message.id === 'string' ? { session: message.id } : { all: true }),
      reason: 'ended',
    });
    if (r.status !== 200) throw new Error('Could not end it. Try again.');
    await callSessions.end((s) => which.some((x) => x.id === s.session), 'ended');
    return list();
  };

  // On the phone and the web wallet the screen shows it (mobile/notify/openedNotices.ts); a system notice as well.
  setOpenedNotice(async (o) => {
    await noteOpened(chrome.storage.local as never, { ...o, at: Date.now() });
    // Said aloud only while that account is the open one; else it waits for it.
    if (o.account !== openAccountId(chromeStorageService.getCurrentAccountObject())) return;
    void chrome.notifications?.create(`bwx-opened-${o.originator}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      ...openedWords(o),
    });
  });
  setOutsiderAsk((site, shown) =>
    openSiteSheet(site.originator, () => new Promise<boolean>((resolve) => {
      const requestID = `outsider-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const timer = setTimeout(() => {
        if (pendingOutsiders.delete(requestID)) resolve(false);
      }, STREAM_GRANT_TIMEOUT_MS);
      pendingOutsiders.set(requestID, {
        request: { requestID, ...site },
        shown,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
      });
      showPromptUi('outsider', requestID);
    })),
  );

  const proveHoldingsDeps = (call: object) => ({
    locked: async () => !(await checkIsAuthenticated()),
    granted: async (origin: string) => (await proveGrants()).includes(origin),
    grant: async (origin: string) => {
      const list = await proveGrants();
      if (!list.includes(origin)) await chrome.storage.local.set({ [proveGrantKey()]: [...list, origin] });
    },
    ask: (host: string) =>
      openSiteSheet(host, () => new Promise<boolean>((resolve) => {
        const requestID = `prove-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const timer = setTimeout(() => {
          if (pendingProveHoldings.delete(requestID)) resolve(false);
        }, STREAM_GRANT_TIMEOUT_MS);
        pendingProveHoldings.set(requestID, {
          request: { requestID, originator: host },
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
        });
        showPromptUi('proveHoldings', requestID, call);
      })),
    present: (host: string) => ensureUsbSeen('show which addresses are yours', host),
    prove: async () => {
      const wpm = (await ensureWallet()) as unknown as Record<string, (args: unknown, o?: string) => unknown>;
      const admin = new Proxy(
        {},
        { get: (_t, m: string) => (typeof wpm[m] === 'function' ? (args: unknown) => wpm[m](args, ADMIN_ORIGINATOR) : wpm[m]) },
      ) as unknown as Parameters<typeof createContext>[0];
      const services = accountContext?.syncContext.services;
      if (!services) throw new Error('The wallet is still starting up. Try again in a moment.');
      const ctx = createContext(admin, { chain: 'main', services });
      const client = new BchatClient(defaultHttp(false));
      await client.signIn(walletSigner(ctx));
      return proveHoldings(ctx, client);
    },
  });

  /** The swap's BSV/USD rate: the swap worker's own cache, else the popup's, else fetched on demand. */
  const SWAP_RATE_KEY = 'bwxSwapRate';
  const swapQuote = makeSwapQuote({
    readCache: () =>
      new Promise((res) =>
        chrome.storage.local.get([SWAP_RATE_KEY, 'exchangeRateCache'], (v) => {
          const own = (v ?? {})[SWAP_RATE_KEY] as { rate: number; timestamp: number } | undefined;
          const popup = (v ?? {}).exchangeRateCache as { rate: number; timestamp: number } | undefined;
          res([own, popup].filter(Boolean).sort((a, b) => (b?.timestamp ?? 0) - (a?.timestamp ?? 0))[0]);
        }),
      ),
    writeCache: (r) => new Promise<void>((res) => chrome.storage.local.set({ [SWAP_RATE_KEY]: r }, () => res())),
    fetch: (...a) => fetch(...a),
  });

  const swapDeps = async (call?: object) => {
    const wpm = (await ensureWallet()) as unknown as Record<string, (args: unknown, o?: string) => unknown>;
    const admin = new Proxy(
      {},
      { get: (_t, m: string) => (typeof wpm[m] === 'function' ? (args: unknown) => wpm[m](args, ADMIN_ORIGINATOR) : wpm[m]) },
    ) as unknown as Parameters<typeof createContext>[0];
    const services = accountContext?.syncContext.services;
    if (!services) throw new Error('The wallet is still starting up. Try again in a moment.');
    const who = chromeStorageService.getCurrentAccountObject().account?.pubKeys?.identityPubKey || 'default';
    const key = (ref: string) => `bwxSwap.${who}.${ref}`;
    return {
      ctx: createContext(admin, { chain: 'main', services }),
      // Fresh cached rate, else fetched now (WhatsOnChain, then CoinGecko) and cached; throws a clear error if all fail.
      quote: swapQuote,
      store: {
        get: (ref: string) =>
          new Promise<SwapRecord | undefined>((res) =>
            chrome.storage.local.get(key(ref), (v) => res((v ?? {})[key(ref)] as SwapRecord | undefined)),
          ),
        put: (r: SwapRecord) => new Promise<void>((res) => chrome.storage.local.set({ [key(r.ref)]: r }, () => res())),
        drop: (ref: string) => new Promise<void>((res) => chrome.storage.local.remove(key(ref), () => res())),
      },
      // Token outputs held for open offers (one map per account), released when the room voids the offer.
      reservations: (() => {
        const rk = `bwxSwapRes.${who}`;
        const all = () =>
          new Promise<Record<string, SwapReservation>>((res) =>
            chrome.storage.local.get(rk, (v) => res(((v ?? {})[rk] as Record<string, SwapReservation>) ?? {})),
          );
        const save = (m: Record<string, SwapReservation>) =>
          new Promise<void>((res) => chrome.storage.local.set({ [rk]: m }, () => res()));
        return {
          list: async () => Object.values(await all()),
          put: async (r: SwapReservation) => save({ ...(await all()), [r.ref]: r }),
          drop: async (ref: string) => {
            const m = await all();
            delete m[ref];
            await save(m);
          },
        };
      })(),
      ask: (sheet: Omit<SwapPrompt, 'requestID' | 'originator'>) =>
        openSiteSheet('www.bchatx.com', () => new Promise<boolean | 'expired'>((resolve) => {
          const requestID = `swap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          // Unanswered: "Timed out: nothing was signed", never "you declined".
          const timer = setTimeout(() => {
            if (pendingSwapRequests.delete(requestID)) resolve('expired');
          }, STREAM_GRANT_TIMEOUT_MS);
          pendingSwapRequests.set(requestID, {
            request: { ...sheet, requestID, originator: 'www.bchatx.com' },
            resolve: (v) => {
              clearTimeout(timer);
              resolve(v);
            },
          });
          showPromptUi('swap', requestID, call);
        })),
    };
  };

  /**
   * What twetch.* needs (services/twetchSite.ts). status reads only the public link (no sheet). mayRead: a site
   * that holds a grant or may already sign in to Twetch, while the wallet is unlocked. The
   * others bring the wallet up (unlock sheet if locked) and run createAction / abortAction as the wallet itself, so
   * the Twetch sheet is the one approval; the site gets only a signature or the unsent txHex it approved.
   */
  const twetchDeps = async (action: string, origin: string, call: object) => {
    const store = twetchStoreFor(chromeStorageService);
    const mayRead = async (): Promise<TwetchRead> => {
      if (!(await checkIsAuthenticated())) return 'locked';
      if (store.link()?.loginSites?.includes(origin)) return 'yes';
      await ensureWallet(); // unlocked, so no sheet: the account's grants may not be open yet
      const grants = accountContext?.permissionStore;
      return grants && (await siteHoldsGrant(grants, origin)) ? 'yes' : 'not-connected';
    };
    if (action === 'twetch.status') return { store, wallet: undefined, bsvUsd: () => Promise.resolve(0), mayRead };
    const wpm = (await ensureWallet()) as unknown as Record<string, (args: unknown, o?: string) => Promise<unknown>>;
    const wallet = {
      createAction: (a: unknown) => wpm.createAction(a, ADMIN_ORIGINATOR),
      abortAction: (a: unknown) => wpm.abortAction(a, ADMIN_ORIGINATOR),
    } as unknown as TwetchWallet;
    return {
      store,
      wallet,
      mayRead,
      // The ordinary connect sheet (an identity-key request in the site's name). The key itself goes nowhere.
      connect: async () => {
        const site = originatorForOrigin(origin).originator;
        if (!site) return false;
        await wpm.getPublicKey({ identityKey: true }, normalizeOriginator(site));
        return true;
      },
      bsvUsd: async () => (await cachedUsdPerBsv().catch(() => undefined)) ?? 0,
      present: () => ensureUsbSeen('sign with your Twetch key', new URL(origin).host),
      ask: (ask: TwetchAsk) =>
        openSiteSheet(ask.host, () => new Promise<boolean>((resolve) => {
          const requestID = `twetch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const timer = setTimeout(() => {
            if (pendingTwetchRequests.delete(requestID)) resolve(false);
          }, STREAM_GRANT_TIMEOUT_MS);
          pendingTwetchRequests.set(requestID, {
            request: { ...ask, requestID, originator: ask.host },
            resolve: (v) => {
              clearTimeout(timer);
              resolve(v);
            },
          });
          showPromptUi('twetch', requestID, call);
        })),
    };
  };

  /** requestSpendingAuthorization / revokeSpendingAuthorization / status, from a site (originator already derived). */
  const handleSpendingAuth = async (
    action: string,
    originator: string,
    params: unknown,
    sendResponse: CallbackResponse,
    call: object,
  ): Promise<void> => {
    const reply = (r: { success: boolean; data?: unknown; error?: string; code?: string; status?: number }) =>
      sendResponse({ type: action, ...r });
    const now = Date.now();
    const key = normalizeOriginator(originator);
    // Store builds leave out envelopes and streaming payments (storeBuild.ts ENVELOPES_ENABLED): a site asking is
    // refused as unsupported, never approved, and each of its payments shows its own sheet.
    if (!ENVELOPES_ENABLED) return reply({ success: false, error: 'Not supported' });
    if (!ALLOWANCES_ENABLED) return handleEnvelopeAuth(action, key, params, reply, call);
    try {
      if (action === SPENDING_AUTH_STATUS) {
        const state = await readStreamState();
        const grants = state.grants.filter((g) => g.originator === key && !g.revokedAt && g.expiresAt > now);
        reply({
          success: true,
          data: {
            version: SPENDING_AUTH_VERSION,
            paused: state.paused,
            grants: grants.map((g) => publicGrant(g, state, now)),
          },
        });
        return;
      }
      if (action === SPENDING_AUTH_REVOKE) {
        const id = (params as { grantId?: unknown } | undefined)?.grantId;
        if (typeof id !== 'string') return reply({ success: false, error: 'grantId is required' });
        const ok = await updateStreamState((s) => {
          const next = revokeGrant(s, id, now, key);
          return { state: next, result: !!next };
        });
        return ok ? reply({ success: true, data: { revoked: true, grantId: id } }) : reply({ success: false, error: 'Unknown grant' });
      }
      if (action !== SPENDING_AUTH_REQUEST) return reply({ success: false, error: 'Unknown call' });

      const parsed = parseSpendingAuthRequest(params, now);
      if (!parsed.ok) return reply({ success: false, error: parsed.error });
      const state = await readStreamState();
      if (state.paused) return reply({ success: false, error: 'Streaming payments are paused in bWalletX' });
      if (state.ceilingSatsPerHour < 1) return reply({ success: false, error: 'Streaming payments are turned off in bWalletX' });
      const req = parsed.request;
      const requestID = `stream-${now}-${Math.random().toString(36).slice(2, 8)}`;
      const prompt: StreamGrantPrompt = {
        requestID,
        originator: key,
        protocolName: req.protocolID[1],
        capSatsPerHour: Math.min(req.capSatsPerHour, state.ceilingSatsPerHour),
        ceilingSatsPerHour: state.ceilingSatsPerHour,
        expiresAt: req.expiresAt,
        description: req.description,
        usdPerBsv: await cachedUsdPerBsv().catch(() => undefined),
      };
      // A blocked site gets no sheet (second line behind the gate in onRuntimeMessage).
      if (await siteBlocked(key)) return reply({ success: false, error: siteBlockedError().message });
      // Too many sheets already waiting for this site (services/promptQueue.ts): refused, no sheet. No await between
      // this count and the sheet's add just below.
      const full = sheetRoomError(key);
      if (full) return reply({ success: false, error: full.message });
      const answer = await new Promise<number | null | 'expired'>((resolve) => {
        const timer = setTimeout(() => {
          if (pendingStreamGrantRequests.delete(requestID)) resolve('expired');
        }, STREAM_GRANT_TIMEOUT_MS);
        pendingStreamGrantRequests.set(requestID, {
          request: prompt,
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
        });
        showPromptUi('streamGrant', requestID, call);
      });
      if (answer === 'expired') return reply({ success: false, error: promptExpiredError().message });
      if (answer === null) return reply({ success: false, error: 'Declined', ...USER_DENIED_FIELDS });
      // The user may only lower the cap, never raise it past what the site asked or the global ceiling.
      const cap = Math.max(1, Math.floor(Math.min(answer, prompt.capSatsPerHour)));
      const grant = {
        id: newGrantId(),
        originator: key,
        protocolID: req.protocolID,
        label: req.protocolID[1],
        capSatsPerHour: cap,
        expiresAt: req.expiresAt,
        createdAt: Date.now(),
        description: req.description,
        ...(req.payees ? { payees: req.payees } : {}),
        spends: [],
        totalSats: 0,
      };
      await updateStreamState((s) => ({ state: addGrant(s, grant), result: undefined }));
      reply({
        success: true,
        data: {
          grantId: grant.id,
          protocolID: grant.protocolID,
          capSatsPerHour: cap,
          expiry: Math.floor(grant.expiresAt / 1000),
        },
      });
    } catch (e) {
      reply({ success: false, error: e instanceof Error ? e.message : String(e) });
    }
  };

  /**
   * requestSpendingAuthorization with envelopes (the default, services/envelopes.ts). The site asks; the user sees
   * "Put $X in <site>'s envelope" and picks the amount. Status reports the balance. Revoke is Coin return: a site
   * may always give the user's earmark back, never take or raise it.
   */
  const handleEnvelopeAuth = async (
    action: string,
    site: string,
    params: unknown,
    reply: (r: { success: boolean; data?: unknown; error?: string; code?: string; status?: number }) => void,
    call: object,
  ): Promise<void> => {
    try {
      const store = accountContext?.envelopes;
      if (!store) return reply({ success: false, error: 'Wallet is locked' });
      const shape = (balanceSats: number) => ({
        version: SPENDING_AUTH_VERSION,
        envelope: true,
        grantId: `envelope:${site}`,
        balanceSats,
        remainingSats: balanceSats,
        active: balanceSats > 0,
      });
      if (action === SPENDING_AUTH_STATUS) {
        const env = await store.get(site);
        return reply({ success: true, data: { ...shape(env?.balanceSats ?? 0), grants: env ? [shape(env.balanceSats)] : [] } });
      }
      if (action === SPENDING_AUTH_REVOKE) {
        // Coin return: the revoke generation first, then the envelope, then the site's unsigned actions are aborted.
        const returned = await coinReturn(site);
        return reply({ success: true, data: { revoked: true, grantId: `envelope:${site}`, returnedSats: returned } });
      }
      if (action !== SPENDING_AUTH_REQUEST) return reply({ success: false, error: 'Unknown call' });
      const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
      const description = typeof p.description === 'string' ? p.description.trim().slice(0, 140) || undefined : undefined;
      const pid = p.protocolID;
      const protocolName = Array.isArray(pid) && typeof pid[1] === 'string' ? pid[1].slice(0, 60) : '';
      const usdPerBsv = await cachedUsdPerBsv().catch(() => undefined);
      const env = await store.get(site);
      const requestID = `envelope-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const prompt: StreamGrantPrompt = {
        requestID,
        originator: site,
        protocolName,
        // The sheet's default fill; the user picks the amount (presets), the site does not set it.
        capSatsPerHour: usdPerBsv ? allowanceSats(DEFAULT_ENVELOPE_USD, usdPerBsv) : 0,
        ceilingSatsPerHour: 0,
        expiresAt: 0,
        description,
        usdPerBsv,
        envelope: { balanceSats: env?.balanceSats ?? 0 },
      };
      // A blocked site gets no sheet (second line behind the gate in onRuntimeMessage).
      if (await siteBlocked(site)) return reply({ success: false, error: siteBlockedError().message });
      // Too many sheets already waiting for this site (services/promptQueue.ts): refused, no sheet. No await between
      // this count and the sheet's add just below.
      const full = sheetRoomError(site);
      if (full) return reply({ success: false, error: full.message });
      const answer = await new Promise<number | null | 'expired'>((resolve) => {
        const timer = setTimeout(() => {
          if (pendingStreamGrantRequests.delete(requestID)) resolve('expired');
        }, STREAM_GRANT_TIMEOUT_MS);
        pendingStreamGrantRequests.set(requestID, {
          request: prompt,
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
        });
        showPromptUi('streamGrant', requestID, call);
      });
      if (answer === 'expired') return reply({ success: false, error: promptExpiredError().message });
      if (answer === null) return reply({ success: false, error: 'Declined', ...USER_DENIED_FIELDS });
      const balance = await store.fill(site, Math.floor(answer));
      reply({ success: true, data: shape(balance) });
    } catch (e) {
      reply({ success: false, error: e instanceof Error ? e.message : String(e) });
    }
  };

  /** Settings › Envelopes and a connected app's Coin return (extension pages only, never a site). */
  const handleEnvelopesInternal = async (
    message: { action: string } & Record<string, unknown>,
    sendResponse: CallbackResponse,
  ): Promise<void> => {
    const reply = (r: { success: boolean; data?: unknown; error?: string }) => sendResponse({ type: message.action, ...r });
    try {
      const store = accountContext?.envelopes;
      if (!store) return reply({ success: false, error: 'Wallet is locked' });
      switch (message.action) {
        case 'ENVELOPES_LIST':
          return reply({
            success: true,
            data: { envelopes: await store.list(), usdPerBsv: await cachedUsdPerBsv().catch(() => undefined) },
          });
        case 'ENVELOPE_COIN_RETURN': {
          const site = normalizeOriginator(String(message.originator ?? ''));
          // Coin return: the revoke generation first, then the envelope, then the site's unsigned actions are aborted.
          return reply({ success: true, data: { returnedSats: await coinReturn(site) } });
        }
        default:
          return reply({ success: false, error: 'Unknown call' });
      }
    } catch (e) {
      reply({ success: false, error: e instanceof Error ? e.message : String(e) });
    }
  };

  /** The grant sheet's answer and the Streaming permissions screen (extension pages only). */
  const handleStreamGrantInternal = async (
    message: { action: string } & Record<string, unknown>,
    sendResponse: CallbackResponse,
  ): Promise<void> => {
    const reply = (r: { success: boolean; data?: unknown; error?: string }) => sendResponse({ type: message.action, ...r });
    const now = Date.now();
    try {
      switch (message.action) {
        case 'STREAM_GRANT_RESPONSE': {
          const requestID = String(message.requestID ?? '');
          const pending = pendingStreamGrantRequests.get(requestID);
          pendingStreamGrantRequests.delete(requestID);
          const cap = message.capSatsPerHour;
          // A pairing that ended while the sheet was open gets nothing, as on the other four sheets.
          const allowed = !!pending && pairedGrantAllowed(pending.request.originator);
          pending?.resolve(allowed && typeof cap === 'number' && Number.isFinite(cap) && cap >= 1 ? cap : null);
          return reply({ success: !!pending });
        }
        case 'STREAM_GRANTS_LIST': {
          const state = await readStreamState();
          return reply({
            success: true,
            data: {
              paused: state.paused,
              ceilingSatsPerHour: state.ceilingSatsPerHour,
              usdPerBsv: await cachedUsdPerBsv().catch(() => undefined),
              grants: state.grants.map((g) => ({
                ...publicGrant(g, state, now),
                originator: g.originator,
                description: g.description,
                createdAt: g.createdAt,
                revoked: !!g.revokedAt,
                expired: g.expiresAt <= now,
                totalSats: g.totalSats,
                spentLastHourSats: spentLastHour(g, now),
              })),
            },
          });
        }
        case 'STREAM_GRANTS_REVOKE': {
          const id = String(message.grantId ?? '');
          const ok = await updateStreamState((s) => {
            const next = revokeGrant(s, id, now);
            return { state: next, result: !!next };
          });
          return reply({ success: ok });
        }
        case 'STREAM_GRANTS_SETTINGS': {
          await updateStreamState((s) => ({
            state: {
              ...s,
              paused: typeof message.paused === 'boolean' ? message.paused : s.paused,
              ceilingSatsPerHour:
                typeof message.ceilingSatsPerHour === 'number' && message.ceilingSatsPerHour >= 0
                  ? Math.floor(message.ceilingSatsPerHour)
                  : s.ceilingSatsPerHour,
            },
            result: undefined,
          }));
          return reply({ success: true });
        }
        default:
          return reply({ success: false, error: 'Unknown call' });
      }
    } catch (e) {
      reply({ success: false, error: e instanceof Error ? e.message : String(e) });
    }
  };

  /** What the sheet needs for the allowance line: the price, and whether the site already has an allowance. */
  const getBundleAllowance = async (originator: string) => {
    const usdPerBsv = await cachedUsdPerBsv();
    // No site allowance, cap or threshold is ever reported to a sheet (owner, 25 Oct 2026: "I have no spending
    // caps"): the sheet shows the payment and nothing about it being "over" anything.
    const existingSats: number | undefined = undefined;
    let envelope: { offer: boolean; balanceSats?: number; presetsUsd: readonly number[] } | undefined;
    if (ENVELOPES_ENABLED && !ALLOWANCES_ENABLED && originator) {
      const site = normalizeOriginator(originator);
      const env = await accountContext?.envelopes.get(site).catch(() => undefined);
      envelope = {
        // A pay sheet offers the envelope for a micropayments site, or to top up one the site already has.
        offer: !!env || isMicropaymentSite(site),
        balanceSats: env?.balanceSats,
        presetsUsd: ENVELOPE_PRESETS_USD,
      };
    }
    return { usdPerBsv, existingSats, defaultUsd: DEFAULT_ALLOWANCE_USD, allowances: ALLOWANCES_ENABLED, envelope };
  };

  /**
   * The answer to one sheet. Each request is still granted or denied through the manager, exactly as the
   * one-prompt-per-permission flow did. A ticked allowance is stored as the site's monthly spending grant
   * (the same record a manifest's grouped grant writes), so later payments under it need no sheet.
   */
  const processBundlePermissionResponse = (
    response: {
      bundleID: string;
      decisions: Record<string, boolean>;
      allowanceUsd?: number;
      /** Optional: the most one payment may take without asking (default: a quarter of the month). */
      allowancePerPaymentUsd?: number;
      /** Optional: the only output locking scripts (hex) the allowance pays without asking. */
      allowancePayees?: string[];
      /** "Put $X in <site>'s envelope" / "Top up the envelope", ticked on a pay sheet (services/envelopes.ts). */
      envelopeUsd?: number;
      remember?: boolean;
      trustSite?: boolean;
      /** "Block this site": decline everything, revoke its grants, refuse its later requests. */
      block?: boolean;
      /** sheetHash of the lines on screen when the user tapped. A mismatch grants nothing. */
      seenHash?: string;
      /** The requestIDs on screen when the user tapped: lines that joined after them get their own sheet. */
      seenIDs?: string[];
      /** Requests whose line needs the person's own tick, and got it (services/outsiderWarning.ts byHand). */
      byHand?: string[];
      /** The person tapped Allow (not "Not now"): an unticked line on it is a choice, kept for the identity line. */
      approved?: boolean;
      /** Not now, on a card whose every line started unticked and still was (services/leftUnticked.ts). */
      leftUnticked?: boolean;
    },
    sendResponse: CallbackResponse,
  ) => {
    const bundle = permissionBundler.get(response.bundleID);
    // Envelopes by default: no sheet sets a monthly allowance (services/allowanceFlag.ts).
    if (!ALLOWANCES_ENABLED) response = { ...response, allowanceUsd: 0, allowancePerPaymentUsd: 0, allowancePayees: undefined };
    if (response.block && bundle) {
      // Nothing on a blocked sheet is granted or stored, whatever the decisions say.
      const none = Object.fromEntries(bundle.items.map((i) => [i.requestID, false]));
      response = { ...response, decisions: none, allowanceUsd: 0, envelopeUsd: 0, trustSite: false, remember: false };
    }
    // A mint sheet answers this one mint: never a monthly allowance or "don't ask again" (services/pinnedMint.ts).
    if (mintBundles.delete(response.bundleID)) {
      response = {
        ...response,
        allowanceUsd: 0,
        allowancePerPaymentUsd: 0,
        allowancePayees: undefined,
        envelopeUsd: 0,
        trustSite: false,
      };
    }
    // A Seal sheet answers this one seal: nothing remembered, no allowance, envelope or trust (services/sealPass.ts).
    if (bundle?.items.some((i) => isSealRequestId(i.requestID))) {
      response = {
        ...response,
        allowanceUsd: 0,
        allowancePerPaymentUsd: 0,
        allowancePayees: undefined,
        envelopeUsd: 0,
        trustSite: false,
        remember: false,
      };
    }
    // Bound to exactly what was on screen: a missing or different hash grants nothing (permissionBundle.ts).
    const seenIDs =
      Array.isArray(response.seenIDs) && response.seenIDs.every((id) => typeof id === 'string')
        ? response.seenIDs
        : undefined;
    const resolved = permissionBundler.resolve(
      response.bundleID,
      response.decisions ?? {},
      response.seenHash ?? '',
      seenIDs,
    );
    // A payment's Allow pays only the outputs its sheet listed: the list must still be its own action's (0xrard,
    // services/spendRecipients.ts). If not, nothing on the sheet is granted and it says the request changed.
    const mismatch = !!resolved?.granted.some((r) => !spendApprovalMatches(r as BundleRequest));
    if (mismatch && bundle) console.warn(`[bwx-req] payment list no longer its own action host=${siteHost(bundle.originator)}`);
    const result =
      resolved && mismatch
        ? { ...resolved, granted: [], denied: [...resolved.denied, ...resolved.granted], stale: true }
        : resolved;
    // Duplicate sign-in prompt (owner, 26 Oct 2026: Approve did nothing, the same sheet came back, the second Approve
    // worked; bChatX saw one challenge + one verify). Trace each answer: which bundle, whether it still existed, stale
    // hash, and whether each granted request still had a waiting caller. Host + counts only, nothing secret.
    console.log(
      `[bwx-req] answer bundle=${response.bundleID} host=${bundle ? siteHost(bundle.originator) : '-'} found=${!!bundle} ` +
        `resolved=${!!result} stale=${!!result?.stale} granted=${result?.granted.length ?? 0} denied=${result?.denied.length ?? 0} ` +
        `waiting=${result ? result.granted.filter((r) => pendingPermissionRequests.has(r.requestID)).length : 0}`,
    );
    if (!bundle || !result) {
      sendResponse({ type: 'BUNDLE_PERMISSION_RESPONSE', success: false, error: 'Request expired' });
      return true;
    }
    // Set now, before the denied requests settle: their callers' clean-up would otherwise close the window
    // before the sheet can say why nothing was allowed.
    if (result.stale) holdPopupOpenUntil = Date.now() + STALE_NOTICE_MS;
    if (result.granted.length > 0 && !pairedGrantAllowed(bundle.originator)) {
      for (const r of [...result.granted, ...result.denied]) {
        const pending = pendingPermissionRequests.get(r.requestID);
        pendingPermissionRequests.delete(r.requestID);
        const err = pairingEndedError();
        if (isReconnectRequestId(r.requestID) || isSealRequestId(r.requestID)) console.warn(`[bwx-req] refused ${r.requestID}: ${err.message}`);
        else refuseRequest(r, err).catch(() => undefined);
        pending?.reject(err);
      }
      sendResponse({ type: 'BUNDLE_PERMISSION_RESPONSE', success: false, error: 'This pairing has ended' });
      closeDappPopupIfNoUi();
      return true;
    }
    const handIDs = (Array.isArray(response.byHand) ? response.byHand : []).filter((id) =>
      result.granted.some((r) => r.requestID === id),
    );
    const remember = response.remember !== false;
    // Not remembered: the grants last this visit (an hour), then the site asks again.
    // Remembered: GRANT_DEFAULT_DAYS (services/grantExpiry.ts), not for ever (audit 24 Oct B1).
    const expiry = remember ? withDefaultExpiry(0) : Math.floor(Date.now() / 1000) + 3600;
    const wallet = accountContext?.wallet;

    if (response.block) {
      // Its queued requests are refused now, before their own sheet opens.
      denyPendingPromptsFor(bundle.originator);
      noLongerConnected(bundle.originator);
    }
    const blockSite = async () => {
      if (!response.block || !accountContext?.permissionStore) return;
      // Block ends everything Revoke All ends, the open envelope and streaming grants included (b-Aware 961). The
      // revoke generation and the block itself come FIRST, then the grants, then the site's unsigned actions are
      // aborted (CTO audit, 16 Dec 2026: processPermissionsRevokeAll with block). A step that fails is logged.
      await processPermissionsRevokeAll({ originator: bundle.originator, block: true }, (r) => {
        if (!r.success) console.error('[background] block site: revoke all incomplete:', r.error);
      });
    };

    // Set when the requests start being settled. A failure before that refused everything (below); a failure after it
    // must never tell the user "ask the site to try again": a payment in this bundle may already have gone (N2).
    let settling = false;
    const work = (async () => {
      await blockSite().catch((error) => console.error('[background] block site failed:', error));
      const usd = Number(response.allowanceUsd ?? 0);
      // Only a sheet about money may set one; a plain sign-in never does (permissionBundle.ts offersAllowance).
      if (usd > 0 && allowanceGranted(bundle, result.granted) && accountContext?.permissionStore) {
        const usdPerBsv = await cachedUsdPerBsv();
        const sats = allowanceSats(usd, usdPerBsv);
        if (sats > 0) {
          const perUsd = Number(response.allowancePerPaymentUsd ?? 0);
          const perPaymentSats = perUsd > 0 ? Math.min(sats, allowanceSats(perUsd, usdPerBsv)) : undefined;
          const payees = parsePayees(response.allowancePayees);
          await accountContext.permissionStore.putGrant({
            key: { type: 'spending', originator: normalizeOriginator(bundle.originator) },
            expiry,
            grantedAt: Date.now(),
            authorizedAmount: sats,
            reason: `Up to $${usd} a month without asking`,
            // Per-payment cap and payee list (services/allowanceGuard.ts, audit 24 Oct B2).
            ...(perPaymentSats !== undefined ? { perPaymentSats } : {}),
            ...(payees ? { payees } : {}),
          } as Parameters<typeof accountContext.permissionStore.putGrant>[0]);
        }
      }
      // The envelope: only on a sheet carrying a payment the user approved. The money stays in the wallet; this is
      // an earmark the site may spend from without a sheet, released by Coin return (services/envelopes.ts).
      const envUsd = Number(response.envelopeUsd ?? 0);
      const paid = result.granted.some((r) => (r as BundleRequest).type === 'spending');
      if (
        ENVELOPES_ENABLED &&
        !ALLOWANCES_ENABLED &&
        envUsd > 0 &&
        Number.isFinite(envUsd) &&
        paid &&
        accountContext?.envelopes
      ) {
        const sats = allowanceSats(envUsd, await cachedUsdPerBsv());
        // Keyed exactly as guardEnvelopes spends it: the site's own originator, port kept (the bundle's is the
        // host-only permission key, so "shop.com:8443" would otherwise fill "shop.com"'s envelope; b-Aware row 58).
        const spendReq = result.granted.find((r) => (r as BundleRequest).type === 'spending') as BundleRequest;
        const site = normalizeOriginator(spendReq.displayOriginator ?? bundle.originator);
        // A fill that fails (review F3, 13 Nov 2026) leaves the approved payment on its normal path: it is granted
        // once, below, and only the earmark is missing, so the site's next payment asks again.
        if (sats > 0)
          await accountContext.envelopes
            .fill(site, sats)
            .catch((error) => console.error('[background] envelope fill failed; the approved payment goes on:', error));
      }
      // "Don't ask again": routine requests from this site are granted without a sheet from now on.
      if (
        response.trustSite &&
        remember &&
        result.granted.length > 0 &&
        sheetCanTrust(bundle) &&
        accountContext?.permissionStore
      ) {
        await accountContext.permissionStore.putGrant({
          key: { type: 'basket', originator: normalizeOriginator(bundle.originator), basket: TRUST_SITE_BASKET },
          expiry,
          grantedAt: Date.now(),
          reason: 'Sign-in and signing without asking',
          // Only the baskets on this sheet; any other basket asks again.
          baskets: trustedBasketsFrom(result.granted as (BundledRequest & BundleRequest)[]),
        } as Parameters<typeof accountContext.permissionStore.putGrant>[0]);
      }
      settling = true;
      if (result.granted.length && !response.block)
        void connectedSites
          .allowed(bundle.originator)
          .catch(() => undefined)
          .then(() => pushSiteTheme());
      // Allow with a line unticked, or Not now to a card that came back for one: kept, so the site's next page load
      // doesn't bring it straight back (services/leftUnticked.ts). Any other Not now keeps nothing.
      void leftOut.answered(
        bundle.originator,
        { approved: response.approved, leftUnticked: response.leftUnticked, block: response.block, stale: result.stale },
        result.denied as BundleRequest[],
        result.granted as BundleRequest[],
      );
      // Lines that count only when the person ticked them themselves (services/outsiderWarning.ts).
      await byHand(handIDs, async () => {
      await Promise.all([
        ...result.granted.map(async (r) => {
          const pending = pendingPermissionRequests.get(r.requestID);
          pendingPermissionRequests.delete(r.requestID);
          if (!pending) return;
          // A balance line carries the sheet's Remember choice: its grant expires as the other lines' grants do.
          // (askBalanceRead's resolve takes that expiry; every other line's resolve ignores arguments.)
          if (
            isBalanceReadRequestId(r.requestID) ||
            isCollectiblesReadRequestId(r.requestID) ||
            isCollectibleProofRequestId(r.requestID) ||
            isMailReadRequestId(r.requestID) ||
            isContactsReadRequestId(r.requestID) ||
            isCallSessionRequestId(r.requestID)
          )
            return (pending.resolve as (e?: number) => void)(expiry);
          if (isReconnectRequestId(r.requestID) || isSealRequestId(r.requestID)) return pending.resolve();
          try {
            if (!wallet) throw new Error('Wallet is locked');
            // A sign-in-token signature (services/sharedKeySigning.ts): this one signature only, stored already
            // expired, so the next token asks again (oneUseGrant, as the Seal sheet does; b-Aware 13 Nov 2026).
            await wallet.grantPermission(
              isOneUseRequestID(r.requestID) ? oneUseGrant(r.requestID) : { requestID: r.requestID, expiry },
            );
            // Shared with a new site and remembered: its later identity requests ask as before (siteIdentity.ts).
            if ((r as BundleRequest).newSiteIdentity && remember)
              noteIdentityChoice(r.originator ?? bundle.originator, 'shared');
            pending.resolve();
          } catch (error) {
            pending.reject(error instanceof Error ? error : new Error(String(error)));
          }
        }),
        ...result.denied.map(async (r) => {
          const pending = pendingPermissionRequests.get(r.requestID);
          pendingPermissionRequests.delete(r.requestID);
          if (!pending) return;
          if (isReconnectRequestId(r.requestID)) return pending.reject(new Error('Permission denied by user'));
          // Refused because the sheet changed under the tap (not the person's No): ERR_PROMPT_STALE.
          if (isSealRequestId(r.requestID)) return pending.reject(result.stale ? promptStaleError() : userDeniedError());
          if (result.stale) {
            const err = promptStaleError();
            await refuseRequest(r, err).catch(() => undefined);
            return pending.reject(err);
          }
          // A blocked sheet is handled by the block itself; a plain No to a basket read stands for the session, and
          // to a one-signature request for 10 minutes.
          if (!response.block) {
            // Left unticked on an Allow: noted above, and it may be asked for again after a tap.
            if (response.approved !== true && response.leftUnticked !== true) noteBasketDenial(r as BundleRequest);
            noteOnceDenial(r as BundleRequest);
            // The identity line unticked on an Allow: kept, so the site's later identity requests get the same
            // denial without a sheet until Revoke all clears it. "Not now" keeps nothing (services/siteIdentity.ts).
            if ((r as BundleRequest).newSiteIdentity && response.approved === true && remember)
              noteIdentityChoice(r.originator ?? bundle.originator, 'declined');
          }
          try {
            await wallet?.denyPermission(r.requestID);
          } catch (error) {
            // The manager no longer holds it ("Request ID not found."): nothing left to deny. Never fail the whole
            // answer for it once grants in this bundle have gone through (review N2).
            console.warn('[background] denyPermission failed:', r.requestID, error);
          } finally {
            pending.reject(userDeniedError());
          }
        }),
      ]);
      });
    })();

    let workFailed = false;
    const BUNDLE_UNFINISHED =
      'Something went wrong finishing this approval. Any request it could not finish was refused; ask the site to try again.';
    work
      .catch((error) => {
        console.error('[background] bundle response failed:', error);
        if (settling) return; // grants may have gone through: the sheet is not told to retry (N2)
        workFailed = true;
        // Every waiting request gets an outcome (review F3, N1): any this answer did not settle is refused, both the
        // background's caller and the permissions manager's own request (as failUnshownPrompt does), so the site's call
        // rejects instead of hanging, and a later identical request can't piggyback on a hung one. Nothing is granted.
        const err = new Error(BUNDLE_UNFINISHED);
        rejectStillPending(
          [...result.granted, ...result.denied].map((r) => r.requestID),
          pendingPermissionRequests,
          err,
          (id) => {
            if (!isReconnectRequestId(id) && !isSealRequestId(id))
              rejectManagerRequest(wallet, id, err).catch(() => undefined);
          },
        );
      })
      .finally(() => {
        sendResponse(
          result.stale
            ? {
                type: 'BUNDLE_PERMISSION_RESPONSE',
                success: false,
                error: 'This request changed while you were answering, so nothing was allowed. Ask the site to try again.',
              }
            : workFailed
              ? {
                  type: 'BUNDLE_PERMISSION_RESPONSE',
                  success: false,
                  error: BUNDLE_UNFINISHED,
                }
              : { type: 'BUNDLE_PERMISSION_RESPONSE', success: true },
        );
        // A stale answer keeps the window open (holdPopupOpenUntil, set above) so the sheet can show why; it closes itself.
        if (!result.stale) closeDappPopupIfNoUi();
      });
    return true;
  };

  /** Envelopes by default: a connect sheet never stores a monthly allowance, whatever it sent (allowanceFlag.ts). */
  const withoutGroupedAllowance = (granted: Partial<GroupedPermissions>): Partial<GroupedPermissions> => {
    if (ALLOWANCES_ENABLED || !granted.spendingAuthorization) return granted;
    const { spendingAuthorization: _drop, ...rest } = granted;
    void _drop;
    return rest;
  };

  const processGroupedPermissionResponse = (response: {
    requestID: string;
    granted: Partial<GroupedPermissions> | null;
    expiry?: number;
  }) => {
    const pending = pendingGroupedPermissionRequests.get(response.requestID);
    if (!pending) {
      console.warn('No pending grouped permission request found for:', response.requestID);
      return;
    }

    pendingGroupedPermissionRequests.delete(response.requestID);

    if (response.granted && !pairedGrantAllowed(pending.request.originator)) {
      const err = pairingEndedError();
      refuseRequest(pending.request, err).catch(() => undefined);
      pending.reject(err);
      closeDappPopupIfNoUi();
      return true;
    }

    if (response.granted) {
      accountContext?.wallet
        .grantGroupedPermission({
          requestID: response.requestID,
          // Reserved wallet-internal protocols are never granted to a site, whatever the sheet sent (audit C1).
          granted: withoutGroupedAllowance(
            response.granted.protocolPermissions
              ? {
                  ...response.granted,
                  protocolPermissions: withoutReservedLabels(
                    withoutReservedProtocols(response.granted.protocolPermissions),
                  ),
                }
              : response.granted,
          ),
          expiry: withDefaultExpiry(response.expiry),
        })
        .then(() => {
          pending.resolve();
        })
        .catch((error) => {
          pending.reject(error);
        });
    } else {
      accountContext?.wallet
        .denyGroupedPermission(response.requestID)
        .then(() => {
          pending.reject(userDeniedError());
        })
        .catch((error) => {
          pending.reject(error);
        });
    }

    closeDappPopupIfNoUi();
    return true;
  };

  const processCounterpartyPermissionResponse = (response: {
    requestID: string;
    granted: Partial<CounterpartyPermissions> | null;
    expiry?: number;
  }) => {
    const pending = pendingCounterpartyPermissionRequests.get(response.requestID);
    if (!pending) {
      console.warn('No pending counterparty permission request found for:', response.requestID);
      return;
    }

    pendingCounterpartyPermissionRequests.delete(response.requestID);

    if (response.granted && !pairedGrantAllowed(pending.request.originator)) {
      const err = pairingEndedError();
      refuseRequest(pending.request, err).catch(() => undefined);
      pending.reject(err);
      closeDappPopupIfNoUi();
      return true;
    }

    if (response.granted) {
      accountContext?.wallet
        .grantCounterpartyPermission({
          requestID: response.requestID,
          granted: response.granted,
          expiry: withDefaultExpiry(response.expiry),
        })
        .then(() => {
          pending.resolve();
        })
        .catch((error) => {
          pending.reject(error);
        });
    } else {
      accountContext?.wallet
        .denyCounterpartyPermission(response.requestID)
        .then(() => {
          pending.reject(userDeniedError());
        })
        .catch((error) => {
          pending.reject(error);
        });
    }

    closeDappPopupIfNoUi();
    return true;
  };

  // YOURS-SPECIFIC HANDLERS ********************************

  const processGetBalanceRequest = async (sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
    } catch (err) {
      sendResponse({
        type: YoursEventName.GET_BALANCE,
        success: false,
        error: err instanceof Error ? err.message : 'Wallet not available',
      });
      return;
    }
    if (!accountContext) {
      sendResponse({
        type: YoursEventName.GET_BALANCE,
        success: false,
        error: 'Wallet not initialized',
      });
      return;
    }
    // Received-but-not-yet-swept deposits count too, and money still arriving, each once (services/depositBalance.ts).
    // `data` stays the total (sites read it); `pending` is the part not yet in a block, for the card; `account` is whose
    // balance it is, so a read that answers after an account switch never lands on the other card (liveBus.ts).
    const forAccount = currentAccountId();
    accountContext
      .balanceSplit()
      .then(({ total, pending }) => {
        sendResponse({
          type: YoursEventName.GET_BALANCE,
          success: true,
          data: total,
          pending,
          ...(forAccount ? { account: forAccount } : {}),
        });
      })
      .catch((error) => {
        sendResponse({
          type: YoursEventName.GET_BALANCE,
          success: false,
          error: error instanceof Error ? error.message : JSON.stringify(error),
        });
      });
  };

  const processGetPubKeysRequest = (sendResponse: CallbackResponse) => {
    try {
      chromeStorageService.getAndSetStorage().then(() => {
        const { account } = chromeStorageService.getCurrentAccountObject();
        if (!account) throw Error('No account found!');
        sendResponse({
          type: YoursEventName.GET_PUB_KEYS,
          success: true,
          data: account.pubKeys,
        });
      });
    } catch (error) {
      sendResponse({
        type: YoursEventName.GET_PUB_KEYS,
        success: false,
        error: JSON.stringify(error),
      });
    }
  };

  const processGetLegacyAddressesRequest = (sendResponse: CallbackResponse) => {
    try {
      chromeStorageService.getAndSetStorage().then(() => {
        const { account } = chromeStorageService.getCurrentAccountObject();
        if (!account) throw Error('No account found!');
        sendResponse({
          type: YoursEventName.GET_LEGACY_ADDRESSES,
          success: true,
          data: account.addresses,
        });
      });
    } catch (error) {
      sendResponse({
        type: YoursEventName.GET_LEGACY_ADDRESSES,
        success: false,
        error: JSON.stringify(error),
      });
    }
  };

  const processGetReceiveAddressRequest = async (sendResponse: CallbackResponse) => {
    try {
      await ensureWallet(true);
    } catch (err) {
      sendResponse({
        type: YoursEventName.GET_RECEIVE_ADDRESS,
        success: false,
        error: err instanceof Error ? err.message : 'Wallet not available',
      });
      return;
    }
    try {
      if (!accountContext) {
        sendResponse({
          type: YoursEventName.GET_RECEIVE_ADDRESS,
          success: false,
          error: 'Wallet not initialized',
        });
        return;
      }
      // Prefer the user's selected primaryAddress from storage; fall back to index 0.
      const { account } = chromeStorageService.getCurrentAccountObject();
      // Only hand out an address whose payments the wallet can credit (one the address manager derives); a stored
      // primaryAddress it can't derive would collect money the wallet never adds (owner, 11 Oct 2026, $vexvoid).
      const am = accountContext.syncContext.addressManager;
      const stored = account?.primaryAddress;
      const address = stored && am.getDerivation(stored) ? stored : am.getPrimaryAddress();
      sendResponse({
        type: YoursEventName.GET_RECEIVE_ADDRESS,
        success: true,
        data: address,
      });
    } catch (error) {
      sendResponse({
        type: YoursEventName.GET_RECEIVE_ADDRESS,
        success: false,
        error: error instanceof Error ? error.message : JSON.stringify(error),
      });
    }
  };

  const processGetSocialProfileRequest = (sendResponse: CallbackResponse) => {
    try {
      chromeStorageService.getAndSetStorage().then(() => {
        const { account } = chromeStorageService.getCurrentAccountObject();
        if (!account) throw Error('No account found!');
        const displayName = account.settings?.socialProfile?.displayName ?? 'Anonymous';
        const avatar = account.settings?.socialProfile?.avatar ?? HOSTED_YOURS_IMAGE;
        sendResponse({
          type: YoursEventName.GET_SOCIAL_PROFILE,
          success: true,
          data: { displayName, avatar },
        });
      });
    } catch (error) {
      sendResponse({
        type: YoursEventName.GET_SOCIAL_PROFILE,
        success: false,
        error: JSON.stringify(error),
      });
    }
  };

  // MASTER BACKUP/RESTORE HANDLERS ********************************

  const processMasterBackup = async (passwordKey: string | undefined, sendResponse: CallbackResponse) => {
    const broadcastProgress = (event: {
      message: string;
      stage?: string;
      accountName?: string;
      accountIndex?: number;
      totalAccounts?: number;
    }) => {
      console.log('[MasterBackup]', event.message);
      chrome.runtime
        .sendMessage({
          action: 'MASTER_BACKUP_PROGRESS',
          data: event,
        })
        .catch(() => {
          // Popup may not be listening — that's fine
        });
    };

    /** Awaitable close — dropWalletContext is fire-and-forget and races IDB. */
    const closeLiveWallet = async (reason: string) => {
      const ctx = accountContext;
      accountContext = null;
      releaseSpendRuns();
      if (!ctx) return;
      console.log(`[MasterBackup] closing live wallet (${reason})`);
      // The USB backup reader shares the database the export is about to walk.
      await closeUsbBackupReader();
      try {
        await ctx.close();
      } catch (err) {
        console.error(`[MasterBackup] close after ${reason}:`, err);
      }
    };

    const restoreOriginalAccount = async () => {
      masterBackupInFlight = false;
      try {
        await chromeStorageService.getAndSetStorage();
        // Full init so the user lands back on a normal live wallet.
        await initializeWallet();
      } catch (err) {
        console.error('[MasterBackup] failed to restore original account:', err);
      } finally {
        masterBackupGate.end();
      }
    };

    try {
      // Extension-internal: fail closed if locked (no unlock popup).
      try {
        await ensureWallet(true);
      } catch (err) {
        sendResponse({
          type: 'MASTER_BACKUP',
          success: false,
          error: err instanceof Error ? err.message : 'Wallet not available',
        });
        return;
      }

      if (!accountContext) {
        sendResponse({
          type: 'MASTER_BACKUP',
          success: false,
          error: 'Wallet not initialized',
        });
        return;
      }

      const chain = 'main' as const;

      // Same order as Settings backup overlay (getAllAccounts).
      const accountsList = chromeStorageService
        .getAllAccounts()
        .map((acct) => {
          const withAddress = acct as Account & { address?: string };
          const identityAddress = withAddress.address || acct.addresses?.identityAddress || '';
          return {
            identityKey: acct.pubKeys?.identityPubKey || '',
            identityAddress,
            name: acct.name || identityAddress.slice(0, 8),
          };
        })
        .filter((a) => a.identityKey && a.identityAddress);

      if (accountsList.length === 0) {
        sendResponse({ type: 'MASTER_BACKUP', success: false, error: 'No accounts found to back up' });
        return;
      }

      // Never close the wallet under a running switch to this device's store (see storageSwitch).
      if (storageSwitch) {
        console.log('[MasterBackup] waiting for the storage switch to finish');
        await storageSwitch;
      }
      // From here until restoreOriginalAccount: no wallet may come up.
      masterBackupInFlight = true;
      masterBackupGate.begin();
      // Release the live wallet so per-account opens own the IDB connection.
      await closeLiveWallet('before-master-backup');

      const blob = await WalletBackupService.exportAllAccounts(
        chromeStorageService,
        chain,
        accountsList,
        async (acct) => {
          // Do NOT use chromeStorageService.switchAccount — that emits SWITCH_ACCOUNT
          // and would race a full initializeWallet while we hold a backup session.
          // And never save the account as selected: an app that restarts mid-backup would stay on it. A copy of the
          // storage service that only READS as this account opens its store instead (ChromeStorageService viewAs).
          const opened = await openAccountStorageForBackup(new ChromeStorageService(acct.identityAddress));
          // wallet-browser vs wallet-toolbox-client WalletStorageManager types differ at compile time only.
          return {
            storage: opened.storage as unknown as import('@bsv/wallet-toolbox-client').WalletStorageManager,
            close: opened.close,
          };
        },
        passwordKey,
        broadcastProgress,
      );

      // Convert blob to base64 for message passing
      const arrayBuffer = await blob.arrayBuffer();
      const bytes = new Uint8Array(arrayBuffer);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const base64Data = btoa(binary);

      await restoreOriginalAccount();

      sendResponse({
        type: 'MASTER_BACKUP',
        success: true,
        data: base64Data,
      });
    } catch (error) {
      console.error('[MasterBackup] Error:', error);
      broadcastProgress({
        stage: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
      await restoreOriginalAccount();
      sendResponse({
        type: 'MASTER_BACKUP',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** Decode a base64 string to Uint8Array. Returns the narrow `ArrayBuffer`-backed
   *  variant (not `ArrayBufferLike`) so the result is assignable to fflate's
   *  `Unzipped` type when fed into `FileRestoreReader` downstream. */
  const fromBase64 = (b64: string): Uint8Array<ArrayBuffer> => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  };

  /**
   * Process a master restore request.
   *
   * The popup decompresses the ZIP (where Web Workers are available) and sends
   * only the extracted entries the background needs. The background never
   * touches the raw ZIP — no sync decompression in the service worker.
   */
  /** Stream restore stages to whichever page started the restore. Best effort. */
  const restoreProgress = (message: string, stage: 'importing' | 'complete' = 'importing') => {
    chrome.runtime.sendMessage({ action: 'MASTER_RESTORE_PROGRESS', data: { message, stage } }).catch(() => {});
  };
  restoreProgressFn = (message) => restoreProgress(message);

  const processMasterRestore = async (
    message: {
      legacy: boolean;
      /** PBKDF2(password, backup salt), hex. Derived on the page so the password never rides the runtime fan-out. */
      passwordKey: string;
      chromeStorageData: string;
      manifestData?: string;
      settingsData?: string;
      chunksData?: Record<string, string>;
      /** USB restore only: turn USB unlock back on before the wallet initialises. */
      usbRekey?: UsbRekeyRequest;
    },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const { legacy, passwordKey, chromeStorageData } = message;

      // Decode the pre-extracted entries from the popup
      const chromeStorageBytes = fromBase64(chromeStorageData);
      const manifestBytes = message.manifestData ? fromBase64(message.manifestData) : undefined;
      const settingsBytes = message.settingsData ? fromBase64(message.settingsData) : undefined;

      // Decode chunk entries back to Uint8Arrays
      let chunks: Record<string, Uint8Array<ArrayBuffer>> | undefined;
      if (message.chunksData) {
        chunks = {};
        for (const [key, b64] of Object.entries(message.chunksData)) {
          chunks[key] = fromBase64(b64);
        }
      }

      console.log('[MasterRestore] Restoring from backup...', legacy ? '(legacy)' : '(v1/v2)');

      await chromeStorageService.getAndSetStorage();
      if (chromeStorageService.getUsbSecurity()?.enabled) {
        throw new Error('Turn off USB key security before restoring a backup');
      }
      const manifest = await WalletBackupService.restoreFromExtractedData(
        chromeStorageService,
        {
          chromeStorage: chromeStorageBytes,
          manifest: manifestBytes,
          settings: settingsBytes,
          chunks,
          isLegacy: legacy,
        },
        passwordKey,
        (event) => {
          console.log('[MasterRestore]', event.message);
          restoreProgress(event.message);
        },
        // Any handles and re-key bookkeeping from a previous enrolment on this
        // profile are meaningless for restored, password-only keys. Cleared only
        // once the restore is known to go ahead, so a refused restore leaves them.
        async () => {
          // Other accounts and other grants come in over these: what our phone app has open ends first.
          await Promise.race([callSessions.end(() => true, 'disconnected'), new Promise((go) => setTimeout(go, 3000))]);
          await chromeStorageService.remove(['usbSecurity', 'keyEpoch', 'keyRecovery', 'keyRekey']);
          await new Promise<void>((resolve) => {
            const req = indexedDB.deleteDatabase(USB_HANDLE_DB_NAME);
            req.onsuccess = req.onerror = req.onblocked = () => resolve();
          });
        },
      );

      // Refresh chrome storage service to pick up restored data (including passKey)
      await chromeStorageService.getAndSetStorage();
      console.log('[MasterRestore] Chrome storage refreshed');

      // Restored from a USB key: put USB unlock back exactly as it was, with the
      // same wrappers and recovery code. Done here, before the wallet
      // initialises, so no account writer races the re-key.
      if (message.usbRekey) {
        restoreProgress('Turning the USB security key back on…');
        const r = await usbRekey(chromeStorageService, message.usbRekey, { lockGeneration: () => lockGeneration });
        if (!r.success) {
          // The wallet is restored and usable with the password alone; the
          // user can turn the security key on again from Settings.
          console.error('[MasterRestore] USB security key could not be re-enabled:', r.error);
          restoreProgress(
            `Restored, but the USB security key could not be re-enabled (${r.error}). Turn it on from Settings.`,
          );
        }
        await chromeStorageService.getAndSetStorage();
      }

      // Keys and settings are in place and every account's data is parked for
      // import. Reply now: the wallet initialisation that follows can take
      // minutes on a large wallet, and the caller has nothing to wait for.
      sendResponse({
        type: 'MASTER_RESTORE',
        success: true,
        data: manifest,
      });

      // Initialize the wallet so it's ready when the popup opens. For v1/v2
      // this also triggers Phase 2 import of pending wallet data. If the
      // worker is stopped before this finishes, the next popup open resumes it.
      restoreProgress('Importing wallet data…');
      console.log('[MasterRestore] Initializing wallet...');
      initializeWallet()
        .then((wallet) => {
          console.log('[MasterRestore] Wallet initialized:', !!wallet);
          restoreProgress('Restore complete', 'complete');
        })
        .catch((err: Error) => {
          console.error('[MasterRestore] Wallet init after restore failed:', err);
          restoreProgress(`Wallet will finish importing on next open (${err.message})`, 'complete');
        });
    } catch (error) {
      console.error('[MasterRestore] Error:', error);
      sendResponse({
        type: 'MASTER_RESTORE',
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  // CWI (BRC-100) HANDLERS ********************************
  // All handlers are direct passthroughs - WalletPermissionsManager handles permission prompts

  // Reports the user's authentication status (wallet set up and unlocked).
  // Per BRC-100 this is user-to-wallet status, independent of the calling
  // origin — site-level trust is handled by the permissions manager.
  const checkIsAuthenticated = async (): Promise<boolean> => {
    await chromeStorageService.getAndSetStorage();
    const result = chromeStorageService.getCurrentAccountObject();
    if (!result?.account) return false;

    const currentTime = Date.now();
    const lastActiveTime = result.lastActiveTime;

    return !result.isLocked && !isSessionExpired(lastActiveTime, getInactivityLimit(), currentTime);
  };

  const processCWIIsAuthenticated = (sendResponse: CallbackResponse) => {
    checkIsAuthenticated()
      .then((isAuthenticated) => {
        sendResponse({
          type: CWIEventName.IS_AUTHENTICATED,
          success: true,
          data: { authenticated: isAuthenticated },
        });
      })
      .catch(() => {
        sendResponse({
          type: CWIEventName.IS_AUTHENTICATED,
          success: true,
          data: { authenticated: false },
        });
      });

    return true;
  };

  const processCWIWaitForAuthentication = async (
    message: { params: RequestParams; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      // With the site deadlines (preApprovalTimeout.ts): if the wallet locked after the outer check, this answers with
      // a coded error instead of waiting on an unlock window forever.
      const w = await walletForSiteRequest(message.originator);

      // The permissions manager handles the grouped-permission flow: it
      // fetches the originator's manifest.json and prompts once for any
      // declared permissions before resolving.
      const result = await w.waitForAuthentication(message.params ?? {}, message.originator);
      sendResponse({
        type: CWIEventName.WAIT_FOR_AUTHENTICATION,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.WAIT_FOR_AUTHENTICATION, error, message.originator));
    }
  };

  // Direct passthrough handlers - wallet handles permissions internally
  const processCWIListOutputs = async (
    message: { params: ListOutputsArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      // BRC-147: a site reading the ordinals basket gets its NFTs behind the collectibles grant
      // (services/ordinalsBasketRead.ts). The basket stays reserved in the permissions manager (reservedBaskets.ts).
      const origin = message.originator;
      if (origin && origin !== ADMIN_ORIGINATOR && isOrdinalsBasketRead(message.params?.basket)) {
        const r = await runOrdinalsBasketRead(origin, message.params, ordinalsBasketDeps(), APP_NAME, ordinalsBasketMemory);
        sendResponse(
          r.success
            ? { type: CWIEventName.LIST_OUTPUTS, success: true, data: r.data }
            : { type: CWIEventName.LIST_OUTPUTS, success: false, error: r.error, code: r.code },
        );
        reconnectSeen(origin);
        return;
      }
      const w = await ensureWallet();

      const result = await w.listOutputs(message.params, message.originator);
      sendResponse({
        type: CWIEventName.LIST_OUTPUTS,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.LIST_OUTPUTS, error, message.originator));
    }
    return true;
  };

  /** window.CWI.getCollectiblesSummary(): NFTs by origin only, behind the site's own read-only grant (services/collectiblesSummary.ts). */
  const processCWICollectiblesSummary = async (message: { originator?: string }, sendResponse: CallbackResponse) => {
    const origin = message.originator && message.originator !== ADMIN_ORIGINATOR ? message.originator : undefined;
    const r = await runCollectiblesSummary(origin, collectiblesSummaryDeps(), APP_NAME, collectiblesMemory);
    sendResponse({ type: COLLECTIBLES_SUMMARY_ACTION, ...r });
    if (origin) reconnectSeen(origin);
    return true;
  };

  /** window.CWI.proveCollectible(): one signed note that a collectible is held, for this site only (services/collectibleProof.ts). */
  const processCWIProveCollectible = async (
    message: { originator?: string; params?: unknown },
    sendResponse: CallbackResponse,
  ) => {
    const origin = message.originator && message.originator !== ADMIN_ORIGINATOR ? message.originator : undefined;
    const r = await runCollectibleProof(origin, message.params, collectibleProofDeps(), APP_NAME, collectibleProofMemory);
    sendResponse({ type: PROVE_COLLECTIBLE_ACTION, ...r });
    if (origin) reconnectSeen(origin);
    return true;
  };

  /** window.CWI.getMail(): bMailX reads the letters sent to this wallet (services/mailRead.ts). Its origin is Chrome's. */
  const processCWIGetMail = async (
    message: { originator?: string; params?: unknown },
    sender: chrome.runtime.MessageSender,
    sendResponse: CallbackResponse,
  ) => {
    const originator = message.originator && message.originator !== ADMIN_ORIGINATOR ? message.originator : undefined;
    const from = { originator, origin: sender.origin, topFrame: sender.frameId === 0 };
    const r = await runMailRead(from, message.params, mailReadDeps(), APP_NAME, mailReadMemory);
    sendResponse({ type: GET_MAIL_ACTION, ...r });
    if (originator && r.success) reconnectSeen(originator);
    return true;
  };

  /** window.CWI.getContacts() and saveContact(): our own apps use the address book (services/contactsRead.ts). */
  const processCWIContacts = async (
    message: { action: string; originator?: string; params?: unknown },
    sender: chrome.runtime.MessageSender,
    sendResponse: CallbackResponse,
  ) => {
    const originator = message.originator && message.originator !== ADMIN_ORIGINATOR ? message.originator : undefined;
    const from = { originator, origin: sender.origin, topFrame: sender.frameId === 0 };
    const r =
      message.action === SAVE_CONTACT_ACTION
        ? await runContactSave(from, message.params, contactSaveDeps(), APP_NAME, contactSaves, contactsMemory)
        : await runContactsRead(from, message.params, contactsReadDeps(), APP_NAME, contactsMemory);
    sendResponse({ type: message.action, ...r });
    // A saved contact says nothing about the site being connected.
    if (originator && r.success && message.action === GET_CONTACTS_ACTION) reconnectSeen(originator);
    return true;
  };

  /** window.CWI.getCallSession(): bPhoneX makes and answers calls as the person (services/callSession.ts). */
  const processCWICallSession = async (
    message: { originator?: string; params?: unknown },
    sender: chrome.runtime.MessageSender,
    sendResponse: CallbackResponse,
  ) => {
    const originator = message.originator && message.originator !== ADMIN_ORIGINATOR ? message.originator : undefined;
    const from = { originator, origin: sender.origin, topFrame: sender.frameId === 0 };
    const r = await runCallSession(from, message.params, callSessionDeps(), APP_NAME, callMemory);
    sendResponse({ type: GET_CALL_SESSION_ACTION, ...r });
    if (originator && r.success) reconnectSeen(originator);
    return true;
  };

  /** window.CWI.connectWith(): bPhoneX connects with calls and contacts on the one card (services/connectWith.ts). */
  const processCWIConnectWith = async (
    message: { originator?: string; params?: unknown },
    sender: chrome.runtime.MessageSender,
    sendResponse: CallbackResponse,
  ) => {
    const originator = message.originator && message.originator !== ADMIN_ORIGINATOR ? message.originator : undefined;
    const from = { originator, origin: sender.origin, topFrame: sender.frameId === 0 };
    /** The connect itself, by the rules of getPublicKey({ identityKey: true }), and never on two cards. */
    const identity = async (site: string, shown: () => void) => {
      const key = normalizeOriginator(site);
      const waits = identityLineWaits.get(key) ?? new Set();
      identityLineWaits.set(key, waits.add(shown));
      const granted = identityGrants.listen(key);
      try {
        const args = { identityKey: true } as const;
        const disconnected = await reconnectGate(site, CWIEventName.GET_PUBLIC_KEY, args);
        // Its line is up already, from another call: ours join that card.
        if (disconnected && reconnectAsks.isOpen(site)) shown();
        return await keyForConnect({
          disconnected,
          still: () =>
            updateReconnectState((s) => ({ result: needsReconnect(s, site, Date.now()) })).catch(() => true),
          read: async () => (await (await ensureWallet()).getPublicKey(args, site)).publicKey,
          approved: granted.happened,
          sheetOpen: () => reconnectAsks.isOpen(site),
          ask: () => reconnectAsks.ask(site, () => askReconnect(site)),
          reconnected: () =>
            updateReconnectState((s) => ({ state: noteReconnected(s, site, Date.now()), result: null })),
        });
      } finally {
        granted.stop();
        waits.delete(shown);
        if (!waits.size) identityLineWaits.delete(key);
      }
    };
    try {
      // Another page learns nothing and opens nothing.
      if (originator && from.topFrame && mayAskFor('calls', from.origin)) await walletForSiteRequest(originator);
      // The open account's own store: a leave is taken back from the account it was given for.
      const store = accountContext?.permissionStore;
      const drop = (basket: string, memory: { forget: (o: string) => void }) => async (o: string) => {
        memory.forget(normalizeOriginator(o));
        await store
          ?.deleteGrant({ type: 'basket', originator: normalizeOriginator(o), basket } as never)
          .catch(() => undefined);
      };
      const line = (extra: ConnectExtra): ConnectLine =>
        extra === 'calls'
          ? {
              deps: { ...callSessionDeps(), ask: (o) => askCallSession(o, true) },
              memory: callMemory as unknown as ConnectLine['memory'],
              drop: drop(CALL_SESSION_BASKET, callMemory),
              pressed: (account, session) => callMemory.press(originator!, account, session),
            }
          : {
              deps: { ...contactsReadDeps(), ask: (o) => askContactsRead(o, true) },
              memory: contactsMemory as unknown as ConnectLine['memory'],
              drop: drop(CONTACTS_READ_BASKET, contactsMemory),
            };
      const connected = connecting(originator);
      const r = await runConnectWith(
        from,
        message.params,
        { account: balanceAccountId, session: () => lockGeneration, identity, line },
        APP_NAME,
      );
      sendResponse({ type: CONNECT_WITH_ACTION, ...r });
      if (originator && r.success) {
        reconnectSeen(originator);
        connected();
      }
    } catch (error) {
      sendResponse(
        isUserDenied(error)
          ? { type: CONNECT_WITH_ACTION, success: false, error: CONNECT_REFUSED, ...USER_DENIED_FIELDS }
          : cwiFailure(CONNECT_WITH_ACTION, error, message.originator, 'before'),
      );
    }
    return true;
  };

  /** window.CWI.getBalanceSummary(): totals only, behind the site's own read-only grant (services/balanceSummary.ts). */
  const processCWIBalanceSummary = async (message: { originator?: string }, sendResponse: CallbackResponse) => {
    const origin = message.originator && message.originator !== ADMIN_ORIGINATOR ? message.originator : undefined;
    const r = await runBalanceSummary(origin, balanceSummaryDeps(), APP_NAME, balanceMemory);
    sendResponse({ type: BALANCE_SUMMARY_ACTION, ...r });
    // A call from the site keeps it connected, after the gap above was measured to its previous call.
    if (origin) reconnectSeen(origin);
    return true;
  };

  const processCWIGetNetwork = async (message: { originator?: string }, sendResponse: CallbackResponse) => {
    try {
      const w = await ensureWallet();

      const result = await w.getNetwork({}, message.originator);
      sendResponse({
        type: CWIEventName.GET_NETWORK,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.GET_NETWORK, error, message.originator));
    }
    return true;
  };

  const processCWIGetHeight = async (message: { originator?: string }, sendResponse: CallbackResponse) => {
    try {
      const w = await ensureWallet();

      const result = await w.getHeight({}, message.originator);
      sendResponse({
        type: CWIEventName.GET_HEIGHT,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.GET_HEIGHT, error, message.originator));
    }
    return true;
  };

  const processCWIGetHeaderForHeight = async (
    message: { params: GetHeaderArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();

      const result = await w.getHeaderForHeight(message.params, message.originator);
      sendResponse({
        type: CWIEventName.GET_HEADER_FOR_HEIGHT,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.GET_HEADER_FOR_HEIGHT, error, message.originator));
    }
    return true;
  };

  const processCWIGetPublicKey = async (
    message: { params: GetPublicKeyArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      console.log(
        '[background] processCWIGetPublicKey: entering, params:',
        JSON.stringify(message.params),
        'originator:',
        message.originator,
      );
      const w = await ensureWallet();
      console.log('[background] processCWIGetPublicKey: ensureWallet resolved, calling w.getPublicKey...');
      const connected = connecting(message.originator);
      const result = await w.getPublicKey(message.params, message.originator);
      if ((message.params as { identityKey?: unknown })?.identityKey === true) connected();
      console.log('[background] processCWIGetPublicKey: getPublicKey returned successfully');
      sendResponse({
        type: CWIEventName.GET_PUBLIC_KEY,
        success: true,
        data: result,
      });
    } catch (error) {
      console.error('[background] processCWIGetPublicKey: error:', error);
      sendResponse(cwiFailure(CWIEventName.GET_PUBLIC_KEY, error, message.originator));
    }
    return true;
  };

  const processCWIListActions = async (
    message: { params: ListActionsArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();

      const result = await w.listActions(message.params, message.originator);
      sendResponse({
        type: CWIEventName.LIST_ACTIONS,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.LIST_ACTIONS, error, message.originator));
    }
    return true;
  };

  const processCWIVerifySignature = async (
    message: { params: VerifySignatureArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      console.log('[background] processCWIVerifySignature: entering, originator:', message.originator);
      const w = await ensureWallet();
      console.log('[background] processCWIVerifySignature: ensureWallet resolved, calling w.verifySignature...');
      const result = await w.verifySignature(message.params, message.originator);
      console.log('[background] processCWIVerifySignature: success');
      sendResponse({
        type: CWIEventName.VERIFY_SIGNATURE,
        success: true,
        data: result,
      });
    } catch (error) {
      console.error('[background] processCWIVerifySignature: error:', error);
      sendResponse(cwiFailure(CWIEventName.VERIFY_SIGNATURE, error, message.originator));
    }
    return true;
  };

  /**
   * USB key security, dApp side. The popup and the prompt window check the
   * key themselves; a dApp with a standing grant reaches the wallet with no
   * window open at all. So before any call that signs, spends, or reveals,
   * require that some wallet window has read a registered key within
   * USB_SEEN_MAX_AGE_MS; otherwise open the prompt window for one click.
   * Calls arriving while that prompt is up share it.
   */
  const ensureUsbSeen = async (reason: string, originator?: string): Promise<void> => {
    await chromeStorageService.getAndSetStorage();
    if (!chromeStorageService.getUsbSecurity()?.enabled) return;
    const seen = await readUsbLastSeen();
    if (seen !== undefined && Date.now() - seen < USB_SEEN_MAX_AGE_MS) return;
    if (await isUsbRecoverySession()) return;
    if (usbCheckInFlight) return usbCheckInFlight;
    const requestID = `usb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    usbCheckInFlight = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingUsbChecks.delete(requestID)) reject(new Error(USB_KEY_ABSENT_MESSAGE));
      }, USB_CHECK_TIMEOUT_MS);
      const settle = (fn: () => void) => () => {
        clearTimeout(timer);
        fn();
      };
      pendingUsbChecks.set(requestID, {
        request: { requestID, reason, originator },
        resolve: settle(resolve),
        reject: (e) => settle(() => reject(e))(),
      });
      showPromptUi('usbCheck', requestID);
    }).finally(() => {
      usbCheckInFlight = null;
    });
    return usbCheckInFlight;
  };

  const processCWICreateHmac = async (
    message: { params: CreateHmacArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    console.log(
      '[background] processCWICreateHmac called, originator:',
      message.originator,
      'params:',
      JSON.stringify(message.params),
    );
    try {
      const w = await ensureWallet();
      await ensureUsbSeen('sign with your keys', message.originator);
      console.log('[background] processCWICreateHmac: wallet obtained, calling w.createHmac...');
      const result = await w.createHmac(message.params, message.originator);
      console.log('[background] processCWICreateHmac: success');
      sendResponse({
        type: CWIEventName.CREATE_HMAC,
        success: true,
        data: result,
      });
    } catch (error) {
      console.error('[background] processCWICreateHmac: error:', error);
      sendResponse(cwiFailure(CWIEventName.CREATE_HMAC, error, message.originator));
    }
    return true;
  };

  const processCWIVerifyHmac = async (
    message: { params: VerifyHmacArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      console.log('[background] processCWIVerifyHmac: entering, originator:', message.originator);
      const w = await ensureWallet();
      console.log('[background] processCWIVerifyHmac: ensureWallet resolved, calling w.verifyHmac...');
      const result = await w.verifyHmac(message.params, message.originator);
      console.log('[background] processCWIVerifyHmac: success');
      sendResponse({
        type: CWIEventName.VERIFY_HMAC,
        success: true,
        data: result,
      });
    } catch (error) {
      console.error('[background] processCWIVerifyHmac: error:', error);
      sendResponse(cwiFailure(CWIEventName.VERIFY_HMAC, error, message.originator));
    }
    return true;
  };

  // Signing operations - wallet handles permission prompts internally via callbacks
  const processCWICreateSignature = async (
    message: { params: CreateSignatureArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    let sealSite = '';
    try {
      console.log('[background] processCWICreateSignature: entering, originator:', message.originator);
      const w = await ensureWallet();
      if (isOwnPage(message.originator)) pagePayments.check(message);
      // bit-sign's sign-and-seal (services/sealPass.ts): ONE Seal sheet now, for this sign and its payment. Only a
      // site's call, for this account's own identity key, from a site that is not blocked; anything else as before.
      // The manager's site key (hostname only), as every seal check uses (services/permissionSite.ts).
      sealSite = message.originator && message.originator !== ADMIN_ORIGINATOR ? permissionSite(message.originator) : '';
      // While an approved seal's own signature is being made, no other seal-protocol signature from the site may
      // share its one answer (services/sealPass.ts signing).
      // Literal env (storeBuild.ts NATIVE_SEAL_ENABLED): a store bundle carries no seal protocol name (review 24 S1).
      if (
        !(
          import.meta.env.VITE_STORE_BUILD === '1' ||
          import.meta.env.VITE_CHANNEL === 'ios-store' ||
          import.meta.env.VITE_CHANNEL === 'android-play'
        ) &&
        sealSite &&
        isSealProtocol(message.params?.protocolID) &&
        sealPasses?.signing(sealSite)
      )
        throw sealNotCoveredError();
      // Store builds: no Seal sheet (storeBuild.ts NATIVE_SEAL_ENABLED written out, literal env, review 24 S1); the
      // sign asks as before.
      const seal =
        !(
          import.meta.env.VITE_STORE_BUILD === '1' ||
          import.meta.env.VITE_CHANNEL === 'ios-store' ||
          import.meta.env.VITE_CHANNEL === 'android-play'
        ) &&
        sealPasses !== null &&
        sealSite
        ? readSealSign(
            message.params,
            chromeStorageService.getCurrentAccountObject().account?.pubKeys?.identityPubKey || '',
          )
        : null;
      // NATIVE_SEAL_ENABLED written out (literal env) so the minifier drops the Seal sheet from a store bundle.
      if (
        !(
          import.meta.env.VITE_STORE_BUILD === '1' ||
          import.meta.env.VITE_CHANNEL === 'ios-store' ||
          import.meta.env.VITE_CHANNEL === 'android-play'
        ) &&
        seal &&
        message.originator &&
        !(await siteBlocked(message.originator))
      ) {
        const site = message.originator;
        const ctx = accountContext;
        if (!ctx) throw walletNotReadyError();
        // A seal whose record names another site is refused before its sheet, as any other message to sign.
        const otherSite = crossSiteSignRefusal(site, message.params);
        if (otherSite) throw new Error(otherSite);
        let letGo: (() => void) | undefined;
        // One approval, then signed at once on this account's own key (services/sealSign.ts runSeal): the permissions
        // manager would first queue behind a running account sync and fetch the site's manifest.
        const sealed = await runSeal(ctx.baseWallet as unknown as SealSigner, seal, message.params.data, {
          hold: () => sealFirst.hold(sealSite),
          canPay: () =>
            paymentHoldNow().catch((e: unknown) => {
              console.warn('[bwx-seal] not ready to pay for a seal yet:', e);
              throw walletNotReadyError();
            }),
          ask: () => askSealSheet(site, sealSheetFor(seal, sealSite)),
          approved: () => {
            sealPasses?.approve(sealSite, seal);
            letGo = sealFirst.hold(sealSite, true); // until its one payment ends (CREATE_ACTION below)
          },
          usb: () => ensureUsbSeen('sign with your keys', site),
          stillAllowed: async () => {
            if (await siteBlocked(site)) throw siteBlockedError();
            if (!pairedGrantAllowed(site)) throw pairingEndedError();
          },
          stillApproved: () => {
            if (!sealPasses?.approvedFor(sealSite, seal.recordHash)) throw sealApprovalEndedError();
            if (accountContext !== ctx) throw walletNotReadyError();
          },
          failed: () => {
            if (sealPasses?.approvedFor(sealSite, seal.recordHash)) sealPasses.drop(sealSite);
            letGo?.();
          },
        });
        sealPasses?.signed(sealSite, seal.recordHash);
        console.log('[bwx-seal] createSignature: seal signed', sealSite);
        sendResponse({
          type: CWIEventName.CREATE_SIGNATURE,
          success: true,
          data: sealed,
          // For the phone bridge only (mobile/dappBrowser.ts): keep the Face ID pass for the seal payment. Not sent on.
          sealApproved: true,
        } as Parameters<CallbackResponse>[0]);
        return true;
      } else {
        console.log('[bwx-seal] createSignature: not a seal sign (or site blocked)', sealSite || '(extension)', !!seal);
      }
      await ensureUsbSeen('sign with your keys', message.originator);
      if (isOwnPage(message.originator)) pagePayments.check(message);
      console.log('[bwx-seal] createSignature: key check passed, signing', sealSite);
      console.log('[background] processCWICreateSignature: ensureWallet resolved, calling w.createSignature...');
      const result = await w.createSignature(message.params, message.originator);
      console.log('[background] processCWICreateSignature: success');
      sendResponse({
        type: CWIEventName.CREATE_SIGNATURE,
        success: true,
        data: result,
      });
    } catch (error) {
      console.error('[background] processCWICreateSignature: error:', error);
      if (isCoinRefusal(error))
        noteSignInRefused({ asking: siteHost(message.originator ?? ''), named: 'none', why: 'not one signature for one coin', words: error.message });
      sendResponse(
        isAccountChanged(error)
          ? { type: CWIEventName.CREATE_SIGNATURE, ...accountChangedReply() }
          : cwiFailure(CWIEventName.CREATE_SIGNATURE, error, message.originator),
      );
    }
    return true;
  };

  const processCWIEncrypt = async (
    message: { params: WalletEncryptArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      await ensureUsbSeen('encrypt data with your keys', message.originator);

      const result = await w.encrypt(message.params, message.originator);
      sendResponse({
        type: CWIEventName.ENCRYPT,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.ENCRYPT, error, message.originator));
    }
    return true;
  };

  const processCWIDecrypt = async (
    message: { params: WalletDecryptArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      await ensureUsbSeen('decrypt data with your keys', message.originator);

      const result = await w.decrypt(message.params, message.originator);
      sendResponse({
        type: CWIEventName.DECRYPT,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.DECRYPT, error, message.originator));
    }
    return true;
  };

  // Never pay twice for the same thing while the first is still going out (services/repeatGuard.ts, vexvoid.com
  // 11 Oct 2026). Kept in session storage: the service worker sleeps between a failed-looking attempt and the retry.
  const repeatGuard = new RepeatGuard();
  let repeatGuardLoaded = false;
  const withRepeatGuard = async <T>(fn: (g: RepeatGuard) => T): Promise<T> => {
    if (!repeatGuardLoaded) {
      repeatGuardLoaded = true;
      try {
        repeatGuard.load((await chrome.storage.session.get('bwxRepeatGuard')).bwxRepeatGuard);
      } catch {
        /* session storage unavailable: memory only */
      }
    }
    const r = fn(repeatGuard);
    chrome.storage.session.set({ bwxRepeatGuard: repeatGuard.toJSON() }).catch(() => undefined);
    return r;
  };

  const createActionDedupe = new CreateActionDedupe<ResponseEventDetail>();
  // One approval on the wallet's own pages pays once (services/approvedOnce.ts). The note is made before anything of the
  // payment begins. A request with no approval, and every site's, goes as before.
  const approvedOnce = new ApprovedOnce(approvedNotes);
  void approvedOnce.tidy();
  const underApproval = async (
    message: { action?: unknown; approval?: unknown; account?: unknown; params?: unknown },
    sendResponse: CallbackResponse,
    handle: (respond: CallbackResponse) => Promise<unknown>,
  ): Promise<void> => {
    const { approval } = message;
    if (!isApprovalId(approval)) return void (await handle(sendResponse));
    const answer = await approvedOnce.run(approval, whatItPays(message), () => answerOf(handle));
    sendResponse({ type: message.action, ...answer } as ResponseEventDetail);
  };
  const fundingPrepFlight = new SingleFlight<FundingSnapshot>();

  const processCWICreateAction = async (
    message: { params: CreateActionArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    let fundingSnap: FundingSnapshot | undefined;
    let streamPass: StreamPassRun | undefined;
    let spentHeal: HealReport | null | undefined;
    /** The retry stack's plain sentence (an earlier payment went out, a pending double spend), shown instead. */
    let spentNotice: string | undefined;
    /** Only words the answer (services/siteError.ts): a failure before this turns true can't have paid anything. */
    let started = false;
    /** Has a signed payment reached storage since this call began to send (storageFailover.ts processActionStarts)? */
    let sentToStorage = () => false;
    /** The network refused it and it is proven dead on chain (spentRetry.ts refusalDeadOnChain). */
    let refusalProven = false;
    let releasePayeeMark: (() => void) | undefined;
    let releaseMicropay: (() => void) | undefined;
    let ownMintIntent: MintIntent | undefined;
    // Whose payment this is, taken before any await: the live balance ignores it on another account's card.
    const spendAccount = currentAccountId();
    // Own payments only: where the time goes, one warn line (services/payTiming.ts; owner's seal, 7 Nov 2026).
    const timing = message.originator === ADMIN_ORIGINATOR ? payTimer() : null;
    // And they go first: the device sync lets go of the storage queue at its next page (services/ownPayments.ts).
    const endOwnPayment = message.originator === ADMIN_ORIGINATOR ? ownPayments.begin() : null;
    try {
      const w = message.originator === ADMIN_ORIGINATOR ? await ensureWallet() : await walletForSiteRequest();
      if (isOwnPage(message.originator)) pagePayments.check(message);
      await ensureUsbSeen('build and sign a transaction', message.originator);
      timing?.mark('wallet+usb');
      // The payment hold, first (RB, 6 Dec 2026: an indexing payment sat on "sending" for ever, nothing broadcast). The
      // funding read below queues for the storage too, and with a move holding it that read waited for ever before the
      // hold inside createAction was ever reached. The same check (localFirst.ts paymentHold) runs again in createAction
      // for every other caller; here it refuses in seconds, before anything is read, built or signed.
      if (buildsTransaction(message.params)) await paymentHoldNow();
      // A monthly allowance with a payee allowlist covers only payments to those payees; this call asks otherwise
      // (services/allowanceGuard.ts, payment-safety audit 24 Oct 2026 B2).
      if (
        ALLOWANCES_ENABLED &&
        message.originator &&
        message.originator !== ADMIN_ORIGINATOR &&
        accountContext?.permissionStore
      ) {
        const site = normalizeOriginator(message.originator);
        const allowance = (await accountContext.permissionStore
          .findGrant({ type: 'spending', originator: site })
          .catch(() => null)) as { payees?: string[] } | null;
        if (allowance?.payees?.length && !payeesAllowed(allowance.payees, message.params.outputs))
          releasePayeeMark = markPayeeMismatch(site);
      }

      console.log('[createAction] Starting with originator:', message.originator);
      console.log(
        '[createAction] Params:',
        JSON.stringify({
          description: message.params.description,
          inputCount: message.params.inputs?.length ?? 0,
          outputCount: message.params.outputs?.length ?? 0,
          options: message.params.options,
          hasInputBEEF: !!message.params.inputBEEF,
          inputBEEFLength: message.params.inputBEEF?.length ?? 0,
        }),
      );

      // Safe only because the onMessage router refuses ADMIN_ORIGINATOR from any non-extension sender (H1).
      const isAdmin = message.originator === ADMIN_ORIGINATOR;
      // Streaming grant (services/streamGrants.ts): a call from a site holding a live grant, carrying its protocol
      // label and inside the rolling hour's budget, has its spend answered without a sheet. Anything else prompts.
      const streamKey = !isAdmin && message.originator ? normalizeOriginator(message.originator) : undefined;
      // A call naming a streaming protocol is a micropayment: its pay sheet offers the site an envelope.
      if (ENVELOPES_ENABLED && streamKey && !ALLOWANCES_ENABLED && streamProtocolOption(message.params).length)
        releaseMicropay = markMicropayments(streamKey);
      // Streaming grants are allowances: with envelopes (the default) they approve nothing (allowanceFlag.ts).
      if (streamKey && ALLOWANCES_ENABLED) {
        // One stream-approved call per site at a time, so its pass can never answer a different call's spend.
        // The busy check, decide() and the budget hold all run in one step of the serialised stream-state queue
        // (b-Aware report, streaming cap): concurrent calls each see the holds of those decided before them.
        const holdId = newGrantId();
        const query = {
          originator: streamKey,
          // The label, or options.spendingAuthorization.protocolID (the form bmovies-app sends); both name the protocol.
          labels: [...(message.params.labels ?? []), ...streamProtocolOption(message.params)],
          sats: outputSats(message.params.outputs),
          outputs: message.params.outputs,
          holdId,
        };
        for (;;) {
          let claimed: StreamPassRun | undefined;
          const claim = await updateStreamState<{ busy?: StreamPassRun; pass?: StreamPassRun }>((st) => {
            const busy = streamPasses.get(streamKey);
            if (busy) return { result: { busy } };
            const r = reserveStream(st, { ...query, now: Date.now() });
            if (!r.decision.approve) return { result: {} };
            let finish = () => undefined as void;
            const done = new Promise<void>((res) => (finish = res));
            claimed = {
              grantId: r.decision.grant.id,
              originator: streamKey,
              label: r.decision.grant.label,
              maxSats: r.decision.budget,
              pays: outputsHash((message.params.outputs ?? []) as Parameters<typeof outputsHash>[0]),
              holdId,
              done,
              finish,
            };
            streamPasses.set(streamKey, claimed);
            return { state: r.state, result: { pass: claimed } };
          }).catch((e: unknown) => {
            // The hold was not stored: nothing is approved, and the pass set above is withdrawn.
            if (claimed && streamPasses.get(streamKey) === claimed) streamPasses.delete(streamKey);
            claimed?.finish();
            console.warn('[createAction] stream budget not reserved:', e);
            return {} as { busy?: StreamPassRun; pass?: StreamPassRun };
          });
          if (claim.busy) {
            await claim.busy.done;
            continue;
          }
          streamPass = claim.pass;
          break;
        }
        if (streamPass) console.log('[createAction] streaming grant covers this call; held', streamPass.maxSats);
      }
      // A pinned site's mint (services/pinnedMint.ts): read before spendingAuthorization is stripped. One per site.
      if (streamKey) {
        const intent = mintIntentFor(streamKey, message.params);
        if (intent && !mintIntents.has(streamKey)) {
          mintIntents.set(streamKey, intent);
          ownMintIntent = intent;
        }
      }
      // options.spendingAuthorization is ours, not BRC-100: never pass it on to the signer.
      message.params = withoutStreamOption(message.params);
      const usesSendAllSentinel = message.params.outputs?.some((o) => o.satoshis === 2099999999999999) === true;
      // Checked with the wallet in hand: from here to the signing it is this account's (initWallet guardPagePayments).
      if (isAdmin) pagePayments.check(message);
      const signer = isAdmin && usesSendAllSentinel && accountContext?.baseWallet ? accountContext.baseWallet : w;

      // createAction funds from managed change in the 'default' basket only; money the balance shows in the
      // deposit basket or still arriving would be invisible to it (services/fundingPrep.ts, vexvoid.com 11 Oct 2026).
      // Never between the steps of a site's multi-step action: the preparation's own wallet actions break the
      // chain (services/dappChain.ts, vexvoid.com streamed mint 11 Oct 2026).
      const continuing = !isAdmin && continuesChain(message.params);
      // Every site payment is checked against the repeat guard, chain or not: the chain options are the site's own
      // words, so they may skip funding preparation but never the guard (b-Aware row 55, 24 Oct 2026). A noSend step
      // is checked but not recorded: nothing went out yet, and a retried chain must not be refused for it.
      const { fingerprint, recordedFingerprint } = isAdmin
        ? { fingerprint: null, recordedFingerprint: null }
        : await repeatFingerprints(message.params).catch(() => ({ fingerprint: null, recordedFingerprint: null }));
      const earlier = await withRepeatGuard((g) => g.check(fingerprint));
      if (earlier) {
        console.warn('[createAction] identical request still going out; refusing a second payment', earlier);
        sendResponse({ type: CWIEventName.CREATE_ACTION, success: false, error: repeatRefusal(earlier), code: REPEAT_PAYMENT_CODE });
        return true;
      }
      if (continuing) {
        console.log('[createAction] continues a site chain: funding preparation skipped');
      } else if (accountContext) {
        const ctx = accountContext;
        // Capped at 5 s (ERR_FUNDING_TIMEOUT), before any sheet or signing: the preparation is not cancelled (a
        // sweep it broadcast finishes on its own), and a Retry joins the run still going (preApprovalTimeout.ts).
        const prep = fundingPrepFlight.run(ctx, () =>
          prepareFunding({
            wallet: ctx.baseWallet as unknown as Parameters<typeof prepareFunding>[0]['wallet'],
            sweep: ctx.sweepDeposits,
            arriving: arrivingSats,
            creditArriving: ctx.creditArriving,
            recoverFailed: ctx.recoverFailed,
          }),
        );
        const t0 = Date.now();
        // The wallet's own payments never fail for it: past the cap they carry on without the snapshot (it only words an
        // "Insufficient funds" answer), and the hold in createAction decides (RB, 6 Dec 2026: this waited for ever).
        fundingSnap = isAdmin
          ? await withStepTimeout(prep, STEP_TIMEOUT_MS, () => new FundingPrepLate()).catch((e: unknown) => {
              if (!(e instanceof FundingPrepLate)) throw e;
              console.warn('[createAction] funding preparation still running after the cap: carrying on without it');
              return undefined;
            })
          : await withStepTimeout(prep, STEP_TIMEOUT_MS, fundingTimeoutError);
        console.log(`[createAction] funding preparation took ${Date.now() - t0} ms`);
        timing?.mark('funding');
      } else {
        console.warn('[createAction] no account context: skipping funding preparation');
      }

      // A big transaction goes to the background sender, so the site gets {txid, pending} at once instead of
      // waiting on a long upload (services/bigDelayed.ts, owner 12 Oct 2026). Small ones are never changed.
      const bytes = createActionBytes(message.params);
      // A site's own acceptDelayedBroadcast (or the BRC-100 default, true) is not honoured: a small send goes out
      // now, so the answer is the network's; only the wallet decides to send a big one in the background, and then
      // it answers {pending: true} and arms the retry (services/bigDelayed.ts withBroadcastNow, bvideox.com mint
      // b6963e8c…, 24 Oct 2026: a queued send answered like a broadcast one and never went out).
      const delayed = shouldDelay(
        bytes,
        isAdmin ? message.params.options : { ...(message.params.options ?? {}), acceptDelayedBroadcast: undefined },
      );
      const args = delayed
        ? withDelayedBroadcast(message.params)
        : isAdmin
          ? message.params
          : withBroadcastNow(message.params);
      if (delayed) console.log(`[createAction] ${bytes} bytes: sending in the background`);

      let result: Awaited<ReturnType<typeof signer.createAction>>;
      try {
        // The money path in one place (services/ownSend.ts): for the wallet's own send the coins storage picks are
        // checked on chain before signing (coinPreflight.ts), and a refusal is healed, judged and retried at most once
        // (spentRetry.ts). A manual re-tap is guarded on the Send page (utils/uncertainSends.ts).
        started = true;
        const ctxForHeal = accountContext;
        const processStarts = processActionStarts(ctxForHeal?.storage);
        sentToStorage = reachedStorage(ctxForHeal, w, processStarts);
        const ownSend = retryEligible({ isAdmin, continuing, delayed, sendAll: usesSendAllSentinel, args });
        const outcome = await sendWithChecks({
          // A coin whose parent can't be loaded is set aside for one retry instead of failing the payment
          // (services/unprovableCoinRetry.ts, TERRORNODE audit 29 Oct 2026).
          create: () =>
            createExcludingUnprovable({
              // Online storage answering WERR_INTERNAL / 5xx twice: send from This device (services/storageFailover.ts).
              create: () =>
                createWithStorageFailover({
                  // "A truthy value is required.": change with no txid was picked. Repair the local store, retry once.
                  create: async () => {
                    try {
                      return await signer.createAction(args, message.originator);
                    } catch (e) {
                      if (!ctxForHeal || !isTruthyRequiredError(e) || !ctxForHeal.storage.isActiveStorageProvider())
                        throw e;
                      const rep = await ctxForHeal.repairNullTxids().catch(() => null);
                      console.warn('[createAction] null-txid repair before one retry:', rep);
                      if (!rep || (!rep.txidFilled && !rep.setAside && !rep.aborted && !rep.reservationsReleased)) throw e;
                      return signer.createAction(args, message.originator);
                    }
                  },
                  remoteActive: () => !!ctxForHeal && !ctxForHeal.storage.isActiveStorageProvider(),
                  eligible: !!ctxForHeal && failoverEligible({ continuing, args }),
                  // Once the signed payment reached processAction (which broadcasts on the online storage), a failure
                  // is never retried or failed over: it reads "can't confirm" (17d P1).
                  processStarts,
                  switchToLocal: async () => {
                    if (!ctxForHeal || !switchActiveStorageRef) throw new Error('No local store');
                    await switchActiveStorageRef(ctxForHeal, 'local');
                    notifyBalanceUpdate();
                  },
                  log: (m, d) => console.warn(m, d ?? ''),
                }).then((o) => o.result),
              setAside: (txid) => (ctxForHeal ? setAsideChangeOf(ctxForHeal, txid) : Promise.resolve(NOTHING_SET_ASIDE)),
              log: (m, d) => console.warn(m, d ?? ''),
            }),
          outputs: args.outputs,
          ownSend,
          context: sendChecksContext(ctxForHeal),
          log: (m, d) => console.warn(m, d ?? ''),
        });
        spentHeal = outcome.heal;
        if (!outcome.ok) spentNotice = outcome.notice;
        refusalProven = !outcome.ok && !!outcome.refusalProven;
        if (spentHeal?.released || outcome.cleared) notifyBalanceUpdate();
        if (!outcome.ok) throw outcome.error;
        if (outcome.retried) console.warn('[createAction] sent on retry after clearing spent coins', spentHeal);
        result = outcome.result;
        // Storage queue + build + sign + broadcast; a slow broadcast logs its own share (bigBroadcast.ts).
        timing?.mark('build+sign+broadcast');
        if (timing) console.warn(timing.line('own createAction'));
      } catch (err) {
        // Queued to retry is not a failure: the wallet will send it. Say so, and guard against paying again.
        if (queuedSend(err)) {
          const queued = queuedResult(err);
          // It will go out: its spend stays counted against the stream budget.
          if (streamPass)
            await settleStreamPass(streamPass, {
              at: Date.now(),
              sats: streamPass.charged ?? outputSats(message.params.outputs),
              txid: queued?.txid,
            });
          await withRepeatGuard((g) => g.record(recordedFingerprint, { origin: message.originator, txid: queued?.txid }));
          // With its txid, answer like a send (BRC-100 callers read txid) and say it's pending; else the old message.
          if (!queued) throw Object.assign(new Error(QUEUED_MESSAGE), { code: SEND_QUEUED_CODE });
          sendResponse({ type: CWIEventName.CREATE_ACTION, success: true, data: queued });
          return true;
        }
        throw err;
      }
      console.log('[createAction] Success');
      if (streamPass) {
        const sats = streamPass.charged ?? outputSats(message.params.outputs);
        await settleStreamPass(streamPass, { at: Date.now(), sats, txid: result.txid });
      }
      const ref = result.signableTransaction?.reference;
      if (bigRefBytes.size > 200) bigRefBytes.clear();
      if (ref && bytes > 0) bigRefBytes.set(ref, bytes + (result.signableTransaction?.tx?.length ?? 0));
      // Queued, not accepted (the wallet's own background send, or a broadcaster with no verdict): never answered
      // like a broadcast. Marked pending, and the retry is armed so it really goes out.
      if (result.txid && (delayed || (!isAdmin && resultIsQueued(result)))) {
        result = pendingShape(result);
        if (accountContext) {
          sendRetry.arm();
          kickSendWaiting(sendRetry.tick);
        }
      }
      await withRepeatGuard((g) =>
        g.record(recordedFingerprint, {
          origin: message.originator,
          reference: result.signableTransaction?.reference,
          txid: result.txid,
        }),
      );
      if (!isAdmin && (continuing || startsChain(message.params))) markChainStep();
      // Live balance: tell any open wallet page at once, so the card ticks down before the next fetch (owner, 8 Oct
      // 2026). Display only; the page reconciles on its next balance load (src/mobile/wallet/live/liveBus.ts).
      if (result.txid || result.tx) {
        const sats = requestedSats(message.params.outputs);
        if (sats > 0)
          chrome.runtime
            .sendMessage({
              action: 'bwxLiveSpend',
              data: {
                sats,
                txid: result.txid,
                label: message.params.description?.slice(0, 60) ?? '',
                origin: message.originator && message.originator !== ADMIN_ORIGINATOR ? message.originator : undefined,
                account: spendAccount,
              },
            })
            ?.catch(() => {
              /* no wallet page open */
            });
      }
      if (message.originator && message.originator !== ADMIN_ORIGINATOR && result.txid) {
        const origin = message.originator;
        const payment = {
          at: Date.now(),
          txid: result.txid,
          sats: requestedSats(message.params.outputs),
          description: message.params.description?.slice(0, 120),
        };
        void updateConnectionLog((l) => recordPayment(l, origin, payment));
      }
      sendResponse({
        type: CWIEventName.CREATE_ACTION,
        success: true,
        data: result,
      });
    } catch (error) {
      const stopped =
        accountAskReply(error) ??
        (isAccountChanged(error) && !sentToStorage() ? accountChangedReply() : null);
      if (stopped) {
        sendResponse({ type: CWIEventName.CREATE_ACTION, ...stopped });
        return true;
      }
      const errorName = error instanceof Error ? error.name : 'Unknown';
      // describeWalletError: WERR_REVIEW_ACTIONS' per-tx status (doubleSpend, invalidTx…) only survives as text here.
      const errorMessage = error instanceof Error ? describeWalletError(error) : isOwnPage(message.originator) ? JSON.stringify(error) : errorText(error);
      const errorStack = error instanceof Error ? error.stack : undefined;
      if (timing) console.warn(timing.line('own createAction (failed)'));
      console.error('[createAction] Error:', errorName, errorMessage);
      if (errorStack) console.error('[createAction] Stack:', errorStack);
      const friendly = fundingSnap && isInsufficientFunds(error) ? insufficientFundsMessage(error, fundingSnap) : null;
      if (friendly) console.error('[createAction] Funding:', friendly);
      // Rejected as invalid: clear the inputs the chain proves spent, or the retry picks them again (invalidSendHeal.ts).
      // Already done by createWithSpentRetry when the createAction itself failed (never heal twice).
      const heal =
        spentHeal !== undefined
          ? spentHeal
          : isInvalidTxReview(error) && accountContext
            ? await healRejectedInputs(accountContext, error)
            : null;
      if (heal) console.warn('[createAction] invalidTx heal:', heal);
      const failed = {
        type: CWIEventName.CREATE_ACTION,
        success: false,
        // Heal outcome first: the page cuts long errors, and a long broadcaster reason hid "tap Send again" (19 Oct).
        // The retry stack's own sentence for a refusal (may have gone out, double spend pending, an earlier payment),
        // else the heal's words over the error (services/ownSend.ts sendFailureText). Sites never see another
        // payment's txid.
        ...(message.originator && message.originator !== ADMIN_ORIGINATOR
          ? // Sites get a plain, specific sentence and the original WERR code (services/siteActionError.ts).
            siteActionError(
              error,
              sendFailureText({ errorText: friendly ?? errorMessage, heal, notice: spentNotice, isSite: true }),
            )
          : { error: sendFailureText({ errorText: friendly ?? errorMessage, heal, notice: spentNotice, isSite: false }) }),
        // For the wallet page's Details panel only (never to sites): which error and where it was thrown (a bare
        // WERR_INTERNAL says neither).
        // Own pages: may their spending limits give this amount back (services/notSent.ts)?
        notSent:
          message.originator === ADMIN_ORIGINATOR && (!sentToStorage() || refusalProven) ? (true as const) : undefined,
        detail: message.originator !== ADMIN_ORIGINATOR ? undefined : `${String((error as { code?: unknown })?.code ?? errorName)}\n${errorStack?.split('\n').slice(0, 6).join('\n') ?? ''}`,
      };
      sendResponse(isOwnPage(message.originator) ? failed : payFailure('createAction', failed, message.params, started, sentToStorage() && !refusalProven));
    } finally {
      // Succeeded, failed or refused: the device sync carries on from its checkpoint.
      endOwnPayment?.();
      releasePayeeMark?.();
      releaseMicropay?.();
      if (ownMintIntent && mintIntents.get(ownMintIntent.origin) === ownMintIntent) mintIntents.delete(ownMintIntent.origin);
      if (streamPass) {
        // Not settled above: the call failed or was refused. The held budget goes back before the next call runs only
        // when nothing went out.
        await settleStreamPass(
          streamPass,
          failedStreamSpend({
            processStarted: sentToStorage(),
            refusalProven,
            sats: streamPass.charged ?? outputSats(message.params.outputs),
            at: Date.now(),
          }),
        );
        if (streamPasses.get(streamPass.originator) === streamPass) streamPasses.delete(streamPass.originator);
        streamPass.finish();
      }
    }
    return true;
  };

  /** The txid storage holds for an action reference (the signed transaction), or null. */
  const txidForReference = async (reference: string | undefined): Promise<string | null> => {
    if (!reference || !accountContext?.storage) return null;
    return accountContext.storage.runAsStorageProvider(async (sp) => {
      const [t] = await sp.findTransactions({ partial: { reference }, noRawTx: true });
      return t?.txid ?? null;
    });
  };

  /** Bytes known for a signable action's reference (set at createAction; storage when the worker restarted). */
  const bigRefBytes = new Map<string, number>();
  const signableBytes = async (reference: string | undefined): Promise<number> => {
    if (!reference) return 0;
    const known = bigRefBytes.get(reference);
    if (known !== undefined) return known;
    return accountContext ? await accountContext.referenceBytes(reference).catch(() => 0) : 0;
  };

  const processCWISignAction = async (
    message: { params: SignActionArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    /** As createAction: only words the answer. */
    let started = false;
    let sentToStorage = () => false;
    let unmark: (() => void) | undefined;
    try {
      const w = await ensureWallet();
      if (isOwnPage(message.originator)) pagePayments.check(message);
      await ensureUsbSeen('sign a transaction', message.originator);
      if (isOwnPage(message.originator)) pagePayments.check(message);

      const site = !!message.originator && message.originator !== ADMIN_ORIGINATOR;
      // Only a connected SITE's multi-step action holds the wallet's background work (services/dappChain.ts). The
      // wallet's own pages (token / ordinal / lock / OpNS sends all sign through signAction) marked it too, so for 5
      // minutes after any of them every device sync was deferred and a Store payment's backup-before-send failed with
      // "a site action is in progress" (incident 10 Nov 2026). Own createActions were already excluded.
      // As createAction decides it (isAdmin): anything but the wallet's own pages, a missing originator included.
      const chainStep = message.originator !== ADMIN_ORIGINATOR;
      if (chainStep) {
        unmark = chainMark();
        markChainStep();
      }
      // Big: the background sender uploads it (services/bigDelayed.ts).
      const bytes = (await signableBytes(message.params.reference)) + signActionBytes(message.params);
      // As createAction: a site's acceptDelayedBroadcast is not honoured; small sends go out now (withBroadcastNow).
      const delayed = shouldDelay(
        bytes,
        site ? { ...(message.params.options ?? {}), acceptDelayedBroadcast: undefined } : message.params.options,
      );
      if (delayed) console.log(`[signAction] ${bytes} bytes: sending in the background`);
      bigRefBytes.delete(message.params.reference);
      // A storage failure after the signed payment reached the online storage's processAction may have gone out: it
      // reads "can't confirm", never "nothing was sent" (17d P1).
      const signCtx = accountContext;
      const processStarts = processActionStarts(signCtx?.storage);
      const startsBefore = processStarts();
      sentToStorage = reachedStorage(signCtx, w, processStarts);
      started = true;
      let result = await w.signAction(
        delayed ? withDelayedBroadcast(message.params) : site ? withBroadcastNow(message.params) : message.params,
        message.originator,
      ).catch((e: unknown) => {
        throw maybeSentAfterProcess(e, {
          remoteActive: !!signCtx && !signCtx.storage.isActiveStorageProvider(),
          processStarted: processStarts() > startsBefore,
        });
      });
      if (result?.txid && (delayed || (site && resultIsQueued(result)))) {
        result = pendingShape(result);
        if (accountContext) {
          sendRetry.arm();
          kickSendWaiting(sendRetry.tick);
        }
      }
      console.log('[signAction] Success', result?.txid ? `txid=${result.txid}` : '');
      await withRepeatGuard((g) => g.signed(message.params.reference, result?.txid));
      // The step that broadcasts the batch ends the chain; otherwise it stays active for the next step.
      if (result?.sendWithResults?.length) endChain();
      else if (chainStep) markChainStep();
      sendResponse({
        type: CWIEventName.SIGN_ACTION,
        success: true,
        data: result,
      });
    } catch (error) {
      const stopped =
        accountAskReply(error) ??
        (isAccountChanged(error) && !sentToStorage() ? accountChangedReply() : null);
      if (stopped) {
        sendResponse({ type: CWIEventName.SIGN_ACTION, ...stopped });
        return true;
      }
      // Queued to retry is not a failure (services/repeatGuard.ts): answer with the txid, marked pending. When the
      // error itself carries no txid, the signed transaction is in storage under the action's reference.
      const queued = queuedResult(
        error,
        queuedSend(error) ? await txidForReference(message.params.reference).catch(() => null) : null,
      );
      if (queued) {
        console.warn('[signAction] queued for retry, answering pending:', queued.txid);
        await withRepeatGuard((g) => g.signed(message.params.reference, queued.txid));
        endChain();
        sendResponse({ type: CWIEventName.SIGN_ACTION, success: true, data: queued });
        return true;
      }
      console.error('[signAction] Error:', error);
      // Nothing was signed (a made-up reference, a refusal): the wallet's own syncing doesn't wait on it.
      if (!sentToStorage()) unmark?.();
      if (error && typeof error === 'object') {
        const { sendWithResults, txid, code } = error as Record<string, unknown>;
        if (sendWithResults) {
          console.error('[signAction] sendWithResults:', JSON.stringify(sendWithResults, null, 2));
          console.error('[signAction] txid:', txid, 'code:', code);
        }
      }
      const own = isOwnPage(message.originator);
      const failed: ResponseEventDetail = {
        type: CWIEventName.SIGN_ACTION,
        success: false,
        // Queued to retry is not a failure (services/repeatGuard.ts): the wallet will send it on its own.
        error: queuedSend(error)
          ? QUEUED_MESSAGE
          : error instanceof Error
            ? describeWalletError(error)
            : own
              ? JSON.stringify(error)
              : errorText(error),
        notSent: own && !sentToStorage() ? true : undefined,
      };
      const code = queuedSend(error) ? SEND_QUEUED_CODE : errorCode(error);
      sendResponse(own ? failed : payFailure('signAction', code ? { ...failed, code } : failed, message.params, started, sentToStorage()));
    }
    return true;
  };

  const processCWIAbortAction = async (
    message: { params: AbortActionArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();

      // Never abort an action whose transaction the network already has: that strands money that really moved.
      const ref = String(message.params?.reference ?? '');
      // A BRC-100 reference is not a txid: check the transaction it names (H-2, b-Aware 28 Oct 2026).
      const ctx = accountContext;
      if (
        ctx &&
        (await abortTargetKnownOnChain(ref, { txidForReference, knownOnChain: (t) => ctx.knownOnChain(t) }))
      ) {
        console.warn('[abortAction] transaction is already on chain; not aborting:', ref);
        sendResponse({ type: CWIEventName.ABORT_ACTION, success: true, data: { aborted: false } });
        return true;
      }
      const result = await w.abortAction(message.params, message.originator);
      if (result?.aborted) await withRepeatGuard((g) => g.aborted(String(message.params?.reference ?? '')));
      sendResponse({
        type: CWIEventName.ABORT_ACTION,
        success: true,
        data: result,
      });
    } catch (error) {
      // An abort of an action that is already signed or shared has nothing to do. Answer it as done, so the site
      // reports the step that actually failed instead of this refusal (services/dappChain.ts; @1sat/actions
      // completeSignedAction aborts after a failed local check and surfaces only the abort's error).
      if (isAlreadyProcessedAbort(error)) {
        console.warn('[abortAction] already signed or shared; nothing to abort:', message.params?.reference);
        sendResponse({ type: CWIEventName.ABORT_ACTION, success: true, data: { aborted: false } });
        return true;
      }
      sendResponse(cwiFailure(CWIEventName.ABORT_ACTION, error, message.originator));
    }
    return true;
  };

  const processCWIInternalizeAction = async (
    message: { params: InternalizeActionArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      await ensureUsbSeen('accept a payment into the wallet', message.originator);
      const result = await w.internalizeAction(message.params, message.originator);
      sendResponse({
        type: CWIEventName.INTERNALIZE_ACTION,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.INTERNALIZE_ACTION, error, message.originator));
    }
    return true;
  };

  const processCWIRelinquishOutput = async (
    message: { params: RelinquishOutputArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      await ensureUsbSeen('release an output', message.originator);
      const result = await w.relinquishOutput(message.params, message.originator);
      sendResponse({
        type: CWIEventName.RELINQUISH_OUTPUT,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.RELINQUISH_OUTPUT, error, message.originator));
    }
    return true;
  };

  const processCWIRevealCounterpartyKeyLinkage = async (
    message: { params: RevealCounterpartyKeyLinkageArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      await ensureUsbSeen('reveal key linkage', message.originator);
      const result = await w.revealCounterpartyKeyLinkage(message.params, message.originator);
      sendResponse({
        type: CWIEventName.REVEAL_COUNTERPARTY_KEY_LINKAGE,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.REVEAL_COUNTERPARTY_KEY_LINKAGE, error, message.originator));
    }
    return true;
  };

  const processCWIRevealSpecificKeyLinkage = async (
    message: { params: RevealSpecificKeyLinkageArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      await ensureUsbSeen('reveal key linkage', message.originator);
      const result = await w.revealSpecificKeyLinkage(message.params, message.originator);
      sendResponse({
        type: CWIEventName.REVEAL_SPECIFIC_KEY_LINKAGE,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.REVEAL_SPECIFIC_KEY_LINKAGE, error, message.originator));
    }
    return true;
  };

  const processCWIAcquireCertificate = async (
    message: { params: AcquireCertificateArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      await ensureUsbSeen('acquire a certificate', message.originator);
      const result = await w.acquireCertificate(message.params, message.originator);
      sendResponse({
        type: CWIEventName.ACQUIRE_CERTIFICATE,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.ACQUIRE_CERTIFICATE, error, message.originator));
    }
    return true;
  };

  const processCWIListCertificates = async (
    message: { params: ListCertificatesArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      const result = await w.listCertificates(message.params, message.originator);
      sendResponse({
        type: CWIEventName.LIST_CERTIFICATES,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.LIST_CERTIFICATES, error, message.originator));
    }
    return true;
  };

  const processCWIProveCertificate = async (
    message: { params: ProveCertificateArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      await ensureUsbSeen('prove a certificate', message.originator);
      const result = await w.proveCertificate(message.params, message.originator);
      sendResponse({
        type: CWIEventName.PROVE_CERTIFICATE,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.PROVE_CERTIFICATE, error, message.originator));
    }
    return true;
  };

  const processCWIRelinquishCertificate = async (
    message: { params: RelinquishCertificateArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      await ensureUsbSeen('relinquish a certificate', message.originator);
      const result = await w.relinquishCertificate(message.params, message.originator);
      sendResponse({
        type: CWIEventName.RELINQUISH_CERTIFICATE,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.RELINQUISH_CERTIFICATE, error, message.originator));
    }
    return true;
  };

  const processCWIDiscoverByIdentityKey = async (
    message: { params: DiscoverByIdentityKeyArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      const result = await w.discoverByIdentityKey(message.params, message.originator);
      sendResponse({
        type: CWIEventName.DISCOVER_BY_IDENTITY_KEY,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.DISCOVER_BY_IDENTITY_KEY, error, message.originator));
    }
    return true;
  };

  const processCWIDiscoverByAttributes = async (
    message: { params: DiscoverByAttributesArgs; originator?: string },
    sendResponse: CallbackResponse,
  ) => {
    try {
      const w = await ensureWallet();
      const result = await w.discoverByAttributes(message.params, message.originator);
      sendResponse({
        type: CWIEventName.DISCOVER_BY_ATTRIBUTES,
        success: true,
        data: result,
      });
    } catch (error) {
      sendResponse(cwiFailure(CWIEventName.DISCOVER_BY_ATTRIBUTES, error, message.originator));
    }
    return true;
  };

  // Deny every pending prompt: the user closed the prompt window, dismissed the side-panel prompt, or
  // closed the side panel while a prompt was showing in it.
  denyPermissionSheets = (reason) => {
    for (const [requestID, pending] of pendingPermissionRequests) {
      const own = isReconnectRequestId(requestID) || isSealRequestId(requestID); // as denyPrompts below
      if (!own) accountContext?.wallet.denyPermission(requestID).catch(console.error);
      pending.reject(own && reason === DISMISSED ? userDeniedError() : new Error(reason));
    }
    pendingPermissionRequests.clear();
    permissionBundler.clear();

    for (const [requestID, pending] of pendingGroupedPermissionRequests) {
      accountContext?.wallet.denyGroupedPermission(requestID).catch(console.error);
      pending.reject(new Error(reason));
    }
    pendingGroupedPermissionRequests.clear();

    for (const [requestID, pending] of pendingCounterpartyPermissionRequests) {
      accountContext?.wallet.denyCounterpartyPermission(requestID).catch(console.error);
      pending.reject(new Error(reason));
    }
    pendingCounterpartyPermissionRequests.clear();

    denyAllOneSatPrompts();
  };

  /** Refuse only some of the waiting prompts: the ones on the surface the person closed. */
  showAgain = (which) => {
    for (const p of pendingPrompts().filter(which)) {
      placed.delete(promptKey(p));
      showPromptUi(p.kind, p.requestID);
    }
  };
  denyPrompts = (which, from = pendingPrompts()) => {
    const wallet = accountContext?.wallet;
    const dismissed = () => new Error(DISMISSED);
    const take = <T,>(map: Map<string, T>, id: string): T | undefined => {
      const v = map.get(id);
      map.delete(id);
      return v;
    };
    const permission = (id: string) => {
      const pending = take(pendingPermissionRequests, id);
      // The site hears the manager's own refusal; a seal card has no manager behind it, so its No goes out from here.
      const own = isReconnectRequestId(id) || isSealRequestId(id);
      if (!own) wallet?.denyPermission(id).catch(console.error);
      pending?.reject(own ? userDeniedError() : dismissed());
    };
    for (const { kind, requestID: id } of from.filter(which)) {
      placed.delete(promptKey({ kind, requestID: id }));
      if (kind === 'bundle') {
        for (const item of permissionBundler.get(id)?.items ?? []) permission(item.requestID);
        permissionBundler.drop(id); // the site's queued requests get their own sheet next
      } else if (kind === 'permission') {
        permissionBundler.removeRequest(id);
        permission(id);
      } else if (kind === 'groupedPermission') {
        wallet?.denyGroupedPermission(id).catch(console.error);
        take(pendingGroupedPermissionRequests, id)?.reject(dismissed());
      } else if (kind === 'counterpartyPermission') {
        wallet?.denyCounterpartyPermission(id).catch(console.error);
        take(pendingCounterpartyPermissionRequests, id)?.reject(dismissed());
      } else if (kind === 'oneSatPermission') denyOneSatPrompt(id);
      else if (kind === 'usbCheck') take(pendingUsbChecks, id)?.reject(new Error(USB_KEY_ABSENT_MESSAGE));
      else if (kind === 'streamGrant') take(pendingStreamGrantRequests, id)?.resolve(null);
      else if (kind === 'themeOffer') take(pendingThemeOffers, id)?.resolve('declined');
      else if (kind === 'mintPrivate') take(pendingMintPrivateRequests, id)?.resolve(false);
      else if (kind === 'swap') take(pendingSwapRequests, id)?.resolve(false);
      else if (kind === 'outsider') take(pendingOutsiders, id)?.resolve(false);
      else if (kind === 'proveHoldings') take(pendingProveHoldings, id)?.resolve(false);
      else if (kind === 'twetch') take(pendingTwetchRequests, id)?.resolve(false);
    }
  };

  /** These prompts have nobody left to answer to: ended with that reason, never as the person's No. */
  const endPrompts = (prompts: { kind: PromptKind; requestID: string }[]) => {
    for (const p of prompts) {
      const at = placed.get(promptKey(p));
      placed.delete(promptKey(p));
      promptWatchdog.forget(p);
      if (p.kind === 'oneSatPermission') denyOneSatPrompt(p.requestID, pageGoneError());
      else failUnshownPrompt(p, pageGoneError());
      // The sheets with only a yes or no (a swap, an envelope…) know which call made them, and its page is gone.
      denyPrompts(isPromptPending, [p]);
      // Wherever it was in front of the person: that surface finds it gone, so its button can't answer it any more.
      if (at && at !== 'sheet') notifyPromptWindow(p.kind, p.requestID, at);
    }
  };

  denyAllPendingPrompts = () => {
      denyPermissionSheets(DISMISSED);

      failPendingUsbChecks(USB_KEY_ABSENT_MESSAGE);
      failPendingStreamGrants();

      // Reject any CWI handlers waiting for wallet unlock
      for (const waiter of pendingWalletWaiters.splice(0)) {
        waiter.reject(userDeniedError(UNLOCK_DISMISSED_MESSAGE));
      }

  };

  denyPendingPromptsFor = (originator: string) => {
    for (const [requestID, pending] of takePendingFor(pendingPermissionRequests, originator)) {
      permissionBundler.removeRequest(requestID);
      accountContext?.wallet.denyPermission(requestID).catch(console.error);
      pending.reject(new Error('The site was disconnected'));
    }
    for (const [requestID, pending] of takePendingFor(pendingGroupedPermissionRequests, originator)) {
      accountContext?.wallet.denyGroupedPermission(requestID).catch(console.error);
      pending.reject(new Error('The site was disconnected'));
    }
    for (const [requestID, pending] of takePendingFor(pendingCounterpartyPermissionRequests, originator)) {
      accountContext?.wallet.denyCounterpartyPermission(requestID).catch(console.error);
      pending.reject(new Error('The site was disconnected'));
    }
    // The envelope / stream sheet too: an open one answers "declined", so Allow after a disconnect writes nothing
    // (b-Aware rows 53-54, 24 Oct 2026).
    for (const [, pending] of takePendingFor(pendingStreamGrantRequests, originator)) pending.resolve(null);
    for (const [, pending] of takePendingFor(pendingMintPrivateRequests, originator)) pending.resolve(false);
    for (const [, pending] of takePendingFor(pendingTwetchRequests, originator)) pending.resolve(false);
    for (const [, pending] of takePendingFor(pendingProveHoldings, originator)) pending.resolve(false);
    for (const [, pending] of takePendingFor(pendingOutsiders, originator)) pending.resolve(false);
    // Swap and theme-offer sheets too (b-Aware, 15 Dec 2026): Allow after Revoke All must do nothing.
    for (const [, pending] of takePendingFor(pendingSwapRequests, originator)) pending.resolve(false);
    for (const [, pending] of takePendingFor(pendingThemeOffers, originator)) pending.resolve('declined');
    // 1Sat permission-module sheets too (H-6, b-Aware 28 Oct 2026): Approve after Forget site must write nothing.
    denyOneSatPromptsFor(originator);
    closeDappPopupIfNoUi();
  };

  // The page that asked has gone (services/promptPlace.ts endsWithPage): end what was for it. A request still queued
  // behind its site's open sheet is not among pendingPrompts yet: taken here too, and first, or it would get a sheet of
  // its own next.
  pageGone = (tabId, left, now, at) => {
    if (!hasSidePanel()) return;
    type Ending = { kind: PromptKind; requestID: string };
    const queued = [...pendingPermissionRequests.keys()]
      .filter((id) => !permissionBundler.findByRequest(id))
      .map((requestID) => ({ kind: 'permission' as const, requestID }));
    const all = new Map<string, Ending>([...queued, ...pendingPrompts()].map((p) => [promptKey(p), p]));
    const sheet = inPageSheet?.tabId;
    const doc = inPageSheet?.doc;
    const ends = (p: Ending, key: string) =>
      endsWithPage(
        tabId,
        { left, now, at },
        {
          placed: placed.get(key),
          lasting: isLasting(p.kind, p.requestID),
          askers: askersFor(p.kind, p.requestID),
        },
        sheet,
      );
    const mine: Ending[] = [];
    const shorter: string[] = [];
    for (const [key, p] of all) {
      if (p.kind !== 'bundle') {
        if (ends(p, key)) mine.push(p);
        continue;
      }
      // A site's sheet can carry lines from two of its tabs: each line goes or stays by itself.
      const lines = permissionBundler.get(p.requestID)?.items ?? [];
      const over = lines
        .map((i): Ending => ({ kind: 'permission', requestID: i.requestID }))
        .filter((line) => ends(line, key));
      if (over.length === lines.length) mine.push(p);
      else if (over.length) {
        mine.push(...over);
        shorter.push(p.requestID);
      }
    }
    if (sheet === tabId && !at) {
      inPageSheet = undefined;
      shownOn.delete('sheet');
      // The same site has loaded again: what its old page asked has nobody left to hear it.
      if (!left) askingTabs.forgetPage(tabId, doc);
    }
    if (now) askingTabs.forgetOlder(tabId, now);
    if (at) askingTabs.forgetDocument(at);
    if (!mine.length) return;
    console.log('[background] page gone: ended', mine.length, 'request(s) it was waiting for');
    // The calls of this tab are forgotten first: only another page's call is asked again.
    if (left) askingTabs.forgetTab(tabId);
    endPrompts(mine);
    for (const id of shorter) notifyPromptUpdated('bundle', id); // the open sheet shows what is left on it
  };

  // HANDLE WINDOW CLOSE *****************************************
  chrome.windows.onRemoved.addListener((closedWindowId) => {
    console.log('Window closed: ', closedWindowId);

    if (selfClosedWindowIds.delete(closedWindowId)) {
      // Background closed it after checking nothing was pending. If a prompt was
      // queued in the meantime, it was sent to a dying window: reopen for it.
      if (closedWindowId === popupWindowId) {
        popupWindowId = undefined;
        chromeStorageService.remove('popupWindowId');
      }
      const next = getNextPendingPrompt();
      if (next) showPromptUi(next.kind, next.requestID);
      else if (pendingWalletWaiters.length > 0 && !walletSetupActive) showUnlockUi();
      return;
    }

    // The wallet setup window closed before a wallet came up: the waiting sites get a clear error.
    if (closedWindowId === walletSetupWindowId) {
      walletSetupWindowId = undefined;
      if (walletSetupActive && !accountContext?.wallet && !reinitPromise) {
        walletSetupActive = false;
        for (const waiter of pendingWalletWaiters.splice(0)) waiter.reject(walletSetupClosedError());
      }
    }

    appWindows.delete(closedWindowId);
    if (closedWindowId === popupWindowId) {
      // What is up in a side panel or over a page stays there; the window's own prompts, and the unlock, are refused.
      const elsewhere = promptIn((at) => at !== 'window');
      if (!elsewhere) denyAllPendingPrompts();
      else {
        denyPrompts((q) => mayShowOn('window', q));
        for (const waiter of pendingWalletWaiters.splice(0)) waiter.reject(userDeniedError(UNLOCK_DISMISSED_MESSAGE));
      }
      shownOn.delete('window');
      popupWindowId = undefined;
      chromeStorageService.remove('popupWindowId');
    }
  });
}

// ─── The toolbar icon in an installed app's window ───────────
const walletDeps = () => chromeOpenWalletDeps(chrome as unknown as OpenWalletChrome);
// Elsewhere Chrome opens and closes the side panel by itself (services/appIcon.ts).
if (hasSidePanel()) {
  void watchAppTabs(chrome as unknown as AppIconChrome, OPEN_WALLET_PAGE);
  chrome.action?.onClicked?.addListener((tab) => void showWalletFor(tab, walletDeps()));
}
/** A page can follow a link with no press, so windows opened for one share the limit of window.CWI.openWallet(). */
const showForLink = (tabId: number, windowId: number) =>
  showWalletFor({ id: tabId, windowId }, walletDeps(), () => openWalletLimiter.take(Date.now()));

// ─── bWalletX pairing links ──────────────────────────────────
// `bwalletx login` prints https://www.bwallet.space/pair?… ; opening it in Chrome hands it to the side
// panel (src/mobile/pair/links.ts reads PAIR_LINK_KEY), which runs the usual confirm flow. Only the
// link is passed: the relay session itself runs in the panel, where the wallet keys are.
const PAIR_LINK_KEY = 'bwalletxPendingPairLink';
const isPairUrl = (url?: string) => {
  if (!url) return false;
  try {
    const u = new URL(url);
    return (u.host === 'www.bwallet.space' || u.host === 'bwallet.space') && u.pathname === '/pair' && u.searchParams.has('c');
  } catch {
    return false;
  }
};
const seenPairLinks = new Set<string>();
// Phones have chrome.tabs without onUpdated: an unguarded call threw here and stopped the whole background worker
// (owner, 6 Oct 2026: nothing answered, balance stuck refreshing).
chrome.tabs?.onUpdated?.addListener((tabId, info, tab) => {
  const url = info.url ?? (info.status === 'loading' ? tab.url : undefined);
  if (!isPairUrl(url) || seenPairLinks.has(url!)) return;
  seenPairLinks.add(url!);
  void chrome.storage.local.set({ [PAIR_LINK_KEY]: url });
  // The panel wants a user gesture; a link click usually counts, else the link waits until the panel opens.
  const nudge = () =>
    chrome.notifications?.create('bwalletx-pair', {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'Pairing link received',
      message: `Open ${APP_NAME} (toolbar icon) to check the code and pair.`,
    });
  void showForLink(tabId, tab.windowId).then((shown) => shown || nudge(), nudge);
});

// ─── Sign in with bWalletX ───────────────────────────────────
// auth.bwalletx.com/authorize's "Use the Chrome extension" button opens auth.bwalletx.com/wallet?id=<32 hex>.
// Hand the URL to the side panel (src/mobile/auth/authLink.ts reads AUTH_LINK_KEY), which shows the one-sheet
// approval. Only the request id travels; the panel fetches the request from the server it trusts.
const AUTH_LINK_KEY = 'bwalletxPendingAuthLink';
const isAuthUrl = (url?: string) => {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.origin === 'https://auth.bwalletx.com' && u.pathname === '/wallet' && /^[0-9a-f]{32}$/.test(u.searchParams.get('id') ?? '');
  } catch {
    return false;
  }
};
const seenAuthLinks = new Set<string>();
chrome.tabs?.onUpdated?.addListener((tabId, info, tab) => {
  const url = info.url ?? (info.status === 'loading' ? tab.url : undefined);
  if (!isAuthUrl(url) || seenAuthLinks.has(url!)) return;
  seenAuthLinks.add(url!);
  void chrome.storage.local.set({ [AUTH_LINK_KEY]: url });
  const nudge = () =>
    chrome.notifications?.create('bwalletx-auth', {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'Sign-in request',
      message: `Open ${APP_NAME} (toolbar icon) to approve.`,
    });
  void showForLink(tabId, tab.windowId).then((shown) => shown || nudge(), nudge);
});
