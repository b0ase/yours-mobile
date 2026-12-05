import { describe, expect, test } from 'bun:test';
import { LockingScript, OP, P2PKH, PrivateKey, ProtoWallet, Transaction, Utils } from '@bsv/sdk';
import { MAP_PREFIX } from '../names/personalToken';
import { domainMapScript } from '../domains/dnsdex';
import { LINK_KEY_ID, LINK_PROTOCOL, formatLinkValue, linkMessage } from '../domains/bdnsx';
import { fetchVerifiedTx, mapFields, parseVerifiedTx } from '../market/chainTx';
import { issueMapScript, scriptSha256, signIssueWithKey } from '../issuer/issuer';
import { issuerSigningPrivateKey } from '../../testing/childKeys';
import { deployTags, domainOfTx, domainTokens, hasLiveLink, loadTags } from './domainTokens';

const map = (...kv: string[]) => {
  const s = new LockingScript();
  s.writeOpCode(OP.OP_FALSE).writeOpCode(OP.OP_RETURN);
  for (const part of [MAP_PREFIX, 'SET', ...kv]) s.writeBin(Utils.toArray(part, 'utf8'));
  return s;
};

/** A deploy-like tx: a 1-sat token output (vout 0), then the given data outputs (0 sats unless said). */
const deployTx = (...data: { script: LockingScript; sats?: number }[]) => {
  const tx = new Transaction();
  tx.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 1 });
  for (const d of data) tx.addOutput({ lockingScript: d.script, satoshis: d.sats ?? 0 });
  return tx;
};

/** The issuer statement `issuer` signs for output 0 of `tx` (as DomainMint's mint adds it). */
const issueOutput = (tx: Transaction, issuer: PrivateKey) => ({
  lockingScript: LockingScript.fromHex(
    signIssueWithKey(
      issueMapScript({
        kind: 'bsv21',
        scriptSha256: scriptSha256(tx.outputs[0].lockingScript.toHex()),
        identityKey: issuer.toPublicKey().toString(),
      }),
      issuerSigningPrivateKey(issuer),
    ).toHex(),
  ),
});

/** A domain token's deploy: the tag, then (unless `unsigned`) the issuer's statement. */
const domainDeploy = (domain: string, issuer: PrivateKey, unsigned = false) => {
  const tx = deployTx({ script: domainMapScript(domain) });
  if (!unsigned) tx.addOutput({ ...issueOutput(tx, issuer), satoshis: 0 });
  return tx;
};
const idOf = (tx: Transaction) => `${tx.id('hex')}_0`;
const keyOf = (k: PrivateKey) => k.toPublicKey().toString();

/** Round trip through bytes, as a fetched tx arrives. */
const fromChain = (tx: Transaction) => parseVerifiedTx(tx.toBinary(), tx.id('hex'))!;

const memStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

const signedLink = async (domain: string, key: PrivateKey = PrivateKey.fromRandom()) => {
  const w = new ProtoWallet(key);
  const { publicKey } = await w.getPublicKey({ identityKey: true });
  const { signature } = await w.createSignature({
    data: Utils.toArray(linkMessage(domain, publicKey), 'utf8'),
    protocolID: LINK_PROTOCOL,
    keyID: LINK_KEY_ID,
    counterparty: 'anyone',
  });
  // DoH answers come quoted.
  return `"${formatLinkValue(publicKey, Utils.toBase64(signature))}"`;
};

describe('chainTx', () => {
  test('parseVerifiedTx accepts only bytes that hash to the txid', () => {
    const tx = deployTx();
    expect(parseVerifiedTx(tx.toBinary(), tx.id('hex'))?.id('hex')).toBe(tx.id('hex'));
    expect(parseVerifiedTx(tx.toBinary(), 'ab'.repeat(32))).toBeNull();
    expect(parseVerifiedTx([1, 2, 3], tx.id('hex'))).toBeNull();
  });
  test('fetchVerifiedTx reports a failed or mismatched read as error', async () => {
    const tx = deployTx();
    const ok = async () => new Response(new Uint8Array(tx.toBinary()));
    expect(await fetchVerifiedTx(tx.id('hex'), ok)).not.toBe('error');
    expect(await fetchVerifiedTx('cd'.repeat(32), ok)).toBe('error');
    expect(await fetchVerifiedTx(tx.id('hex'), async () => new Response('', { status: 404 }))).toBe('error');
    expect(
      await fetchVerifiedTx(tx.id('hex'), async () => {
        throw new Error('offline');
      }),
    ).toBe('error');
  });
  test('mapFields reads a MAP SET data output, parsed or built', () => {
    const s = map('app', 'bWallet', 'type', 'domain');
    expect(mapFields(s)).toEqual({ app: 'bWallet', type: 'domain' });
    expect(mapFields(LockingScript.fromHex(s.toHex()))).toEqual({ app: 'bWallet', type: 'domain' });
    expect(mapFields(new P2PKH().lock(PrivateKey.fromRandom().toAddress()))).toBeNull();
    expect(mapFields(map('app'))).toBeNull();
  });
});

