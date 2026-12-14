/**
 * Every path that sends a diagnostic off the device goes through the shared scrubber (utils/reportScrub.ts; owner,
 * 14 Dec 2026), and the person's own words are left as they typed them.
 */
import { describe, expect, test } from 'bun:test';
import { reportBody } from './reportSend';
import { enqueueReport, readOutbox } from './reportOutbox';
import { askBMessage, errorReportForB, errorReportText } from '../errors/errorReport';
import { reportFromWallet, setReportSink } from '../../services/reportSink';
import { redactMoveReason } from '../../services/moveFailureReport';
import { scrubSealText } from '../chat/sealReport';
import { vaultSignFailureText } from '../chat/vaultSign';

// Made-up values in the shapes the wallet's errors carry.
const TXID = '0123456789abcdef'.repeat(4);
const PUBKEY = '03' + '7e'.repeat(32);
const ADDRESS = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const MACHINE = `Broadcast failed for ${TXID} to ${ADDRESS} (alice@bwalletx.com, key ${PUBKEY}), 2,500 sats, keyID: 7`;
const LEAKS = [TXID, ADDRESS, 'alice@', PUBKEY, '2,500', 'keyID: 7'];
const CTX = { screen: '/m/claim/alice', version: '5.2.63', edition: 'bWalletX', channel: 'ios' };

const memStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};
const noLeaks = (s: string) => {
  for (const l of LEAKS) expect(s).not.toContain(l);
};

describe('Report to b (error card)', () => {
  test('the machine part is scrubbed, the screen is coarse; Copy (on this device) is unchanged', () => {
    const forB = errorReportForB(MACHINE, CTX);
    noLeaks(forB);
    expect(forB).toContain('Broadcast failed for');
    expect(forB).toContain('Screen: /m/claim/:id');
    expect(forB).toContain('Version: 5.2.63');
    expect(errorReportText(MACHINE, CTX)).toContain(ADDRESS);
  });

  test('the note the person typed is kept as written; recovery words in it are still hidden', () => {
    const note = `I was paying $bob 5000 sats at ${ADDRESS}`;
    const body = reportBody(errorReportForB(MACHINE, CTX), note);
    noLeaks(body.split('\nWhat happened: ')[0]);
    expect(body).toContain(`What happened: I was paying $bob`);
    expect(body).toContain(ADDRESS);
    const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
    expect(reportBody('x', `my words: ${words}`)).not.toContain('abandon ability');
  });
});

describe('Ask b bug report', () => {
  test('the error b is given is scrubbed', () => {
    const m = askBMessage(MACHINE, CTX);
    noLeaks(m);
    expect(m).toContain('Screen: /m/claim/:id');
  });
});

describe('report outbox', () => {
  test('a report queued by an older build is scrubbed whole when read', () => {
    const store = memStore();
    store.setItem(
      'bwallet.agent.reportOutbox',
      JSON.stringify([
        { id: 'old', account: 'A', text: MACHINE, at: 1, tries: 1, errors: 0, nextAt: 0, reason: 'offline' },
      ]),
    );
    const [item] = readOutbox(store, 2);
    noLeaks(item.text);
    expect(item.v).toBe(2);
  });

  test('a message the person typed to b is queued as written (only secrets hidden)', () => {
    const store = memStore();
    const typed = `my payment ${TXID} to ${ADDRESS} is stuck`;
    enqueueReport('A', typed, 'offline', store, 1);
    expect(readOutbox(store, 2)[0].text).toBe(typed.replace(TXID, '[key hidden]'));
  });

  test('wallet-core reports are scrubbed before the outbox has them', async () => {
    const got: string[] = [];
    setReportSink((_a, text) => void got.push(text));
    try {
      expect(await reportFromWallet('A', `backup failed: ${MACHINE}`)).toBe(true);
    } finally {
      setReportSink(undefined);
    }
    expect(got).toHaveLength(1);
    noLeaks(got[0]);
    expect(got[0]).toContain('backup failed');
  });
});

describe('move, seal and vault-sign failure reports', () => {
  test('all scrubbed', () => {
    noLeaks(redactMoveReason(MACHINE));
    noLeaks(scrubSealText(MACHINE));
    const v = vaultSignFailureText({ step: 'open', error: new Error(MACHINE), ticker: '$BCORP', docId: 'doc-1' });
    noLeaks(v);
    expect(v).toContain('Document: room BCORP doc-1');
  });
});
