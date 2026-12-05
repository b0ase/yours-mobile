import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { ServiceContext, type ServiceContextProps } from '../../contexts/ServiceContext';
import type { ChatRoom } from './messages';
import PendingDocBanner from './PendingDocBanner';
import { bannerViewFor, PLAIN_BANNER } from './pendingDoc';

const ID = '04ea9a26-6e55-4b19-8c16-ee76b8d7397a';
const roles = { alice: 'Seller', bob: 'Buyer' };
const offer = (status: string, extra: Record<string, unknown> = {}) => ({
  status,
  from: '$Alice',
  to: ['bob'],
  roles,
  ...extra,
});
const room = (pending: Record<string, unknown> = {}) =>
  ({ ticker: 'DEAL', metadata: { pending_doc: { id: ID, ...pending } } }) as unknown as ChatRoom;

const html = (r: ChatRoom, me: string, inChat = false) => {
  // The router's layout effects can't run in a server render, and React says so on every call: drop only that.
  const log = console.error;
  console.error = (...args: unknown[]) => {
    if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) log(...args);
  };
  try {
    return renderToStaticMarkup(
      // Review & sign's hook (useRoomSign) reads the wallet's services; rendering never calls them.
      createElement(
        ServiceContext.Provider,
        { value: {} as ServiceContextProps },
        createElement(MemoryRouter, null, createElement(PendingDocBanner, { room: r, me, inChat: () => inChat })),
      ),
    );
  } finally {
    console.error = log;
  }
};
const buttons = (markup: string) => [...markup.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]);

describe('offer', () => {
  const r = room({ offer: offer('offered') });

  test('the recipient sees who offers, their role, Accept and Counter', () => {
    const m = html(r, '$Bob');
    expect(m).toContain('Offer from $alice (Seller)');
    expect(m).toContain('You are the Buyer.');
    expect(buttons(m)).toEqual(['Accept', 'Counter']);
  });

  test('Accept is the review and sign path; Counter opens the bChatX page', () => {
    expect(bannerViewFor(r, ID, 'bob').actions).toEqual([
      { label: 'Accept', opens: 'review' },
      { label: 'Counter', opens: 'page' },
    ]);
  });

  test('the sender waits, with nothing to accept', () => {
    const m = html(r, 'alice');
    expect(m).toContain('Offer sent to $bob (Buyer)');
    expect(m).toContain('Waiting for their signature.');
    expect(buttons(m)).toEqual(['Open']);
  });

  test('a bystander, and an offer already being accepted, get no Accept', () => {
    expect(buttons(html(r, 'carol'))).toEqual(['Open']);
    expect(buttons(html(room({ offer: offer('accepting') }), 'bob'))).toEqual(['Open']);
  });

  test('stays up when the chat card has its own button', () => {
    expect(html(r, 'bob', true)).toContain('Offer from $alice');
  });

  test('a tapped notification naming another document gets the plain banner', () => {
    expect(bannerViewFor(r, 'other-doc', 'bob')).toEqual(PLAIN_BANNER);
  });
});

describe('agreed draft', () => {
  const shapes = {
    'on the offer': room({ offer: offer('draft', { agreedDraft: true }) }),
    'on the pending document': room({ offer: offer('draft'), agreedDraft: { at: 'x' } }),
    'with no offer': room({ agreedDraft: true }),
  };
  for (const [name, r] of Object.entries(shapes)) {
    test(`marked ${name}: ready to sign, never "not an offer"`, () => {
      const m = html(r, 'bob');
      expect(m).toContain('Agreed draft, ready to sign');
      expect(m).not.toContain('not an offer');
      expect(buttons(m)).toEqual(['Review &amp; sign']);
      expect(html(r, 'bob', true)).toContain('Agreed draft, ready to sign');
    });
  }

  test('an offer or a closed state wins over the mark', () => {
    expect(bannerViewFor(room({ offer: offer('offered'), agreedDraft: true }), ID, 'bob').kind).toBe('offer');
    for (const s of ['accepted', 'rejected', 'superseded']) {
      expect(bannerViewFor(room({ offer: offer(s), agreedDraft: true }), ID, 'bob').kind).toBe('plain');
    }
  });
});

describe("anything else: today's banner", () => {
  const cases: Record<string, Record<string, unknown>> = {
    'no offer': {},
    'plain draft': { offer: offer('draft') },
    'unmarked draft': { offer: offer('draft'), agreedDraft: false },
    rejected: { offer: offer('rejected') },
    'unknown status': { offer: offer('something-new') },
    junk: { offer: 'nope', trade: 7 },
    'offer with no sender': { offer: offer('offered', { from: null }) },
  };
  for (const [name, pending] of Object.entries(cases)) {
    test(name, () => {
      const m = html(room(pending), 'bob');
      expect(m).toContain('Document waiting for signature');
      expect(m).not.toContain('not an offer');
      expect(buttons(m)).toEqual(['Review &amp; sign']);
      expect(html(room(pending), 'bob', true)).toBe('');
    });
  }
});

describe('private offer: Withdraw on the seller banner (owner, 5 Dec 2026)', () => {
  test("the offer's contract ref comes from the mirrored trade, checked", async () => {
    const { pendingOfferRef } = await import('./pendingDoc');
    expect(pendingOfferRef(room({ offer: offer('offered', { trade: { ref: 'abc-1.x:2' } }) }))).toBe('abc-1.x:2');
    expect(pendingOfferRef(room({ offer: offer('offered') }))).toBeNull();
    expect(pendingOfferRef(room({ offer: offer('offered', { trade: { ref: '<script>' } }) }))).toBeNull();
    expect(pendingOfferRef(room({ offer: offer('offered', { trade: { ref: 5 } }) }))).toBeNull();
  });
  test('nothing extra before the wallet says it holds the offer (no Withdraw for the recipient, ever)', () => {
    const r = room({ offer: offer('offered', { trade: { ref: 'deal-1' } }) });
    expect(buttons(html(r, 'alice'))).toEqual(['Open']);
    expect(buttons(html(r, 'bob'))).toEqual(['Accept', 'Counter']);
  });
  test('what the banner says after a Withdraw tap', async () => {
    const { withdrawResultLine } = await import('../../services/swapAction');
    expect(withdrawResultLine({ success: true, data: { withdrawn: true, txid: 'ab' } })).toBe(
      "Offer withdrawn. The tokens are back in your wallet, so the old offer can't be used.",
    );
    expect(withdrawResultLine({ success: true, data: { withdrawn: false, alreadyCompleted: true } })).toBe(
      'The other party already completed this offer, so there was nothing to withdraw.',
    );
    expect(withdrawResultLine({ success: true, data: { withdrawn: false, alreadyCompleted: false } })).toBe(
      'This device holds nothing for this offer.',
    );
    expect(withdrawResultLine({ success: false, error: 'offline' })).toBe("Couldn't withdraw the offer: offline");
    expect(withdrawResultLine(null)).toBe("Couldn't withdraw the offer: no answer");
  });
});
