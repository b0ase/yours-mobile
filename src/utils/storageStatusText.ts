/**
 * Words for Settings › Storage (StorageStatus.tsx), owner 14 Dec 2026:
 *  - "Data lives only in this browser. Add a remote to protect it." showed while a remote backup was listed;
 *  - a backup that doesn't report its size showed "0 B / 1.0 GB".
 */

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, i);
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

/** A backup's used size: 0 or less means it didn't say (a real wallet backup is never empty). */
export const sizeReported = (usedBytes: number | undefined): boolean => typeof usedBytes === 'number' && usedBytes > 0;

/** The backup card's usage line: "12 MB / 1.0 GB", or "Size not reported". */
export const remoteUsageText = (usedBytes: number | undefined, capacityBytes: number | undefined): string =>
  sizeReported(usedBytes) ? `${formatBytes(usedBytes!)} / ${formatBytes(capacityBytes ?? 0)}` : 'Size not reported';

/** The active store's one line under its name. */
export function activeStoreNote(localIsActive: boolean, remoteHosts: string[]): string {
  if (!localIsActive) return 'All devices with your keys connect here';
  if (!remoteHosts.length) return 'Data lives only in this browser. Add a remote to protect it.';
  return `Kept on this device and backed up to ${remoteHosts.join(', ')}`;
}
