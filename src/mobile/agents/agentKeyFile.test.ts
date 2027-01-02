import { describe, expect, test } from 'bun:test';
import { decryptAgentKeyFile, encryptAgentKeyFile } from './agentKeyFile';

// Placeholder strings, not keys: the file format doesn't care what the secrets are.
const secrets = { payPk: 'pay-placeholder', ordPk: 'ord-placeholder', identityPk: 'id-placeholder' };

describe('agent key file', () => {
  test('round-trips with the passphrase, refuses the wrong one', async () => {
    const f = await encryptAgentKeyFile(
      { name: 'trader', identityAddress: '1Id' },
      secrets,
      'correct horse battery',
      100_000,
    );
    expect(f.format).toBe('bwalletx.agentkey/1');
    expect(JSON.stringify(f)).not.toContain('placeholder');
    expect(await decryptAgentKeyFile(f, 'correct horse battery')).toEqual(secrets);
    await expect(decryptAgentKeyFile(f, 'wrong passphrase!')).rejects.toThrow('Wrong passphrase');
  });

  test('a file whose own round count is out of range is refused before anything is worked out', async () => {
    const f = await encryptAgentKeyFile({ name: 'x', identityAddress: '1Id' }, secrets, 'correct horse battery', 1000);
    await expect(decryptAgentKeyFile(f, 'correct horse battery')).rejects.toThrow('Not a key file');
    for (const iter of [1e9, 1.5, '310000'])
      await expect(
        decryptAgentKeyFile({ ...f, enc: { ...f.enc, iter: iter as number } }, 'correct horse battery'),
      ).rejects.toThrow('Not a key file');
  });

  test('short passphrases are refused', async () => {
    await expect(encryptAgentKeyFile({ name: 'x', identityAddress: '1' }, secrets, 'short')).rejects.toThrow();
  });
});
