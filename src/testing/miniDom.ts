/**
 * Just enough of a page for react-dom to run real components and hooks in `bun test`, with no browser and no new
 * package. Text, attributes, presses and typing; no layout, no styles.
 *
 *   const dom = miniDom();                 // beforeAll
 *   await dom.render(createElement(Thing)) // act()s for you
 *   await dom.click('Pay');
 *   await dom.restore();                   // afterAll: puts every global back
 */
import type { ReactElement } from 'react';

class MiniNode {
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: MiniNode | null,
    public data = '',
  ) {}
  get nodeValue() {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = v;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    const all = this.parentNode?.childNodes ?? [];
    return all[all.indexOf(this) + 1] ?? null;
  }
  get parentElement() {
    return this.parentNode;
  }
  get isConnected(): boolean {
    return this.nodeType === 9 || !!this.parentNode?.isConnected;
  }
  appendChild(n: MiniNode) {
    return this.insertBefore(n, null);
  }
  insertBefore(n: MiniNode, before: MiniNode | null) {
    n.parentNode?.removeChild(n);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, n);
    n.parentNode = this;
    return n;
  }
  removeChild(n: MiniNode) {
    const at = this.childNodes.indexOf(n);
    if (at < 0) throw new Error('removeChild: not a child');
    this.childNodes.splice(at, 1);
    n.parentNode = null;
    return n;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  contains(n: MiniNode | null): boolean {
    for (let x = n; x; x = x.parentNode) if (x === this) return true;
    return false;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    if (this.nodeType === 3) return void (this.data = v);
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v) this.appendChild(new MiniNode(3, '#text', this.ownerDocument, v));
  }
  addEventListener() {}
  removeEventListener() {}
}

class MiniElement extends MiniNode {
  attrs: Record<string, string> = {};
  style: Record<string, unknown> = { setProperty: () => undefined };
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  offsetHeight = 0;
  constructor(tag: string, doc: MiniNode) {
    super(1, tag.toUpperCase(), doc);
  }
  get tagName() {
    return this.nodeName;
  }
  setAttribute(k: string, v: unknown) {
    this.attrs[k] = String(v);
  }
  getAttribute(k: string) {
    return this.attrs[k] ?? null;
  }
  hasAttribute(k: string) {
    return k in this.attrs;
  }
  removeAttribute(k: string) {
    delete this.attrs[k];
  }
  /** A <select>'s choices, which React sets one by one. */
  get options(): MiniNode[] {
    const under = (n: MiniNode): MiniNode[] => n.childNodes.flatMap((c) => (c.nodeName === 'OPTION' ? [c] : under(c)));
    return under(this);
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
  }
  focus() {}
  blur() {}
  scrollIntoView() {}
  scrollTo() {}
  setSelectionRange() {}
}

class MiniDocument extends MiniNode {
  documentElement: MiniElement;
  body: MiniElement;
  head: MiniElement;
  visibilityState = 'visible';
  defaultView: unknown = null;
  constructor() {
    super(9, '#document', null);
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }
  get activeElement() {
    return this.body;
  }
  createElement(tag: string) {
    return new MiniElement(tag, this);
  }
  createElementNS(ns: string, tag: string) {
    return Object.assign(new MiniElement(tag, this), { namespaceURI: ns });
  }
  createTextNode(t: string) {
    return new MiniNode(3, '#text', this, t);
  }
  createComment(t: string) {
    return new MiniNode(8, '#comment', this, t);
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
}

const memoryStore = (): Storage => {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
  };
};

type Props = Record<string, unknown>;
const propsOf = (n: MiniNode): Props => {
  const key = Object.keys(n).find((k) => k.startsWith('__reactProps$'));
  return key ? ((n as unknown as Record<string, Props>)[key] ?? {}) : {};
};
/** Fields and buttons are found by the words on them, their label or their placeholder. */
type Label = string | RegExp;

