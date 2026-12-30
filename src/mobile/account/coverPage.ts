/**
 * Makes everything on the page except `cover` impossible to press, focus or read with a screen reader (`inert`), and
 * keeps doing so for whatever is added later. Nothing is taken off the page: a payment under way goes on. An approval
 * shown inside this page (`OVER_COVER`) is left as it is, with only what is around it covered.
 */
export const OVER_COVER = 'data-over-cover';
const MARK = 'data-covered';

export const coverPage = (cover: Element, body: HTMLElement = document.body): (() => void) => {
  const free = (el: Element) => el === cover || el.hasAttribute(OVER_COVER);
  const walk = (parent: Element) => {
    for (const el of [...parent.children]) {
      if (free(el) || /^(SCRIPT|STYLE|LINK)$/.test(el.tagName)) continue;
      if (el.contains(cover) || el.querySelector(`[${OVER_COVER}]`)) {
        if (el.hasAttribute(MARK)) {
          el.removeAttribute(MARK);
          el.removeAttribute('inert');
        }
        walk(el);
      } else if (!el.hasAttribute('inert')) {
        el.setAttribute('inert', '');
        el.setAttribute(MARK, '');
      }
    }
  };
  walk(body);
  const seen = new MutationObserver(() => walk(body));
  seen.observe(body, { childList: true, subtree: true });
  return () => {
    seen.disconnect();
    for (const el of body.querySelectorAll(`[${MARK}]`)) {
      el.removeAttribute('inert');
      el.removeAttribute(MARK);
    }
  };
};
