/**
 * One switch for each part of the balance work (the same number on every device), so a part can be turned off alone.
 * Nothing else decides whether a part runs.
 */
export const BALANCE_SWITCHES = {
  /** The balance says when it isn't final, and how much is still being checked. Changes no coin. */
  sayNotFinal: true,
  /** After a day without the coins being checked against the chain, a payment waits for that check. */
  holdAfterADay: true,
  /** A payment only planned stays on the device that makes it (services/plansOnPage.ts). Changes no row already here. */
  plansStayHome: true,
  /**
   * Another device's payment that can never go, as a coin of its own is spent in a block by another payment: 'on', it
   * is set failed here and its other coins go to the chain check; 'compare', that is only noted.
   */
  refusedElsewhere: 'compare' as 'compare' | 'on',
  /**
   * A coin still held by a payment that failed goes to the chain check (inboundSync.ts requeueHeldTokenCoins): it only
   * asks, and the chain's answer decides. 'compare', that is only noted.
   */
  failedSpender: 'on' as 'off' | 'compare' | 'on',
  /** Of two payments here that use one coin, the unsent one's change isn't counted (services/sameCoin.ts). Changes no row. */
  oneCoinOnce: true,
};
