import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { P2PKH, PrivateKey, Script, Utils } from '@bsv/sdk';
import { storeWallet } from '../../testing/storeWallet';
import { storeBannedWord } from '../storeBuild';
import { MEDIA_LABEL, planPrivateMedia, REVEAL_LABEL } from '../private/privateMint';
import { createActionLog } from './actionLog';
import { fixtureWallet, newId } from './fixtures';
import { Empty, PublicView, Row, VaultName } from './MintedParts';
import { appLink } from './openItem';
import { READERS } from './readers';
import { documentsReader, sheetsReader } from './readers/office';
import { openPrivate, privateReader } from './readers/private';
import { publicReader } from './readers/public';
import { KEEP_THUMBS, MintedStore } from './store';
import { drawable } from './thumb';
import type { MintedItem, Reader } from './types';
import {
  detailKey,
  failedText,
  NAME,
  nounFor,
  PUBLIC_VIEW,
  search,
  seenLabel,
  SEEN_MEANS,
  SUB,
  unopenedText,
} from './words';

const DAY = 86_400_000;
const T = Date.UTC(2026, 11, 20);
const list = (r: Reader, w: ReturnType<typeof fixtureWallet>) => r.list(w.wallet, createActionLog(w.wallet));
const read = async (r: Reader, w: ReturnType<typeof fixtureWallet>, i: MintedItem) => {
  const { small, ...detail } = await r.detail!(w.wallet, i, createActionLog(w.wallet));
  void small; // the picture has tests of its own
  return detail;
};
const yes = async () => true;
const storeFor = (readers: readonly Reader[] = READERS, is: (a: string) => Promise<boolean> = yes) =>
  new MintedStore(readers, is, 0);
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
};

afterEach(() => {
  (console.warn as unknown as { mockRestore?: () => void }).mockRestore?.();
});

