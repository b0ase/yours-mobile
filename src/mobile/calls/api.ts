/**
 * bit-sign wallet-calls client.
 *
 * Auth: the wallet proves its BRC-100 IDENTITY KEY by signing
 *   bwallet-calls|v1|session|identityKey=<k>|nonce=<hex>|timestamp=<ms>
 * with createSignature(protocol [2,'bwallet calls'], keyID '1', counterparty 'anyone') — the
 * same construction as the KYC certificate request — and gets a 12 h bearer back. Calls are
 * keyed by identity key (what a paymail's pki / an OpNS idKey resolves to), not by a bChat
 * handle, so a bWallet user with no handle can still be called.
 */
import { Utils } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import { BCHAT_ORIGIN, ChatApiError, type Http, type HttpResponse } from '../chat/api';
import type { ServerCall } from './machine';
import {
  NAMES_KEY_ID,
  NAMES_PROTOCOL,
  readRow,
  sealName,
  type FriendRow,
  type ReadFriend,
  type Sealer,
} from './sealedName';

export const CALL_SIGN_PROTOCOL: [2, string] = [2, 'bwallet calls'];
export const CALL_SIGN_KEY_ID = '1';

export const sessionProofMessage = (identityKey: string, timestamp: number, nonce: string) =>
  ['bwallet-calls', 'v1', 'session', `identityKey=${identityKey}`, `nonce=${nonce}`, `timestamp=${timestamp}`].join(
    '|',
  );

/** What signing needs from the wallet. */
export interface CallSigner {
  identityKey: () => Promise<string>;
  /** Hex BRC-43 signature over `message` by the identity key, counterparty 'anyone'. */
  sign: (message: string) => Promise<string>;
  /** For the names of friends (sealedName.ts). */
  names: Sealer;
}
const NAMES = { protocolID: NAMES_PROTOCOL, keyID: NAMES_KEY_ID, counterparty: 'self' } as const;

export const walletCallSigner = (ctx: OneSatContext): CallSigner => ({
  identityKey: async () => (await ctx.wallet.getPublicKey({ identityKey: true })).publicKey.toLowerCase(),
  sign: async (message) => {
    const { signature } = await ctx.wallet.createSignature({
      data: Utils.toArray(message, 'utf8'),
      protocolID: CALL_SIGN_PROTOCOL,
      keyID: CALL_SIGN_KEY_ID,
      counterparty: 'anyone',
    });
    return Utils.toHex(signature);
  },
  names: {
    seal: async (plaintext) => (await ctx.wallet.encrypt({ plaintext, ...NAMES })).ciphertext,
    open: async (ciphertext) => (await ctx.wallet.decrypt({ ciphertext, ...NAMES })).plaintext,
  },
});

export interface CallSession {
  token: string;
  identityKey: string;
  expiresAt: string;
}

const KEY = 'bwallet.calls.session';

export const loadCallSession = (identityKey: string, now = Date.now()): CallSession | null => {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null') as CallSession | null;
    if (!s?.token || s.identityKey !== identityKey || Date.parse(s.expiresAt) - 60_000 < now) return null;
    return s;
  } catch {
    return null;
  }
};

export const saveCallSession = (s: CallSession | null) => {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable */
  }
};

const randomHex = (bytes: number) => {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
};

const errorOf = (data: unknown, fallback: string) =>
  (data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
    ? (data as { error: string }).error
    : '') || fallback;

export interface BlockEntry {
  key: string;
  label: string | null;
  created_at: string;
}

export interface Friend {
  key: string;
  name: string;
  avatar: string | null;
  /** When the server last saved it (its own clock). */
  at?: string;
}

/** The wallet is on another account now: what was made in the first one waits for it. */
export class OtherAccountError extends Error {
  constructor() {
    super('The wallet is on another account now');
  }
}

/** A name that can't be sent sealed right now. It waits on this device: it is never sent readable instead. */
export class NameWaitsError extends Error {}

/** `on`: seal the names. `ready`: the server can keep them, but it isn't turned on. `no`: it doesn't know about them. */
export type Sealing = 'on' | 'ready' | 'no';

export class CallsClient {
  private session: CallSession | null = null;
  /** As the server last said with a list. */
  sealing: Sealing | null = null;

