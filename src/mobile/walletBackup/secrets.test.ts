import { expect, test } from 'bun:test';
import { looksLikeKeys } from './secrets';

/** Made up: 64 hex characters, as a private key and a transaction id both are. */
const HEX = '0123456789abcdef'.repeat(4);

test('a key typed as plain hex stays on the device when the words beside it say so', () => {
  for (const s of [
    `my private key ${HEX}`,
    `Key: ${HEX.toUpperCase()}`,
    `seed\n${HEX}`,
    `wif=${HEX}`,
    `${HEX} is the key to the old wallet`,
    `sent ${HEX}, and much later on, in the same long note, privkey ${HEX}`,
  ])
    expect([s, looksLikeKeys({ notes: s })]).toEqual([s, true]);
});

test('a transaction id, a public key and what the wallet wrote itself are saved', () => {
  for (const s of [
    HEX,
    `paid in ${HEX}`,
    `https://whatsonchain.com/tx/${HEX}`,
    `public key ${HEX}`,
    `key 02${HEX}`,
    `my key is at the office. ${'He paid me for the garden work. '.repeat(2)}${HEX}`,
    `monkey ${HEX}`,
    JSON.stringify({ key: HEX }),
    JSON.stringify({ body: JSON.stringify({ key: HEX }) }),
  ])
    expect([s, looksLikeKeys({ notes: s })]).toEqual([s, false]);
});
