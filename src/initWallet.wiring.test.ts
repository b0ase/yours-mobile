/**
 * Review 16b/16c: the real initWallet wiring, not a regex over its source. One account (random 12 words) on a fake
 * extension store (chrome.storage stub, fake-indexeddb), WhatsOnChain answered by a stub that records every URL, and the
 * address sync held back. Then the wallet initWallet returns is driven as a site would drive it (with one confirmed
 * coin planted in the device store, so a module purchase gets as far as the pay sheet), and the device store initWallet
 * opened takes a page as a sync would deliver it, and works through its admission list with the real lookups.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  CompletedProtoWallet,
  KeyDeriver,
  MasterCertificate,
  MerklePath,
  P2PKH,
  PrivateKey,
  Random,
  Transaction,
  Utils,
} from '@bsv/sdk';
import { StorageIdb } from '@bsv/wallet-toolbox-client';
import { stubGlobals } from './testing/stubGlobals';
import { getKeys } from './utils/keys';
import { encrypt } from './utils/crypto';
import { CHROME_STORAGE_OBJECT_VERSION, ACCOUNT_DATA_VERSION } from './utils/constants';
import { HELD_ASSET_REFUSAL } from './services/pModuleSpendGate';
import { RESERVED_LABEL_REFUSAL } from './services/reservedLabels';
import { MODULE_PROBE_ANSWER, P_MODULE_PROTOCOL_REFUSAL } from './services/reservedProtocols';
import {
  NO_VERIFIER,
  _resetInboundVerifiers,
  _uninstallInboundSyncGuard,
  admissionListFor,
} from './services/inboundSync';
import { KYC_CERT_TYPE } from './mobile/kyc/certType';
import { outpointStates } from './services/heldOutpoints';
import { OUR_BACKUP_REBUILDING_REFUSAL } from './services/spendableFirstWiring';

type Store = Record<string, unknown>;
const local: Store = {};
const session: Store = {};
const pick = (s: Store, keys: unknown) => {
  if (keys === null || keys === undefined) return structuredClone(s);
  const out: Store = {};
  for (const k of typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys as object))
    if (k in s) out[k] = structuredClone(s[k]);
  return out;
};
/** chrome.storage area answering both styles: callback (ChromeStorageService) and promise (the rest of the code). */
const area = (s: Store) => ({
  get: (keys: unknown, cb?: (r: Store) => void) => (cb ? cb(pick(s, keys)) : Promise.resolve(pick(s, keys))),
  set: (obj: Store, cb?: () => void) => {
    Object.assign(s, structuredClone(obj));
    return cb ? cb() : Promise.resolve();
  },
  remove: (keys: string | string[], cb?: () => void) => {
    for (const k of typeof keys === 'string' ? [keys] : keys) delete s[k];
    return cb ? cb() : Promise.resolve();
  },
});
const wocAsked: string[] = [];
/** Every URL fetched (the receive watcher's look at the 1Sat indexer included). */
const allAsked: string[] = [];
/** Transactions WhatsOnChain "has" (its /tx/hash answers 200), and outpoints it has as spent. */
const wocKnows = new Set<string>();
stubGlobals({
  chrome: {
    runtime: { lastError: undefined, id: 'test', sendMessage: async () => undefined, getURL: (p: string) => p },
    storage: { local: area(local), session: area(session), onChanged: { addListener: () => undefined } },
  },
  // No network: WhatsOnChain says "not found" to everything but the transactions it is told it has; URLs recorded.
  fetch: async (url: unknown) => {
    const u = String(url);
    allAsked.push(u);
    if (u.includes('whatsonchain')) wocAsked.push(u);
    const hash = /\/tx\/hash\/([0-9a-f]{64})$/.exec(u)?.[1];
    if (hash && wocKnows.has(hash)) return new Response(JSON.stringify({ txid: hash }), { status: 200 });
    // The kill switch's status file: nothing paused (an unreadable one now refuses payments: it fails closed).
    if (u === 'https://bwalletx.com/status.json') return new Response(JSON.stringify({ paused: [] }), { status: 200 });
    return new Response('', { status: 404 });
  },
});

const SITE = 'evil.example';
let ctx: Awaited<ReturnType<typeof import('./initWallet').initWallet>>;
let identityKey = '';
let root: PrivateKey;
const BRC29: [2, string] = [2, '3241645161d8'];

