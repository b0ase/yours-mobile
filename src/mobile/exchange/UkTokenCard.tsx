import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowLeft, Check, Copy, Search } from 'lucide-react';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { IssuerBadge } from '../issuer/IssuerBadge';
import { useIssuer } from '../issuer/useIssuer';
import { useKyc } from '../kyc/useKyc';
import { HoldersRoomIfHeld, PublicRoomIcon, RowIssuerIcon, TokenTalkView } from '../chat/TokenTalk';
import { issuerIsUnknown, useMessageIssuer, useOpenPublicRoom } from '../chat/tokenTalkActions';
import { copyText } from '../passkey/passkeyUi';
import { roomMeta } from '../market/indexer';
import { groupByTicker, normTicker, shortTokenId } from '../tokens/tokenIdentity';
import { TokenIcon } from './TokenIcon';
import { UK_DIRECTORY_LINE, directoryOrder, issuerContact, verifiedAdult, type IssuerContact } from './ukShape';

const MUTED = '#98A2B3';
const CARD = 'rounded-2xl bg-[var(--bw-surface)] border border-[#2b2f36]';

/** "Token ID 7f552797…d617_0": secondary, and a tap copies the whole id. */
const TokenIdLine = ({ tokenId }: { tokenId: string }) => {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    void copyText(tokenId).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  return (
    <button
      type="button"
      onClick={copy}
      aria-label={copied ? 'Token ID copied' : 'Copy token ID'}
      title={tokenId}
      className="flex min-h-11 items-center gap-1.5 self-start border-0 bg-transparent p-0 text-[11px] cursor-pointer"
      style={{ color: MUTED }}
    >
      <span>Token ID</span>
      <span className="font-mono">{shortTokenId(tokenId)}</span>
      {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
      <span role="status">{copied ? 'Copied' : ''}</span>
    </button>
  );
};

/**
 * A fungible token's page in the UK Exchange (ukShape.ts): its name, its issuer when we know it, its public room, a way
 * to reach a verified issuer, and its id. No chart, price, ask, order book, % change, Buy, Sell or curve, and nothing
 * that reads its market. It needs no context (only the copy line keeps "Copied"), so it is rendered in tests;
 * UkTokenCard below wires the issuer, the visitor's KYC and the actions.
 */
export const UkTokenCardView = ({
  tokenId,
  ticker,
  icon,
  contact,
  issuerUnknown = false,
  onContact,
  onVerify,
  onRoom,
  onBack,
  issuerBadge,
  holdersRoom,
}: {
  tokenId: string;
  ticker: string;
  icon: string | null;
  /** null while the visitor's ID check is still loading: no action yet, so nothing flickers. */
  contact: IssuerContact | null;
  /** The issuer check finished and could not say who issued it: one plain line takes the badge's place. */
  issuerUnknown?: boolean;
  onContact: (handle: string) => void;
  onVerify: () => void;
  onRoom: () => void;
  onBack?: () => void;
  issuerBadge?: ReactNode;
  holdersRoom?: ReactNode;
}) => (
  <div className="flex flex-col gap-4 w-full" data-testid="uk-token-card">
    {onBack && (
      <button
        type="button"
        onClick={onBack}
        aria-label="Back"
        className="w-11 h-11 grid place-items-center rounded-full bg-[var(--bw-surface)] border-0 cursor-pointer"
      >
        <ArrowLeft size={18} color="#fff" />
      </button>
    )}
    <div className={`${CARD} p-4 flex flex-col gap-3`}>
      <div className="flex items-center gap-3">
        <TokenIcon icon={icon} sym={ticker} size={44} />
        <div className="min-w-0">
          <div className="text-lg font-extrabold text-white break-words">${ticker}</div>
          {!issuerUnknown && issuerBadge}
        </div>
      </div>
      <TokenTalkView
        contact={contact}
        issuerUnknown={issuerUnknown}
        onRoom={onRoom}
        onContact={onContact}
        onVerify={onVerify}
        holdersRoom={holdersRoom}
      />
      <p className="text-xs m-0" style={{ color: MUTED }}>
        {UK_DIRECTORY_LINE}
      </p>
      <TokenIdLine tokenId={tokenId} />
    </div>
  </div>
);

/**
 * The UK token page with its data: the issuer (issuerVerify.ts, verified for this exact token id), the visitor's ID
 * check (kyc/useKyc.ts, bit-sign's Veriff certificate) and the actions: the token's public room (chat/TokenTalk.tsx);
 * "Message issuer" opens a private chat with the issuer's $name; "Verify your ID" opens Settings › Identity.
 */
export const UkTokenCard = ({
  tokenId,
  title,
  icon,
  onBack,
}: {
  tokenId: string;
  /** "$SYM" when the caller knows it; otherwise it is read from the token's deploy. */
  title?: string | null;
  icon?: string | null;
  onBack?: () => void;
}) => {
  const { handleSelect } = useBottomMenu();
  const openRoom = useOpenPublicRoom();
  const message = useMessageIssuer();
  const issuer = useIssuer(tokenId);
  const { kyc, loading } = useKyc();
  const [meta, setMeta] = useState<{ title: string; icon: string | null } | null>(null);
  const known = !!title && title !== 'Token';
  useEffect(() => {
    if (known) return;
    let live = true;
    void roomMeta('bsv21', tokenId)
      .then((m) => live && m && setMeta({ title: m.title, icon: m.icon }))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [tokenId, known]);
  const ticker = ((known ? title : meta?.title) ?? issuer?.ticker ?? 'Token').replace(/^\$/, '');
  const contact = loading ? null : issuerContact(issuer, kyc, Date.now());
  return (
    <UkTokenCardView
      tokenId={tokenId}
      ticker={ticker}
      icon={icon ?? meta?.icon ?? null}
      contact={contact}
      issuerUnknown={issuerIsUnknown(issuer)}
      issuerBadge={issuer && <IssuerBadge tokenId={tokenId} compact />}
      onContact={message}
      onVerify={() => handleSelect('settings', 'identity')}
      onRoom={() => openRoom(tokenId)}
      holdersRoom={<HoldersRoomIfHeld tokenId={tokenId} />}
      onBack={onBack}
    />
  );
};

/** UkDirectory with its actions: the public room on every row, and the issuer where this visitor may contact them. */
export const UkTokenDirectory = (props: { rows: readonly DirectoryRowItem[]; onOpen: (id: string) => void }) => {
  const openRoom = useOpenPublicRoom();
  const { kyc } = useKyc();
  // The page's rule (ukShape.ts issuerContact): in the UK only a verified over-18 may contact an issuer.
  const mayContact = verifiedAdult(kyc, Date.now());
  return (
    <UkDirectory
      {...props}
      onRoom={openRoom}
      issuerAction={mayContact ? (id) => <RowIssuerIcon tokenId={id} /> : undefined}
    />
  );
};

export type DirectoryRowItem = { id: string; title: string; icon: string | null };

/**
 * The UK token directory: every token by name, alphabetical, with search. Each row is a name and an icon only (no
 * price, % change, volume, listings or trending order); a tap opens its UkTokenCard. Beside it, its own buttons: the
 * token's public room and, for a visitor who may contact issuers, its verified issuer.
 */
export const UkDirectory = ({
  rows,
  onOpen,
  onRoom,
  issuerAction,
}: {
  rows: readonly DirectoryRowItem[];
  onOpen: (id: string) => void;
  onRoom: (id: string) => void;
  issuerAction?: (id: string) => ReactNode;
}) => {
  const [q, setQ] = useState('');
  const [shown, setShown] = useState(60);
  const sorted = useMemo(() => directoryOrder(rows), [rows]);
  const shared = useMemo(() => {
    const out = new Set<string>();
    for (const [t, g] of groupByTicker(rows.map((r) => ({ id: r.id, ticker: r.title })))) if (g.length > 1) out.add(t);
    return out;
  }, [rows]);
  const needle = q.trim().replace(/^\$/, '').toLowerCase();
  const list = needle
    ? sorted.filter((r) => r.title.replace(/^\$/, '').toLowerCase().includes(needle) || r.id.startsWith(needle))
    : sorted;
  return (
    <div className="flex flex-col gap-3 w-full" data-testid="uk-directory">
      <label className="flex items-center gap-2 rounded-xl bg-[var(--bw-surface)] border border-[#2b2f36] px-3 py-2">
        <Search size={16} color={MUTED} />
        <input
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setShown(60);
          }}
          placeholder="Search the token directory ($SYMBOL or id)"
          autoCorrect="off"
          spellCheck={false}
          className="flex-1 min-w-0 bg-transparent border-0 outline-none text-sm text-white"
        />
      </label>
      <p className="text-[11px] m-0" style={{ color: MUTED }}>
        {UK_DIRECTORY_LINE}
      </p>
      {!list.length ? (
        <p className="text-sm text-center py-8 m-0" style={{ color: MUTED }}>
          {rows.length ? 'No tokens match.' : 'No tokens listed yet.'}
        </p>
      ) : (
        <div className="flex flex-col gap-1.5" role="list" aria-label="Token directory">
          {list.slice(0, shown).map((r) => (
            <div
              key={r.id}
              role="listitem"
              className="flex min-h-14 items-center rounded-xl bg-[var(--bw-surface)] pr-1.5"
            >
              <button
                type="button"
                onClick={() => onOpen(r.id)}
                className="flex min-h-14 min-w-0 flex-1 items-center gap-3 border-0 bg-transparent py-2 pl-3 pr-1 text-left cursor-pointer"
              >
                <TokenIcon icon={r.icon} sym={r.title.replace(/^\$/, '')} size={32} />
                <span className="flex flex-col min-w-0 flex-1">
                  <span className="text-sm font-semibold text-white truncate">{r.title}</span>
                  {shared.has(normTicker(r.title)) && (
                    <span className="text-[10px] font-mono" style={{ color: MUTED }}>
                      {shortTokenId(r.id)}
                    </span>
                  )}
                </span>
              </button>
              {issuerAction?.(r.id)}
              <PublicRoomIcon name={r.title} onClick={() => onRoom(r.id)} />
            </div>
          ))}
          {list.length > shown && (
            <button
              type="button"
              onClick={() => setShown((n) => n + 60)}
              className="w-full py-3 text-xs font-bold border-0 bg-transparent cursor-pointer"
              style={{ color: 'var(--bw-accent)' }}
            >
              Show more ({list.length - shown})
            </button>
          )}
        </div>
      )}
    </div>
  );
};
