/**
 * /claim/t/<code>: someone texted you bitcoin (Send by text). Collect it into this wallet, or stop texts to your
 * number. The key came from the link's fragment and lives only in memory (claimStash.ts); it is never sent anywhere.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useServiceContext } from '../../hooks/useServiceContext';
import { sharedChatClient } from '../chat/sharedRooms';
import { takeTextClaim } from './claimStash';
import { collect } from './sendByText';
import { TextDropsApi, refusalText, type ClaimLink, type PublicDrop } from './textDrops';

const ACCENT = 'var(--bw-accent, #FFD24D)';
const MUTED = '#8a8f98';

const Shell = ({ children }: { children: React.ReactNode }) => (
  <div className="flex flex-col items-center px-4 py-10" style={{ minHeight: '100%' }}>
    <div
      className="w-full max-w-md rounded-2xl p-6 flex flex-col gap-4"
      style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.1)', color: '#fff' }}
    >
      {children}
    </div>
  </div>
);

const Primary = ({ onClick, disabled, children }: { onClick: () => void; disabled?: boolean; children: string }) => (
  <button
    onClick={onClick}
    disabled={disabled}
    className="w-full rounded-2xl py-3 font-bold disabled:opacity-50"
    style={{ background: ACCENT, color: '#1a1300' }}
  >
    {children}
  </button>
);

export default function ClaimTextDropPage() {
  const { code = '' } = useParams();
  const { apiContext } = useServiceContext();
  const api = useMemo(() => {
    const c = sharedChatClient();
    return new TextDropsApi((m, p, b, a) => c.request(m, p, b, a));
  }, []);
  const [link] = useState<ClaimLink | null>(() => takeTextClaim(code));
  const [drop, setDrop] = useState<PublicDrop | null | undefined>(undefined);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [done, setDone] = useState(false);
  const [stopped, setStopped] = useState(false);

  useEffect(() => {
    api
      .lookup(code)
      .then(setDrop)
      .catch(() => setDrop(null));
  }, [api, code]);

  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(label);
    setMsg('');
    try {
      await f();
      return true;
    } catch (e) {
      setMsg(refusalText(e));
      return false;
    } finally {
      setBusy('');
    }
  };

  const onCollect = async () => {
    if (!link || !drop) return;
    if (await run('Collecting…', () => collect(apiContext, api, code, link.wif, drop))) setDone(true);
  };
  const onStop = async () => {
    if (!link?.optOut) return;
    const token = link.optOut;
    if (await run('Stopping texts…', () => api.stopTexts(code, token))) setStopped(true);
  };

  if (drop === undefined)
    return (
      <Shell>
        <p className="opacity-70">Checking…</p>
      </Shell>
    );
  if (drop === null)
    return (
      <Shell>
        <p>This text link wasn&rsquo;t found, or texts are switched off right now.</p>
      </Shell>
    );

  const sats = drop.amount_sats.toLocaleString('en-GB');
  const from = drop.sender_handle ? `$${drop.sender_handle}` : 'Someone';
  const closed = drop.status !== 'sent' || Date.parse(drop.expires_at) <= Date.now();

  return (
    <Shell>
      <h1 className="text-xl font-semibold">
        {from} sent you {sats} sats
      </h1>
      {done ? (
        <>
          <p>It&rsquo;s in your wallet.</p>
          <Link to="/bsv-wallet" style={{ color: ACCENT }}>
            Open your wallet
          </Link>
        </>
      ) : closed ? (
        <p style={{ color: MUTED }}>
          {drop.status === 'claimed'
            ? 'This has already been collected.'
            : drop.status === 'reclaimed'
              ? 'The sender took this back.'
              : 'This link has expired. The sender can take the money back.'}
        </p>
      ) : !link ? (
        <p style={{ color: MUTED }}>
          Open the link from the text message again to collect it. The key is in the link itself, and this page forgets
          it once read.
        </p>
      ) : (
        <>
          <p className="text-sm" style={{ color: MUTED }}>
            Collect it into this wallet. Expires {new Date(drop.expires_at).toLocaleDateString('en-GB')}.
          </p>
          <Primary onClick={() => void onCollect()} disabled={!!busy}>
            {busy || 'Collect'}
          </Primary>
        </>
      )}
      {msg && (
        <p className="text-sm" style={{ color: '#F97066' }}>
          {msg}
        </p>
      )}
      {link?.optOut &&
        (stopped ? (
          <p className="text-sm" style={{ color: MUTED }}>
            Done: bWalletX won&rsquo;t send pay-by-text messages to this number. To turn them back on, verify this
            number in bWalletX (Send › Send to a phone number) and tap &ldquo;Turn texts back on&rdquo;.
          </p>
        ) : (
          <button
            onClick={() => void onStop()}
            disabled={!!busy}
            className="text-sm underline self-start"
            style={{ color: MUTED }}
          >
            Not for you? Stop texts to this number
          </button>
        ))}
    </Shell>
  );
}
