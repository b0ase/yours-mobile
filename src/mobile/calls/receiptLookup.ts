/**
 * What a transaction the caller named really brought this wallet (receipts.ts). Read only, but for taking in the
 * paymail inbox, which the wallet does by itself anyway.
 *
 *  - BSV comes through the paymail inbox: it is in this wallet once the wallet itself has taken it in, with keys only it
 *    can derive. So the wallet's own list of payments is asked, never the transaction.
 *  - MNEE and tokens come to the address on this wallet's card: MNEE's own history of that address, and the token index's
 *    word that the output is a real one of that very token.
 *
 * Nothing older than this call pays for it. Before the call is answered, the wallet lists what is there already, and none
 * of that counts. No list, no payment: it is loaded again until it is there. A list that was only complete after the
 * answer may hold this call's own first payment, and old ones too, so what is on it is 'unsure' unless our own server took
 * it in after the answer: an indexer's time says when it last heard of a transaction, and a block after the answer can
 * hold one sent before it. A list cut short says
 * how far back it goes, and proves nothing about what is older. Nor does a transaction count that paid for an earlier call.
 *
 * A payment by paymail counts only with the server's own time, after the answer. One that says it came from somebody other
 * than the caller is 'unsure'.
 *
 * Next step: an address made for each call, so that a payment belongs to one call by itself.
 */
import type { RateCard } from './rateCard';

/**
 * `received`: when our own paymail server took it in (ms), the first time.
 * `at`: when it was first seen (ms), while it isn't in a block. `height`: the block it is in.
 * Absent: not known.
 */
export type When = { at?: number; height?: number; received?: number };
export type Arrived = { txid: string; units: number; from?: string } & When;
/** `null`: not there (yet), so ask again. 'unsure': it could not be looked up, or is there but may be an old one. */
export type Found = number | null | 'unsure';
/**
 * What is there now. `coversFrom`: every transaction in a block above this height is on the list, and every one that
 * waits for a block; 0: all there ever were; Infinity: it can't be told.
 */
export type Before = { txids: string[]; coversFrom: number };
export type LookupDeps = {
  /** Everything that ever paid this card's address or paymail, or how far back the list goes. */
  before: (card: RateCard) => Promise<Before>;
  /** BSV payments this wallet took in through its paymail, the newest ones: what each brought, in satoshis. */
  paymail: () => Promise<{ txid: string; sats: number; received?: number; from?: string }[]>;
  /** Ask the server again when it took them in: another page or device may have done the taking. False: not asked now. */
  times: () => Promise<boolean>;
  /** Is this name (as the payment gave it) the caller's? */
  isCaller: (from: string) => Promise<boolean>;
  /** Take in what waits in the paymail inbox now. */
  collect: () => Promise<unknown>;
  usdPerBsv: () => Promise<number>;
  /** MNEE that came to the address, the newest ones, in MNEE. */
  mnee: (address: string) => Promise<Arrived[]>;
  /**
   * The valid outputs of this token in that transaction: whose, and how much (smallest units). `plain`: that address alone
   * can spend it. A listing or a time lock can name the address too.
   */
  token: (id: string, txid: string) => Promise<({ address?: string; amt: string; plain: boolean } & When)[]>;
  /** The newest block's height. */
  tip: () => Promise<number>;
  /** Transactions earlier calls were paid with, on this device. */
  used: { load: () => string[]; save: (all: string[]) => void };
};

const USED_MAX = 1000;
/** The longest an answer waits for the list. */
export const LIST_MS = 3000;

export class ReceiptLookup {
  private before: { txids: Set<string>; coversFrom: number } | null = null;
  private loading: Promise<void> | null = null;
  private answeredAt: number | null = null;
  /** The list was complete before the call was answered: nothing on it can be this call's. */
  private onTime = false;
  private readonly tip: Promise<number | null>;
  /** One reading of the wallet's or MNEE's list for all the payments looked up in one round. */
  private rounds = false;
  private reading: Promise<{ all: Arrived[]; whole: boolean }> | null = null;

  /** Made before the call is answered, so before the caller can have paid for it. */
  constructor(
    private readonly card: RateCard,
    private readonly deps: LookupDeps,
  ) {
    void this.load();
    this.tip = deps.tip().then(
      (h) => (h > 0 ? h : null),
      () => null,
    );
  }

