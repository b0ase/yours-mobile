/**
 * Wording for the single "Migration tool" row at the bottom of the wallet home. Always shown. `unread`: old addresses
 * the last scan couldn't fully read; what they hold isn't known, so they are never counted as items.
 */
export const migrationRowText = (legacyLeft: number | undefined, unread = 0): string => {
  const left =
    legacyLeft && legacyLeft > 0 ? `${legacyLeft} item${legacyLeft === 1 ? '' : 's'} still at your old address` : '';
  if (unread > 0)
    return left
      ? `${left}, and some couldn’t be checked. Scan again`
      : `couldn’t check ${unread === 1 ? 'an old address' : `${unread} old addresses`}. Scan again`;
  return left ? `${left}. Bring them in` : 'coins, tokens and ordinals from Yours or old addresses';
};
