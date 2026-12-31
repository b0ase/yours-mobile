import type { SheetModel } from './permissionBundle';
import { cutTo } from './plainText';

/**
 * Which approval card a request gets (owner-approved designs, 11 Oct 2026). Users don't read, so each
 * kind looks different: SIGN IN (gold key), CONNECT (wallet ↔ site), PAY (the dollar amount), MINT
 * (the bAvatar), CAREFUL (red, the safe answer is the big button).
 */
export type ApprovalKind = 'signin' | 'connect' | 'pay' | 'mint' | 'careful' | 'post' | 'private' | 'signonce' | 'team';

/**
 * The card for a one-sheet bundle. Risk wins over everything; then a first post (POST, its cost shown); then
 * payment; then sign-in, private data, or connect.
 */
export const approvalKindForSheet = (
  model: Pick<SheetModel, 'lines' | 'payment' | 'mode'> & Partial<Pick<SheetModel, 'purpose'>>,
): ApprovalKind => {
  // A payment's size never makes a sheet CAREFUL (owner, 25 Oct 2026: "I have no spending caps"). There is no
  // site allowance, cap or threshold to be "over": the user sees the amount and approves it, whatever it is.
  if (model.lines.some((l) => l.risky)) return 'careful';
  // A team pass or its end (services/teamPass.ts): beside it only who the person is (PermissionBundler).
  if (!model.payment && model.lines.some((l) => l.team)) return 'team';
  // One signature other sites may accept, alone on its sheet (permissionBundle.ts once): SIGN ONCE, one tap.
  if (!model.payment && model.lines.length === 1 && model.lines[0].once) return 'signonce';
  if (model.purpose === 'post') return 'post';
  if (model.payment) return 'pay';
  if (model.lines.length > 0 && model.lines.every(isSignInLine)) return 'signin';
  if (model.lines.length > 0 && model.lines.every((l) => l.signIn || l.privateLabel)) return 'private';
  return 'connect';
};

/**
 * Sign-in style: a real sign-in (a signature anyone can check, the public identity key, or a sign-in protocol).
 * A key for the site with counterparty self is NOT a sign-in ("bchatx agent history" is a key for your Ask b chats; our team still reads Ask b chats on the server).
 */
const isSignInLine = (l: SheetModel['lines'][number]): boolean => l.signIn === true;

/** "Use your wallet keys for your Ask b chats": the label for a PRIVATE card (first private line's label). */
export const privateTitleLabel = (model: Pick<SheetModel, 'lines'>): string =>
  model.lines.find((l) => l.privateLabel)?.privateLabel ?? 'data';

/**
 * "bchatx.com" → "bchatx"; "example.co.uk" → "example". Display only.
 * Anything with more labels is shown whole: dropping two labels whenever the second-last was short let
 * "tokenblaster.com.ab1.io" read as "tokenblaster.com" in a sheet's headline (bridge audit 25 Oct 2026).
 */
export const siteName = (originator: string): string => {
  const host = originator
    .replace(/^[a-z]+:\/\//i, '')
    .split(/[/:?#]/)[0]
    .replace(/^www\./i, '');
  const parts = host.split('.');
  if (parts.length === 2) return parts[0] || host;
  if (parts.length === 3 && parts[1].length <= 3 && parts[2].length === 2) return parts[0] || host;
  return host;
};

/**
 * Sheet titles name what the request grants (owner, 26 Oct 2026: "Sign in", "Sign in", "Connect" read the same; to a
 * person, signing in IS connecting). Pure, display only: nothing here changes what is granted.
 */
export const keysName = (text: string): string => /"([^"]+)"/.exec(text)?.[1] ?? '';
export const sheetTitleText = (
  kind: string,
  site: string,
  model: Pick<SheetModel, 'lines'>,
  /** The caller's full host: a bound sign-in (services/signInBinding.ts) names it whole, "Sign in to id.bwalletx.com". */
  host?: string,
): string => {
  // An action label is no key (permissionBundle.ts actionLabelOf): its quoted name is never called "keys".
  const keys = model.lines
    .filter((l) => !l.historyLabel)
    .map((l) => keysName(l.text))
    .find(Boolean);
  const history = model.lines.find((l) => l.historyLabel)?.historyLabel;
  switch (kind) {
    case 'signin':
      if (host && model.lines.some((l) => l.boundSignIn)) return `Sign in to ${host}`;
      return `Connect and sign in to ${site}`;
    case 'private':
      return `Open your private ${privateTitleLabel(model)} on ${site}`;
    case 'connect':
      if (keys) return `Connect to ${site} and use your "${keys}" keys`;
      return history ? `Let ${site} see and add to payments labelled "${history}"` : `Connect to ${site}`;
    default:
      return '';
  }
};

/**
 * The main button says when a line the request asked for is left unticked ("Connect without bchat documents"),
 * so pressing it can never silently grant less than the sheet seems to say. Pure.
 */
/**
 * True when Allow would grant nothing: every line can be unticked and none is ticked. A careful sheet then says so
 * instead of offering "I trust it, allow without one permission", which read like an approval but allowed nothing
 * (key-link sheets are never pre-ticked; 5.2.73 check, 14 Dec 2026).
 */
export const nothingTicked = (lines: readonly { isNew?: boolean }[], ticked: (i: number) => boolean): boolean =>
  lines.length > 0 && lines.every((l, i) => !l.isNew && !ticked(i));

/**
 * Lines that start unticked and are the user's to add: the card draws these right under its title. They used to sit
 * at the end of the sheet, below the sticky button, so the in-page window showed "Connect without bwallet service
 * link" with no tick box in sight (owner, 20 Dec 2026). Order and defaults are unchanged: only where a row is drawn.
 */
export const choiceLines = <L extends { checked: boolean; isNew?: boolean }>(lines: readonly L[]): L[] =>
  lines.filter((l) => !l.isNew && !l.checked);

export const withoutSuffix = (
  lines: readonly { text: string; isNew?: boolean; privateLabel?: string; yours?: string }[],
  ticked: (i: number) => boolean,
) => {
  const off = lines.filter((l, i) => !l.isNew && !ticked(i));
  if (!off.length) return '';
  if (off.length > 1) return ` without ${off.length} permissions`;
  return ` without ${leftOutName(off[0]) || 'one permission'}`;
};

/** Longest name the button says whole; a site can choose a longer one, and the button has to fit. */
const NAME_ON_BUTTON = 32;
/** What one line is called on the button: "your balance", "your Ask b chats", or the key name the line quotes. */
const leftOutName = (l: { text: string; privateLabel?: string; yours?: string }): string => {
  if (l.yours) return l.yours;
  if (l.privateLabel) return `your ${l.privateLabel}`;
  const chosen = keysName(l.text);
  // The site's own name for its keys stays in quotes, so it never reads as the wallet's words.
  if (chosen) return `"${cutTo(chosen, NAME_ON_BUTTON - 2)}"`;
  const name = (/^See your ([a-z ]+)/.exec(l.text)?.[1] ?? '').trim();
  return name && cutTo(`your ${name}`, NAME_ON_BUTTON);
};

/**
 * A line in two parts for a small card: what it does, then what follows from it. Every word stays on the card, except
 * the asking site's own name, which heads the card already.
 */
export const lineParts = (text: string, originator: string): [string, string] => {
  const said = text.replace(` for ${originator}`, '');
  const m =
    /^(.+?[)"\w])(?:\. |, )(?=(?:a signature|Other|The service|It can|Once|Sites|readable|shared with))(.+)$/.exec(
      said,
    );
  return m ? [m[1], m[2][0].toUpperCase() + m[2].slice(1)] : [said, ''];
};
