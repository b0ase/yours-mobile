// A site's purchase sheet says "Verified" only for the item the transaction really buys. Real permission module,
// stubbed index: nothing is signed or sent.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  createAssetPermissionModules,
  verifyIntent,
  type PromptRequest,
  type VerificationServices,
} from '@1sat/permission-module';
import { P2PKH, PrivateKey } from '@bsv/sdk';
import { OTHER_ITEM_NOTE, boughtOutpoints, purchaseTracker, sameItem, settleSheet, settledSheet } from './boughtItem';

const op = (c: string) => `${c.repeat(32)}.0`;
const FAMOUS = op('fa');
const LISTING = op('11'); // the listing being bought
const FAMOUS_LISTING = op('22');
const JUNK = op('33');
const address = PrivateKey.fromRandom().toAddress();
const lock = new P2PKH().lock(address).toHex();

/** The index: which item each outpoint is, by its first inscription. */
const ORIGINS: Record<string, string> = { [LISTING]: JUNK, [FAMOUS_LISTING]: FAMOUS, [FAMOUS]: FAMOUS, [JUNK]: JUNK };
const index = (down = false): VerificationServices => ({
  ordfs: {
    bulkMetadata: async (keys: string[]) => {
      if (down) throw new Error('down');
      return Object.fromEntries(
        keys.map((k) => {
          const origin = ORIGINS[k.replace(':-2', '').replace('_', '.')];
          return [k, origin ? { contentType: 'image/png', origin } : null];
        }),
      );
    },
  },
});

/** The sheet the real module builds for a site's purchase of `buys` that calls it `says`. */
const sheetFor = async (buys: string, says: string, extra: object[] = []): Promise<PromptRequest> => {
  let seen: PromptRequest | undefined;
  const tracker = purchaseTracker();
  const modules = tracker.wrap(
    createAssetPermissionModules({
      wallet: { listOutputs: async () => ({ totalOutputs: 0, outputs: [] }) } as never,
      promptHandler: async (r) => {
        seen = tracker.attach(r);
        return false;
      },
    }),
  );
  await expect(
    modules['1sat'].onRequest({
      method: 'createAction',
      originator: 'shop.example',
      args: {
        description: 'Buy',
        labels: [`p 1sat input ${buys}`],
        inputs: [{ outpoint: buys, inputDescription: 'listing', unlockingScriptLength: 500 }],
        outputs: [
          {
            lockingScript: lock,
            satoshis: 1,
            basket: '1sat',
            tags: [`origin:${says}`, 'type:image/png', 'name:famous'],
          },
          { lockingScript: lock, satoshis: 1000, outputDescription: 'Payment' },
          ...extra,
        ],
      },
    } as never),
  ).rejects.toThrow('rejected');
  return seen!;
};
type P = { trust?: { state: string; note?: string }; verify?: { kind: string; inputs: never; outputs: never } };
const trust = (r: PromptRequest) => (r.payload as P).trust;

