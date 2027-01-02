import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ExternalLink, Lock } from 'lucide-react';
import { SendConfirmation } from '../../components/SendConfirmation';
import { useApprovedPayments } from '../../hooks/useApprovedPayments';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useTheme } from '../../hooks/useTheme';
import { BINDING_FEE_LABEL } from '../issuer/bindingFee';
import { checkSize, formatBytes, iconFile, notifyMinted, wocTxUrl } from '../mint/mint';
import { money, moneyWithSats, satsNote } from '../money/money';
import { requestChatRoom } from '../chat/nav';
import { bchatxFrameRoute } from '../chat/signLink';
import { openDappBrowser } from '../dappBrowser';
import { inscribeIcon } from '../tickets/mintTicket';
import { MAX_ICON_BYTES, TICKET_BLOCKED } from '../tickets/tickets';
import { FinishIndexing } from '../tokens/FinishIndexing';
import { showOnWallet } from '../tokens/indexFund';
import { deployToken, openRoomAfterMint } from '../tokens/mintToken';
import { ownTokens } from '../tokens/pendingIndexing';
import { RETURNS_BLOCK, hasReturnsWording } from '../tokens/returnsWording';
import { tokenCost, validateToken } from '../tokens/token';
import { cleanDesign, tokenIconDataUrl } from '../tokens/tokenIconArt';
import { PRIVATE_OFFERS_ENABLED, TOKEN_ROOMS_ENABLED } from '../storeBuild';
import {
  claimCard,
  isStale,
  loadCardStates,
  mintForm,
  mintValues,
  mintedOf,
  offerBody,
  offerGate,
  offerPriceSats,
  openAsks,
  parseOfferReply,
  releaseCard,
  reviewAnswers,
  saveCardState,
  type AskCard,
  type CardState,
  type MintAnswers,
  type MintTokenCard,
  type PrivateOfferCard,
} from './askCards';
import { cardIcon } from './cardIcon';
import { BPulse } from '../../components/BPulse';

/**
 * b's action cards under a reply (askCards.ts; owner, 7 Dec 2026). A lazy chunk behind FUNGIBLE_MINT_ENABLED in
 * AgentConversation, so a store build carries none of it (no fungible minting there, storeBuild.ts S8; no private
 * offers, PRIVATE_OFFERS_ENABLED). Money moves only through the wallet's own steps: the Mint a token confirm sheet and
 * deploy (as TokenMint.tsx), and for an offer bit-sign's private-offers route plus the room's sign-and-send, where the
 * wallet's swap sheet signs the seller's half.
 */
const GOLD = 'var(--bw-accent-hi)';
const PANEL = '#111317';
const LINE = '#2b2f36';
const MUTED = '#98A2B3';
const RED = '#ff6b6b';

export type BitsignCall = (method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => Promise<unknown>;

const group = (n: string) => {
  try {
    return BigInt(n).toLocaleString('en-US');
  } catch {
    return n;
  }
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)) || 'Something went wrong.';

const ActionCards = ({
  cards,
  account,
  rate,
  call,
}: {
  cards: AskCard[];
  account: string | null | undefined;
  /** USD per BSV (0 = unknown). */
  rate: number;
  call: BitsignCall;
}) => {
  const [states, setStates] = useState<Record<string, CardState>>(() => loadCardStates(account));
  useEffect(() => setStates(loadCardStates(account)), [account]);
  const update = (id: string, s: CardState) => {
    saveCardState(account, id, s);
    setStates((all) => ({ ...all, [id]: s }));
  };
  const minted = mintedOf(cards, states);
  return (
    <div className="mt-2 flex flex-col gap-2 whitespace-normal">
      {cards.map((c) =>
        c.kind === 'mint_token' ? (
          <MintCard key={c.id} card={c} state={states[c.id]} account={account} rate={rate} update={update} />
        ) : PRIVATE_OFFERS_ENABLED ? (
          <OfferCard
            key={c.id}
            card={c}
            state={states[c.id]}
            account={account}
            rate={rate}
            minted={minted}
            call={call}
            update={update}
          />
        ) : null,
      )}
    </div>
  );
};

const box = { background: PANEL, border: `1px solid ${LINE}` } as const;
const primary = { background: 'linear-gradient(135deg, #FFE27A, #E0A800)', color: '#1a1400' } as const;
const ghost = { border: `1px solid ${LINE}`, color: GOLD, background: 'transparent' } as const;
const btn = 'h-9 px-3 rounded-xl text-[13px] font-bold cursor-pointer disabled:opacity-50';

