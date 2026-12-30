import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { SectionBoundary } from '../wallet/SectionBoundary';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { BannerActions } from '../../web/BannerActions';
import { ReportOutboxRunner } from '../agent/reportSend';
import { setAgentDraft } from '../agent/handoff';
import { OpenPartnerRequest } from '../placement/partnership/OpenPartnerRequest';
import { QuietBoundary } from '../signed/QuietBoundary';
import { RegionGate } from '../region/RegionGate';
import { BITSIGN_IMPORT_ROUTE, DOCUMENTS_ROUTE } from '../bmail/documents';
import {
  ARTIST_PROGRAMME_ENABLED,
  BPOSITIVE_ENABLED,
  ROYALTY_GRANTS_ENABLED,
  BSPACES_ENABLED,
  BUREAU_ENABLED,
  NATIVE_SEAL_ENABLED,
  OFFERS_ENABLED,
  SIGNED_ENABLED,
  DIRECT_UPDATE_ENABLED,
  MARKET_ENABLED,
  MARKET_PAGE_ENABLED,
  PAY_STREAM_ENABLED,
  PLACEMENT_ENABLED,
  BTRUST_ENABLED,
  RELEASES_ENABLED,
  GAMES_ENABLED,
  TOKEN_ROOMS_ENABLED,
  X_NAME_CLAIM_ENABLED,
} from '../storeBuild';

/** Mobile-only tab routes, mounted by vite.config.mobile.ts at /m/* in App.tsx. */
const SettingsHub = lazy(() => import('./SettingsHub'));
// /claim/<alias>: a name reserved for an X account (names/xClaim.ts). Not built into a store edition.
const ClaimXNamePage = X_NAME_CLAIM_ENABLED ? lazy(() => import('../names/ClaimXNamePage')) : null;
// Android direct APK only: once-per-version "update available" banner (update/UpdateCard.tsx).
const DirectUpdateBanner = DIRECT_UPDATE_ENABLED
  ? lazy(() => import('../update/UpdateCard').then((m) => ({ default: m.DirectUpdateBanner })))
  : null;
const UpdateBanner = () => {
  const { handleSelect } = useBottomMenu();
  return DirectUpdateBanner ? <DirectUpdateBanner onOpen={() => handleSelect('settings', 'about')} /> : null;
};
// bSpaces (Apps › bSpaces): bWalletX only, not even built into a store edition.
const SpacesPage = BSPACES_ENABLED ? lazy(() => import('../spaces/SpacesPage')) : null;
const CalendarPage = BSPACES_ENABLED ? lazy(() => import('../spaces/CalendarPage')) : null;
// bPositive (bpositive/): bWalletX only, not even built into a store edition.
const BPositivePage = BPOSITIVE_ENABLED ? lazy(() => import('../bpositive/BPositivePage')) : null;
// bIDX (bidx/, bidentityx.com): prove your age without your name. Every edition.
const BidxPage = lazy(() => import('../bidx/BidxPage'));
const RoyaltyGrantsPage = ROYALTY_GRANTS_ENABLED ? lazy(() => import('../deals/RoyaltyGrantsPage')) : null;
// The Market page, in every build (storeBuild.ts MARKET_PAGE_ENABLED; one app, 9 Dec 2026).
const ExchangePage = MARKET_PAGE_ENABLED ? lazy(() => import('../exchange/ExchangePage')) : null;
// In every region: a UK (or unknown-region) visitor gets the UK shape inside (region.ts exchangeShape, ExchangePage).
const ExchangeRoute = () => (ExchangePage ? <ExchangePage /> : null);
// bPics (Apps › bPics): picture ordinals; mint, shared library, mine.
const BPicsPage = lazy(() => import('../bpics/BPicsPage'));
const FeedTab = lazy(() => import('../feed/FeedTab'));
const ChatPage = lazy(() => import('./ChatPage'));
const MediaPage = lazy(() => import('../media/MediaPage'));
// bMusic artist screens (/bmusic/artists[/<slug>]): bWalletX only, with prices, so not in a store build.
const ArtistsPage = PAY_STREAM_ENABLED ? lazy(() => import('../media/artists/ArtistsPage')) : null;
// Join as an artist (docs/ARTIST-PROGRAMME.md): off by default until the bMusic server's programme routes are on.
const JoinArtistPage = ARTIST_PROGRAMME_ENABLED
  ? lazy(() => import('../media/artists/programme/JoinArtistPage'))
  : null;
