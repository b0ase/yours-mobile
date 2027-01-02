import { accept, type Accepted } from '../mobile/forgot/removalConsent';
import { wordsWarning } from '../mobile/forgot/wordsWarning';

/** Test support: the warning about the 12 words, answered as a person would. */
export const acceptedForTest = (account = 'wallet'): Accepted =>
  accept(wordsWarning({ kind: 'locked' }, { about: account }), 'remove', account)!;
