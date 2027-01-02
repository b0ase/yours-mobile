/** An airdrop begun by one account was finished with another's money (review, 30 Dec 2026): pages name their account. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createCWI } from '@1sat/wallet-browser';
import { createAccountWatch } from '../mobile/account/accountWatch';
import { forOneAccount, partNumbers, stoppedBySwitch } from '../mobile/account/oneAccount';
import { makeResilientTransport } from '../utils/resilientChromeTransport';
import { accountChangedReply, guardPagePayments, isAccountChanged, PagePayments } from './pageAccount';

type Msg = { action: string; params: unknown; originator?: string; account?: string };
const OWN = 'ext';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One background wallet, pages over it, and the switch between two accounts. `slow` is each payment's wait inside. */
const extension = (slow = 0) => {
  let open: string | undefined = 'ALICE';
  const paid: string[] = [];
  /** Called as each payment goes into the wallet, past the first check and before its wait. */
  let onInside = (_i: number | undefined) => undefined as void;
  const pages = new PagePayments(() => open);
  const walletOf = (account: string) => {
    const pay = async (a: unknown) => {
      paid.push(`${account} pays ${(a as { i?: number }).i}`);
      return { txid: 'x' };
    };
    // As in initWallet: the check is the innermost wrapper, after every other one's wait.
    const base = guardPagePayments({ createAction: pay, signAction: pay }, { pages, account, ownOriginator: OWN });
    return async (a: unknown, from?: string) => {
      onInside((a as { i?: number }).i);
      await sleep(slow);
      return (base.createAction as (a: unknown, o?: string) => Promise<unknown>)(a, from);
    };
  };
  let wallet = walletOf('ALICE');
  const heard = new Set<(c: Record<string, { newValue?: unknown; oldValue?: unknown }>, area: string) => void>();
  const asked: Msg[] = [];
  const runtime = {
    id: OWN,
    lastError: undefined,
    sendMessage: (m: unknown, cb: (r: unknown) => void) =>
      void (async () => {
        const msg = m as Msg;
        asked.push(msg);
        await sleep(1);
        let end = () => undefined as void;
        try {
          pages.check(msg);
          end = pages.begin(msg);
          cb({ success: true, data: await wallet(msg.params, msg.originator) });
        } catch (e) {
          cb(isAccountChanged(e) ? accountChangedReply() : { success: false, error: String(e) });
        } finally {
          end();
        }
      })(),
  };
  const page = (hears = true) => {
    const watch = createAccountWatch();
    if (hears) watch.watch({ addListener: (f) => heard.add(f), removeListener: (f) => heard.delete(f) });
    watch.started(open);
    watch.setLocked(false);
    const cwi = createCWI(makeResilientTransport(() => runtime, sleep, watch) as Parameters<typeof createCWI>[0]);
    return { watch, wallet: cwi as unknown as { createAction: (a: object) => Promise<unknown> } };
  };
  return {
    page,
    paid,
    asked,
    site: (a: object) => wallet(a, 'https://shop.example'),
    walletNow: () => wallet,
    /** Runs `then` while payment `i` is inside the wallet, however slow the machine is. */
    whenInside: (i: number, then: () => void) => {
      onInside = (now) => (now === i ? then() : undefined);
    },
    switchTo: (to: string) => {
      const was = open;
      open = to;
      wallet = walletOf(to);
      for (const f of [...heard]) f({ selectedAccount: { oldValue: was, newValue: to } }, 'local');
    },
  };
};
const four = async (pay: (a: object) => Promise<unknown>) => {
  const out: string[] = [];
  for (let i = 1; i <= 4; i++)
    out.push(
      await pay({ i }).then(
        () => 'sent',
        (e: unknown) => (isAccountChanged(e) ? 'refused' : String(e)),
      ),
    );
  return out;
};