describe('a purchase that names another item', () => {
  test('the settled sheet says it is another item', async () => {
    const sheet = await sheetFor(LISTING, FAMOUS);
    const v = (sheet.payload as P).verify!;
    expect((await verifyIntent(index(), v.kind as never, v.inputs, v.outputs)).state).toBe('verified');

    const settled = await settledSheet(sheet, index());
    expect(trust(settled)).toEqual({ state: 'mismatch', note: OTHER_ITEM_NOTE });
    expect((settled.payload as P).verify).toBeUndefined();
    expect(JSON.stringify((settled.payload as { panels: unknown }).panels)).not.toContain('ordfs');
  });

  test('the item really bought keeps its lookup, named by its origin or by its listing', async () => {
    for (const says of [FAMOUS, FAMOUS_LISTING]) {
      const sheet = await sheetFor(FAMOUS_LISTING, says);
      expect(await sameItem(sheet, index())).toBe('same');
      expect((await settledSheet(sheet, index())).payload).toEqual(sheet.payload);
    }
  });

  test('the named item beside another one: Unverified, whichever input or label names it', async () => {
    const sheet = await sheetFor(LISTING, FAMOUS);
    const buys = (args: object) => ({ ...sheet, payload: { ...sheet.payload, bought: boughtOutpoints(args) } });
    const inputs = (...o: string[]) => o.map((outpoint) => ({ outpoint }));
    for (const says of [
      { inputs: inputs(LISTING, FAMOUS) },
      { inputs: inputs(LISTING, FAMOUS_LISTING) },
      { inputs: inputs(FAMOUS_LISTING, LISTING) },
    ]) {
      expect(await sameItem(buys(says), index())).toBe('unknown');
      expect(trust(await settledSheet(buys(says), index()))).toEqual({ state: 'unverified' });
    }
    // A label is only the site's word: it is never something the transaction buys.
    expect(await sameItem(buys({ inputs: inputs(LISTING), labels: [`p 1sat input ${FAMOUS}`] }), index())).toBe(
      'other',
    );
    expect(await sameItem(buys({ labels: [`p 1sat input ${FAMOUS}`] }), index())).toBe('unknown');
    // Several things bought, none of them the named one: still said.
    expect(await sameItem(buys({ inputs: inputs(LISTING, JUNK) }), index())).toBe('other');
  });

  test('no answer from the index: Unverified, never Verified', async () => {
    const sheet = await sheetFor(LISTING, FAMOUS);
    for (const services of [undefined, {}, index(true)]) {
      const s = await settledSheet(sheet, services);
      expect(trust(s)).toEqual({ state: 'unverified' });
      expect((s.payload as P).verify).toBeUndefined();
    }
    expect(trust(settleSheet(sheet, 'unknown'))).toEqual({ state: 'unverified' }); // what is drawn meanwhile
  });
});

describe('which request a sheet belongs to', () => {
  test('two at once from one site: neither is settled', async () => {
    const tracker = purchaseTracker();
    const got: unknown[] = [];
    const mod = {
      onRequest: async (r: { originator?: string }) => {
        await Promise.resolve();
        got.push(
          tracker.attach({ kind: 'transaction', originator: r.originator!, payload: {}, summary: '' }).payload.bought,
        );
        return { args: {} };
      },
    };
    tracker.wrap({ mod });
    const ask = (originator: string, outpoint: string) =>
      mod.onRequest({ method: 'createAction', originator, args: { inputs: [{ outpoint }] } } as never);
    await Promise.all([ask('a.example', LISTING), ask('a.example', FAMOUS), ask('b.example', JUNK)]);
    expect(got).toEqual([null, null, [JUNK]]);
    await ask('a.example', LISTING);
    expect(got.at(-1)).toEqual([LISTING]);
  });

  test('outpoints come from the inputs alone; one that can’t be read settles nothing', () => {
    expect(boughtOutpoints({ inputs: [{ outpoint: LISTING.replace('.', '_') }] })).toEqual([LISTING]);
    expect(boughtOutpoints({ labels: [`p 1sat input ${LISTING}`] })).toBeNull();
    expect(boughtOutpoints({ inputs: [{ outpoint: LISTING }, { outpoint: 'x' }] })).toBeNull();
    expect(boughtOutpoints({})).toBeNull();
  });
});

test('a token purchase is never stamped Verified, and what the index finds wrong is still shown', async () => {
  const id = `${'ab'.repeat(32)}_0`;
  const request = {
    kind: 'transaction',
    originator: 'shop.example',
    summary: '',
    payload: {
      bought: [LISTING],
      trust: { state: 'unverified' },
      panels: [],
      verify: { kind: 'purchase', inputs: [], outputs: [{ index: 0, satoshis: 1, tags: [`bsv21:${id}`] }] },
    },
  } as unknown as PromptRequest;
  const tokens = (state: string): VerificationServices => ({
    bsv21: {
      getTokenDetails: async () => ({ token: { sym: 'T' }, status: { is_active: true } }),
      getOutputStatus: async (_id, ops) => ops.map((outpoint) => ({ outpoint, state: state as never })),
    },
  });
  expect(trust(await settledSheet(request, tokens('valid')))).toEqual({ state: 'unverified' });
  expect(trust(await settledSheet(request, tokens('unknown')))?.state).toBe('mismatch');
});

test('the prompt page draws only the settled sheet', () => {
  const page = readFileSync('src/pages/requests/OneSatPermissionRequest.tsx', 'utf8');
  expect(page).toContain('request={sheet}');
  expect(readFileSync('src/initWallet.ts', 'utf8')).toContain('showOneSatPrompt(purchases.attach(request))');
});