// bWalletX only: absent from a store build (RELEASES_ENABLED).
const AddReleasePage = RELEASES_ENABLED ? lazy(() => import('../media/releases/AddReleasePage')) : null;
const AgentPage = lazy(() => import('../agent/AgentPage'));
const MyReportsPage = lazy(() => import('../agent/MyReportsPage'));
// bMail › Older agreements (was Agreements, the Bureau before that): bWalletX only (storeBuild.ts BUREAU_ENABLED); not built for the stores.
const AgreementsPage = BUREAU_ENABLED ? lazy(() => import('../bureau/AgreementsPage')) : null;
const BitSignImportPage = BUREAU_ENABLED ? lazy(() => import('../bureau/BitSignImportPage')) : null;
// Native Review & sign: bWalletX only (storeBuild.ts NATIVE_SEAL_ENABLED); not built for the stores (review 24, S1).
const NativeSealPage = NATIVE_SEAL_ENABLED
  ? lazy(() => import('../chat/NativeSealPage').then((m) => ({ default: m.NativeSealPage })))
  : null;
// ☰ › Signed: every document this wallet is a party to. bWalletX only (storeBuild.ts SIGNED_ENABLED).
const SignedPage = SIGNED_ENABLED ? lazy(() => import('../signed/SignedPage')) : null;
// Its recorder: on every /m/* screen (the Sign page included), so each seal lands in the wallet's own list.
const SignedRecorder = SIGNED_ENABLED
  ? lazy(() => import('../signed/SignedMenu').then((m) => ({ default: m.SignedRecorder })))
  : null;
// bMail › Older agreements › Offers: company offers accepted by signing to pay. bWalletX only (storeBuild.ts OFFERS_ENABLED).
const OffersPage = OFFERS_ENABLED ? lazy(() => import('../offer/OffersPage')) : null;
// The top bar's mailbox: bMail in the content area, between the top bar and the tab bar.
const BMailPage = lazy(() => import('../bmail/BMailPage'));
// The top bar's phone button: bPhone Calls in the content area (active calls stay full-screen via CallScreen).
const CallsPage = lazy(() => import('../calls/CallsPage'));
// You: Names, Rooms and Tickets as three separate things (you/YouPage.tsx).
const YouPage = lazy(() => import('../you/YouPage'));
// Phone layout (phone/, Settings › Testing switch): HOME, Games and People swipe screens. Apps stays /browser.
const HomeScreen = lazy(() => import('../phone/HomeScreen'));
const PeopleScreen = lazy(() => import('../phone/PeopleScreen'));
const BrowserPage = lazy(() => import('../BrowserPage'));
const BappLinkPage = lazy(() => import('../bappFrame/BappLinkPage'));
// Lock BSV: the wallet's Lock button and the bApps tile (locks/, docs/TIME-LOCK-PLAN.md).
const LockScreen = lazy(() => import('../locks/LockScreen'));
// Desktop sidebar › Tickets (wide/WalletKindPages.tsx).
const TicketsPage = lazy(() => import('../wide/WalletKindPages').then((m) => ({ default: m.TicketsPage })));
const MyNamesPage = lazy(() => import('../wide/WalletKindPages').then((m) => ({ default: m.MyNamesPage })));
// Wallet › Friends is the address book notebook (wallet/AddressBook.tsx, owner 15 Oct 2026); /m/friends/<slug> keeps
// a friend's own page.
const AddressBookPage = lazy(() => import('../wallet/AddressBook').then((m) => ({ default: m.AddressBookPage })));
// Wallet › NFTs library (Desktop /wallet/nfts[/<outpoint>], docs/NFT-LIBRARY.md).
const NftLibraryPage = lazy(() => import('../nfts/NftLibraryPage'));
// ☰ › bVaultX (/m/vault; /m/minted is its old address): everything this wallet has put on chain, whichever app made it (minted/).
const MintedPage = lazy(() => import('../minted/MintedPage'));
// Desktop sidebar › Friends (/wallet/friends, docs/FRIENDS.md).
const FriendsPage = lazy(() => import('../friends/FriendsPage'));
// bMint (/m/bmint/*: Notes, OpNS names…), bmint/BmintPage.tsx; OpNS names renders inside it at /m/bmint/opns.
// Old /opns-mint links redirect there, keeping ?mint=.
const BmintPage = lazy(() => import('../bmint/BmintPage'));
// bTrust (/m/btrust): recovery slices, passing on, important papers. btrust/BTrustPage.tsx.
const BTrustPage = BTRUST_ENABLED ? lazy(() => import('../btrust/BTrustPage')) : null;
// bShares (/m/bshares, docs/BCORP-PLACEMENT.md): restricted share placement; bWalletX only, dropped from the store bundle.
const BsharesPage = PLACEMENT_ENABLED ? lazy(() => import('../placement/BsharesPage')) : null;
// The Name Store (/m/names, public /names): search, buy, claim and give names (names/store/).
const NameStorePage = lazy(() => import('../names/store/NameStorePage'));
// bStore (/m/store, themeStore/, docs/BSTORE.md): Themes + Names everywhere; bWalletX also paid themes, Subscriptions, Stickers, Services, Community (THEME_STORE_PAID_ENABLED).
const ThemeStorePage = lazy(() => import('../themeStore/ThemeStorePage'));
// /names/store: the shop's stock (listed by tier, other sellers, held unlisted), names/store/StockPage.tsx.
const StockPage = MARKET_ENABLED ? lazy(() => import('../names/store/StockPage')) : null;
// Short share link for Check this mint: /check?o=<outpoint> → /m/bmint/check?o=….
const ToCheck = () => <Navigate to={`/m/bmint/check${useLocation().search}`} replace />;
const ToOpnsMint = () => <Navigate to={`/m/bmint/opns${useLocation().search}`} replace />;
// Short mint link: /m/mint/<type>[?…] → /m/bmint/mint/<type>[?…]. dns-dex.com links /m/mint/domain?d=<domain>.
const ToMint = () => {
  const { type = '' } = useParams();
  const { search } = useLocation();
  return <Navigate to={`/m/bmint/mint/${encodeURIComponent(type)}${search}`} replace />;
};
// Link into b with a request typed in: /m/ask-b?ask=<text> (badvertisingx.com "Ask b to make your ad").
// It only fills the composer: the user still presses send, and paid work still goes through the consent sheet.
const ASK_MAX = 500;
const AskB = () => {
  const { search } = useLocation();
  const ask = new URLSearchParams(search).get('ask');
  if (ask) {
    setAgentDraft(ask.slice(0, ASK_MAX));
    return <Navigate to="/m/ask-b" replace />;
  }
  return <AgentPage />;
};
// Desktop top bar bell: notifications as a page in the main column (notify/NotificationsPage.tsx).
const NotificationsPage = lazy(() => import('../notify/NotificationsPage'));
const LockVerify = () => <LockScreen initialVerify={new URLSearchParams(window.location.search).get('tx') ?? ''} />;

