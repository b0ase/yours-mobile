import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/**
 * Lines with a tick to make are never below the fold (owner, 27 Dec 2026: "If you untick permissions you must show them
 * in the card with no scrolling"). The card lays its rows out once, measures them, and puts as many on screen as really
 * fit with both buttons; the rest go on the next numbered step, and Allow is only on the last one.
 *
 * Nothing is counted or guessed: the sizes are the laid-out ones, taken again when the window, the text size, a button's
 * label or the lines change. With no measurement (a hidden window) every row is drawn, the card scrolls as it used to,
 * and Allow stays off until each row has been fully on screen.
 */

/**
 * Consecutive rows per step, none taller than `room` unless a single row is. Every row is on exactly one step. `from`
 * always starts a step: the one the person is on keeps its first row when a longer button leaves less room.
 *
 * `groups`: rows that belong together, a payment and who it pays (`of`: its name, for each row). They share a step when
 * they fit on one. When they can't, the first row is never left alone at the foot of a step, and a step that starts part
 * way through leaves room for `lead`: the line that says again which payment it is.
 */
export const packSteps = (
  heights: readonly number[],
  room: number,
  from = 0,
  groups?: { of: readonly (string | undefined)[]; lead: readonly number[] },
): number[][] => {
  const steps: number[][] = [];
  let used = 0;
  const inside = (i: number) => i > 0 && groups?.of[i] !== undefined && groups.of[i] === groups.of[i - 1];
  /** The room row `i` needs to go on the step so far: its own, or its whole group's where that would fit on a step. */
  const needs = (i: number) => {
    if (groups?.of[i] === undefined || inside(i) || !inside(i + 1)) return heights[i];
    let all = heights[i];
    for (let j = i + 1; inside(j); j++) all += heights[j];
    return all <= room ? all : heights[i] + heights[i + 1];
  };
  heights.forEach((h, i) => {
    const last = steps[steps.length - 1];
    if (last && i !== from && used + needs(i) <= room) {
      last.push(i);
      used += h;
    } else {
      steps.push([i]);
      used = h + (inside(i) ? (groups?.lead[i] ?? 0) : 0);
    }
  });
  return steps;
};

/**
 * Whether a row may count as read: all of it inside the part of the card above the buttons. A row taller than that part
 * can never be there whole, so its top and its bottom each have to have been (`edges` keeps which were).
 */
export const rowSeen = (
  row: { top: number; bottom: number },
  area: { top: number; bottom: number },
  edges: { top?: boolean; bottom?: boolean },
): boolean => {
  if (row.bottom - row.top <= 0 || area.bottom <= area.top) return false;
  const inside = (y: number) => y >= area.top - 1 && y <= area.bottom + 1;
  if (inside(row.top) && inside(row.bottom)) return true;
  if (row.bottom - row.top <= area.bottom - area.top) return false;
  if (inside(row.top)) edges.top = true;
  if (inside(row.bottom)) edges.bottom = true;
  return !!edges.top && !!edges.bottom;
};

/**
 * How much the card has given up so that its tallest line fits: 0 nothing; 1 the heading and buttons stop growing with
 * the phone's text size; 2 the lines stop growing at 130% too; 3 a site's own long
 * words are shortened (whole under the line's ⓘ); 4 the lines are their design size. Only as far as a line needs, or a long card in large text: more than
 * four steps give up 1, more than eight give up 2.
 */
export type Squeeze = 0 | 1 | 2 | 3 | 4;
const MOST: Squeeze = 4;
/** How many times their design size the lines may be, from squeeze 2 on. */
const LINES_GROW_TO: Record<Squeeze, number> = { 0: Infinity, 1: Infinity, 2: 1.3, 3: 1.15, 4: 1 };

/** A text size that stops growing at `most` times its design size, whatever the phone's text setting. */
export const cappedPx = (px: number, textScale: number, most: number): number =>
  textScale > most ? Math.round(((px * most) / textScale) * 100) / 100 : px;

