/**
 * Team requests on the phone, from the page in the in-app browser to the card and the signature
 * (testing/teamPassPhone.child.ts): its own door, hub, chrome shim and worker. It runs the same background.ts as the
 * extension, so it draws the same card, and this is the proof.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { createElement as h, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { BottomMenuContext } from '../contexts/BottomMenuContext';
import { ServiceContext } from '../contexts/ServiceContext';
import { SnackbarContext } from '../contexts/SnackbarContext';
import { BundleSheet } from '../pages/requests/BundleSheet';
import { approvalKindForSheet } from '../services/approvalKind';
import { buildSheetModel, type BundleRequest } from '../services/permissionBundle';
import { teamPassCard, type TeamWords } from '../services/teamPass';

// Drawing to a string logs React's "useLayoutEffect does nothing on the server": not a fault here.
let quiet: { mockRestore: () => void };
beforeAll(() => {
  quiet = spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(() => quiet.mockRestore());

/** The words on the card the phone draws for this request. */
const drawn = (items: BundleRequest[]) => {
  const noop = () => undefined;
  const wrap = (C: { Provider: unknown }, value: unknown, child: ReactNode) =>
    h(C.Provider as ComponentType<{ value: unknown; children?: ReactNode }>, { value }, child);
  const menu = { selected: null, query: '', handleSelect: noop, clearSelection: noop, showMenu: noop, hideMenu: noop };
  const account = items[0].teamPass?.account;
  const service = {
    chromeStorageService: { getCurrentAccountObject: () => ({ account: { pubKeys: { identityPubKey: account } } }) },
  };
  const sheet = h(BundleSheet, {
    request: { bundleID: 'b1', originator: items[0].originator, items },
    onResponse: noop,
  });
  const html = renderToStaticMarkup(
    h(
      MemoryRouter,
      null,
      wrap(ServiceContext, service, wrap(SnackbarContext, { addSnackbar: noop }, wrap(BottomMenuContext, menu, sheet))),
    ),
  );
  const text = html
    .replace(/<[^>]+>/g, '')
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&');
  return text;
};

test('from the in-app browser to the signature', async () => {
  const p = Bun.spawn([process.execPath, new URL('../testing/teamPassPhone.child.ts', import.meta.url).pathname], {
    stdout: 'pipe',
    stderr: 'inherit',
    timeout: 80_000,
    killSignal: 'SIGKILL',
  });
  const line = (await new Response(p.stdout).text()).split('\n').find((l) => l.startsWith('RESULT '));
  expect(line).toBeDefined();
  const r = JSON.parse(line!.slice(7));

  for (const name of ['pass', 'end'] as const) {
    const { kind, items, words, checksOut, signed, answers } = r[name] as {
      kind: string;
      items: BundleRequest[];
      words: TeamWords;
      checksOut: boolean;
      signed: number;
      answers: boolean[];
    };
    expect([kind, items.length, items[0].requestID.startsWith('once:team:')]).toEqual(['bundle', 1, true]);
    expect(items[0].teamPass?.words).toEqual(words);
    expect(approvalKindForSheet(buildSheetModel({ originator: items[0].originator, items }))).toBe('team');
    // The card itself: every line of it, read from the text the page asked to have signed.
    const card = teamPassCard(words);
    const text = drawn(items);
    for (const l of [...card.lines, card.button, card.host, 'Block this site']) expect(text).toContain(l);
    if (words.kind === 'pass') {
      expect(text).toContain('Let http://localhost:4795 sign your team work?');
      expect(card.lines[0]).toMatch(/^For 1 hour, from .+ until .+$/);
    }
    // One yes, one signature. Every other yes for the same card, at once or later, signs nothing.
    expect({ checksOut, signed, answers }).toEqual({ checksOut: true, signed: 1, answers: [true, false, false] });
  }

  // Nothing else under the protocol gets a card of any sort, and what a page adds of its own counts for nothing.
  expect(r.others).toEqual({ replies: Array(5).fill(false), card: null, signed: 0 });
  expect(r.extra).toEqual({ items: [[true, 'pass']] });
  expect(r.extraReply).toEqual({ code: 'ERR_PERMISSION_DENIED', signed: 0 });
  // Face ID, or the phone's own passcode, first.
  expect(r.gate).toEqual(['createSignature']);
}, 90_000);
