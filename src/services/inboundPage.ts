/**
 * A page from another store, made fit to merge before services/inboundSync.ts checks what its rows say.
 *
 * The toolbox merges a page as one transaction: a single row it can't file refuses every row beside it, and the same
 * page is asked for again on every pull. So a row nothing could ever file is left out here, and a field that would only
 * throw is put right. Only faults that are the row's own, whatever the time or the network, count: an error that may
 * pass (a chain lookup, a full disk) still refuses the page, and it is fetched again.
 *
 * Certificates and payment labels are checked here too: what this device has filed stays as it is.
 */
import { Certificate, MerklePath, Transaction } from '@bsv/sdk';
import { TAIL_ENTITIES } from './pullTail';

type Bytes = number[] | Uint8Array;
type Row = Record<string, unknown>;
type IdMap = Record<string, number>;
export type EntityMaps = Record<string, { idMap?: IdMap } | undefined>;
type Find = (a: { partial: Row }) => Promise<Row[]>;
/** The device store calls this needs (StorageIdb). A missing one skips its check, as a test's stand-in store may. */
export type PageStore = {
  findCertificates?: Find;
  findCertificateFields?: Find;
  findTxLabels?: Find;
  findTxLabelMaps?: Find;
  findProvenTxs?(a: { partial: Row; txids?: string[] }): Promise<Row[]>;
  getServices?(): unknown;
};

const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isTxid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
const rowsOf = (chunk: object, key: string): Row[] | undefined => {
  const v = (chunk as Record<string, unknown>)[key];
  return Array.isArray(v) ? (v as Row[]) : undefined;
};
/** Take the rows `drop` names out of a page's list, in place (the merge reads the same array). */
const leaveOut = (chunk: object, key: string, drop: (r: Row) => boolean): number => {
  const rows = rowsOf(chunk, key);
  if (!rows) return 0;
  const keep = rows.filter((r) => !drop(r));
  const n = rows.length - keep.length;
  if (n) rows.splice(0, rows.length, ...keep);
  return n;
};

/** How many rows each of a page's lists has. */
export const pageCounts = (chunk: object | undefined): Map<string, number> =>
  new Map(TAIL_ENTITIES.map((e) => [e.key, chunk ? (rowsOf(chunk, e.key)?.length ?? 0) : 0]));

/**
 * Rows left out of a page still count as read. The toolbox asks for the next page by how many rows this one had, and a
 * page with none ends the pull: a page short of rows would be asked for again (for ever, when it had no others), or
 * end the pull before the rows after it. So the list keeps the length it came with, and only its real rows are read.
 */
export function countLeftOut(chunk: object, came: Map<string, number>): void {
  for (const [key, n] of came) {
    const rows = rowsOf(chunk, key);
    if (!rows || rows.length >= n) continue;
    const real = [...rows];
    rows.length = n;
    const as = (value: unknown) => ({ value, configurable: true });
    Object.defineProperties(rows, {
      [Symbol.iterator]: as(() => real[Symbol.iterator]()),
      map: as(real.map.bind(real)),
      filter: as(real.filter.bind(real)),
      find: as(real.find.bind(real)),
    });
  }
}

/** A proof request's notify field: JSON the toolbox can read, naming payments by number only. */
const notifyOf = (raw: unknown): string => {
  try {
    const o = JSON.parse(String(raw)) as { transactionIds?: unknown } | null;
    if (!o || typeof o !== 'object' || Array.isArray(o)) return '{}';
    return Array.isArray(o.transactionIds) ? JSON.stringify({ transactionIds: o.transactionIds.filter(isId) }) : '{}';
  } catch {
    return '{}';
  }
};

/** Leave out rows no store could file, and put right the fields that would throw. Returns how many were left out. */
export function mendPage(chunk: object | undefined): number {
  if (!chunk) return 0;
  let out = 0;
  for (const e of TAIL_ENTITIES) {
    out += leaveOut(chunk, e.key, (r) => !r || typeof r !== 'object' || (!!e.id && !isId(r[e.id])));
    for (const r of rowsOf(chunk, e.key) ?? [])
      for (const k of ['updated_at', 'created_at']) {
        // An unreadable time counts as the oldest: such a row never replaces one this device has.
        const t = r[k] instanceof Date ? (r[k] as Date) : new Date(r[k] as string);
        if (!Number.isFinite(t.getTime())) r[k] = new Date(0);
        else if (t !== r[k]) r[k] = t;
      }
  }
  out += leaveOut(chunk, 'outputs', (o) => !Number.isSafeInteger(o.vout) || (o.vout as number) < 0);
  out += leaveOut(chunk, 'provenTxs', (p) => !isTxid(p.txid) || !isTxid(p.blockHash) || !isTxid(p.merkleRoot));
  for (const q of rowsOf(chunk, 'provenTxReqs') ?? []) q.notify = notifyOf(q.notify);
  return out;
}

