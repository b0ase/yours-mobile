import { bappIconUrl, glyphIconUrl } from './brand/bappIcons';
import { STORE_BUILD } from './storeBuild';
import { EXCHANGE_BAPPS } from './exchangeAppsX';
import type { FamilyGroup } from './bappGroups';
/**
 * The bApps store (Apps › bApps): The Bitcoin Corporation's own apps. Edit here.
 * status: 'live' = the site answered 200 with a real page when checked
 * (2026-10-01); 'demo' = not yet live. Demo apps are shown, labelled Demo.
 * icon: every bApp uses the minimal line icon set (brand/bappIcons), so the grid reads as one family.
 */
export type BAppGroup = 'featured' | 'work' | 'media' | 'social';

export type BApp = {
  name: string; // the b-name
  url: string;
  verb: string; // one line: what you do there
  group: BAppGroup;
  /** Its section on the bApps page (bappGroups.ts); from `group` when unset (familyOf). */
  family?: FamilyGroup;
  status: 'live' | 'demo';
  icon?: string;
  /** GitHub repo URL when open source; omit for closed source. */
  source?: string;
  /**
   * Opens full screen instead of inside bWallet's frame: the site sends X-Frame-Options or
   * CSP frame-ancestors that refuse the wallet (checked 2026-10-02). Remove once the site
   * allows `frame-ancestors capacitor://localhost https://localhost` (docs/BAPP-FRAME.md).
   * Sites without this flag are still probed at open time and fall back automatically.
   */
  noFrame?: boolean;
  /**
   * How the app is shown inside the wallet on a wide screen: 'mobile' = phone-width column,
   * 'desktop' (default) = the full width. The person can switch per app (BappFrameHost).
   */
  layout?: 'mobile' | 'desktop';
  /** bWalletX only: never listed in the store edition (bWallet). */
  privateOnly?: boolean;
  /** Restricted bApp (bShares): the badge text, e.g. "Restricted · members only"; the app itself checks membership. */
  restricted?: string;
  /**
   * Also runs in-frame in the web and Desktop wallets, without a header probe (browsers can't read
   * cross-origin headers). Only for sites that send CSP frame-ancestors allowing https://web.bwalletx.com
   * and https://desktop.bwalletx.com (bappFrame.ts WEB_FRAME_ORIGINS).
   */
  webFrame?: boolean;
};

const coming = (name: string, verb: string, color: string, slug = '') => ({
  name,
  verb,
  icon: bappIconUrl(slug || name.toLowerCase(), 64, { label: name, color }),
});

const suite = (repo: string) => `https://github.com/bitcoin-apps-suite/${repo}`;

export const BAPP_GROUPS: { id: BAppGroup; label: string }[] = [
  { id: 'featured', label: 'Featured' },
  { id: 'work', label: 'Work' },
  { id: 'media', label: 'Media' },
  { id: 'social', label: 'Social & money' },
];

