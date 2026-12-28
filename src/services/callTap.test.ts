/** Each page script says with every call whether it followed a tap, and says nothing when it can't tell. */
import { beforeAll, describe, expect, test } from 'bun:test';
import { cwiMessage } from './cwiForward';

type Msg = { action: string; tap?: boolean };
const sent: Msg[] = [];
let call: typeof import('../mobile/dappBrowser').handleSiteCall;
let request: typeof import('../mobile/dappBrowser').answerBrowserRequest;
beforeAll(async () => {
  const m = (await import('../mobile/dappBrowser?callTap' as string)) as typeof import('../mobile/dappBrowser');
  m.__setSiteGateForTests({ check: async () => null, lastVerification: () => null } as never);
  m.initDappBrowser(() => ({
    runtime: { sendMessage: (msg: Msg) => (sent.push(msg), Promise.resolve({ success: true, data: {} })) },
  }));
  call = m.handleSiteCall;
  request = m.answerBrowserRequest;
});

describe('the extension', () => {
  const nav = (isActive?: boolean) => (isActive === undefined ? {} : { userActivation: { isActive } }) as Navigator;
  test('passes on what the browser says, true or false', () => {
    expect(cwiMessage('encrypt', {}, 'a.example', nav(true))).toMatchObject({ action: 'encrypt', tap: true });
    expect(cwiMessage('encrypt', {}, 'a.example', nav(false))).toMatchObject({ tap: false });
  });
  test('a browser that cannot say is not answered for', () => {
    expect('tap' in cwiMessage('encrypt', {}, 'a.example', nav())).toBe(false);
  });
});

describe('the phone', () => {
  const ORIGIN = 'https://shop.example';
  test('its browser passes on what the page said', async () => {
    for (const tap of [true, false]) {
      sent.length = 0;
      await request({
        origin: ORIGIN,
        url: `${ORIGIN}/`,
        payload: JSON.stringify({ type: 'getVersion', tap }),
      } as never);
      expect(sent[0]).toMatchObject({ action: 'getVersion', tap });
    }
  });
  test('an app inside the wallet, or a paired site, says nothing: unknown', async () => {
    sent.length = 0;
    await call(ORIGIN, `${ORIGIN}/`, 'getVersion', {});
    expect('tap' in sent[0]).toBe(false);
  });
});
