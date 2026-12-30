/** What a page says when the account was switched in another one (AccountChangedCard.tsx). */
export const accountChangedText = (name: string | undefined) =>
  `You switched account in another tab. Reload to carry on${name ? ` as ${name}` : ''}.`;
