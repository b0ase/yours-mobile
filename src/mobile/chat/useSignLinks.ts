import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { openDappBrowser } from '../dappBrowser';
import { useServiceContext } from '../../hooks/useServiceContext';
import { NATIVE_SEAL_ENABLED, NATIVE_SEAL_NEW_ENABLED } from '../storeBuild';
import { requestRoomByTicker } from './segmentNav';
import {
  isSignLink,
  offerSignLink,
  onSignLink,
  parseWebBappLink,
  phoneSignUrl,
  signFrameRoute,
  takeSignLink,
  type SignLink,
} from './signLink';
import { heldHere, reportVaultSign, roomRequester } from './useRoomSign';
import { nativeSealPath, resolveQrForVault, vaultSignRoute, vaultSignUrl } from './vaultSign';
import { launchUrlOnce } from '../launchUrl';
import { useSnackbar } from '../../hooks/useSnackbar';
import { cleanSignLink, forAnotherLine, setSignAsk, signAsDecision, signHintOf, signLinkAfterSwitch } from './signAs';
import { signAccounts } from './signAccounts';

/**
 * A "Sign on your phone" QR opened the app (chat/signLink.ts): open the room, then (bWalletX) the bChatX vault on
 * that document, or (store builds) the room's bChatX signing page, inside the bChatX bApp frame (the wallet's own
 * browser only if bChatX can't be framed), where the user reads, signs and seals. Every build: a signable
 * document isn't a token-room feature.
 */
// Any other web.bwalletx.com/bapp/<slug>?to=… link opens that bApp's frame screen in the app (/m/bapp/<slug>).
let bappRoute: string | null = null;
const bappListeners = new Set<() => void>();
// Whose account the held sign link is for (`as=`, signAs.ts). A vault link's is read by its own page (BappLinkPage).
let signFor: { as: string; link: string } | null = null;
/** Hand a link (camera, or the in-app scanner) to the sign / bApp routing below. */
export const offerSignOrBappLink = (url?: string | null) => {
  const as = signHintOf(url);
  const link = as ? cleanSignLink(url) : null;
  signFor = as && link ? { as, link } : null;
  const b = parseWebBappLink(url);
  // A newer link takes the place of one still being asked about.
  if (b || isSignLink(url)) setSignAsk(null);
  if (offerSignLink(url) || !b) return;
  bappRoute = b.route;
  bappListeners.forEach((l) => l());
};

if (Capacitor.isNativePlatform()) {
  void CapApp.addListener('appUrlOpen', ({ url }) => offerSignOrBappLink(url));
  void launchUrlOnce().then((url) => offerSignOrBappLink(url));
}

/** Mounted once by the top bar (or PhoneShell's app services), next to useSpaceInviteLinks. */
export const useSignLinks = (enabled = true) => {
  const navigate = useNavigate();
  const { apiContext, chromeStorageService } = useServiceContext();
  const { addSnackbar } = useSnackbar();
  const say = useRef(addSnackbar);
  say.current = addSnackbar;
  useEffect(() => {
    if (!enabled) return;
    const services = { apiContext, chromeStorageService };
    const active = () => chromeStorageService.getCurrentAccountObject().account?.addresses.identityAddress;
    /** bChatX's room page for the QR (it re-hashes and refuses on a mismatch itself), in the frame. */
    const roomPage = (s: SignLink) => {
      requestRoomByTicker(s.ticker, false, s.docId);
      // In the bChatX frame, not the native browser: approval sheets draw over the frame, so Seal reaches the
      // wallet (iPhone, 1 Nov 2026: in the browser the seal waited 90 s and timed out).
      const route = signFrameRoute(s);
      if (route) return navigate(route);
      navigate('/m/chat');
      openDappBrowser(phoneSignUrl(s)).catch((e) => console.error('[sign link]', e));
    };
    /**
     * bWalletX (owner, 1 Dec 2026): the QR's document in the bChatX VAULT, in the frame (chat/vaultSign.ts), after the
     * same hash check as before (the pending contract's bytes, or the server's check of the upload it builds from).
     * Anything that fails is reported with its raw message, and the room's own hash-checked page opens instead.
     * ⚠ No "still mounted" guard: navigate('/m/chat') below re-renders (and TopNav remounts) this hook, which would
     * cancel the scan's own next step. A scan is an explicit request to open that document.
     */
    const toVault = async (s: SignLink) => {
      requestRoomByTicker(s.ticker, false);
      navigate('/m/chat');
      const fail = (step: 'qr' | 'qr_request' | 'browser', error: unknown, docId = s.docId) => {
        reportVaultSign(services, { step, error, ticker: s.ticker, docId, from: 'qr' });
      };
      let out: Awaited<ReturnType<typeof resolveQrForVault>>;
      try {
        out = await resolveQrForVault(roomRequester(apiContext), s);
      } catch (e) {
        fail('qr_request', e);
        return roomPage(s);
      }
      if (!out.ok) {
        fail('qr', out.text);
        return roomPage(s);
      }
      const id = out.documentId;
      requestRoomByTicker(s.ticker, false, id);
      // A seal of the contract held on this device: the native screen finishes it (never sign it twice).
      const native = heldHere(id) ? nativeSealPath(s.ticker, id) : null;
      if (native) return navigate(native);
      const route = vaultSignRoute(id);
      if (route) return navigate(route);
      const url = vaultSignUrl(id);
      if (url) openDappBrowser(url).catch((e) => fail('browser', e, id));
      else fail('qr', 'No vault link for this document', id);
    };
    const go = () => {
      const s = takeSignLink();
      if (!s) return;
      const hint = signFor;
      signFor = null;
      if (hint) {
        const d = signAsDecision(hint.as, active(), signAccounts(chromeStorageService));
        // Another account here: ask first (SignAsHost). "Stay" hands the same link back without its hint.
        if (d.kind === 'other')
          return setSignAsk({ ...hint, me: d.me, target: d.id, stay: () => offerSignOrBappLink(hint.link) });
        if (d.kind === 'none') say.current(forAnotherLine(hint.as), 'info', 6000);
      }
      // bWalletX: the vault (above). A seal held on this device, or new native seals switched back on
      // (NATIVE_SEAL_NEW_ENABLED), still opens the wallet's own screen (chat/NativeSealPage.tsx). Not in a store build
      // (NATIVE_SEAL_ENABLED): there the link opens bChatX's page in the frame, as before.
      if (NATIVE_SEAL_ENABLED && s.docId) {
        const native = NATIVE_SEAL_NEW_ENABLED || heldHere(s.docId) ? nativeSealPath(s.ticker, s.docId) : null;
        if (native) return navigate(native);
        return void toVault(s);
      }
      roomPage(s);
    };
    const goBapp = () => {
      const r = bappRoute;
      bappRoute = null;
      if (r) navigate(r);
    };
    go();
    goBapp();
    // The app has just reloaded into the account a signing link was for: open that link, once.
    const afterSwitch = signLinkAfterSwitch(active());
    bappListeners.add(goBapp);
    const off = onSignLink(go);
    if (afterSwitch) offerSignOrBappLink(afterSwitch);
    return () => {
      off();
      bappListeners.delete(goBapp);
    };
  }, [navigate, enabled, apiContext, chromeStorageService]);
};