  constructor(
    private readonly http: Http,
    private readonly signer: CallSigner,
    private readonly origin = BCHAT_ORIGIN,
    private readonly store = { load: loadCallSession, save: saveCallSession },
    private readonly now = () => Date.now(),
    private readonly known?: () => string | null,
  ) {}

  get identityKey() {
    return this.session?.identityKey ?? null;
  }

  /**
   * Whose wallet this is: no network, no session. The account that is open says so itself, because a wallet that could
   * not start (no connection) can't be asked; what is sent is still checked against the wallet's own key (`as`).
   */
  async whoami() {
    return this.known?.() ?? (await this.signer.identityKey());
  }

  /** Reuse a stored session for this key, else sign a fresh proof. */
  async signIn(force = false): Promise<CallSession> {
    const identityKey = await this.signer.identityKey();
    if (!force) {
      const stored = this.store.load(identityKey, this.now());
      if (stored) return (this.session = stored);
    }
    const timestamp = this.now();
    const nonce = randomHex(16);
    const signature = await this.signer.sign(sessionProofMessage(identityKey, timestamp, nonce));
    const res = await this.raw(
      'POST',
      '/api/bitsign/wallet-calls/session',
      { identity_key: identityKey, timestamp, nonce, signature },
      false,
    );
    if (res.status !== 200)
      throw new ChatApiError(errorOf(res.data, 'Could not open a calls session'), res.status, res.data);
    const d = res.data as { token: string; identity_key: string; expires_at: string };
    this.session = { token: d.token, identityKey: d.identity_key, expiresAt: d.expires_at };
    this.store.save(this.session);
    return this.session;
  }

  private async raw(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    auth = true,
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (auth && this.session) headers.Authorization = `Bearer ${this.session.token}`;
    try {
      return await this.http({ method, url: `${this.origin}${path}`, headers, body });
    } catch (e) {
      throw new ChatApiError(e instanceof Error ? e.message : 'Network error', 0);
    }
  }

