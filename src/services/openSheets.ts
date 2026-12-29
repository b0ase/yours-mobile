/**
 * Is anything open on this wallet page that closing it would lose? Read off the page itself, so a sheet holds the
 * wallet open without having to say so, however it was made:
 *   - a dialog, or anything fixed that covers the page (`fixed inset-0`, or found by asking what lies on top);
 *   - a field somebody typed in that still has something in it: an amount, a name, half a password, a message.
 * A view with nothing to lose (the history, a picture, the menu) carries LOOK_ONLY and doesn't count; a sheet on top of
 * it still does. services/openSheets.test.ts lists those views, and fails for a sheet this wouldn't see.
 */
export const LOOK_ONLY = 'data-look-only';
export const SHEET_MARKS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  '.fixed.inset-0',
  '[data-holds-wallet]',
];
/** Where to look from above: the middle, and where a bottom sheet is. */
const POINTS = [
  [0.5, 0.5],
  [0.5, 0.85],
];

type Win = Pick<Window, 'getComputedStyle' | 'innerWidth' | 'innerHeight'>;

const seen = (el: Element, w: Win) => {
  const r = el.getBoundingClientRect();
  const s = w.getComputedStyle(el);
  return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.pointerEvents !== 'none';
};
/** Only the element that says so: a sheet opened inside it, or over it, counts. */
const lookOnly = (el: Element) => el.hasAttribute(LOOK_ONLY);
const covers = (el: Element, w: Win) => {
  if (w.getComputedStyle(el).position !== 'fixed') return false;
  const r = el.getBoundingClientRect();
  return r.width >= w.innerWidth * 0.9 && r.height >= w.innerHeight * 0.6;
};

export const sheetOpen = (d: Document = document, w: Win = window): boolean => {
  for (const el of d.querySelectorAll(SHEET_MARKS.join(','))) if (seen(el, w) && !lookOnly(el)) return true;
  for (const [x, y] of POINTS)
    for (const top of d.elementsFromPoint(w.innerWidth * x, w.innerHeight * y))
      for (let el: Element | null = top; el && el !== d.body; el = el.parentElement)
        if (covers(el, w) && !lookOnly(el)) return true;
  return false;
};

type Field = Element & { value?: string; type?: string; placeholder?: string };
/** What somebody looks for is typed again in a moment. */
const search = (el: Field) =>
  el.type === 'search' || /^\s*(search|find)\b/i.test(`${el.getAttribute('aria-label') ?? el.placeholder ?? ''}`);

/** Fields the person typed in, since the page was opened. */
export const typedSense = (d: Pick<Document, 'addEventListener'>) => {
  const typed = new Set<Field>();
  d.addEventListener(
    'input',
    (e) => {
      const el = e.target as Field | null;
      if (
        e.isTrusted &&
        el &&
        typeof el.getAttribute === 'function' &&
        !['checkbox', 'radio', 'range'].includes(el.type ?? '')
      )
        typed.add(el);
    },
    { capture: true, passive: true },
  );
  return {
    unsaved: () => {
      for (const el of typed) if (!el.isConnected) typed.delete(el);
      return [...typed].some((el) => !search(el) && !!(el.value ?? el.textContent ?? '').trim());
    },
  };
};
