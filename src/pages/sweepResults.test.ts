import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AddressScanStatus, SweepTxResult } from '../sweep/types';
import { theme } from '../theme';
import { SweepResults } from './SweepResults';

const swept: SweepTxResult = { type: 'bsv', label: 'BSV', txid: 'a'.repeat(64) };
const page = (results: SweepTxResult[], unread: AddressScanStatus[]) =>
  renderToStaticMarkup(
    createElement(SweepResults, { theme, results, unread, onDone: () => undefined, onScanAgain: () => undefined }),
  );

describe('the old-key sweep’s results page', () => {
  test('complete only when every address was read to the end', () => {
    const html = page([swept], []);
    expect(html).toContain('Migration Complete');
    expect(html).not.toContain('Scan again');
  });

  for (const status of ['partial', 'error'] as const)
    test(`everything found was swept, but an address is ${status}: partially complete, and it is named`, () => {
      const html = page([swept], [{ address: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT', label: 'Pay', status }]);
      expect(html).toContain('Partially complete');
      expect(html).not.toContain('Migration Complete');
      expect(html).not.toContain('successfully');
      expect(html).toContain('Couldn’t fully read: Pay (1BoatS…tpyT).');
      expect(html).toContain('Scan again');
    });

  test('a failed sweep is partial too', () => {
    expect(page([swept, { type: 'ordinals', label: 'NFTs', error: 'no' }], [])).toContain('Partially complete');
  });
});