// No app-wide error boundary upstream: one throw blanked the whole page (owner, 6 Oct 2026).
const MobileRoutes = () => (
  <SectionBoundary name="mobile tab" screen>
    <Suspense fallback={null}>
      {DirectUpdateBanner && <UpdateBanner />}
      {/* The web build's hazard-tape banner buttons (src/web/betaBanner.ts). */}
      <BannerActions />
      {/* Sends reports to b that couldn't go at the time (agent/reportOutbox.ts). */}
      <ReportOutboxRunner />
      {/* A tapped shared-account request push opens the Lock page (placement/partnership/openRequest.ts). */}
      <OpenPartnerRequest />
      {/* Signed: every seal this device records is kept in the wallet's own list (signed/recorder.ts). */}
      {/* Its own Suspense and a boundary that renders nothing: a pending or failed chunk never blanks the routes. */}
      {SignedRecorder && (
        <QuietBoundary name="Signed recorder">
          <Suspense fallback={null}>
            <SignedRecorder />
          </Suspense>
        </QuietBoundary>
      )}
      <Routes>
        <Route path="settings" element={<SettingsHub />} />
        {/* The top bar's Play button: music & video. */}
        <Route path="media" element={<MediaPage />} />
        <Route path="media/album/:albumId" element={<MediaPage />} />
        <Route path="media/browse" element={<MediaPage />} />
        <Route path="media/artists" element={ArtistsPage ? <ArtistsPage /> : <MediaPage />} />
        {JoinArtistPage && <Route path="media/artists/join" element={<JoinArtistPage />} />}
        <Route path="media/artists/:slug" element={ArtistsPage ? <ArtistsPage /> : <MediaPage />} />
        {AddReleasePage && <Route path="media/new" element={<AddReleasePage />} />}
        <Route path="bpics" element={<BPicsPage />} />
        {/* The top bar's centre b: the b agent. */}
        <Route path="ask-b" element={<AskB />} />
        {/* Everything you told b, and where each report stands (18 Oct 2026). */}
        <Route path="reports" element={<MyReportsPage />} />
        {/* bMail › Documents (4 Dec 2026) opens the bChatX vault in the wallet frame (bmail/documents.ts); the wallet's
            own Agreements page lives on as Older agreements. Old links (/m/bmail/agreements, the Bureau) go to Documents. */}
        {AgreementsPage && <Route path="bmail/older-agreements" element={<AgreementsPage />} />}
        {BitSignImportPage && <Route path="bmail/older-agreements/bit-sign" element={<BitSignImportPage />} />}
        {AgreementsPage && <Route path="bmail/agreements" element={<Navigate to={DOCUMENTS_ROUTE} replace />} />}
        {BitSignImportPage && (
          <Route path="bmail/agreements/bit-sign" element={<Navigate to={BITSIGN_IMPORT_ROUTE} replace />} />
        )}
        {OffersPage && <Route path="bmail/offers" element={<OffersPage />} />}
        {AgreementsPage && <Route path="bureau" element={<Navigate to={DOCUMENTS_ROUTE} replace />} />}
        {/* Old links (/agent, /m/agent) keep working (renamed Ask b, 12 Oct 2026). */}
        <Route path="agent" element={<Navigate to="/m/ask-b" replace />} />
        <Route path="bmail" element={<BMailPage />} />
        <Route path="bmint/*" element={<BmintPage />} />
        <Route path="check" element={<ToCheck />} />
        <Route path="mint/:type" element={<ToMint />} />
        {BTrustPage && <Route path="btrust" element={<BTrustPage />} />}
        {BsharesPage && <Route path="bshares" element={<BsharesPage />} />}
        <Route path="opns-mint" element={<ToOpnsMint />} />
        <Route path="names" element={<NameStorePage />} />
        {ClaimXNamePage && <Route path="claim/:alias" element={<ClaimXNamePage />} />}
        <Route path="store" element={<ThemeStorePage />} />
        {StockPage && (
          <Route
            path="names/store"
            element={
              <RegionGate kind="market">
                <StockPage />
              </RegionGate>
            }
          />
        )}
        <Route path="calls" element={<CallsPage />} />
        <Route path="you" element={<YouPage />} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="lock" element={<LockScreen />} />
        <Route path="lock/locks" element={<LockScreen />} />
        <Route path="lock/subscriptions" element={<LockScreen />} />
        <Route path="lock/verify" element={<LockVerify />} />
        <Route path="vault" element={<MintedPage />} />
        <Route path="minted" element={<Navigate to="/m/vault" replace />} />
        <Route path="nfts" element={<NftLibraryPage />} />
        <Route path="nfts/:outpoint" element={<NftLibraryPage />} />
        {/* Tickets are for token rooms, which a store build does not have: an old link lands on the wallet. */}
        <Route path="tickets" element={TOKEN_ROOMS_ENABLED ? <TicketsPage /> : <Navigate to="/bsv-wallet" replace />} />
        {/* Credits (b-only prepaid credits) retired 12 Nov 2026: old links land on the wallet. */}
        <Route path="credits" element={<Navigate to="/bsv-wallet" replace />} />
        <Route path="my-names" element={<MyNamesPage />} />
        <Route path="friends" element={<AddressBookPage />} />
        <Route path="friends/:slug" element={<FriendsPage />} />
        <Route path="home" element={<HomeScreen />} />
        <Route path="apps" element={<BrowserPage only="apps" />} />
        <Route path="bapp/:slug" element={<BappLinkPage />} />
        {/* Review & sign, natively (chat/NativeSealPage.tsx): phone signing never goes through a web page. */}
        {NativeSealPage && <Route path="seal/:ticker/:doc" element={<NativeSealPage />} />}
        {SignedPage && <Route path="signed" element={<SignedPage />} />}
        {/* Phone layout app screens 2, 3… (phone/pager.tsx renders them; this is the fallback with the switch off). */}
        <Route path="screen/:n" element={<BrowserPage only="apps" />} />
        {/* Store build: no Games page (GAMES_ENABLED); an old link lands on Apps. */}
        <Route
          path="games"
          element={GAMES_ENABLED ? <BrowserPage only="games" /> : <Navigate to="/m/apps" replace />}
        />
        <Route path="people" element={<PeopleScreen />} />
        {/* The Exchange (was Market, 12 Oct 2026): /m/exchange, /m/exchange/swap, /m/exchange/<token>… */}
        {ExchangePage && <Route path="exchange/*" element={<ExchangeRoute />} />}
        {ExchangePage && <Route path="market/*" element={<Navigate to="/m/exchange" replace />} />}
        <Route path="bidx" element={<BidxPage />} />
        {BPositivePage && <Route path="bpositive" element={<BPositivePage />} />}
        {RoyaltyGrantsPage && <Route path="royalty-grants" element={<RoyaltyGrantsPage />} />}
        {SpacesPage && <Route path="spaces" element={<SpacesPage />} />}
        {CalendarPage && <Route path="calendar" element={<CalendarPage />} />}
        {/* Shared spaces just open: the terms (zero tolerance, Apple 1.2) are agreed at setup / unlock (ugc/UgcSheets.tsx TermsOnceSheet). */}
        <Route path="feed" element={<FeedTab />} />
        {/* One route for all of Chat, so moving between these never remounts it: /m/chat (the list), /m/chat/bapps
            (Chat › bApps, /chat/bapps on Desktop and web: every bApp room, entry by ticket) and /m/chat/<room> (a
            room's own address, /chat/<room> on the web; chat/roomUrl.ts). */}
        <Route path="chat/*" element={<ChatPage />} />
      </Routes>
    </Suspense>
  </SectionBoundary>
);

export default MobileRoutes;
