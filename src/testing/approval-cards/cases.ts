/**
 * The approval cards scripts/approval-cards-check.ts draws and measures: every kind BundleSheet has, with 0 to 10 lines
 * that start unticked, in short and long words. The requests go through the real buildSheetModel, so a line that starts
 * unticked here is one that starts unticked in the wallet.
 */
import type { BundleRequest } from '../../services/permissionBundle';
import { KEEPS_NOTHING } from '../../services/teamPass';

export const KINDS = [
  'connect',
  'signin',
  'post',
  'pay',
  'payMany',
  'connectAndPay',
  'private',
  'mint',
  'seal',
  'careful',
  'signonce',
  'live',
  'framed',
  'twoPays',
  'reconnectPay',
  'teamPass',
  'teamPassConnect',
  'teamEnd',
] as const;
export type CardKind = (typeof KINDS)[number];
export const COUNTS = [0, 1, 2, 3, 5, 10] as const;

export interface CardCase {
  kind: CardKind;
  /** Lines that start unticked. */
  n: number;
  /** Long names, long site text and the site's own banner above the card. */
  long: boolean;
}

/** Outputs of the many-payee payment; the last two go to one address, so they are one row. */
const MANY = 14;

/** SEAL and SIGN ONCE are for one request alone: with anything else the card is another kind, drawn in its own row.
 * CAREFUL needs something to be careful of. */
export const drawn = ({ kind, n }: CardCase) =>
  ['seal', 'signonce', 'teamPass', 'teamPassConnect', 'teamEnd'].includes(kind)
    ? n === 0
    : (kind !== 'careful' && kind !== 'twoPays') || n > 0;

const LONG_HOST = 'members.the-very-long-merchant-name-of-somewhere.example.com';
const LONG_WORDS =
  'We need this to show your saved items, keep your place between visits and let the people you choose see what you have shared with them, on every device you use';

/** A made-up site's request. Not written as a literal: reservedProtocols.test.ts lists the wallet's own from those. */
const proto = (level: number, name: string): [number, string] => [level, name];

