import { useKeepOpen } from '../../services/keepOpen';
import { formatPairCode } from '../../pair/protocol';
import { isOwnComputer, isWholeNumber, pairWords, shownHost, type PairSource, type PairWords } from './pairWords';
import { fitAt, LAST_LEVEL } from './fit';
import { FitCard, useFit, useTextScale } from './fitCard';
import { PairButtons, PairTick, PairWarning } from './PairWarning';
import { NumberPad } from './NumberPad';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Check, Link2 } from 'lucide-react';
import { useBackClose } from '../backStack';
import { beginPairing, NO_NUMBER_MESSAGE, WRONG_NUMBER_MESSAGE, type PendingPair } from './sessions';
import { CliPairConfirm } from './CliPairConfirm';
import { CLI_ORIGIN } from './agentPairing';
import { IS_EXTENSION } from '../extension';
import { Capacitor } from '@capacitor/core';
import { returnHint, switchBackHint } from './doneHint';
import { Scanner } from '../scan/Scanner';
import type { ReturnExtra, ReturnPlan } from '../../pair/returnTo';
import { openReturn, returnPlatform } from './openReturn';
import { APP_NAME } from '../storeBuild';
import { BPulse } from '../../components/BPulse';

const GOLD = 'var(--bw-accent)';
const MUTED = '#98A2B3';
const PANEL = '#17191E';

type Stage =
  | { k: 'scan' }
  | { k: 'joining' }
  | { k: 'confirm'; p: PendingPair }
  | { k: 'done'; origin: string; proven?: boolean; back?: ReturnPlan; extra?: ReturnExtra; signedIn?: boolean }
  | { k: 'error'; m: string; title?: string }
  /** The person said no number is showing: nothing was signed in, and no button here to scan again. */
  | { k: 'stopped'; m: string };

/** One card, all of it on screen at once: what yes does, whose site, which name, the code, what the site can do. */
export function SiteConfirm({
  p,
  onStop,
  onYes,
}: {
  p: PendingPair;
  onStop: () => void;
  onYes: (p: PendingPair, typed: string) => void;
}) {
  const [typed, setTyped] = useState('');
  const [ticked, setTicked] = useState(false);
  const words = pairWords(p.from, {
    phone: Capacitor.isNativePlatform(),
    signIn: p.signIn,
    number: p.number,
    local: isOwnComputer(p.origin),
  });
  const ready = p.number ? isWholeNumber(typed) : !words.tick || ticked;
  return (
    <FitCard
      what={[p.origin, p.proven, p.code, p.signInAs, p.signIn, p.number, p.from]}
      className="px-[16px]"
      footStyle={{ paddingBottom: 'max(env(safe-area-inset-bottom), 12px)' }}
      foot={(may) => (
        <>
          {words.tick && <PairTick label={words.tick} on={ticked} onChange={setTicked} />}
          <PairButtons
            words={words}
            onStop={onStop}
            onYes={() => onYes(p, typed)}
            disabled={!ready || !may}
            yesTestId="pair-yes"
          />
        </>
      )}
    >
      <SiteSays p={p} words={words} typed={typed} onType={setTyped} />
    </FitCard>
  );
}