const MintCard = ({
  card,
  state,
  account,
  rate,
  update,
}: {
  card: MintTokenCard;
  state: CardState | undefined;
  account: string | null | undefined;
  rate: number;
  update: (id: string, s: CardState) => void;
}) => {
  const navigate = useNavigate();
  const { apiContext: wallet, chromeStorageService } = useServiceContext();
  const { apiContext, once } = useApprovedPayments(wallet);
  const { theme } = useTheme();
  const s = state && 'answers' in state ? state : undefined;
  const answers: MintAnswers = s?.answers ?? {};
  const [ticker, setTicker] = useState('');
  const [supply, setSupply] = useState('');
  const [icon, setIcon] = useState<File | null>(null);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<MintAnswers | null>(null);
  const [busy, setBusy] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  // An icon picked before an app restart is gone (files aren't kept): its ask comes back once.
  const effective: MintAnswers =
    answers.icon === 'picked' && !icon ? (({ icon: _gone, ...rest }) => rest)(answers) : answers;
  const asks = s?.phase === 'minted' || s?.phase === 'minting' ? [] : openAsks(card, effective);
  const answer = (a: Partial<MintAnswers>) =>
    update(card.id, { phase: 'asking', at: Date.now(), answers: { ...effective, ...a } });

  // The icon these answers mint with: an upload, a gold one made from the ticker, or none. Price and mint use the same.
  const iconFor = (ans: MintAnswers) => cardIcon(card, ans, icon);
  const iconBytes = (ans: MintAnswers) => iconFor(ans)?.size ?? 0;
  const costFor = (ans: MintAnswers) => tokenCost(iconBytes(ans), chromeStorageService.getCustomFeeRate(), rate);
  const shownCost = costFor(effective);

  // "Make one for me" (owner, 8 Dec 2026): a gold icon drawn here from the ticker it will mint with (what's typed in
  // the ticker ask counts), so the preview is the picture that gets inscribed. "Another" pages through the designs.
  const typedTicker = asks.includes('ticker') && ticker.trim() ? { ticker: ticker.trim() } : {};
  const previewTicker = mintValues(card, { ...effective, ...typedTicker }).ticker;
  const made = effective.icon === 'made';
  const design = cleanDesign(effective.iconDesign);
  const madeUrl = useMemo(() => (made ? tokenIconDataUrl(previewTicker, design) : ''), [made, previewTicker, design]);
  const [pickedUrl, setPickedUrl] = useState('');
  useEffect(() => {
    if (!icon) return setPickedUrl('');
    const url = URL.createObjectURL(icon);
    setPickedUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [icon]);
  const previewUrl = made ? madeUrl : effective.icon === 'picked' ? pickedUrl : '';
  const make = (n: number) => {
    setError('');
    answer({ icon: 'made', iconDesign: n });
  };

  const pickIcon = async (file: File | undefined) => {
    setError('');
    if (!file) return;
    if (!file.type.startsWith('image/')) return setError('Pick an image for the icon.');
    try {
      const small = await iconFile(file);
      const size = checkSize(small.size, MAX_ICON_BYTES);
      if (!size.ok) return setError(size.message);
      setIcon(small);
      answer({ icon: 'picked' });
    } catch (e) {
      setError(errText(e));
    }
  };

  /** Review: what's typed in an open ask counts, anything still open takes its default. */
  const review = (auto: boolean) => {
    setError('');
    const typed = {
      ...(asks.includes('ticker') && ticker.trim() ? { ticker: ticker.trim() } : {}),
      ...(asks.includes('supply') && supply.trim() ? { supply: supply.trim() } : {}),
    };
    const ans = reviewAnswers(card, effective, typed, auto);
    const form = mintForm(card, ans);
    const err = validateToken(form) ?? (hasReturnsWording(form.name) ? RETURNS_BLOCK : null);
    if (err) return setError(err);
    setConfirm(ans);
  };

  const mint = async (ans: MintAnswers) => {
    if (!claimCard(account, card.id)) return setConfirm(null);
    const form = mintForm(card, ans);
    if (validateToken(form) === TICKET_BLOCKED) {
      releaseCard(card.id);
      setConfirm(null);
      return setError(TICKET_BLOCKED);
    }
    const cost = costFor(ans);
    // Saved before anything is signed: a reopened chat never offers this mint again while it may be running.
    update(card.id, { phase: 'minting', at: Date.now(), answers: ans });
    setBusy('Minting…');
    try {
      const file = iconFor(ans);
      const iconOutpoint = file ? await inscribeIcon(apiContext, file, form.ticker, 'token') : null;
      const token = await deployToken(apiContext, form, { icon: iconOutpoint, feeSats: cost.feeSats, curve: null });
      void showOnWallet(chromeStorageService, token.tokenId);
      notifyMinted();
      update(card.id, {
        phase: 'minted',
        at: Date.now(),
        answers: ans,
        tokenId: token.tokenId,
        ticker: token.ticker,
        supply: token.supply,
      });
      setConfirm(null);
      // A store build has no token rooms; a failed open is fine (opening it from Chat creates it).
      void openRoomAfterMint(apiContext, token);
    } catch (e) {
      update(card.id, { phase: 'failed', at: Date.now(), answers: ans, error: errText(e) });
      setConfirm(null);
    } finally {
      releaseCard(card.id);
      setBusy('');
    }
  };

  const v = mintValues(card, s?.phase === 'minted' ? s.answers : effective);
  const head = (
    <>
      <p className="m-0 text-[11px] font-semibold uppercase tracking-wide" style={{ color: MUTED }}>
        New token
      </p>
      <p className="m-0 mt-0.5 text-[15px] font-bold text-white break-words">{card.name}</p>
      <p className="m-0 text-[12px]" style={{ color: MUTED }}>
        ${v.ticker} · {group(v.supply)} supply · {card.decimals} decimals
        {effective.icon ? ' · icon' : ''}
      </p>
    </>
  );

  if (s?.phase === 'minted') {
    const openRoom = () => {
      requestChatRoom(`bsv21:${s.tokenId}`);
      navigate('/m/chat');
    };
    return (
      <div className="rounded-2xl p-3 flex flex-col gap-2" style={box}>
        {head}
        <p className="m-0 text-[13px] text-white">
          ${s.ticker} is minted: {group(s.supply)} in your wallet.
        </p>
        <a
          href={wocTxUrl(s.tokenId.split('_')[0]!)}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-1 break-all text-[11px]"
          style={{ color: GOLD }}
        >
          {s.tokenId} <ExternalLink size={11} />
        </a>
        {TOKEN_ROOMS_ENABLED && (
          <button type="button" onClick={openRoom} className={btn} style={primary}>
            Open its room
          </button>
        )}
        <FinishIndexing tokenId={s.tokenId} ticker={s.ticker} dismissible={false} justMinted exchangeRate={rate} />
      </div>
    );
  }

  const stale = isStale(state);
  const minting = (s?.phase === 'minting' && !stale) || !!busy;
  return (
    <div className="rounded-2xl p-3 flex flex-col gap-2" style={box}>
      {head}
      {stale && (
        <p className="m-0 text-[12px]" style={{ color: GOLD }}>
          The app closed while this was minting. Check Wallet for ${v.ticker} before minting it again.
        </p>
      )}
      {s?.phase === 'failed' && (
        <p className="m-0 text-[12px]" style={{ color: RED }}>
          {s.error}
        </p>
      )}
      {!minting && (
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            void pickIcon(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      )}
      {!minting &&
        asks.map((a) =>
          a === 'icon' ? (
            <div key={a} className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={() => make(0)} className={`${btn} flex-1`} style={ghost}>
                Make one for me
              </button>
              <button type="button" onClick={() => fileRef.current?.click()} className={btn} style={ghost}>
                Upload
              </button>
              <button type="button" onClick={() => answer({ icon: null })} className={btn} style={ghost}>
                Skip
              </button>
            </div>
          ) : (
            <div key={a} className="flex items-center gap-2">
              <input
                className="flex-1 min-w-0 h-9 rounded-xl px-3 text-[13px] outline-none border bg-transparent text-white"
                style={{ borderColor: LINE }}
                aria-label={a === 'ticker' ? 'Ticker' : 'Supply'}
                placeholder={a === 'ticker' ? `Ticker ($${card.ticker})` : `Supply (${group(card.supply)})`}
                inputMode={a === 'supply' ? 'numeric' : undefined}
                maxLength={a === 'ticker' ? 32 : 40}
                value={a === 'ticker' ? ticker : supply}
                onChange={(e) =>
                  a === 'ticker'
                    ? setTicker(e.target.value.toUpperCase().replace(/^\$/, ''))
                    : setSupply(e.target.value)
                }
                onBlur={() => {
                  const t = (a === 'ticker' ? ticker : supply).trim();
                  if (t) answer(a === 'ticker' ? { ticker: t } : { supply: t });
                }}
              />
              <button type="button" onClick={() => answer({ [a]: null })} className={btn} style={ghost}>
                Skip
              </button>
            </div>
          ),
        )}
      {!minting && previewUrl && (
        <div className="flex items-center gap-2">
          <img
            src={previewUrl}
            alt={`$${previewTicker} icon`}
            width={48}
            height={48}
            className="h-12 w-12 shrink-0 rounded-xl object-cover"
          />
          <div className="flex flex-1 flex-wrap gap-2">
            {made ? (
              <button type="button" onClick={() => make(design + 1)} className={btn} style={ghost}>
                Another
              </button>
            ) : (
              <button type="button" onClick={() => make(0)} className={btn} style={ghost}>
                Make one for me
              </button>
            )}
            <button type="button" onClick={() => fileRef.current?.click()} className={btn} style={ghost}>
              Upload
            </button>
            <button type="button" onClick={() => answer({ icon: null })} className={btn} style={ghost}>
              No icon
            </button>
          </div>
        </div>
      )}
      {!minting && (
        <p className="m-0 text-[11px]" style={{ color: MUTED }}>
          Network fee {money(shownCost.networkSats, rate)}
          {shownCost.feeSats > 0 ? ` · mint fee (1%) ${money(shownCost.feeSats, rate)}` : ''}
          {shownCost.bindingSats ? ` · ${BINDING_FEE_LABEL} ${money(shownCost.bindingSats, rate)}` : ''}. Indexing is
          priced once the token is on chain.
        </p>
      )}
      {error && (
        <p className="m-0 text-[12px]" style={{ color: RED }}>
          {error}
        </p>
      )}
      {minting ? (
        <p className="m-0 flex items-center gap-1.5 text-[12px]" style={{ color: GOLD }}>
          <BPulse size={13} /> {busy || 'Minting…'}
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => review(false)} className={`${btn} flex-1`} style={primary}>
            Mint for {money(shownCost.totalSats, rate)}
          </button>
          {asks.length > 0 && (
            <button type="button" onClick={() => review(true)} className={btn} style={ghost}>
              Mint on auto
            </button>
          )}
        </div>
      )}
      {confirm && (
        <MintConfirm
          ticker={mintValues(card, confirm).ticker}
          supply={mintValues(card, confirm).supply}
          iconSize={iconBytes(confirm)}
          cost={costFor(confirm)}
          rate={rate}
          theme={theme}
          busy={!!busy}
          onConfirm={(id) => void once(() => mint(confirm), id)}
          onCancel={() => !busy && setConfirm(null)}
        />
      )}
    </div>
  );
};

/** The Mint a token confirm sheet, with the same lines as TokenMint.tsx: nothing is signed before Confirm. */
const MintConfirm = ({
  ticker,
  supply,
  iconSize,
  cost,
  rate,
  theme,
  busy,
  onConfirm,
  onCancel,
}: {
  ticker: string;
  supply: string;
  iconSize: number;
  cost: ReturnType<typeof tokenCost>;
  rate: number;
  theme: ReturnType<typeof useTheme>['theme'];
  busy: boolean;
  onConfirm: (approval: string) => void;
  onCancel: () => void;
}) => (
  <SendConfirmation
    show
    theme={theme}
    lineItems={[
      // SendConfirmation truncates labels over 16 characters: keep them short.
      { address: `$${ticker}`.slice(0, 16), amount: `${group(supply)} tokens` },
      ...(iconSize ? [{ address: 'Icon', amount: formatBytes(iconSize) }] : []),
      { address: 'Network fee', amount: money(cost.networkSats, rate) },
      ...(cost.feeSats > 0 ? [{ address: 'Mint fee (1%)', amount: money(cost.feeSats, rate) }] : []),
      ...(cost.bindingSats ? [{ address: BINDING_FEE_LABEL, amount: money(cost.bindingSats, rate) }] : []),
    ]}
    total={moneyWithSats(cost.totalSats, rate)}
    isProcessing={busy}
    onConfirm={onConfirm}
    onCancel={onCancel}
  />
);

/** A just-minted token can take a block before bit-sign can read it: say so with the server's words. */
const offerError = (e: unknown) => {
  const m = errText(e);
  return /couldn't read that token/i.test(m) ? `${m} A new token can take a block to show up.` : m;
};

const OfferCard = ({
  card,
  state,
  account,
  rate,
  minted,
  call,
  update,
}: {
  card: PrivateOfferCard;
  state: CardState | undefined;
  account: string | null | undefined;
  rate: number;
  minted: { tokenId: string; supply: string } | null;
  call: BitsignCall;
  update: (id: string, s: CardState) => void;
}) => {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const gate = offerGate(card, minted, card.afterMint ? [] : ownTokens(account ?? undefined), rate);
  const qty = gate.kind === 'ready' ? gate.qty : card.qty;
  const amount = qty
    ? `${group(qty)} $${card.ticker}${card.pct ? ` (${card.pct}%)` : ''}`
    : `${card.pct}% of $${card.ticker}`;
  const sats = offerPriceSats(card.price, rate);
  const s = state && !('answers' in state) ? state : undefined;
  const stale = isStale(state);

  const send = async () => {
    if (gate.kind !== 'ready' || !claimCard(account, card.id)) return;
    update(card.id, { phase: 'sending', at: Date.now() });
    setBusy(true);
    try {
      const sent = parseOfferReply(await call('POST', '/api/bitsign/private-offers', offerBody(card, gate)));
      update(card.id, { phase: 'sent', at: Date.now(), ...sent });
    } catch (e) {
      update(card.id, { phase: 'failed', at: Date.now(), error: offerError(e) });
    } finally {
      releaseCard(card.id);
      setBusy(false);
    }
  };

  // The room's page in the bApp frame (as the room banner's Open), where the wallet signs its half and sends it.
  const openRoom = (url: string) => {
    const route = bchatxFrameRoute(url);
    if (route) return navigate(route);
    if (url) return void openDappBrowser(url).catch((e) => console.error('[askb offer]', e));
    navigate('/m/chat');
  };

  return (
    <div className="rounded-2xl p-3 flex flex-col gap-2" style={box}>
      <p className="m-0 text-[11px] font-semibold uppercase tracking-wide" style={{ color: MUTED }}>
        Private offer
      </p>
      <p className="m-0 text-[14px] font-bold text-white break-words">
        {amount} to {card.toLabel} for {card.priceText}
      </p>
      {sats !== null && !('sats' in card.price) && (
        <p className="m-0 text-[11px]" style={{ color: MUTED }}>
          {satsNote(sats, rate) || `${sats.toLocaleString('en-US')} sats`}
        </p>
      )}
      {s?.phase === 'sent' ? (
        <>
          <p className="m-0 text-[12px] text-white">
            It's in your chat with {s.recipient ? `$${s.recipient}` : card.toLabel}. Sign it there to send it.
          </p>
          <button type="button" onClick={() => openRoom(s.roomUrl)} className={btn} style={primary}>
            Sign and send
          </button>
        </>
      ) : busy || (s?.phase === 'sending' && !stale) ? (
        <p className="m-0 flex items-center gap-1.5 text-[12px]" style={{ color: GOLD }}>
          <BPulse size={13} /> Making the offer…
        </p>
      ) : gate.kind === 'locked' ? (
        <p className="m-0 flex items-center gap-1.5 text-[12px]" style={{ color: MUTED }}>
          <Lock size={12} /> Unlocks after the mint
        </p>
      ) : gate.kind === 'no-token' ? (
        <p className="m-0 text-[12px]" style={{ color: MUTED }}>
          ${card.ticker} isn't in this wallet yet.
        </p>
      ) : gate.kind === 'no-amount' ? (
        <p className="m-0 text-[12px]" style={{ color: MUTED }}>
          Tell b how many ${card.ticker} to offer.
        </p>
      ) : gate.kind === 'no-rate' ? (
        <p className="m-0 text-[12px]" style={{ color: MUTED }}>
          Getting the BSV price…
        </p>
      ) : (
        <>
          {stale && (
            <p className="m-0 text-[12px]" style={{ color: GOLD }}>
              The app closed while this was being made. Check your chat with {card.toLabel} before making it again.
            </p>
          )}
          {s?.phase === 'failed' && (
            <p className="m-0 text-[12px]" style={{ color: RED }}>
              {s.error}
            </p>
          )}
          <button type="button" onClick={() => void send()} className={btn} style={primary}>
            Make the offer to {card.toLabel}
          </button>
        </>
      )}
    </div>
  );
};

export default ActionCards;