const OLD_TEAM_GRANT = {
  type: 'protocol',
  originator: 'shop.example',
  protocolLevel: 2,
  protocolName: 'sign team work',
  counterparty: 'anyone',
  privileged: false,
};
beforeAll(async () => {
  const keys = getKeys();
  const passKey = Utils.toHex(Random(32));
  root = PrivateKey.fromWif(keys.identityWif);
  identityKey = root.toPublicKey().toString();
  Object.assign(local, {
    version: CHROME_STORAGE_OBJECT_VERSION,
    deviceId: 'test-device',
    selectedAccount: keys.identityAddress,
    accounts: {
      [keys.identityAddress]: {
        name: 'Test',
        icon: '',
        network: 'mainnet',
        encryptedKeys: await encrypt(JSON.stringify(keys), passKey),
        derivationTags: [],
        settings: {},
        addresses: {
          identityAddress: keys.identityAddress,
          ordAddress: keys.ordAddress,
          bsvAddress: keys.walletAddress,
        },
        balance: {},
        mneeBalance: {},
        pubKeys: { identityPubKey: keys.identityPubKey, ordPubKey: keys.ordPubKey, bsvPubKey: keys.walletPubKey },
        dataVersion: ACCOUNT_DATA_VERSION,
      },
    },
  });
  session.passKey = passKey;
  const { ChromeStorageService } = await import('./services/ChromeStorage.service');
  const { initWallet } = await import('./initWallet');
  // What a build from before the protocol was the wallet's own may have kept (services/teamPass.ts).
  const { openAccountPermissionStore } = await import('./services/accountPermissionStore');
  const before = await openAccountPermissionStore(keys.identityAddress, 1);
  await before.putGrant({ key: OLD_TEAM_GRANT, expiry: 0, grantedAt: Date.now(), reason: 'old' } as never);
  expect(await before.listGrants({ type: 'protocol' })).toHaveLength(1);
  ctx = await initWallet(new ChromeStorageService(), { startSyncsAfter: () => new Promise(() => undefined) });
}, 60_000);

afterAll(async () => {
  await ctx?.close?.().catch(() => undefined);
  _uninstallInboundSyncGuard(StorageIdb);
  _resetInboundVerifiers();
});