function SiteSays({
  p,
  words,
  typed,
  onType,
}: {
  p: PendingPair;
  words: PairWords;
  typed: string;
  onType: (v: string) => void;
}) {
  const fit = useFit();
  const grey = { color: MUTED, fontSize: fit.px(14, 'small'), marginBottom: 0 };
  const long = p.code.length > 4;
  return (
    <>
      <PairWarning words={words} />
      <p className="leading-[1.4]" style={{ ...grey, marginTop: fit.gap(12) }}>
        {p.signIn ? 'Sign in to' : 'Connect to'}
        {p.proven ? '' : ' a site that claims to be'}
      </p>
      {/* Always the address the relay saw, never the link's. Not proven, it is only what the other side says it is. */}
      <p
        className="m-0 w-full break-all font-bold leading-tight text-white"
        style={{ fontSize: fit.px(20) }}
        data-testid="pair-claimed-host"
        data-must=""
      >
        {shownHost(new URL(p.origin).host)}
      </p>
      {(p.signInAs || p.signIn) && (
        <p
          className="w-full break-words leading-[1.4]"
          style={{ ...grey, marginTop: fit.gap(4) }}
          data-testid="pair-sign-in-as"
          data-must=""
        >
          as <span className="font-semibold text-white">{p.signInAs || 'this account'}</span>
        </p>
      )}
      {p.number ? (
        <NumberPad label={words.digits ?? ''} value={typed} onChange={onType} />
      ) : (
        <>
          <p className="leading-[1.4]" style={{ ...grey, marginTop: fit.gap(12) }}>
            Does the website show this code?
          </p>
          <p
            className={`m-0 whitespace-nowrap font-mono font-bold leading-[1.1] ${long ? 'tracking-[0.15em]' : 'tracking-[0.3em]'}`}
            style={{ color: GOLD, fontSize: fit.px(long ? 30 : 36) }}
            data-testid="pair-code"
            data-must=""
          >
            {formatPairCode(p.code)}
          </p>
        </>
      )}
      {!fit.slim && (
        <p className="leading-snug" style={{ ...grey, fontSize: fit.px(13, 'small'), marginTop: fit.gap(12) }}>
          The site can ask for approvals, which you&apos;ll see here. It can&apos;t move anything without your OK.
        </p>
      )}
    </>
  );
}

/**
 * "Scan to connect": point the camera at a site's bWallet QR, read what saying yes does (pairWords.ts), check the site
 * and the code, Connect. After that the site's requests appear as normal bWallet approval prompts.
 */
