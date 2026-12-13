import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  denyOffer,
  forgetSent,
  keyLabel,
  loadDenied,
  loadSent,
  MAX_DENIED,
  nameOfferNotice,
  offerId,
  offersToPrompt,
  rememberSent,
  SEND_NOTE,
  sentToYouLine,
  stillWaiting,
  waitingLine,
  type KV,
} from './nameOffers';
import { NOT_BWALLETX, NOT_TO_SELF, otherAccounts, plainNameError, sendTarget } from './nameSend';
import type { Handover } from './paymail';
import { storeBannedWord } from '../storeBuild';

const ME = '02' + 'a'.repeat(64);
const SENDER = '03' + 'b'.repeat(64);
const OTHER = '02' + 'c'.repeat(64);

const memKV = (): KV & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};
const offer = (alias: string, seq: number, to = ME, from = SENDER): Handover => ({
  alias,
  seq,
  to_key: to,
  from_key: from,
});

describe('which offers open a sheet', () => {
  test('a new offer to this wallet opens one', () => {
    expect(offersToPrompt([offer('b0asex', 3)], [], ME)).toEqual([offer('b0asex', 3)]);
  });
  test('a denied offer never opens again by itself', () => {
    const kv = memKV();
    denyOffer(ME, offer('b0asex', 3), kv);
    expect(offersToPrompt([offer('b0asex', 3)], loadDenied(ME, kv), ME)).toEqual([]);
  });
  test('sending the same name again later is a new offer, and it opens', () => {
    const kv = memKV();
    denyOffer(ME, offer('b0asex', 3), kv);
    expect(offersToPrompt([offer('b0asex', 4)], loadDenied(ME, kv), ME)).toEqual([offer('b0asex', 4)]);
  });
  test('offers made to another key are ignored; keys compare without case', () => {
    expect(offersToPrompt([offer('x', 1, OTHER)], [], ME)).toEqual([]);
    expect(offersToPrompt([offer('x', 1, ME.toUpperCase())], [], ME)).toHaveLength(1);
  });
  test('one sheet per name: the highest version wins if a list repeats a name', () => {
    expect(offersToPrompt([offer('a', 1), offer('a', 2), offer('b', 1)], [], ME)).toEqual([
      offer('a', 2),
      offer('b', 1),
    ]);
  });
  test('denials are per wallet key and capped', () => {
    const kv = memKV();
    denyOffer(ME, offer('a', 1), kv);
    expect(loadDenied(OTHER, kv)).toEqual([]);
    for (let i = 0; i < MAX_DENIED + 5; i++) denyOffer(ME, offer('n', i), kv);
    const d = loadDenied(ME, kv);
    expect(d).toHaveLength(MAX_DENIED);
    expect(d.at(-1)).toBe(offerId(offer('n', MAX_DENIED + 4)));
  });
  test('broken storage reads as nothing denied', () => {
    const kv = memKV();
    kv.setItem(`bwallet.names.denied.${ME}`, '{not json');
    expect(loadDenied(ME, kv)).toEqual([]);
    expect(loadDenied(ME, null)).toEqual([]);
  });
});

describe('names this wallet sent', () => {
  const sent = { alias: 'b0asex', to: OTHER, label: 'alice@bwalletx.com', seq: 5, at: 1 };
  test('remembered until cancelled', () => {
    const kv = memKV();
    rememberSent(ME, sent, kv);
    expect(loadSent(ME, kv)).toEqual({ b0asex: sent });
    forgetSent(ME, 'B0ASEX', kv);
    expect(loadSent(ME, kv)).toEqual({});
  });
  test('still waiting while the name is ours and their list holds this offer', () => {
    expect(stillWaiting(sent, ['b0asex', 'other'], [offer('b0asex', 5, OTHER, ME)], ME)).toBe(true);
  });
  test('done once the name has left this wallet (they accepted)', () => {
    expect(stillWaiting(sent, ['other'], [offer('b0asex', 5, OTHER, ME)], ME)).toBe(false);
  });
  test('done when their list no longer holds it (cancelled elsewhere, or a newer send)', () => {
    expect(stillWaiting(sent, ['b0asex'], [], ME)).toBe(false);
    expect(stillWaiting(sent, ['b0asex'], [offer('b0asex', 6, OTHER, ME)], ME)).toBe(false);
    expect(stillWaiting(sent, ['b0asex'], [offer('b0asex', 5, OTHER, SENDER)], ME)).toBe(false);
  });
  test("kept when their list couldn't be read", () => {
    expect(stillWaiting(sent, ['b0asex'], null, ME)).toBe(true);
  });
});

