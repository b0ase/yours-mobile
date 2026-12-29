/**
 * Is the page that asked still there, at the moment the person allows something with a lasting effect (PR 773's review)?
 *
 * A page that loads again and then asks nothing leaves its card in the wallet's window or a side panel. An Allow there
 * would pay, and the page would never hear of it: asked again, the person could pay twice. Chrome is asked for that very
 * document, by its id: one that has gone can't answer, and a newer one in the same tab isn't it.
 */
export const PAGE_THERE_ACTION = 'BWX_PAGE_THERE';
/** A page that is there but busy may not answer. Chrome says at once when it is not there. */
export const PAGE_THERE_MS = 1500;
/** How long a card says that its page has gone, before it goes too. Less than it waits itself (ANSWER_ERROR_HOLD_MS). */
export const PAGE_GONE_SAID_MS = 2500;

/** `ask` rejects when that document has gone. */
export const pageThere = (ask: () => Promise<unknown>, ms = PAGE_THERE_MS): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    ask().then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((go) => (timer = setTimeout(() => go(true), ms))),
  ]).finally(() => clearTimeout(timer));
};

const YES: Readonly<Record<string, [kind: string, field: string]>> = {
  PERMISSION_RESPONSE: ['permission', 'granted'],
  ONE_SAT_PERMISSION_RESPONSE: ['oneSatPermission', 'approved'],
  TWETCH_RESPONSE: ['twetch', 'allow'],
  PROVE_HOLDINGS_RESPONSE: ['proveHoldings', 'allow'],
  OUTSIDER_RESPONSE: ['outsider', 'allow'],
  SWAP_RESPONSE: ['swap', 'allow'],
  MINT_PRIVATE_RESPONSE: ['mintPrivate', 'allow'],
};
/** The prompt a card's message says yes to, or undefined when it isn't a yes. */
export const allowedPrompt = (message: unknown): { kind: string; requestID: string } | undefined => {
  const m = (message ?? {}) as Record<string, unknown>;
  const id = typeof m.requestID === 'string' ? m.requestID : '';
  if (m.action === 'BUNDLE_PERMISSION_RESPONSE') {
    const yes = Object.values((m.decisions ?? {}) as Record<string, unknown>).some((d) => d === true);
    return yes && typeof m.bundleID === 'string' ? { kind: 'bundle', requestID: m.bundleID } : undefined;
  }
  if (m.action === 'STREAM_GRANT_RESPONSE')
    return id && typeof m.capSatsPerHour === 'number' ? { kind: 'streamGrant', requestID: id } : undefined;
  const [kind, field] = (typeof m.action === 'string' && Object.hasOwn(YES, m.action) && YES[m.action]) || [];
  return kind && field && id && m[field] === true ? { kind, requestID: id } : undefined;
};
