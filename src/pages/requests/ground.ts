import { APPEAR_HOLD_MS } from './sheetControls';

/**
 * What lies under a finger can change between two presses: a call comes up over an approval, or is answered and the
 * approval is there again. A press meant for one of them must never count for the other.
 *
 * One record for the whole page, kept by the outermost window of the wallet and read live by the approvals, which are
 * frames of their own in it (overlays.ts, PanelPrompt.tsx). Nothing is sent between them, so nothing can come late.
 *
 *  - `cover(true)`: a call lies over everything. Only what is inside it (GROUND_TOP) takes a press or a key, and what the
 *    page itself says is really on top of it there (`onTop`): nothing that can be seen is ever dead.
 *  - `shift()`: what is on top changed. Until APPEAR_HOLD_MS after the new picture was really drawn, nothing takes one.
 *  - A press counts by when it began: one that began before that is never counted, however late it is let go.
 */
export const GROUND_TOP = 'data-ground-top';

export class Ground {
  covered = false;
  /** Presses that began before this don't count. Infinity: the new picture isn't drawn yet. */
  freeAt = -Infinity;
  private turn = 0;
  private readonly watching = new Set<() => void>();

  constructor(
    readonly now: () => number = () => performance.now(),
    private readonly drawn: (then: () => void) => void = afterDrawn,
  ) {}

  cover(on: boolean) {
    this.covered = on;
  }
  shift() {
    const turn = ++this.turn;
    this.freeAt = Infinity;
    this.drawn(() => {
      if (turn === this.turn) this.freeAt = this.now() + APPEAR_HOLD_MS;
    });
    for (const f of [...this.watching]) {
      try {
        f();
      } catch {
        this.watching.delete(f); // its frame is gone
      }
    }
  }
  /** May this press count? `began`: when it did, by `now`. `top`: it is in what lies on top. */
  takes(began: number, top = false): boolean {
    return (top || !this.covered) && began >= this.freeAt;
  }
  watch(f: () => void): () => void {
    this.watching.add(f);
    return () => void this.watching.delete(f);
  }
}

/** The second frame after now begins only when the first was drawn. */
function afterDrawn(then: () => void) {
  if (typeof requestAnimationFrame !== 'function') return then();
  requestAnimationFrame(() => requestAnimationFrame(then));
}

type Holder = { __bwGround?: Ground };
const own = new Ground();
/** The outer window's when this is a frame of the wallet's own page; a frame of somebody else's can't be read. */
export const ground = (): Ground => {
  try {
    if (typeof window !== 'undefined' && window.parent !== window)
      return (window.parent as unknown as Holder).__bwGround ?? own;
  } catch {
    /* another site's page */
  }
  return own;
};
/** Is this what is seen at this point of this window? Asked of the page, and of each page it is a frame in. */
export const onTop = (el: Element, x: number, y: number, win: Window = window): boolean => {
  const hit = win.document.elementFromPoint(x, y);
  if (!hit || hit.closest(`[${GROUND_TOP}]`) || !(el.contains(hit) || hit.contains(el))) return false;
  const frame = win.frameElement;
  if (!frame) return true;
  const r = frame.getBoundingClientRect();
  return onTop(frame, r.left + frame.clientLeft + x, r.top + frame.clientTop + y, win.parent);
};
const middle = (el: Element): [number, number] => {
  const r = el.getBoundingClientRect();
  return [r.left + r.width / 2, r.top + r.height / 2];
};
/** Asked at the very moment an approval is sent: is what is pressed now what the person saw? */
export const groundIsStill = (): boolean => {
  const g = ground();
  return g.takes(g.now(), g.covered && onTop(document.documentElement, window.innerWidth / 2, window.innerHeight / 2));
};

/** Escape is an answer too: it refuses an approval. */
const isPress = (e: KeyboardEvent) => ['Enter', ' ', 'Spacebar', 'Escape'].includes(e.key);

/** When each press began, and whether it may count. One for each window. */
export class Presses {
  private readonly pointers = new Map<number, number>();
  private readonly keys = new Map<string, number>();
  private last = -Infinity;
  constructor(private readonly g: () => Ground) {}

  down(id: number, at: number, top: boolean) {
    if (this.pointers.size > 20) this.pointers.clear();
    this.pointers.set(id, at);
    this.last = at;
    return this.g().takes(at, top);
  }
  /** `id`: the pointer's, where the browser says it. `fromPointer` false: a key or a screen reader. */
  click(id: number | undefined, fromPointer: boolean, at: number, top: boolean) {
    return this.g().takes(
      fromPointer ? ((id === undefined ? undefined : this.pointers.get(id)) ?? this.last) : at,
      top,
    );
  }
  /** A key that is held down goes on "pressing": it began when it first went down, or before this window had it. */
  keyDown(key: string, repeat: boolean, at: number, top: boolean) {
    if (!repeat) this.keys.set(key, at);
    return this.g().takes(this.keys.get(key) ?? -Infinity, top);
  }
  keyUp(key: string, top: boolean) {
    const began = this.keys.get(key) ?? -Infinity;
    this.keys.delete(key);
    return this.g().takes(began, top);
  }
}

let guarded = false;
/** Put it on this window, once. It comes before every other listener, the page's own included. */
export function guardGround() {
  if (guarded || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  guarded = true;
  if (window.parent === window) (window as unknown as Holder).__bwGround = own;
  const p = new Presses(ground);
  const at = (e: Event) => ground().now() - Math.max(0, performance.now() - e.timeStamp);
  /** In the call, or really over it: under the finger, or for a key where the focus is. */
  const top = (e: Event) => {
    if (!ground().covered) return true;
    const el = e.target;
    if (!(el instanceof Element)) return false;
    if (el.closest(`[${GROUND_TOP}]`)) return true;
    return onTop(
      el,
      ...(e instanceof MouseEvent && (e.detail > 0 || e.type === 'pointerdown')
        ? ([e.clientX, e.clientY] as const)
        : middle(el)),
    );
  };
  const on = <K extends keyof WindowEventMap>(name: K, takes: (e: WindowEventMap[K]) => boolean, stop = true) =>
    window.addEventListener(
      name,
      (e) => {
        if (!e.isTrusted || takes(e)) return;
        e.stopImmediatePropagation();
        if (stop && e.cancelable) e.preventDefault();
      },
      { capture: true, passive: !stop },
    );
  // The end of a press is let through: a drag or a held button has to hear that it is over. What it presses is the click.
  on('pointerdown', (e) => p.down(e.pointerId, at(e), top(e)), false);
  on('click', (e) => p.click((e as PointerEvent).pointerId, e.detail > 0, at(e), top(e)));
  on('keydown', (e) => !isPress(e) || p.keyDown(e.key, e.repeat, at(e), top(e)));
  on('keyup', (e) => !isPress(e) || p.keyUp(e.key, top(e)));
}
