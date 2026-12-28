import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { openBapp, setBappFrameVisible } from './bappFrame';
import { resolveBappLink } from './bappLink';
import { openDappBrowser } from '../dappBrowser';
import { useServiceContext } from '../../hooks/useServiceContext';
import { reportVaultSign } from '../chat/useRoomSign';
import { isVaultSignUrl } from '../chat/vaultSign';
import { useSnackbar } from '../../hooks/useSnackbar';
import { cleanSignLink, notHereLine, setSignAsk, signAsDecision, splitSignHint } from '../chat/signAs';
import { signAccounts } from '../chat/signAccounts';
import { isWebApp } from '../webApp';
import { WIDE_ON } from '../wide/flag';
import { TopNav } from '../../components/TopNav';

/**
 * /bapp/<slug>?to=<path> (public, publicUrl.ts): opens our bApp at that path inside the wallet frame. Reached
 * after unlock or onboarding too (UrlSync keeps the start URL). A real page: if the frame can't open, it offers
 * the site in a tab instead.
 * It draws the wallet's TopNav like every tab page: the frame (BappFrameHost) starts below it, so without one a
 * link from the Camera opened under an empty black band (owner, 7 Dec 2026).
 */
const BappLinkPage = () => {
  const { slug } = useParams();
  const [params] = useSearchParams();
  // A signing link for another account in this wallet (`as=`, chat/signAs.ts): ask before the page opens.
  const { to, as } = splitSignHint(params.get('to'));
  const link = resolveBappLink(slug, to);
  const [error, setError] = useState('');
  const { apiContext, chromeStorageService } = useServiceContext();
  const { addSnackbar } = useSnackbar();
  const [stayed, setStayed] = useState('');

  useEffect(() => {
    if (!link) return;
    if (as && stayed !== link.url) {
      const current = chromeStorageService.getCurrentAccountObject().account?.addresses.identityAddress;
      const d = signAsDecision(as, current, signAccounts(chromeStorageService));
      const signing = cleanSignLink(`https://web.bwalletx.com/bapp/bchatx?to=${encodeURIComponent(to ?? '')}`);
      if (d.kind === 'other' && signing) {
        setSignAsk({
          as,
          me: d.me,
          target: d.id,
          link: signing,
          stay: () => setStayed(link.url),
          keptInUrl: isWebApp() && !WIDE_ON,
        });
        return () => setSignAsk(null);
      }
      if (d.kind === 'none') addSnackbar(notHereLine(as), 'info', 6000);
    }
    setBappFrameVisible(true);
    openBapp(link.name, link.url).catch((e: unknown) => {
      setError(e instanceof Error ? e.message : String(e));
      // Room signing opens the bChatX vault here (chat/vaultSign.ts): a frame that won't open it is reported to b.
      if (isVaultSignUrl(link.url))
        reportVaultSign({ apiContext, chromeStorageService }, { step: 'frame', error: e, from: 'frame' });
    });
    return () => setBappFrameVisible(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link?.url, stayed]);

  return (
    <div className="relative w-full h-full" style={{ paddingTop: '3.5rem' }}>
      <TopNav />
      <div className="flex flex-col items-center justify-center gap-4 px-6 py-16 text-center text-[#F2F2F0]">
        {link ? (
          <>
            <p className="text-lg font-bold">Opening {link.name}…</p>
            {error && <p className="text-sm text-[#98A2B3]">{error}</p>}
            <button
              type="button"
              onClick={() => void openDappBrowser(link.url)}
              className="rounded-xl px-5 py-3 text-sm font-bold"
              style={{ background: '#F5B800', color: '#000' }}
            >
              Open {link.name} in a new tab
            </button>
          </>
        ) : (
          <>
            <p className="text-lg font-bold">App not found</p>
            <Link to="/m/apps" className="text-sm underline text-[#98A2B3]">
              See all apps
            </Link>
          </>
        )}
      </div>
    </div>
  );
};

export default BappLinkPage;
