import { useId, useState } from 'react';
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
  // Typing the address of something that only says it is that address would prove nothing.
  const word = request.claims ? request.app : site;
  const ready = typedSite(typed, word);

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
        {isPairedHost(request.originator) && (
          <p className="ow-claims">{request.claims ? 'This connection says it is' : 'A site that says it is'}</p>
        )}
        <h1 id={`${id}-t`}>{word}</h1>
        {request.claims ? (
          <div id={`${id}-d`} className="ow-say">
            <p>
              We can’t check that. If you allow it, it can <b>{request.can}</b>.
            </p>
            <p className="ow-small">
              Only allow it if you’ve just connected it from {request.app} yourself, by scanning its code or pressing
              Connect there. It covers this connection and this account, and ends when you disconnect.
            </p>
          </div>
        ) : (
          <div id={`${id}-d`} className="ow-say">
            <p>
              This site isn’t {request.app}. If you allow it, it can <b>{request.can}</b>.
            </p>
            <p className="ow-small">
              Only allow a site you know, that you opened yourself. It covers this site and this account, and you can
              end it in Permissions.
            </p>
          </div>
        )}
        <button type="button" className="ow-no" disabled={busy} onClick={() => respond(false)} autoFocus>
          Don’t allow
        </button>
        <label htmlFor={`${id}-i`}>
          To allow it, type <b>{word}</b>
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
          inputMode={request.claims ? 'text' : 'url'}
        />
        <button type="button" className="ow-yes" disabled={busy || !ready} onClick={() => respond(true)}>
          {request.claims ? 'Allow this connection' : 'Allow this site'}
        </button>
      </div>
    </div>
  );
};
