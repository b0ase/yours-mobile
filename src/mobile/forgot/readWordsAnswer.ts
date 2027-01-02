/**
 * Asks the open wallet what its 12 words would find (background.ts WORDS_CHECK), adds what only this page can see (the
 * notes kept beside the wallet), and puts it into words. Anything that fails gives "we couldn't check", never "safe".
 */
import type { ChromeStorageService } from '../../services/ChromeStorage.service';
import { outsideItems } from '../../services/outsideItems';
import type { Account } from '../../services/types/chromeStorage.types';
import type { WordsAnswerData } from '../../services/wordsAnswer';
import { withOutside } from '../../services/wordsCheck';
import { sendMessageAsync } from '../../utils/chromeHelpers';
import { usdToFiat, fiatSymbol, type Fx, currentFx } from '../../utils/displayCurrency';
import { exchangeRateAgeMs, fetchDisplayRate } from '../../utils/exchangeRate';
import { settleWithin } from '../../utils/settleWithin';
import { getAgentAccount, isPotAccount } from '../agents/agentAccounts';
import { YoursNative } from '../native';
import { wordsWarning, type AccountLine, type Warning, type WarningContext, type WordsAnswer } from './wordsWarning';

/** The store is read whole and two servers are asked. */
const LONGEST_MS = 120_000;
/** A price older than this is not shown as what the money is worth. */
const PRICE_MS = 60 * 60_000;
/**
 * An answer kept for an account that is no longer the open one counts for this long, and only while its records on this
 * device are exactly as they were (WORDS_STAMP). What may have arrived since is always named as not checked.
 */
export const KEPT_MS = 60 * 60_000;
const STAMP_MS = 30_000;
const KEPT = (id: string) => `bwx.wordsCheck.${id}`;

type Accounts = Pick<ChromeStorageService, 'getAllAccounts' | 'getCurrentAccountObject'>;
/** An account as the screens name it. */
export type Acct = { id: string; name: string };
export const accountsHere = (cs: Accounts): Acct[] =>
  cs.getAllAccounts().map((a) => ({ id: a.addresses.identityAddress, name: a.name || 'Account' }));
const kindOf = (id: string): AccountLine['kind'] => {
  const a = getAgentAccount(id);
  return !a ? 'account' : isPotAccount(a) ? 'pot' : 'agent';
};
export const accountLines = (all: Acct[], checked: string | null): AccountLine[] =>
  all.map((a) => ({ name: a.name, kind: kindOf(a.id), checked: a.id === checked }));

/** "£8", "£0.43": whole units from 5 up, as it is only "about". */
export const aboutMoney = (sats: number, usdPerBsv: number, fx: Fx = currentFx()): string | undefined => {
  if (!(usdPerBsv > 0)) return undefined;
  const v = usdToFiat((sats / 1e8) * usdPerBsv, fx);
  if (v < 0.01) return undefined;
  return `${fiatSymbol(fx)}${v >= 5 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2)}`;
};
const moneyNow = async (): Promise<WarningContext['money']> => {
  let rate = 0;
  await settleWithin(async () => {
    rate = await fetchDisplayRate();
  }, 6_000);
  const age = exchangeRateAgeMs();
  return rate > 0 && age !== null && age <= PRICE_MS ? (sats) => aboutMoney(sats, rate) : undefined;
};

const units = (amount: string, dec: number): string => {
  const s = amount.padStart(dec + 1, '0');
  const whole = s.slice(0, s.length - dec).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const rest = dec ? s.slice(-dec).replace(/0+$/, '') : '';
  return rest ? `${whole}.${rest}` : whole;
};

/** The wallet's answer with this page's notes added. */
const ask = async (cs: Accounts): Promise<WordsAnswerData> => {
  const { account } = cs.getCurrentAccountObject();
  if (!account) throw new Error('no account is open');
  const r = await sendMessageAsync<{ success?: boolean; data?: WordsAnswerData; error?: string }>({
    action: 'WORDS_CHECK',
  });
  if (!r?.success || !r.data) throw new Error(r?.error || 'no answer');
  // Another window can have switched accounts: this page would show one account's answer for another.
  if (r.data.identityKey !== account.pubKeys.identityPubKey) throw new Error('another account is open');
  return { ...r.data, summary: withOutside(r.data.summary, await outsideOf(account)) };
};