export const manySteps = (steps: number, textScale: number, squeeze: Squeeze): boolean =>
  textScale > 1.15 && squeeze < 2 && steps > 4 * (squeeze + 1);

/** The phone's own text setting (Android's font size reaches px sizes too): drawn width over the plain width. */
const PROBE = 'MMMMMMMMMM';
const textScaleOf = (probe: HTMLElement | null): number => {
  const ctx = probe && document.createElement('canvas').getContext('2d');
  if (!probe || !ctx) return 1;
  ctx.font = '20px monospace';
  const plain = ctx.measureText(PROBE).width;
  const scale = plain > 0 ? probe.getBoundingClientRect().width / plain : 1;
  return scale > 0.5 && scale < 5 ? scale : 1;
};
export const textProbe = {
  text: PROBE,
  style: {
    position: 'absolute',
    visibility: 'hidden',
    pointerEvents: 'none',
    whiteSpace: 'nowrap',
    left: 0,
    top: 0,
    font: '20px monospace',
  },
} as const;

interface Measured {
  w: number;
  h: number;
  /** Everything on the card but the rows, the tallest it has been at this size (a longer button label wraps). */
  chrome: number;
  heights: Map<string, number>;
}

/** To the fraction of a pixel: a dozen rows each rounded down are a row's edge under the buttons. */
const heightOf = (el: HTMLElement) => el.getBoundingClientRect().height;
const leadKey = (el: HTMLElement) => `lead\n${el.dataset.stepLead}`;
const SCROLLER = '[data-approval-scroll]';
const parts = (rows: HTMLElement) => {
  const card = rows.closest<HTMLElement>(SCROLLER);
  const footer = card?.querySelector<HTMLElement>('[data-testid="approval-choices"]');
  const blocks = [...rows.querySelectorAll<HTMLElement>('[data-step-block]')];
  const leads = [...rows.querySelectorAll<HTMLElement>('[data-step-lead]')];
  return card && footer ? { card, footer, blocks, leads } : undefined;
};