describe('how a wallet is shown', () => {
  const names = [
    { paymail: 'b0asex@bwalletx.com', kind: 'plain' as const, main: true },
    { paymail: 'rb@bwalletx.com', kind: 'plain' as const, main: false },
  ];
  test('its main paymail, not a bare key', () => {
    expect(keyLabel(SENDER, { names: names.slice(1).concat(names[0]) })).toBe('b0asex@bwalletx.com');
  });
  test('never the name on offer: the sender still holds it until accepted', () => {
    expect(keyLabel(SENDER, { names, except: 'b0asex' })).toBe('rb@bwalletx.com');
  });
  test('then this device’s account name, then a short key', () => {
    expect(keyLabel(SENDER, { names: [names[0]], except: 'b0asex', account: 'Savings' })).toBe('Savings');
    expect(keyLabel(SENDER, { names: null })).toBe('03bbbb…bbbb');
  });
  test('accounts chips: every account but the open one, keys lower-case', () => {
    const all = [
      { name: 'Main', addresses: { identityAddress: '1me' }, pubKeys: { identityPubKey: ME } },
      { name: '', addresses: { identityAddress: '1b' }, pubKeys: { identityPubKey: SENDER.toUpperCase() } },
      { name: 'No key', addresses: { identityAddress: '1c' } },
    ];
    expect(otherAccounts(all, '1me')).toEqual([{ name: '03bbbb…bbbb', key: SENDER }]);
  });
});

describe('send target', () => {
  const lookup = (names: unknown) => async (url: string) => {
    expect(url).toContain('/lookup?key=');
    return new Response(JSON.stringify({ names }), { status: 200 });
  };
  test('an identity key resolves to that wallet’s paymail for the confirm step', async () => {
    const t = await sendTarget(
      lookup([{ paymail: 'alice@bwalletx.com', kind: 'plain', main: true }]),
      OTHER.toUpperCase(),
      ME,
    );
    expect(t).toEqual({ key: OTHER, label: 'alice@bwalletx.com' });
  });
  test('one of your accounts with no name shows its account name', async () => {
    const t = await sendTarget(lookup([]), OTHER, ME, [{ name: 'Savings', key: OTHER }]);
    expect(t.label).toBe('Savings');
  });
  test('never to this same wallet', async () => {
    await expect(sendTarget(lookup([]), ME, ME)).rejects.toThrow(NOT_TO_SELF);
  });
  test('an outside paymail is refused: only a bWalletX wallet can sign to accept', async () => {
    // The same outside host shape as names.test.ts (SRV → host → capabilities → pki).
    const routes: Record<string, unknown> = {
      'https://dns.google.com/resolve?name=_bsvalias._tcp.handcash.io': {
        Answer: [{ type: 33, data: '10 100 443 cloud.handcash.io.' }],
      },
      'https://cloud.handcash.io/.well-known/bsvalias': {
        bsvalias: '1.0',
        capabilities: {
          pki: 'https://cloud.handcash.io/api/bsvalias/id/{alias}@{domain.tld}',
          paymentDestination: 'https://cloud.handcash.io/api/bsvalias/address/{alias}@{domain.tld}',
          '2a40af698840': 'https://cloud.handcash.io/api/bsvalias/p2p-payment-destination/{alias}@{domain.tld}',
        },
      },
      'https://cloud.handcash.io/api/bsvalias/id/': { pubkey: OTHER },
      'https://cloud.handcash.io/api/bsvalias/address/': { output: `76a914${'00'.repeat(20)}88ac` },
    };
    const pki = async (url: string) => {
      const hit = Object.keys(routes).find((k) => url.startsWith(k));
      return hit ? new Response(JSON.stringify(routes[hit]), { status: 200 }) : new Response('{}', { status: 404 });
    };
    await expect(sendTarget(pki, 'bob@handcash.io', ME)).rejects.toThrow(NOT_BWALLETX);
  });
});

describe('words a person reads', () => {
  test('server refusals come back in plain words', () => {
    expect(plainNameError(new Error('No handover of that name to you')).message).toContain('no longer on offer');
    expect(plainNameError(new Error('The name changed hands since the release')).message).toContain('has moved');
    expect(plainNameError(new Error('seq must go up')).message).not.toContain('seq');
    expect(plainNameError(new Error('HTTP 500')).message).toBe('HTTP 500');
  });
  test('the copy says send / accept / deny, never seq, binding, release or handover', () => {
    const shown = [
      SEND_NOTE,
      waitingLine('alice@bwalletx.com'),
      sentToYouLine('b0asex', 'rb@bwalletx.com'),
      nameOfferNotice({ alias: 'b0asex' }).title,
      nameOfferNotice({ alias: 'b0asex' }).body,
    ];
    for (const s of shown) expect(s).not.toMatch(/\bseq\b|binding|release|handover/i);
    expect(waitingLine('alice@bwalletx.com')).toBe('Sent to alice@bwalletx.com · waiting for them to accept');
    expect(sentToYouLine('b0asex', 'rb@bwalletx.com')).toBe('b0asex@bwalletx.com was sent to you by rb@bwalletx.com');
  });
  test('nothing in the new screens trips the store wording scan', () => {
    const files = [
      './nameOffers.ts',
      './nameSend.ts',
      './NameSheets.tsx',
      './NameSendSheet.tsx',
      './NameOffersHost.tsx',
      './nameSocial.ts',
      './useNameSignIn.ts',
      '../settings/NameHandover.tsx',
    ];
    for (const f of files) {
      const text = readFileSync(new URL(f, import.meta.url), 'utf8');
      const strings = [...text.matchAll(/'([^'\n]*)'|`([^`]*)`|>([^<>{}\n]+)</g)].map((m) => m[1] ?? m[2] ?? m[3]);
      for (const s of strings) expect({ f, s, hit: storeBannedWord(s) }).toEqual({ f, s, hit: null });
    }
  });
});
