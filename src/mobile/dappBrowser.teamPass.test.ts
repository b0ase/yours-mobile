/**
 * Team passes from the in-app browser, a bApp frame and a paired phone link (handleSiteCall): refused before the Face ID
 * gate and the wallet unless the text is for the very site that asks; never over a pairing.
 */
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Utils } from '@bsv/sdk';
import { pairedOrigin } from '../services/originKey';
import { TEAM_PASS_PAIRED_REFUSAL, teamKeyID, teamWords, type TeamPass } from '../services/teamPass';

const gate: string[] = [];
const reached: string[] = [];
let handleSiteCall: typeof import('./dappBrowser').handleSiteCall;

beforeAll(async () => {
  const m = await import('./dappBrowser');
  handleSiteCall = m.handleSiteCall;
  m.__setSiteGateForTests(
    {
      check: async (_o: string, call: string) => {
        gate.push(call);
        return 'biometric' as const;
      },
      lastVerification: () => null as never,
    },
    () => 1000,
  );
  m.initDappBrowser(() => ({
    runtime: {
      sendMessage: async (msg: { action: string }) => {
        reached.push(msg.action);
        return { success: true, data: { signature: [1] } };
      },
    },
  }));
});
beforeEach(() => {
  gate.length = 0;
  reached.length = 0;
});

const SITE = 'https://editor.example.com';
const call = (from: string, o: Partial<TeamPass> = {}, paired = false) => {
  const at = Date.now();
  const t: TeamPass = {
    kind: 'pass',
    origin: SITE,
    app: 'Example Editor',
    team: `t${'0'.repeat(31)}`,
    browserKey: 'a'.repeat(64),
    from: at,
    until: at + 3_600_000,
    random: '1'.repeat(32),
    ...o,
  };
  return handleSiteCall(
    from,
    `${from}/`,
    'createSignature',
    {
      protocolID: [2, 'sign team work'],
      keyID: teamKeyID(t),
      counterparty: 'anyone',
      data: Utils.toArray(teamWords(t), 'utf8'),
    },
    paired,
  );
};

describe('team passes at the phone and frame door', () => {
  test('the site’s own goes on to the gate and the wallet', async () => {
    expect(await call(SITE)).toMatchObject({ success: true });
    expect([gate, reached]).toEqual([['createSignature'], ['createSignature']]);
  });
  test('another site’s is refused before either', async () => {
    expect(await call('https://evil.example')).toMatchObject({ success: false, code: 'ERR_PROTOCOL_REFUSED' });
    expect([gate, reached]).toEqual([[], []]);
  });
  test('a clock that is out says so', async () => {
    const r = await call(SITE, { from: Date.now() - 600_000 });
    expect(r).toMatchObject({ success: false, code: 'ERR_CLOCK' });
    expect(reached).toEqual([]);
  });
  test('over a pairing it is refused, whatever address it claims', async () => {
    const paired = pairedOrigin(SITE, 'A'.repeat(22));
    for (const origin of [SITE, paired])
      expect(await call(paired, { origin }, true)).toMatchObject({ success: false, error: TEAM_PASS_PAIRED_REFUSAL });
    expect([gate, reached]).toEqual([[], []]);
  });
});
