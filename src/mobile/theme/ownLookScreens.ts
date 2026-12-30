/**
 * Every screen where people type or see a secret, and so wears the wallet's own look (ownLook.ts). Not part of the app:
 * ownLook.test.ts holds each of them to it, and fails for a route, a Settings page or a field with a secret in it that
 * isn't named here. Adding one? Put `useOwnLook()` in it and its file below.
 *
 * `by`: the file that says so for it, where the screen's own file is on the owner's money list.
 */
export const OWN_LOOK_SCREENS: readonly { file: string; what: string; by?: string }[] = [
  { file: 'App.tsx', what: 'locked, or not known yet' },
  {
    file: 'components/UnlockWallet.tsx',
    what: 'unlock: password, passkey, USB recovery code; also while a site waits',
  },
  { file: 'pages/onboarding/Start.tsx', what: 'welcome: passkey sign-in' },
  { file: 'pages/onboarding/CreateAccount.tsx', what: 'new wallet or account: password, the 12 words' },
  { file: 'pages/onboarding/RestoreAccount.tsx', what: 'restore: words, passkey, password' },
  { file: 'pages/onboarding/ImportAccount.tsx', what: 'restore: private keys' },
  { file: 'pages/onboarding/MasterRestore.tsx', what: 'restore: a backup file and its password' },
  { file: 'pages/SweepMigration.tsx', what: 'move from the old wallet: password' },
  { file: 'pages/Settings.tsx', what: 'keys and words shown, sign out, delete an account, USB key' },
  { file: 'components/ShowSeedWords.tsx', what: 'the recovery phrase' },
  { file: 'components/SpeedBump.tsx', what: 'password before something that can’t be undone' },
  { file: 'components/BackupPromo.tsx', what: 'back up: password', by: 'pages/BsvWallet.tsx' },
  { file: 'mobile/backup/BackupStep.tsx', what: 'back up: password, the 12 words', by: 'mobile/backup/BackupGate.tsx' },
  { file: 'mobile/settings/ChangePassword.tsx', what: 'change the password, or set one with the words' },
  { file: 'mobile/names/PasswordFields.tsx', what: 'a new password', by: 'pages/onboarding/RestoreAccount.tsx' },
  { file: 'mobile/passkey/PasskeySettings.tsx', what: 'passkey: password' },
  {
    file: 'mobile/passkey/ExtPasskeyRow.tsx',
    what: 'passkey sign-in: code',
    by: 'pages/onboarding/RestoreAccount.tsx',
  },
  { file: 'mobile/passkey/OpenOnComputer.tsx', what: 'open on a computer: code', by: 'pages/onboarding/Start.tsx' },
  { file: 'mobile/passkey/OpenHereSheet.tsx', what: 'open on a computer: password', by: 'mobile/scan/ScanSheet.tsx' },
  { file: 'mobile/passkey/ExtHandoffSend.tsx', what: 'passkey sign-in for the extension' },
  { file: 'mobile/agents/ExportForCli.tsx', what: 'an agent’s keys: passwords', by: 'mobile/agents/AgentsScreen.tsx' },
  { file: 'mobile/settings/AgentSettings.tsx', what: 'an AI provider’s key' },
  { file: 'mobile/account/DeleteAccountScreen.tsx', what: 'delete the wallet' },
  { file: 'mobile/sweep/HdSweepScreen.tsx', what: 'sweep: words or keys' },
  { file: 'mobile/sweep/RelayxRecoverScreen.tsx', what: 'RelayX words' },
  { file: 'mobile/twetch/TwetchSettings.tsx', what: 'Twetch words' },
  { file: 'mobile/btrust/BTrustPage.tsx', what: 'a secret cut into slices, and put back' },
  { file: 'pages/AppsAndTools.tsx', what: 'sweep a private key' },
  { file: 'pages/usb/steps.tsx', what: 'USB key: password, recovery code' },
];

/** App routes with a secret on them, and where each is held. Any other route is named in PLAIN_ROUTES. */
export const OWN_LOOK_ROUTES: Readonly<Record<string, string>> = {
  '/': 'pages/onboarding/Start.tsx',
  '/create-wallet': 'pages/onboarding/CreateAccount.tsx',
  '/restore-wallet': 'pages/onboarding/RestoreAccount.tsx',
  '/import-wallet': 'pages/onboarding/ImportAccount.tsx',
  '/master-restore': 'pages/onboarding/MasterRestore.tsx',
  '/sweep': 'pages/SweepMigration.tsx',
  // Held on their own pages and questions that have one (SECRET_PAGES, 'sweep-wif').
  '/settings': 'pages/Settings.tsx',
  '/m/settings': 'pages/Settings.tsx',
  '/tools': 'pages/AppsAndTools.tsx',
  '/m/btrust': 'mobile/btrust/BTrustPage.tsx',
};

/** Routes with none. A screen that opens over one of them (a sheet, a gate) holds the look itself. */
export const PLAIN_ROUTES: readonly string[] = [
  ...['/bsv-wallet', '/ord-wallet', '/browser'],
  ...(
    'media media/album/:albumId media/browse media/artists media/artists/join media/artists/:slug media/new bpics ask-b ' +
    'reports bmail/older-agreements bmail/older-agreements/bit-sign bmail/agreements bmail/agreements/bit-sign ' +
    'bmail/offers bureau agent bmail bmint/* check mint/:type bshares opns-mint names claim/:alias store names/store ' +
    'calls you notifications lock lock/locks lock/subscriptions lock/verify vault minted nfts nfts/:outpoint tickets ' +
    'credits my-names friends friends/:slug home apps bapp/:slug seal/:ticker/:doc signed screen/:n games people ' +
    'exchange/* market/* bidx bpositive royalty-grants spaces calendar feed chat/*'
  )
    .split(' ')
    .map((r) => `/m/${r}`),
];