const same = (a: unknown, b: unknown): boolean => {
  const x = a as Bytes | undefined;
  const y = b as Bytes | undefined;
  return !!x && !!y && x.length === y.length && Array.from(x).every((v, i) => v === y[i]);
};
const PROOF_FIELDS = ['height', 'index', 'merklePath', 'rawTx', 'blockHash', 'merkleRoot'] as const;

/** Does this proof hold together, and is its root the chain's? undefined: the chain gave no answer. */
async function proofHolds(store: PageStore, p: Row): Promise<boolean | undefined> {
  let root: string;
  try {
    const txid = String(p.txid).toLowerCase();
    if (Transaction.fromBinary(Array.from(p.rawTx as Bytes)).id('hex') !== txid) return false;
    const path = MerklePath.fromBinary(Array.from(p.merklePath as Bytes));
    if (path.blockHeight !== p.height) return false;
    if (path.path[0]?.find((l) => l.txid === true && l.hash === txid)?.offset !== p.index) return false;
    root = path.computeRoot(txid);
    if (root !== String(p.merkleRoot).toLowerCase()) return false;
  } catch {
    return false;
  }
  try {
    const s = store.getServices?.() as {
      getChainTracker?(): Promise<{ isValidRootForHeight(r: string, h: number): Promise<boolean> }>;
    };
    const tracker = await s?.getChainTracker?.();
    if (!tracker) return undefined;
    return (await tracker.isValidRootForHeight(root, p.height as number)) === true;
  } catch {
    return undefined;
  }
}

/**
 * A payment's proof this device already has is only ever replaced by one that holds on the chain. A different one that
 * doesn't is swapped for the device's own, so the merge changes nothing instead of refusing the page for ever.
 */
export async function keepOwnProofs(store: PageStore, chunk: object): Promise<number> {
  const rows = rowsOf(chunk, 'provenTxs') ?? [];
  if (!rows.length || typeof store.findProvenTxs !== 'function') return 0;
  const txids = [...new Set(rows.map((p) => String(p.txid).toLowerCase()))];
  const mine = new Map(
    (await store.findProvenTxs({ partial: {}, txids })).map((p) => [String(p.txid).toLowerCase(), p]),
  );
  let kept = 0;
  for (const p of rows) {
    const d = mine.get(String(p.txid).toLowerCase());
    if (!d) continue;
    const equal = PROOF_FIELDS.every((k) =>
      k === 'merklePath' || k === 'rawTx'
        ? same(p[k], d[k])
        : String(p[k]).toLowerCase() === String(d[k]).toLowerCase(),
    );
    if (equal || (await proofHolds(store, p)) !== false) continue;
    for (const k of PROOF_FIELDS) p[k] = d[k];
    kept++;
  }
  return kept;
}

/** Labels the wallet's own permission checks count spending by (WalletPermissionsManager: "admin originator …"). */
const ADMIN_LABEL = /^admin\b/i;

/** A page adds labels and takes others off; the wallet's own spending labels never come off a payment held here. */
export async function keepOwnLabels(
  store: PageStore,
  chunk: object,
  userId: number,
  maps: EntityMaps | undefined,
): Promise<number> {
  let kept = 0;
  for (const l of rowsOf(chunk, 'txLabels') ?? [])
    if (l.isDeleted === true && typeof l.label === 'string' && ADMIN_LABEL.test(l.label)) {
      l.isDeleted = false;
      kept++;
    }
  const off = (rowsOf(chunk, 'txLabelMaps') ?? []).filter((m) => m.isDeleted === true);
  if (!off.length || !store.findTxLabels) return kept;
  const names = new Map<unknown, string | undefined>(
    (rowsOf(chunk, 'txLabels') ?? []).map((l) => [l.txLabelId, typeof l.label === 'string' ? l.label : undefined]),
  );
  const drop = new Set<Row>();
  for (const m of off) {
    let name = names.get(m.txLabelId);
    const local = maps?.txLabel?.idMap?.[String(m.txLabelId)];
    if (name === undefined && isId(local))
      name = (await store.findTxLabels({ partial: { userId, txLabelId: local } }))[0]?.label as string | undefined;
    if (name !== undefined && ADMIN_LABEL.test(name)) drop.add(m);
  }
  return kept + leaveOut(chunk, 'txLabelMaps', (m) => drop.has(m));
}

const CERT_FIELDS = ['type', 'subject', 'revocationOutpoint', 'signature', 'verifier'] as const;
type CertParts = {
  type: string;
  serialNumber: string;
  subject: string;
  certifier: string;
  revocationOutpoint: string;
  signature?: string;
};

/** The certifier's signature covers exactly these details and fields. */
export async function certificateHolds(c: CertParts, fields: Record<string, string>): Promise<boolean> {
  try {
    if (!c.signature) return false;
    return await new Certificate(
      c.type,
      c.serialNumber,
      c.subject,
      c.certifier,
      c.revocationOutpoint,
      { ...fields },
      c.signature,
    ).verify();
  } catch {
    return false;
  }
}