export default function PairSheet({
  onClose,
  initial,
  source = 'link',
  allowCli = false,
}: {
  onClose: () => void;
  initial?: string;
  /** How `initial` got here. Codes read or pasted on this screen say so themselves. */
  source?: PairSource;
  /** Only screens where the owner chose to pair the CLI (Agents, Settings) may accept a CLI link. */
  allowCli?: boolean;
}) {
  const [stage, setStage] = useState<Stage>(initial ? { k: 'joining' } : { k: 'scan' });
  useKeepOpen(stage.k === 'joining' || stage.k === 'confirm');
  const [paste, setPaste] = useState('');
  // Extension: a desktop can't scan its own screen, so paste comes first; the webcam is opt-in.
  const [camera, setCamera] = useState(!IS_EXTENSION);

  // Closed while the site was still being checked: its pairing ends as soon as it is known, on both sides.
  const closed = useRef(false);
  const close = () => {
    closed.current = true;
    if (stage.k === 'confirm') stage.p.cancel();
    onClose();
  };
  useBackClose(true, close);

  /** Back to the site's browser; if none opened, say "switch back" instead of "Taking you back". */
  const goBack = (back: NonNullable<ReturnPlan>, extra?: ReturnExtra) =>
    void openReturn(back, extra).catch(() => setStage((s) => (s.k === 'done' ? { ...s, back: null } : s)));

  const start = (text: string, from: PairSource) => {
    setStage({ k: 'joining' });
    beginPairing(text, { allowCli, source: from })
      .then((p) => (closed.current ? p.cancel() : setStage({ k: 'confirm', p })))
      .catch((e: unknown) => setStage({ k: 'error', m: e instanceof Error ? e.message : String(e) }));
  };
  // The site closed this QR, or signed in through another pairing meanwhile: the card is stale, so close it. When the
  // site ended it itself (its user said the codes didn't match), show why instead.
  const pending = stage.k === 'confirm' ? stage.p : null;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    let live = true;
    pending?.onGone((m) => {
      if (!live) return;
      if (m) setStage({ k: 'error', m });
      else closeRef.current();
    });
    return () => {
      live = false;
    };
  }, [pending]);
  useEffect(() => {
    if (initial) start(initial, source);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const noNumber = () => {
    if (stage.k !== 'confirm') return;
    stage.p.cancel();
    setStage({ k: 'stopped', m: NO_NUMBER_MESSAGE });
  };
  const connect = (p: PendingPair, typed: string) => {
    if (p.number && !p.enterNumber(typed))
      return setStage({ k: 'error', m: p.goneReason() ?? WRONG_NUMBER_MESSAGE, title: 'Nothing was signed in' });
    // Spend the one-time rid before anything else: a replayed link gets the plain done screen.
    const back = p.takeReturn();
    setStage({ k: 'joining' });
    void p
      .confirm()
      .catch(() => null)
      .then((extra) => {
        // Nothing was connected (the code expired, or the account changed meanwhile): say why.
        const why = p.goneReason();
        if (!extra && why) return setStage({ k: 'error', m: why });
        setStage({
          k: 'done',
          origin: p.origin,
          proven: p.proven,
          back,
          extra: extra ?? undefined,
          signedIn: p.signIn,
        });
        // Phone apps: return on their own once 'ready' is on its way (it is also in the return, for a
        // browser tab that slept through it). The web wallet needs a tap (popups).
        if (back && returnPlatform() !== 'web') setTimeout(() => goBack(back, extra ?? undefined), 300);
      });
  };

  // The bar above a card is one short line, whatever the text size: the card needs the room.
  const { scale, probe } = useTextScale();
  return createPortal(
    <div className="fixed inset-0 z-[420] flex flex-col" style={{ background: 'var(--bw-bg)' }}>
      {probe}
      <div
        className="flex shrink-0 items-center gap-[8px] px-[8px] pb-[6px]"
        style={{ paddingTop: 'max(env(safe-area-inset-top), 8px)' }}
      >
        <button onClick={close} aria-label="Back" className="p-[8px]">
          <ArrowLeft size={20} color="white" />
        </button>
        <span
          className="min-w-0 font-bold leading-tight text-white"
          style={{ fontSize: fitAt(LAST_LEVEL, scale).px(16) }}
        >
          {stage.k === 'confirm' && stage.p.cli
            ? `Pair the ${APP_NAME} CLI`
            : IS_EXTENSION
              ? 'Connect the CLI / an AI assistant'
              : 'Connect to a website'}
        </span>
      </div>
      {stage.k === 'confirm' && stage.p.cli && (
        <CliPairConfirm
          code={stage.p.code}
          from={stage.p.from}
          onCancel={close}
          onConnect={(g) => {
            void stage.p.confirm(g);
            setStage({ k: 'done', origin: stage.p.origin });
          }}
        />
      )}
      {stage.k === 'confirm' && !stage.p.cli && (
        <SiteConfirm p={stage.p} onStop={stage.p.number ? noNumber : close} onYes={connect} />
      )}
      <div
        className="flex flex-1 flex-col overflow-y-auto px-5 pb-10"
        style={stage.k === 'confirm' ? { display: 'none' } : undefined}
      >
        {stage.k === 'scan' && (
          <>
            {IS_EXTENSION && (
              <p className="mt-4 text-sm" style={{ color: MUTED }}>
                On this computer run <span className="font-mono text-white">bwalletx login</span> (or open a site&apos;s
                pairing link) and paste the link it prints below. Opening a pairing link in Chrome also lands here.
              </p>
            )}
            {camera ? (
              <Scanner onCode={(t) => start(t, 'camera')} />
            ) : (
              <button
                onClick={() => setCamera(true)}
                className="mt-4 rounded-xl py-2.5 text-sm font-semibold text-white"
                style={{ background: PANEL }}
              >
                Use webcam to scan a QR code
              </button>
            )}
            {!IS_EXTENSION && (
              <p className="mt-4 text-center text-sm" style={{ color: MUTED }}>
                On your computer, choose <b className="text-white">Use bWallet on your phone</b> and point the camera at
                the code.
              </p>
            )}
            <div className="mt-6 flex gap-2">
              <input
                value={paste}
                onChange={(e) => setPaste(e.target.value)}
                placeholder={
                  IS_EXTENSION ? 'Paste pairing link (https://www.bwallet.space/pair?…)' : 'Or paste a pairing link'
                }
                aria-label="Pairing link"
                className="flex-1 rounded-xl px-3 py-2.5 text-sm text-white outline-none"
                style={{ background: PANEL, border: '1px solid #2A2A2C' }}
              />
              <button
                disabled={!paste.trim()}
                onClick={() => start(paste, 'paste')}
                aria-label="Use pasted link"
                className="rounded-xl px-3"
                style={{ background: GOLD, color: '#000', opacity: paste.trim() ? 1 : 0.4 }}
              >
                <Link2 size={16} />
              </button>
            </div>
          </>
        )}

        {stage.k === 'joining' && (
          <div className="mt-24 flex flex-col items-center gap-3" style={{ color: MUTED }}>
            <BPulse size={28} />
            Checking the website…
          </div>
        )}

        {stage.k === 'done' && (
          <div className="mt-20 flex flex-col items-center text-center">
            <span
              className="grid h-14 w-14 place-items-center rounded-full"
              style={{ background: 'rgba(46,204,113,0.15)' }}
            >
              <Check size={28} color="#2ecc71" />
            </span>
            <p className="mt-4 text-lg font-bold text-white">
              {stage.origin === CLI_ORIGIN
                ? `Paired with the ${APP_NAME} CLI`
                : stage.proven
                  ? `Connected to ${new URL(stage.origin).host}`
                  : `Connected to a site that claims to be ${new URL(stage.origin).host}`}
            </p>
            <p className="mt-2 text-sm" style={{ color: MUTED }}>
              {IS_EXTENSION
                ? 'Requests are answered while the bWalletX side panel (or tab) is open; with it closed, CLI requests fail until you open it again.'
                : stage.back
                  ? returnHint(new URL(stage.origin).host, returnPlatform() === 'web')
                  : switchBackHint(
                      new URL(stage.origin).host,
                      Capacitor.getPlatform() === 'ios' || /iPhone|iPad|iPod/i.test(navigator.userAgent),
                    )}{' '}
              Disconnect any time in Settings › Paired websites.
            </p>
            {stage.back && (
              <button
                onClick={() => stage.back && goBack(stage.back, stage.extra)}
                data-testid="pair-return"
                className="mt-8 w-full rounded-xl py-3 font-bold"
                style={{ background: GOLD, color: '#000' }}
              >
                Return to {new URL(stage.back.ret).host}
              </button>
            )}
            <button
              onClick={onClose}
              className="mt-8 w-full rounded-xl py-3 font-bold"
              style={{ background: GOLD, color: '#000' }}
            >
              Done
            </button>
          </div>
        )}

        {stage.k === 'stopped' && (
          <div className="mt-20 flex flex-col items-center text-center" data-testid="pair-stopped">
            <p className="m-0 text-[20px] font-bold text-white">Stopped. You did the right thing.</p>
            <p className="mb-0 mt-3 text-[16px] leading-snug text-white">{stage.m}</p>
            <button
              onClick={onClose}
              className="mt-8 w-full rounded-xl py-3 font-bold"
              style={{ background: GOLD, color: '#000' }}
            >
              Done
            </button>
          </div>
        )}

        {stage.k === 'error' && (
          <div className="mt-20 flex flex-col items-center text-center">
            <p className="text-base font-semibold text-white">{stage.title ?? "Couldn't connect"}</p>
            <p className="mt-2 text-sm" style={{ color: MUTED }}>
              {stage.m}
            </p>
            <button
              onClick={() => setStage({ k: 'scan' })}
              className="mt-8 w-full rounded-xl py-3 font-bold"
              style={{ background: GOLD, color: '#000' }}
            >
              {IS_EXTENSION ? 'Try again' : 'Scan again'}
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