describe('the real initWallet wiring', () => {
  test('team passes: an old stored grant is gone once the wallet is open, and answers nothing', async () => {
    expect(await ctx.permissionStore.listGrants({ type: 'protocol' })).toEqual([]);
    const from = new Date().toISOString();
    const browserKey = 'a'.repeat(64);
    const words = [
      'bwallet-team-pass|v1',
      `Origin: https://${SITE}`,
      'App: Example Editor',
      `For: team t${'0'.repeat(31)}`,
      `Browser key: ${browserKey}`,
      `From: ${from}`,
      `Until: ${new Date(Date.parse(from) + 3600_000).toISOString()}`,
      `Random: ${'0'.repeat(32)}`,
      "This can't spend money or sign anything else.",
    ].join('\n');
    const args = { protocolID: [2, 'sign team work'], keyID: 'a'.repeat(32), counterparty: 'anyone' };
    // Anything but a true pass: refused with no card.
    const cards: { requestID: string; teamPass?: { account: string } }[] = [];
    const w = ctx.wallet as unknown as {
      bindCallback(n: string, f: (r: never) => void): void;
      denyPermission(id: string): Promise<void>;
    };
    w.bindCallback('onProtocolPermissionRequested', (r: { requestID: string }) => {
      cards.push(r as never);
      void w.denyPermission(r.requestID);
    });
    await expect(
      ctx.wallet.createSignature({ ...args, data: Utils.toArray('anything', 'utf8') } as never, SITE),
    ).rejects.toThrow(/not a team pass/);
    await expect(
      ctx.wallet.createSignature({ ...args, hashToDirectlySign: Array(32).fill(1) } as never, SITE),
    ).rejects.toThrow(/never a hash/);
    await expect(ctx.wallet.getPublicKey(args as never, SITE)).rejects.toThrow(/reserved/);
    expect(cards).toEqual([]);
    // A true one asks, whatever was stored, and a No signs nothing.
    await expect(
      ctx.wallet.createSignature({ ...args, data: Utils.toArray(words, 'utf8') } as never, SITE),
    ).rejects.toThrow(/denied/i);
    expect(cards).toHaveLength(1);
    expect(cards[0].requestID.startsWith('once:')).toBe(true);
    expect(cards[0].teamPass?.account).toBe(identityKey);
    expect(await ctx.permissionStore.listGrants({ type: 'protocol' })).toEqual([]);
  });

  const pay = (labels: string[]) => ({
    description: 'Buy a rare ordinal',
    labels,
    outputs: [
      {
        lockingScript: new P2PKH().lock(new PrivateKey(99).toAddress()).toHex(),
        satoshis: 1000,
        outputDescription: 'payment to seller',
      },
    ],
  });

  test('the p-module gate sits on the permissions manager every site call reaches (through every outer guard)', async () => {
    await expect(ctx.wallet.createAction(pay(['p 1sat input id abc123']) as never, SITE)).rejects.toThrow(
      HELD_ASSET_REFUSAL,
    );
  });

  // bMail review 15 Nov 2026 (N1): bMail's record of what a stamp paid for is kept as "bmail …" labels.
  test("the wallet's own action labels: no site can write or list by one, through every guard; the wallet can", async () => {
    const stamp = `bmail stamp ${'ab'.repeat(32)}.0`;
    const paid = `BMAIL Paid ${'ab'.repeat(32)}.0 ${'cd'.repeat(20)} `;
    for (const originator of [SITE, undefined, '']) {
      await expect(ctx.wallet.createAction(pay(['game', paid]) as never, originator)).rejects.toThrow(
        RESERVED_LABEL_REFUSAL,
      );
      await expect(
        ctx.wallet.internalizeAction(
          { tx: [1, 2, 3], outputs: [], description: 'a site call', labels: [stamp, paid] } as never,
          originator,
        ),
      ).rejects.toThrow(RESERVED_LABEL_REFUSAL);
      await expect(
        ctx.wallet.listActions({ labels: [stamp], includeLabels: true } as never, originator),
      ).rejects.toThrow(RESERVED_LABEL_REFUSAL);
    }
    const { ADMIN_ORIGINATOR } = await import('./initWallet');
    const mine = await ctx.wallet.listActions({ labels: [stamp], includeLabels: true } as never, ADMIN_ORIGINATOR);
    expect(mine.actions).toEqual([]);
  });

  // Review 15 Nov 2026: the toolbox reads a 64-hex label as a command; this one, with 'abort', aborts every held action.
  test('a special-operation name is refused to a site as a label, a tag or a basket, and so is a name that is not ASCII', async () => {
    const NOSEND = 'ac6b20a3bb320adafecd637b25c84b792ad828d3aa510d05dc841481f664277d';
    const BALANCE = '893b7646de0e1c9f741bd6e9169b76a8847ae34adef7bef1e6a285371206d2e8';
    for (const originator of [SITE, undefined]) {
      await expect(ctx.wallet.listActions({ labels: [NOSEND, 'abort'] } as never, originator)).rejects.toThrow(
        RESERVED_LABEL_REFUSAL,
      );
      await expect(
        ctx.wallet.listActions({ labels: [` ${NOSEND.toUpperCase()} `, 'abort'] } as never, originator),
      ).rejects.toThrow(RESERVED_LABEL_REFUSAL);
      await expect(ctx.wallet.createAction(pay([NOSEND]) as never, originator)).rejects.toThrow(RESERVED_LABEL_REFUSAL);
      await expect(ctx.wallet.listOutputs({ basket: 'my app', tags: [BALANCE] } as never, originator)).rejects.toThrow(
        RESERVED_LABEL_REFUSAL,
      );
      await expect(ctx.wallet.listOutputs({ basket: BALANCE } as never, originator)).rejects.toThrow(/reserved/);
      await expect(ctx.wallet.listOutputs({ basket: 'd\u00e9fault' } as never, originator)).rejects.toThrow(/reserved/);
      await expect(ctx.wallet.createAction(pay(['d\u00e9fault']) as never, originator)).rejects.toThrow(/plain ASCII/);
    }
    // The wallet itself may still run the operation (its own held-action review does).
    const { ADMIN_ORIGINATOR } = await import('./initWallet');
    const own = await ctx.wallet.listActions({ labels: [NOSEND] } as never, ADMIN_ORIGINATOR);
    expect(own.actions).toEqual([]);
  });

  test('G2 holds on the real wallet, and the 1sat module probe answers with the fixed key', async () => {
    await expect(
      ctx.wallet.getPublicKey({ protocolID: [1, 'P 1sat'], keyID: 'x', counterparty: 'self' } as never, SITE),
    ).rejects.toThrow(P_MODULE_PROTOCOL_REFUSAL);
    const probe = (await ctx.wallet.getPublicKey(
      { protocolID: [0, 'p 1sat probe'], keyID: '1sat-module-probe', counterparty: 'self' } as never,
      SITE,
    )) as { publicKey: string };
    expect(probe.publicKey).toBe(MODULE_PROBE_ANSWER);
  });

  /** The device store initWallet opened, and this account's user in it. */
  const device = async () => {
    const d = (ctx.storage as unknown as { getActive(): StorageIdb }).getActive();
    const { userId } = (await d.findUsers({ partial: { identityKey } }))[0];
    return { d, userId };
  };
  /** Wallet change paying this account's own BRC-29 key (or a stranger's), its transaction mined, planted directly. */
  const plantChange = async (opts: { sats: number; spendable: boolean; stranger?: boolean }) => {
    const { d, userId } = await device();
    const derivationPrefix = Utils.toBase64(Random(8));
    const derivationSuffix = Utils.toBase64(Random(8));
    const key = new KeyDeriver(root).derivePublicKey(BRC29, `${derivationPrefix} ${derivationSuffix}`, 'self', true);
    const script = new P2PKH().lock(opts.stranger ? PrivateKey.fromRandom().toAddress() : key.toAddress());
    const tx = new Transaction();
    tx.addInput({
      sourceTXID: Utils.toHex(Random(32)),
      sourceOutputIndex: 0,
      unlockingScript: script,
      sequence: 0xffffffff,
    });
    tx.addOutput({ lockingScript: script, satoshis: opts.sats });
    const txid = tx.id('hex');
    const merklePath = new MerklePath(900_000, [[{ offset: 0, hash: txid, txid: true }]]);
    const now = new Date();
    const provenTxId = await d.insertProvenTx({
      provenTxId: 0,
      created_at: now,
      updated_at: now,
      txid,
      height: 900_000,
      index: 0,
      merklePath: merklePath.toBinary(),
      rawTx: tx.toBinary(),
      blockHash: '00'.repeat(32),
      merkleRoot: merklePath.computeRoot(txid),
    } as never);
    const transactionId = await d.insertTransaction({
      transactionId: 0,
      created_at: now,
      updated_at: now,
      userId,
      status: 'completed',
      reference: Utils.toBase64(Random(12)),
      isOutgoing: false,
      satoshis: opts.sats,
      description: 'test coin',
      version: 1,
      lockTime: 0,
      txid,
      rawTx: tx.toBinary(),
      provenTxId,
    } as never);
    const basket = (await d.findOutputBaskets({ partial: { userId, name: 'default' } }))[0];
    const outputId = await d.insertOutput({
      outputId: 0,
      created_at: now,
      updated_at: now,
      userId,
      transactionId,
      basketId: basket.basketId,
      spendable: opts.spendable,
      change: true,
      outputDescription: '',
      vout: 0,
      satoshis: opts.sats,
      providedBy: 'storage',
      purpose: 'change',
      type: 'P2PKH',
      txid,
      derivationPrefix,
      derivationSuffix,
      lockingScript: script.toBinary(),
      scriptLength: script.toBinary().length,
      scriptOffset: 0,
    } as never);
    return { d, txid, outputId };
  };

  test("a site's module purchase is charged on the real pay sheet: the gate asks for what leaves the wallet", async () => {
    await plantChange({ sats: 20_000, spendable: true });
    // The 1Sat module's own sheet: approved (the background's prompt window would show it).
    const { initOneSatPromptBridge, handleOneSatPermissionResponse } = await import('./services/oneSatPrompt');
    initOneSatPromptBridge({ showPrompt: (id) => queueMicrotask(() => handleOneSatPermissionResponse(id, true)) });
    const sheets: { originator?: string; spending?: { satoshis?: number } }[] = [];
    const w = ctx.wallet as unknown as {
      bindCallback(n: string, f: (r: never) => void): void;
      denyPermission(id: string): Promise<void>;
    };
    w.bindCallback('onSpendingAuthorizationRequested', (r: { requestID: string }) => {
      sheets.push(r as never);
      void w.denyPermission(r.requestID); // the owner says no
    });
    await expect(ctx.wallet.createAction(pay(['p 1sat action']) as never, SITE)).rejects.toThrow();
    expect(sheets.length).toBe(1);
    expect(sheets[0].originator).toContain(SITE);
    expect(sheets[0].spending?.satoshis ?? 0).toBeGreaterThanOrEqual(1000); // the payout, plus the fee
    // Refused: nothing was signed, and the coin is free again.
    const { d, userId } = await device();
    expect((await d.findTransactions({ partial: { userId, status: 'unsigned' } })).length).toBe(0);
  });

  test("the inbound check guards the device store initWallet opened, with this account's own keys and lookups", async () => {
    const { d } = await device();
    const sik = d.getSettings().storageIdentityKey;
    // Another account's page into this device store: refused, never let through unchecked.
    await expect(
      d.processSyncChunk(
        {
          identityKey: PrivateKey.fromRandom().toPublicKey().toString(),
          fromStorageIdentityKey: 'b',
          toStorageIdentityKey: sik,
        } as never,
        { outputs: [] } as never,
      ),
    ).rejects.toThrow(NO_VERIFIER);
    // This account's page: a coin it has never seen goes on the admission list, and the merge asks nothing.
    const txid = Utils.toHex(Random(32));
    wocAsked.length = 0;
    await d
      .processSyncChunk(
        { identityKey, fromStorageIdentityKey: 'backup-under-test', toStorageIdentityKey: sik } as never,
        {
          // The page carries the coin's transaction: a row the merge couldn't file is refused before any check.
          transactions: [{ transactionId: 999, txid, status: 'unproven', updated_at: new Date() }],
          outputs: [
            {
              outputId: 1,
              transactionId: 999,
              txid,
              vout: 0,
              satoshis: 5000,
              spendable: true,
              change: false,
              type: 'custom',
              providedBy: 'you',
              purpose: '',
              lockingScript: new P2PKH().lock(new PrivateKey(77).toAddress()).toBinary(),
              updated_at: new Date(),
            },
          ],
        } as never,
      )
      .catch(() => undefined); // the toolbox then refuses a page from a store it has no sync state for
    expect(wocAsked).toEqual([]);
    expect((await admissionListFor(sik).list(identityKey)).map((e) => e.txid)).toContain(txid);
  });

  test("ctx.admitBackupRows: honest change (this account's root key) is admitted on the real lookups; a stranger's never", async () => {
    const mine = await plantChange({ sats: 7_000, spendable: false });
    const theirs = await plantChange({ sats: 9_000, spendable: false, stranger: true });
    wocKnows.add(mine.txid);
    wocKnows.add(theirs.txid);
    const sik = mine.d.getSettings().storageIdentityKey;
    await admissionListFor(sik).add(
      identityKey,
      [mine.txid, theirs.txid].map((t) => ({ kind: 'coin' as const, txid: t, vout: 0 })),
      Date.now(),
    );
    wocAsked.length = 0;
    const r = await ctx.admitBackupRows();
    expect(r?.admitted).toBe(1);
    const { d, userId } = await device();
    expect((await d.findOutputs({ partial: { userId, outputId: mine.outputId } }))[0].spendable).toBe(true);
    expect((await d.findOutputs({ partial: { userId, outputId: theirs.outputId } }))[0].spendable).toBe(false);
    expect(wocAsked.some((u) => u.includes(`/tx/${mine.txid}/0/spent`))).toBe(true);
    expect(wocAsked.some((u) => u.includes(theirs.txid))).toBe(false); // refused on the key check, before the chain
  });

  test('every device-sync pull schedules the admission list after the merge, without awaiting it (review 18, F-A)', () => {
    const src = readFileSync(new URL('./initWallet.ts', import.meta.url), 'utf8');
    const pull = src.slice(src.indexOf('    pull: pullThenAdmitSoon('), src.indexOf('    push: async () => {'));
    // The merge runs in the full-pass slice mode (services/fullPass.ts), awaited; then admission is scheduled.
    expect(pull).toMatch(
      /await withFullPassMode\(ownSik\(\), 'slice', \(\) => storage\.syncFromReader\([\s\S]*\},\s*\(\) => admitIn\(0\)/,
    );
    expect(pull).not.toContain('await admitBackupRows()');
    // Its backup requests have deadlines, and a full pass is asked for first when due (services/fullPass.ts).
    expect(pull).toMatch(/await fullPassIfDue\([\s\S]*withDeadlines\(reader/);
    // Then the tail check for rows pushed late with old times, before the merge (services/pullTail.ts, 6 Nov 2026).
    expect(pull).toMatch(
      /await fullPassIfDue\(backupSik\)[\s\S]*await requestTailPass\(\{[\s\S]*storage\.syncFromReader/,
    );
  });

  test('an address sync whose IDB transaction was aborted runs once more before the banner (7 Nov 2026)', () => {
    const src = readFileSync(new URL('./initWallet.ts', import.meta.url), 'utf8');
    const sync = src.slice(
      src.indexOf('  const addressSync = singleFlight('),
      src.indexOf('  const resyncAddresses = '),
    );
    expect(sync).toMatch(/await retryOnceOnIdbAbort\(\(\) =>\s*runPrioritySync\(actionCtx,/);
    // The banner (status 'error') is only in the catch after the retry.
    const retryAt = sync.indexOf('retryOnceOnIdbAbort(');
    const bannerAt = sync.indexOf("sendSyncStatus({ status: 'error'");
    expect(retryAt).toBeGreaterThan(-1);
    expect(bannerAt).toBeGreaterThan(retryAt);
  });

  test('the device-sync push is makeBackupPush over every backup; own payments go first only before or between cycles (7 Nov 2026)', () => {
    const src = readFileSync(new URL('./initWallet.ts', import.meta.url), 'utf8');
    const push = src.slice(
      src.indexOf('  const backupPush = makeBackupPush({'),
      src.indexOf('  const deviceSync = createDeviceSync({'),
    );
    expect(push).toMatch(/backups: \(\) => managed\._backups \?\? \[\]/);
    expect(push).toMatch(/waiting: ownPayments\.waiting/);
    expect(push).toMatch(/inFlightFor:/);
    const sync = src.slice(
      src.indexOf('  const deviceSync = createDeviceSync({'),
      src.indexOf('    log: (...a) => console.warn(...a),\n  });'),
    );
    // The push is the plain backupPush; a cycle that went through (not yielded) clears the write-ahead's marks it carried.
    expect(sync).toMatch(
      /push: async \(\) => \{[\s\S]*?const cap = writeAhead\?\.checkpoint\(\);\s*const r = await backupPush\(\);\s*if \(r !== 'yielded' && cap !== undefined\) writeAhead\?\.pushed\(cap\);\s*return r;/,
    );
    expect(sync).toMatch(/yieldTo: ownPayments/);
    // Never a paused cycle: the old mid-page yield (onYield) is gone from the push.
    expect(src).not.toContain('onYield');
  });

  test("a payment's rows reach the backup before it is broadcast (fix 4: services/changeWriteAhead.ts)", () => {
    const src = readFileSync(new URL('./initWallet.ts', import.meta.url), 'utf8');
    // The device sync's own push pieces: its in-flight records, its pushNow as the urgent retry, the health line.
    expect(src).toMatch(
      /writeAhead = createChangeWriteAhead\(\{[\s\S]*?inFlightFor: pushInFlightFor,[\s\S]*?pushNow: \(\) => deviceSync\.pushNow\(\),[\s\S]*?onChange: \(n\) => pullHealth\.changeNotBackedUp\(n\),/,
    );
    expect(src).toMatch(/watchStorage\(storage, writeAhead\)/);
    // The outermost postBeef wrapper: installed after every other one.
    const hook = src.indexOf('onBroadcast(toolboxServices, writeAhead)');
    for (const other of [
      'sizeAwareBroadcast(toolboxServices)',
      'recheckRefusals(toolboxServices)',
      'rememberRefusals(toolboxServices)',
    ])
      expect(src.indexOf(other)).toBeLessThan(hook);
    expect(src).toMatch(/changeUnbacked: writeAhead\?\.count\(\) \?\? 0/);
    expect(src).toMatch(/writeAhead\?\.stop\(\);/);
  });

  test('the push before a broadcast is skipped only for a marked restore backlog (task 71 review, A1)', () => {
    const src = readFileSync(new URL('./initWallet.ts', import.meta.url), 'utf8');
    // The check is the restore mark's, never "any pass from the start or under way" (weekly, daily, heal, when:null).
    expect(src).toMatch(
      /backlog: async \(\) => \{\s*if \(!restoreMarked\(\)\) return false;[\s\S]*?return restoreBacklog\(await syncStateFor\(/,
    );
    expect(src).not.toMatch(/passFromStart\(row\) \|\| passUnderWay\(row\)/);
    // A store's first pull marks its first pass; a pull that caught up ends it; a closed wallet forgets it.
    expect(src).toMatch(/if \(never\) markRestore\(\);/);
    expect(src).toMatch(/if \(report\?\.caughtUp\) restoreCaughtUp\(\);/);
    expect(src).toMatch(/writeAhead\?\.stop\(\);\s*clearRestoreMark\(\);/);
  });

  test('a heal leaves a pass from the start to the device-sync pulls, and a failed one asks for a full pass (review 23, M2)', () => {
    const src = readFileSync(new URL('./initWallet.ts', import.meta.url), 'utf8');
    const heal = src.slice(src.indexOf('    setDeviceActive: async () => {'), src.indexOf('  if (!keepActive)'));
    expect(heal).toMatch(/fullPassIfDue\(sik, healFailed\)/);
    expect(heal).toMatch(/withFullPassMode\(ownSik\(\), 'defer', \(\) => setActiveStorage\('local'\)\)/);
    expect(heal).toMatch(/healFailed = true;\s*throw e;/);
    expect(src).toMatch(/verifier\.onMore = \(\) =>[\s\S]*deviceSync\.syncNow\(\)/);
  });

  test('the re-pull schedule knows the phone and its network, and says so before a pass on mobile data (re-check)', () => {
    const src = readFileSync(new URL('./initWallet.ts', import.meta.url), 'utf8');
    const ask = src.slice(src.indexOf('const fullPassIfDue'), src.indexOf('let healFailed'));
    expect(ask).toMatch(/phone: isPhone\(\),\s*wifi: onWifi,/);
    expect(ask).toContain('Checking your whole wallet over mobile data, about ${mb} MB');
    const bg = readFileSync(new URL('./background.ts', import.meta.url), 'utf8');
    expect(bg).toMatch(/notice: \(message\) =>[\s\S]*status: 'progress'[\s\S]*message/);
    // A restore's merges run whole (re-check N2), and its switch never makes our server active unrepaired (a95a1ff0, 1).
    expect(bg).toMatch(
      /setActiveStorage: \(target\) =>\s*asRestore\(async \(\) => \{[\s\S]*?await ourControls\.guardSetActive\(\(t\) => ctx\.setActiveStorage\(t\)\)\(target\);/,
    );
    expect(bg).toMatch(/asRestore\(\(\) => ctx\.storage\.syncFromReader\(identityKey, store as never\)\)/);
  });

  test('a site can be shown the ID certificate from the device store, and bIDX lists it (26 Dec 2026)', async () => {
    const { ADMIN_ORIGINATOR } = await import('./initWallet');
    const { PROOF_LOG_KEY } = await import('./mobile/bidx/proofLog');
    const certifier = PrivateKey.fromRandom();
    const issued = await MasterCertificate.issueCertificateForSubject(
      new CompletedProtoWallet(certifier),
      identityKey,
      { over18: 'true', country: 'NZ' },
      KYC_CERT_TYPE,
      async () => `${'0'.repeat(64)}.0`,
    );
    const w = ctx.wallet as unknown as {
      acquireCertificate(a: object, o: string): Promise<unknown>;
      listCertificates(a: object, o: string): Promise<{ certificates: Record<string, unknown>[] }>;
      proveCertificate(a: object, o: string): Promise<{ keyringForVerifier: Record<string, string> }>;
      bindCallback(n: string, fn: (r: { requestID: string }) => Promise<void>): number;
      grantPermission(a: object): Promise<void>;
      denyPermission(id: string): Promise<void>;
    };
    await w.acquireCertificate(
      {
        type: issued.type,
        certifier: issued.certifier,
        acquisitionProtocol: 'direct',
        fields: issued.fields,
        serialNumber: issued.serialNumber,
        revocationOutpoint: issued.revocationOutpoint,
        signature: issued.signature,
        keyringRevealer: 'certifier',
        keyringForSubject: issued.masterKeyring,
      },
      ADMIN_ORIGINATOR,
    );
    const { certificates } = await w.listCertificates(
      { certifiers: [issued.certifier], types: [KYC_CERT_TYPE] },
      ADMIN_ORIGINATOR,
    );
    expect(certificates).toHaveLength(1);
    const { type, serialNumber, certifier: by, subject, revocationOutpoint, signature, fields } = certificates[0];
    const ask = (fieldsToReveal: string[]) =>
      w.proveCertificate(
        {
          certificate: { type, serialNumber, certifier: by, subject, revocationOutpoint, signature, fields },
          fieldsToReveal,
          verifier: PrivateKey.fromRandom().toPublicKey().toString(),
        },
        'shop.example',
      );
    let allow = true;
    let sheets = 0;
    w.bindCallback('onCertificateAccessRequested', async (r) => {
      sheets++;
      return allow ? w.grantPermission({ requestID: r.requestID, ephemeral: true }) : w.denyPermission(r.requestID);
    });
    // One certificate in the wallet, so a request that names it loosely would match it: refused before any sheet.
    for (const field of ['type', 'serialNumber', 'certifier', 'signature'])
      for (const value of ['', ' ', undefined, null, ['x'], ` ${String(certificates[0][field])}`]) {
        const loose = {
          type,
          serialNumber,
          certifier: by,
          subject,
          revocationOutpoint,
          signature,
          fields,
          [field]: value,
        };
        await expect(
          w.proveCertificate(
            {
              certificate: loose,
              fieldsToReveal: ['over18'],
              verifier: PrivateKey.fromRandom().toPublicKey().toString(),
            },
            'loose.example',
          ),
        ).rejects.toThrow('needs its type, serial number, certifier and signature');
      }
    expect(sheets).toBe(0);
    expect(local[PROOF_LOG_KEY]).toBeUndefined();
    expect(Object.keys((await ask(['over18'])).keyringForVerifier)).toEqual(['over18']);
    allow = false;
    await expect(ask(['country'])).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect((local[PROOF_LOG_KEY] as Record<string, unknown>)[root.toAddress()]).toEqual([
      { at: expect.any(Number), site: 'shop.example', fields: ['Over 18'] },
    ]);
  });

  test("this device's store is kept active (P0, 5 Nov 2026), under the coin check, which wraps over it", async () => {
    const m = ctx.storage as unknown as {
      __bwxDeviceActive?: { needsHeal(): boolean };
      __bwxCoinPreflight?: boolean;
      isActiveEnabled: boolean;
    };
    expect(m.__bwxDeviceActive).toBeDefined();
    expect(m.isActiveEnabled).toBe(true);
    expect(m.__bwxDeviceActive!.needsHeal()).toBe(false);
    expect(m.__bwxCoinPreflight).toBe(true);
    // Installed first: the coin check's createAction calls through it (initWallet installs it before the check).
    const src = readFileSync(new URL('./initWallet.ts', import.meta.url), 'utf8');
    expect(src.indexOf('keepDeviceStoreActive(storage')).toBeGreaterThan(0);
    expect(src.indexOf('keepDeviceStoreActive(storage')).toBeLessThan(src.indexOf('installCoinPreflightForWallet('));
  });

  test('review 19: device sync connects through ensureBackupConnected; explicit switches go through userSwitch; paused is reported', async () => {
    const src = readFileSync(new URL('./initWallet.ts', import.meta.url), 'utf8');
    expect(src).toContain(
      'ensureBackup: () => ensureBackupConnected({ storage, keep: keepActive, url: backups?.[0], addRemote })',
    );
    expect(src).toContain('setActiveStorage: switchActiveAs(keepActive, setActiveStorage)');
    // This account has no backup configured: device sync has nothing to connect, nothing is paused.
    expect(ctx.backupState()).toMatchObject({ backupConfigured: false, paused: false });
    expect(await ctx.syncDevices()).toEqual({ ok: true, pulled: false, pushed: false });
    // The wrapped switch still switches (to this device: a no-op here) and leaves the store enabled.
    await ctx.setActiveStorage('local');
    expect((ctx.storage as unknown as { isActiveEnabled: boolean }).isActiveEnabled).toBe(true);
  });

  test('5 Nov 2026: the balance and the receive guard read the real device store, spent or not (no double count)', async () => {
    const live = await plantChange({ sats: 31_000, spendable: true });
    const held = await plantChange({ sats: 32_000, spendable: false });
    const { d, userId } = await device();
    const states = await outpointStates(d as never, userId, [
      `${live.txid}.0`,
      `${held.txid}_0`,
      `${'ab'.repeat(32)}.0`,
    ]);
    expect([...states]).toEqual([
      [`${live.txid}.0`, 'accounted'],
      [`${held.txid}.0`, 'stored'],
      [`${'ab'.repeat(32)}.0`, 'absent'],
    ]);
    const split = await ctx.balanceSplit();
    expect(split.pending).toBe(0);
    expect(split.total).toBe(await ctx.baseWallet.balance());
    // The watcher is wired but idle: no page has said it is in front.
    expect(typeof ctx.receiveWatch.foreground).toBe('function');
  });

  test('the receive watcher asks the indexer nothing before the syncs may start, even with the page in front', async () => {
    const before = allAsked.length;
    ctx.receiveWatch.foreground(true); // this test holds the syncs back (startSyncsAfter never resolves)
    await new Promise((r) => setTimeout(r, 150));
    ctx.receiveWatch.foreground(false);
    expect(allAsked.slice(before).filter((u) => u.includes('/1sat/owner/sync'))).toEqual([]);
  });
});

/**
 * Our storage server held out for its one-time repair, through the REAL initWallet (reviews of b936a98c 3/6/7,
 * f42df01f 1, 6888544a 5): run in a process of its own (src/testing/initWalletHeldOut.child.ts), so nothing it leaves
 * running touches this file's stubs or another file's, whatever the order or load; and with every fetch and DNS lookup
 * refused there, so it provably makes no network call.
 */
/** The child's time limit; the test's own is a little longer, so the kill comes first. */
const CHILD_MS = 90_000;
describe('initWallet: our server held out for its repair (own process)', () => {
  test(
    'held out with no repaired record, honest Store refusal, one stable key corrected once, no network',
    async () => {
      // Killed if it runs past its time (review of a95a1ff0, 3): a hung child never outlives this test.
      const child = Bun.spawn(
        [process.execPath, new URL('./testing/initWalletHeldOut.child.ts', import.meta.url).pathname],
        {
          cwd: new URL('..', import.meta.url).pathname,
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: CHILD_MS,
          killSignal: 'SIGKILL',
        },
      );
      let out = '';
      let err = '';
      let code: number | null = null;
      try {
        [out, err, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
      } finally {
        if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
      }
      expect(child.signalCode).toBeNull(); // not killed by the timeout
      const line = out.split('\n').find((l) => l.startsWith('RESULT '));
      if (!line || code !== 0) console.error(out.slice(-4000), err.slice(-4000));
      const r = JSON.parse(line!.slice('RESULT '.length)) as Record<string, unknown>;
      expect(r.error).toBeUndefined();
      expect(code).toBe(0);
      // No 'repaired' record: our server held out, never connected; the unreachable backup was skipped.
      expect(r.heldOut).toBe(true);
      expect(r.connectedBackups).toBe(0);
      // Configured backups count (fail closed): the Store payment gets the honest line, without a push or a reconnect.
      expect(r.backupConfigured).toBe(true);
      expect(r.storePayment).toEqual({ ok: false, error: OUR_BACKUP_REBUILDING_REFUSAL });
      expect(r.fetchedDuringPayment).toEqual([]);
      // One stable key, the device store's own: a stale top-level key is corrected at open and read back through the
      // account object, where the repair's record (written with the device store's key) is found.
      expect([r.deviceKey, r.keyCorrected, r.keyRead]).toEqual([true, true, true]);
      expect([r.heldOutNoRecord, r.heldOutRepaired]).toEqual([true, false]);
      // Whatever the active store; never when our server IS it; any spelling of our server.
      expect([r.heldOutRemoteActive, r.heldOutOursActive, r.heldOutSpelled, r.heldOutRemoteActiveRepaired]).toEqual([
        true,
        false,
        true,
        false,
      ]);
      // No network: nothing reached our server; the backup's connect went through the refused fetch (so the storage
      // transport uses the replaced fetch, not a real one), and no DNS lookup was made at all.
      const fetched = r.fetched as string[];
      expect(fetched.some((u) => u.includes('storage.bwalletx.com'))).toBe(false);
      expect(fetched.some((u) => u.startsWith('https://backup.invalid/'))).toBe(true);
      expect(r.lookedUp).toEqual([]);
    },
    CHILD_MS + 10_000,
  );
});
