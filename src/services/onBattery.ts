/**
 * Is this a phone running on its battery? Android's WebView says so without any permission; an iPhone's doesn't say at
 * all, and a computer isn't asked. Not known counts as "no".
 */
type Power = { charging?: boolean };
export async function phoneOnBattery(nav: unknown = globalThis.navigator): Promise<boolean> {
  const n = nav as { userAgent?: string; getBattery?: () => Promise<Power> } | undefined;
  if (!/Android/i.test(n?.userAgent ?? '') || typeof n?.getBattery !== 'function') return false;
  return n
    .getBattery()
    .then((b) => b.charging === false)
    .catch(() => false);
}
