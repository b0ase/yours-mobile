/**
 * Token detail "who is this": the full token id (short, with copy), deploy date, deployer, holders,
 * a "Token page" button that opens the token inside bWalletX (Exchange › token, by id; on that page it copies
 * the page's web link instead), the deploy tx on WhatsOnChain, and, when other tokens use the same ticker,
 * an "N tokens use $X" warning with a picker keyed on id. Owner, 15 Oct 2026: users couldn't tell the
 * real $SCAM from a copycat with the same ticker. No link to a token page on an outside market (6 Dec 2026:
 * 1sat.market's per-token page said "No data found" for every token).
 */
import { useMarketAllowed } from '../region/useRegion';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowUpRight, Check, Copy, ExternalLink, Link2, TriangleAlert } from 'lucide-react';
import { openDappBrowser } from '../dappBrowser';
import {
  collisionLabel,
  deployDateLabel,
  isHttpsUrl,
  shortAddress,
  shortTokenId,
  tokenFacts,
  tokenOutsideLinks,
  tokenPageLinks,
  tokensWithTicker,
  type TokenFacts,
} from './tokenIdentity';
import { MARKET_ENABLED } from '../storeBuild';

const MUTED = '#98A2B3';
const AMBER = '#e0a030';
const CHIP = 'flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer';
const CHIP_STYLE = { background: '#0F1013', color: '#D0D5DD', border: '1px solid #2b2f36' };

const openOutside = (url: string) => {
  if (isHttpsUrl(url)) void openDappBrowser(url);
};

export const TokenIdentity = ({
  tokenId,
  ticker,
  onPick,
  onTokenPage = false,
}: {
  tokenId: string;
  ticker: string | null | undefined;
  /** Open another token (by id) from the collision picker. */
  onPick: (id: string) => void;
  /** Already on this token's page (TradeView): the button copies the page's web link instead of opening it. */
  onTokenPage?: boolean;
}) => {
  const navigate = useNavigate();
  // UK gate (region/region.ts): no link to a market for a restricted visitor.
  const market = useMarketAllowed();
  const [linkCopied, setLinkCopied] = useState(false);
  const [facts, setFacts] = useState<TokenFacts | null>(null);
  const [same, setSame] = useState<TokenFacts[] | null>(null);
  const [copied, setCopied] = useState(false);
  const [picker, setPicker] = useState(false);
  useEffect(() => {
    let live = true;
    setFacts(null);
    setSame(null);
    setPicker(false);
    void tokenFacts(tokenId).then((f) => live && setFacts(f));
    if (ticker)
      void tokensWithTicker(ticker, tokenId)
        .then((s) => live && setSame(s))
        .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [tokenId, ticker]);

  const links = tokenOutsideLinks(tokenId);
  // The token's page in the Exchange: bWalletX only (a store build has no Exchange, MARKET_ENABLED) and not for a
  // restricted visitor (RegionGate would show "Not available in the UK" anyway).
  const page = MARKET_ENABLED && market ? tokenPageLinks(tokenId) : null;
  const copyLink = () => {
    if (!page) return;
    void navigator.clipboard?.writeText(page.url).catch(() => undefined);
    setLinkCopied(true);
    setTimeout(() => setLinkCopied(false), 1500);
  };
  const copy = () => {
    void navigator.clipboard?.writeText(tokenId).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const date = deployDateLabel(facts?.deployedAt);
  const warn = ticker && same ? collisionLabel(ticker, same.length) : null;

  return (
    <div className="flex flex-col gap-1.5" data-testid="token-identity">
      {warn && (
        <div className="rounded-xl px-3 py-2 border" style={{ background: '#1d1606', borderColor: '#3a2f0c' }}>
          <button
            type="button"
            onClick={() => setPicker((v) => !v)}
            aria-expanded={picker}
            className="flex w-full items-center gap-1.5 text-left text-xs font-semibold bg-transparent border-0 p-0 cursor-pointer"
            style={{ color: AMBER }}
          >
            <TriangleAlert size={13} aria-hidden />
            <span className="flex-1">{warn}. Check the token ID before you buy.</span>
            <span className="text-[11px]">{picker ? 'Hide' : 'Compare'}</span>
          </button>
          {picker && (
            <ul className="mt-2 flex flex-col gap-1 list-none p-0 m-0" aria-label="Tokens with this ticker">
              {same!.map((t) => {
                const here = t.id === tokenId.toLowerCase().replace('.', '_');
                return (
                  <li key={t.id}>
                    <button
                      type="button"
                      disabled={here}
                      onClick={() => onPick(t.id)}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] border cursor-pointer disabled:cursor-default"
                      style={{ background: here ? '#2a2208' : '#0F1013', borderColor: here ? '#3a2f0c' : '#2b2f36' }}
                    >
                      <span className="font-mono text-white flex-1 min-w-0 truncate">{shortTokenId(t.id)}</span>
                      <span style={{ color: MUTED }}>
                        {t.holders === null ? '? holders' : `${t.holders.toLocaleString('en-US')} holders`}
                      </span>
                      <span style={{ color: MUTED }}>{deployDateLabel(t.deployedAt) ?? '—'}</span>
                      {here && <span style={{ color: 'var(--bw-accent-hi)' }}>this one</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      <div className="flex items-center gap-1.5 text-[11px]" style={{ color: MUTED }}>
        <span>Token ID</span>
        <span className="font-mono text-white" title={tokenId}>
          {shortTokenId(tokenId)}
        </span>
        <button
          type="button"
          onClick={copy}
          aria-label="Copy token ID"
          className="grid place-items-center w-6 h-6 rounded-md bg-transparent border-0 cursor-pointer"
          style={{ color: copied ? '#A1FF8B' : MUTED }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
      </div>
      {(date || facts?.deployer || facts?.contract || facts?.holders != null) && (
        <div className="text-[11px] break-all" style={{ color: MUTED }}>
          {[
            date && `Deployed ${date}`,
            facts?.deployer
              ? `by ${shortAddress(facts.deployer)}`
              : facts?.contract
                ? `as a ${facts.contract} contract`
                : null,
            facts?.holders != null && `${facts.holders.toLocaleString('en-US')} holders`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      )}
      {links && (
        <div className="flex flex-wrap gap-1.5">
          {page &&
            (onTokenPage ? (
              <button type="button" onClick={copyLink} title={page.url} className={CHIP} style={CHIP_STYLE}>
                {linkCopied ? <Check size={11} aria-hidden /> : <Link2 size={11} aria-hidden />}{' '}
                {linkCopied ? 'Link copied' : 'Copy link'}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => navigate(page.route)}
                title={page.url}
                className={CHIP}
                style={CHIP_STYLE}
              >
                <ArrowUpRight size={11} aria-hidden /> Token page
              </button>
            ))}
          <button
            type="button"
            onClick={() => openOutside(links.deployTx)}
            title={links.deployTx}
            className={CHIP}
            style={CHIP_STYLE}
          >
            <ExternalLink size={11} aria-hidden /> Deploy tx
          </button>
        </div>
      )}
    </div>
  );
};
