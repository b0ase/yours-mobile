/**
 * A site's createAction may end with a "send everything that's left" output, written as the toolbox's marker amount
 * (maxPossibleSatoshis, about 2.1e15 sats); the toolbox resolves it later. Two sheets showed that wrongly:
 *  - the payee list printed the marker as "2,099,999,999,999,999 sats" and added it into the list's total;
 *  - the BRC-177 prefunding sheet's amount leaves that output out (index.client.mjs brc177PreflightSatoshis), so it
 *    showed less than the spend.
 * Now the payee reads "everything left" and the prefunding sheet says "up to your whole balance". The final spend
 * sheet keeps its number: that is the toolbox's netSpent, which already includes the resolved output.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { normalizeOriginator } from '@1sat/wallet';
import { PayeeRow } from './PayeeRow';
import { payeeRows } from './payeeRows';
import {
  buildSheetModel,
  prefundsSendAll,
  UP_TO_WHOLE_BALANCE,
  type BundleRequest,
} from '../../services/permissionBundle';
import {
  describeLockingScript,
  guardSpendRecipients,
  isSendAll,
  MAX_POSSIBLE_SATOSHIS,
  recipientAmountText,
  recipientsForSheet,
  recipientsTotalText,
  spendApprovalMatches,
} from '../../services/spendRecipients';

const script = (byte: string) => `76a914${byte.repeat(20)}88ac`;
const MERCHANT = script('11');
const CHANGE = script('33');
const MERCHANT_ADDR = describeLockingScript(MERCHANT);
const CHANGE_ADDR = describeLockingScript(CHANGE);
const RAW = MAX_POSSIBLE_SATOSHIS.toLocaleString();

describe('the marker amount', () => {
  test("is the toolbox's maxPossibleSatoshis", () => {
    const toolbox = readFileSync(
      resolve(import.meta.dir, '../../../node_modules/@bsv/wallet-toolbox-client/out/index.client.mjs'),
      'utf8',
    );
    const m = /const maxPossibleSatoshis = (0x[0-9a-f]+);/.exec(toolbox);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBe(MAX_POSSIBLE_SATOSHIS);
    expect(MAX_POSSIBLE_SATOSHIS).toBe(2_099_999_999_999_999);
  });

  test('reads "everything left"; any other amount reads as sats', () => {
    expect(isSendAll(MAX_POSSIBLE_SATOSHIS)).toBe(true);
    expect(isSendAll(MAX_POSSIBLE_SATOSHIS - 1)).toBe(false);
    expect(recipientAmountText(MAX_POSSIBLE_SATOSHIS)).toBe('everything left');
    expect(recipientAmountText(250_000)).toBe('250,000 sats');
    expect(recipientAmountText(250_000, String)).toBe('250000 sats');
  });

  test('is never added into a total', () => {
    expect(recipientsTotalText([{ satoshis: 700 }, { satoshis: 300 }])).toBe('1,000 sats');
    expect(recipientsTotalText([{ satoshis: 700 }, { satoshis: MAX_POSSIBLE_SATOSHIS }])).toBe(
      '700 sats plus everything left',
    );
    expect(recipientsTotalText([{ satoshis: MAX_POSSIBLE_SATOSHIS }])).toBe('everything left');
    expect(recipientsTotalText([])).toBe('0 sats');
  });
});

const drawn = (recipients: { to: string; satoshis: number }[] | undefined) =>
  payeeRows({ requestID: 'p', type: 'spending', originator: 'x', recipients } as BundleRequest)
    .map((payee) => renderToStaticMarkup(h(PayeeRow, { payee })).replace(/<[^>]+>/g, ''))
    .join('\n');

describe('payee list', () => {
  test('a send-all output reads "everything left", never the raw marker', () => {
    const html = drawn([
      { to: MERCHANT_ADDR, satoshis: 700 },
      { to: CHANGE_ADDR, satoshis: MAX_POSSIBLE_SATOSHIS },
    ]);
    expect(html).toContain(`Everything left to ${CHANGE_ADDR}`);
    expect(html).toContain(`700 sats to ${MERCHANT_ADDR}`);
    expect(html).not.toContain(RAW);
    expect(html).not.toContain(String(MAX_POSSIBLE_SATOSHIS));
  });

  test('a long list with a send-all output: it leads, and every other payee has a row', () => {
    const dust = Array.from({ length: 12 }, (_, i) => ({
      to: describeLockingScript(script((i + 64).toString(16))),
      satoshis: 1,
    }));
    const html = drawn([...dust, { to: CHANGE_ADDR, satoshis: MAX_POSSIBLE_SATOSHIS }]);
    expect(html.split('\n')).toHaveLength(13);
    expect(html.split('\n')[0]).toBe(`Everything left to ${CHANGE_ADDR}`);
    expect(html).not.toContain(RAW);
  });

  test('a second payment line names a send-all payee in words too', () => {
    const model = buildSheetModel({
      originator: 'shop.example',
      items: [
        { requestID: 'p1', type: 'spending', originator: 'shop.example', spending: { satoshis: 10 } },
        {
          requestID: 'p2',
          type: 'spending',
          originator: 'shop.example',
          spending: { satoshis: 5_710, lineItems: [{ type: 'output', description: 'x', satoshis: 5_000 }] },
          recipients: [
            { to: MERCHANT_ADDR, satoshis: 700 },
            { to: CHANGE_ADDR, satoshis: MAX_POSSIBLE_SATOSHIS },
          ],
        },
      ] as BundleRequest[],
    });
    const also = model.lines.find((l) => l.requestID === 'p2')!;
    expect(also.detail).toContain(`to ${CHANGE_ADDR}: everything left`);
    expect(also.detail).not.toContain(String(MAX_POSSIBLE_SATOSHIS));
    // A spend with line items: its number is the toolbox's netSpent, which already includes the resolved output.
    expect(also.text).toBe('Also pay 5,710 sats');
  });
});

/** The request the toolbox raises for a BRC-177 prefunding: no line items, the outputs' sum without the marker. */
const prefunding = (recipients: { to: string; satoshis: number }[], satoshis: number): BundleRequest =>
  ({
    requestID: 'pre-1',
    type: 'spending',
    originator: 'nosend.example',
    spending: { satoshis },
    reason: 'BRC-177 protected action prefunding',
    recipients,
    recipientsHash: 'h',
  }) as unknown as BundleRequest;

