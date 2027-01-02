/**
 * The approval's id goes from the sheet, through every layer the wallet's pages put around the wallet, to the message
 * the background gets; and there it pays once.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCWI } from '@1sat/wallet-browser';
import { forOneAccount } from '../mobile/account/oneAccount';
import { makeResilientTransport } from '../utils/resilientChromeTransport';
import { classifySendError } from '../utils/sendErrors';
import { withWalletReadCache } from '../utils/walletReadCache';
import { trackPayments } from './keepOpen';
import { gateWalletOnUsb } from './usbPresence';
import { newApproval, withApproval, type Paying } from './approvalIds';
import { ALREADY_APPROVED, ApprovedOnce, isApprovalId, whatItPays } from './approvedOnce';

type Msg = { action: string; params: unknown; approval?: string };
/** A page's wallet as contexts/providers/ServiceProvider.tsx makes it, over a background that answers `answer`. */
const pageOver = (answer: (m: Msg) => Promise<object>) => {
  const got: Msg[] = [];
  const rt = {
    id: 'ext',
    sendMessage: (m: unknown, cb: (r: unknown) => void) => {
      got.push(m as Msg);
      void answer(m as Msg).then(cb);
    },
  };
  const storage = { getUsbSecurity: () => undefined } as never;
  const cwi = gateWalletOnUsb(
    trackPayments(
      createCWI(
        makeResilientTransport(
          () => rt,
          async () => undefined,
        ) as never,
      ) as object,
    ),
    storage,
    () => undefined,
  );
  const { wallet } = withWalletReadCache(cwi, { scope: () => '', identityMatches: () => false });
  return { got, ctx: { wallet } as unknown as { wallet: Wallet } };
};
type Wallet = {
  createAction: (a: object) => Promise<{ txid: string }>;
  signAction: (a: object) => Promise<{ txid: string }>;
};
const send = { description: 'Send', outputs: [{ satoshis: 500, lockingScript: '51', outputDescription: 'to' }] };

const background = () => {
  let notes = {};
  const store = {
    read: async () => structuredClone(notes),
    write: async (n: object) => void (notes = structuredClone(n)),
  };
  const bg = { paid: 0, restart: () => undefined as void, answer: undefined as unknown as (m: Msg) => Promise<object> };
  let once = new ApprovedOnce(store);
  bg.restart = () => void (once = new ApprovedOnce(store));
  const pay = async () => (
    await new Promise((r) => setTimeout(r, 3)),
    { success: true, data: { txid: `t${++bg.paid}` } }
  );
  bg.answer = (m) => (isApprovalId(m.approval) ? once.run(m.approval, whatItPays(m), pay) : pay());
  return bg;
};

describe('from the sheet to the background', () => {
  test('each payment of a run is numbered, one that only builds is not, and the page’s own request is left alone', async () => {
    const { got, ctx } = pageOver(async () => ({ success: true, data: { txid: 't' } }));
    const approval = newApproval();
    const { wallet } = forOneAccount(withApproval(ctx as never, { approval, n: 0 }) as never) as unknown as {
      wallet: Wallet;
    };
    await wallet.createAction(send);
    await wallet.createAction({ ...send, options: { signAndProcess: false } });
    await wallet.signAction({ reference: 'r', spends: {} });
    expect(got.map((m) => m.approval)).toEqual([`${approval}#1`, undefined, `${approval}#2`]);
    expect(got[0].params).toEqual(send); // it isn't in what the wallet is asked to pay
    expect(isApprovalId(got[0].approval)).toBe(true);
  });
  test('MNEE is only signed here: the first signature of a run counts, and a second run stops at it', async () => {
    const bg = background();
    const { got, ctx } = pageOver(bg.answer);
    const a = newApproval();
    const sign = (data: number[]) => ({ data, protocolID: [0, 'mnee'], keyID: '0' });
    const mnee = async (coins: number[][]) => {
      const w = withApproval(ctx, { approval: a, n: 0 }).wallet as unknown as {
        createSignature: (x: object) => Promise<object>;
      };
      return Promise.all(coins.map((c) => w.createSignature(sign(c))));
    };
    await mnee([[1], [2]]);
    expect(got.map((m) => m.approval)).toEqual([`${a}#1`, undefined]);
    await expect(mnee([[3], [4]])).rejects.toMatchObject({ code: ALREADY_APPROVED });
    await mnee([[1], [2]]); // the very same transaction: the same signatures, so still one payment
  });
  test('with nothing approved there is no id', async () => {
    const { got, ctx } = pageOver(async () => ({ success: true, data: { txid: 't' } }));
    await withApproval(ctx, { n: 0 }).wallet.createAction(send);
    expect(got[0]).not.toHaveProperty('approval');
  });
  const run = (ctx: { wallet: Wallet }, approval: string) => {
    const paying: Paying = { approval, n: 0 };
    return withApproval(ctx, paying).wallet.createAction(send);
  };
  test('one approval run twice pays once, at the same moment and after the background stopped', async () => {
    const bg = background();
    const { ctx } = pageOver(bg.answer);
    const a = newApproval();
    const [x, y] = await Promise.all([run(ctx, a), run(ctx, a)]);
    bg.restart();
    const z = await run(ctx, a);
    expect([x.txid, y.txid, z.txid, bg.paid]).toEqual(['t1', 't1', 't1', 1]);
  });
  test('two approvals of the very same payment pay twice', async () => {
    const bg = background();
    const { ctx } = pageOver(bg.answer);
    const r = await Promise.all([run(ctx, newApproval()), run(ctx, newApproval())]);
    expect([bg.paid, new Set(r.map((t) => t.txid)).size]).toEqual([2, 2]);
  });
});

test('the page says it can’t tell, never that nothing was sent', () => {
  const info = classifySendError(Object.assign(new Error('x'), { code: ALREADY_APPROVED }));
  expect(info.moneyMoved).toBe('unknown');
  expect(info.message).toMatch(/Check History/);
});

test('the background asks the guard first, for the wallet’s own pages only, and sites can’t name an approval', () => {
  const src = readFileSync(join(import.meta.dir, '../background.ts'), 'utf8');
  expect(src).toMatch(
    /isFromExtension\s+\? underApproval\(message, sendResponse, \(r\) => processCWICreateSignature\(message, r\)\)/,
  );
  const at = (name: string) =>
    src
      .slice(src.indexOf(`case CWIEventName.${name}: {`) + 1 || src.indexOf(`case CWIEventName.${name}:`))
      .slice(0, 900);
  expect(at('CREATE_ACTION')).toMatch(
    /if \(isFromExtension\) \{\s+runDappRequest\(\s+underApproval\(message, sendResponse, \(r\) => processCWICreateAction\(message, r\)\)/,
  );
  expect(at('SIGN_ACTION')).toMatch(
    /isFromExtension\s+\? underApproval\(message, sendResponse, \(r\) => processCWISignAction\(message, r\)\)\s+: processCWISignAction/,
  );
  expect(src.match(/underApproval\(/g)).toHaveLength(3);
  expect(src).toContain('void approvedOnce.tidy();');
});
