import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { BSV21 } from '@1sat/templates';
import { KeyDeriver, P2PKH, PrivateKey, Script, Transaction } from '@bsv/sdk';
import { iconOverrideScript, clearOverrideCache, overrideIssuerKey, resolveIconOverride } from '../tokens/iconOverride';
import { iconSigningPrivateKey, issuerSigningPrivateKey } from '../../testing/childKeys';
import { bindingTxids } from './bindingLookup';
import { ISSUER_PROTOCOL, issueMapScript, scriptSha256, signIssueWithKey } from './issuer';
import { clearIssuerCache, issuerLabel, registerIssuer, REGISTRY, verifyIssuer, WOC_TX_HEX } from './issuerVerify';
import { BINDING_KEY_ID, tokenBindingScript } from './tokenBinding';

// The wallet says "Issued by" only for a token whose id the issuer signed. Every request is stubbed.

const issuer = PrivateKey.fromRandom();
const identityKey = issuer.toPublicKey().toString();
const address = issuer.toPublicKey().toAddress();
const tokenHex = BSV21.deployMint('TWIN', 1_000n, 0, `${'cd'.repeat(32)}_0`)
  .lock(new P2PKH().lock(address))
  .toHex();
const statement = signIssueWithKey(
  issueMapScript({ kind: 'bsv21', ticker: 'TWIN', scriptSha256: scriptSha256(tokenHex), identityKey }),
  issuerSigningPrivateKey(issuer),
);

function txOf(coin: string, outputs: Script[]) {
  const tx = new Transaction();
  tx.addInput({
    sourceTXID: coin.repeat(32),
    sourceOutputIndex: 0,
    unlockingScript: new Script(),
    sequence: 0xffffffff,
  });
  for (const lockingScript of outputs) tx.addOutput({ lockingScript, satoshis: 0 });
  return Transaction.fromHex(tx.toHex());
}
const mintTx = (coin: string) => txOf(coin, [Script.fromHex(tokenHex), statement]);

const real = mintTx('11');
const copy = mintTx('22');
const realId = `${real.id('hex')}_0`;
const copyId = `${copy.id('hex')}_0`;
const binding = txOf('33', [
  signIssueWithKey(
    tokenBindingScript({ tokenId: realId, identityKey }),
    new KeyDeriver(issuer).derivePrivateKey(ISSUER_PROTOCOL, BINDING_KEY_ID, 'anyone'),
  ),
]);
const bindingTxid = binding.id('hex');
const icon = `${'ee'.repeat(32)}_0`;
const iconTx = (tokenId: string) =>
  txOf('44', [
    signIssueWithKey(
      iconOverrideScript({ tokenId, icon, ts: 1_700_000_000, identityKey }),
      iconSigningPrivateKey(issuer),
    ),
  ]);

