import { dropDrafts } from '../chat/drafts';
import { forgetPairingsOf } from '../pair/storage';
import { forgetPot } from '../pots/pots';
import { forgetAgentAccount, getAgentAccount, setAgentStopped } from './agentAccounts';
import { forgetStrategy } from './strategy';
import { forgetProposals } from './strategyProposal';

/**
 * The user removed this account from the device (accountSync/engine.ts removeAccountHere): everything that let something
 * act or pay for it goes too, and its half-written messages, so adding the same account again starts as an ordinary
 * one. Safe to run again.
 */
export const forgetAccountAuthority = (id: string): void => {
  forgetPairingsOf(id);
  forgetStrategy(id);
  forgetProposals(id);
  forgetPot(id);
  forgetAgentAccount(id);
  dropDrafts(id);
};

/**
 * An account is being added by its words or keys, and this device may still hold records from the last time it was here
 * (removed by a version that kept them, or lost). `removed`: the user took it off this device, so they are dropped.
 * Otherwise it is stopped: nothing acts or pays for it until the user resumes it, as for one that arrives by syncing.
 */
export const settleReaddedAccount = (id: string, removed: boolean): void => {
  if (removed) return forgetAccountAuthority(id);
  if (getAgentAccount(id)) setAgentStopped(id, true);
};
