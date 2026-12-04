/**
 * "Get BSV" link (Scam City's walk-up BSV ATMs, 30 Nov 2026): web.bwalletx.com/wallet?get=bsv opens the Wallet with
 * the Get BSV sheet up, after unlock or create (url/UrlSync.tsx). The sheet is the same one the Wallet's own button
 * opens; nothing is bought or filled in. A `ref` (e.g. ref=scamcity) is accepted and dropped: nothing is recorded.
 */
export const opensGetBsv = (search: string): boolean => new URLSearchParams(search).get('get') === 'bsv';

/** The query left once the sheet is open, so a refresh or Back does not open it again. */
export const withoutGetBsv = (search: string): string => {
  const q = new URLSearchParams(search);
  q.delete('get');
  q.delete('ref');
  const rest = q.toString();
  return rest ? `?${rest}` : '';
};
