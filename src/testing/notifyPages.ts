import { join } from 'node:path';

/**
 * Several open pages of one wallet (a side panel, tabs), each running its own copy of the real notification code over
 * one localStorage. As in a browser, a page hears of a change only when another page made it, a moment later.
 */
export type NotifyPage = typeof import('./notifyPage') & {
  /** Is the page in front of the person? Changing it tells the page, as the browser does. */
  see: (on: boolean) => void;
};

let code: Promise<string> | undefined;
const built = () =>
  (code ??= Bun.build({
    entrypoints: [join(import.meta.dir, 'notifyPage.ts')],
    format: 'cjs',
    target: 'browser',
    define: { 'import.meta.env': '({})' },
  }).then((r) => r.outputs[0].text()));

export async function walletPages() {
  const source = await built();
  const kept = new Map<string, string>();
  const pages: { listeners: ((e: { key: string }) => void)[] }[] = [];
  /** No room left: every write fails. */
  const disk = { full: false };
  const busy = new Map<string, Promise<unknown>>();
  const locks = {
    request: (name: string, f: () => Promise<unknown>) => {
      const run = (busy.get(name) ?? Promise.resolve()).then(f);
      busy.set(
        name,
        run.catch(() => undefined),
      );
      return run;
    },
  };
  const open = (visible = true): NotifyPage => {
    const page: (typeof pages)[number] = { listeners: [] };
    pages.push(page);
    const seen: (() => void)[] = [];
    const localStorage = {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (disk.full) throw new Error('QuotaExceededError');
        if (kept.get(k) === v) return;
        kept.set(k, v);
        for (const p of pages) if (p !== page) for (const f of p.listeners) setTimeout(() => f({ key: k }), 1);
      },
    };
    const window = {
      addEventListener: (type: string, f: (e: { key: string }) => void) =>
        void (type === 'storage' && page.listeners.push(f)),
    };
    const document = {
      visibilityState: visible ? 'visible' : 'hidden',
      addEventListener: (type: string, f: () => void) => void (type === 'visibilitychange' && seen.push(f)),
      removeEventListener: (_: string, f: () => void) => void seen.splice(seen.indexOf(f) >>> 0, 1),
    };
    const module = { exports: {} as NotifyPage };
    const world = { navigator: { locks }, crypto: globalThis.crypto };
    const names = ['module', 'exports', 'window', 'document', 'localStorage', 'navigator', 'globalThis'];
    new Function(...names, source)(
      module,
      module.exports,
      window,
      document,
      localStorage,
      world.navigator,
      new Proxy(globalThis, { get: (g, k) => (k in world ? world[k as 'crypto'] : Reflect.get(g, k)) }),
    );
    const see = (on: boolean) => {
      document.visibilityState = on ? 'visible' : 'hidden';
      [...seen].forEach((f) => f());
    };
    return { ...module.exports, see };
  };
  return { open, disk, kept };
}
