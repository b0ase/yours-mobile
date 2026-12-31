import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { PrivateKey, ProtoWallet, Utils, type CreateActionArgs, type WalletInterface } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';

(globalThis as Record<string, unknown>).__MINT_FEE_ADDRESS__ = '';
(globalThis as Record<string, unknown>).__MARKET_BLOCKLIST_URL__ = '';
(globalThis as Record<string, unknown>).__MARKET_REPORT_URL__ = '';
const { mintPic, picCost } = await import('./mintPic');
const { mintMedia } = await import('../mint/mintMedia');
const { myPics } = await import('./myPics');
const { EncryptedBadge, WhoCanOpen } = await import('./PicPrivacy');
const { listPrivateMedia, MEDIA_LABEL } = await import('../private/privateMint');
const { RepeatGuard } = await import('../../services/repeatGuard');

const TITLE = 'Garden on Sunday';
const WORDS = 'By the back door';
/** 3 KB that repeat nowhere, with a JPEG's start. */
const FILE = [0xff, 0xd8, 0xff, 0xe0, ...Array.from({ length: 3000 }, (_, i) => (i * i * 7 + i * 31 + (i >> 3)) & 255)];
const pic = {
  base64: Utils.toBase64(FILE),
  contentType: 'image/jpeg',
  title: TITLE,
  description: WORDS,
  feeSats: 0,
};
const hex = (s: string) => Utils.toHex(Utils.toArray(s, 'utf8'));

/** A wallet with real keys that keeps what it was asked to put in each transaction. Nothing is sent. */
function wallet(seed = PrivateKey.fromRandom()) {
  const keys = new ProtoWallet(seed);
  const made: CreateActionArgs[] = [];
  const w = {
    getPublicKey: (a: Parameters<WalletInterface['getPublicKey']>[0]) => keys.getPublicKey(a),
    encrypt: (a: Parameters<WalletInterface['encrypt']>[0]) => keys.encrypt(a),
    decrypt: (a: Parameters<WalletInterface['decrypt']>[0]) => keys.decrypt(a),
    // No issuer statement: that would be registered with a server.
    createSignature: async () => {
      throw new Error('no signing here');
    },
    createAction: async (a: CreateActionArgs) => {
      made.push(a);
      return { txid: made.length.toString(16).padStart(64, '0') };
    },
    listActions: async (a: Parameters<WalletInterface['listActions']>[0]) => {
      const all = made
        .map((m, i) => ({ m, txid: (i + 1).toString(16).padStart(64, '0') }))
        .filter(({ m }) => a.labels.some((l) => m.labels?.includes(l)));
      return {
        totalActions: all.length,
        actions: all.slice(a.offset ?? 0, (a.offset ?? 0) + (a.limit ?? 10)).map(({ m, txid }) => ({
          txid,
          outputs: (m.outputs ?? []).map((o, outputIndex) => ({ outputIndex, lockingScript: o.lockingScript })),
        })),
      };
    },
  };
  /** Every byte that goes into the transactions, scripts and all. */
  const onChain = () => made.flatMap((m) => (m.outputs ?? []).map((o) => o.lockingScript)).join('|');
  return { ctx: { wallet: w } as unknown as OneSatContext, w: w as unknown as WalletInterface, made, onChain };
}
/** Any 16-byte run of the picture, wherever it starts, in what goes on chain. */
const showsPicture = (chain: string) => {
  for (let i = 0; i + 16 <= FILE.length; i += 8) if (chain.includes(Utils.toHex(FILE.slice(i, i + 16)))) return true;
  return false;
};