type Row = Record<string, unknown>;
/** `rows`: the registry's answer per token id. A number is an HTTP status; a missing id is 404. */
function net(rows: Record<string, Row | number>, opts: { txs?: Record<string, string> } = {}) {
  const txs: Record<string, string> = {
    ...Object.fromEntries([real, copy, binding].map((t) => [t.id('hex'), t.toHex()])),
    ...opts.txs,
  };
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    for (const [id, hex] of Object.entries(txs)) if (url === WOC_TX_HEX(id)) return new Response(hex);
    for (const [id, row] of Object.entries(rows))
      if (url === `${REGISTRY}/${id}`)
        return typeof row === 'number' ? new Response('', { status: row }) : Response.json({ issuer: row });
    return new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const row = (extra: Row = {}) => ({ handle: 'twin', identity_key: identityKey, verified: true, ...extra });

// Each test gets its own empty storage: other test files leave a localStorage behind, and a cached answer for the
// same token id would otherwise carry from one test into the next.
let store = new Map<string, string>();
const outside = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
afterAll(() => {
  if (outside) Object.defineProperty(globalThis, 'localStorage', outside);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

beforeEach(() => {
  store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  });
  clearIssuerCache();
  clearOverrideCache();
});

describe('verifyIssuer needs the token-id binding', () => {
  test('a bound token shows its issuer', async () => {
    const i = await verifyIssuer(realId, net({ [realId]: row({ binding: { txid: bindingTxid } }) }).f);
    expect(i.status).toBe('verified');
    expect(i.identityKey).toBe(identityKey);
    expect(issuerLabel(i)).toEqual({ text: 'Issued by $twin', verified: true });
  });

  test('a lookalike with a copied statement shows Unverified, even pointed at the real binding', async () => {
    const i = await verifyIssuer(copyId, net({ [copyId]: row({ binding_txid: bindingTxid }) }).f);
    expect(i.status).toBe('unverified');
    expect(i.reason).toBe('issuer statement is for another token');
    expect(i.identityKey).toBeUndefined();
    expect(i.handle).toBeUndefined();
    expect(i.claimedKey).toBe(identityKey);
    expect(issuerLabel(i)).toEqual({ text: 'Unverified issuer', verified: false });
  });

  test('no binding, or no registry row at all: Unverified, whatever the registry claims', async () => {
    for (const rows of [{ [realId]: row({ binding: null, issued_by: '$twin' }) }, {}] as Record<string, Row>[]) {
      clearIssuerCache();
      store.clear();
      const i = await verifyIssuer(realId, net(rows).f);
      expect(issuerLabel(i)).toEqual({ text: 'Unverified issuer', verified: false });
    }
  });

  test('a failed lookup is unknown, not a verdict', async () => {
    expect((await verifyIssuer(realId, net({ [realId]: 503 }).f)).status).toBe('unknown');
    clearIssuerCache();
    // The pointer answers with some other transaction.
    const lying = net({ [realId]: row({ binding: bindingTxid }) }, { txs: { [bindingTxid]: copy.toHex() } });
    expect((await verifyIssuer(realId, lying.f)).status).toBe('unknown');
  });

  test('an answer cached before the binding was required is not read', async () => {
    const old = { tokenId: copyId, status: 'verified', identityKey, at: Date.now() };
    store.set(`bwallet.issuer.v1.${copyId}`, JSON.stringify(old));
    expect((await verifyIssuer(copyId, net({}).f)).status).toBe('unverified');
  });

  test('registering a binding sends its txid and drops the old Unverified answer', async () => {
    expect((await verifyIssuer(realId, net({}).f)).status).toBe('unverified');
    let body = '';
    const post = (async (_: string, init: RequestInit) => {
      body = String(init.body);
      return new Response('{}');
    }) as unknown as typeof fetch;
    expect(await registerIssuer(realId, { bindingTxid, f: post, delays: [0] })).toBe(true);
    expect(JSON.parse(body)).toEqual({ tokenId: realId, bindingTxid });
    const i = await verifyIssuer(realId, net({ [realId]: row({ binding: bindingTxid }) }).f);
    expect(i.status).toBe('verified');
  });

  test('registry pointers: txid, outpoint or object; junk ignored', () => {
    for (const binding of [bindingTxid, `${bindingTxid}_0`, { txid: bindingTxid }, { outpoint: `${bindingTxid}.0` }])
      expect(bindingTxids({ binding })).toEqual([bindingTxid]);
    for (const binding of [null, true, 'nope', {}, { txid: 7 }]) expect(bindingTxids({ binding })).toEqual([]);
  });
});

describe('icon override follows the bound issuer only', () => {
  const iconNet = (tokenId: string, rows: Record<string, Row>) => {
    const t = iconTx(tokenId);
    const base = net(rows, { txs: { [t.id('hex')]: t.toHex() } });
    const f = (async (url: string) => {
      if (url === `${REGISTRY}/${tokenId}/icon`) return Response.json({ txids: [t.id('hex')] });
      if (url.includes('/tx/hash/')) return Response.json({ blocktime: 1_700_000_100 });
      if (url.endsWith(icon)) return new Response('png', { headers: { 'content-type': 'image/png' } });
      return base.f(url);
    }) as unknown as typeof fetch;
    return f;
  };
  /** What useTokenIcon does: the issuer check decides whose statements are looked up. */
  const shownIcon = async (tokenId: string, f: typeof fetch) => {
    const key = overrideIssuerKey(await verifyIssuer(tokenId, f));
    return key ? ((await resolveIconOverride(tokenId, key, f))?.icon ?? null) : null;
  };

  test('bound issuer: the signed icon is used', async () => {
    expect(await shownIcon(realId, iconNet(realId, { [realId]: row({ binding: bindingTxid }) }))).toBe(icon);
  });

  test('unbound issuer: a validly signed icon statement is ignored', async () => {
    expect(await shownIcon(copyId, iconNet(copyId, { [copyId]: row({ binding: bindingTxid }) }))).toBeNull();
  });
});