export const BAPPS: BApp[] = [
  // Featured
  {
    // bChatX signs in over XDM (WalletClient 'XDM') when framed; deep link: /bapp/bchatx?to=/u/<name> (BappLinkPage).
    name: 'bChatX',
    url: 'https://www.bchatx.com',
    webFrame: true,
    // Store wording names no trading, stakes, backing or tokenising (storeBuild.ts STORE_BANNED_WORDS).
    verb:
      import.meta.env.VITE_STORE_BUILD === '1' ||
      import.meta.env.VITE_CHANNEL === 'ios-store' ||
      import.meta.env.VITE_CHANNEL === 'android-play'
        ? 'Chat with friends, groups and open rooms'
        : 'Chat rooms, Spaces and feeds for every token',
    group: 'featured',
    status: 'live',
    icon: bappIconUrl('bchatx'),
  },
  // Films are tokenised and backed there. bWalletX only: not in a store bundle even as data (literal env check).
  ...(!(
    import.meta.env.VITE_STORE_BUILD === '1' ||
    import.meta.env.VITE_CHANNEL === 'ios-store' ||
    import.meta.env.VITE_CHANNEL === 'android-play'
  )
    ? [
        {
          // One entry per product (24 Oct 2026): the live b*X site, not bmovies.app.
          name: 'bMoviesX',
          url: 'https://www.bmoviesx.com',
          verb: 'Watch and back tokenised films',
          group: 'featured' as const,
          family: 'watch' as const,
          status: 'live' as const,
          icon: bappIconUrl('bmovies'),
        },
      ]
    : []),
  // Music is tokenised there. bWalletX only: not in a store bundle even as data (literal env check).
  ...(!(
    import.meta.env.VITE_STORE_BUILD === '1' ||
    import.meta.env.VITE_CHANNEL === 'ios-store' ||
    import.meta.env.VITE_CHANNEL === 'android-play'
  )
    ? [
        {
          name: 'bMusicX',
          url: 'https://bmusicx.com',
          // frame-ancestors doesn't list the wallet (24 Oct 2026).
          noFrame: true,
          verb: 'Tokenise your music; fans who hold it make the video with you',
          group: 'featured' as const,
          family: 'watch' as const,
          status: 'live' as const,
          icon: bappIconUrl('bmusic'),
        },
      ]
    : []),
  {
    name: 'bMintX',
    // A tile opens the tool that works (owner, 24 Oct 2026): the in-wallet minter; bmintx.com lives inside it.
    url: '/m/bmint',
    // Store wording names no trading, stakes, backing or tokenising (storeBuild.ts STORE_BANNED_WORDS).
    verb:
      import.meta.env.VITE_STORE_BUILD === '1' ||
      import.meta.env.VITE_CHANNEL === 'ios-store' ||
      import.meta.env.VITE_CHANNEL === 'android-play'
        ? 'Mint tokens and media on-chain'
        : 'Design, stamp and mint tokens, currency and media on-chain',
    group: 'featured',
    family: 'money',
    status: 'live',
    icon: bappIconUrl('bmint'),
  },
  // bTrust (btrust/BTrustPage.tsx): recovery slices, passing on, papers. bWalletX only (BTRUST_ENABLED, owner 23 Oct 2026).
  // Literal env check (not the imported flag) so Rollup drops the entry from the store bundle.
  ...(!(
    import.meta.env.VITE_STORE_BUILD === '1' ||
    import.meta.env.VITE_CHANNEL === 'ios-store' ||
    import.meta.env.VITE_CHANNEL === 'android-play'
  )
    ? [
        {
          name: 'bTrust',
          url: '/m/btrust',
          verb: 'Recovery slices and passing your coins on to your heirs',
          group: 'featured' as const,
          family: 'money' as const,
          status: 'live' as const,
          icon: bappIconUrl('btrust'),
        },
      ]
    : []),
  // bShares (docs/BCORP-PLACEMENT.md): share registers for any company; first register in testing is The Bitcoin
  // Corporation Ltd. For registered members and directors. Restricted, never in the store edition (no route or tile there: PLACEMENT_ENABLED).
  // Literal env check (not the imported flag) so Rollup drops the entry from the store bundle.
  ...(!(
    import.meta.env.VITE_STORE_BUILD === '1' ||
    import.meta.env.VITE_CHANNEL === 'ios-store' ||
    import.meta.env.VITE_CHANNEL === 'android-play'
  )
    ? [
        {
          // The in-wallet register (members only, the screen checks); bsharesx.com lives inside it.
          name: 'bSharesX',
          url: '/m/bshares',
          verb: 'Share registers for any company',
          group: 'featured' as const,
          family: 'money' as const,
          status: 'live' as const,
          icon: bappIconUrl('bshares'),
          privateOnly: true,
        },
      ]
    : []),
  // bPositive (bpositive/BPositivePage.tsx): bWalletX only, like its route (BPOSITIVE_ENABLED). Literal env check.
  ...(!(
    import.meta.env.VITE_STORE_BUILD === '1' ||
    import.meta.env.VITE_CHANNEL === 'ios-store' ||
    import.meta.env.VITE_CHANNEL === 'android-play'
  )
    ? [
        {
          name: 'bPositiveX',
          url: '/m/bpositive',
          verb: 'One day at a time, with three friends who have your back',
          group: 'featured' as const,
          family: 'people' as const,
          status: 'live' as const,
          icon: bappIconUrl('bpositive'),
        },
      ]
    : []),
  {
    name: 'bNamesX',
    // The Name Store (names/store/NameStorePage.tsx): get your name on Bitcoin.
    url: '/m/names',
    verb: 'Get your name on Bitcoin. Yours forever',
    group: 'featured',
    family: 'people',
    status: 'live',
    icon: bappIconUrl('names'),
  },
  {
    name: 'bWriterX',
    url: 'https://bwriterx.com',
    verb: 'Write and save documents on-chain',
    group: 'featured',
    family: 'watch',
    status: 'live',
    icon: bappIconUrl('bwriter'),
  },
  // Work
  {
    name: 'bSheets',
    url: 'https://bitcoin-spreadsheet.vercel.app',
    verb: 'Spreadsheets saved on-chain',
    group: 'work',
    status: 'live',
    icon: bappIconUrl('bsheets'),
    source: suite('bitcoin-spreadsheet'),
  },
  {
    name: 'bMailX',
    // The in-wallet mailbox (bmail/BMailScreen.tsx); bmailx.com lives inside it.
    url: '/m/bmail',
    verb: 'Send email that pays and gets paid',
    group: 'work',
    family: 'people',
    status: 'live',
    icon: bappIconUrl('bmail'),
  },
  {
    name: 'bDriveX',
    url: 'https://bdrivex.com',
    verb: 'Store and share files on-chain',
    group: 'work',
    status: 'live',
    icon: bappIconUrl('bdrive'),
  },
  {
    name: 'bCalX',
    // The in-wallet calendar of scheduled Spaces (spaces/CalendarPage.tsx); bcalx.com lives inside it.
    // The store edition has no Spaces calendar (BSPACES_ENABLED), so it opens bcalx.com. Literal env check.
    url: !(
      import.meta.env.VITE_STORE_BUILD === '1' ||
      import.meta.env.VITE_CHANNEL === 'ios-store' ||
      import.meta.env.VITE_CHANNEL === 'android-play'
    )
      ? '/m/calendar'
      : 'https://bcalx.com',
    verb: 'Keep a calendar on Bitcoin',
    group: 'work',
    family: 'people',
    status: 'live',
    icon: bappIconUrl('bcal'),
  },
  {
    name: 'bCode',
    url: 'https://bitcoin-code.vercel.app',
    verb: 'Build apps on Bitcoin',
    group: 'work',
    status: 'live',
    icon: bappIconUrl('bcode'),
    source: suite('bitcoin-code'),
  },
  {
    name: 'bJobsX',
    url: 'https://bjobsx.com',
    // X-Frame-Options DENY (26 Dec 2026).
    noFrame: true,
    verb: 'Find work and hire, paid in BSV',
    group: 'work',
    status: 'live',
    icon: bappIconUrl('bjobs'),
  },
  {
    // bIdentityX: prove your age without your name. The in-wallet card (bidx/BidxPage.tsx); bidentityx.com is its site.
    name: 'bIDX',
    url: '/m/bidx',
    verb: 'Prove your age, keep your name',
    group: 'featured',
    family: 'start',
    status: 'live',
    icon: bappIconUrl('bidx'),
  },
  // Its results are chat rooms and tokens. bWalletX only: not in a store bundle even as data (literal env check).
  ...(!(
    import.meta.env.VITE_STORE_BUILD === '1' ||
    import.meta.env.VITE_CHANNEL === 'ios-store' ||
    import.meta.env.VITE_CHANNEL === 'android-play'
  )
    ? [
        {
          name: 'bSearchX',
          url: 'https://bsearchx.com',
          // X-Frame-Options DENY (26 Dec 2026).
          noFrame: true,
          verb: 'Search rooms, tokens and Spaces',
          group: 'work' as const,
          status: 'live' as const,
          icon: bappIconUrl('bsearch'),
        },
      ]
    : []),
  // Things are bought and sold there. bWalletX only: not in a store bundle even as data (literal env check).
  ...(!(
    import.meta.env.VITE_STORE_BUILD === '1' ||
    import.meta.env.VITE_CHANNEL === 'ios-store' ||
    import.meta.env.VITE_CHANNEL === 'android-play'
  )
    ? [
        {
          name: 'bMarketX',
          url: 'https://bmarketx.com',
          // frame-ancestors lists the wallet, web and Desktop included (26 Dec 2026).
          webFrame: true,
          verb: 'Buy and sell things, paid in Bitcoin',
          group: 'social' as const,
          family: 'money' as const,
          status: 'live' as const,
          icon: glyphIconUrl('shopfront', { label: 'bMarketX', color: '#D4A017' }),
        },
      ]
    : []),
  // Media
  {
    name: 'bVideoX',
    url: 'https://bvideox.com',
    verb: 'Watch and publish video',
    group: 'media',
    status: 'live',
    // Connect bWalletX (owner, 25 Oct 2026): bvideox.com signs in with @bwalletx/connect 0.5.0, which looks for the
    // in-app browser's injected wallet (window.CWI / brc100 announce) and has no in-frame (XDM) route. Inside the
    // wallet frame it found nothing and fell back to the pairing QR. Full screen gets the injected wallet. Remove once
    // the site loads a @bwalletx/connect that also tries XDM when framed (bwalletx-connect PR).
    noFrame: true,
    icon: bappIconUrl('bvideo'),
  },
  {
    name: 'bRadioX',
    url: 'https://bradiox.com',
    verb: 'Listen to and run Bitcoin radio',
    group: 'media',
    status: 'live',
    icon: bappIconUrl('bradio'),
  },
  // Photographers sell and license there. bWalletX only: not in a store bundle even as data (literal env check).
  ...(!(
    import.meta.env.VITE_STORE_BUILD === '1' ||
    import.meta.env.VITE_CHANNEL === 'ios-store' ||
    import.meta.env.VITE_CHANNEL === 'android-play'
  )
    ? [
        {
          name: 'bPhotosX',
          url: 'https://bphotosx.com',
          // frame-ancestors lists the wallet, web and Desktop included (26 Dec 2026).
          webFrame: true,
          verb: 'Your photos, private to your wallet',
          group: 'media' as const,
          status: 'live' as const,
          icon: bappIconUrl('bphotos'),
        },
      ]
    : []),
  {
    name: 'bArt',
    url: 'https://bitcoin-art.vercel.app',
    verb: 'Collect and show on-chain art',
    group: 'media',
    status: 'live',
    icon: bappIconUrl('bart'),
    source: suite('bitcoin-art'),
  },
  {
    name: 'bPaint',
    url: 'https://bitcoin-paint.vercel.app',
    verb: 'Paint and inscribe your work',
    group: 'media',
    status: 'live',
    icon: bappIconUrl('bpaint'),
    source: suite('bitcoin-paint'),
  },
  // bModelX never appears in a store build, not even as code (docs/STORE-AUDIT.md). Literal env check.
  ...(!(
    import.meta.env.VITE_STORE_BUILD === '1' ||
    import.meta.env.VITE_CHANNEL === 'ios-store' ||
    import.meta.env.VITE_CHANNEL === 'android-play'
  )
    ? [
        {
          name: 'bModelX',
          url: 'https://bmodelx.com',
          // X-Frame-Options DENY (26 Dec 2026).
          noFrame: true,
          verb: 'See your 3D models and mint them',
          group: 'media' as const,
          status: 'live' as const,
          icon: bappIconUrl('b3d'),
        },
      ]
    : []),
  {
    name: 'bBooks',
    url: 'https://bitcoin-books-bay.vercel.app',
    verb: 'Read and publish books',
    group: 'media',
    status: 'live',
    icon: bappIconUrl('bbooks'),
    source: suite('bitcoin-books'),
  },
  // Social & money
  {
    // bAgents (owner, 6 Oct 2026; docs/BAGENTS-PLAN.md): the home for agent accounts. The only origin the wallet's
    // BWX agent bridge answers (bappFrame/bwxBridge.ts). Agent trading stays out of the store edition.
    name: 'bAgents',
    url: 'https://agents.bwalletx.com',
    verb: 'Run your AI agents and their budgets',
    group: 'featured',
    family: 'work',
    status: 'live',
    icon: bappIconUrl('bagents'),
    privateOnly: true,
  },
  {
    name: 'bSocialX',
    url: 'https://bsocialx.com',
    verb: 'Post and follow on Bitcoin',
    group: 'social',
    status: 'live',
    icon: bappIconUrl('bsocial'),
  },
  // Games, some with real stakes (and a store build has no Games at all: GAMES_ENABLED). bWalletX only: not in a store bundle even as data (literal env check).
  ...(!(
    import.meta.env.VITE_STORE_BUILD === '1' ||
    import.meta.env.VITE_CHANNEL === 'ios-store' ||
    import.meta.env.VITE_CHANNEL === 'android-play'
  )
    ? [
        {
          name: 'bGamesX',
          url: 'https://bgamesx.com',
          verb: 'Pick a game and play',
          group: 'social' as const,
          family: 'games' as const,
          status: 'live' as const,
          icon: bappIconUrl('bgames'),
        },
      ]
    : []),
  // bWalletX only (exchangeAppsX.ts; a store build has an empty stand-in).
  ...EXCHANGE_BAPPS,
  {
    name: 'bMaps',
    url: 'https://bitcoin-maps.vercel.app',
    verb: 'Find places that take Bitcoin',
    group: 'social',
    status: 'live',
    icon: bappIconUrl('bmaps'),
    source: suite('bitcoin-maps'),
  },
];

