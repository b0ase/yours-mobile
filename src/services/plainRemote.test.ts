import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PLAIN_REMOTE_REFUSAL, addRemoteRefusal, isPlainRemote } from './ourServer';

describe('a storage server without encryption', () => {
  test('is refused until the person was warned and chose it', () => {
    for (const url of ['http://backup.example', 'HTTP://192.168.1.4:8100/storage', 'http://localhost.evil.example']) {
      expect(isPlainRemote(url)).toBe(true);
      expect(addRemoteRefusal(url)).toBe(PLAIN_REMOTE_REFUSAL);
      expect(addRemoteRefusal(url, true)).toBeUndefined();
      for (const no of [undefined, false, null, 'false', 1])
        expect(addRemoteRefusal(url, no)).toBe(PLAIN_REMOTE_REFUSAL);
    }
  });
  test('https, and a server on this computer, are added as before', () => {
    for (const url of [
      'https://wallet.1sat.app',
      'http://localhost:8100',
      'http://127.0.0.1:3000',
      'http://[::1]:3000',
    ])
      expect(addRemoteRefusal(url)).toBeUndefined();
  });
  test('the picker warns before it contacts the server, and the background gets the choice', () => {
    const picker = readFileSync('src/components/ProviderPicker.tsx', 'utf8');
    expect(picker.indexOf('plainWarned !== url')).toBeGreaterThan(0);
    expect(picker.indexOf('plainWarned !== url')).toBeLessThan(picker.indexOf('await checkLiveness(url)'));
    // The page's own answer, passed on as it came: nothing in between turns it into a yes.
    const bg = readFileSync('src/background.ts', 'utf8');
    expect(bg).toContain('processStorageAddRemote(message.url, message.plainOk, sendResponse);');
    expect(bg).toMatch(
      /processStorageAddRemote = async \(url: string, plainOk: unknown,[^{]*\{\s*(\/\/[^\n]*\s*)*const refused = addRemoteRefusal\(url, plainOk\);\s*if \(refused\) \{/,
    );
  });
});
