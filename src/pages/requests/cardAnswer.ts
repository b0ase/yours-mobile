/**
 * What a card's main button says and what its answer carries. Pure: BundleSheet draws the card and passes in what is on
 * it. Two rules live here. The button names everything it does, a payment's amount included, and what it leaves out.
 * And nothing is sent that the card did not draw.
 */

export interface MainWords {
  /** The card's own verb: "Connect", "Allow inside this site", "Reconnect"… For a payment alone: "Pay". */
  verb: string;
  /** A mint's button: "Mint · 10¢". */
  mint?: boolean;
  /** The amount this button pays, in words ("10¢ (250,000 sats)"), or '' when it pays nothing. */
  pays: string;
  /** " without your balance", as approvalKind.ts withoutSuffix says it. */
  leftOut: string;
  /** Lines that joined while the card was open and were not answered: they get a card of their own next. */
  unanswered: number;
}

export const mainLabel = (w: MainWords): string => {
  const does = !w.pays
    ? w.verb
    : w.verb === 'Pay'
      ? `Pay ${w.pays}`
      : w.mint
        ? `${w.verb} · ${w.pays}`
        : `${w.verb} & pay ${w.pays}`;
  const without = !w.leftOut ? '' : w.pays ? `,${w.leftOut}` : w.leftOut;
  const next = w.unanswered ? `, then ask about the new one${w.unanswered > 1 ? 's' : ''}` : '';
  return `${does}${without}${next}`;
};

/** The standing answers beside the lines, each only if its row was drawn (`drawn`: the card's block ids) and allowed. */
export const standingAnswers = (o: {
  allowed: boolean;
  drawn: readonly string[];
  remember: boolean;
  trustSite: boolean;
  envelopeUsd: number;
}): { remember: boolean; trustSite: boolean; envelopeUsd: number } => {
  const on = (id: string) => o.allowed && o.drawn.includes(id);
  const remember = on('remember') && o.remember;
  return {
    remember,
    trustSite: on('trust') && remember && o.trustSite,
    envelopeUsd: on('envelope') ? o.envelopeUsd : 0,
  };
};

/**
 * Does this Not now leave the card's lines unticked (services/leftOut.ts)? Only when there was nothing else on the card
 * to say no to: every line started unticked and still is. Any other Not now keeps nothing.
 */
export const notNowLeavesUnticked = (o: {
  careful: boolean;
  pays: boolean;
  lines: readonly { checked: boolean; ticked: boolean }[];
}): boolean => !o.careful && !o.pays && o.lines.length > 0 && o.lines.every((l) => !l.checked && !l.ticked);
