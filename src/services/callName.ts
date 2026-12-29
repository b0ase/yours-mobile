/**
 * What the other person sees when this account rings them: its paymail, else its on-chain name. The wallet's page works it
 * out (mobile/names/accountNames.ts, in its own storage); it leaves a copy here for the background, which gives it to the
 * calls server for an app that calls as this account (services/callSession.ts).
 */
import { callLabel } from './callLabel';

export const CALL_NAMES_KEY = 'bwxCallNames';
const namesOf = (v: unknown): Record<string, string> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {};

/** The account's name, or '' when it has none. */
export const callNameIn = (stored: unknown, identityAddress: string): string => {
  const all = namesOf(stored);
  return identityAddress && Object.hasOwn(all, identityAddress) ? callLabel(all[identityAddress]) : '';
};

/** Left by the wallet's page, each time the name is known or changes. */
export const keepCallName = async (identityAddress: string | undefined, name: string | undefined): Promise<void> => {
  const area = (globalThis as { chrome?: typeof chrome }).chrome?.storage?.local;
  if (!identityAddress || !area) return;
  const all = namesOf((await area.get(CALL_NAMES_KEY))[CALL_NAMES_KEY]);
  const next = callLabel(name);
  if ((all[identityAddress] ?? '') === next) return;
  await area.set({ [CALL_NAMES_KEY]: { ...all, [identityAddress]: next } });
};