  /**
   * Authenticated call; one transparent re-sign on 401 (expired or rotated secret).
   * `as`: send it only as this identity. Checked right before each request, so one made in another account, or a
   * re-sign after the account changed, sends nothing.
   */
  private async call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, as?: string): Promise<T> {
    const check = () => {
      if (as && this.session?.identityKey !== as) throw new OtherAccountError();
    };
    if (!this.session || (as && this.session.identityKey !== as)) await this.signIn();
    check();
    let res = await this.raw(method, path, body);
    if (res.status === 401) {
      await this.signIn(true);
      check();
      res = await this.raw(method, path, body);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ChatApiError(errorOf(res.data, `Calls error ${res.status}`), res.status, res.data);
    }
    return res.data as T;
  }

  list() {
    return this.call<{ incoming: ServerCall[]; recent: ServerCall[] }>('GET', '/api/bitsign/wallet-calls');
  }

  async place(calleeKey: string, labels: { caller?: string; callee?: string }) {
    const r = await this.call<{ call: ServerCall }>('POST', '/api/bitsign/wallet-calls', {
      callee_key: calleeKey,
      caller_label: labels.caller,
      callee_label: labels.callee,
    });
    return r.call;
  }

  async get(id: string) {
    return (await this.call<{ call: ServerCall }>('GET', `/api/bitsign/wallet-calls/${encodeURIComponent(id)}`)).call;
  }

  async act(id: string, action: 'accept' | 'decline' | 'cancel' | 'end') {
    return (
      await this.call<{ call: ServerCall }>('POST', `/api/bitsign/wallet-calls/${encodeURIComponent(id)}`, { action })
    ).call;
  }

  token(id: string) {
    return this.call<{ token: string; url: string; room: string }>(
      'POST',
      `/api/bitsign/wallet-calls/${encodeURIComponent(id)}/token`,
    );
  }

  async blocks() {
    return (await this.call<{ blocks: BlockEntry[] }>('GET', '/api/bitsign/wallet-calls/blocks')).blocks;
  }

  /** False: they are blocked, but the server couldn't end the call that rings. */
  async block(key: string, label?: string): Promise<boolean> {
    const r = await this.call<{ ring_ended?: boolean }>('POST', '/api/bitsign/wallet-calls/blocks', { key, label });
    return r?.ring_ended !== false;
  }

  async unblock(key: string) {
    await this.call('DELETE', `/api/bitsign/wallet-calls/blocks?key=${encodeURIComponent(key)}`);
  }

  async friends(as?: string): Promise<ReadFriend[]> {
    const r = await this.call<{ friends: FriendRow[]; sealed_names?: boolean }>(
      'GET',
      '/api/bitsign/wallet-calls/friends',
      undefined,
      as,
    );
    this.sealing = r.sealed_names === undefined ? 'no' : r.sealed_names ? 'on' : 'ready';
    const names = this.opened();
    const out: ReadFriend[] = [];
    // A few at a time: in the extension each one goes to the background and back.
    for (let i = 0; i < r.friends.length; i += 25)
      out.push(...(await Promise.all(r.friends.slice(i, i + 25).map((f) => readRow(names, f)))));
    return out;
  }

  /** Opened before in this session: not again, each time the list is read. */
  private readonly open = new Map<string, number[]>();
  private opened(): Sealer {
    return {
      seal: (plain) => this.signer.names.seal(plain),
      open: async (sealed) => {
        const id = Utils.toBase64(sealed);
        const plain = this.open.get(id) ?? (await this.signer.names.open(sealed));
        this.open.set(id, plain);
        return plain;
      },
    };
  }

  /** Sealed by the wallet of this account, not by another one that was opened meanwhile. */
  private async sealFor(f: { key: string; name: string }, as?: string): Promise<string> {
    const check = async () => {
      if (as && (await this.signer.identityKey()) !== as) throw new OtherAccountError();
    };
    try {
      await check();
      const sealed = await sealName(this.signer.names, f);
      await check();
      return sealed;
    } catch (e) {
      if (e instanceof OtherAccountError) throw e;
      throw new NameWaitsError(e instanceof Error ? e.message : 'The name could not be sealed');
    }
  }

  /**
   * Add or rename. `sealed`: this device knows the server keeps sealed names, so a readable one is never sent again,
   * whatever the server says now. `nameless`: this device has no name for them and nobody gave one. It goes as it is, a
   * piece of their key: a sealed name stays there beside it. A readable one doesn't, so the caller looks for that first. True when a name was kept sealed.
   */
  async saveFriend(f: Friend, as?: string, sealed = false, nameless = false): Promise<boolean> {
    if (!this.sealing) await this.friends(as);
    const path = '/api/bitsign/wallet-calls/friends';
    const avatar = f.avatar ?? undefined;
    if (nameless && this.sealing !== 'no') {
      await this.call('POST', path, { key: f.key, name: f.name, avatar }, as);
      return false;
    }
    if (this.sealing === 'no' && sealed) throw new NameWaitsError('The server can’t keep sealed names right now');
    if (this.sealing !== 'on' && !sealed) {
      await this.call('POST', path, { key: f.key, name: f.name, avatar }, as);
      return false;
    }
    const sealed_name = await this.sealFor(f, as);
    try {
      // No readable name goes with it: a server that doesn't know about sealed ones then refuses, and keeps what it had.
      const r = await this.call<{ sealed_name?: boolean }>('POST', path, { key: f.key, sealed_name, avatar }, as);
      if (r?.sealed_name === true) return true;
    } catch (e) {
      if ((e as { status?: unknown }).status !== 400) throw e;
    }
    this.sealing = null; // asked again next time
    throw new NameWaitsError('The server didn’t keep the name');
  }

  /** Put the sealed name in the place of the readable one, if that is still what the server has. */
  async sealThere(f: { key: string; name: string }, as?: string): Promise<boolean> {
    const sealed_name = await this.sealFor(f, as);
    const r = await this.call<{ changed?: boolean }>(
      'POST',
      '/api/bitsign/wallet-calls/friends',
      { key: f.key, sealed_name, if_name: f.name },
      as,
    );
    return r?.changed === true;
  }

  async removeFriend(key: string, as?: string) {
    await this.call('DELETE', `/api/bitsign/wallet-calls/friends?key=${encodeURIComponent(key)}`, undefined, as);
  }
}
