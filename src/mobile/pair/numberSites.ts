/**
 * Sites whose sign-in codes always need the two digits on their page typed here (docs/PAIRING-ORIGIN-PROOF.md, "The
 * number"). Checked against the address the relay saw, never against anything in the code: a listed site's code that
 * doesn't ask for the number is refused.
 *
 * Exact origins ("https://www.example.com"). Add one only once its page shows the number for every code it draws.
 * A link its page makes for the wallet's own device is refused too. Never the CLI's origin: a terminal shows its own
 * code.
 */
export const NUMBER_SITES: readonly string[] = [];

export const needsNumber = (verifiedOrigin: string, sites: readonly string[] = NUMBER_SITES): boolean => {
  try {
    return sites.includes(new URL(verifiedOrigin).origin);
  } catch {
    return true; // an address that can't be read is on nobody's good side
  }
};

/**
 * A pairing stored without a number for a site that is on the list now: it was made before the list had it, so nothing
 * said the page was in front of the person. It pairs again.
 */
export const mustPairAgain = (s: { origin: string; nm?: unknown }, sites: readonly string[] = NUMBER_SITES): boolean =>
  !s.nm && sites.length > 0 && needsNumber(s.origin, sites);
