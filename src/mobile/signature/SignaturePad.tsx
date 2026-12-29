import { useEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useBackClose } from '../backStack';
import { APPEAR_HOLD_MS } from '../../pages/requests/sheetControls';
import { firstChoice, type DocCard } from './docCard';
import {
  SIG_H,
  SIG_VIEWBOX,
  SIG_W,
  padMode,
  padSize,
  screenToPad,
  signatureFromStrokes,
  strokesToPath,
  toBoxPoint,
  type SigStroke,
} from './signature';

/** Portrait phone: the pad is drawn rotated 90° so it runs along the long side (no need to turn the phone). */
const PORTRAIT_PHONE = '(orientation: portrait) and (pointer: coarse) and (max-width: 640px)';
const usePortraitPhone = () => {
  const mq = () => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(PORTRAIT_PHONE) : null);
  const [on, setOn] = useState(() => !!mq()?.matches);
  useEffect(() => {
    const m = mq();
    if (!m) return;
    const f = () => setOn(m.matches);
    f();
    m.addEventListener?.('change', f);
    return () => m.removeEventListener?.('change', f);
  }, []);
  return on;
};

type Props = {
  onCancel: () => void;
  /** The saved path, and the strokes it came from (in the 1000 × 250 box) for a caller that keeps them. */
  onSave: (svgPath: string, strokes: SigStroke[]) => void;
  /** Shown above the pad (e.g. the document being signed, for bit-sign phone signing). */
  details?: ReactNode;
  /** Replaces the default "Stays on this device" note. */
  note?: string;
  saveLabel?: string;
  /**
   * Document signing (owner, 7 Nov 2026): lengthwise on a landscape phone with the buttons in a column on the right;
   * a portrait phone shows only "Turn your phone sideways to sign", never a rotated pad.
   */
  sideways?: boolean;
  /** A "Review" button: hands back the drawing so far (the caller shows the document, then reopens the pad). */
  onReview?: (strokes: SigStroke[]) => void;
  /** Start from a kept drawing (after a Review), in the 1000 × 250 box. */
  initialStrokes?: SigStroke[];
  /** The portrait prompt's quiet lines: the document, its short code (the desktop's #first 8) and the signer. */
  turnInfo?: { title: string; code: string; signer?: string };
  /**
   * Signing a document (docCard.ts): offers the card signature first, and offers to keep a fresh one as the card's. Never
   * given to the card's own pad. Using the card signature hands back its path and no strokes.
   */
  card?: DocCard;
};

/** A phone outline that turns 90° once (the prompt's only motion; none with reduced motion, mobile.css). */
const TurnPhone = () => (
  <svg className="bw-sigpad-turn-phone" viewBox="0 0 64 64" width="72" height="72" aria-hidden="true">
    <rect x="21" y="8" width="22" height="40" rx="4" fill="none" stroke="currentColor" strokeWidth="2.5" />
    <line x1="29" y1="42" x2="35" y2="42" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
  </svg>
);

/** Longer than the gap in a double tap; short enough that nobody waits to draw. */
const SECOND_TAP_MS = 400;

/**
 * The card signature, or a fresh one. Either way up: nothing is drawn, so there is no need to turn the phone.
 *
 * ⚠ USING IT IS OFF FOR A MOMENT EACH TIME THIS APPEARS (APPEAR_HOLD_MS, as on every approval sheet): one request queued
 * behind another opens in the same place, so a double tap on the first would sign the second too. Refusing never waits.
 */