/** What this page's notes say is outside the list of coins, now. */
const outsideOf = async (account: Account) => {
  const secure = await YoursNative.secureKeys(); // throws: then it isn't known what is there
  return outsideItems({
    account: account.addresses.identityAddress,
    identityKey: account.pubKeys.identityPubKey,
    kv: {
      get: (k) => localStorage.getItem(k),
      keys: () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? ''),
    },
    secureKeys: secure.keys,
    savedTokenLocks: account.settings?.tokenLocks,
    mnee: account.mneeBalance?.decimalAmount,
  });
};

const textOf = async (d: WordsAnswerData | null, a: WordsAnswer, c: WarningContext): Promise<Warning> =>
  wordsWarning(a, {
    ...c,
    money: await moneyNow(),
    token: (id, amt) => {
      const t = d?.tokens[id];
      return t?.sym ? `${units(amt, t.dec)} ${t.sym}` : undefined;
    },
  });

/** About the open account. Its answer is kept on this device for an hour, for when it is no longer the open one. */
export const warnAboutOpen = async (cs: Accounts, more: WarningContext = {}): Promise<Warning> => {
  let d: WordsAnswerData | null = null;
  const id = cs.getCurrentAccountObject().selectedAccount;
  const c = { ...more, about: id };
  try {
    d = await Promise.race([
      ask(cs),
      new Promise<never>((_, no) => setTimeout(() => no(new Error('took too long')), LONGEST_MS)),
    ]);
    if (cs.getCurrentAccountObject().selectedAccount !== id) throw new Error('the account changed');
  } catch (e) {
    console.warn('[words check]', e instanceof Error ? e.message : e);
    return textOf(null, { kind: 'unreadable' }, c);
  }
  try {
    if (id) localStorage.setItem(KEPT(id), JSON.stringify(d));
  } catch {
    /* no room: it is asked again */
  }
  return textOf(d, { kind: 'checked', summary: d.summary, unchecked: d.unchecked }, c);
};

const stampNow = async (identityKey: string): Promise<string | null> => {
  const r = await Promise.race([
    sendMessageAsync<{ success?: boolean; data?: string | null }>({ action: 'WORDS_STAMP', identityKey } as never),
    new Promise<never>((_, no) => setTimeout(() => no(new Error('took too long')), STAMP_MS)),
  ]);
  return (r?.success && r.data) || null;
};

/** About an account that isn't open: what was found when it last was, or that it can't be seen. */
export const warnAboutClosed = async (cs: Accounts, a: Acct, now = Date.now()): Promise<Warning> => {
  let d: WordsAnswerData | null = null;
  try {
    d = JSON.parse(localStorage.getItem(KEPT(a.id)) || 'null') as WordsAnswerData | null;
    if (d && !(d.at <= now && now - d.at < KEPT_MS && d.summary.alone && Array.isArray(d.unchecked))) d = null;
    if (d) {
      const account = cs.getAllAccounts().find((x) => x.addresses.identityAddress === a.id);
      const same = !!d.stamp && !!account && account.pubKeys.identityPubKey === d.identityKey;
      d = same && (await stampNow(d.identityKey)) === d.stamp ? d : null;
      if (d) d = { ...d, summary: withOutside(d.summary, await outsideOf(account!)) };
    }
  } catch {
    d = null;
  }
  if (!d) return textOf(null, { kind: 'closed', name: a.name }, { about: a.id });
  const unchecked = [...d.unchecked, { what: 'since' as const, at: d.at }];
  return textOf(d, { kind: 'checked', summary: d.summary, unchecked }, { about: a.id, othersStay: true, now });
};

/**
 * About the account that is to go, whichever is open by now: another tab, or an earlier step, can have opened another
 * one. `c` is for when it is still the open one.
 */
export const warnAbout = async (
  cs: Accounts,
  a: Acct,
  c: WarningContext = {},
  openNow: () => Promise<string | undefined> = openInStorage,
): Promise<Warning> => {
  const here = cs.getCurrentAccountObject().selectedAccount === a.id;
  return here && (await openNow()) === a.id ? warnAboutOpen(cs, c) : warnAboutClosed(cs, a);
};
/** Read from storage, where every tab writes it; this page's own copy can be behind. */
const openInStorage = async (): Promise<string | undefined> =>
  (await chrome.storage.local.get('selectedAccount'))?.selectedAccount as string | undefined;
export const forgetKept = (id: string) => {
  try {
    localStorage.removeItem(KEPT(id));
  } catch {
    /* storage unavailable */
  }
};
