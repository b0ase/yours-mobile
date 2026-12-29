/**
 * Which waiting calls can have asked for one line of a site's sheet (29 Dec 2026). A permission request names the site and
 * what it is about, not the call that made it, and two tabs of a site can wait at once: each line must go with its own.
 *
 * Only a first guess that never hides one: when no call fits, every waiting call of the site may have asked
 * (promptPlace.ts askersOf), and a call that was taken for no part of it is asked again from the start.
 */
import { BALANCE_SUMMARY_ACTION } from './balanceSummary';
import { PROVE_COLLECTIBLE_ACTION } from './collectibleProofAction';
import { COLLECTIBLES_SUMMARY_ACTION } from './collectiblesRead';
import { GET_CONTACTS_ACTION, SAVE_CONTACT_ACTION } from './contactsAction';
import { CONNECT_WITH_ACTION } from './connectWithAction';
import { GET_MAIL_ACTION } from './mailReadAction';

/** The calls that can end in a payment sheet. */
export const canPay = (action: unknown): boolean => action === 'createAction' || action === 'signAction';

/** Our own read lines carry a flag, and one call asks for each. */
const READS: Readonly<Record<string, string>> = {
  balanceRead: BALANCE_SUMMARY_ACTION,
  collectiblesRead: COLLECTIBLES_SUMMARY_ACTION,
  collectibleProof: PROVE_COLLECTIBLE_ACTION,
  mailRead: GET_MAIL_ACTION,
  contactsRead: GET_CONTACTS_ACTION,
  contactSave: SAVE_CONTACT_ACTION,
};

const name = (x: unknown): string => String(x).trim().toLowerCase();
const sameProtocol = (a: unknown, b: unknown): boolean =>
  Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && name(a[1]) === name(b[1]);
/** Two that are named and differ. Left out, the wallet fills it in: that may be the same one. */
const differs = (a: unknown, b: unknown): boolean => typeof a === 'string' && typeof b === 'string' && a !== b;

export const couldAsk =
  (line: object) =>
  (call: object): boolean => {
    const { action } = call as { action?: unknown };
    const params = ((call as { params?: unknown }).params ?? {}) as Record<string, unknown>;
    const r = line as Record<string, unknown>;
    if (r.type === 'spending') return canPay(action);
    const read = Object.keys(READS).find((k) => r[k]);
    if (read) return action === READS[read] || (!!r.connectWith && action === CONNECT_WITH_ACTION);
    if (r.type === 'protocol')
      return sameProtocol(params.protocolID, r.protocolID) && !differs(params.counterparty, r.counterparty);
    if (r.type === 'basket') {
      const outputs = Array.isArray(params.outputs) ? (params.outputs as Record<string, unknown>[]) : [];
      const baskets = outputs.flatMap((o) => [
        o?.basket,
        (o?.insertionRemittance as { basket?: unknown } | undefined)?.basket,
      ]);
      return [params.basket, ...baskets].some((b) => typeof b === 'string' && name(b) === name(r.basket));
    }
    return true;
  };