/**
 * Not open yet (checked 26 Dec 2026: each site is a holding page or says nothing is live): a chip marked "Coming" that
 * can't be tapped (BrowserPage.tsx). Move an entry into BAPPS or BX_APPS once its site does something. bWalletX only:
 * several are about credits, tickets, gold and property, and a store build shouldn't list what doesn't work yet.
 */
export const COMING_BAPPS: { name: string; verb: string; icon: string }[] = !(
  import.meta.env.VITE_STORE_BUILD === '1' ||
  import.meta.env.VITE_CHANNEL === 'ios-store' ||
  import.meta.env.VITE_CHANNEL === 'android-play'
)
  ? [
      coming('bStoreX', 'Choose who stores your files', '#FF6F61', 'bstore'),
      coming('bDNSX', 'Prove you own a domain with your wallet', '#60A5FA', 'bdns'),
      coming('bVaultX', 'Storage that pays for itself', '#7A8494'),
      coming('bCreditsX', 'Sell credits for your business', '#FDA4AF'),
      coming('bGoldX', 'For gold dealers who want to issue gold tokens', '#F5B800'),
      coming('bTicketsX', 'Tickets you actually own', '#C8F03C'),
      coming('bSchoolX', 'Learn to build businesses on Bitcoin', '#A3C1AD', 'bedu'),
      coming('bMarketingX', 'People who run your campaign', '#E879F9'),
      coming('bPropertyX', 'Private deal rooms for property', '#D4806A'),
      coming('bGalleryX', 'A private room for an artwork’s record', '#D94E64'),
      coming('bDatabaseX', 'A database with payments built in', '#818CF8'),
      coming('bTerminalX', 'Your wallet and agents from the command line', '#A3A3A3'),
      coming('bEnergyX', 'Pay for energy as you use it', '#FDE047'),
    ]
  : [];

