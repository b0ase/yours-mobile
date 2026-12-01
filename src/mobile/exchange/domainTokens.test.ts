import { describe, expect, test } from 'bun:test';
import { LockingScript, OP, P2PKH, PrivateKey, ProtoWallet, Transaction, Utils } from '@bsv/sdk';
import { MAP_PREFIX } from '../names/personalToken';
import { domainMapScript } from '../domains/dnsdex';
import { LINK_KEY_ID, LINK_PROTOCOL, formatLinkValue, linkMessage } from '../domains/bdnsx';
import { fetchVerifiedTx, mapFields, parseVerifiedTx } from '../market/chainTx';
import { deployTags, domainOfTx, domainTokens, hasLiveLink, loadTags } from './domainTokens';

const map = (...kv: string[]) => {
  const s = new LockingScript();
  s.writeOpCode(OP.OP_FALSE).writeOpCode(OP.OP_RETURN);
  for (const part of [MAP_PREFIX, 'SET', ...kv]) s.writeBin(Utils.toArray(part, 'utf8'));
  return s;
};

/** A deploy-like tx: a 1-sat output, then the given data outputs (0 sats unless said). */
const deployTx = (...data: { script: LockingScript; sats?: number }[]) => {
  const tx = new Transaction();
  tx.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 1 });
  for (const d of data) tx.addOutput({ lockingScript: d.script, satoshis: d.sats ?? 0 });
  return tx;
};

/** Round trip through bytes, as a fetched tx arrives. */
const fromChain = (tx: Transaction) => parseVerifiedTx(tx.toBinary(), tx.id('hex'))!;

const memStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

const signedLink = async (domain: string) => {
  const w = new ProtoWallet(PrivateKey.fromRandom());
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

describe('domainOfTx: DomainMint tag on the deploy tx', () => {
  test('finds the tag DomainMint writes', () => {
    expect(domainOfTx(fromChain(deployTx({ script: domainMapScript('example.com') })))).toBe('example.com');
  });
  test('ignores look-alikes', () => {
    for (const script of [
      map('app', 'other', 'type', 'domain', 'domain', 'example.com'),
      map('app', 'bWallet', 'type', 'ticket', 'domain', 'example.com'),
      map('app', 'bWallet', 'type', 'domain', 'domain', 'Example.COM'),
      map('app', 'bWallet', 'type', 'domain', 'domain', 'https://example.com/x'),
      map('app', 'bWallet', 'type', 'domain', 'domain', 'localhost'),
      map('app', 'bWallet', 'type', 'domain'),
    ])
      expect(domainOfTx(fromChain(deployTx({ script })))).toBeNull();
    expect(domainOfTx(fromChain(deployTx({ script: domainMapScript('example.com'), sats: 1 })))).toBeNull();
    expect(domainOfTx(fromChain(deployTx()))).toBeNull();
  });
});

describe('hasLiveLink', () => {
  test('a valid bDNSx record for the domain, by any key', async () => {
    const rec = await signedLink('live.example');
    expect(await hasLiveLink([rec], 'live.example')).toBe(true);
    expect(await hasLiveLink([rec], 'other.example')).toBe(false);
    expect(await hasLiveLink(['"v=spf1 -all"'], 'live.example')).toBe(false);
    expect(await hasLiveLink([], 'live.example')).toBe(false);
  });
});

describe('deployTags + domainTokens', () => {
  const tagged = deployTx({ script: domainMapScript('scan-one.example') });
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
    expect([...(await deployTags([a, b], { fetchTx, store }))]).toEqual([[a, 'scan-one.example']]);
    expect(loadTags(store)).toEqual({ [a]: 'scan-one.example' });
    fail = false;
    asked.length = 0;
    await deployTags([a, b], { fetchTx, store });
    expect(asked).toEqual([plain.id('hex')]);
    expect(loadTags(store)).toEqual({ [a]: 'scan-one.example', [b]: '' });
    asked.length = 0;
    await deployTags([a, b], { fetchTx, store });
    expect(asked).toEqual([]);
  });

  test('a tagged token counts only while its domain has a live link record', async () => {
    const fetchTx = async (txid: string) => byTxid.get(txid)!;
    const live = await signedLink('scan-one.example');
    expect([...(await domainTokens([a, b], { fetchTx, store: memStore(), txt: async () => [live] }))]).toEqual([
      [a, 'scan-one.example'],
    ]);
    const other = deployTx({ script: domainMapScript('scan-two.example') });
    const c = `${other.id('hex')}_0`;
    const none = await domainTokens([c], {
      fetchTx: async () => other,
      store: memStore(),
      txt: async () => ['"bdnsx1 key=02' + '0'.repeat(64) + ' sig=AAAA"'],
    });
    expect(none.size).toBe(0);
    const offline = deployTx({ script: domainMapScript('scan-three.example') });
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
