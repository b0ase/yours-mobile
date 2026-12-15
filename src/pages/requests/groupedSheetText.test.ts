import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { basketGrantLine, counterpartyWords, grantEndDate, grantSummary, protocolGrantLine } from './groupedSheetText';

describe('grouped sign-in sheet words (b-Aware 944/945)', () => {
  test('a key grant names every use it covers, not just "use"', () => {
    expect(protocolGrantLine('chat messages')).toBe('Sign, encrypt and decrypt with your “chat messages” keys');
  });

  test('the counterparty is shown', () => {
    expect(counterpartyWords(undefined)).toBe('');
    expect(counterpartyWords('self')).toBe('');
    expect(counterpartyWords('anyone')).toBe(' with anyone');
    const k = '02' + 'ab'.repeat(32);
    expect(counterpartyWords(k)).toBe(` with key ${k.slice(0, 8)}…${k.slice(-6)}`);
  });

  test('a basket grant says it can remove, not just "see"', () => {
    expect(basketGrantLine('tickets')).toBe('See, add and remove items in “tickets”');
  });

  test('the summary gives the 90 days and never promises to ask again for what is listed', () => {
    const s = grantSummary('example.com', true, '15 Mar 2027');
    expect(s).toContain('Until 15 Mar 2027 (90 days)');
    expect(s).toContain('without asking again');
    expect(s).toContain('Settings › Permissions');
    expect(s).not.toMatch(/will ask you then/);
    expect(grantSummary('example.com', false, 'x')).toBe('Nothing is spent.');
  });

  test('the end date is 90 days on', () => {
    expect(grantEndDate(Date.UTC(2026, 11, 15, 12), 'en-GB')).toBe('15 Mar 2027');
  });

  test('the sheet uses these words and shows the list open', () => {
    const page = readFileSync(new URL('./GroupedPermissionRequest.tsx', import.meta.url), 'utf8');
    expect(page).toContain("protocolGrantLine(protocolLabel(p.protocolID) ?? 'unnamed', p.counterparty)");
    expect(page).toContain('basketGrantLine(basketDisplayName(b.basket))');
    expect(page).toContain('grantSummary(host, included.length > 0, grantEndDate())');
    expect(page).toContain('useState(true)');
    expect(page).not.toContain('will ask you then');
  });
});