describe('what goes into the transaction', () => {
  test('the ordinary mint puts the picture and its title there for anyone to read', async () => {
    const t = wallet();
    await mintMedia(t.ctx, {
      base64Content: pic.base64,
      contentType: pic.contentType,
      title: TITLE,
      description: '',
      collection: { kind: 'none' },
      feeSats: 0,
    });
    expect(t.onChain()).toContain(Utils.toHex(FILE.slice(0, 500)));
    expect(t.onChain()).toContain(hex(TITLE));
    expect(showsPicture(t.onChain())).toBe(true);
  });
  test('unticked: no part of the picture, its title, its type or the words typed with it', async () => {
    const t = wallet();
    expect(await mintPic(t.ctx, { ...pic, share: false }, new RepeatGuard())).toMatchObject({ sealed: true });
    expect(t.made.length).toBe(1);
    const chain = t.onChain();
    expect(chain.length).toBeGreaterThan(FILE.length * 2);
    expect(showsPicture(chain)).toBe(false);
    for (const s of [TITLE, WORDS, 'image/jpeg', 'bpics', 'bWallet'])
      expect([s, chain.includes(hex(s))]).toEqual([s, false]);
    // Nor in what the wallet writes down about it.
    const said = JSON.stringify(t.made[0], (k, v) => (k === 'lockingScript' ? undefined : v));
    expect(said).not.toContain(TITLE);
  });
  test('unticked: this wallet opens it again, whole; another wallet cannot', async () => {
    const t = wallet();
    await mintPic(t.ctx, { ...pic, share: false }, new RepeatGuard());
    const { items, more } = await listPrivateMedia(t.w);
    expect(more).toBe(false);
    expect(items.map((i) => [i.header.name, i.header.mime])).toEqual([[TITLE, 'image/jpeg']]);
    expect([...items[0].file]).toEqual(FILE);
    const other = wallet();
    other.made.push(...t.made);
    expect((await listPrivateMedia(other.w)).items).toEqual([]);
  });
  test('ticked: public, with the bPics tag and the words typed', async () => {
    const t = wallet();
    expect(await mintPic(t.ctx, { ...pic, share: true })).toMatchObject({ sealed: false });
    for (const s of [TITLE, WORDS, 'image/jpeg', 'bpics']) expect(t.onChain()).toContain(hex(s));
    expect(showsPicture(t.onChain())).toBe(true);
  });
  test('a private picture is not paid for twice, though its bytes differ each time', async () => {
    const t = wallet();
    const g = new RepeatGuard();
    await mintPic(t.ctx, { ...pic, share: false }, g);
    await expect(mintPic(t.ctx, { ...pic, share: false }, g)).rejects.toThrow(/already on its way/);
    expect(t.made.length).toBe(1);
    await mintPic(t.ctx, { ...pic, title: 'Another', share: false }, g);
    // Another account may mint the same picture.
    await mintPic(wallet().ctx, { ...pic, share: false }, g);
    expect(t.made.length).toBe(2);
  });
  test('nor when the wallet is still trying to send the first one', async () => {
    const t = wallet();
    const g = new RepeatGuard();
    const txid = 'c'.repeat(64);
    const ctx = {
      wallet: {
        ...t.w,
        createAction: async () => {
          throw Object.assign(new Error('not yet'), { sendWithResults: [{ txid, status: 'sending' }] });
        },
      },
    } as unknown as OneSatContext;
    await expect(mintPic(ctx, { ...pic, share: false }, g)).rejects.toThrow('not yet');
    await expect(mintPic(t.ctx, { ...pic, share: false }, g)).rejects.toThrow(/already on its way/);
  });
  test('one that failed outright can be tried again', async () => {
    const t = wallet();
    const g = new RepeatGuard();
    const ctx = {
      wallet: {
        ...t.w,
        createAction: async () => {
          throw new Error('no money');
        },
      },
    } as unknown as OneSatContext;
    await expect(mintPic(ctx, { ...pic, share: false }, g)).rejects.toThrow('no money');
    await mintPic(t.ctx, { ...pic, share: false }, g);
    expect(t.made.length).toBe(1);
  });
  test('the cost shown covers the bytes a private picture really takes', async () => {
    const t = wallet();
    await mintPic(t.ctx, { ...pic, share: false }, new RepeatGuard());
    const real = t.onChain().length / 2;
    const { networkSats } = picCost(FILE.length, false, 1000, 0);
    expect(networkSats).toBeGreaterThanOrEqual(real);
    expect(picCost(FILE.length, true, 1000, 0).networkSats).toBeLessThan(networkSats);
  });
});