export const miniDom = (url = 'https://wallet.test/') => {
  const document = new MiniDocument();
  const events = new EventTarget();
  const nothing = () => undefined;
  const window = {
    document,
    location: new URL(url),
    history: { pushState: nothing, replaceState: nothing, back: nothing, state: null, length: 1 },
    navigator: globalThis.navigator,
    localStorage: memoryStore(),
    sessionStorage: memoryStore(),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame: (f: (t: number) => void) => setTimeout(() => f(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    matchMedia: () => ({ matches: false, addEventListener: nothing, removeEventListener: nothing }),
    getSelection: () => null,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    innerWidth: 390,
    innerHeight: 844,
    HTMLElement: MiniElement,
    HTMLIFrameElement: class {},
    Event,
    CustomEvent,
  };
  document.defaultView = window;
  const given: Record<string, unknown> = {
    window,
    document,
    localStorage: window.localStorage,
    sessionStorage: window.sessionStorage,
    HTMLElement: MiniElement,
    HTMLIFrameElement: window.HTMLIFrameElement,
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const before = Object.keys(given).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  for (const [k, value] of Object.entries(given))
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true, enumerable: true });

  const react = async () => {
    const [{ act }, { createRoot }] = await Promise.all([import('react-dom/test-utils'), import('react-dom/client')]);
    return { act, createRoot };
  };
  const roots: { unmount: () => void }[] = [];
  const all = (from: MiniNode): MiniNode[] => from.childNodes.flatMap((c) => [c, ...all(c)]);
  const find = (label: Label, tag = 'BUTTON') => {
    const is = (s: string) => (typeof label === 'string' ? s === label : label.test(s));
    return all(document.body).filter(
      (n): n is MiniElement =>
        n instanceof MiniElement &&
        n.nodeName === tag &&
        (is(n.textContent.trim()) || is(n.attrs['aria-label'] ?? '') || is(n.attrs.placeholder ?? '')),
    );
  };
  const event = (target: unknown, timeStamp = performance.now()) => ({
    timeStamp,
    target,
    currentTarget: target,
    stopPropagation: nothing,
    preventDefault: nothing,
  });
  const handler = (n: MiniElement, name: string) => propsOf(n)[name] as ((e: unknown) => unknown) | undefined;

  const dom = {
    window,
    text: () => document.body.textContent,
    has: (label: Label, tag?: string) => find(label, tag).length > 0,
    valueOf: (label: Label, tag = 'INPUT') => {
      const hit = find(label, tag);
      return hit.length ? String(propsOf(hit[0]).value ?? '') : null;
    },
    run: async (f: () => unknown) => {
      const { act } = await react();
      await act(async () => void (await f()));
    },
    /** Lets effects, promises and short timers run. */
    settle: (ms = 5) => dom.run(() => new Promise((r) => setTimeout(r, ms))),
    render: async (el: ReactElement) => {
      const { createRoot } = await react();
      const at = document.createElement('div');
      document.body.appendChild(at);
      const root = createRoot(at as unknown as Element);
      roots.push(root);
      const update = (next: ReactElement) => dom.run(() => root.render(next));
      await update(el);
      return { update, unmount: () => dom.run(() => root.unmount()) };
    },
    click: async (label: Label, tag?: string) => {
      const hit = find(label, tag).filter((n) => !propsOf(n).disabled);
      if (!hit.length) throw new Error(`Nothing to press called ${label}. On the page: ${dom.text()}`);
      await dom.run(() => void handler(hit[0], 'onClick')?.(event(hit[0])));
      await dom.settle();
    },
    /**
     * A button as it is drawn now, to press later: what a finger hits while the page is still changing. `at`: when the
     * finger came down, where the page hears of it only later.
     */
    grab: (label: Label, tag?: string) => {
      const n = find(label, tag)[0];
      if (!n) throw new Error(`Nothing called ${label}. On the page: ${dom.text()}`);
      const press = handler(n, 'onClick');
      return (at?: number) => dom.run(() => void press?.(event(n, at)));
    },
    type: async (label: Label, value: string, tag = 'INPUT') => {
      const hit = find(label, tag);
      if (!hit.length) throw new Error(`No field called ${label}. On the page: ${dom.text()}`);
      const field = Object.assign(Object.create(hit[0]) as MiniElement, { value });
      await dom.run(() => void handler(hit[0], 'onChange')?.(event(field)));
    },
    clear: async () => {
      await dom.run(() => roots.splice(0).forEach((r) => r.unmount()));
      document.body.textContent = '';
      window.localStorage.clear();
      window.sessionStorage.clear();
    },
    restore: async () => {
      await dom.clear();
      for (const [k, d] of before) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
  return dom;
};