describe('BRC-177 prefunding sheet', () => {
  const sendAll = [
    { to: MERCHANT_ADDR, satoshis: 700 },
    { to: CHANGE_ADDR, satoshis: MAX_POSSIBLE_SATOSHIS },
  ];

  test('with a send-all output: "up to your whole balance", not the understated number', () => {
    const r = prefunding(sendAll, 700);
    expect(prefundsSendAll(r)).toBe(true);
    const model = buildSheetModel({ originator: 'nosend.example', items: [r] });
    expect(model.payment?.everythingLeft).toBe(true);
    expect(model.payment?.detail).toContain('700 sats plus everything left');
    expect(UP_TO_WHOLE_BALANCE).toBe('up to your whole balance');
  });

  test('without a send-all output, or with line items: the number stands', () => {
    const fixed = prefunding([{ to: MERCHANT_ADDR, satoshis: 700 }], 700);
    expect(prefundsSendAll(fixed)).toBe(false);
    expect(buildSheetModel({ originator: 'nosend.example', items: [fixed] }).payment?.everythingLeft).toBeUndefined();
    const full = {
      ...prefunding(sendAll, 5_710),
      spending: { satoshis: 5_710, lineItems: [{ type: 'output', description: 'x', satoshis: 5_000 }] },
    } as BundleRequest;
    expect(prefundsSendAll(full)).toBe(false);
    const model = buildSheetModel({ originator: 'nosend.example', items: [full] });
    expect(model.payment?.everythingLeft).toBeUndefined();
    expect(model.payment?.satoshis).toBe(5_710);
  });

  test('a live-added prefunding line says it too', () => {
    const model = buildSheetModel({
      originator: 'nosend.example',
      items: [
        { requestID: 'p1', type: 'spending', originator: 'nosend.example', spending: { satoshis: 10 } },
        { ...prefunding(sendAll, 700), addedLive: true } as BundleRequest,
      ] as BundleRequest[],
    });
    expect(model.lines.find((l) => l.requestID === 'pre-1')?.text).toBe('New: pay up to your whole balance');
  });

  test('the sheet draws the words for both its headline and its button', () => {
    const sheet = readFileSync(resolve(import.meta.dir, 'BundleSheet.tsx'), 'utf8');
    expect(sheet).toContain("? { main: 'Everything left', sub: UP_TO_WHOLE_BALANCE }");
    expect(sheet).toMatch(/const payLabel = model\.payment\?\.everythingLeft\s+\? UP_TO_WHOLE_BALANCE/);
  });

  test('end to end: the prefunding bound to a send-all action is flagged, and Allow still checks its list', async () => {
    const raised: BundleRequest[] = [];
    const answers = new Map<string, (ok: boolean) => void>();
    const raise = (req: BundleRequest) =>
      new Promise<boolean>((done) => {
        answers.set(req.requestID, done);
        raised.push(req);
      });
    const manager = {
      createAction: async (args: { outputs: { lockingScript: string; satoshis: number }[] }, originator?: string) => {
        await new Promise((r) => setTimeout(r, 1));
        const site = new URL(`https://${originator}`).hostname;
        // index.client.mjs brc177PreflightSatoshis: the marker output is skipped.
        const sats = Math.max(
          1,
          args.outputs.reduce((s, o) => s + (o.satoshis === MAX_POSSIBLE_SATOSHIS ? 0 : o.satoshis), 0),
        );
        const pre = {
          requestID: `spend:${site}:request:1`,
          type: 'spending',
          originator: site,
          spending: { satoshis: sats },
          reason: 'BRC-177 protected action prefunding',
        } as BundleRequest;
        if (!(await raise(pre))) throw new Error('Permission denied.');
        return {};
      },
    };
    const wallet = guardSpendRecipients(manager, { adminOriginator: 'admin', normalize: normalizeOriginator });
    const action = wallet.createAction(
      {
        outputs: [
          { lockingScript: MERCHANT, satoshis: 700 },
          { lockingScript: CHANGE, satoshis: MAX_POSSIBLE_SATOSHIS },
        ],
        labels: ['p nosend expiry 1'],
      } as never,
      'nosend.example',
    );
    await new Promise((r) => setTimeout(r, 15));
    const pre = raised[0];
    expect(pre.spending?.satoshis).toBe(700);
    const shown = recipientsForSheet(normalizeOriginator(pre.originator), pre);
    expect(shown && 'recipients' in shown).toBe(true);
    if (shown && 'recipients' in shown) {
      pre.recipients = shown.recipients;
      pre.recipientsHash = shown.hash;
    }
    expect(spendApprovalMatches(pre)).toBe(true);
    const model = buildSheetModel({ originator: pre.originator, items: [pre] });
    expect(model.payment?.everythingLeft).toBe(true);
    const html = drawn(model.payment?.recipients);
    expect(html).toContain(`Everything left to ${CHANGE_ADDR}`);
    expect(html).not.toContain(RAW);
    answers.get(pre.requestID)?.(true);
    await action;
  });
});
