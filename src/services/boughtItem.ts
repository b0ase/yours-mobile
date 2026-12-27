/**
 * Keeps a purchase sheet's "Verified" about the item the transaction really buys.
 *
 * The wallet knows which outpoints a site's request spends, so it asks the index where those come from and compares that
 * with the item the sheet names: the same item, and nothing else, keeps its "Verified"; another item is said to be
 * another item; no answer stays "Unverified". A token purchase never says "Verified" (how many tokens a listing holds isn't checked here), but
 * anything the index says is wrong with it is still shown.
 */
import { verifyIntent, type PromptRequest, type VerificationServices } from '@1sat/permission-module';
import { canonicalOutpoint } from './canonicalOutpoint';

export const OTHER_ITEM_NOTE = 'The item shown is not the item for sale. Don’t buy this.';

/** Outpoints a request would spend from outside the wallet: its own inputs. A label or tag is only the site's word. */
export function boughtOutpoints(args: unknown): string[] | null {
  const { inputs } = (args ?? {}) as { inputs?: unknown };
  const named = (Array.isArray(inputs) ? inputs : []).map((i) =>
    canonicalOutpoint((i as { outpoint?: unknown } | null)?.outpoint),
  );
  return named.length && named.every((o) => o !== null) ? [...new Set(named as string[])] : null;
}

type PModule = { onRequest(req: { method: string; args: unknown; originator?: string }): Promise<{ args: unknown }> };

/**
 * Lets the prompt handler know which request a purchase sheet belongs to: the module hands it only its own summary.
 * `wrap` the modules, and pass every prompt through `attach` (it adds `bought` to the sheet's data). Two requests from
 * one site at once can't be told apart, so neither is then settled.
 */
export function purchaseTracker() {
  const open = new Map<string, unknown[]>();
  return {
    wrap<T extends object>(modules: T): T {
      for (const mod of Object.values(modules) as PModule[]) {
        const onRequest = mod.onRequest.bind(mod);
        mod.onRequest = async (req) => {
          if (req.method !== 'createAction') return onRequest(req);
          const key = String(req.originator);
          open.set(key, [...(open.get(key) ?? []), req.args]);
          try {
            return await onRequest(req);
          } finally {
            const rest = (open.get(key) ?? []).filter((a) => a !== req.args);
            if (rest.length) open.set(key, rest);
            else open.delete(key);
          }
        };
      }
      return modules;
    },
    attach(request: PromptRequest): PromptRequest {
      if (request.kind !== 'transaction') return request;
      const running = open.get(String(request.originator)) ?? [];
      const bought = running.length === 1 ? boughtOutpoints(running[0]) : null;
      return { ...request, payload: { ...request.payload, bought } };
    },
  };
}

type Verify = { kind?: string; inputs?: { tags?: string[] }[]; outputs?: { tags?: string[] }[] };
type Payload = {
  verify?: Verify;
  bought?: string[] | null;
  trust?: unknown;
  panels?: Record<string, unknown>[];
} & Record<string, unknown>;

const LOOKUP_MS = 4_000;
const tagsOf = (v: Verify, key: string): string[] =>
  [...(v.inputs ?? []), ...(v.outputs ?? [])].flatMap((x) =>
    (x.tags ?? []).filter((t) => t.startsWith(`${key}:`)).map((t) => t.slice(key.length + 1)),
  );

/**
 * Is the item the sheet names the one being bought? 'same' only when it is the one thing bought: beside anything else,
 * the money may be for the other thing. 'unknown' when it can't be said. Never throws.
 */
export async function sameItem(
  request: PromptRequest,
  services: VerificationServices | undefined,
): Promise<'same' | 'other' | 'unknown'> {
  const { verify, bought } = request.payload as Payload;
  if (!verify || !bought?.length || tagsOf(verify, 'bsv21').length) return 'unknown';
  const claimed = [...new Set(tagsOf(verify, 'origin').map((o) => canonicalOutpoint(o)))];
  if (!claimed.length || claimed.some((c) => c === null)) return 'unknown';
  const only = bought.length === 1;
  if (only && claimed.every((c) => c === bought[0])) return 'same';
  const ordfs = services?.ordfs;
  if (typeof ordfs?.bulkMetadata !== 'function') return 'unknown';
  const key = (op: string) => `${op.replace('.', '_')}:-2`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const found = await Promise.race([
    ordfs.bulkMetadata(bought.map(key)).catch(() => null),
    new Promise<null>((r) => (timer = setTimeout(() => r(null), LOOKUP_MS))),
  ]);
  clearTimeout(timer);
  const origins = bought.map((op) => canonicalOutpoint(found?.[key(op)]?.origin));
  if (claimed.every((c) => bought.includes(c!) || origins.includes(c))) return only ? 'same' : 'unknown';
  // Only an answer for everything bought can say it is a different item.
  return origins.every((o) => o !== null) ? 'other' : 'unknown';
}

/**
 * The sheet as it may be shown for that answer. `verify` is what lets the prompt look the named item up and stamp it,
 * so it stays only when that is the item being bought (or the sheet isn't a purchase: nothing from outside is spent).
 */
export function settleSheet(request: PromptRequest, answer: 'same' | 'other' | 'unknown'): PromptRequest {
  const p = request.payload as Payload;
  if (!p.verify || answer === 'same') return request;
  const { verify: _verify, ...rest } = p;
  void _verify;
  if (answer === 'unknown') return { ...request, payload: { ...rest, trust: { state: 'unverified' } } };
  const bare = (panel: Record<string, unknown>) => ({
    ...panel,
    previewKind: 'none',
    imageUrl: undefined,
    contentUrl: undefined,
  });
  return {
    ...request,
    payload: {
      ...rest,
      panels: (p.panels ?? []).map(bare),
      trust: { state: 'mismatch', note: OTHER_ITEM_NOTE },
    },
  };
}

/** The sheet to draw, settled. Until it answers, draw `settleSheet(request, 'unknown')`. Never throws. */
export async function settledSheet(
  request: PromptRequest,
  services: VerificationServices | undefined,
): Promise<PromptRequest> {
  const { verify, bought } = request.payload as Payload;
  if (!verify || !services) return settleSheet(request, 'unknown');
  const token = tagsOf(verify, 'bsv21').find((id) => id !== 'deploy');
  if (!token) return settleSheet(request, await sameItem(request, services));
  // The bought outpoints are asked about too: the module only asks about coins the wallet already holds.
  const asked = (bought ?? []).map((outpoint) => ({
    basket: '',
    id: '',
    outpoint,
    satoshis: 1,
    tags: [`bsv21:${token}`],
  }));
  const res = await verifyIntent(
    services,
    verify.kind as string,
    [...(verify.inputs ?? []), ...asked] as never,
    (verify.outputs ?? []) as never,
  ).catch(() => null);
  const sheet = settleSheet(request, 'unknown');
  return res?.state === 'mismatch'
    ? { ...sheet, payload: { ...sheet.payload, trust: { state: 'mismatch', note: res.note } } }
    : sheet;
}