describe('domainOfTx: DomainMint tag + issuer statement on the deploy tx', () => {
  const me = PrivateKey.fromRandom();
  test('finds the tag DomainMint writes, with the key that issued the token', () => {
    const tx = domainDeploy('example.com', me);
    expect(domainOfTx(fromChain(tx), idOf(tx))).toEqual({ domain: 'example.com', issuer: keyOf(me) });
  });
  test('no issuer statement, or one for another token: not a domain token', () => {
    const tx = domainDeploy('example.com', me, true);
    expect(domainOfTx(fromChain(tx), idOf(tx))).toBeNull();
    const signed = domainDeploy('example.com', me);
    expect(domainOfTx(fromChain(signed), `${signed.id('hex')}_1`)).toBeNull();
  });
  test('ignores look-alikes', () => {
    for (const script of [
      map('app', 'other', 'type', 'domain', 'domain', 'example.com'),
      map('app', 'bWallet', 'type', 'ticket', 'domain', 'example.com'),
      map('app', 'bWallet', 'type', 'domain', 'domain', 'Example.COM'),
      map('app', 'bWallet', 'type', 'domain', 'domain', 'https://example.com/x'),
      map('app', 'bWallet', 'type', 'domain', 'domain', 'localhost'),
      map('app', 'bWallet', 'type', 'domain'),
    ]) {
      const tx = deployTx({ script });
      tx.addOutput({ ...issueOutput(tx, me), satoshis: 0 });
      expect(domainOfTx(fromChain(tx), idOf(tx))).toBeNull();
    }
    const paid = deployTx({ script: domainMapScript('example.com'), sats: 1 });
    paid.addOutput({ ...issueOutput(paid, me), satoshis: 0 });
    expect(domainOfTx(fromChain(paid), idOf(paid))).toBeNull();
    const bare = deployTx();
    bare.addOutput({ ...issueOutput(bare, me), satoshis: 0 });
    expect(domainOfTx(fromChain(bare), idOf(bare))).toBeNull();
  });
});

describe('hasLiveLink', () => {
  test("a valid bDNSx record for the domain, by the issuer's key only", async () => {
    const owner = PrivateKey.fromRandom();
    const rec = await signedLink('live.example', owner);
    expect(await hasLiveLink([rec], 'live.example', keyOf(owner))).toBe(true);
    expect(await hasLiveLink([rec], 'live.example', keyOf(PrivateKey.fromRandom()))).toBe(false);
    expect(await hasLiveLink([rec], 'other.example', keyOf(owner))).toBe(false);
    expect(await hasLiveLink(['"v=spf1 -all"'], 'live.example', keyOf(owner))).toBe(false);
    expect(await hasLiveLink([], 'live.example', keyOf(owner))).toBe(false);
  });
});

describe('deployTags + domainTokens', () => {
  const owner = PrivateKey.fromRandom();
  const tagged = domainDeploy('scan-one.example', owner);
  const plain = deployTx();
  const a = `${tagged.id('hex')}_0`;
  const b = `${plain.id('hex')}_0`;
  const byTxid = new Map([tagged, plain].map((t) => [t.id('hex'), t]));

  test('reads each deploy once, remembers the answer, retries failures', async () => {
    const store = memStore();
    const asked: string[] = [];
    let fail = true;
    const fetchTx = async (txid: string) => {
      asked.push(txid);
      if (txid === plain.id('hex') && fail) return 'error' as const;
      return byTxid.get(txid)!;
    };
    const tag = { domain: 'scan-one.example', issuer: keyOf(owner) };
    expect([...(await deployTags([a, b], { fetchTx, store }))]).toEqual([[a, tag]]);
    expect(loadTags(store)).toEqual({ [a]: `scan-one.example ${keyOf(owner)}` });
    fail = false;
    asked.length = 0;
    await deployTags([a, b], { fetchTx, store });
    expect(asked).toEqual([plain.id('hex')]);
    expect(loadTags(store)).toEqual({ [a]: `scan-one.example ${keyOf(owner)}`, [b]: '' });
    asked.length = 0;
    await deployTags([a, b], { fetchTx, store });
    expect(asked).toEqual([]);
  });

  test("a tagged token counts only while its domain's live link record is the minter's", async () => {
    const fetchTx = async (txid: string) => byTxid.get(txid)!;
    const live = await signedLink('scan-one.example', owner);
    expect([...(await domainTokens([a, b], { fetchTx, store: memStore(), txt: async () => [live] }))]).toEqual([
      [a, 'scan-one.example'],
    ]);
    // Someone else mints a token tagged with a domain whose owner has a real link record: not listed.
    const squatter = domainDeploy('scan-one.example', PrivateKey.fromRandom());
    const squat = await domainTokens([idOf(squatter)], {
      fetchTx: async () => squatter,
      store: memStore(),
      txt: async () => [live],
    });
    expect(squat.size).toBe(0);
    const other = domainDeploy('scan-two.example', owner);
    const c = `${other.id('hex')}_0`;
    const none = await domainTokens([c], {
      fetchTx: async () => other,
      store: memStore(),
      txt: async () => ['"bdnsx1 key=02' + '0'.repeat(64) + ' sig=AAAA"'],
    });
    expect(none.size).toBe(0);
    const offline = domainDeploy('scan-three.example', owner);
    const failed = await domainTokens([`${offline.id('hex')}_0`], {
      fetchTx: async () => offline,
      store: memStore(),
      txt: async () => {
        throw new Error('DoH down');
      },
    });
    expect(failed.size).toBe(0);
  });
});
