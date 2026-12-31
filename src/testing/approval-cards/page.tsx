/** One approval card, drawn as prompt.html draws it, for scripts/approval-cards-check.ts. Never part of a build. */
import { type ComponentType, type ReactNode, createElement as h } from 'react';
import { MotionConfig } from 'framer-motion';
import { createPortal, flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import '../../index.css';
import { BottomMenuContext } from '../../contexts/BottomMenuContext';
import { ServiceContext } from '../../contexts/ServiceContext';
import { SnackbarContext } from '../../contexts/SnackbarContext';
import { SiteThemeFrame } from '../../mobile/theme/SiteThemeFrame';
import { AppearShield } from '../../pages/requests/AppearShield';
import { BundleSheet, type BundlePayload } from '../../pages/requests/BundleSheet';
import { payeeRows } from '../../pages/requests/payeeRows';
import { buildSheetModel } from '../../services/permissionBundle';
import { type CardCase, caseRequest } from './cases';

// The holds before a button works are real time; the check walks every step of every card, so they run fast here.
// With ?real they are left alone, for the taps the check aims at them.
const REAL = new URLSearchParams(location.search).has('real');
const realTimeout = window.setTimeout.bind(window);
if (!REAL)
  window.setTimeout = ((f: TimerHandler, ms?: number) => realTimeout(f, (ms ?? 0) / 50)) as typeof window.setTimeout;

const sent: { action?: string; [k: string]: unknown }[] = [];
const w = window as unknown as { chrome: unknown; cards: unknown };
w.chrome = {
  runtime: {
    id: 'cards',
    getURL: (p: string) => p,
    onMessage: { addListener: () => undefined, removeListener: () => undefined },
    sendMessage: (m: { action?: string }, cb?: (r: unknown) => void) => {
      sent.push(m);
      const r = m.action === 'GET_BUNDLE_ALLOWANCE' ? { success: true, data: { usdPerBsv: 40, defaultUsd: 5 } } : {};
      cb?.(r);
      return Promise.resolve(r);
    },
  },
  storage: { local: { get: async () => ({}), set: async () => undefined } },
};

const noop = () => undefined;
const menu = { selected: null, query: '', handleSelect: noop, clearSelection: noop, showMenu: noop, hideMenu: noop };
const account = {
  account: {
    name: 'sam',
    settings: {},
    addresses: { identityAddress: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT' },
    pubKeys: { identityPubKey: `02${'ab'.repeat(32)}` },
  },
};
const service = { chromeStorageService: { getCurrentAccountObject: () => account, getUsbSecurity: () => undefined } };
const theme = {
  name: 'The Merchant',
  bg: '#17191E',
  surface: '#17191E',
  text: '#FFFFFF',
  accent: '#38BDF8',
  accentHi: '#7DD3FC',
  onAccent: '#0F1013',
  origin: 'https://shop.example.com',
};
const give = (C: { Provider: unknown }, value: unknown, child: ReactNode) =>
  h(C.Provider as ComponentType<{ value: unknown; children?: ReactNode }>, { value }, child);

const root = createRoot(document.getElementById('root')!);
let n = 0;
const draw = (c: CardCase, inPage: boolean, request: BundlePayload, key: number) =>
  flushSync(() =>
    root.render(
      <MemoryRouter key={key}>
        {/* prompt-tab.tsx: the in-page sheet has its own 41 px header; every card sits under the origin strip. */}
        {inPage && <div style={{ height: 41, background: '#111' }} />}
        <div
          className="flex items-center justify-center relative p-0"
          style={{
            width: inPage ? '100%' : 'var(--wallet-width)',
            height: inPage ? 'calc(100vh - 41px)' : 'var(--wallet-height)',
          }}
        >
          <SiteThemeFrame originator={request.originator} theme={c.long ? (theme as never) : null}>
            {give(
              ServiceContext,
              service,
              give(
                SnackbarContext,
                { addSnackbar: noop },
                give(
                  BottomMenuContext,
                  menu,
                  <MotionConfig reducedMotion="always">
                    <BundleSheet request={request} onResponse={noop} />
                  </MotionConfig>,
                ),
              ),
            )}
          </SiteThemeFrame>
        </div>
      </MemoryRouter>,
    ),
  );

const presses = { count: 0 };
w.cards = {
  sent,
  /** Every payee and note the card has to draw. */
  owed(c: CardCase) {
    const { items } = caseRequest(c) as BundlePayload;
    const model = buildSheetModel({ originator: items[0]?.originator ?? '', items });
    return {
      payees: items.flatMap((i) => (i.recipients ? payeeRows(i).map((p) => p.to) : [])),
      notes: [
        ...model.lines.flatMap((l) => l.notes ?? []),
        ...items.flatMap((i) => (i.framePair ? [`${i.originator} is shown inside ${i.framePair}. Only allow it`] : [])),
      ],
      // The harness price: $40 a coin.
      pays: model.payment ? `${Math.round((model.payment.satoshis / 1e8) * 40 * 100)}¢` : '',
      remember:
        items.some((i) => i.type !== 'spending' && !i.reconnect) &&
        !['seal', 'signonce', 'teamPass', 'teamPassConnect', 'teamEnd'].includes(c.kind),
    };
  },
  show(c: CardCase, inPage: boolean) {
    sent.length = 0;
    draw(c, inPage, caseRequest(c) as BundlePayload, ++n);
  },
  /** Any other request screen, behind the shield the prompt window puts round them all; `over`: as a sheet over the page. */
  shield(id: string, over = false) {
    const sheet = (
      <div data-approval-scroll>
        <button
          autoFocus
          onClick={() => (document.querySelector('[data-presses]')!.textContent = `${++presses.count}`)}
        >
          Accept
        </button>
        <span data-presses>{presses.count}</span>
      </div>
    );
    flushSync(() =>
      root.render(<AppearShield id={id}>{over ? createPortal(sheet, document.body) : sheet}</AppearShield>),
    );
  },
  /** The same card with lines that joined while it was open. */
  join(c: CardCase, inPage: boolean, more: number) {
    const base = caseRequest(c) as BundlePayload;
    const late = (caseRequest({ ...c, kind: 'live', n: more }) as BundlePayload).items.filter((i) => i.addedLive);
    draw(
      c,
      inPage,
      { ...base, items: [...base.items, ...late.map((l) => ({ ...l, requestID: `late-${l.requestID}` }))] },
      n,
    );
  },
};
