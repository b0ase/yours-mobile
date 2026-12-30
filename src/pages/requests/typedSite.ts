/** The person typed this very site: its address, with or without https:// and a last slash. Nothing near it counts. */
export const typedSite = (typed: string, site: string): boolean =>
  !!site &&
  typed
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .replace(/\/$/, '') === site.toLowerCase();