describe('a page pays only as the account it was opened for', () => {
  test('four parts, the account switched after the first: the others are refused, not paid by the new account', async () => {
    for (const hears of [true, false]) {
      const x = extension(20);
      const p = x.page(hears);
      x.whenInside(2, () => x.switchTo('BOB'));
      expect(await four(p.wallet.createAction)).toEqual(['sent', 'refused', 'refused', 'refused']);
      expect(x.paid).toEqual(['ALICE pays 1']);
    }
  });

  test('a payment pressed during the switch, and one waiting inside the wallet when it happens: not signed', async () => {
    const x = extension(30);
    const p = x.page(false);
    // Part 1 is past the first check, in the wallet of the account about to be closed.
    x.whenInside(1, () => x.switchTo('BOB'));
    expect(await four(p.wallet.createAction)).toEqual(['refused', 'refused', 'refused', 'refused']);
    expect(x.paid).toEqual([]);
  });

  test('there and back in the middle: no gap, the page stops for good', async () => {
    const x = extension(20);
    const p = x.page();
    x.whenInside(2, () => {
      x.switchTo('BOB');
      x.switchTo('ALICE');
    });
    const got = await four(p.wallet.createAction);
    expect(got.indexOf('refused')).toBeGreaterThan(0);
    expect(got.slice(got.indexOf('refused'))).not.toContain('sent');
  });

  test('a page that hadn’t heard of the switch stops at the first refusal, even if the account comes back', async () => {
    const x = extension();
    const p = x.page(false);
    x.switchTo('BOB');
    expect(await p.wallet.createAction({ i: 1 }).catch(isAccountChanged)).toBe(true);
    x.switchTo('ALICE');
    const before = x.asked.length;
    expect(await p.wallet.createAction({ i: 2 }).catch(isAccountChanged)).toBe(true);
    expect([x.paid, x.asked.length]).toEqual([[], before]);
  });

  test('the new account’s own page pays meanwhile, and so does a website', async () => {
    const x = extension(40);
    const old = x.page(false);
    const stuck = old.wallet.createAction({ i: 1 }).catch(isAccountChanged);
    await sleep(10);
    const aliceWallet = x.walletNow();
    x.switchTo('BOB');
    const bob = x.page();
    await bob.wallet.createAction({ i: 2 });
    await x.site({ i: 3 });
    await aliceWallet({ i: 4 }, 'https://shop.example'); // a site's call begun before: as today
    expect(await stuck).toBe(true);
    expect(x.paid.sort()).toEqual(['ALICE pays 4', 'BOB pays 2', 'BOB pays 3']);
  });

  test('a page that names no account (the web wallet, the phones, an older page) is as before', async () => {
    const x = extension();
    const cwi = createCWI(
      makeResilientTransport(
        () => ({
          id: OWN,
          sendMessage: (m, cb) => {
            expect(m).toEqual({ action: 'createAction', params: { i: 1 }, originator: OWN });
            cb({ success: true, data: 1 });
          },
        }),
        sleep,
      ) as Parameters<typeof createCWI>[0],
    );
    expect(await cwi.createAction({ i: 1 } as never)).toBe(1 as never);
    const pages = new PagePayments(() => 'BOB');
    pages.check({ action: 'createAction', params: {} });
    pages.check({ action: 'listOutputs', account: 'ALICE' });
    expect(() => pages.check({ action: 'createSignature', account: 'ALICE' })).toThrow('switched');
    expect(() => pages.check({ action: 'signAction', account: 'ALICE' })).toThrow('switched');
    expect(pages.mayStillSign('ALICE')).toBe(true); // nothing of a page's is running
    expect(x.paid).toEqual([]);
  });

  test('a call that ended is no longer counted, however often it ends', () => {
    const pages = new PagePayments(() => 'BOB');
    const m = { action: 'createAction', account: 'ALICE' };
    const [a, b] = [pages.begin(m), pages.begin(m)];
    a();
    a();
    expect(pages.mayStillSign('ALICE')).toBe(false);
    b();
    expect(pages.mayStillSign('ALICE')).toBe(true);
  });
});

