/**
 * Owner rule, 19 Dec 2026: "A checkbox must never be hidden and unchecked."
 *
 * merchant.bvoucherx.com asked to connect with its "bwallet service link" key. The CONNECT card showed its tiles and
 * a "Connect without bwallet service link" button; the one line the site needed ("Sign as you for … a signature
 * anyone can check") started unticked further down the card, out of view. One tap granted nothing the site needed.
 *
 * Now every line that starts unticked is a face tick on every card kind: drawn at the top of the card with its own
 * box (BundleSheet askLines), so the user always sees what Allow leaves out.
 */
import { describe, expect, test } from 'bun:test';
import { approvalKindForSheet } from './approvalKind';
import { buildSheetModel, sheetAnswer, sheetView, type BundleRequest } from './permissionBundle';

const SITE = 'merchant.bvoucherx.com';
const req = (requestID: string, extra: Partial<BundleRequest>): BundleRequest => ({
  requestID,
  type: 'protocol',
  originator: SITE,
  ...extra,
});

const serviceLink = req('proto:merchant.bvoucherx.com:false:2,bwallet service link:anyone:signing', {
  protocolID: [2, 'bwallet service link'],
  counterparty: 'anyone',
  usageType: 'signing',
});

const sheets: BundleRequest[][] = [
  [serviceLink],
  [serviceLink, req('basket:x', { type: 'basket', basket: 'vouchers' } as Partial<BundleRequest>)],
  [req('proto:a', { protocolID: [1, 'bitcoin auth'], usageType: 'signing' })],
  [req('proto:b', { protocolID: [2, 'acme posts'], counterparty: 'self', usageType: 'signing' })],
  [serviceLink, req('proto:c', { protocolID: [2, 'acme posts'], counterparty: 'self', usageType: 'signing' })],
];

describe('a checkbox is never hidden and unchecked', () => {
  for (const items of sheets) {
    test(items.map((i) => i.requestID).join(' + '), () => {
      const model = buildSheetModel({ originator: SITE, items });
      const kind = approvalKindForSheet(model);
      const careful = kind === 'careful';
      const view = sheetView(model, careful, undefined, kind);
      for (const l of model.lines) {
        if (!l.checked) expect(view.faceTicks.has(l.requestID)).toBe(true);
        expect(view.hidden.has(l.requestID)).toBe(false);
      }
    });
  }

  test('the service-link line is on the face unticked; ticking it then Allow grants it', () => {
    const model = buildSheetModel({ originator: SITE, items: [serviceLink] });
    const kind = approvalKindForSheet(model);
    const view = sheetView(model, kind === 'careful', undefined, kind);
    const line = model.lines[0];
    expect(line.checked).toBe(false);
    expect(view.faceTicks.has(line.requestID)).toBe(true);
    // As drawn: unticked, Allow does not grant it; ticked, it does.
    expect(sheetAnswer(model, 'allow', {}, kind !== 'careful', view).decisions[line.requestID]).toBe(false);
    expect(
      sheetAnswer(model, 'allow', { [line.requestID]: true }, kind !== 'careful', view).decisions[line.requestID],
    ).toBe(true);
  });
});
