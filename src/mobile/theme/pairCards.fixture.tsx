/* eslint-disable react-refresh/only-export-components -- a test page's entry script, never hot-reloaded */
/**
 * Browser fixture for pair/pairCards.test.ts: the real pairing cards (PairSheet, CliPairConfirm, PairLoginHost), with a
 * made-up site on a made-up relay socket inside the page. Nothing leaves the page: every request is refused.
 */
import { createRoot } from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import { PrivateKey } from '@bsv/sdk';
import { ServiceContext, type ServiceContextProps } from '../../contexts/ServiceContext';
import { PAIR_VERSION, derivePairNumber, pairUrl, type HelloFrame } from '../../pair/protocol';
import { CLI_ORIGIN } from '../pair/agentPairing';
import PairSheet, { SiteConfirm } from '../pair/PairSheet';
import { askLogin } from '../pair/pairLogin';
import { PairLoginHost } from '../pair/PairLoginHost';
import type { PairFrom, PairSource } from '../pair/pairWords';
import { setAgentPairDeps } from '../pair/sessions';
import { wearConnectedSiteTheme } from './accent';
import type { AccentId } from './accents';

type Shown = {
  /** Which card: a site's Connect card, the CLI's, or the sign-in sheet that follows. */
  card: 'site' | 'cli' | 'login';
  host?: string;
  /** A developer's page: http://localhost:3000. */
  local?: boolean;
  source?: PairSource;
  /** The link asks for a return, as a page on this device does. */
  ret?: boolean;
  nm?: boolean;
  agent?: boolean;
  from?: PairFrom;
  /** The account's name; 'sam' unless given. */
  name?: string;
  /** More sites that ask to sign in, waiting behind the first. */
  queue?: string[];
  /** A confirmed address. No pairing has one today (sessions.ts), so the card is drawn by itself. */
  proven?: boolean;
  /** As in the phone app ("this phone"); otherwise as in a browser ("this device"). */
  phone?: boolean;
};
const w = window as unknown as {
  __SITE_THEME: { pack?: AccentId; pair: Shown };
  __READY?: boolean;
  __ERROR?: string;
  /** What the page got from the wallet, and the number it would show. */
  __SENT: string[];
  __NUMBER?: string;
  /** What was answered on each sign-in sheet, in order. */
  __ANSWERS: string[];
};
const { pack, pair } = w.__SITE_THEME;
const ADDRESS = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
w.__SENT = [];
w.__ANSWERS = [];
if (pair.phone) Capacitor.isNativePlatform = () => true;
window.fetch = () => Promise.reject(new Error('offline fixture'));
localStorage.setItem(`bwallet.name.${ADDRESS}`, pair.name ?? 'sam');
localStorage.setItem('bwx.region.v1', JSON.stringify({ country: 'US', at: Date.now() }));
localStorage.removeItem('bwallet.agentAccounts');
localStorage.removeItem('bwallet.pair.sessions');
if (pair.agent)
  localStorage.setItem(
    'bwallet.agentAccounts',
    JSON.stringify({
      [ADDRESS]: { identityAddress: ADDRESS, labels: [], stopped: false, dailyCapUsd: 5, createdAt: 1, kind: 'agent' },
    }),
  );

const origin =
  pair.card === 'cli' ? CLI_ORIGIN : pair.local ? 'http://localhost:3000' : `https://${pair.host ?? 'www.example.com'}`;
const site = PrivateKey.fromRandom();
const channel = 'AAECAwQFBgcICQoLDA0ODw';

class PageSocket {
  static OPEN = 1;
  readyState = 1;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ t: 'relay', verifiedOrigin: origin }) }), 0);
  }
  send(d: string) {
    w.__SENT.push(d);
    const f = JSON.parse(d) as HelloFrame;
    if (f.t === 'hello') void derivePairNumber(site, f.k, channel).then((n) => (w.__NUMBER = n));
  }
  close() {
    this.readyState = 3;
    w.__SENT.push('closed');
  }
}
window.WebSocket = PageSocket as unknown as typeof WebSocket;

const account = {
  name: 'Sam',
  addresses: { identityAddress: ADDRESS, bsvAddress: '', ordAddress: '' },
  pubKeys: { identityPubKey: '', bsvPubKey: '', ordPubKey: '' },
  settings: {},
};
const services = {
  chromeStorageService: { getCurrentAccountObject: () => ({ account }), getNetwork: () => 'mainnet' },
} as unknown as ServiceContextProps;
setAgentPairDeps({ ctx: undefined, currentId: ADDRESS, accountCount: 1 });

const link = pairUrl({
  v: PAIR_VERSION,
  r: 'relay.bwallet.space',
  c: channel,
  k: site.toPublicKey().toString(),
  o: origin,
  e: Math.floor(Date.now() / 1000) + 120,
  ...(pair.ret && { ret: `${origin}/`, rid: 'fixturefixturefixture1' }),
  ...(pair.nm && { nm: 1 as const }),
});

const App = () =>
  pair.card === 'login' ? (
    <PairLoginHost />
  ) : pair.proven ? (
    <div className="fixed inset-0 flex flex-col pt-14" style={{ background: 'var(--bw-bg)' }}>
      <SiteConfirm
        p={{
          origin,
          code: '4110',
          cli: false,
          from: pair.source ?? 'link',
          number: !!pair.nm,
          enterNumber: () => false,
          proven: true,
          returnPlan: null,
          takeReturn: () => null,
          signIn: false,
          signInAs: 'sam',
          confirm: async () => null,
          cancel: () => undefined,
          onGone: () => undefined,
          goneReason: () => undefined,
        }}
        onStop={() => undefined}
        onYes={() => undefined}
      />
    </div>
  ) : (
    <PairSheet initial={link} source={pair.source} allowCli={pair.card === 'cli'} onClose={() => undefined} />
  );

if (pack) wearConnectedSiteTheme(pack);
if (pair.card === 'login')
  for (const o of [origin, ...(pair.queue ?? []).map((h) => `https://${h}`)])
    void askLogin({
      host: new URL(o).host,
      origin: o,
      handle: pair.name ?? 'sam',
      proven: false,
      from: pair.from,
      number: pair.nm,
    }).then((ok) => w.__ANSWERS.push(`${new URL(o).host}: ${ok ? 'yes' : 'no'}`));
createRoot(document.getElementById('root') as HTMLElement).render(
  <ServiceContext.Provider value={services}>
    <App />
  </ServiceContext.Provider>,
);
const t0 = Date.now();
const wait = () => {
  if (document.querySelector('[data-testid="pair-warning"], [data-testid="pair-login-title"]'))
    return requestAnimationFrame(() => requestAnimationFrame(() => (w.__READY = true)));
  if (Date.now() - t0 > 10_000) return void (w.__ERROR = document.body.innerText || 'no card');
  setTimeout(wait, 20);
};
wait();