describe('the private list', () => {
  test('starts from the newest, and says when there are older ones', async () => {
    const t = wallet();
    for (let i = 0; i < 5; i++)
      await mintPic(t.ctx, { ...pic, title: `Picture ${i}`, share: false }, new RepeatGuard());
    const two = await listPrivateMedia(t.w, 2);
    expect(two.items.map((i) => i.header.name)).toEqual(['Picture 4', 'Picture 3']);
    expect(two.more).toBe(true);
    const all = await listPrivateMedia(t.w, 5);
    expect(all.items.length).toBe(5);
    expect(all.more).toBe(false);
    expect(t.made.every((m) => m.labels?.includes(MEDIA_LABEL))).toBe(true);
  });
});

describe('the Encrypted badge', () => {
  const tx = (c: string) => c.repeat(64);
  const badge = (it: Parameters<typeof EncryptedBadge>[0]['it']) =>
    renderToStaticMarkup(createElement(EncryptedBadge, { it })).includes('Encrypted');
  const says = (it: Parameters<typeof WhoCanOpen>[0]['it']) => renderToStaticMarkup(createElement(WhoCanOpen, { it }));
  const held = (c: string) => ({
    origin: `${tx(c)}_0`,
    name: c,
    type: 'image/jpeg',
    url: 'https://x.example/y',
    output: { outpoint: `${tx(c)}.0` },
  });
  const piece = (c: string, publicCopy?: string, mime = 'image/jpeg') =>
    ({
      outpoint: `${tx(c)}:0`,
      kid: 'k',
      header: { name: c, mime },
      file: new Uint8Array(FILE),
      url: 'blob:x',
      publicCopy,
    }) as never;

  test('a picture already added unticked is on chain as it is: no badge, and its page says anyone can open it', () => {
    const [old] = myPics([held('a')], [], []);
    expect(badge(old)).toBe(false);
    expect(says(old)).toContain('Anyone can open this picture');
    expect(says(old)).not.toContain('Only');
  });
  test('an encrypted one says so of this copy, and claims nothing about others', () => {
    const [mine] = myPics([], [piece('b')], []);
    expect(badge(mine)).toBe(true);
    expect(says(mine)).toContain('This copy is encrypted. Only your wallet can open it.');
    expect(says(mine)).not.toMatch(/[Pp]rivate|[Oo]nly you |public|check/);
    // Its on-chain bytes are no picture: opened from memory, never linked to.
    expect(mine.file?.type).toBe('image/jpeg');
    expect(mine.walletUrl).toBeUndefined();
  });
  test('with a public copy known: still encrypted, and a link to the other', () => {
    const [mine] = myPics([], [piece('c', tx('9'))], []);
    expect(badge(mine)).toBe(true);
    expect(says(mine)).toContain('This copy is encrypted.');
    expect(says(mine)).toContain('also a public copy');
    expect(says(mine)).toContain(`href="https://whatsonchain.com/tx/${tx('9')}"`);
  });
  test('just minted: the badge follows how it really went out, and it is listed once', () => {
    const now = [
      { txid: tx('d'), uri: 'data:', title: 'd', sealed: true },
      { txid: tx('e'), uri: 'data:', title: 'e', sealed: false },
    ];
    expect(myPics([], [], now).map((i) => [i.name, i.pending, badge(i), i.shared])).toEqual([
      ['d', true, true, false],
      ['e', true, false, true],
    ]);
    const landed = myPics([held('e')], [piece('d')], now);
    expect(landed.map((i) => [i.name, !!i.pending, badge(i), i.shared])).toEqual([
      ['d', false, true, undefined],
      ['e', false, false, true],
    ]);
  });
  test('other private files are not pictures', () => {
    expect(myPics([], [piece('f', undefined, 'audio/mpeg'), piece('g', undefined, 'image/svg+xml')], [])).toEqual([]);
  });
  test('the page mints and marks pictures only through these', () => {
    const page = readFileSync(new URL('./BPicsPage.tsx', import.meta.url), 'utf8');
    expect(page).toContain('await mintPic(apiContext, {');
    expect(page).not.toContain('mintMedia');
    expect(page).not.toContain('> Private');
    expect(page.match(/<EncryptedBadge/g)?.length).toBe(2);
    expect(page).toContain('<WhoCanOpen it={it} />');
  });
});
