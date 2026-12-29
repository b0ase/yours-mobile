import { useEffect, useId, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { siteName } from '../../services/outsiderWarning';
import { isPairedHost } from '../../services/originKey';
import type { OutsiderPrompt } from '../../promptProtocol';
import { sendMessage } from '../../utils/chromeHelpers';
import { typedSite } from './typedSite';
import './outsider.css';

export type OutsiderRequestProps = { request: OutsiderPrompt; onResponse: () => void };

/**
 * A site that isn't ours asks for the keys to a person's own documents (services/outsiderWarning.ts). A page of its
 * own, not a card: "Don't allow" is first and focused, and Allow stays off until the site's address is typed.
 */
export const OutsiderRequestPage = ({ request, onResponse }: OutsiderRequestProps) => {
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState('');
  const id = useId();
  const site = siteName(request.originator);
  const ready = typedSite(typed, site);

  // The day's one warning counts from here, not from when the site asked.
  useEffect(() => sendMessage({ action: 'OUTSIDER_SHOWN', requestID: request.requestID }), [request.requestID]);

  const respond = (allow: boolean) => {
    if (busy || (allow && !ready)) return;
    setBusy(true);
    sendMessage({ action: 'OUTSIDER_RESPONSE', requestID: request.requestID, allow });
    onResponse();
  };

  return (
    <div className="ow" role="alertdialog" aria-labelledby={`${id}-t`} aria-describedby={`${id}-d`}>
      <div className="ow-in">
        <TriangleAlert className="ow-icon" size={40} aria-hidden />
        {isPairedHost(request.originator) && <p className="ow-claims">A site that says it is</p>}
        <h1 id={`${id}-t`}>{site}</h1>
        <div id={`${id}-d`} className="ow-say">
          <p>
            This site isn’t {request.app}. If you allow it, it can <b>{request.can}</b>.
          </p>
          <p className="ow-small">
            Only allow a site you know, that you opened yourself. It covers this site and this account, and you can end
            it in Permissions.
          </p>
        </div>
        <button type="button" className="ow-no" disabled={busy} onClick={() => respond(false)} autoFocus>
          Don’t allow
        </button>
        <label htmlFor={`${id}-i`}>
          To allow it, type <b>{site}</b>
        </label>
        <input
          id={`${id}-i`}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onPaste={(e) => e.preventDefault()}
          onDrop={(e) => e.preventDefault()}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          inputMode="url"
        />
        <button type="button" className="ow-yes" disabled={busy || !ready} onClick={() => respond(true)}>
          Allow this site
        </button>
      </div>
    </div>
  );
};
