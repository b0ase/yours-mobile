import type { Reader } from '../types';
import { STORE_BUILD } from '../../storeBuild';
import { documentsReader, sheetsReader } from './office';
import { privateReader } from './private';
import { publicReader } from './public';

/** Every app the bVaultX page knows. The store edition has no bSheetsX, so it has no spreadsheets here either. */
export const READERS: readonly Reader[] = [
  privateReader,
  publicReader,
  documentsReader,
  ...(STORE_BUILD ? [] : [sheetsReader]),
];