/**
 * Certificates: one this device has keeps its details and its fields, and once deleted here stays deleted; a page may
 * only delete it. A new one must be about this wallet. Whether its certifier signed it is asked when it is read
 * (checkedCertificates below): its fields can arrive in a later page than the certificate.
 */
export async function keepOwnCertificates(
  store: PageStore,
  chunk: object,
  user: { userId: number; identityKey: string },
  maps: EntityMaps | undefined,
): Promise<number> {
  const { userId, identityKey } = user;
  let kept = 0;
  const certs = rowsOf(chunk, 'certificates') ?? [];
  const fields = rowsOf(chunk, 'certificateFields') ?? [];
  if ((!certs.length && !fields.length) || !store.findCertificates || !store.findCertificateFields) return 0;
  const local = new Map<unknown, number>();
  const foreign = new Set<Row>();
  for (const c of certs) {
    if (typeof c.serialNumber !== 'string' || !c.serialNumber || typeof c.certifier !== 'string' || !c.certifier) {
      foreign.add(c);
      continue;
    }
    const [d] = await store.findCertificates({
      partial: { userId, serialNumber: c.serialNumber, certifier: c.certifier },
    });
    if (!d) {
      if (c.subject !== identityKey) foreign.add(c);
      continue;
    }
    local.set(c.certificateId, d.certificateId as number);
    let changed = false;
    for (const k of CERT_FIELDS)
      if ((c[k] ?? null) !== (d[k] ?? null)) {
        c[k] = d[k];
        changed = true;
      }
    if (d.isDeleted === true && c.isDeleted !== true) {
      c.isDeleted = true;
      changed = true;
    }
    if (changed) kept++;
  }
  kept += leaveOut(chunk, 'certificates', (c) => foreign.has(c));
  const onPage = new Set((rowsOf(chunk, 'certificates') ?? []).map((c) => c.certificateId));
  const whole = new Map<number, Promise<boolean>>();
  /** The device's certificate is complete as it stands: no page has a field to add to it. */
  const isWhole = (certificateId: number) => {
    if (!whole.has(certificateId))
      whole.set(
        certificateId,
        (async () => {
          const [d] = await store.findCertificates!({ partial: { userId, certificateId } });
          if (!d) return false;
          const f = await store.findCertificateFields!({ partial: { userId, certificateId } });
          return certificateHolds(
            d as unknown as CertParts,
            Object.fromEntries(f.map((x) => [x.fieldName as string, x.fieldValue as string])),
          );
        })(),
      );
    return whole.get(certificateId)!;
  };
  const drop = new Set<Row>();
  for (const f of fields) {
    const id = local.get(f.certificateId) ?? maps?.certificate?.idMap?.[String(f.certificateId)];
    if (typeof f.fieldName !== 'string' || (!isId(id) && !onPage.has(f.certificateId))) drop.add(f);
    else if (isId(id)) {
      const [had] = await store.findCertificateFields({
        partial: { userId, certificateId: id, fieldName: f.fieldName },
      });
      if (had ? had.fieldValue !== f.fieldValue || had.masterKey !== f.masterKey : await isWhole(id)) drop.add(f);
    }
  }
  return kept + leaveOut(chunk, 'certificateFields', (f) => drop.has(f));
}

type Listed = CertParts & { fields?: Record<string, string> };
type Listing = { totalCertificates?: number; certificates?: Listed[] };

/**
 * Every certificate this wallet takes in has its certifier's signature checked first; one that reached the store another
 * way (a backup) is checked when it is read. `storage` is the wallet's storage manager: listings and proofs both read it.
 */
export function checkedCertificates<T extends object>(storage: T, log?: (...a: unknown[]) => void): T {
  const s = storage as { listCertificates?: (...a: unknown[]) => Promise<Listing> };
  const original = s.listCertificates;
  if (typeof original !== 'function') throw new Error('checkedCertificates: the storage has no listCertificates');
  const known = new Map<string, boolean>();
  s.listCertificates = async (...args) => {
    const r = await original.apply(storage, args);
    if (!r?.certificates?.length) return r;
    const good: Listed[] = [];
    for (const c of r.certificates) {
      const key = JSON.stringify([
        c.type,
        c.serialNumber,
        c.subject,
        c.certifier,
        c.revocationOutpoint,
        c.signature,
        c.fields,
      ]);
      let ok = known.get(key);
      if (ok === undefined) known.set(key, (ok = await certificateHolds(c, c.fields ?? {})));
      if (ok) good.push(c);
    }
    const bad = r.certificates.length - good.length;
    if (!bad) return r;
    log?.(`[certificates] left out ${bad} whose certifier's signature doesn't match`);
    return { ...r, certificates: good, totalCertificates: Math.max(good.length, (r.totalCertificates ?? 0) - bad) };
  };
  return storage;
}
