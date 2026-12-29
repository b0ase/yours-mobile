/**
 * bWalletX extension's page-side wallet (MAIN world). vite.brand.ts swaps this in for src/cwi.ts.
 *
 * Upstream's createEventCWI sends every call as a `YoursRequest` page event, and the Yours extension
 * listens for the same event, so with both installed one request reached both wallets. bWalletX
 * instead:
 *  - sends its own `bWalletXRequest` event (only our content script listens: content.ts swap);
 *  - announces itself (brc100:announceWallet) so sites can offer it by name;
 *  - takes window.CWI by default, even over another wallet (owner, 4 Oct 2026: sites like foxespixel
 *    use window.CWI with no picker, so with Yours installed bWalletX was unreachable). Settings ›
 *    "Be the wallet websites connect to" off → hands window.CWI back to the other wallet. The content
 *    script tells the page the setting via the `bwalletx:cwi-pref` event;
 *  - answers legacy `YoursRequest` calls only while it holds window.CWI and no other wallet is in the page (that one
 *    hears the same event itself).
 */
import type { WalletInterface } from '@bsv/sdk';
import { createCWI, CWIEventName } from '@1sat/wallet-browser';
import icon from '../../assets/bwalletx-ext/icon128.png?inline';
import { announceWallet, claimWindowCwi, cwiHolder } from './discovery';
import { replyError } from '../services/userDenied';
import { attachMintPrivate } from '../mintPrivatePage';
import { attachTwetch } from '../twetchPage';
import { attachSwap } from '../swapPage';
import { attachProveHoldings } from '../proveHoldingsPage';
import { attachBalanceSummary } from '../balanceSummaryPage';
import { attachCollectiblesSummary } from '../collectiblesSummaryPage';
import { attachProveCollectible } from '../collectibleProofPage';
import { attachOpenWallet } from '../openWalletPage';
import { attachContacts } from '../contactsPage';
import { attachGetMail } from '../mailReadPage';
import { attachCallSession } from '../callSessionPage';
import { attachConnectWith } from '../connectWithPage';

export { CWIEventName };

export const BWALLETX_REQUEST = 'bWalletXRequest';
const LEGACY_REQUEST = 'YoursRequest';

type Detail = { messageId: string; type: string; params: unknown };

const transport = (action: string, params: unknown) =>
  new Promise((resolve, reject) => {
    const messageId = `${action}-${Date.now()}-${Math.random()}`;
    self.addEventListener(
      messageId,
      (e) => {
        const detail = (e as CustomEvent<{ success: boolean; data?: unknown; error?: string; code?: unknown }>).detail;
        // A refusal by the user rejects with code ERR_PERMISSION_DENIED (services/userDenied.ts).
        if (detail.success) resolve(detail.data);
        else reject(replyError(detail));
      },
      { once: true },
    );
    self.dispatchEvent(new CustomEvent<Detail>(BWALLETX_REQUEST, { detail: { messageId, type: action, params } }));
  });

export const CWI: WalletInterface = createCWI(transport as Parameters<typeof createCWI>[0]);
// wallet.mintPrivate (services/mintPrivateSite.ts): same transport, same originator checks.
attachMintPrivate(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.twetch.{status, loginSign, buildPost} (services/twetchSite.ts): same transport, origin from Chrome.
attachTwetch(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.swap.{offer, accept} (services/swapSite.ts): bChatX contract swaps, origin from Chrome.
attachSwap(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.proveHoldings() (services/proveHoldingsSite.ts): bChatX / bit-sign link token addresses, origin from Chrome.
attachProveHoldings(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.getBalanceSummary() (services/balanceSummary.ts): totals only, behind a read-only grant per site.
attachBalanceSummary(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.getCollectiblesSummary() (services/collectiblesSummary.ts): NFTs by origin only, behind its own read-only grant.
attachCollectiblesSummary(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.proveCollectible() (services/collectibleProof.ts): the wallet signs that one collectible is held, for this site.
attachProveCollectible(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.getMail() (services/mailRead.ts): bMailX only, read-only, behind its own grant.
attachGetMail(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.getContacts() and saveContact() (services/contactsRead.ts): our own apps only; saving asks every time.
attachContacts(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.getCallSession() (services/callSession.ts): bPhoneX only, behind its own grant.
attachCallSession(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.connectWith() (services/connectWith.ts): bPhoneX only; who you are, calls and contacts on one card.
attachConnectWith(CWI as unknown as Record<string, unknown>, transport);
// window.CWI.openWallet() (services/openWalletSite.ts): a site's "Open wallet" tap shows the wallet, and with { toggle: true } closes it again; no sheet.
attachOpenWallet(CWI as unknown as Record<string, unknown>, transport);

// In a sub-frame, nothing is exposed until the content script says the background allowed this frame (an https
// frame inside an https top-level page; services/frameAccess.ts). Every call is re-checked there anyway.
const exposeWallet = () => {
  // Takes window.CWI until the content script says otherwise; another wallet's is kept to hand back.
  const holder = cwiHolder(CWI);
  claimWindowCwi(CWI);
  holder.assert();
  // Another wallet may inject after us: check again shortly.
  for (const ms of [250, 1000, 3000]) setTimeout(holder.assert, ms);
  self.addEventListener('bwalletx:cwi-pref', (e) => {
    holder.setTake((e as CustomEvent<{ take?: boolean }>).detail?.take !== false);
  });
  // Legacy pages: answer upstream's event only when we are the only wallet here (checked per request, since another
  // wallet may inject after us).
  self.addEventListener(LEGACY_REQUEST, (e) => {
    if (!holder.answersLegacy()) return;
    self.dispatchEvent(new CustomEvent(BWALLETX_REQUEST, { detail: (e as CustomEvent<Detail>).detail }));
  });
  announceWallet({ name: 'bWalletX', icon, rdns: 'com.bwalletx.extension', kind: 'extension' }, CWI);
};
if (typeof window !== 'undefined') {
  if (window.top === window) exposeWallet();
  else self.addEventListener('bwalletx:frame-ok', exposeWallet, { once: true });
}
