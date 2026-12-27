// Today's £ per BSV from the wallet's own price sources (never the company's server), to compare with an offer.
import { fetchExchangeRate } from '../../utils/exchangeRate';
import { latestUsdPerGbp, refreshFxRate } from '../../utils/displayCurrency';

/** Pence per BSV, or null when either price is unknown. Never throws. */
export async function marketPencePerBsv(): Promise<number | null> {
  const [usd] = await Promise.all([fetchExchangeRate('main').catch(() => 0), refreshFxRate().catch(() => undefined)]);
  const usdPerGbp = latestUsdPerGbp()?.rate ?? 0;
  return usd > 0 && usdPerGbp > 0 ? (usd / usdPerGbp) * 100 : null;
}