export function useChoiceSteps(o: {
  /** One id per row block, in order. */
  ids: readonly string[];
  /** The rows' own container. */
  rows: RefObject<HTMLElement | null>;
  /** The payment each row belongs to, if any (packSteps). Its repeated line is measured from `[data-step-lead]`. */
  groupOf: (id: string) => string | undefined;
  /** The rows are off screen (Details is open): leave the last measurement alone. */
  paused: boolean;
}) {
  const { ids, rows, groupOf, paused } = o;
  const key = ids.join('\n');
  const size = useRef<Measured | null>(null);
  /** Measured again at the same window size: the step on screen stays where it is. */
  const keep = useRef(false);
  const [layout, setLayout] = useState<{ key: string; steps: number[][]; tall: boolean; spare: number } | null>(null);
  // The step is kept by its first row, so measuring again never throws the person back to the start.
  const [at, setAt] = useState('');
  const ready = layout?.key === key ? layout : null;
  const found = ready ? ready.steps.findIndex((s) => s.some((i) => ids[i] === at)) : 0;
  const step = Math.max(found, 0);
  const [, again] = useState(0);
  const [squeeze, setSqueeze] = useState<Squeeze>(0);
  const [textScale, setTextScale] = useState(1);

  // After every render, before it is painted: a label or a line can change the sizes at any of them. It settles because
  // the same sizes give the same steps, and `chrome` only grows at one size.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (paused || !rows.current) return;
    const p = parts(rows.current);
    if (!p || p.card.clientHeight === 0) return;
    const w = p.card.clientWidth;
    const h = p.card.clientHeight;
    // The buttons are pushed to the bottom, so the spare room is theirs: add up the pieces, not scrollHeight.
    const chrome =
      [...p.card.children].reduce(
        // The art is drawn in what is left over, so it is no part of what the lines have to leave room for.
        (n, c) => n + ((c as HTMLElement).dataset.hero === undefined ? heightOf(c as HTMLElement) : 0),
        0,
      ) - heightOf(rows.current);
    const was = size.current;
    const same = !!was && was.w === w && was.h === h;
    if (!ready) {
      const heights = new Map([
        ...p.blocks.map((b): [string, number] => [b.dataset.stepBlock ?? '', heightOf(b)]),
        ...p.leads.map((e): [string, number] => [leadKey(e), heightOf(e)]),
      ]);
      const most = same ? Math.max(was.chrome, chrome) : chrome;
      size.current = { w, h, chrome: most, heights };
      const list = ids.map((id) => heights.get(id) ?? 0);
      const room = h - most - 1;
      const of = ids.map(groupOf);
      const lead = of.map((g, i) => (g !== undefined && g === of[i - 1] ? (heights.get(`lead\n${g}`) ?? 0) : 0));
      const tooTall = list.some((x, i) => x + lead[i] > room);
      const scale = textScaleOf(p.card.querySelector('[data-text-probe]'));
      if (Math.abs(scale - textScale) > 0.02) setTextScale(scale);
      const steps = packSteps(list, room, keep.current ? ids.indexOf(at) : 0, { of, lead });
      if ((tooTall && squeeze < MOST) || manySteps(steps.length, scale, squeeze)) {
        // Give up a little more and measure again: the sizes so far were for a roomier card.
        size.current = null;
        setSqueeze((squeeze + 1) as Squeeze);
        return;
      }
      setLayout({
        key,
        steps,
        tall: tooTall,
        spare: room - list.reduce((a, b) => a + b, 0),
      });
      return;
    }
    const differs = (el: HTMLElement, id: string) => Math.abs(heightOf(el) - (was?.heights.get(id) ?? 0)) > 0.5;
    const moved =
      p.blocks.some((b) => differs(b, b.dataset.stepBlock ?? '')) || p.leads.some((e) => differs(e, leadKey(e)));
    if (same && !moved && chrome <= was.chrome + 0.5) return;
    // The taller buttons are kept, or the next layout (drawn with the shorter ones) would come back here for ever.
    keep.current = same;
    if (same) size.current = { ...was, chrome: Math.max(was.chrome, chrome) };
    else setSqueeze(0);
    setLayout(null);
  });

  // The window, the text size or a label changed: look again (the effect above decides whether to lay out afresh).
  useEffect(() => {
    if (!rows.current) return;
    const p = parts(rows.current);
    if (!p) return;
    const look = () => again((n) => n + 1);
    window.addEventListener('resize', look);
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(look);
    for (const el of [p.card, ...p.card.children, ...p.blocks]) ro?.observe(el);
    return () => {
      window.removeEventListener('resize', look);
      ro?.disconnect();
    };
  }, [rows, ready, step, paused]);

  const go = useCallback(
    (to: number) => {
      const first = ready?.steps[to]?.[0];
      if (first !== undefined) setAt(ids[first]);
    },
    [ready, ids],
  );
  return {
    /** The rows to draw now: this step's, or all of them while there is no measurement. */
    shown: ready ? new Set(ready.steps[step].map((i) => ids[i])) : new Set(ids),
    measured: !!ready,
    step,
    count: ready?.steps.length ?? 1,
    /** A row is taller than the card has room for: that step scrolls. */
    scrolls: !!ready?.tall,
    /** Room left on a card of one step. */
    spare: ready?.spare ?? 0,
    go,
    squeeze,
    /** Heading and buttons. */
    chromePx: (px: number) => (squeeze >= 1 ? cappedPx(px, textScale, 1.15) : px),
    /** The lines. */
    linePx: (px: number) => (squeeze >= 2 ? cappedPx(px, textScale, LINES_GROW_TO[squeeze]) : px),
  };
}