describe('the page’s own switches', () => {
  const own = (w: ReturnType<typeof createAccountWatch>) =>
    w.knowOwnSwitches({ update: async (_o: { selectedAccount?: string }) => undefined });
  test('payments still being made when this page itself switches keep their account, until its reload', async () => {
    const w = createAccountWatch();
    const service = own(w);
    w.started('A');
    w.setLocked(false);
    await service.update({ selectedAccount: 'B' });
    expect([w.pageAccount(), w.mustReload(), w.covered()]).toEqual(['A', true, undefined]);
  });
  test('a first wallet made in this page, and an unlock after a switch, pay as the new account', async () => {
    const w = createAccountWatch();
    const service = own(w);
    w.started(undefined);
    w.setLocked(false);
    await service.update({ selectedAccount: 'A' });
    expect([w.pageAccount(), w.mustReload()]).toEqual(['A', false]);
    w.setLocked(true);
    await service.update({ selectedAccount: 'B' });
    w.setLocked(false);
    expect([w.pageAccount(), w.mustReload()]).toEqual(['B', false]);
  });
  test('a restore started in this page shows no card; one that failed counts switches again', async () => {
    let fire = (_to: string, _was: string) => undefined as void;
    const w = createAccountWatch();
    w.watch({
      addListener: (f) => {
        fire = (to, was) => f({ selectedAccount: { newValue: to, oldValue: was } }, 'local');
      },
      removeListener: () => undefined,
    });
    w.started('A');
    w.setLocked(false);
    await w.whileRestoring(async () => Promise.reject(new Error('bad file'))).catch(() => undefined);
    fire('B', 'A');
    expect(w.covered()).toBe('B');
    w.setLocked(true);
    w.setLocked(false);
    await w.whileRestoring(async () => fire('C', 'B'));
    fire('C', 'B');
    expect([w.covered(), w.mustReload()]).toEqual([undefined, true]); // it reloads next, and pays nothing before
  });
});

describe('work made of several payments', () => {
  test('stops for good when the account changes, even across a lock', async () => {
    let account = 'A';
    let must = false;
    const watch = { pageAccount: () => account, mustReload: () => must } as ReturnType<typeof createAccountWatch>;
    const paid: number[] = [];
    const real = { createAction: async (a: { i: number }) => void paid.push(a.i), getHeight: async () => 5 };
    const ctx = forOneAccount({ wallet: real as never }, watch).wallet as unknown as typeof real;
    await ctx.createAction({ i: 1 });
    account = 'B'; // locked, switched and unlocked in this page
    expect(await ctx.createAction({ i: 2 }).catch(isAccountChanged)).toBe(true);
    account = 'A';
    expect(await ctx.createAction({ i: 3 }).catch(isAccountChanged)).toBe(true);
    expect([paid, await ctx.getHeight()]).toEqual([[1], 5]);
    must = true;
  });
  test('says which parts went out and which didn’t', () => {
    expect(partNumbers([0, 1, 2, 4, 6, 7])).toBe('1 to 3, 5 and 7 to 8');
    const s = stoppedBySwitch('Batches', [0], [1, 2, 3]);
    expect(s).toContain('Batches 1 went out. Batches 2 to 4 were not sent.');
    expect(stoppedBySwitch('Batches', [], [0, 1])).toContain('Nothing went out. Batches 1 to 2 were not sent.');
  });
});

describe('where it is wired', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const bg = src('../background.ts');
  const body = (name: string) => bg.slice(bg.indexOf(`const ${name} = async (`)).split('\n  };\n')[0];
  test('the background checks as the call arrives, with its wallet in hand, and on the wallet itself', () => {
    expect(bg).toContain('if (isFromExtension) pagePayments.check(message);');
    for (const h of ['processCWICreateAction', 'processCWISignAction', 'processCWICreateSignature'])
      expect(body(h).match(/pagePayments\.check\(message\)/g)?.length).toBe(2);
    expect(bg.match(/endPagePayment/g)?.length).toBe(4);
    expect(src('../initWallet.ts')).toMatch(/guardPagePayments\(baseWallet, \{/);
  });
  test('only the extension’s pages name their account, the sweep page too', () => {
    expect(src('../contexts/providers/ServiceProvider.tsx')).toContain('IS_EXTENSION ? accountWatch : undefined');
    expect(src('../sweep-tab.tsx')).toContain('IS_EXTENSION ? watch : undefined');
    expect(src('../sweep-tab.tsx')).not.toContain('createChromeCWI');
    expect(src('../content.ts')).not.toContain('pageAccount');
  });
  test('the jobs that pay in parts begin with one account', () => {
    for (const f of [
      'holderDrop/sendPlan.ts',
      'mint/numberedRun.ts',
      'media/releases/AddReleasePage.tsx',
      'feed/FeedPage.tsx',
      'tabs/RoomSheets.tsx',
      'agents/sweepBack.ts',
    ])
      expect(src(`../mobile/${f}`)).toMatch(/forOneAccount\((apiContext|ctx|d\.ctx)\)/);
  });
});
