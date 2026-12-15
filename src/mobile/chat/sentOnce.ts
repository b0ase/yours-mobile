/**
 * A business-agent payment or refund goes out once (b-Aware 963). The wallet broadcasts first and records the txid
 * with bit-sign after; when that record fails, the server still shows the order as unpaid (or paid, not refunded), so
 * tapping Pay or Refund again would send the money a second time. This keeps a note, on this device, of every send
 * for an order until its record lands:
 *  - before the send: "going out" (begin), so a second tap meanwhile is refused;
 *  - once broadcast: the txid (sent), so a later tap only retries the record, never sends again;
 *  - once recorded, or when the send did not go out: removed (clear).
 * A "going out" note without a txid (the app closed mid-send, or a send that failed in a way that can't tell) holds
 * for IN_FLIGHT_MS, long enough for the broadcast to show in Activity.
 */
export const IN_FLIGHT_MS = 10 * 60_000;
const STORE = 'bwx.bizSentUnrecorded';

type Mark = { txid?: string; at: number };
export type SentKind = 'pay' | 'refund';
export type Held = { txid: string } | { inFlight: true };

export const sentKey = (kind: SentKind, ticker: string, orderId: string) =>
  `${kind}:${ticker.trim().toLowerCase()}:${orderId}`;

const word = (key: string) => (key.startsWith('refund:') ? 'refund' : 'payment');

/** Why a new send is refused while the note is held. */
export const heldMessage = (key: string, h: Held) =>
  'txid' in h
    ? `This order's ${word(key)} already went out (${h.txid.slice(0, 12)}…) but wasn't saved. Retry saving it: it won't be sent again.`
    : `A ${word(key)} for this order is still going out. Check Activity before trying again.`;

type KV = Pick<Storage, 'getItem' | 'setItem'>;

export const makeSentLedger = (store: KV | null, now: () => number = Date.now) => {
  const read = (): Record<string, Mark> => {
    try {
      const v = JSON.parse(store?.getItem(STORE) || '{}') as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, Mark>) : {};
    } catch {
      return {};
    }
  };
  const write = (all: Record<string, Mark>) => {
    try {
      store?.setItem(STORE, JSON.stringify(all));
    } catch {
      /* private mode: the in-memory copy below still guards this session */
    }
  };
  // Mirrors the store, so a device that can't write still refuses a second send in this session.
  let memory = read();
  const load = () => (memory = { ...read(), ...memory });
  const held = (key: string): Held | null => {
    const m = load()[key];
    if (!m) return null;
    if (typeof m.txid === 'string' && m.txid) return { txid: m.txid };
    if (now() - m.at < IN_FLIGHT_MS) return { inFlight: true };
    return null;
  };
  const set = (key: string, m: Mark | null) => {
    const all = { ...load() };
    if (m) all[key] = m;
    else delete all[key];
    memory = all;
    write(all);
  };
  return {
    held,
    /** Before a send: refuses (throws) while a note for this order is held. */
    begin: (key: string) => {
      const h = held(key);
      if (h) throw new Error(heldMessage(key, h));
      set(key, { at: now() });
    },
    /** The send was broadcast: keep its txid until the record lands. */
    sent: (key: string, txid: string) => set(key, { txid, at: now() }),
    /** Recorded, or the send did not go out. */
    clear: (key: string) => set(key, null),
  };
};

const safeStorage = (): KV | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

export const sentLedger = makeSentLedger(safeStorage());
