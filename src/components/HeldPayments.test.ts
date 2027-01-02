import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { HeldPaymentsView } from './HeldPayments';
import {
  ELSEWHERE_LABEL,
  heldLineItems,
  NEVER_SEEN_NOTE,
  NOT_SENT_LABEL,
  NOT_SENT_NOTE,
  notSentLine,
  RESTORED_LABEL,
} from './heldPaymentLines';
import { unsentOutcomeText as outcomeText } from '../services/stuckSends';

const sats = (n: number) => `${n} sats`;
const view = (
  items: Parameters<typeof HeldPaymentsView>[0]['items'],
  o: Partial<Parameters<typeof HeldPaymentsView>[0]> = {},
) =>
  renderToStaticMarkup(
    createElement(HeldPaymentsView, { items, fmt: sats, onSend: () => undefined, onCancel: () => undefined, ...o }),
  );
const ADDR = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';

describe('held payments under the balance (task 54 review, rounds 2 and 3)', () => {
  const queued = {
    txid: 'a'.repeat(64),
    description: 'Rent',
    createdAt: 0,
    queuedHere: true,
    recipients: [{ to: ADDR, sats: 20_000 }],
    amountSats: 20_000,
  };
  test('one this device queued: its description, and the amount its own bytes pay; Send now and Cancel', () => {
    const html = view([queued]);
    expect(html).toContain('A payment was never sent from this device');
    expect(html).toContain('Rent · 20000 sats to 1BoatSLRHt…');
    expect(html).toContain('Send now');
    expect(html).toContain('Cancel');
    expect(html).toContain('won’t send it by itself');
  });
  test("one restored from a backup: labelled so, the backup's description never shown", () => {
    const html = view([{ ...queued, queuedHere: false, description: 'Totally your rent' }]);
    expect(html).toContain(`${RESTORED_LABEL} · 20000 sats`);
    expect(html).not.toContain('Totally your rent');
  });
  test('round 4 (4): no recipients or nothing paid out: Send now disabled', () => {
    for (const p of [
      { ...queued, recipients: [], amountSats: 0 },
      { ...queued, recipients: [{ to: ADDR, sats: 0 }], amountSats: 0 },
    ])
      expect(view([p])).toMatch(/<button[^>]*disabled=""[^>]*>Send now<\/button>/);
    expect(view([queued])).not.toMatch(/<button[^>]*disabled=""[^>]*>Send now<\/button>/);
  });
  test("round 6 (d): another device's payment never seen on the network: no Send now, Cancel only, and a note", () => {
    const html = view([{ ...queued, elsewhere: true, queuedHere: false, seenOnNetwork: false }]);
    expect(html).toContain(`${ELSEWHERE_LABEL} · 20000 sats`);
    expect(html).not.toContain('Send now');
    expect(html).toContain('Cancel');
    expect(html).toContain(NEVER_SEEN_NOTE);
    expect(ELSEWHERE_LABEL).toBe('From another device, not on the network'); // claims nothing was sent
  });
  test("round 5 (4): another device's dropped payment this device saw on the network: labelled so, with Send now and Cancel", () => {
    const html = view([
      { ...queued, elsewhere: true, seenOnNetwork: true, queuedHere: false, description: 'From the backup' },
    ]);
    expect(html).toContain(`${ELSEWHERE_LABEL} · 20000 sats`);
    expect(html).not.toContain('From the backup');
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Send now<\/button>/);
  });
  test("bytes that can't be read: amount unreadable and Send now disabled", () => {
    const html = view([{ ...queued, recipients: undefined, amountSats: undefined }]);
    expect(html).toContain('amount unreadable');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Send now<\/button>/);
  });
  test('amounts hidden with the balance; nothing at all when there is nothing held', () => {
    expect(view([queued], { hidden: true })).not.toContain('sats');
    expect(view([])).toBe('');
  });
  test("the confirmation sheet's lines are the decoded recipients and amounts", () => {
    expect(heldLineItems(queued, sats)).toEqual([{ address: ADDR, amount: '20000 sats', sats: 20_000 }]);
    expect(heldLineItems({ recipients: undefined }, sats)).toEqual([]);
  });
  test('outcomes in plain words', () => {
    expect(outcomeText({ ok: true, txid: queued.txid, result: 'network-may-have-it' })).toBe('Sent.');
    expect(outcomeText({ ok: true, txid: queued.txid, result: 'cancelled' })).toContain('money is spendable again');
    expect(outcomeText({ ok: false, txid: queued.txid, error: 'Payments are paused for now' })).toBe(
      'Payments are paused for now',
    );
  });
  test('Send now only opens the confirmation sheet; the send (confirmed) happens on its Confirm alone', () => {
    const src = readFileSync(new URL('./HeldPayments.tsx', import.meta.url), 'utf8');
    expect(src).toContain('onSend={(t) => setConfirming(items.find((p) => p.txid === t))}');
    expect(src.match(/act\([^)]*'send'/g)).toEqual(["act(p.txid, 'send'"]);
    expect(src).toContain("if (p) void once(() => act(p.txid, 'send', true));");
    expect(src).toContain('<SendConfirmation');
  });
  test('another device’s payment that didn’t go through: when, how much and to whom; nothing to press', () => {
    const p = { txid: 'c'.repeat(64), at: 0, made: Date.UTC(2026, 5, 15, 12), amountSats: 20_000, to: [ADDR] };
    const html = view([], { notSent: [p] });
    expect(html).toContain(NOT_SENT_LABEL);
    expect(html).toContain('2026');
    expect(html).toContain('· 20000 sats to 1BoatSLRHt…');
    expect(html).toContain(NOT_SENT_NOTE);
    expect(html).not.toContain('<button');
    expect(html).not.toContain('never sent from this device');
    expect(view([], { notSent: [p], hidden: true })).not.toContain('20000');
    expect(notSentLine({ ...p, to: [ADDR, ADDR] }, sats)).toContain('to 2 recipients');
    // To yourself, or a token: said as what it is, never "0 sats" or the satoshi that carries it.
    expect(notSentLine({ ...p, amountSats: 0, to: [] }, sats)).toEndWith(' · to yourself');
    expect(notSentLine({ ...p, amountSats: 1, to: ['a token or collectible'] }, sats)).toEndWith(
      ' · a token or collectible',
    );
    expect(notSentLine({ ...p, amountSats: 500, to: ['a contract'] }, sats)).toEndWith('500 sats to a contract');
    // Its bytes can't be read: no amount, never a guess.
    expect(notSentLine({ txid: p.txid, at: 0 }, sats)).toBe(NOT_SENT_LABEL);
  });
  test('shown on the phone card and the extension balance', () => {
    for (const f of ['../mobile/wallet/WalletCard.tsx', '../pages/BsvWallet.tsx'])
      expect(readFileSync(new URL(f, import.meta.url), 'utf8')).toContain('<HeldPayments');
  });
});