describe('readers', () => {
  test('private media: type and date from the wallet, name and size only once opened', async () => {
    const w = fixtureWallet();
    await w.privateMedia({ name: 'Beach at dusk', mime: 'image/jpeg', kind: 'picture', at: T });
    await w.privateMedia({
      name: 'Song',
      mime: 'audio/mpeg',
      kind: 'music',
      at: T + DAY,
      file: new Array(600_000).fill(7),
    });
    const items = await list(privateReader, w);
    expect(items.map((i) => [i.kind, i.at, i.seen, i.title])).toEqual([
      ['picture', T, 'private', undefined],
      ['music', T + DAY, 'private', undefined],
    ]);
    // Listing opened nothing.
    expect(w.calls.some((c) => c.method === 'decrypt')).toBe(false);
    expect(await read(privateReader, w, items[0])).toEqual({ title: 'Beach at dusk', bytes: 300 });
    // The second is in two parts, so its place in the basket isn't its place in the list.
    expect(await read(privateReader, w, items[1])).toEqual({ title: 'Song', bytes: 600_000 });
    expect((await openPrivate(w.wallet, items[1]))?.file.length).toBe(600_000);
  });

  test('a revealed item is Public', async () => {
    const w = fixtureWallet();
    const txid = await w.privateMedia({ name: 'a', mime: 'image/png', kind: 'picture', at: T });
    w.reveal(txid, T + 1);
    const [i] = await list(privateReader, w);
    expect([i.seen, i.revealed, seenLabel(i)]).toEqual(['public', true, 'Public']);
    const other = fixtureWallet();
    await other.privateMedia({ name: 'b', mime: 'image/png', kind: 'picture', at: T });
    expect(seenLabel((await list(privateReader, other))[0])).toBe('Encrypted');
  });

  test('the reveals can’t be read: everything encrypted is still listed, as encrypted', async () => {
    const w = fixtureWallet();
    const txid = await w.privateMedia({ name: 'a', mime: 'image/png', kind: 'picture', at: T });
    await w.privateMedia({ name: 'b', mime: 'image/png', kind: 'picture', at: T + 1 });
    w.reveal(txid, T + 2);
    const listActions = w.wallet.listActions.bind(w.wallet);
    w.wallet.listActions = async (a, o) => {
      if (a.labels.includes(REVEAL_LABEL)) throw new Error('storage said no');
      return listActions(a, o);
    };
    const items = await list(privateReader, w);
    expect(items.map((i) => [i.at, seenLabel(i)])).toEqual([
      [T, 'Encrypted'],
      [T + 1, 'Encrypted'],
    ]);
  });

  test('public mints: only what this wallet made, one row for a run of copies', async () => {
    const w = fixtureWallet();
    w.publicMint({ name: 'Mine', mime: 'image/png', at: T, copies: 10 });
    w.publicMint({ name: 'Sent to me', mime: 'image/png', at: T, made: false });
    w.publicMint({ name: 'A book', mime: 'application/pdf', at: T });
    const items = await list(publicReader, w);
    expect(items.map((i) => [i.title, i.kind, i.copies, i.seen])).toEqual([
      ['Mine', 'picture', 10, 'public'],
      ['A book', 'document', 1, 'public'],
    ]);
    expect(await read(publicReader, w, items[0])).toEqual({ bytes: 200 });
  });

  test('a mint that never reached the network is left out; one still going says so', async () => {
    const w = fixtureWallet();
    w.publicMint({ name: 'Lost', mime: 'image/png', at: T });
    w.actions[0].status = 'nosend';
    await w.sheet({ id: newId(), n: 1, at: T });
    w.actions[1].status = 'sending';
    await w.document({ id: newId(), version: 1, at: T });
    w.actions[2].status = 'nosend';
    expect(await list(publicReader, w)).toEqual([]);
    const s = storeFor();
    await s.load(w.wallet, 'me');
    expect(s.snapshot('me').items.map((i) => [i.kind, i.pending])).toEqual([['sheet', true]]);
  });

  test('a spreadsheet saved ten times is one row with its newest version', async () => {
    const w = fixtureWallet();
    const id = newId();
    let last = '';
    for (let n = 1; n <= 10; n++) last = await w.sheet({ id, n, at: T + n, title: `Budget v${n}` });
    await w.sheet({ id: newId(), n: 1, at: T });
    const items = await list(sheetsReader, w);
    const s = items.find((i) => i.versions === 10)!;
    expect(items).toHaveLength(2);
    expect([s.txid, s.at, s.seen]).toEqual([last, T + 10, 'private']);
    const d = await read(sheetsReader, w, s);
    expect(d.title).toBe('Budget v10');
    expect(d.bytes).toBeGreaterThan(900);
  });

  test('documents: versions, forks left out, an edition is its own public item', async () => {
    const w = fixtureWallet();
    const id = newId();
    await w.document({ id, version: 1, at: T, title: 'Chapter one' });
    await w.document({ id, version: 2, at: T + 1 });
    await w.document({ id, version: 2, at: T + 2, kind: 'fork' });
    const pub = newId();
    await w.document({ id: pub, at: T + 3, kind: 'edition', openTitle: 'The Book' });
    const items = await list(documentsReader, w);
    expect(items.map((i) => [i.versions, i.seen, nounFor(i)])).toEqual([
      [2, 'encrypted', 'Document'],
      [1, 'public', 'Published edition'],
    ]);
    // The newest save has no name kept with it: the name of the one before does.
    expect((await read(documentsReader, w, items[0])).title).toBe('Chapter one');
    expect((await read(documentsReader, w, items[1])).title).toBe('The Book');
  });

  test('older documents whose saves used up the one before still say how many versions', async () => {
    const w = fixtureWallet();
    await w.document({ id: newId(), version: 7, at: T });
    expect((await list(documentsReader, w))[0].versions).toBe(7);
  });

  test('only names are ever decrypted for documents and spreadsheets', async () => {
    const w = fixtureWallet();
    await w.sheet({ id: newId(), n: 1, at: T, title: 'x' });
    await w.document({ id: newId(), version: 1, at: T, title: 'y' });
    for (const r of [sheetsReader, documentsReader]) await read(r, w, (await list(r, w))[0]);
    const used = w.calls
      .filter((c) => c.method === 'decrypt')
      .map((c) => (c.args as { protocolID: unknown }).protocolID);
    expect(used).toEqual([
      [1, 'boffice titles'],
      [1, 'boffice titles'],
    ]);
  });

  test('a name that will not open leaves the row with its type and date', async () => {
    const w = fixtureWallet();
    const other = fixtureWallet();
    await other.sheet({ id: newId(), n: 1, at: T, title: 'Not for you' });
    w.actions.push(...other.actions);
    const [i] = await list(sheetsReader, w);
    expect((await read(sheetsReader, w, i)).title).toBeUndefined();
    const html = renderToStaticMarkup(
      createElement(Row, { item: i, detail: {}, onOpen: () => {}, position: 1, total: 1 }),
    );
    expect(html).toContain('Spreadsheet');
    expect(html).toMatch(/20 Dec|Dec 20/);
  });

  test('broken notes and other apps’ outputs in the basket are skipped', async () => {
    const w = fixtureWallet();
    const id = newId();
    await w.sheet({ id, n: 1, at: T });
    for (const note of [
      'not json',
      'null',
      '{}',
      JSON.stringify({ keyID: '../../x', n: 1 }),
      JSON.stringify({ keyID: id, n: -1 }),
    ])
      w.actions.push({ ...w.actions[0], txid: newId() + newId(), outs: [{ ...w.actions[0].outs[0], note }] });
    expect(await list(sheetsReader, w)).toHaveLength(1);
  });

  test('against the real wallet storage: labels, tags, times and scripts come back as the readers expect', async () => {
    const real = await storeWallet();
    await real.fund(100_000);
    const before = Date.now();
    const plan = await planPrivateMedia(real.wallet, {
      file: [1, 2, 3],
      mime: 'text/plain',
      name: 'Diary',
      kind: 'document',
    });
    await real.wallet.createAction({
      description: 'Mint privately',
      outputs: plan.outputs,
      labels: [MEDIA_LABEL],
      options: { randomizeOutputs: false },
    });
    const id = newId();
    const { ciphertext } = await real.wallet.encrypt({
      plaintext: Utils.toArray('Rent', 'utf8'),
      protocolID: [1, 'boffice titles'],
      keyID: id,
      counterparty: 'self',
    });
    await real.wallet.createAction({
      description: 'Save a spreadsheet on chain',
      outputs: [
        {
          lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()).toHex(),
          satoshis: 546,
          outputDescription: 'Marks this save in your wallet',
          basket: 'bsheetsx',
          tags: [`sheet ${id}`],
          customInstructions: JSON.stringify({
            keyID: `${id}/coin`,
            n: 1,
            at: before,
            title: Utils.toBase64(ciphertext),
          }),
        },
        {
          lockingScript: new Script().writeOpCode(0).writeOpCode(0x6a).writeBin(new Array(700).fill(9)).toHex(),
          satoshis: 0,
          outputDescription: 'The spreadsheet, encrypted',
        },
      ],
      options: { randomizeOutputs: false },
    });
    const s = storeFor();
    await s.load(real.wallet, 'me');
    const { items, failed } = s.snapshot('me');
    expect(failed).toEqual([]);
    expect(items.map((i) => i.kind).sort()).toEqual(['document', 'sheet']);
    for (const i of items) expect(i.at).toBeGreaterThanOrEqual(before);
    s.want(items);
    await until(() => s.snapshot('me').details.size === 2);
    const d = (kind: string) => s.snapshot('me').details.get(detailKey(items.find((i) => i.kind === kind)!));
    expect(d('document')).toEqual({ title: 'Diary', bytes: 3 });
    expect(d('sheet')?.title).toBe('Rent');
    expect(d('sheet')?.bytes).toBeGreaterThan(700);
  }, 60_000);
});