/**
 * Tiles whose address changed on 26 Dec 2026 (a demo site gave way to its b*X app), old address → new: a tile someone
 * put on Home, on a screen or in the dock becomes the new one where it stands (BrowserPage.tsx). bWalletX only.
 */
export const MOVED_BAPPS: Readonly<Record<string, string>> = !(
  import.meta.env.VITE_STORE_BUILD === '1' ||
  import.meta.env.VITE_CHANNEL === 'ios-store' ||
  import.meta.env.VITE_CHANNEL === 'android-play'
)
  ? {
      'https://bitcoin-identity.vercel.app': '/m/bidx',
      'https://bitcoin-search.vercel.app': 'https://bsearchx.com',
      'https://bitcoin-photos.vercel.app': 'https://bphotosx.com',
      'https://bitcoin-3d.vercel.app': 'https://bmodelx.com',
      'https://bitcoin-gaming.vercel.app': 'https://bgamesx.com',
    }
  : { 'https://bitcoin-identity.vercel.app': '/m/bidx' };

const FAMILY_OF: Record<BAppGroup, FamilyGroup> = {
  featured: 'start',
  work: 'work',
  media: 'watch',
  social: 'people',
};
export const familyOf = (a: Pick<BApp, 'group' | 'family'>): FamilyGroup => a.family ?? FAMILY_OF[a.group];

export const bappsIn = (group: BAppGroup) => BAPPS.filter((a) => a.group === group && !(STORE_BUILD && a.privateOnly));
