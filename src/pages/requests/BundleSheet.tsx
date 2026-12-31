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
  buildSheetModel,
  originHost,
  isIdentityKeyRequest,
  isKeyLinkRequest,
  isCertificateCallRequest,
  isCertificateDelete,
  isOneUseRequest,
  sheetCanTrust,
  tickedByHand,
  sheetAnswer,
  sheetHash,
  sheetView,
  shownItems,
  UP_TO_WHOLE_BALANCE,
  type SheetChoice,
  prefundsSendAll,
  type BundleRequest,
} from '../../services/permissionBundle';
import type { MintSheet } from '../../services/pinnedMint';
import { TEAM_PASS_ACCOUNT_REFUSAL, teamPassCard } from '../../services/teamPass';
import {
  approvalKindForSheet,
  lineParts,
  nothingTicked,
  sheetTitleText,
  siteName,
  withoutSuffix,
} from '../../services/approvalKind';
import { connectWithButton } from '../../services/connectWithAction';
import { ApprovalCard, Check, Chip, Cross, Info } from '../../components/approval/ApprovalCard';
import { CARD } from '../../components/approval/cardTheme';
import { ConnectHero, PayHero, SignInHero } from '../../components/approval/ApprovalHeroes';
import { useSheetPrice } from '../../components/DollarAmount';
import { EnvelopePresets } from '../../components/approval/EnvelopePresets';
import { cutTo, plainText } from '../../services/plainText';
import { envelopeUsdText } from '../../services/envelopes';
import { payeeRows, type Payee } from './payeeRows';
import { isPairedHost } from '../../services/originKey';
import { siteName as pairedName } from '../../services/outsiderWarning';
import { mainLabel, notNowLeavesUnticked, standingAnswers } from './cardAnswer';
import { useFaceHold } from './faceHold';
import { groundIsStill } from './ground';
import { useAppearHold } from './useAppearHold';
import { SaidText } from '../../components/approval/SaidText';
import { PayeeRow } from './PayeeRow';
import { rowSeen, textProbe, useChoiceSteps } from './choiceSteps';
import { APPEAR_HOLD_MS, escapeDenies, sheetControls } from './sheetControls';
import { SEAL_BUTTON, SEAL_SITE_SUB, SEAL_PARTS, sealParts } from './SealSheetBody';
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
  // Going through the card keeps it from expiring (services/sheetExpiry.ts).
  const stillHere = () =>
    void sendMessageAsync({ action: 'BUNDLE_SHEET_ACTIVE', bundleID: request.bundleID }).catch(() => undefined);
  const isChecked = (id: string, dflt: boolean) => checked[id] ?? dflt;

  const [allowance, setAllowance] = useState<Allowance | undefined>();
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
  // A contact one of our apps asks to save (services/contactsRead.ts), alone on the sheet.
  const contact = request.items.length === 1 ? request.items[0].contactSave : undefined;
  // A team pass or its end (services/teamPass.ts), read by the wallet from the very text it will sign.
  const teamAsk = request.items.find((r) => r.teamPass)?.teamPass;
  const team = useMemo(() => (teamAsk ? teamPassCard(teamAsk.words) : undefined), [teamAsk]);
  // It is signed by the account that was open when it was asked. Another one open now: nothing to allow here any more.
  const otherAccount = !!teamAsk && teamAsk.account !== signer?.pubKeys?.identityPubKey;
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
    // Whatever the buttons look like by now: a call over the card, or gone from over it just now (ground.ts).
    if (approve && !groundIsStill()) return;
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
        byHand: approve ? tickedByHand(model, checked) : [],
        // Allow was tapped: an unticked new-site identity line is the person's choice (services/siteIdentity.ts).
        approved: choice === 'allow',
        // Not now to a card with nothing but unticked lines leaves them unticked just the same (leftUnticked.ts).
        leftUnticked:
          choice === 'notNow' &&
          notNowLeavesUnticked({
            careful,
            pays: !!model.payment,
            lines: model.lines.map((l, i) => ({ checked: l.checked, ticked: lineTicked(i) })),
          }),
        // Pay in the moment (owner, 24 Oct 2026): these sheets never offer a monthly allowance.
        allowanceUsd: 0,
        // Only what the card drew: never granted unseen (cardAnswer.ts).
        ...standingAnswers({ allowed: answer.mayStore, drawn: blockIds, remember, trustSite, envelopeUsd }),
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
  // Each new sheet (a queued one promoted into this window included) holds Allow briefly (sheetControls.ts).
  const appearing = useAppearHold(request.bundleID);
  const held = hold || appearing;
  const name = siteName(request.originator);
  const many = model.lines.length + (model.payment ? 1 : 0) > 1;
  const payLabel = model.payment?.everythingLeft
    ? UP_TO_WHOLE_BALANCE
    : model.payment
      ? dollarsInline(model.payment.satoshis, price)
      : '';
  const reconnect = request.items.some((r) => r.reconnect);
  // A site framed by another asking for the first time inside it (services/frameAccess.ts).
  const framePair = request.items.find((r) => r.framePair)?.framePair;
  const verb = careful
    ? 'I trust it, allow'
    : team && kind === 'team'
      ? team.button
      : framePair
        ? 'Allow inside this site'
        : reconnect
          ? 'Reconnect'
          : mint
            ? mint.title.split(' ')[0]
            : seal
              ? SEAL_BUTTON
              : contact
                ? contact.nothing
                  ? 'OK'
                  : 'Save'
                : kind === 'post'
                  ? model.payment
                    ? 'Allow'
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
                            ? 'Connect'
                            : 'Pay'
                          : many
                            ? 'Allow all'
                            : 'Connect';
  // A requested line left unticked is named on the button (owner, 26 Oct 2026: Connect silently left "bchat
  // documents" ungranted). Display only: the decisions are the ticks as drawn.
  const lineTicked = (i: number) => isChecked(model.lines[i].requestID, model.lines[i].checked);
  const leftOut = withoutSuffix(model.lines, lineTicked);
  // Everything this button pays: the card's payment, and any second one that is ticked.
  const paying = request.items.filter(
    (r) =>
      r.type === 'spending' &&
      (r.requestID === model.payment?.requestID ||
        model.lines.some((l, i) => l.requestID === r.requestID && lineTicked(i))),
  );
  const pays = !paying.length
    ? ''
    : paying.some(prefundsSendAll)
      ? UP_TO_WHOLE_BALANCE
      : dollarsInline(
          paying.reduce((n, r) => n + (r.spending?.satoshis ?? 0), 0),
          price,
        );
  // Said only when it is so: not once this site has an envelope, or is being given one here.
  const asksFirst =
    !ENVELOPES_ENABLED || (!!allowance && allowance.envelope?.balanceSats === undefined && envelopeUsd === 0);
  const riskyLines = model.lines.filter((l) => l.risky);
  // Every card is laid out in steps that fit the window (owner, 27 Dec 2026; choiceSteps.ts): what is allowed, what is
  // left unticked, who is paid and what is remembered are all drawn on the card, and all of it has been on screen before
  // Allow works. What does not fit goes on the next numbered step, never below the buttons or behind Details.
  const hasChoices = model.lines.some((l) => !l.checked);
  // Lines with a choice first. One that joined live goes last of all, so nothing moves under a finger.
  const { rowLines, lateLines } = useMemo(() => {
    // The team pass is the card itself (its intro), not a line with a tick.
    const opened = model.lines.filter((l) => !l.isNew && !l.team);
    const first = opened.filter((l) => (careful ? l.risky : !l.checked));
    return {
      rowLines: [...first, ...opened.filter((l) => !first.includes(l))],
      lateLines: model.lines.filter((l) => l.isNew),
    };
  }, [model, careful]);
  const [pane, setPane] = useState<string | null>(null); // Details: 'all', or one line's requestID
  const rowsRef = useRef<HTMLDivElement>(null);
  // What comes before the lines: in more than one part where a short card may have to share it between steps.
  // The warning for a site inside another site is a part of its own, first, whatever kind of card it is.
  const hasBody = !!seal || careful || !!model.payment || ['post', 'signin', 'signonce', 'team'].includes(kind);
  const bodyCount = !hasBody ? 0 : seal && !careful ? SEAL_PARTS : kind === 'signonce' ? 2 : 1;
  const introParts = bodyCount + (framePair ? 1 : 0);
  // A sheet that answers one thing once stores nothing, so it has nothing to remember.
  // Nor has a line whose answer is kept elsewhere: a reconnect, or "inside this site" (services/frameAccess.ts).
  const offersRemember =
    !seal &&
    kind !== 'signonce' &&
    kind !== 'team' &&
    request.items.some((i) => i.type !== 'spending' && !i.reconnect && !i.framePair && !i.contactSave);
  const offersTrust = offersRemember && !mint && canTrust && remember;
  const payees = useMemo(() => {
    const of = (requestID: string) => {
      const item = request.items.find((r) => r.requestID === requestID);
      return item?.type === 'spending' ? payeeRows(item).map((p, i) => ({ ...p, id: `to:${i}:${requestID}` })) : [];
    };
    return new Map(request.items.map((r) => [r.requestID, of(r.requestID)]));
  }, [request]);
  const mainPayees = model.payment ? (payees.get(model.payment.requestID) ?? []) : [];
  const blockIds = useMemo(() => {
    const withPayees = (l: { requestID: string }) => [l.requestID, ...(payees.get(l.requestID) ?? []).map((p) => p.id)];
    return [
      ...Array.from({ length: introParts }, (_, i) => `intro${i}`),
      // Who each payment pays comes straight after it: the card's own payment, then the lines.
      ...mainPayees.map((p) => p.id),
      ...(seal ? [] : rowLines.flatMap(withPayees)),
      ...(showEnvelope ? ['envelope'] : []),
      ...(offersRemember ? ['remember'] : []),
      ...(offersTrust ? ['trust'] : []),
      ...lateLines.flatMap(withPayees),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mainPayees is read from payees
  }, [introParts, seal, rowLines, lateLines, payees, showEnvelope, offersRemember, offersTrust]);
  // The payment a block belongs to: its heading (the last of the intro) or its tick, and its payees.
  const mainPays = mainPayees.length ? model.payment?.requestID : undefined;
  const payeeOf = (id: string) => /^to:\d+:([^]*)$/.exec(id)?.[1];
  const groupOf = (id: string) =>
    payeeOf(id) ??
    (id === `intro${framePair ? 1 : 0}` ? mainPays : payees.get(id)?.length && id !== mainPays ? id : undefined);
  const steps = useChoiceSteps({ ids: blockIds, rows: rowsRef, groupOf, paused: pane !== null });
  const lastStep = steps.step === steps.count - 1;
  // The buttons change what they do in the same spot: Next becomes Allow, Back in Details becomes Allow or Next, a line
  // joins, the amount arrives. Whatever changed, a tap already on its way to the old button presses nothing
  // (faceHold.ts). The person's own ticks are not in here: they change words, not what the button is.
  const face = [request.bundleID, pane ?? '', `${steps.step + 1}/${steps.count}`, pays, ...blockIds].join('\n');
  const settling = useFaceHold(face, APPEAR_HOLD_MS);
  const goStep = (to: number) => steps.go(to);
  // Focus goes to the step's own line, which says where you are; the buttons keep their places for the next Tab.
  const headingRef = useRef<HTMLParagraphElement>(null);
  const firstStep = useRef(true);
  useEffect(() => {
    if (firstStep.current) firstStep.current = false;
    else headingRef.current?.focus({ preventScroll: true });
  }, [steps.step, pane]);
  // Nothing could be measured (choiceSteps.ts): the card scrolls, and Allow waits. Say so, but not in the first moment.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (steps.measured || pane !== null) return setSlow(false);
    const t = setTimeout(() => setSlow(true), 1000);
    return () => clearTimeout(t);
  }, [steps.measured, pane]);
  const disabled = busy || !armed || held || settling;
  // Every line a tap can grant is on the face (owner: never approve something the user can't read).
  // The blocks that have been fully on screen (above the buttons). Allow waits until every one of them was;
  // on the careful card a line never on screen is also never granted (sheetView.hidden).
  const [seenLines, setSeenLines] = useState<ReadonlySet<string>>(() => new Set());
  const edges = useRef(new Map<string, { top?: boolean; bottom?: boolean }>());
  const { measured, step: stepNow } = steps;
  useEffect(() => {
    const scroller = rowsRef.current?.closest<HTMLElement>('[data-approval-scroll]');
    if (pane !== null || !scroller) return;
    const check = () => {
      const choices = scroller.querySelector('[data-testid="approval-choices"]');
      const area = {
        top: Math.max(scroller.getBoundingClientRect().top, 0),
        bottom: Math.min(choices ? choices.getBoundingClientRect().top : window.innerHeight, window.innerHeight),
      };
      const seen: string[] = [];
      scroller.querySelectorAll<HTMLElement>('[data-step-block]').forEach((el) => {
        const id = el.dataset.stepBlock ?? '';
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
  }, [blockIds, measured, stepNow, steps.count, pane]);
  const view = sheetView(model, careful, careful && !detailsSeen ? seenLines : undefined, kind);
  // "Allow" waits until everything on the card has been on screen: lines, who is paid, what is remembered.
  const mustRead = blockIds.some((id) => !seenLines.has(id));
  // Escape is "Not now" (N3-4). The latest send/busy are read through a ref so the listener is added once.
  const escapeRef = useRef({ busy, send, pane });
  escapeRef.current = { busy, send, pane };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!escapeDenies(e, escapeRef.current.busy)) return;
      e.preventDefault();
      // In Details it closes Details, and answers nothing.
      if (escapeRef.current.pane !== null) return setPane(null);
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
  // One row: a short plain line, what follows from it under it, the tick, and Details closed.
  const stepRow = (l: (typeof model.lines)[number]) => {
    const [head, rest] = lineParts(l.text, request.originator);
    const { linePx } = steps;
    // No room for a site's own long words even alone on its step: they are shortened here, whole under the row's ⓘ.
    const short = (t: string, max: number) => (steps.squeeze >= 3 ? cutTo(t, max) : t);
    // Never so short that it reads like another row's.
    const cut = (t: string) => t.replace(/"([^"]+)"/g, (_, q: string) => `"${short(q, 40)}"`);
    const shortNames = (t: string) =>
      model.lines.some((o) => o !== l && o.text !== l.text && cut(o.text) === cut(l.text)) ? t : cut(t);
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
              <SaidText text={shortNames(head)} />
            </span>
            {rest && (
              <span style={{ fontSize: linePx(12.5), color: CARD.soft }}>
                <SaidText text={rest} />
              </span>
            )}
            {l.tag && (
              <span data-testid="line-tag" style={{ fontSize: linePx(12.5), color: CARD.soft }}>
                <SaidText text={l.tag} />
              </span>
            )}
            {l.siteReason && (
              <span data-testid="line-site-reason" style={{ fontSize: linePx(13), color: CARD.soft }}>
                {l.detailClosed ? 'The site says' : 'For'}: “<bdi>{short(l.siteReason, 60)}</bdi>”
              </span>
            )}
            {/* The wallet's own words are never shortened or put behind Details. */}
            {l.notes?.map((n) => (
              <span key={n} data-testid="line-note" style={{ fontSize: linePx(12.5), color: CARD.soft }}>
                <bdi>{n}</bdi>
              </span>
            ))}
          </span>
        </label>
        {l.detail && (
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

  // The name this account goes by, for the card that says who signs: made safe and short, as a person's own words are.
  const teamAs = (
    <>
      <bdi>
        {cutTo(plainText(signerNames.paymail || signerNames.displayName || signer?.name || ''), 32) || 'this account'}
      </bdi>
      {signerFingerprint && (
        <span className="font-mono" style={{ userSelect: 'none', fontSize: 12, fontWeight: 400, color: CARD.muted }}>
          {' '}
          · {signerFingerprint}
        </span>
      )}
    </>
  );

  // Remember and "Don't ask again": granted by Allow, so drawn with their ticks like any other line.
  const optionRow = (id: string, on: boolean, set: (v: boolean) => void, head: string, rest: string) => (
    <label
      data-option={id}
      className="flex items-center gap-3 cursor-pointer"
      style={{ minHeight: 44, padding: '5px 12px' }}
    >
      <input
        type="checkbox"
        checked={on}
        onChange={() => set(!on)}
        style={{ width: 22, height: 22, accentColor: CARD.gold, flexShrink: 0 }}
      />
      <span className="flex flex-col min-w-0" style={{ overflowWrap: 'anywhere', lineHeight: 1.25 }}>
        <span style={{ fontSize: steps.linePx(15), fontWeight: 600 }}>{head}</span>
        <span style={{ fontSize: steps.linePx(12.5), color: CARD.soft }}>{rest}</span>
      </span>
    </label>
  );

  // Technical detail only: which account, internal names. Nothing that is granted, left out or paid is only here.
  const details = (
    <div className="flex flex-col" style={{ gap: 8 }}>
      {signingAs && (
        <p className="m-0" data-testid="signing-as">
          Signing in as {signingAs}
        </p>
      )}
      <p className="m-0">Asked by {request.originator}</p>
      {model.payment && (
        <p className="m-0 break-all" style={{ fontSize: 12, color: CARD.muted }}>
          pay: <bdi>{plainText(model.payment.detail)}</bdi>
        </p>
      )}
      {model.lines.map((l) => (
        <p key={l.requestID} className="m-0 break-all" style={{ fontSize: 12, color: CARD.muted }}>
          <bdi>{plainText(l.detail)}</bdi>
        </p>
      ))}
    </div>
  );

  // Careful card: three choices (owner, 24 Oct 2026). The large, safe default is Not now (this request only);
  // Block this site really blocks (background stores a block record and revokes its grants).
  // Refusing never waits for the arm delay or a hold, only for an answer already being sent (N3-4).
  const { allowDisabled, denyDisabled } = sheetControls({ busy, armed, hold: held || settling, mustRead });
  // Nothing ticked: Allow would grant nothing, so it says what to do and stays off. Not when the person unticked a line
  // that started ticked: that Allow keeps their choice (services/siteIdentity.ts). A card with a payment always has
  // something to allow: the button says the amount and what it leaves out.
  const noneTicked =
    nothingTicked(model.lines, lineTicked) &&
    !model.payment &&
    (careful || kind === 'signonce' || (!reconnect && !framePair && model.lines.every((l) => !l.checked)));
  const inPane = pane !== null;
  // A line that joined live and was left unticked is asked about next, on its own sheet (permissionBundle.ts).
  const unanswered = model.lines.filter((l) => l.isNew && checked[l.requestID] === undefined).length;
  // bPhoneX's connect card (services/connectWith.ts): the button says whether it can make calls.
  const on = (test: (r: (typeof request.items)[number]) => boolean) => {
    const i = model.lines.findIndex(
      (l) => !l.isNew && request.items.some((r) => r.requestID === l.requestID && test(r)),
    );
    return i < 0 ? undefined : lineTicked(i);
  };
  const who =
    request.items.some((r) => r.connectWith) && !careful && !model.payment ? on(isIdentityKeyRequest) : undefined;
  const calls = on((r) => !!r.callSession && !!r.connectWith);
  // Without "who you are" nothing on that card is allowed: the button says so, and refuses every line.
  const dontConnect = who === false;
  const callsCard = dontConnect || (who === true && calls !== undefined);
  const said = mainLabel({
    verb: callsCard
      ? connectWithButton(!dontConnect, !!calls)
      : verb === 'Allow all' && (leftOut || unanswered)
        ? 'Allow'
        : verb,
    pays,
    mint: !!mint && !careful,
    leftOut: seal || callsCard ? '' : leftOut,
    unanswered,
  });
  const deny = { label: 'Not now', onClick: () => void send('notNow'), disabled: denyDisabled };
  const block = {
    label: blockSiteLabel(subs),
    onClick: () => void send('block'),
    disabled: denyDisabled || held || settling,
  };
  const allow = inPane
    ? { label: 'Back', onClick: () => setPane(null) }
    : !lastStep
      ? { label: 'Next', onClick: () => goStep(steps.step + 1), disabled: busy || settling }
      : {
          label: noneTicked && !dontConnect ? 'Tick a line to allow' : said,
          name: callsCard ? '' : leftOut.replace(/^ without /, ''),
          onClick: () => void send(dontConnect ? 'notNow' : 'allow'),
          disabled: allowDisabled || (noneTicked && !dontConnect) || otherAccount,
          busy,
        };

  const gold = (t: string) => <span style={{ color: CARD.gold }}>{t}</span>;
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
  // Per kind: the heading, a few words under the site's name, what comes before the lines, and the art for a card with
  // room to spare. A long site name is said once, under the heading, not in it.
  const shortName = name.length <= 24 ? name : 'this site';
  let hero: ReactNode = null;
  let title: ReactNode;
  let body: ReactNode | ReactNode[] = null;
  let siteSub: string | undefined;

  const satsText = (sats: number) => dollarsInline(sats, price);
  if (seal && !careful) {
    // One approval for the whole seal (owner, 2 Nov 2026): SealSheetBody.tsx.
    siteSub = SEAL_SITE_SUB;
    title = gold(seal.title);
    body = sealParts({ seal, feeText: satsText(seal.maxSats), signingAs, px: steps.linePx });
  } else if (mint && !careful) {
    // One button, one approval (owner, 24 Oct 2026): what will happen, then the price, then the button.
    hero = <PayHero amount={payAmount?.main ?? ''} sub={payAmount?.sub} />;
    siteSub = 'One approval for all of it';
    title = gold(mint.title);
    body = (
      <span data-testid="mint-cost" style={{ color: CARD.soft }}>
        {satsText(mint.premiumSats)} + {satsText(mint.feeSats)} network fee. Locked with your keys, only on {mint.site}.
        {asksFirst && ' The next payment asks again.'}
      </span>
    );
  } else if (kind === 'careful') {
    // The words come first: the red card and "Check this carefully" carry the warning, with no art.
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
    // What to weigh, in a few words, above the first of the lines.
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
    title = (
      <>
        Pay {gold(payLabel)} to {gold(shortName)}
      </>
    );
    siteSub = asksFirst
      ? 'Every payment asks you first'
      : allowance?.envelope?.balanceSats !== undefined
        ? 'Small payments can come out of its envelope'
        : undefined;
  } else if (kind === 'post') {
    // One sheet for a site's first post (identity basket, post signature, the post's cost). The amount is plain
    // text, never themed or hidden (one-sheet rule).
    hero = <ConnectHero site={request.originator} />;
    title = <>Allow {gold(shortName)} to post for you</>;
    body = !model.payment && (
      <span data-testid="post-cost" style={{ color: CARD.soft }}>
        {asksFirst ? 'Each paid post asks you first' : 'Paid posts ask, or use its envelope'}
      </span>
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
    siteSub = onceReveal ? 'Your private data, check it' : 'One signature, check it';
    title =
      onceCall === 'decrypt' ? (
        <>Decrypt once for {soft(shortName)}</>
      ) : onceCall === 'verifyHmac' ? (
        <>Check one code for {soft(shortName)}</>
      ) : onceCode ? (
        <>One code as you for {soft(shortName)}</>
      ) : (
        <>Sign once as you for {soft(shortName)}</>
      );
    body = [
      <div key="as" className="flex flex-col" style={{ gap: 8 }} data-testid="sign-once">
        {signingAs && <span style={{ fontSize: steps.linePx(15) }}>as {signingAs}</span>}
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
      </div>,
      <div
        key="warning"
        className="flex items-center gap-2.5"
        style={{ padding: '8px 12px', borderRadius: 14, background: CARD.redChip, fontSize: steps.linePx(14) }}
      >
        <Cross />
        {onceCall === 'decrypt' ? (
          <>It can read private data saved with these keys. Only allow if you trust {shortName}.</>
        ) : onceCall === 'verifyHmac' ? (
          <>
            It tells {shortName} whether a code was made with your keys. Only allow if you trust {shortName}.
          </>
        ) : (
          <>Other sites could accept it as you. Only sign if you trust {shortName}.</>
        )}
      </div>,
    ];
  } else if (kind === 'team' && team) {
    // Passes and ends (services/teamPass.ts): the whole of it on the card, in the wallet's words. The address is the one
    // the call came from, whole at the top of the card; the name the site gives itself is in quotes, as its own.
    title = (
      <>
        {team.title[0]}
        {gold(team.host.length <= 24 ? team.host : 'this site')}
        {team.title[1]}
      </>
    );
    body = (
      <div className="flex flex-col" style={{ gap: 3, fontSize: steps.linePx(14), lineHeight: 1.3 }} data-testid="team">
        <span data-testid="team-as" style={{ fontWeight: 600 }}>
          {otherAccount ? TEAM_PASS_ACCOUNT_REFUSAL : <>as {teamAs}</>}
        </span>
        {/* No ticks: some of it is only what the site says. */}
        {team.lines.map((l) => (
          <span key={l} className="flex items-start gap-2">
            <span aria-hidden="true">·</span>
            <span className="flex-1 min-w-0">
              <SaidText text={l} />
            </span>
          </span>
        ))}
      </div>
    );
  } else if (kind === 'private') {
    hero = <SignInHero />;
    siteSub = 'No money moves';
    title = gold(sheetTitleText('private', shortName, model));
  } else if (framePair) {
    hero = <ConnectHero site={request.originator} />;
    title = (
      <>
        Let {gold(shortName)} use your wallet inside {gold(framePair.length <= 24 ? framePair : 'another site')}?
      </>
    );
  } else if (contact) {
    siteSub = 'Asks every time';
    title = gold('Save to your contacts?');
  } else if (reconnect && kind === 'signin') {
    hero = <ConnectHero site={request.originator} />;
    title = <>Reconnect to {gold(shortName)}?</>;
  } else if (kind === 'signin') {
    hero = <SignInHero />;
    siteSub = 'No password. No money moves';
    // A bound sign-in names the caller's full host, prominently (services/signInBinding.ts, security review 2 Nov 2026).
    title = gold(sheetTitleText('signin', shortName, model, originHost(request.originator)));
  } else {
    hero = <ConnectHero site={request.originator} />;
    siteSub = asksFirst ? 'Payments still ask you first' : undefined;
    title = gold(`Connect to ${shortName}`);
  }
  // Only where nothing else has been put in the body: a line never takes a warning's place.
  if (kind === 'signin' && signingAs && !body)
    body = (
      <span data-testid="signin-as" style={{ fontSize: steps.linePx(15), fontWeight: 600 }}>
        as {signingAs}
      </span>
    );

  // Added up, never one in place of another.
  const underHeading = [
    request.items.some((i) => i.leftBefore) && 'You left this out before',
    reconnect && !framePair && 'You disconnected this site',
    siteSub,
  ]
    .filter(Boolean)
    .join(' · ');

  const ownParts = Array.isArray(body) ? (body as ReactNode[]) : [body];
  const introNodes: ReactNode[] = [
    ...(framePair
      ? [
          <span key="framed" className="flex items-start gap-2" data-testid="framed-warning">
            <Cross size={16} />
            <span className="flex-1 min-w-0">
              {`${request.originator} is shown inside ${framePair}. Only allow it if you opened it there yourself. What you already allowed it applies here too.`}
            </span>
          </span>,
        ]
      : []),
    ...ownParts.slice(0, bodyCount),
  ];
  const payPart = framePair ? 1 : 0;
  const payVerb = mint ? 'Costs' : kind === 'post' ? 'This post costs' : careful ? 'Also pays' : 'Pay';
  const introPart = (part: number) => (
    <div
      className="flex flex-col"
      style={{ gap: 4, paddingBottom: 6, fontSize: steps.linePx(13), lineHeight: 1.3, overflowWrap: 'anywhere' }}
    >
      {/* The red card's warning is about all of it, so it comes before the payment, not between it and its payees. */}
      {careful && introNodes[part]}
      {part === payPart && model.payment && (
        <div className="flex flex-col" data-testid="step-payment" data-pays={model.payment.requestID}>
          <span style={{ fontSize: steps.linePx(20), fontWeight: 800 }}>
            {payVerb} {gold(payAmount?.main ?? payLabel)}
            {payAmount?.sub && (
              <span style={{ fontSize: steps.linePx(13), fontWeight: 400, color: CARD.muted }}> {payAmount.sub}</span>
            )}
          </span>
          {model.payment.description && (
            <span style={{ color: CARD.soft }}>
              “<bdi>{model.payment.description}</bdi>”
            </span>
          )}
          {!!model.payment.labels?.length && (
            <span data-testid="payment-labels" style={{ color: CARD.soft }}>
              Labels:{' '}
              {model.payment.labels.map((l, i) => (
                <span key={l}>
                  {i > 0 && ', '}
                  <bdi>{l}</bdi>
                </span>
              ))}
            </span>
          )}
        </div>
      )}
      {!careful && introNodes[part]}
    </div>
  );
  // A payment whose payees go on over a step says again which one it is.
  const leadText = (requestID: string) =>
    `${
      requestID === mainPays
        ? `${payVerb} ${payAmount?.main ?? payLabel}`
        : (model.lines.find((l) => l.requestID === requestID)?.text ?? 'Also pay')
    }, continued`;
  const leadLine = (requestID: string, measuring: boolean) => (
    <div
      key={`lead:${requestID}`}
      data-step-lead={requestID}
      aria-hidden={measuring || undefined}
      style={{
        fontSize: steps.linePx(14),
        fontWeight: 700,
        lineHeight: 1.3,
        padding: '2px 0 6px',
        overflowWrap: 'anywhere',
        // Drawn unseen while the card is being laid out: packSteps leaves room for it.
        ...(measuring ? { position: 'absolute', left: 0, right: 0, top: 0, visibility: 'hidden' } : {}),
      }}
    >
      <SaidText text={leadText(requestID)} />
    </div>
  );
  const payeeRow = (p: Payee) => <PayeeRow payee={p} amount={satsText} px={steps.linePx} />;
  const lineBlocks = (l: (typeof model.lines)[number]): [string, ReactNode][] => [
    [l.requestID, stepRow(l)],
    ...(payees.get(l.requestID) ?? []).map((p): [string, ReactNode] => [p.id, payeeRow(p)]),
  ];
  // Drawn as one group, in the order of blockIds.
  const rows = new Map<string, ReactNode>([
    ...rowLines.flatMap(lineBlocks),
    ...mainPayees.map((p): [string, ReactNode] => [p.id, payeeRow(p)]),
    [
      'envelope',
      <div key="envelope" style={{ padding: '10px 12px' }}>
        {envelopeOffer}
      </div>,
    ],
    [
      'remember',
      optionRow('remember', remember, setRemember, 'Remember this site', 'Unticked, it asks again after an hour'),
    ],
    [
      'trust',
      optionRow(
        'trust',
        trustSite,
        setTrustSite,
        "Don't ask again for sign-in and signing",
        ENVELOPES_ENABLED
          ? 'Payments still ask, or use its envelope. Personal details always ask'
          : 'Payments still ask. Personal details always ask',
      ),
    ],
    ...lateLines.flatMap(lineBlocks),
  ]);
  // Each payment and its payees in a box of their own; the other lines between them share one.
  const boxed: { id: string; box: string; gap: boolean }[] = [];
  for (const id of blockIds.filter((b) => !/^intro\d$/.test(b))) {
    const was = boxed[boxed.length - 1];
    const group = groupOf(id);
    const box = group !== undefined ? `pay:${group}` : was?.box.startsWith('lines') ? was.box : `lines${boxed.length}`;
    boxed.push({ id, box, gap: !!was && was.box !== box });
  }
  const splittable = [...new Set(blockIds.filter((id) => payeeOf(id) !== undefined).map((id) => payeeOf(id)!))];
  // The payment this step goes on with, when its heading or tick was on the one before.
  const firstShown = blockIds.find((id) => steps.shown.has(id));
  const continued = firstShown === undefined ? undefined : payeeOf(firstShown);
  const paneLine = model.lines.find((l) => l.requestID === pane);
  const heroShown = !!hero && !hasChoices && steps.count === 1 && steps.spare >= HERO_MIN;
  const heading =
    steps.count > 1
      ? `${hasChoices ? 'Choices' : 'Step'} ${steps.step + 1} of ${steps.count}`
      : hasChoices
        ? 'Tick what you want to allow'
        : seal || kind === 'signonce' || kind === 'team'
          ? 'What you approve'
          : model.lines.length
            ? 'What you allow'
            : 'Who gets paid';
  const steppedBody = inPane ? (
    <div
      data-testid="step-details"
      ref={headingRef}
      tabIndex={-1}
      role="region"
      aria-label="Details"
      style={{ fontSize: 14, color: CARD.soft, paddingTop: 6 }}
    >
      {paneLine ? (
        <>
          <p className="m-0" style={{ fontSize: 16, fontWeight: 600, color: CARD.ink }}>
            <SaidText text={paneLine.text} />
          </p>
          {paneLine.siteReason && (
            <p style={{ overflowWrap: 'anywhere' }}>
              The site says: “<bdi>{paneLine.siteReason}</bdi>”
            </p>
          )}
          <p className="break-all" style={{ fontSize: 12, color: CARD.muted }}>
            <bdi>{plainText(paneLine.detail)}</bdi>
          </p>
        </>
      ) : (
        details
      )}
    </div>
  ) : (
    <>
      <p
        className="m-0"
        data-testid="step-count"
        ref={headingRef}
        tabIndex={-1}
        aria-live="polite"
        aria-atomic="true"
        style={{
          fontSize: steps.chromePx(13),
          fontWeight: 700,
          color: CARD.muted,
          lineHeight: 1.2,
          padding: '2px 0 4px',
          outline: 'none',
        }}
      >
        <span aria-hidden="true" data-text-probe style={textProbe.style}>
          {textProbe.text}
        </span>
        {heading}
      </p>
      <div ref={rowsRef} className="relative" data-testid={careful ? 'careful-lines' : 'choice-lines'}>
        {introNodes.map(
          (_, i) =>
            steps.shown.has(`intro${i}`) && (
              <div key={`intro${i}`} data-step-block={`intro${i}`}>
                {introPart(i)}
              </div>
            ),
        )}
        {!steps.measured && splittable.map((g) => leadLine(g, true))}
        {steps.measured && continued !== undefined && leadLine(continued, false)}
        {boxed
          .filter((b) => steps.shown.has(b.id))
          .map(({ id, box, gap }, i, all) => {
            const top = all[i - 1]?.box !== box;
            const bottom = all[i + 1]?.box !== box;
            return (
              // The gap between boxes is part of the block, and the same on every step: its height never changes.
              <div key={id} data-step-block={id} style={{ paddingTop: gap ? 8 : 0 }}>
                <div
                  style={{
                    background: careful ? CARD.redChip : CARD.chip,
                    borderTop: `1px solid ${top ? 'transparent' : careful ? CARD.redBg : CARD.bg}`,
                    borderRadius: `${top ? '14px 14px' : '0 0'} ${bottom ? '14px 14px' : '0 0'}`,
                  }}
                >
                  {rows.get(id)}
                </div>
              </div>
            );
          })}
      </div>
    </>
  );

  return (
    <motion.div
      className="flex flex-col w-full h-full"
      style={{ maxHeight: '100vh' }}
      // It fades in where it stands: its rows are measured, and count as read, in place.
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ type: 'spring', damping: 24, stiffness: 260 }}
      data-approval-kind={kind}
      data-card-steps={steps.squeeze}
      onPointerDownCapture={() => {
        freeze();
        stillHere();
      }}
      onKeyDownCapture={stillHere}
    >
      <ApprovalCard
        tone={careful || kind === 'signonce' ? 'red' : 'gold'}
        // A pairing's own key is long and means nothing to a person: the name, as what it is, a claim.
        site={
          isPairedHost(request.originator)
            ? `Says it is ${pairedName(request.originator)}`
            : (team?.host ?? request.originator)
        }
        siteSub={underHeading || undefined}
        onClose={() => void send('notNow')}
        closeLabel="Deny and close"
        closeDisabled={denyDisabled}
        // The art is for a card with nothing to choose and room to spare (a tall phone): it never moves a line.
        hero={heroShown && !inPane ? <HeroThatFits room={steps.spare}>{hero}</HeroThatFits> : null}
        title={title}
        compact
        px={steps.chromePx}
        onDetails={!inPane ? () => setPane('all') : undefined}
        back={
          !inPane && steps.step > 0
            ? { label: 'Back', onClick: () => goStep(steps.step - 1), disabled: busy }
            : undefined
        }
        primary={careful ? deny : allow}
        secondary={careful ? allow : deny}
        tertiary={
          careful || kind === 'signonce' || (kind === 'team' && teamAsk?.words.kind === 'pass') ? block : undefined
        }
        error={
          usbError ||
          (mustRead && !inPane && (steps.scrolls || slow)
            ? 'Allow is off until you have scrolled through every line'
            : '')
        }
      >
        {steppedBody}
      </ApprovalCard>
    </motion.div>
  );
};

/** The least room worth drawing the card's art in, and the art drawn to the room there is. */
const HERO_MIN = 120;
const HeroThatFits = ({ room, children }: { room: number; children: ReactNode }) => {
  const natural = Math.min(Math.max(170, window.innerHeight * 0.36), 300); // ApprovalHeroes.tsx PANEL_H
  const scale = Math.min(1, (room - 12) / natural);
  return (
    <div
      data-hero
      aria-hidden="true"
      className="flex-shrink-0 overflow-hidden"
      style={{ height: Math.floor(natural * scale), marginTop: 6 }}
    >
      <div style={{ transform: `scale(${scale})`, transformOrigin: 'top center' }}>{children}</div>
    </div>
  );
};
