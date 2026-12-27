/**
 * b-Aware 6 Nov 2026, 0xrard #2: the payment sheet listed 12 outputs and then "and N more outputs". The site picks
 * the output order, so 12 dust outputs pushed the real payee off the sheet. Every paying output is shown, largest
 * first.
 */
import { describe, expect, test } from 'bun:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Utils } from '@bsv/sdk';
import { PayeeRow } from './PayeeRow';
import { payeeRows } from './payeeRows';
import { buildSheetModel, type BundleRequest } from '../../services/permissionBundle';

const addr = (byte: string) => Utils.toBase58Check(Utils.toArray(byte.repeat(20), 'hex'), [0]);
const DUST = Array.from({ length: 12 }, (_, i) => ({ to: addr((i + 16).toString(16)), satoshis: 1 }));
type To = { to: string; satoshis: number }[];
const drawn = (recipients: To | undefined, satoshis = 5) =>
  payeeRows({ requestID: 'p', type: 'spending', originator: 'x', spending: { satoshis }, recipients } as BundleRequest)
    .map((payee) => renderToStaticMarkup(h(PayeeRow, { payee })).replace(/<[^>]+>/g, ''))
    .join('\n');
const REAL = { to: addr('ee'), satoshis: 250_000 };

describe('0xrard #2: no paying output is hidden', () => {
  test('13 outputs, the 13th the real payee: it is on the sheet, first', () => {
    const rows = drawn([...DUST, REAL]).split('\n');
    expect(rows[0]).toBe(`250,000 sats to ${REAL.to}`);
    for (const d of DUST) expect(rows).toContain(`1 sats to ${d.to}`);
    expect(rows).toHaveLength(13);
  });

  test('outputs that read alike without being an address each keep their own row', () => {
    for (const to of ['a custom script', 'data (OP_RETURN)', `${REAL.to} (token or ordinal)`]) {
      const rows = drawn([
        { to, satoshis: 700 },
        { to, satoshis: 300 },
      ]).split('\n');
      expect(rows).toHaveLength(2);
      expect(rows[0]).toContain('700 sats');
      expect(rows[1]).toContain('300 sats');
    }
  });

  test('two rows that would read the same are numbered, in the order they are drawn; one alone is not', () => {
    const script = 'a custom script';
    expect(
      drawn([{ to: script, satoshis: 100 }, REAL, { to: script, satoshis: 100 }, { to: script, satoshis: 900 }]),
    ).toBe(
      [
        `250,000 sats to ${REAL.to}`,
        '900 sats to custom script 1',
        '100 sats to custom script 2',
        '100 sats to custom script 3',
      ].join('\n'),
    );
    expect(drawn([REAL, { to: script, satoshis: 100 }])).toContain('100 sats to a custom script');
    const token = `${REAL.to} (token or ordinal)`;
    const rows = drawn([
      { to: token, satoshis: 1 },
      { to: token, satoshis: 1 },
    ]);
    expect(rows).toBe(`1 sats to ${token}, 1 of 2\n1 sats to ${token}, 2 of 2`);
  });

  test('outputs to the same address are one row with their sum, and say so', () => {
    const split = Array.from({ length: 40 }, () => ({ to: REAL.to, satoshis: 1000 }));
    expect(drawn([...split, DUST[0]]).split('\n')).toEqual([
      `40,000 sats to ${REAL.to} (40 outputs)`,
      `1 sats to ${DUST[0].to}`,
    ]);
  });

  test('a second payment on the same sheet names its payees too', () => {
    const model = buildSheetModel({
      originator: 'shop.example',
      items: [
        { requestID: 'p1', type: 'spending', originator: 'shop.example', spending: { satoshis: 10 } },
        {
          requestID: 'p2',
          type: 'spending',
          originator: 'shop.example',
          spending: { satoshis: 250_012 },
          recipients: [...DUST, REAL],
        },
      ] as BundleRequest[],
    });
    const also = model.lines.find((l) => l.requestID === 'p2')!;
    expect(also.detail).toContain(`to ${REAL.to}: 250000 sats`);
    expect(also.detail.indexOf(REAL.to)).toBeLessThan(also.detail.indexOf(DUST[0].to));
  });

  test('no outputs: only the network fee; a list the wallet does not have is said, not left out', () => {
    expect(drawn([])).toContain('only the network fee');
    expect(drawn(undefined)).toContain('tell who this pays');
    expect(drawn(undefined, 0)).toBe('');
  });
});
