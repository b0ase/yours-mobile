import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { markSiteConnected } from '../../mobile/theme/connectSiteTheme';
import { motion } from 'framer-motion';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { useAccountNames } from '../../mobile/names/accountNames';
import { identityRowText } from '../../mobile/names/identityText';
import { keyFingerprint } from '../../mobile/wallet/identityLine';
import { useSnackbar } from '../../hooks/useSnackbar';
import { useServiceContext } from '../../hooks/useServiceContext';
import { sendMessageAsync } from '../../utils/chromeHelpers';
import { confirmUsbForApproval } from '../../services/usbPresence';
import {
  actionLabelOf,
  ALLOWANCE_CHOICES_USD,
  buildSheetModel,
  DEFAULT_ALLOWANCE_USD,
  originHost,
  isKeyLinkRequest,
  isCertificateCallRequest,
  isCertificateDelete,
  isOneUseRequest,
  sheetCanTrust,
  sheetAnswer,
  sheetHash,
  sheetView,
  shownItems,
  UP_TO_WHOLE_BALANCE,
  type SheetChoice,
  type BundleRequest,
} from '../../services/permissionBundle';
import type { MintSheet } from '../../services/pinnedMint';
import {
  approvalKindForSheet,
  lineParts,
  nothingTicked,
  sheetTitleText,
  siteName,
  withoutSuffix,
} from '../../services/approvalKind';
import { ApprovalCard, Check, Chip, Cross, Info, SiteTile } from '../../components/approval/ApprovalCard';
import { CARD } from '../../components/approval/cardTheme';
import { CarefulHero, ConnectHero, PayHero, SignInHero } from '../../components/approval/ApprovalHeroes';
import { useSheetPrice } from '../../components/DollarAmount';
import { EnvelopePresets } from '../../components/approval/EnvelopePresets';
import { envelopePerSpendLimit, envelopeUsdText } from '../../services/envelopes';
import { usdToSats } from '../../services/streamGrants';
import { rowSeen, textProbe, useChoiceSteps } from './choiceSteps';
import { APPEAR_HOLD_MS, escapeDenies, holdsOnAppear, sheetControls } from './sheetControls';
import { SEAL_BUTTON, SEAL_SITE_SUB, SealHero, SealSheetBody, SealTitle } from './SealSheetBody';
import { PaymentRecipients } from './PaymentRecipients';
import { ENVELOPES_ENABLED } from '../../mobile/storeBuild';
import { subscribedSiteCount } from '../../services/stoppedSites';
import { blockSiteLabel, siteSubs } from '../../mobile/pots/stopSiteSubs';
import { dollarsFirst, dollarsInline } from '../../utils/dollarsFirst';

/**
 * One sheet per action (docs/ONE-SHEET-PERMISSIONS.md §3c): everything a site asks for in one action,
 * in plain words, ticked by default (risky lines never are), with one button. Used in the side panel,
 * the prompt window, the in-page sheet and the phone overlay alike: all of them load prompt.html.
 */
export type BundlePayload = {
  bundleID: string;
  originator: string;
  items: BundleRequest[];
  /** A pinned site's paid action (services/pinnedMint.ts): one sheet with these words, no allowance, no trust. */
  mint?: MintSheet;
};

type Allowance = {
  usdPerBsv?: number;
  existingSats?: number;
  defaultUsd: number;
  /** Monthly allowances are on (services/allowanceFlag.ts); off by default, envelopes instead. */
  allowances?: boolean;
  /** The site's envelope (services/envelopes.ts): offered on its pay sheet, with what it holds now. */
  envelope?: { offer: boolean; balanceSats?: number; presetsUsd: readonly number[] };
};

const fmtUsd = (usd: number) => (usd < 1 ? `${Math.round(usd * 100)}¢` : `$${usd.toFixed(2)}`);

/** How long a refused answer's message stays up before the sheet moves on (the background leaves the window open). */
export const ANSWER_ERROR_HOLD_MS = 3000;