const CardChoice = (p: {
  path: string;
  details?: ReactNode;
  note?: string;
  onUse: () => void;
  onFresh: () => void;
  onReview?: () => void;
  onCancel: () => void;
}) => {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setArmed(true), APPEAR_HOLD_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="bw-sigpad-turn" data-testid="sigpad-card">
      <div className="bw-sigpad-turn-main">
        <h2 className="bw-sigpad-turn-title">Sign this document</h2>
        {p.details}
        <div className="bw-sigpad-card">
          <svg viewBox={SIG_VIEWBOX} role="img" aria-label="Your card signature">
            <path d={p.path} fill="#1b2a5a" />
          </svg>
        </div>
        {p.note && <p className="bw-sigpad-note">{p.note}</p>}
      </div>
      <div className="bw-sigpad-turn-btns">
        <button type="button" className="bw-sigpad-turn-primary" disabled={!armed} onClick={p.onUse}>
          Use my card signature
        </button>
        <button type="button" className="bw-sigpad-turn-secondary" onClick={p.onFresh}>
          Sign fresh
        </button>
        {p.onReview && (
          <button type="button" className="bw-sigpad-turn-text" onClick={p.onReview}>
            Review document
          </button>
        )}
        <button type="button" className="bw-sigpad-turn-text" data-cancel onClick={p.onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
};

/** The page under the sheet must not scroll, bounce or zoom while the pad is up. The screens with no pad scroll themselves. */
const useFixedWhileOpen = (sheet: RefObject<HTMLDivElement | null>) => {
  useEffect(() => {
    const el = sheet.current;
    const stop = (e: Event) => e.preventDefault();
    const move = (e: Event) => {
      if (!(e.target as Element | null)?.closest?.('.bw-sigpad-turn')) e.preventDefault();
    };
    el?.focus({ preventScroll: true });
    el?.addEventListener('touchmove', move, { passive: false });
    el?.addEventListener('gesturestart', stop);
    const body = document.body.style;
    const was = { overflow: body.overflow, overscroll: body.overscrollBehavior };
    body.overflow = 'hidden';
    body.overscrollBehavior = 'none';
    return () => {
      el?.removeEventListener('touchmove', move);
      el?.removeEventListener('gesturestart', stop);
      body.overflow = was.overflow;
      body.overscrollBehavior = was.overscroll;
    };
  }, [sheet]);
};

/**
 * Full-screen signing sheet. The pad has the strip's 4:1 shape, so the drawing maps 1:1 onto the
 * 1000 × 250 box. On a portrait phone the card-back sheet is drawn rotated 90° along the long side, and
 * pointer positions are mapped back into the pad's own (unrotated) space, so the saved signature is
 * the same as one drawn in landscape; a `sideways` (document) sheet asks for landscape instead. Strokes are kept in
 * the box, so a turn of the phone or a Review keeps them. Pointer events cover finger, stylus (with pressure) and
 * mouse (extension side panel).
 */
export const SignaturePad = ({
  onCancel,
  onSave,
  details,
  note,
  saveLabel = 'Save',
  sideways = false,
  onReview,
  initialStrokes,
  turnInfo,
  card: offered,
}: Props) => {
  // Fixed when the pad opens: a change of account while it is up can't change what the button hands over.
  const [card] = useState(offered);
  useBackClose(true, onCancel);
  const pad = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [strokes, setStrokes] = useState<SigStroke[]>(() => initialStrokes ?? []);
  const [error, setError] = useState('');
  const [choice, setChoice] = useState(() => firstChoice(card, initialStrokes));
  const [keep, setKeep] = useState(false);
  // The second tap of a double tap lands on whatever the new screen has put there: Review, or a dot on the pad. Nothing
  // but Cancel hears it.
  const turned = useRef(-Infinity);
  const turnTo = (to: 'card' | 'draw') => {
    turned.current = performance.now();
    setChoice(to);
  };
  const deaf = (e: { target: EventTarget; preventDefault: () => void; stopPropagation: () => void }) => {
    if (performance.now() - turned.current > SECOND_TAP_MS) return;
    if ((e.target as Element).closest?.('[data-cancel]')) return;
    e.preventDefault();
    e.stopPropagation();
  };
  const live = useRef<SigStroke | null>(null);
  const [, redraw] = useState(0);
  const mode = padMode({ sideways, portraitPhone: usePortraitPhone() });
  const rotated = mode === 'rotated';
  useFixedWhileOpen(root);

  const rect = () => {
    const r = pad.current?.getBoundingClientRect();
    return { left: r?.left ?? 0, top: r?.top ?? 0, width: r?.width ?? 0, height: r?.height ?? 0 };
  };
  const at = (cx: number, cy: number, pressure: number): [number, number, number] => {
    const r = rect();
    const { w, h } = padSize(r, rotated);
    const [x, y] = screenToPad(cx, cy, r, rotated);
    return toBoxPoint(x, y, pressure, w, h);
  };
  const pt = (e: RPointerEvent): [number, number, number] =>
    at(e.clientX, e.clientY, e.pointerType === 'pen' ? e.pressure || 0.5 : 0.5);
  const down = (e: RPointerEvent) => {
    if (e.button > 0) return;
    e.preventDefault();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    live.current = { pen: e.pointerType === 'pen', points: [pt(e)] };
    setError('');
    redraw((n) => n + 1);
  };
  const move = (e: RPointerEvent) => {
    if (!live.current) return;
    const events = (e.nativeEvent as PointerEvent).getCoalescedEvents?.() ?? [];
    if (events.length) {
      for (const c of events)
        live.current.points.push(at(c.clientX, c.clientY, live.current.pen ? c.pressure || 0.5 : 0.5));
    } else live.current.points.push(pt(e));
    redraw((n) => n + 1);
  };
  const up = () => {
    const s = live.current;
    live.current = null;
    if (s) setStrokes((all) => [...all, s]);
  };

  // Preview in the 1000 × 250 box the strokes are kept in (the saved path's space).
  const preview = strokesToPath([...strokes, ...(live.current ? [live.current] : [])], 0);

  const save = () => {
    const path = signatureFromStrokes(strokes, SIG_W, SIG_H);
    if (!path) {
      setError(strokes.length ? 'Too detailed to store. Clear and sign again.' : 'Sign in the box first.');
      return;
    }
    if (keep) card?.keep(path);
    onSave(path, strokes);
  };

  const box = (
    <div
      ref={pad}
      className="bw-sigpad-box"
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onContextMenu={(e) => e.preventDefault()}
    >
      <svg viewBox={SIG_VIEWBOX} preserveAspectRatio="none" aria-hidden="true">
        <path d={preview} fill="#1b2a5a" />
      </svg>
      <span className="bw-sigpad-x" aria-hidden="true">
        ×
      </span>
    </div>
  );
  const shownNote = (
    <p className="bw-sigpad-note">{error || note || 'Stays on this device. Nothing is sent or put on-chain.'}</p>
  );

  // Unticked: a signature is kept only by somebody who asked for it.
  const keepRow = card && (
    <label className="bw-sigpad-keep">
      <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
      {card.path ? 'Make this my card signature' : 'Keep this as my card signature'}
    </label>
  );

  return createPortal(
    <div
      ref={root}
      tabIndex={-1}
      onPointerDownCapture={deaf}
      onClickCapture={deaf}
      className={`bw-sigpad${rotated ? ' is-rotated' : ''}${sideways ? ' is-sideways' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={choice === 'card' ? 'Sign this document' : 'Draw your signature'}
    >
      {choice === 'card' && card ? (
        <CardChoice
          path={card.path}
          details={details}
          note={note}
          onUse={() => onSave(card.path, [])}
          onFresh={() => turnTo('draw')}
          onReview={onReview && (() => onReview([]))}
          onCancel={onCancel}
        />
      ) : mode === 'turn' ? (
        // Portrait (owner's iPhone review, 7 Nov 2026): full screen and calm, never the strip squeezed in. Turning to
        // landscape shows the pad with the drawing kept; rotation lock on is not a trap (Review document / Cancel).
        <div className="bw-sigpad-turn" data-testid="sigpad-turn">
          <div className="bw-sigpad-turn-main">
            <TurnPhone />
            <h2 className="bw-sigpad-turn-title">Turn your phone sideways to sign</h2>
            {turnInfo ? (
              <div className="bw-sigpad-turn-doc">
                <span>{turnInfo.title}</span>
                <span className="bw-sigpad-turn-code">{turnInfo.code}</span>
                {turnInfo.signer && <span>Signing as {turnInfo.signer}</span>}
              </div>
            ) : (
              details
            )}
          </div>
          <div className="bw-sigpad-turn-btns">
            {onReview && (
              <button type="button" className="bw-sigpad-turn-secondary" onClick={() => onReview(strokes)}>
                Review document
              </button>
            )}
            {card?.path && (
              <button type="button" className="bw-sigpad-turn-text" onClick={() => turnTo('card')}>
                Use my card signature instead
              </button>
            )}
            <button type="button" className="bw-sigpad-turn-text" data-cancel onClick={onCancel}>
              Cancel
            </button>
          </div>
        </div>
      ) : sideways ? (
        <div className="bw-sigpad-sheet">
          <div className="bw-sigpad-main">
            <div className="bw-sigpad-title">Sign with your finger</div>
            {details}
            {box}
            {shownNote}
            {keepRow}
          </div>
          <div className="bw-sigpad-side">
            {onReview && (
              <button type="button" onClick={() => onReview(strokes)}>
                Review
              </button>
            )}
            <button type="button" className="is-primary" onClick={save} disabled={!strokes.length}>
              {saveLabel}
            </button>
            <div className="bw-sigpad-side-row">
              <button type="button" onClick={() => setStrokes([])} disabled={!strokes.length}>
                Clear
              </button>
              <button type="button" onClick={() => setStrokes((s) => s.slice(0, -1))} disabled={!strokes.length}>
                Undo
              </button>
            </div>
            {card?.path && (
              <button type="button" className="bw-sigpad-side-cancel" onClick={() => turnTo('card')}>
                Use my card
              </button>
            )}
            <button type="button" className="bw-sigpad-side-cancel" data-cancel onClick={onCancel}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="bw-sigpad-sheet">
          <div className="bw-sigpad-title">{rotated ? 'Sign along the phone' : 'Sign with your finger'}</div>
          {/* A document's name and note were on the screen before; here they would push Save off a small screen. */}
          {!card && details}
          {box}
          {(!card || error) && shownNote}
          {keepRow}
          <div className="bw-sigpad-btns">
            <button type="button" onClick={() => setStrokes([])} disabled={!strokes.length}>
              Clear
            </button>
            <button type="button" onClick={() => setStrokes((s) => s.slice(0, -1))} disabled={!strokes.length}>
              Undo
            </button>
            {card?.path ? (
              <button type="button" onClick={() => turnTo('card')}>
                Use my card
              </button>
            ) : (
              <span />
            )}
            <button type="button" data-cancel onClick={onCancel}>
              Cancel
            </button>
            <button type="button" className="is-primary" onClick={save} disabled={!strokes.length}>
              {saveLabel}
            </button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
};

/** Redraw / Remove choice once a signature exists. */
export const ChangeSheet = ({
  onRedraw,
  onRemove,
  onClose,
}: {
  onRedraw: () => void;
  onRemove: () => void;
  onClose: () => void;
}) => {
  useBackClose(true, onClose);
  return createPortal(
    <div className="bw-sigpad" role="dialog" aria-modal="true" aria-label="Your signature" onClick={onClose}>
      <div className="bw-sigpad-menu" onClick={(e) => e.stopPropagation()}>
        <button type="button" onClick={onRedraw}>
          Redraw signature
        </button>
        <button type="button" className="is-danger" onClick={onRemove}>
          Remove signature
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>,
    document.body,
  );
};
