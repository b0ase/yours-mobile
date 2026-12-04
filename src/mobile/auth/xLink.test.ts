import { describe, expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';
import { isXFrontLanding, postXLink, X_LINK_KEY_ID, X_LINK_PROTOCOL, xLinkStatement, XLinkError } from './xLink';
import { isReservedProtocol } from '../../services/reservedProtocols';
// The server's side: the wallet's text and signature must pass it.
const server = require('../../../site/lib/xFront.js');

const fields = {
  identityKey: '02' + 'ab'.repeat(32),
  xId: '1234567890',
  xUsername: 'Alice_X',
  timestamp: 1_800_000_000_000,
  flow: 'AAAAAAAAAAAAAAAAAAAAAA',
};

describe('Continue with X, wallet side', () => {
  test('statement text is byte-identical to the server’s', () => {
    expect(xLinkStatement(fields)).toBe(server.xLinkStatement(fields));
    const replaces = '03' + 'cd'.repeat(32);
    expect(xLinkStatement({ ...fields, replaces })).toBe(server.xLinkStatement({ ...fields, replaces }));
    expect(X_LINK_PROTOCOL).toEqual(server.X_LINK_PROTOCOL);
    expect(X_LINK_KEY_ID).toBe(server.X_LINK_KEY_ID);
  });

  test('the protocol is reserved: no site can make a wallet sign a link', () => {
    expect(isReservedProtocol(X_LINK_PROTOCOL)).toBe(true);
  });

  test('a posted link verifies on the server', async () => {
    const wallet = new ProtoWallet(PrivateKey.fromRandom());
    let sent: Record<string, unknown> = {};
    let init: RequestInit = {};
    const f = (async (_u: string, i: RequestInit) => {
      init = i;
      sent = JSON.parse(String(i.body));
      return Response.json({ ok: true, attestation: {}, redirect: 'https://site.test/#bwx_x=a', pair: null });
    }) as unknown as typeof fetch;
    const now = Date.now();
    const pending = { flow: 'B'.repeat(22), x: { id: '42', username: 'bob' } };
    await postXLink(wallet, pending, { now, f });
    expect(init.credentials).toBe('include');
    expect(sent.replace).toBeUndefined();
    const err = await server.verifyXLinkSignature(
      {
        identityKey: sent.identityKey,
        signature: sent.signature,
        xId: '42',
        xUsername: 'bob',
        timestamp: sent.timestamp,
        flow: pending.flow,
        replaces: '',
      },
      now,
    );
    expect(err).toBeNull();
  });

  test('a refusal carries the server’s code and the linked key', async () => {
    const wallet = new ProtoWallet(PrivateKey.fromRandom());
    const f = (async () =>
      Response.json(
        { code: 'X_LINKED_ELSEWHERE', error: 'linked elsewhere', linkedKey: '02' + '00'.repeat(32) },
        { status: 409 },
      )) as unknown as typeof fetch;
    const e = await postXLink(wallet, { flow: 'B'.repeat(22), x: { id: '42', username: 'bob' } }, { f }).catch(
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(XLinkError);
    expect((e as XLinkError).code).toBe('X_LINKED_ELSEWHERE');
    expect((e as XLinkError).linkedKey).toBe('02' + '00'.repeat(32));
  });

  test('landing detection', () => {
    expect(isXFrontLanding('?bwxx=1')).toBe(true);
    expect(isXFrontLanding('?bwxauth=abc')).toBe(false);
  });
});