export const BundleSheet = (props: {
  request: BundlePayload;
  onResponse: () => void;
  /** In-page sheet: buttons stay off until the sheet is confirmed visible (clickjacking guard). */
  armed?: boolean;
}) => {
  const { request, onResponse, armed = true } = props;
  const { handleSelect, hideMenu } = useBottomMenu();
  const { addSnackbar } = useSnackbar();
  const { chromeStorageService } = useServiceContext();
  // Which account is signing (owner, 11 Oct 2026): "$handle · 033622…3ed4", the same fingerprint the card shows,
  // so a user can match it with what the site displays.
  const signer = chromeStorageService.getCurrentAccountObject().account;
  const signerNames = useAccountNames(
    signer?.addresses?.identityAddress,
    signer?.name ?? '',
    signer?.settings?.socialProfile?.displayName ?? '',
    false,
  );
  const signerTag = identityRowText(signerNames.displayName, signerNames.paymail, signerNames.handle).tag;
  const signerFingerprint = keyFingerprint(signer?.pubKeys?.identityPubKey);
  const model = useMemo(() => buildSheetModel(request), [request]);

  // Ticks keyed by requestID, so a line that joins live gets its own (unticked) tick without resetting the rest.
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  // A line joined: hold the buttons for a moment so a tap already on its way cannot land on the new set.
  const [hold, setHold] = useState(false);
  const shownCount = useRef(request.items.length);
  useEffect(() => {
    if (request.items.length === shownCount.current) return;
    shownCount.current = request.items.length;
    setHold(true);
    const t = setTimeout(() => setHold(false), 1000);
    return () => clearTimeout(t);
  }, [request.items.length]);
  // First touch freezes the sheet: anything arriving after it gets its own sheet.
  const frozen = useRef(false);
  const freeze = () => {
    if (frozen.current) return;
    frozen.current = true;
    sendMessageAsync({ action: 'BUNDLE_SHEET_FREEZE', bundleID: request.bundleID }).catch(() => undefined);
  };
  const isChecked = (id: string, dflt: boolean) => checked[id] ?? dflt;

  const [allowance, setAllowance] = useState<Allowance | undefined>();
  const [allowanceUsd, setAllowanceUsd] = useState<number>(DEFAULT_ALLOWANCE_USD);
  const [allowanceOn, setAllowanceOn] = useState(true);
  // Opt-in: a pay sheet pays this payment; putting money in the envelope is the user's own choice.
  const [envelopeUsd, setEnvelopeUsd] = useState(0);
  const [remember, setRemember] = useState(true);
  // "Don't ask again": later sign-in, signing and basket requests from this site need no sheet.
  const canTrust = useMemo(() => sheetCanTrust(request), [request]);
  const [trustSite, setTrustSite] = useState(true);
  // Owner, 26 Oct 2026: nothing is hidden. Every line and its tick is on the sheet, in plain view, so the ticks decide
  // as drawn (detailsSeen). The careful card already draws every line on its face and keeps its scroll-to-read gate.
  const [detailsSeen] = useState(() => approvalKindForSheet(model) !== 'careful');
  const [busy, setBusy] = useState(false);
  const [usbError, setUsbError] = useState('');

  useEffect(() => {
    handleSelect('bsv');
    hideMenu();
  }, [handleSelect, hideMenu]);

  useEffect(() => {
    sendMessageAsync<{ success: boolean; data?: Allowance }>({
      action: 'GET_BUNDLE_ALLOWANCE',
      originator: request.originator,
    })
      .then((res) => {
        if (!res?.success || !res.data) return;
        setAllowance(res.data);
        setAllowanceUsd(res.data.defaultUsd);
      })
      .catch(() => undefined);
  }, [request.originator]);

  // How many subscriptions Block would stop, for its button.
  const [subs, setSubs] = useState(() => siteSubs(request.originator).length);
  useEffect(() => {
    void subscribedSiteCount(chrome.storage.local, request.originator)
      .then((n) => n && setSubs(n))
      .catch(() => undefined);
  }, [request.originator]);

  // The allowance line shows when the price is known and the site has none yet.
  // A mint sheet is for this one mint: never an allowance or "don't ask again" (the background enforces it too).
  const mint = request.mint && model.payment && model.lines.every((l) => !l.risky) ? request.mint : undefined;
  // bit-sign's sign-and-seal (services/sealPass.ts): the wallet's own one Seal sheet, alone on the sheet. If anything
  // else joined it, the ordinary lines show instead (and the Allow covers only what is on screen, as always).
  const seal = request.items.length === 1 ? request.items[0].seal : undefined;
  // Pay in the moment (owner, 24 Oct 2026): these sheets never offer a monthly allowance.
  const showAllowance = false as boolean;
  // "Put $X in <site>'s envelope" / "Top up the envelope": a payment from a micropayments site, or one with an envelope.
  // Store builds never offer an envelope (storeBuild.ts ENVELOPES_ENABLED).
  const envelope = ENVELOPES_ENABLED && !mint && model.payment && allowance?.usdPerBsv ? allowance.envelope : undefined;
  const showEnvelope = !!envelope?.offer;
  // Dollars first (owner, 24 Oct 2026): the site's allowance rate when the background sent one, else the live price.
  const price = useSheetPrice(allowance?.usdPerBsv);
  // A BRC-177 prefunding for a send-all action: its number leaves that output out (permissionBundle.ts prefundsSendAll).
  const payAmount = model.payment?.everythingLeft
    ? { main: 'Everything left', sub: UP_TO_WHOLE_BALANCE }
    : model.payment
      ? dollarsFirst(model.payment.satoshis, price)
      : undefined;

  const send = async (choice: SheetChoice) => {
    const approve = choice === 'allow';
    setBusy(true);
    setUsbError('');
    try {
      if (approve) {
        const usb = await confirmUsbForApproval(chromeStorageService);
        if (!usb.ok) {
          setUsbError(usb.message);
          setBusy(false);
          return;
        }
      }
      if (approve) markSiteConnected(request.originator); // its sheets may now wear its theme (docs/SITE-THEME.md)
      const answer = sheetAnswer(model, choice, checked, detailsSeen, view);
      const res = await sendMessageAsync<{ success?: boolean; error?: string }>({
        action: 'BUNDLE_PERMISSION_RESPONSE',
        seenHash: seenHash(choice),
        seenIDs: seenItems(choice).map((r) => r.requestID),
        bundleID: request.bundleID,
        decisions: answer.decisions,
        // Allow was tapped: an unticked new-site identity line is the person's choice (services/siteIdentity.ts).
        approved: choice === 'allow',
        // Not now to a card with nothing but unticked lines leaves them unticked just the same (leftUnticked.ts).
        leftUnticked: choice === 'notNow' && !careful && noneTicked,
        allowanceUsd: answer.mayStore && showAllowance && allowanceOn ? allowanceUsd : 0,
        envelopeUsd: answer.mayStore && showEnvelope ? envelopeUsd : 0,
        remember: answer.mayStore && remember,
        trustSite: !mint && !seal && answer.mayStore && remember && canTrust && trustSite,
        block: answer.block,
      });
      if (res && res.success === false && res.error) {
        // e.g. "This request changed while you were answering…": leave it on screen long enough to read.
        addSnackbar(res.error, 'error');
        await new Promise((r) => setTimeout(r, ANSWER_ERROR_HOLD_MS));
      }
      onResponse();
    } catch (error) {
      addSnackbar(error instanceof Error ? error.message : String(error), 'error');
      setBusy(false);
    }
  };

  const kind = approvalKindForSheet(model);
  const careful = kind === 'careful';
  // Each new sheet (a queued one promoted into this window included) holds Allow briefly on pay and red cards.
  const [appearing, setAppearing] = useState(true);
  useEffect(() => {
    setAppearing(true);
    const t = setTimeout(() => setAppearing(false), APPEAR_HOLD_MS);
    return () => clearTimeout(t);
  }, [request.bundleID]);
  const held = hold || (appearing && holdsOnAppear(kind));
  const name = siteName(request.originator);
  const many = model.lines.length + (model.payment ? 1 : 0) > 1;
  const payLabel = model.payment?.everythingLeft
    ? UP_TO_WHOLE_BALANCE
    : model.payment
      ? dollarsInline(model.payment.satoshis, price)
      : '';
  const allowanceSetsUsd = showAllowance && allowanceOn && allowanceUsd > 0 ? allowanceUsd : 0;
  const reconnect = request.items.some((r) => r.reconnect);
  // A site framed by another asking for the first time inside it (services/frameAccess.ts).
  const framePair = request.items.find((r) => r.framePair)?.framePair;
  const primary = framePair
    ? 'Allow inside this site'
    : reconnect
      ? 'Reconnect'
      : mint
        ? `${mint.title.split(' ')[0]} · ${payLabel}`
        : seal
          ? SEAL_BUTTON
          : kind === 'post'
            ? model.payment
              ? `Allow & pay ${payLabel}`
              : 'Allow posting'
            : kind === 'signonce'
              ? request.items[0]?.usageType === 'hmac' || request.items[0]?.oneUseCall === 'decrypt'
                ? 'Allow once'
                : 'Sign once'
              : kind === 'private'
                ? 'Allow'
                : kind === 'signin'
                  ? 'Connect and sign in'
                  : kind === 'pay'
                    ? model.mode === 'connectAndPay'
                      ? `Connect & pay ${payLabel}`
                      : `Pay ${payLabel}`
                    : many
                      ? 'Allow all'
                      : 'Connect';
  // A requested line left unticked is named on the button (owner, 26 Oct 2026: Connect silently left "bchat
  // documents" ungranted). Display only: the decisions are the ticks as drawn.
  const lineTicked = (i: number) => isChecked(model.lines[i].requestID, model.lines[i].checked);
  const leftOut = withoutSuffix(model.lines, lineTicked);
  const nextAllowance = () => {
    const i = ALLOWANCE_CHOICES_USD.indexOf(allowanceUsd as (typeof ALLOWANCE_CHOICES_USD)[number]);
    const next = ALLOWANCE_CHOICES_USD[(i + 1) % ALLOWANCE_CHOICES_USD.length];
    setAllowanceUsd(next);
    setAllowanceOn(next > 0);
  };
  const riskyLines = model.lines.filter((l) => l.risky);
  // Ticks to make (owner, 27 Dec 2026): a card with a line that starts unticked, and every careful card with lines, is
  // laid out in steps that fit the window (choiceSteps.ts). The rows come first, the hero and extras give way, and
  // whatever does not fit goes on the next numbered step, never below the buttons.
  const stepped = !(seal && !careful) && (careful ? model.lines.length > 0 : model.lines.some((l) => !l.checked));
  // Unticked first, as before; a line that joined live goes last, so nothing moves under a finger.
  const rowLines = useMemo(() => {
    const first = model.lines.filter((l) => !l.isNew && (careful ? l.risky : !l.checked));
    const rest = model.lines.filter((l) => !l.isNew && !first.includes(l));
    return [...first, ...rest, ...model.lines.filter((l) => l.isNew)];
  }, [model, careful]);
  const [pane, setPane] = useState<string | null>(null); // Details: 'all', or one line's requestID
  const rowsRef = useRef<HTMLDivElement>(null);
  const hasIntro = stepped && (careful || !!model.payment || kind === 'post');
  const blockIds = useMemo(
    () => [...(hasIntro ? ['intro'] : []), ...rowLines.map((l) => l.requestID)],
    [hasIntro, rowLines],
  );
  const steps = useChoiceSteps({ on: stepped, ids: blockIds, rows: rowsRef, paused: pane !== null });
  const lastStep = steps.step === steps.count - 1;
  // Next and Allow share a spot: a double tap on Next must not land on Allow.
  const [stepHold, setStepHold] = useState(false);
  useEffect(() => {
    if (!stepHold) return;
    const t = setTimeout(() => setStepHold(false), APPEAR_HOLD_MS);
    return () => clearTimeout(t);
  }, [stepHold, steps.step]);
  const goStep = (to: number) => {
    setStepHold(true);
    steps.go(to);
  };
  const disabled = busy || !armed || held || stepHold;
  // Every line a tap can grant is on the face (owner: never approve something the user can't read).
  // Lines whose row has been fully on screen (above the buttons). Allow waits until every line on a stepped card was;
  // on the careful card a line never on screen is also never granted (sheetView.hidden).
  const [seenLines, setSeenLines] = useState<ReadonlySet<string>>(() => new Set());
  const edges = useRef(new Map<string, { top?: boolean; bottom?: boolean }>());
  const { measured, step: stepNow } = steps;
  useEffect(() => {
    const scroller = rowsRef.current?.closest<HTMLElement>('[data-approval-scroll]');
    if (!stepped || pane !== null || !scroller) return;
    const check = () => {
      const choices = scroller.querySelector('[data-testid="approval-choices"]');
      const area = {
        top: Math.max(scroller.getBoundingClientRect().top, 0),
        bottom: Math.min(choices ? choices.getBoundingClientRect().top : window.innerHeight, window.innerHeight),
      };
      const seen: string[] = [];
      scroller.querySelectorAll<HTMLElement>('[data-line-id]').forEach((el) => {
        const id = el.dataset.lineId ?? '';
        const e = edges.current.get(id) ?? {};
        edges.current.set(id, e);
        if (rowSeen(el.getBoundingClientRect(), area, e)) seen.push(id);
      });
      setSeenLines((prev) => (seen.every((id) => prev.has(id)) ? prev : new Set([...prev, ...seen])));
    };
    check();
    const t = setTimeout(check, 700); // after the entry animation
    scroller.addEventListener('scroll', check, { passive: true });
    window.addEventListener('resize', check);
    return () => {
      clearTimeout(t);
      scroller.removeEventListener('scroll', check);
      window.removeEventListener('resize', check);
    };
  }, [stepped, model, measured, stepNow, steps.count, pane]);
  const view = sheetView(model, careful, careful && !detailsSeen ? seenLines : undefined, kind);
  // "Allow" waits until every line has been on screen.
  const mustRead = stepped && model.lines.some((l) => !seenLines.has(l.requestID));
  // Escape is "Not now" (N3-4). The latest send/busy are read through a ref so the listener is added once.
  const escapeRef = useRef({ busy, send });
  escapeRef.current = { busy, send };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!escapeDenies(e, escapeRef.current.busy)) return;
      e.preventDefault();
      void escapeRef.current.send('notNow');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // Live sheet: an Allow is bound to exactly the lines on screen (background checks the hash). A line not on
  // screen is never in it, so it can never be granted. Not now and Block decline everything, so they cover all.
  const seenItems = (choice: SheetChoice) => (choice === 'allow' ? shownItems(request.items, view) : request.items);
  const seenHash = (choice: SheetChoice) => sheetHash(seenItems(choice));

  const toggle = (id: string, dflt: boolean) => setChecked((c) => ({ ...c, [id]: !isChecked(id, dflt) }));
  const lineRow = (l: (typeof model.lines)[number], big = false) =>
    l.detailClosed && l.detail ? (
      // Outside the label, so opening Details never changes the tick.
      <div key={l.requestID}>
        {lineLabel(l, big)}
        <LineDetails detail={l.detail} />
      </div>
    ) : (
      lineLabel(l, big)
    );
  const lineLabel = (l: (typeof model.lines)[number], big: boolean) => (
    <label
      key={l.requestID}
      data-line-id={l.requestID}
      className="flex items-start gap-3 cursor-pointer"
      style={{
        minHeight: 44,
        padding: big ? '10px 14px' : '8px 0',
        borderRadius: big ? 14 : 0,
        background: big ? CARD.redChip : undefined,
        fontSize: 15,
      }}
    >
      <input
        type="checkbox"
        checked={isChecked(l.requestID, l.checked)}
        onChange={() => toggle(l.requestID, l.checked)}
        style={{ width: 22, height: 22, accentColor: l.risky ? CARD.red : CARD.gold, flexShrink: 0, marginTop: 1 }}
      />
      {/* Plain words first, large; the protocol / level / counterparty underneath, secondary (owner, 26 Oct 2026). */}
      <span className="flex flex-col min-w-0" style={{ gap: 2 }}>
        <span style={{ color: l.risky ? '#FF6B6B' : undefined, fontWeight: 600, lineHeight: 1.3 }}>{l.text}</span>
        {l.siteReason && (
          <span
            data-testid="line-site-reason"
            className="break-words"
            style={{ fontSize: 14, color: CARD.soft, lineHeight: 1.3 }}
          >
            The site says: “<bdi>{l.siteReason}</bdi>”
          </span>
        )}
        {l.notes?.map((n) => (
          <span
            key={n}
            data-testid="line-note"
            className="break-words"
            style={{ fontSize: 13, color: CARD.soft, lineHeight: 1.3 }}
          >
            {n}
          </span>
        ))}
        {l.detail && !l.detailClosed && (
          <span className="break-all" style={{ fontSize: 12, color: CARD.muted }}>
            {l.detail}
          </span>
        )}
      </span>
    </label>
  );

  // One row on a stepped card: a short plain line, what follows from it under it, the tick, and Details closed.
  const stepRow = (l: (typeof model.lines)[number]) => {
    const [head, rest] = lineParts(l.text, request.originator);
    // No room for a site's own long words even alone on its step: they open with the row's ⓘ, and the row says so.
    const closed = steps.squeeze >= 3;
    const { linePx } = steps;
    const spend = request.items.find((r) => r.requestID === l.requestID)?.type === 'spending';
    return (
      <div className="flex items-center" style={{ minHeight: 44, padding: '0 2px 0 12px' }}>
        <label
          data-line-id={l.requestID}
          className="flex items-center gap-3 cursor-pointer flex-1 min-w-0"
          style={{ minHeight: 44, padding: '5px 0' }}
        >
          <input
            type="checkbox"
            checked={isChecked(l.requestID, l.checked)}
            onChange={() => toggle(l.requestID, l.checked)}
            style={{ width: 22, height: 22, accentColor: l.risky ? CARD.red : CARD.gold, flexShrink: 0 }}
          />
          <span className="flex flex-col min-w-0" style={{ overflowWrap: 'anywhere', lineHeight: 1.25 }}>
            <span style={{ fontSize: linePx(15), fontWeight: 600, color: l.risky ? '#FF6B6B' : undefined }}>
              {head}
            </span>
            {rest && <span style={{ fontSize: linePx(12.5), color: CARD.soft }}>{rest}</span>}
            {l.siteReason && !closed && (
              <span data-testid="line-site-reason" style={{ fontSize: linePx(13), color: CARD.soft }}>
                The site says: “<bdi>{l.siteReason}</bdi>”
              </span>
            )}
            {!closed &&
              l.notes?.map((n) => (
                <span key={n} data-testid="line-note" style={{ fontSize: linePx(12.5), color: CARD.soft }}>
                  {n}
                </span>
              ))}
            {closed && (l.siteReason || l.notes?.length) && (
              <span style={{ fontSize: linePx(12.5), color: CARD.soft }}>
                {l.siteReason ? "The site's reason is in" : 'There is a note in'} Details ⓘ
              </span>
            )}
            {/* Where a second payment goes is never only behind Details. */}
            {spend && <span style={{ fontSize: linePx(12), color: CARD.soft }}>{l.detail}</span>}
          </span>
        </label>
        {l.detail && !spend && (
          <button
            type="button"
            aria-label={`Details: ${head}`}
            onClick={() => setPane(l.requestID)}
            className="flex items-center justify-center flex-shrink-0 border-0 bg-transparent cursor-pointer"
            style={{ width: 44, height: 44, color: CARD.muted }}
          >
            <Info />
          </button>
        )}
      </div>
    );
  };

  const signingAs = (signerTag || signerFingerprint) && (
    <span>
      <span style={{ color: CARD.gold }}>{signerTag || 'this account'}</span>
      {signerFingerprint && (
        <span className="font-mono" style={{ userSelect: 'none', fontSize: 12, color: CARD.muted }}>
          {' '}
          · {signerFingerprint}
        </span>
      )}
    </span>
  );

  // Everything the old sheet showed, behind "Details": per-line ticks, allowance, remember, trust, raw detail.
  const details = (
    <div className="flex flex-col" style={{ gap: 4 }}>
      {(signerTag || signerFingerprint) && (
        <p className="m-0" data-testid="signing-as" style={{ fontSize: 12 }}>
          Signing in as {signingAs}
        </p>
      )}
      {/* A new site's identity line stands on its own, first: what sharing means, in plain words (siteIdentity.ts). */}
      {!stepped && model.lines.filter((l) => l.identityShare).map((l) => lineRow(l))}
      {!stepped && model.lines.some((l) => !l.identityShare) && (
        <p className="m-0" style={{ fontSize: 13, fontWeight: 700, color: CARD.muted }}>
          This lets {name}:
        </p>
      )}
      {!stepped && model.lines.filter((l) => !l.identityShare).map((l) => lineRow(l))}
      {model.payment && (
        <p className="m-0" style={{ padding: '6px 0' }}>
          Pay <span style={{ color: CARD.gold, fontWeight: 600 }}>{payLabel}</span> now to {request.originator}
          {model.payment.description && <> &ldquo;{model.payment.description}&rdquo;</>}
        </p>
      )}
      {model.payment?.labels?.length ? (
        <p className="m-0" style={{ fontSize: 13, color: CARD.muted }} data-testid="payment-labels">
          Labels: {model.payment.labels.join(', ')}
        </p>
      ) : null}
      {showAllowance && (
        <div className="flex items-center gap-3" style={{ minHeight: 44 }}>
          <input
            type="checkbox"
            checked={allowanceOn && allowanceUsd > 0}
            onChange={() => {
              if (allowanceUsd === 0) setAllowanceUsd(DEFAULT_ALLOWANCE_USD);
              setAllowanceOn(!(allowanceOn && allowanceUsd > 0));
            }}
            style={{ width: 18, height: 18, accentColor: CARD.gold, flexShrink: 0 }}
            aria-label="Monthly allowance"
          />
          <span className="flex-1">
            {allowanceUsd > 0
              ? `Spend up to ${fmtUsd(allowanceUsd)} a month without asking`
              : 'Ask me before every payment'}
          </span>
          <button
            type="button"
            className="border-0 bg-transparent underline"
            style={{ color: CARD.gold, minHeight: 44, padding: '0 4px', fontSize: 13 }}
            onClick={nextAllowance}
          >
            change
          </button>
        </div>
      )}
      <label className="flex items-center gap-3 cursor-pointer" style={{ minHeight: 44 }}>
        <input
          type="checkbox"
          checked={remember}
          onChange={() => setRemember(!remember)}
          style={{ width: 18, height: 18, accentColor: CARD.gold, flexShrink: 0 }}
        />
        <span>Remember this site</span>
      </label>
      {!mint && canTrust && remember && (
        <label className="flex items-start gap-3 cursor-pointer" style={{ padding: '6px 0' }}>
          <input
            type="checkbox"
            checked={trustSite}
            onChange={() => setTrustSite(!trustSite)}
            style={{ width: 18, height: 18, accentColor: CARD.gold, flexShrink: 0, marginTop: 1 }}
          />
          <span>
            Don&apos;t ask again on {request.originator} for sign-in and signing.{' '}
            {allowance?.allowances
              ? 'Payments stay within the allowance;'
              : ENVELOPES_ENABLED
                ? 'Payments still ask, or use its envelope;'
                : 'Payments still ask;'}{' '}
            your personal details always ask.
          </span>
        </label>
      )}
      <ul className="m-0 mt-1 pl-4 break-all" style={{ fontSize: 11, color: CARD.muted }}>
        {model.payment && <li>pay: {model.payment.detail}</li>}
        <PaymentRecipients recipients={model.payment?.recipients} />
        {allowanceSetsUsd > 0 && <li>allowance: monthly spending cap for {request.originator}</li>}
      </ul>
    </div>
  );

  // Careful card: three choices (owner, 24 Oct 2026). The large, safe default is Not now (this request only);
  // Block this site really blocks (background stores a block record and revokes its grants).
  // Refusing never waits for the arm delay or a hold, only for an answer already being sent (N3-4).
  const { allowDisabled, denyDisabled } = sheetControls({ busy, armed, hold: held || stepHold, mustRead });
  // Nothing ticked: Allow would grant nothing, so it says what to do and stays off. Not when the person unticked a line
  // that started ticked: that Allow keeps their choice (services/siteIdentity.ts).
  const noneTicked =
    nothingTicked(model.lines, lineTicked) &&
    (careful || (!model.payment && !reconnect && !framePair && model.lines.every((l) => !l.checked)));
  const inPane = stepped && pane !== null;
  // A line that joined live and was left unticked is asked about next, on its own sheet (permissionBundle.ts).
  const newLeft = stepped && model.lines.some((l) => l.isNew && checked[l.requestID] === undefined);
  const said =
    (careful ? 'I trust it, allow' : leftOut && primary === 'Allow all' ? 'Allow' : primary) +
    (reconnect || mint || seal || !leftOut ? '' : model.payment && !careful ? `,${leftOut}` : leftOut) +
    (newLeft ? ', then ask about the new one' : '');
  const deny = { label: 'Not now', onClick: () => void send('notNow'), disabled: denyDisabled };
  const block = { label: blockSiteLabel(subs), onClick: () => void send('block'), disabled: denyDisabled };
  const allow = inPane
    ? { label: 'Back', onClick: () => setPane(null) }
    : !lastStep
      ? { label: 'Next', onClick: () => goStep(steps.step + 1), disabled: busy || stepHold }
      : {
          label: noneTicked ? 'Tick a line to allow' : said,
          onClick: () => void send('allow'),
          disabled: allowDisabled || noneTicked,
          busy,
        };

  const gold = (t: string) => <span style={{ color: CARD.gold }}>{t}</span>;
  // On a stepped card it moves into Details, so it never pushes a line off the screen.
  const envelopeOffer = ENVELOPES_ENABLED && showEnvelope && envelope && (
    <div className="flex flex-col" style={{ gap: 8 }} data-testid="envelope-offer">
      <span style={{ fontSize: 15, fontWeight: 600 }}>
        {envelope.balanceSats !== undefined ? (
          <>
            Top up the envelope
            <span style={{ fontSize: 13, fontWeight: 400, color: CARD.muted }}>
              {' '}
              · {dollarsInline(envelope.balanceSats, price)} left; this payment needs a sheet
            </span>
          </>
        ) : (
          <>
            {envelopeUsd > 0 ? `Also put ${envelopeUsdText(envelopeUsd)}` : 'Also put money'} in {gold(name)}
            &apos;s envelope?
          </>
        )}
      </span>
      <EnvelopePresets
        presetsUsd={envelope.presetsUsd}
        value={envelopeUsd}
        onChange={setEnvelopeUsd}
        allowNone
        disabled={disabled}
      />
      <span style={{ fontSize: 12, color: CARD.muted }}>
        Stays in your wallet. Payments from {name} of up to a tenth of it come out without asking; Coin return any time.
      </span>
    </div>
  );
  let hero: ReactNode;
  let title: ReactNode;
  let body: ReactNode = null;
  let siteSub: string | undefined;

  const satsText = (sats: number) => dollarsInline(sats, price);
  if (seal && kind !== 'careful') {
    // One approval for the whole seal (owner, 2 Nov 2026): SealSheetBody.tsx.
    hero = <SealHero seal={seal} />;
    siteSub = SEAL_SITE_SUB;
    title = <SealTitle seal={seal} />;
    body = <SealSheetBody seal={seal} feeText={satsText(seal.maxSats)} signingAs={signingAs || undefined} />;
  } else if (mint && kind !== 'careful') {
    // One button, one approval (owner, 24 Oct 2026): what will happen, then the price, then the button.
    hero = <PayHero amount={payAmount?.main ?? ''} sub={payAmount?.sub} />;
    siteSub = 'One approval for all of it';
    title = <>{gold(mint.title)}</>;
    body = (
      <div className="flex flex-col" style={{ gap: 8 }} data-testid="mint-sheet">
        <div className="flex items-center gap-2" style={{ fontSize: 15, fontWeight: 600 }} data-testid="mint-cost">
          <Check size={18} />
          Costs {satsText(mint.premiumSats)} + {satsText(mint.feeSats)} network fee
        </div>
        <div className="flex flex-wrap" style={{ gap: 8 }}>
          <Chip>
            <Check />
            Locked with your keys
          </Chip>
          <Chip>
            <Check />
            Only on {mint.site}
          </Chip>
          <Chip>
            <Check />
            Next payment asks again
          </Chip>
        </div>
      </div>
    );
  } else if (kind === 'careful') {
    // The words come first: the red card and "Check this carefully" carry the warning, without the big hero.
    hero = model.lines.length > 0 ? null : <CarefulHero />;
    siteSub = 'Check this carefully';
    const privileged = request.items.some((r) => r.privileged);
    const privateCert = riskyLines.some(
      (l) => request.items.find((r) => r.requestID === l.requestID)?.type === 'certificate',
    );
    const red = (t: string) => <span style={{ color: '#FF6B6B' }}>{t}</span>;
    // One-signature requests sharing a sheet (b-Aware, Limenelo, 13 Nov 2026): signatures other sites may take as you.
    // Key linkage reveals (services/keyLinkage.ts): they show how keys link to you, and can't be taken back.
    const linkage = request.items.some((r) => isKeyLinkRequest(r));
    // A site adding or deleting a certificate (services/certificateCalls.ts, b-Aware 908): asks every time.
    const certDelete = request.items.some((r) => isCertificateDelete(r));
    const certAdd = !certDelete && request.items.some((r) => isCertificateCallRequest(r));
    const shared = request.items.some(
      (r) => isOneUseRequest(r) && !isKeyLinkRequest(r) && !isCertificateCallRequest(r),
    );
    title = privileged ? (
      <>Wants {red('full control')} of your keys</>
    ) : privateCert ? (
      <>Wants your {red('private details')}</>
    ) : linkage ? (
      <>Wants to {red('show how your keys link')}</>
    ) : certDelete ? (
      <>Wants to {red('delete a certificate')}</>
    ) : certAdd ? (
      <>Wants to {red('add a certificate')}</>
    ) : shared ? (
      <>Wants a signature {red('other sites accept')}</>
    ) : (
      <>Wants {red('more than usual')}</>
    );
    // What to weigh, in a few words, above the first of the lines. Every careful card is laid out in steps.
    const warn = [
      ...(privileged ? ['Could move your money'] : []),
      ...(linkage ? ["Once shown, it can't be taken back"] : []),
      ...(certDelete ? ["Once deleted, your wallet can't bring it back"] : []),
      ...(shared ? ['Other sites could accept these as you'] : []),
      'Only allow apps you trust',
    ];
    const calm = [
      ...(linkage || certDelete || certAdd ? ['Asks every time'] : []),
      ...(shared ? ['Each one is just this once'] : []),
    ];
    body = (
      <div
        className="flex flex-col"
        style={{ gap: 3, fontSize: steps.linePx(13), lineHeight: 1.3 }}
        data-testid="careful-warning"
      >
        {warn.map((t) => (
          <span key={t} className="flex items-center gap-2">
            <Cross size={14} />
            {t}
          </span>
        ))}
        {calm.map((t) => (
          <span key={t} className="flex items-center gap-2" style={{ color: CARD.soft }}>
            <Check size={14} />
            {t}
          </span>
        ))}
      </div>
    );
  } else if (kind === 'pay') {
    hero = <PayHero amount={payAmount?.main ?? ''} sub={payAmount?.sub} />;
    siteSub = model.payment?.description || 'Asks you to pay';
    title = (
      <>
        Pay {gold(payLabel)} now to {gold(name)}
      </>
    );
    body = (
      <>
        <div className="flex items-center gap-3" style={{ padding: 14, borderRadius: 16, background: CARD.chip }}>
          <SiteTile site={request.originator} size={44} />
          <div className="flex flex-col min-w-0" style={{ gap: 2, lineHeight: 1.25 }}>
            <span className="truncate" style={{ fontSize: 15, fontWeight: 600 }}>
              To {request.originator}
            </span>
            <span className="truncate" style={{ fontSize: 13, color: CARD.muted }}>
              {model.payment?.description ? `“${model.payment.description}”` : 'Straight from your wallet'}
            </span>
            {model.payment?.labels?.length ? (
              <span className="truncate" style={{ fontSize: 12, color: CARD.muted }} data-testid="payment-labels">
                Labels: {model.payment.labels.join(', ')}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex items-center gap-2" style={{ fontSize: 14, color: CARD.soft }}>
          <Check size={18} />
          {allowanceSetsUsd > 0
            ? `Then up to ${fmtUsd(allowanceSetsUsd)} a month without asking`
            : ENVELOPES_ENABLED && envelopeUsd > 0
              ? `Then payments up to ${dollarsInline(
                  envelopePerSpendLimit(
                    (envelope?.balanceSats ?? 0) + usdToSats(envelopeUsd, allowance?.usdPerBsv ?? 0),
                  ),
                  price,
                )} each come out of the envelope`
              : 'Every payment asks you first'}
        </div>
        {envelopeOffer}
      </>
    );
  } else if (kind === 'post') {
    // One sheet for a site's first post (identity basket, post signature, the post's cost). The amount is plain
    // text, never themed or hidden (one-sheet rule).
    hero = <ConnectHero site={request.originator} />;
    siteSub = 'Wants to post for you';
    title = <>Allow {gold(name)} to post for you</>;
    body = (
      <>
        <div className="flex flex-wrap" style={{ gap: 8 }}>
          <Chip>
            <Check />
            Post and like as you
          </Chip>
          <Chip>
            <Check />
            Nothing else moves
          </Chip>
        </div>
        <div className="flex items-center gap-2" style={{ fontSize: 14 }} data-testid="post-cost">
          <Check size={18} />
          {payAmount ? (
            <span className="flex flex-col">
              <span>
                This post costs{' '}
                <span style={{ fontSize: 20, fontWeight: 800, color: CARD.gold }}>{payAmount.main}</span>
              </span>
              <span style={{ fontSize: 12, color: CARD.muted }}>{payAmount.sub}</span>
            </span>
          ) : allowanceSetsUsd > 0 ? (
            `Posts cost a little each, up to ${fmtUsd(allowanceSetsUsd)} a month without asking`
          ) : (
            'Each paid post asks you first'
          )}
        </div>
      </>
    );
  } else if (kind === 'signonce') {
    // One signature other sites may accept as you (services/sharedKeySigning.ts). The careful card's plain red style
    // without its scroll gate: still one tap ("Sign once"), with Not now and Block this site beside it. Nothing here
    // says no money moves: a token like BitPlan's can deposit, start a checkout or spend credits (review of 1020b69c).
    const onceProto = String(request.items[0]?.protocolID?.[1] ?? '');
    // A level-1 HMAC for a named service (services/sharedKeySigning.ts isOneUseHmac): a code, not a signature.
    const onceCode = request.items[0]?.usageType === 'hmac';
    // A level-0 decrypt or code check (sharedKeySigning.ts isLevel0KeyUse, b-Aware 870): it reveals, it isn't a token.
    const onceCall = request.items[0]?.oneUseCall;
    const onceReveal = onceCall === 'decrypt' || onceCall === 'verifyHmac';
    const soft = (t: string) => <span style={{ color: CARD.redSoft }}>{t}</span>;
    hero = null;
    siteSub = onceReveal ? 'Your private data, check it' : 'One signature, check it';
    title =
      onceCall === 'decrypt' ? (
        <>Decrypt once for {soft(name)}</>
      ) : onceCall === 'verifyHmac' ? (
        <>Check one code for {soft(name)}</>
      ) : onceCode ? (
        <>One code as you for {soft(name)}</>
      ) : (
        <>Sign once as you for {soft(name)}</>
      );
    body = (
      <div className="flex flex-col" style={{ gap: 8, marginTop: 4 }} data-testid="sign-once">
        {signingAs && <span style={{ fontSize: 15 }}>as {signingAs}</span>}
        <div className="flex flex-wrap" style={{ gap: 8 }}>
          {onceProto && (
            <Chip tone="red">
              <span data-testid="sign-once-protocol">&ldquo;{onceProto}&rdquo;</span>
            </Chip>
          )}
          <Chip tone="red">
            <Check />
            Just this once
          </Chip>
        </div>
        <div
          className="flex items-center gap-2.5"
          style={{ padding: '12px 14px', borderRadius: 14, background: CARD.redChip, fontSize: 14 }}
        >
          <Cross />
          {onceCall === 'decrypt' ? (
            <>It can read private data saved with these keys. Only allow if you trust {name}.</>
          ) : onceCall === 'verifyHmac' ? (
            <>
              It tells {name} whether a code was made with your keys. Only allow if you trust {name}.
            </>
          ) : (
            <>Other sites could accept it as you. Only sign if you trust {name}.</>
          )}
        </div>
      </div>
    );
  } else if (kind === 'private') {
    hero = <SignInHero />;
    siteSub = 'Your data';
    title = <>{gold(sheetTitleText('private', name, model))}</>;
    body = (
      <div className="flex flex-wrap" style={{ gap: 8, marginTop: 4 }}>
        <Chip>
          <Check />
          Uses keys from your wallet
        </Chip>
        <Chip>
          <Check />
          No money moves
        </Chip>
      </div>
    );
  } else if (framePair) {
    hero = <ConnectHero site={request.originator} />;
    siteSub = `Inside ${framePair}`;
    title = (
      <>
        Let {gold(name)} use your wallet inside {gold(framePair)}?
      </>
    );
    body = (
      <div className="flex flex-col" style={{ gap: 8, marginTop: 4, fontSize: 13 }}>
        <span>
          {request.originator} is shown inside {framePair}. Only allow it if you opened it there yourself.
        </span>
        <span style={{ color: CARD.muted, fontSize: 12 }}>
          After this, what you already allowed {request.originator} applies here too.
        </span>
      </div>
    );
  } else if (reconnect && kind === 'signin') {
    hero = <ConnectHero site={request.originator} />;
    siteSub = 'You disconnected this site';
    title = <>Reconnect to {gold(name)}?</>;
    body = (
      <div className="flex flex-wrap" style={{ gap: 8, marginTop: 4 }}>
        <Chip>
          <Check />
          Shares your public key
        </Chip>
        <Chip>
          <Check />
          No money moves
        </Chip>
      </div>
    );
  } else if (kind === 'signin') {
    hero = <SignInHero />;
    siteSub = model.lines.some((l) => l.boundSignIn) ? 'Sign in: nothing is spent' : 'Connect and sign in';
    // A bound sign-in names the caller's full host, prominently (services/signInBinding.ts, security review 2 Nov 2026).
    title = <>{gold(sheetTitleText('signin', name, model, originHost(request.originator)))}</>;
    body = (
      <>
        {signingAs && (
          <div className="flex items-center gap-2.5">
            <div
              aria-hidden="true"
              style={{
                width: 30,
                height: 30,
                borderRadius: 15,
                background: 'conic-gradient(#F5C542, #B8860B, #FFE08A, #F5C542)',
                flexShrink: 0,
              }}
            />
            <span style={{ fontSize: 18, fontWeight: 600 }}>as {signingAs}</span>
          </div>
        )}
        <div className="flex flex-wrap" style={{ gap: 8, marginTop: 4 }}>
          <Chip>
            <Check />
            No password
          </Chip>
          <Chip>
            <Check />
            No money moves
          </Chip>
        </div>
      </>
    );
  } else {
    hero = <ConnectHero site={request.originator} />;
    siteSub = 'Wants to connect';
    title = <>{gold(stepped ? `Connect to ${name}` : sheetTitleText('connect', name, model))}</>;
    // An action label (see or label payments in your history) uses no key: never a "Sign posts" tile.
    // The balance, collectibles and collectible proof lines start unticked: their own rows say what they are, so
    // they add no tile.
    const types = new Set(
      request.items
        .filter((r) => !r.balanceRead && !r.collectiblesRead && !r.collectibleProof)
        .map((r) => (r.type === 'protocol' && actionLabelOf(r) ? 'history' : r.type)),
    );
    const tiles: { label: string; icon: ReactNode }[] = [
      { label: types.has('certificate') ? 'Your details' : 'Your name', icon: <PersonIcon /> },
    ];
    if (types.has('protocol')) tiles.push({ label: 'Sign posts', icon: <PenIcon /> });
    if (types.has('history')) tiles.push({ label: 'Payment history', icon: <HistoryIcon /> });
    if (types.has('basket')) tiles.push({ label: 'Keep items', icon: <BagIcon /> });
    body = (
      <>
        <div className="grid" style={{ gridTemplateColumns: `repeat(${tiles.length}, minmax(0, 1fr))`, gap: 8 }}>
          {tiles.map((t) => (
            <div
              key={t.label}
              className="flex flex-col items-center"
              style={{ gap: 8, padding: '14px 6px', borderRadius: 16, background: CARD.chip }}
            >
              {t.icon}
              <span style={{ fontSize: 13, fontWeight: 600, textAlign: 'center' }}>{t.label}</span>
            </div>
          ))}
        </div>
        <div className="flex items-center gap-2" style={{ fontSize: 14, color: CARD.soft }}>
          <Check size={18} />
          {allowanceSetsUsd > 0
            ? `Payments over ${fmtUsd(allowanceSetsUsd)} a month ask you first`
            : 'Payments still ask you first'}
        </div>
      </>
    );
  }

  // ── A stepped card: small title, then the rows, then the buttons. Nothing else takes room. ──
  const payTo = model.payment?.recipients;
  const payRow = model.payment && (
    <div
      className="flex items-center"
      data-testid="step-payment"
      style={{ fontSize: steps.linePx(13), lineHeight: 1.3 }}
    >
      <span className="flex flex-col flex-1 min-w-0" style={{ overflowWrap: 'anywhere' }}>
        {/* A PAY card's heading is the amount and who gets it. */}
        {(kind !== 'pay' || mint) && (
          <span style={{ fontSize: steps.linePx(15), fontWeight: 600 }}>
            {mint ? 'Costs' : kind === 'post' ? 'This post costs' : careful ? 'Also pays' : 'Pays'} {gold(payLabel)}
            {kind !== 'post' && !mint && <> now to {request.originator}</>}
          </span>
        )}
        {mint && (
          <span data-testid="mint-cost" style={{ color: CARD.soft }}>
            {satsText(mint.premiumSats)} + {satsText(mint.feeSats)} network fee. Locked with your keys, only on{' '}
            {mint.site}
          </span>
        )}
        {model.payment.description && <span style={{ color: CARD.soft }}>“{model.payment.description}”</span>}
        {payTo && (
          <span data-testid="step-payees" style={{ color: CARD.soft }}>
            {payTo.length === 1 ? 'To 1 address' : `To ${payTo.length} addresses`}
          </span>
        )}
      </span>
    </div>
  );
  const intro = hasIntro && (
    <div className="flex flex-col" style={{ gap: 4, paddingBottom: 6 }}>
      {payRow}
      {kind === 'post' && !model.payment && (
        <span data-testid="post-cost" style={{ fontSize: steps.linePx(13), color: CARD.soft }}>
          Each paid post asks you first
        </span>
      )}
      {careful && body}
    </div>
  );
  // The heading is short, and the card names the whole site under it: a long name is not said twice.
  const shortName = name.length <= 24 ? name : 'this site';
  const shortTitle = careful ? (
    title
  ) : kind === 'post' ? (
    <>Allow {gold(shortName)} to post for you</>
  ) : mint ? (
    gold(mint.title)
  ) : kind === 'pay' ? (
    <>
      Pay {gold(payLabel)} to {gold(shortName)}
    </>
  ) : framePair || reconnect || kind === 'private' || name.length <= 24 ? (
    title
  ) : (
    gold(kind === 'signin' ? 'Connect and sign in' : 'Connect to this site')
  );
  const paneLine = model.lines.find((l) => l.requestID === pane);
  const steppedBody = inPane ? (
    <div data-testid="step-details" style={{ fontSize: 14, color: CARD.soft, paddingTop: 6 }}>
      {paneLine ? (
        <>
          <p className="m-0" style={{ fontSize: 16, fontWeight: 600, color: CARD.ink }}>
            {paneLine.text}
          </p>
          {paneLine.siteReason && (
            <p style={{ overflowWrap: 'anywhere' }}>
              The site says: “<bdi>{paneLine.siteReason}</bdi>”
            </p>
          )}
          {paneLine.notes?.map((n) => (
            <p key={n} style={{ overflowWrap: 'anywhere' }}>
              {n}
            </p>
          ))}
          <p className="break-all" style={{ fontSize: 12, color: CARD.muted }}>
            {paneLine.detail}
          </p>
        </>
      ) : (
        <>
          {details}
          {envelopeOffer}
        </>
      )}
    </div>
  ) : (
    <>
      <p
        className="m-0"
        data-testid="step-count"
        style={{
          fontSize: steps.chromePx(13),
          fontWeight: 700,
          color: CARD.muted,
          lineHeight: 1.2,
          padding: '2px 0 4px',
        }}
      >
        <span aria-hidden="true" data-text-probe style={textProbe.style}>
          {textProbe.text}
        </span>
        {steps.count > 1 ? `Choices ${steps.step + 1} of ${steps.count}` : 'Tick what you want to allow'}
      </p>
      <div ref={rowsRef} data-testid={careful ? 'careful-lines' : 'choice-lines'}>
        {steps.shown.has('intro') && <div data-step-block="intro">{intro}</div>}
        {(() => {
          const rows = rowLines.filter((l) => steps.shown.has(l.requestID));
          return rows.map((l, i) => (
            <div
              key={l.requestID}
              data-step-block={l.requestID}
              style={{
                background: careful ? CARD.redChip : CARD.chip,
                borderTop: `1px solid ${i ? (careful ? CARD.redBg : CARD.bg) : 'transparent'}`,
                borderRadius: `${i ? 0 : 14}px ${i ? 0 : 14}px ${i < rows.length - 1 ? '0 0' : '14px 14px'}`,
              }}
            >
              {stepRow(l)}
            </div>
          ));
        })()}
      </div>
    </>
  );

  return (
    <motion.div
      className="flex flex-col w-full h-full"
      style={{ maxHeight: '100vh' }}
      // A stepped card fades in where it stands: its rows are measured, and count as read, in place.
      initial={{ opacity: 0, y: stepped ? 0 : 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ type: 'spring', damping: 24, stiffness: 260 }}
      data-approval-kind={kind}
      data-card-steps={stepped ? steps.squeeze : undefined}
      onPointerDownCapture={freeze}
    >
      <ApprovalCard
        tone={careful || kind === 'signonce' ? 'red' : 'gold'}
        site={request.originator}
        siteSub={
          request.items.some((r) => r.leftBefore)
            ? 'You left this out before'
            : stepped && !careful && !framePair && !reconnect && !mint
              ? undefined // the short heading says it
              : siteSub
        }
        onClose={() => void send('notNow')}
        closeLabel="Deny and close"
        closeDisabled={denyDisabled}
        hero={stepped ? null : hero}
        title={stepped ? shortTitle : title}
        compact={stepped}
        px={steps.chromePx}
        onDetails={stepped && !inPane ? () => setPane('all') : undefined}
        back={
          stepped && !inPane && steps.step > 0
            ? { label: 'Back', onClick: () => goStep(steps.step - 1), disabled: busy }
            : undefined
        }
        primary={careful ? deny : allow}
        secondary={careful ? allow : deny}
        tertiary={careful || kind === 'signonce' ? block : undefined}
        error={usbError || (mustRead && steps.scrolls && !inPane ? 'Scroll to read every line before allowing' : '')}
      >
        {stepped ? (
          steppedBody
        ) : (
          <>
            {body}
            {!(seal && !careful) && (
              <div data-testid="approval-lines" style={{ marginTop: 8 }}>
                {details}
              </div>
            )}
          </>
        )}
      </ApprovalCard>
    </motion.div>
  );
};

/** Keys and internal names, closed until tapped. */
export const LineDetails = ({ detail }: { detail: string }) => (
  <details data-testid="line-details" style={{ marginLeft: 34 }}>
    <summary className="cursor-pointer" style={{ fontSize: 13, color: CARD.muted, minHeight: 32, lineHeight: '32px' }}>
      Details
    </summary>
    <span className="break-all" style={{ display: 'block', fontSize: 12, color: CARD.muted, paddingBottom: 6 }}>
      {detail}
    </span>
  </details>
);

const iconProps = {
  'aria-hidden': true,
  width: 28,
  height: 28,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: CARD.gold,
  strokeWidth: 1.8,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;
const PersonIcon = () => (
  <svg {...iconProps}>
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6" />
  </svg>
);
const PenIcon = () => (
  <svg {...iconProps}>
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </svg>
);
const HistoryIcon = () => (
  <svg {...iconProps}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </svg>
);
const BagIcon = () => (
  <svg {...iconProps}>
    <rect x="3" y="7" width="18" height="13" rx="2" />
    <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
  </svg>
);
