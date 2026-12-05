import { useEffect, useState } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { moneyNow } from '../money/money';
import { bindingFeeSats } from './bindingFee';
import { pastMintState, publishPastMint } from './bindingPublish';

/**
 * Token page: "Verify your token", shown only for a token this wallet minted that has no issuer proof yet
 * (bindingPublish.ts). One tap publishes it; the fee is on the button. Loaded only where minting exists.
 */
const VerifyTokenRow = ({ tokenId }: { tokenId: string }) => {
  const { apiContext, chromeStorageService } = useServiceContext();
  const [shown, setShown] = useState<{ id: string; state: 'offer' | 'busy' | 'done' } | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setShown(null);
    setError('');
    pastMintState(apiContext, tokenId)
      .then((s) => live && s === 'offer' && setShown({ id: tokenId, state: 'offer' }))
      .catch((e) => console.warn('[issuer] could not check this token:', e));
    return () => {
      live = false;
    };
  }, [apiContext, tokenId]);

  if (!shown || shown.id !== tokenId) return null;
  const fee = moneyNow(bindingFeeSats(chromeStorageService.getCustomFeeRate()));

  const publish = async () => {
    setShown({ id: tokenId, state: 'busy' });
    setError('');
    const r = await publishPastMint(apiContext, tokenId);
    setShown({ id: tokenId, state: r.ok ? 'done' : 'offer' });
    if (!r.ok) setError(r.reason);
  };

  return (
    <div className="mx-4 mb-4 flex flex-col gap-2 rounded-2xl px-4 py-3" style={{ background: 'var(--bw-surface)' }}>
      {shown.state === 'done' ? (
        <span className="text-xs" style={{ color: '#98A2B3' }}>
          Issuer proof sent.
        </span>
      ) : (
        <>
          <span className="text-xs" style={{ color: '#98A2B3' }}>
            You minted this one. Publish a signed note naming it as yours. Network fee about {fee}.
          </span>
          <button
            type="button"
            disabled={shown.state === 'busy'}
            onClick={() => void publish()}
            className="rounded-lg px-3 py-2 text-xs font-bold border-0 cursor-pointer"
            style={{ background: 'var(--bw-accent)', color: '#1a1400' }}
          >
            {shown.state === 'busy' ? 'Publishing…' : `Verify your token · ${fee}`}
          </button>
        </>
      )}
      {error && (
        <span className="text-xs" style={{ color: '#ff6b6b' }}>
          {error}
        </span>
      )}
    </div>
  );
};

export default VerifyTokenRow;
