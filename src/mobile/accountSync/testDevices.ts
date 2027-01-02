/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Test support: devices with their own storage running the REAL storage, key and sync code, against the REAL server
 * code (site/lib/accountSync.js) over an in-memory table with the migration's rules. Only chrome.storage, localStorage
 * and the network are fakes. Every key is made at random in the test run.
 */
import { createRequire } from 'node:module';
import { ChromeStorageService } from '../../services/ChromeStorage.service';
import { KeysService } from '../../services/Keys.service';
import { acceptedForTest } from '../../testing/removalAccepted';
import { decrypt } from '../../utils/crypto';
import type { Keys } from '../../utils/keys';
import type { SyncDeps } from './engine';
import { removeAccountHere } from './engine';
import { stateOf } from './state';

const { makeAccountSync } = createRequire(import.meta.url)('../../../site/lib/accountSync.js');

export const ORIGIN = 'https://sync.test';
const PASSWORDS = 'test password for';

type Row = { version: number; bundle: string | null };

/** The table and functions of migrations/20261224_account_sync.sql. */
export const memoryStore = (now: () => number) => {
  const rows = new Map<string, Row>();
  const nonces = new Map<string, number>();
  return {
    rows,
    use: async (key: string, nonce: string, expires: number, max: number) => {
      for (const [k, until] of nonces) if (until < now()) nonces.delete(k);
      if (nonces.has(`${key}|${nonce}`)) return 'replay';
      if ([...nonces.keys()].filter((k) => k.startsWith(key)).length >= max) return 'rate';
      nonces.set(`${key}|${nonce}`, expires);
      return 'ok';
    },
    get: async (key: string) => rows.get(key) ?? null,
    put: async (key: string, expect: number, bundle: string) => {
      const row = rows.get(key);
      if ((row?.version ?? 0) !== expect) return { saved: false, version: row?.version ?? 0 };
      rows.set(key, { version: expect + 1, bundle });
      return { saved: true, version: expect + 1 };
    },
    remove: async (key: string) => {
      const row = rows.get(key);
      if (row?.bundle) rows.set(key, { version: row.version + 1, bundle: null });
      return rows.get(key)?.version ?? 0;
    },
  };
};

export const makeWorld = () => {
  const clock = { t: 1_900_000_000_000 };
  const table = memoryStore(() => clock.t);
  const handle = makeAccountSync({
    store: table,
    env: { ACCOUNT_SYNC_ENABLED: '1', ACCOUNT_SYNC_ORIGIN: ORIGIN },
    now: () => clock.t,
  });
  const net = { calls: 0, ops: [] as string[], before: null as ((op: string) => Promise<void> | void) | null };
  const fetch = async (url: string, init: RequestInit) => {
    net.calls++;
    const body = JSON.parse(String(init.body));
    net.ops.push(body.op);
    if (url !== `${ORIGIN}/api/account-sync`) throw new Error('wrong address');
    await net.before?.(body.op);
    const [status, out] = await handle(body);
    return new Response(JSON.stringify(out), { status });
  };
  return { clock, table, net, fetch };
};
export type World = ReturnType<typeof makeWorld>;

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export class Device {
  local: Record<string, any> = {};
  session: Record<string, any> = {};
  ls = new Map<string, string>();
  store = new ChromeStorageService();
  password: string;
  /** Runs before each whole read of storage.local (getAndSetStorage), with how many there have been. */
  beforeRead: ((n: number) => void) | null = null;
  private reads = 0;

  constructor(
    readonly name: string,
    readonly world: World,
  ) {
    this.password = `${PASSWORDS} ${name}`;
  }

  get deps(): SyncDeps {
    return {
      store: this.store,
      fetch: this.world.fetch,
      now: () => this.world.clock.t,
      enabled: true,
      origin: ORIGIN,
    };
  }

  /** Make this the device the code runs on. */
  async use() {
    const area = (data: () => Record<string, any>, isLocal: boolean) => ({
      get: (keys: any, cb?: any) => {
        if (isLocal && keys === null) this.beforeRead?.(++this.reads);
        const all = data();
        const names = keys === null ? Object.keys(all) : Array.isArray(keys) ? keys : [keys];
        const out = clone(Object.fromEntries(names.filter((k: string) => k in all).map((k: string) => [k, all[k]])));
        return cb ? cb(out) : Promise.resolve(out);
      },
      set: (obj: any, cb?: any) => {
        Object.assign(data(), clone(obj));
        return cb ? cb() : Promise.resolve();
      },
      remove: (keys: any, cb?: any) => {
        for (const k of [keys].flat()) delete data()[k];
        return cb ? cb() : Promise.resolve();
      },
    });
    Object.assign(globalThis, {
      chrome: {
        runtime: {},
        storage: {
          local: area(() => this.local, true),
          session: area(() => this.session, false),
          onChanged: { addListener: () => undefined },
        },
      },
      localStorage: {
        getItem: (k: string) => this.ls.get(k) ?? null,
        setItem: (k: string, v: string) => void this.ls.set(k, String(v)),
        removeItem: (k: string) => void this.ls.delete(k),
      },
    });
    // The unlock key is cached per JS context, and here two devices share one.
    const key = this.session.passKey;
    if (key) await this.store.setPassKey(key);
    else await this.store.clearPassKey();
    await this.store.getAndSetStorage().catch(() => undefined);
    return this;
  }

  private get keys() {
    return new KeysService(this.store);
  }

  /** Create wallet, or Add account › New account. */
  async create(name: string): Promise<Keys> {
    const first = !this.local.accounts;
    const keys = await this.keys.generateSeedAndStoreEncrypted(this.password, first);
    await this.rename(keys.identityAddress, name);
    return keys;
  }

  /** Import an account from its private keys (first account or another one). */
  async importKeys(k: Keys, name: string): Promise<string> {
    const wifs = { payPk: k.walletWif, ordPk: k.ordWif, identityPk: k.identityWif };
    await this.keys.generateKeysFromWifAndStoreEncrypted(this.password, wifs, !this.local.accounts);
    await this.rename(k.identityAddress, name);
    return k.identityAddress;
  }

  async rename(id: string, name: string) {
    await this.store.updateNested('accounts', { [id]: { name } as any });
  }
  /** Delete account, as the screen does it. */
  async remove(id: string) {
    await removeAccountHere(this.store, id, acceptedForTest(id));
  }
  /** The account goes missing without the user removing it. */
  async lose(id: string) {
    await this.store.removeNested('accounts', id);
  }
  async lock() {
    await this.store.clearPassKey();
    this.local.isLocked = true;
  }

  get ids(): string[] {
    return Object.keys(this.local.accounts ?? {});
  }
  get state() {
    return stateOf(this.local.accountSync);
  }
  nameOf(id: string): string {
    return this.local.accounts[id]?.name;
  }
  /** Run `land` just before the `n`th whole read of storage from now. */
  onRead(n: number, land: () => void) {
    this.reads = 0;
    this.beforeRead = (i) => void (i === n && land());
  }
  /** What is really stored for an account, opened with this device's unlock key. */
  async stored(id: string): Promise<Partial<Keys>> {
    return JSON.parse(await decrypt(this.local.accounts[id].encryptedKeys, this.session.passKey));
  }
}