describe('the list', () => {
  test('newest first across every source', async () => {
    const w = fixtureWallet();
    await w.sheet({ id: newId(), n: 1, at: T + 2 });
    await w.privateMedia({ name: 'a', mime: 'image/png', kind: 'picture', at: T + 3 });
    w.publicMint({ name: 'b', mime: 'video/mp4', at: T + 1 });
    await w.document({ id: newId(), version: 1, at: T + 4 });
    const s = storeFor();
    await s.load(w.wallet, 'me');
    expect(s.snapshot('me').items.map((i) => i.kind)).toEqual(['document', 'picture', 'sheet', 'video']);
  });

  test('one source failing is named and hides nothing else', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const w = fixtureWallet();
    await w.sheet({ id: newId(), n: 1, at: T, title: 'Secret plan' });
    await w.document({ id: newId(), version: 1, at: T });
    w.broken.add('bitcoin writer');
    const s = storeFor();
    await s.load(w.wallet, 'me');
    const snap = s.snapshot('me');
    expect(snap.items.map((i) => i.kind)).toEqual(['sheet']);
    expect(snap.failed).toEqual([{ id: 'documents', label: 'documents' }]);
    expect(failedText(['documents'])).toBe("Couldn't load your documents. They are still on chain.");
    expect(failedText(['a', 'b', 'c'])).toContain('a, b or c');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('storage said no');
    w.broken.clear();
    await s.load(w.wallet, 'me');
    expect(s.snapshot('me').failed).toEqual([]);
    expect(s.snapshot('me').items).toHaveLength(2);
  });

  test('documents and spreadsheets still show when the transaction list can’t be read', async () => {
    spyOn(console, 'warn').mockImplementation(() => {});
    const w = fixtureWallet();
    await w.sheet({ id: newId(), n: 1, at: T });
    w.publicMint({ name: 'b', mime: 'video/mp4', at: T });
    w.broken.add('actions');
    const s = storeFor();
    await s.load(w.wallet, 'me');
    expect(s.snapshot('me').items.map((i) => i.kind)).toEqual(['sheet']);
    expect(s.snapshot('me').failed.map((f) => f.id)).toEqual(['public']);
  });

  test('switching account: the last account’s rows are gone at once, late answers are dropped', async () => {
    const a = fixtureWallet();
    const b = fixtureWallet();
    await a.sheet({ id: newId(), n: 1, at: T, title: 'A only' });
    await b.document({ id: newId(), version: 1, at: T });
    const s = storeFor();
    await s.load(a.wallet, 'A');
    expect(s.snapshot('A').items).toHaveLength(1);
    // Asked for B before anything of B's is loaded: nothing, not A's.
    expect(s.snapshot('B').items).toEqual([]);
    const seen: string[][] = [];
    s.subscribe(() => seen.push(s.snapshot('B').items.map((i) => i.kind)));
    const slowA = s.load(a.wallet, 'A');
    await Promise.all([s.load(b.wallet, 'B'), slowA]);
    expect(seen.flat().filter((k) => k !== 'document')).toEqual([]);
    expect(s.snapshot('B').items.map((i) => i.kind)).toEqual(['document']);
    expect(s.snapshot('A').items).toEqual([]);
  });

  test('a name opened for the last account never lands in the next one', async () => {
    const a = fixtureWallet();
    await a.sheet({ id: newId(), n: 1, at: T, title: 'A only' });
    const s = storeFor();
    await s.load(a.wallet, 'A');
    s.want(s.snapshot('A').items);
    s.clear();
    await s.load(fixtureWallet().wallet, 'B');
    await new Promise((r) => setTimeout(r, 30));
    expect(s.snapshot('B').details.size).toBe(0);
  });

  test('a wallet still on the account before is not listed at all', async () => {
    const w = fixtureWallet();
    await w.sheet({ id: newId(), n: 1, at: T });
    const s = storeFor(READERS, async () => false);
    await s.load(w.wallet, 'me');
    expect([s.snapshot('me').phase, s.snapshot('me').items.length, w.calls.length]).toEqual(['wrong', 0, 0]);
    // It changed under the load: what was read is thrown away.
    let asked = 0;
    const late = storeFor(READERS, async () => ++asked === 1);
    await late.load(w.wallet, 'me');
    expect([late.snapshot('me').phase, late.snapshot('me').items.length]).toEqual(['wrong', 0]);
  });

  test('a lock empties it', async () => {
    const w = fixtureWallet();
    await w.sheet({ id: newId(), n: 1, at: T });
    const s = storeFor();
    await s.load(w.wallet, 'me');
    s.clear();
    expect(s.snapshot('me').items).toEqual([]);
  });

  test('500 items: listing opens nothing, and only the rows asked for are opened', async () => {
    const w = fixtureWallet();
    // Sealing a title is real encryption and slow, so only the newest 200 rows (listed first) carry one: every row
    // asked for below is among them, and listing must still open none of them.
    const titled = (i: number, t: string) => (i >= 150 ? { title: `${t} ${i}` } : {});
    for (let i = 0; i < 250; i++) await w.sheet({ id: newId(), n: 1, at: T + i, ...titled(i, 'Sheet'), bytes: 50 });
    for (let i = 0; i < 250; i++) await w.document({ id: newId(), version: 1, at: T + i, ...titled(i, 'Doc') });
    const s = storeFor();
    await s.load(w.wallet, 'me');
    const { items } = s.snapshot('me');
    expect(items).toHaveLength(500);
    const opened = () => w.calls.filter((c) => c.method === 'decrypt').length;
    expect(opened()).toBe(0);
    s.want(items.slice(0, 12));
    // Scrolled on before those were done: the ones left behind are not opened.
    s.want(items.slice(100, 112));
    expect(items.slice(0, 112).every((i) => i.at >= T + 150)).toBe(true); // all titled
    await until(() => items.slice(100, 112).every((i) => s.snapshot('me').details.has(detailKey(i))));
    expect(opened()).toBeLessThanOrEqual(16);
  }, 60_000);
});

