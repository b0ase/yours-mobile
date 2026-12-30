import { wocTxUrl } from '../mint/mint';
import { STORE_BUILD } from '../storeBuild';
import type { MintedItem } from './types';

/**
 * Where a document or a spreadsheet opens: its app, at that save. The link carries the public transaction id and nothing else:
 * never a name, a key or an account. A published edition opens its public record.
 */
export function appLink(item: MintedItem): { name: string; url: string } | null {
  if (!/^[0-9a-f]{64}$/.test(item.txid)) return null;
  if (!STORE_BUILD && item.source === 'sheets')
    return { name: 'bSheetsX', url: `https://bsheetsx.com/app#open=${item.txid}` };
  if (item.source !== 'documents') return null;
  if (item.ref?.edition) return { name: 'its record on chain', url: wocTxUrl(item.txid) };
  return { name: 'bWriterX', url: `https://app.bwriterx.com/#open=${item.txid}` };
}
