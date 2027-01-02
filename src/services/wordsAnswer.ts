/**
 * The answer the removal screens ask the open wallet for (background.ts WORDS_CHECK): what its 12 words would find,
 * and everything that could not be looked at. Reads only: nothing is signed for a payment, filed, or broadcast.
 *
 * Whatever can't be asked is named in `unchecked`, and the screens then never call the wallet safe
 * (mobile/forgot/wordsWarning.ts).
 */
import { summarize, checkWords, type WordsFacts, type WordsSummary } from './wordsCheck';

export type Unchecked =
  /** Payments to the name: some are on their way in, or the name's server didn't answer. */
  | { what: 'name-payments'; count?: number }
  /** A deal or a plan made with this account, or the question couldn't be asked. */
  | { what: 'deals'; found: boolean }
  /** The online backup a restore would read didn't answer. */
  | { what: 'backup' }
  /** This answer is from when the account was last open. */
  | { what: 'since'; at: number };

/** What the open wallet sends the page. `summary.outside` is the page's to fill in (services/outsideItems.ts). */
export type WordsAnswerData = {
  at: number;
  /** The account this is about. The page compares it: another window can have switched accounts. */
  identityKey: string;
  /** What its records were like. An answer kept for later counts only while they are the same. */
  stamp: string;
  summary: WordsSummary;
  unchecked: Unchecked[];
  /** How to write a token's amount, as far as this wallet's records say. */
  tokens: Record<string, { sym?: string; dec: number }>;
};

export type AnswerDeps = {
  facts: () => Promise<WordsFacts>;
  /** Payments to the account's name still waiting on the server. 0: none, or the account has no name. Throws: no answer. */
  waiting: () => Promise<number>;
  /** Addresses that were paid if this account ever made or joined a deal or a plan. */
  dealAddresses: string[];
  /** Every payment an address was part of; undefined: no clear answer. */
  history: (address: string) => Promise<string[] | undefined>;
  /** Longest each question to a server may take. */
  askMs?: number;
  now?: () => number;
};

const inTime = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise((ok, no) => {
    const t = setTimeout(() => no(new Error('no answer in time')), ms);
    p.then(ok, no).finally(() => clearTimeout(t));
  });

export async function wordsAnswer(d: AnswerDeps): Promise<WordsAnswerData> {
  const ms = d.askMs ?? 20_000;
  const ask = <T>(f: () => Promise<T>) =>
    inTime(Promise.resolve().then(f), ms).then(
      (v) => ({ v }),
      () => undefined,
    );
  const [facts, waiting, ...deals] = await Promise.all([
    d.facts(),
    ask(d.waiting),
    ...d.dealAddresses.map((a) => ask(() => d.history(a))),
  ]);
  const unchecked: Unchecked[] = [];
  if (!waiting) unchecked.push({ what: 'name-payments' });
  else if (waiting.v > 0) unchecked.push({ what: 'name-payments', count: waiting.v });
  const found = facts.sharedKeys > 0 || deals.some((x) => !!x?.v?.length);
  if (found || deals.some((x) => !x?.v)) unchecked.push({ what: 'deals', found });
  if (facts.backupSilent) unchecked.push({ what: 'backup' });
  const at = (d.now ?? Date.now)();
  return {
    at,
    identityKey: facts.identityKey,
    stamp: facts.stamp,
    summary: summarize(checkWords(facts, at), undefined),
    unchecked,
    tokens: facts.tokens,
  };
}