/** A picture as this test can tell it apart: what it was drawn from, and whether it was let go. */
type Fake = ImageBitmap & { from: number[]; closed: boolean };
const pen = () => {
  const drawn: Fake[] = [];
  const draw = async (s: { bytes: Uint8Array }) => {
    const f = { from: [...s.bytes], closed: false, close: () => void (f.closed = true) } as Fake;
    drawn.push(f);
    return f as ImageBitmap;
  };
  return { drawn, draw };
};
const jpeg = (n: number, first = 1) => [0xff, 0xd8, 0xff, first, ...Array.from({ length: n - 4 }, (_, i) => i & 255)];

describe('small pictures', () => {
  test('a private picture is drawn from its own bytes, whole, also when it is in several parts', async () => {
    const w = fixtureWallet();
    const files = [jpeg(900), jpeg(700_000, 2)];
    for (const [i, file] of files.entries())
      await w.privateMedia({ name: `P${i}`, mime: 'image/jpeg', kind: 'picture', at: T + i, file });
    const pub = jpeg(500, 3);
    w.publicMint({ name: 'Print', mime: 'image/jpeg', at: T - 1, body: pub });
    const p = pen();
    const s = new MintedStore(READERS, yes, 0, p.draw);
    await s.load(w.wallet, 'me');
    s.want(s.snapshot('me').items);
    await until(() => s.snapshot('me').thumbs.size === 3);
    expect(p.drawn.map((d) => d.from.length)).toEqual([700_000, 900, 500]);
    expect(p.drawn.map((d) => d.from[3])).toEqual([2, 1, 3]);
    s.clear();
    expect(p.drawn.every((d) => d.closed)).toBe(true);
  }, 60_000);

  test('names come first, one picture at a time, only for rows on screen, and few are kept', async () => {
    const w = fixtureWallet();
    const n = KEEP_THUMBS + 20;
    for (let i = 0; i < n; i++)
      await w.privateMedia({ name: `P${i}`, mime: 'image/png', kind: 'picture', at: T + i, file: jpeg(50) });
    let open = 0;
    const p = pen();
    const s = new MintedStore(READERS, yes, 0, async (x) => {
      expect([++open, s.snapshot('me').details.size >= 5]).toEqual([1, true]);
      await new Promise((r) => setTimeout(r, 1));
      open--;
      return p.draw(x);
    });
    await s.load(w.wallet, 'me');
    const { items } = s.snapshot('me');
    s.want(items.slice(0, 5));
    await until(() => s.snapshot('me').thumbs.size === 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(p.drawn).toHaveLength(5);
    for (let i = 5; i < n; i += 5) {
      s.want(items.slice(i, i + 5));
      await until(() => items.slice(i, i + 5).every((x) => s.snapshot('me').thumbs.has(x.key)));
    }
    expect(s.snapshot('me').thumbs.size).toBe(KEEP_THUMBS);
    expect(p.drawn.filter((d) => d.closed)).toHaveLength(20);
  }, 60_000);

  test('one drawn for the last account never lands in the next', async () => {
    const w = fixtureWallet();
    await w.privateMedia({ name: 'P', mime: 'image/png', kind: 'picture', at: T, file: jpeg(50) });
    const p = pen();
    let go = () => {};
    const s = new MintedStore(READERS, yes, 0, async (x) => {
      await new Promise<void>((r) => (go = r));
      return p.draw(x);
    });
    await s.load(w.wallet, 'A');
    s.want(s.snapshot('A').items);
    await until(() => s.snapshot('A').details.size === 1);
    await new Promise((r) => setTimeout(r, 20));
    await s.load(fixtureWallet().wallet, 'B');
    go();
    await until(() => p.drawn.length === 1);
    await new Promise((r) => setTimeout(r, 5));
    expect([s.snapshot('B').thumbs.size, p.drawn[0].closed]).toEqual([0, true]);
  });

  test('what is never drawn: SVG, a file that isn’t a picture, a video with no cover', () => {
    const pic = { kind: 'picture' } as MintedItem;
    expect(drawable(pic, [1], 'image/svg+xml; charset=utf-8')).toBeNull();
    expect(drawable(pic, [1], 'text/html')).toBeNull();
    expect(drawable({ kind: 'video' } as MintedItem, jpeg(100), 'video/mp4')).toBeNull();
    expect(drawable({ kind: 'document' } as MintedItem, jpeg(100), 'image/png')).toBeNull();
  });
});

describe('search', () => {
  const row = (key: string, title?: string) => ({ key, txid: 'a', title }) as MintedItem;
  test('finds opened titles by any words, whatever the case or accents, and says how many it couldn’t look at', () => {
    const items = [row('1', 'Café rent 2027'), row('2'), row('3'), row('4')];
    const details = new Map([
      [detailKey(items[1]), { title: 'RENT, cafe' }],
      [detailKey(items[2]), {}],
    ]);
    const r = search(items, details, ' cafe  Rent ');
    expect([r.found.map((i) => i.key), r.unopened]).toEqual([['1', '2'], 1]);
    expect(search(items, details, '  ')).toEqual({ found: items, unopened: 0 });
    expect(unopenedText(1)).toContain("isn't open yet");
  });
  test('looking for a title opens nothing', async () => {
    const w = fixtureWallet();
    await w.sheet({ id: newId(), n: 1, at: T, title: 'Rent' });
    const s = storeFor();
    await s.load(w.wallet, 'me');
    const { items, details } = s.snapshot('me');
    expect(search(items, details, 'rent')).toEqual({ found: [], unopened: 1 });
    expect(w.calls.some((c) => c.method === 'decrypt')).toBe(false);
  });
});

describe('private stays private', () => {
  test('no name reaches storage, the console or the network', async () => {
    const written: string[] = [];
    const g = globalThis as unknown as Record<string, unknown>;
    const had = { localStorage: g.localStorage, sessionStorage: g.sessionStorage, fetch: g.fetch };
    const store = {
      getItem: () => null,
      setItem: (k: string, v: string) => void written.push(k + v),
      removeItem: () => {},
    };
    Object.defineProperty(g, 'localStorage', { value: store, configurable: true, writable: true });
    Object.defineProperty(g, 'sessionStorage', { value: store, configurable: true, writable: true });
    g.fetch = async (u: string) => void written.push(`fetch ${u}`);
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) =>
      spyOn(console, k).mockImplementation((...a: unknown[]) => void written.push(JSON.stringify(a))),
    );
    try {
      const w = fixtureWallet();
      await w.sheet({ id: newId(), n: 1, at: T, title: 'ZEBRA sheet' });
      await w.document({ id: newId(), version: 1, at: T, title: 'ZEBRA doc' });
      await w.privateMedia({ name: 'ZEBRA photo', mime: 'image/png', kind: 'picture', at: T });
      const s = storeFor();
      await s.load(w.wallet, 'me');
      const { items } = s.snapshot('me');
      s.want(items);
      await until(() => s.snapshot('me').details.size === 3);
      expect([...s.snapshot('me').details.values()].every((d) => d.title?.startsWith('ZEBRA'))).toBe(true);
      for (const i of items) expect(appLink(i)?.url ?? '').not.toContain('ZEBRA');
      expect(written).toEqual([]);
    } finally {
      spies.forEach((x) => x.mockRestore());
      for (const [k, v] of Object.entries(had))
        Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
    }
  });

  test('the code itself never touches storage, fetch or a write to the wallet', () => {
    const dir = new URL('.', import.meta.url).pathname;
    const files = [...readdirSync(dir), ...readdirSync(`${dir}readers`).map((f) => `readers/${f}`)].filter(
      (f) => /\.tsx?$/.test(f) && !/test|fixtures/.test(f),
    );
    for (const f of files)
      expect([f, /localStorage|sessionStorage|indexedDB|fetch\(|\.createAction\b|internalizeAction|relinquish/.exec(readFileSync(dir + f, 'utf8'))?.[0]]).toEqual([f, undefined]); // prettier-ignore
  });

  test('links carry a checked transaction id and nothing else', () => {
    const doc = { source: 'documents', txid: 'a'.repeat(64), ref: {} } as MintedItem;
    expect(appLink(doc)?.url).toBe(`https://app.bwriterx.com/#open=${'a'.repeat(64)}`);
    expect(appLink({ ...doc, txid: 'a&title=x' })).toBeNull();
    const sheet = { ...doc, source: 'sheets' as const };
    expect(appLink(sheet)?.url).toBe(`https://bsheetsx.com/app#open=${'a'.repeat(64)}`);
    for (const txid of ['', 'A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(64)}&x=1`])
      expect(appLink({ ...sheet, txid })).toBeNull();
  });
});

describe('the name', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  test('the title is read out whole, and allowed in the store edition', () => {
    expect(renderToStaticMarkup(createElement(VaultName))).toContain('<h1 aria-label="bVaultX">');
    expect(storeBannedWord(`${NAME} ${SUB}`)).toBeNull();
  });
  test('every way in says bVaultX and goes to /m/vault; the old address is sent on', () => {
    const ways = {
      '../tabs/TopNav.tsx': "'bVaultX', () =>",
      '../wide/WideShell.tsx': "label: 'bVaultX'",
      '../phone/bappBarModel.ts': "label: 'bVaultX'",
      '../media/MediaSection.tsx': '/> bVaultX',
      '../bmint/BmintPage.tsx': '>bVaultX</Tab>',
      '../bmint/Studio.tsx': 'aria-label="See all in bVaultX"',
    };
    for (const [file, says] of Object.entries(ways)) {
      const s = src(file);
      expect([file, s.includes(says), s.includes('/m/vault'), s.includes('/m/minted')]).toEqual([
        file,
        true,
        true,
        false,
      ]);
      expect(s).not.toContain('bvaultx.com');
    }
    const routes = src('../tabs/MobileRoutes.tsx');
    expect(routes).toContain('path="vault" element={<MintedPage />}');
    expect(routes).toContain('path="minted" element={<Navigate to="/m/vault" replace />}');
  });
});

describe('words', () => {
  const all = () =>
    renderToStaticMarkup(createElement(PublicView)) + renderToStaticMarkup(createElement(Empty, { onMint: () => {} }));
  test('nothing the store edition bans, and no app name it must not say', () => {
    const text = all().replace(/<[^>]+>/g, ' ');
    expect(storeBannedWord(text)).toBeNull();
    expect(text).not.toMatch(/bWallet/);
    expect(text).not.toMatch(/\byours\b/i);
    // It says what is there, and promises nothing about what never will be: people may choose to put more on chain.
    expect(text).not.toMatch(/\bnever\b|not even encrypted/i);
  });
  test('the info sheet leaves out nothing the apps really put on chain', () => {
    const shows = (id: string) => PUBLIC_VIEW.find((v) => v.id === id)?.shows ?? '';
    for (const id of ['sheets', 'documents'])
      for (const said of ['which version', 'when it was saved', 'roughly how big', 'same random ID', 'belong together'])
        expect([id, shows(id)]).toEqual([id, expect.stringContaining(said)]);
    for (const said of ['title', 'author', "edition's name", 'pages', 'date', 'size', 'fingerprint'])
      expect(shows('editions')).toContain(said);
  });
  test('a document is never called private: its record names the wallet', () => {
    const doc = { seen: 'encrypted', kind: 'document' } as MintedItem;
    expect(seenLabel(doc)).toBe('Encrypted, ID shown');
    // A reveal post is signed and names the encrypted copy, so neither text may say its owner can't be known.
    for (const text of [
      SEEN_MEANS.find((s) => s.seen === 'private')?.means,
      PUBLIC_VIEW.find((v) => v.id === 'private')?.hidden,
    ])
      expect(text).not.toMatch(/whose/i);
    expect(SEEN_MEANS.find((s) => s.seen === 'encrypted')?.means).toContain("your wallet's public ID shows");
    expect(renderToStaticMarkup(createElement(PublicView))).toContain('public ID shows next to it');
    expect(PUBLIC_VIEW.find((v) => v.id === 'documents')?.shows).toContain("wallet's public ID");
  });
});