export const caseRequest = (c: CardCase) => {
  const site = c.long ? LONG_HOST : 'shop.example.com';
  const req = (requestID: string, extra: Partial<BundleRequest>): BundleRequest => ({
    requestID,
    type: 'protocol',
    originator: site,
    ...extra,
  });
  const word = (i: number) => (c.long ? `customer service history and saved orders ${i}` : `orders ${i}`);
  const some = (make: (i: number) => BundleRequest) => Array.from({ length: c.n }, (_, i) => make(i));
  // Payment-history labels, balance and shared keys: the lines that start unticked on ordinary cards.
  const unticked = (i: number): BundleRequest => {
    if (i === 0)
      return req('balance', {
        basket: 'balance',
        balanceRead: true,
        protocolID: proto(1, 'balance'),
        counterparty: 'self',
      });
    return i % 2
      ? req(`label${i}`, {
          protocolID: proto(1, `action label ${word(i)}`),
          counterparty: 'self',
          usageType: 'generic',
        })
      : req(`shared${i}`, { protocolID: proto(2, `${word(i)} link`), counterparty: 'anyone', usageType: 'signing' });
  };
  const name = req('name', { protocolID: proto(1, 'identity key retrieval'), counterparty: 'self' });
  const basket = req('items', { type: 'basket', basket: 'tickets' });
  const signIn = req('signin', {
    protocolID: proto(2, 'bwallet sign in'),
    counterparty: 'anyone',
    usageType: 'signing',
  });
  const notes = req('notes', { protocolID: proto(2, 'shop notes'), counterparty: 'self', usageType: 'encrypting' });
  const pay = req('pay', {
    type: 'spending',
    spending: { satoshis: 250_000, lineItems: [{ type: 'output', satoshis: 250_000, description: 'Order 1182' }] },
    recipients: [{ to: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT', satoshis: 250_000 }],
    recipientsHash: 'h',
  });
  const many = Array.from({ length: MANY }, (_, i) => ({
    to: `1${String.fromCharCode(65 + Math.min(i, MANY - 2)).repeat(8)}TLRHtKNngkdXEeobR76b53LET`,
    satoshis: 1000 * (i + 1),
  }));
  const post = [
    req('bap', { type: 'basket', basket: 'bap' }),
    req('sigma', { protocolID: proto(1, 'sigma'), counterparty: 'self', usageType: 'signing' }),
  ];
  const secret = (i: number) =>
    i % 2
      ? req(`cert${i}`, {
          type: 'certificate',
          certificate: { verifier: `02${'ab'.repeat(32)}`, certType: `type ${i}`, fields: ['email', 'phone'] },
          reason: c.long ? LONG_WORDS : 'To send your receipt',
        })
      : req(`priv${i}`, {
          privileged: true,
          protocolID: proto(2, word(i)),
          counterparty: 'self',
          usageType: 'signing',
        });
  let mint: unknown;
  const items = ((): BundleRequest[] => {
    switch (c.kind) {
      case 'connect':
        return [name, basket, ...some(unticked)];
      case 'signin':
        return [name, signIn, ...some((i) => req(`live${i}`, { ...signIn, requestID: `live${i}`, addedLive: true }))];
      case 'post':
        return [
          ...post,
          ...some((i) =>
            i === 0
              ? req('chats', { protocolID: proto(2, 'agent history'), counterparty: 'self', usageType: 'encrypting' })
              : req(`more${i}`, { protocolID: proto(2, word(i)), counterparty: 'self', usageType: 'signing' }),
          ),
        ];
      case 'pay':
        return [pay, ...some(unticked)];
      case 'payMany':
        return [{ ...pay, spending: { satoshis: 105_000 }, recipients: many }, ...some(unticked)];
      case 'connectAndPay':
        return [pay, name, basket, ...some(unticked)];
      case 'private':
        return [notes, ...some((i) => req(`live${i}`, { ...notes, requestID: `live${i}`, addedLive: true }))];
      case 'mint':
        mint = { title: 'Mint 3 videos, locked to you', site, premiumSats: 200_000, feeSats: 1_200 };
        return [pay, ...some(unticked)];
      case 'seal':
        return [
          req('seal-1', {
            protocolID: proto(2, 'bitsign seal'),
            counterparty: 'anyone',
            seal: {
              title: 'Seal the agreement',
              docHash: 'ab12cd34'.repeat(8),
              handle: 'sam',
              roles: [],
              site,
              maxSats: 900,
            },
          } as unknown as Partial<BundleRequest>),
        ];
      case 'careful':
        return [name, ...some(secret)];
      case 'signonce':
        return [req('once:a', { protocolID: proto(1, 'bitcoin auth'), counterparty: 'anyone', usageType: 'signing' })];
      case 'framed':
        // background.ts askFramePair: the wallet's own question for a site inside another site.
        return [
          req('reconnect-frame-1', {
            protocolID: proto(1, 'identity key retrieval'),
            counterparty: 'self',
            reconnect: true,
            framePair: c.long ? `news.${LONG_HOST}` : 'news.example.org',
          }),
          ...some(unticked),
        ];
      case 'reconnectPay':
        return [
          pay,
          req('reconnect-1', { protocolID: proto(1, 'identity key retrieval'), counterparty: 'self', reconnect: true }),
          ...some(unticked),
        ];
      case 'twoPays':
        // Each further payment is a red line of its own, with payees of its own.
        return [
          pay,
          ...some((i) =>
            req(`pay${i}`, {
              type: 'spending',
              // Alone, it is big enough to change the amount on the button.
              spending: { satoshis: c.n === 1 ? 100_000 : 500 + i },
              // One of a pair pays more people than a step has room for: its payees go on over the next.
              recipients:
                c.n === 2 && i === 1
                  ? many
                  : [
                      {
                        to: `1${String.fromCharCode(65 + i).repeat(10)}SecondKNngkdXEeobR7`,
                        satoshis: c.n === 1 ? 99_800 : 300 + i,
                      },
                      { to: 'a custom script', satoshis: 100 },
                      { to: 'a custom script', satoshis: 100 },
                    ],
              recipientsHash: `h${i}`,
            }),
          ),
        ];
      // Team passes (services/teamPass.ts): alone, with who the person is, and ending them.
      case 'teamPass':
      case 'teamPassConnect':
      case 'teamEnd': {
        const at = Date.UTC(2026, 11, 31, 23, 30);
        const shared = {
          origin: `https://${site}${c.long ? ':8443' : ''}`,
          team: `t${'0'.repeat(31)}`,
          random: '0'.repeat(32),
        };
        const words =
          c.kind === 'teamEnd'
            ? {
                ...shared,
                kind: 'end' as const,
                browserKey: c.long ? null : 'a'.repeat(64),
                before: c.long ? at : null,
                keep: c.long ? 'b'.repeat(64) : KEEPS_NOTHING,
                at,
              }
            : {
                ...shared,
                kind: 'pass' as const,
                app: c.long ? 'The Very Long Name Of A Shop For Editors' : 'Example Editor',
                browserKey: 'a'.repeat(64),
                from: at,
                until: at + (c.long ? 47 * 60 + 59 : 24 * 60) * 60_000,
              };
        const pass = req('once:team', {
          protocolID: proto(2, 'sign team work'),
          counterparty: 'anyone',
          usageType: 'signing',
          teamPass: { words, account: `02${'ab'.repeat(32)}` },
        });
        return c.kind === 'teamPassConnect' ? [{ ...name, newSiteIdentity: true }, pass] : [pass];
      }
      case 'live':
        return [name, basket, ...some((i) => ({ ...unticked(i + 1), addedLive: true }))];
    }
  })();
  return { bundleID: `${c.kind}-${c.n}-${c.long}`, originator: site, items, ...(mint ? { mint } : {}) };
};
