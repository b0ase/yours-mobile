/**
 * After a person approves a token or collectible action, the asset module signs for the site without asking for about
 * a minute, as often as the site likes, with any of the module's keys. It checks that the message is for a coin and
 * outputs the person approved, but not how many signatures each coin gets, nor with which key. One coin needs one: the
 * first signature asked for it is answered as before (and the very same request again), any other is refused.
 *
 * The message is read with the module's own reader, from the start and by position as it does, and must be exactly one
 * such message: the module ignores what comes after, so anything there would make the same coin look like a new one.
 *
 * Who is affected (searched 1 Jan 2027: the wallet, @bwalletx/connect, our sites, bit-sign, the 1Sat packages): only a
 * site that signs directly with a "p 1sat", "p opns", "p bsv21" or "p lock" name above level 0. None of ours does.
 * Level 0 ("p 1sat", which older 1Sat libraries use to register an OpNS name or prove a holding) is refused earlier, in
 * reservedProtocols.ts. A plain message the module can't read as a coin's is asked about, as before.
 */
import { MIN_BIP143_PREIMAGE_BYTES, parsePreimage } from '@1sat/permission-module';
import { Hash, Utils } from '@bsv/sdk';

type Request = { method: string; args: unknown; originator?: string };
type Module = { onRequest(req: Request): Promise<{ args: unknown }> };
type Args = {
  data?: unknown;
  hashToDirectlySign?: unknown;
  protocolID?: unknown;
  keyID?: unknown;
  counterparty?: unknown;
};

export const ONE_SIGNATURE_PER_COIN =
  'This coin was already signed for in the payment you approved, so it was not signed again';
/** Kept longer than the module's own minute, so a note never ends first. */
const KEEP_MS = 10 * 60_000;
/** For a message the module would read as a coin's, but that isn't exactly one, or that comes with a hash as well. */
export const UNREADABLE_MESSAGE =
  "Nothing was signed. These keys hold your tokens and collectibles, and this message looks like a payment but isn't exactly one";
/** Told to the person too, not only to the site (background.ts). */
export const isCoinRefusal = (e: unknown): e is Error =>
  e instanceof Error && (e.message === UNREADABLE_MESSAGE || e.message === ONE_SIGNATURE_PER_COIN);

/** The bytes as a plain array, however they came (a typed array too); null for anything else. */
const bytesOf = (v: unknown): number[] | null => {
  const a = ArrayBuffer.isView(v)
    ? Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))
    : v instanceof ArrayBuffer
      ? Array.from(new Uint8Array(v))
      : Array.isArray(v)
        ? Array.from(v as unknown[])
        : null;
  return a && a.every((b) => Number.isInteger(b) && (b as number) >= 0 && (b as number) <= 255)
    ? (a as number[])
    : null;
};

/** How long a message with this coin's script is: 104 before the script's length, then the script, then 52 after it. */
const exactLength = (m: number[]): number => {
  const first = m[104];
  const size = first < 0xfd ? 0 : first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
  let script = size ? 0 : first;
  for (let i = 0; i < size; i++) script += m[105 + i] * 2 ** (8 * i);
  return 105 + size + script + 52;
};

export const oneSignaturePerCoin = <T extends object>(
  modules: T,
  deps: { adminOriginator: string; now?: () => number },
): T => {
  const now = deps.now ?? Date.now;
  const answered = new Map<string, { as: string; at: number }>();
  for (const mod of Object.values(modules) as Module[]) {
    const onRequest = mod.onRequest.bind(mod);
    mod.onRequest = async (req) => {
      const a = (req.args ?? {}) as Args;
      if (req.method !== 'createSignature' || req.originator === deps.adminOriginator) return onRequest(req);
      const given = a.data ?? a.hashToDirectlySign;
      const message = bytesOf(given);
      if (!message) {
        // Not bytes: the wallet refuses it after the module. Anything with a length the module could read is refused here.
        if ((given as { length?: unknown } | undefined)?.length !== undefined) throw new Error(UNREADABLE_MESSAGE);
        return onRequest(req);
      }
      // One or the other: the module would check the message and the wallet would sign the hash.
      if (a.data != null && a.hashToDirectlySign != null) throw new Error(UNREADABLE_MESSAGE);
      // From here on the module, and the wallet after it, get the very bytes that were read.
      req = { ...req, args: { ...a, [a.data != null ? 'data' : 'hashToDirectlySign']: message } };
      // Too short to be one: the module asks the person (and a hash alone never gets this far).
      if (message.length < MIN_BIP143_PREIMAGE_BYTES) return onRequest(req);
      const read = parsePreimage(message);
      // It can't be read as a coin's: the module reads the same bytes the same way, so it asks the person, every time.
      if (!read) return onRequest(req);
      if (message.length !== exactLength(message)) throw new Error(UNREADABLE_MESSAGE);
      for (const [k, v] of answered) if (now() - v.at > KEEP_MS) answered.delete(k);
      const key = JSON.stringify([req.originator ?? '', read.outpoint, read.hashOutputs]);
      const as = JSON.stringify([a.protocolID, a.keyID, a.counterparty ?? 'self', Utils.toHex(Hash.sha256(message))]);
      const before = answered.get(key);
      if (before && before.as !== as) throw new Error(ONE_SIGNATURE_PER_COIN);
      // Noted first: two at once can't both be the first. Taken back when the module refuses it.
      if (!before) answered.set(key, { as, at: now() });
      try {
        return await onRequest(req);
      } catch (e) {
        if (!before) answered.delete(key);
        throw e;
      }
    };
  }
  return modules;
};