  /** Wait for this before answering: the list is there, or it takes too long. */
  async ready(ms = LIST_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.loading, new Promise((go) => (timer = setTimeout(go, ms)))]);
    clearTimeout(timer);
  }

  /** The server has it as answered, at this time (ms, its own clock). */
  answered(at: number): void {
    if (this.answeredAt !== null) return;
    this.answeredAt = at;
    this.onTime = this.before !== null;
  }

  private load(): Promise<void> {
    this.loading ??= this.deps
      .before(this.card)
      .then((b) => void (this.before = { txids: new Set(b.txids), coversFrom: b.coversFrom }))
      .catch(() => undefined) // asked again on the next look
      .finally(() => (this.loading = null));
    return this.loading;
  }

  /** A new round of looking: the lists are read once more. */
  round(): void {
    this.rounds = true;
    this.reading = null;
  }

  private list(collect = true): Promise<{ all: Arrived[]; whole: boolean }> {
    if (!this.rounds) return this.read(collect);
    return (this.reading ??= this.read(collect));
  }

  /** `whole`: the inbox could be read too, so what isn't here hasn't come. */
  private async read(collect: boolean): Promise<{ all: Arrived[]; whole: boolean }> {
    const { asset } = this.card;
    let whole = true;
    if (asset.kind === 'bsv' && collect) await this.deps.collect().catch(() => (whole = false));
    if (asset.kind === 'bsv') return { all: (await this.deps.paymail()).map((p) => ({ ...p, units: p.sats })), whole };
    return { all: asset.kind === 'mnee' && asset.address ? await this.deps.mnee(asset.address) : [], whole };
  }

  /** What came with it, in the asset's own units (BSV: satoshis), and when; null when nothing did. */
  private async arrived(txid: string): Promise<({ units: number; from?: string } & When) | null> {
    const { asset } = this.card;
    if (asset.kind === 'bsv21') {
      if (!asset.address) return null;
      const named = (await this.deps.token(asset.id, txid)).filter((o) => o.address === asset.address);
      const mine = named.filter((o) => o.plain);
      if (named.length && !mine.length) return { units: 0 };
      const sum = mine.reduce((s, o) => s + (/^\d+$/.test(o.amt) ? BigInt(o.amt) : 0n), 0n);
      return sum > 0n ? { units: Number(sum) / 10 ** asset.dec, at: mine[0].at, height: mine[0].height } : null;
    }
    const { all, whole } = await this.list();
    let got = all.filter((a) => a.txid === txid);
    if (asset.kind === 'bsv' && got.some((a) => a.received === undefined)) {
      if (await this.deps.times().catch(() => false)) this.reading = null;
      got = (await this.list(false)).all.filter((a) => a.txid === txid);
    }
    const units = got.reduce((s, a) => s + a.units, 0);
    if (units > 0) {
      const taken = got.flatMap((a) => (a.received === undefined ? [] : [a.received]));
      const received = taken.length ? Math.min(...taken) : undefined;
      return { units, at: got[0].at, height: got[0].height, received, from: got.find((a) => a.from)?.from };
    }
    if (!whole) throw new Error('The paymail inbox could not be read');
    return null;
  }

  /** Did it come after the call was answered? 'unsure' when that can't be told. */
  private async isNew(txid: string, { at, height, received }: When): Promise<boolean | 'unsure'> {
    const { before, answeredAt } = this;
    if (!before || answeredAt === null) return 'unsure';
    // It never brings back one that was there before the answer.
    if (received !== undefined && received <= answeredAt) return false;
    if (before.txids.has(txid)) {
      if (this.onTime) return false;
      // A late list may hold this call's own: our server's time tells which.
      return received !== undefined ? true : 'unsure';
    }
    if (received !== undefined) return true;
    if (this.card.asset.kind === 'bsv') return 'unsure';
    // Not on the list: is that because it wasn't there, or because the list doesn't go back so far?
    if (before.coversFrom > 0) {
      if (height !== undefined && height <= before.coversFrom) return false;
      if (before.coversFrom === Infinity || (at === undefined && height === undefined)) return 'unsure';
    }
    if (at !== undefined) return at > answeredAt;
    // The indexers may only just have heard of an old one: a block after the answer, or it isn't sure.
    const tip = await this.tip;
    return height !== undefined && tip !== null ? height > tip : 'unsure';
  }

  /** What it brought, in the card's units; 0 when it can't pay for this call. */
  async look(txid: string): Promise<Found> {
    if (this.deps.used.load().includes(txid)) return 0;
    if (!this.before) await this.load();
    if (!this.before || this.answeredAt === null) return 'unsure';
    let got: Awaited<ReturnType<typeof this.arrived>>;
    try {
      got = await this.arrived(txid);
    } catch {
      return 'unsure';
    }
    if (!got) return null;
    if (!got.units) return 0;
    const fresh = await this.isNew(txid, got);
    if (fresh !== true) return fresh === false ? 0 : fresh;
    if (got.from && !(await this.deps.isCaller(got.from).catch(() => false))) return 'unsure';
    if (this.card.asset.kind !== 'bsv') return got.units;
    const rate = await this.deps.usdPerBsv().catch(() => 0);
    return rate > 0 ? (got.units / 1e8) * rate : 'unsure';
  }

  /** It was counted: no later call may be paid with it. */
  count(txid: string): void {
    const all = this.deps.used.load().filter((t) => t !== txid);
    this.deps.used.save([...all, txid].slice(-USED_MAX));
  }
}
