import { describe, expect, test } from 'bun:test';
import { opensGetBsv, withoutGetBsv } from './getBsvLink';
import { toRouter } from '../url/publicUrl';

describe('Get BSV link (/wallet?get=bsv)', () => {
  test('opens the sheet only for get=bsv', () => {
    expect(opensGetBsv('?get=bsv')).toBe(true);
    expect(opensGetBsv('?get=bsv&ref=scamcity')).toBe(true);
    expect(opensGetBsv('')).toBe(false);
    expect(opensGetBsv('?get=BSV')).toBe(false);
    expect(opensGetBsv('?get=mnee')).toBe(false);
  });
  test('the address bar path reaches the Wallet with its query', () => {
    expect(toRouter('/wallet', '?get=bsv&ref=scamcity')).toBe('/bsv-wallet?get=bsv&ref=scamcity');
  });
  test('get and ref are dropped once open; other params stay', () => {
    expect(withoutGetBsv('?get=bsv&ref=scamcity')).toBe('');
    expect(withoutGetBsv('?get=bsv&reload=true')).toBe('?reload=true');
  });
});
