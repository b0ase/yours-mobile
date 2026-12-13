import { describe, expect, test } from 'bun:test';
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk';
import pm from '../lib/paymail.js';

const ENV = { PAYMAIL_DOMAIN: 'pay.test' };

const user = () => {
  const priv = PrivateKey.fromRandom();
  const wallet = new ProtoWallet(priv);
  const identityKey = priv.toPublicKey().toString();
  const sign = async (action, fields, timestamp = Date.now()) => {
    const all = { ...fields, identityKey, timestamp: String(timestamp) };
    const { signature } = await wallet.createSignature({
      data: Utils.toArray(pm.signedMessage(action, all), 'utf8'),
      protocolID: pm.SIGN_PROTOCOL,
      keyID: pm.SIGN_KEY_ID,
      counterparty: 'anyone',
    });
    return { identityKey, timestamp, fields, signature: Utils.toHex(signature) };
  };
  return { identityKey, sign };
};

const store = (rows) => {
  const aliases = new Map(rows.map((r) => [r.alias, r]));
  const bindings = new Map();
  const log = [];
  return {
    log,
    aliases,
    bindings,
    getAlias: async (a) => aliases.get(a) ?? null,
    countUncollected: async () => 0,
    deleteAlias: async (a, k) => {
      if (!k) throw new Error('deleteAlias needs the owner key');
      if (aliases.get(a)?.identity_key !== k) return 'gone';
      aliases.delete(a);
      return 'ok';
    },
    deleteByKey: async (k) => {
      let n = 0;
      for (const [a, r] of aliases)
        if (r.identity_key === k) {
          aliases.delete(a);
          n++;
        }
      return { aliases: n, payments: 0 };
    },
    deleteBinding: async (a, k) => {
      if (!k) throw new Error('deleteBinding needs the owner key');
      if (bindings.get(a)?.identity_key === k) bindings.delete(a);
    },
    deleteBindingsByKey: async (k) => {
      for (const [a, b] of bindings) if (b.identity_key === k) bindings.delete(a);
    },
    getAliasByKey: async (k) => [...aliases.values()].find((r) => r.identity_key === k) ?? null,
    getForward: async () => null,
    getBinding: async (a) => bindings.get(a) ?? null,
    putBinding: async (b) => void bindings.set(b.alias, { ...b }),
    logName: async (r) => void log.push(r),
    nameLog: async (a) => log.filter((r) => !a || r.alias === a).reverse(),
  };
};

/** What a wallet does with a pki answer: rebuild the signed message and check it against the served key. */
const verify = async (out) => {
  const b = out.binding;
  if (!b) return 'unsigned';
  const fields = { alias: b.alias, seq: String(b.seq), identityKey: out.pubkey, timestamp: b.timestamp };
  const { valid } = await new ProtoWallet('anyone')
    .verifySignature({
      data: Utils.toArray(pm.signedMessage('bind', fields), 'utf8'),
      signature: Utils.toArray(b.signature, 'hex'),
      protocolID: pm.SIGN_PROTOCOL,
      keyID: pm.SIGN_KEY_ID,
      counterparty: out.pubkey,
    })
    .catch(() => ({ valid: false }));
  return valid ? 'signed' : 'bad';
};

describe('signed name bindings', () => {
  test('the owner signs a binding; pki serves it and any wallet can verify it; it is logged', async () => {
    const owner = user();
    const s = store([{ alias: 'npg', identity_key: owner.identityKey, kind: 'plain' }]);
    const h = pm.makeHandlers({ store: s, env: ENV });
    const [st] = await h.bind({}, await owner.sign('bind', { alias: 'npg', seq: '1' }));
    expect(st).toBe(200);
    const [, out] = await h.pki({ handle: 'npg@pay.test' });
    expect(out.binding.seq).toBe(1);
    expect(await verify(out)).toBe('signed');
    expect(s.log).toMatchObject([{ alias: 'npg', action: 'bind', actor: 'owner', seq: 1 }]);
  });

  test('only the wallet the name points to can sign it, and seq must go up', async () => {
    const owner = user();
    const other = user();
    const s = store([{ alias: 'npg', identity_key: owner.identityKey, kind: 'plain' }]);
    const h = pm.makeHandlers({ store: s, env: ENV });
    expect((await h.bind({}, await other.sign('bind', { alias: 'npg', seq: '1' })))[0]).toBe(403);
    expect((await h.bind({}, await owner.sign('bind', { alias: 'npg', seq: '2' })))[0]).toBe(200);
    expect((await h.bind({}, await owner.sign('bind', { alias: 'npg', seq: '2' })))[0]).toBe(409);
    expect((await h.bind({}, await owner.sign('bind', { alias: 'npg', seq: '1' })))[0]).toBe(409);
  });

  test('a name quietly repointed in the database loses its binding: wallets see it unsigned', async () => {
    const owner = user();
    const thief = user();
    const row = { alias: 'npg', identity_key: owner.identityKey, kind: 'plain' };
    const s = store([row]);
    const h = pm.makeHandlers({ store: s, env: ENV });
    await h.bind({}, await owner.sign('bind', { alias: 'npg', seq: '1' }));
    row.identity_key = thief.identityKey; // a direct edit, bypassing the signed API
    const [, out] = await h.pki({ handle: 'npg@pay.test' });
    expect(out.pubkey).toBe(thief.identityKey);
    expect(out.binding).toBeUndefined();
    expect(await verify(out)).toBe('unsigned');
  });

  test('a forged binding (signature for another key) fails verification', async () => {
    const owner = user();
    const s = store([{ alias: 'npg', identity_key: owner.identityKey, kind: 'plain' }]);
    const h = pm.makeHandlers({ store: s, env: ENV });
    await h.bind({}, await owner.sign('bind', { alias: 'npg', seq: '1' }));
    const [, out] = await h.pki({ handle: 'npg@pay.test' });
    expect(await verify({ ...out, binding: { ...out.binding, alias: 'other' } })).toBe('bad');
  });

  test('name-log is public', async () => {
    const owner = user();
    const s = store([{ alias: 'npg', identity_key: owner.identityKey, kind: 'plain' }]);
    const h = pm.makeHandlers({ store: s, env: ENV });
    await h.bind({}, await owner.sign('bind', { alias: 'npg', seq: '1' }));
    const [st, out] = await h['name-log']({ alias: 'npg' });
    expect(st).toBe(200);
    expect(out.log.length).toBe(1);
  });
});

const handoverStore = (rows) => {
  const s = store(rows);
  const handovers = new Map();
  return Object.assign(s, {
    getHandover: async (a) => handovers.get(a) ?? null,
    putHandover: async (r) => void handovers.set(r.alias, { ...r }),
    deleteHandover: async (a) => void handovers.delete(a),
    // Production semantics: one DELETE filtered by everything signed for; resolves the row or null.
    claimHandover: async (a, to, seq) => {
      const x = handovers.get(a);
      if (!x || x.to_key !== to || Number(x.seq) !== Number(seq)) return null;
      handovers.delete(a);
      return x;
    },
    cancelHandover: async (a, from) => {
      const x = handovers.get(a);
      if (!x || x.from_key !== from) return null;
      handovers.delete(a);
      return x;
    },
    handoversFor: async (k) => [...handovers.values()].filter((h) => h.to_key === k),
    // Production semantics: moves only while the name still points at the releasing key.
    moveAlias: async (a, k, from) => {
      const r = await s.getAlias(a);
      if (!r || r.identity_key !== from) return false;
      r.identity_key = k;
      return true;
    },
  });
};

describe('two-party handover (no operator recovery)', () => {
  test('a name moves only when the owner releases and the recipient accepts; both signatures are served', async () => {
    const a = user();
    const b = user();
    const s = handoverStore([{ alias: 'npg', identity_key: a.identityKey, kind: 'plain' }]);
    const h = pm.makeHandlers({ store: s, env: ENV });
    await h.bind({}, await a.sign('bind', { alias: 'npg', seq: '1' }));
    expect(
      (await h['handover-release']({}, await a.sign('release', { alias: 'npg', to: b.identityKey, seq: '2' })))[0],
    ).toBe(200);
    expect((await h.pki({ handle: 'npg@pay.test' }))[1].pubkey).toBe(a.identityKey); // nothing moved yet
    expect((await h['handovers-for']({ key: b.identityKey }))[1].handovers.length).toBe(1);
    expect((await h['handover-accept']({}, await b.sign('bind', { alias: 'npg', seq: '2' })))[0]).toBe(200);
    const [, out] = await h.pki({ handle: 'npg@pay.test' });
    expect(out.pubkey).toBe(b.identityKey);
    expect(out.binding.handover.from).toBe(a.identityKey);
    expect(await verify(out)).toBe('signed');
  });

  test('nobody else can release, accept, or rebind a signed name', async () => {
    const a = user();
    const b = user();
    const c = user();
    const s = handoverStore([{ alias: 'npg', identity_key: a.identityKey, kind: 'plain' }]);
    const h = pm.makeHandlers({ store: s, env: ENV });
    await h.bind({}, await a.sign('bind', { alias: 'npg', seq: '1' }));
    expect(
      (await h['handover-release']({}, await c.sign('release', { alias: 'npg', to: b.identityKey, seq: '2' })))[0],
    ).toBe(403);
    await h['handover-release']({}, await a.sign('release', { alias: 'npg', to: b.identityKey, seq: '2' }));
    expect((await h['handover-accept']({}, await c.sign('bind', { alias: 'npg', seq: '2' })))[0]).toBe(404);
    // A quiet database move to c: c can't sign it as its own; payers see it unsigned.
    (await s.getAlias('npg')).identity_key = c.identityKey;
    expect((await h.bind({}, await c.sign('bind', { alias: 'npg', seq: '3' })))[0]).toBe(409);
    expect(await verify((await h.pki({ handle: 'npg@pay.test' }))[1])).toBe('unsigned');
  });

  test('#F-237 review: an accept and a cancel racing never both win (handover consumed atomically)', async () => {
    const a = user();
    const b = user();
    const s = handoverStore([{ alias: 'npg', identity_key: a.identityKey, kind: 'plain' }]);
    const h = pm.makeHandlers({ store: s, env: ENV });
    await h.bind({}, await a.sign('bind', { alias: 'npg', seq: '1' }));
    await h['handover-release']({}, await a.sign('release', { alias: 'npg', to: b.identityKey, seq: '2' }));
    const cancelBody = await a.sign('release-cancel', { alias: 'npg' });
    // The owner's cancel lands while the accept is between reading the handover and moving the name.
    const getAlias = s.getAlias;
    let cancel = null;
    s.getAlias = async (x) => {
      if (!cancel) cancel = await h['handover-cancel']({}, cancelBody);
      return getAlias(x);
    };
    const [st] = await h['handover-accept']({}, await b.sign('bind', { alias: 'npg', seq: '2' }));
    const moved = (await getAlias('npg')).identity_key === b.identityKey;
    expect(cancel).not.toBeNull();
    // Exactly one wins: a cancel told 200 means the name did not move, and vice versa.
    expect(cancel[0] === 200).toBe(!moved);
    expect(st === 200).toBe(moved);
  });

  test('the owner can cancel a release before it is accepted', async () => {
    const a = user();
    const b = user();
    const s = handoverStore([{ alias: 'npg', identity_key: a.identityKey, kind: 'plain' }]);
    const h = pm.makeHandlers({ store: s, env: ENV });
    await h['handover-release']({}, await a.sign('release', { alias: 'npg', to: b.identityKey, seq: '1' }));
    expect((await h['handover-cancel']({}, await a.sign('release-cancel', { alias: 'npg' })))[0]).toBe(200);
    expect((await h['handover-accept']({}, await b.sign('bind', { alias: 'npg', seq: '1' })))[0]).toBe(404);
  });
});

// Owner, 13 Dec 2026: send b0asex.x between his own wallets. A social name moves only to a wallet that has just
// signed in as that exact account; a refusal must not spend the offer.
describe('handing over a social name', () => {
  // Stands in for ticketSocialCheck: a ticket proves exactly the alias it was issued for.
  const socialCheck = async (alias, social) => (social?.ticket === `ticket:${alias}` ? null : 'no');
  const proven = (alias) => ({ ticket: `ticket:${alias}`, secret: 's' });
  const setup = async (alias) => {
    const a = user();
    const b = user();
    const s = handoverStore([{ alias, identity_key: a.identityKey, kind: alias.split('.').pop() }]);
    const h = pm.makeHandlers({ store: s, env: ENV, socialCheck });
    expect((await h['handover-release']({}, await a.sign('release', { alias, to: b.identityKey, seq: '1' })))[0]).toBe(
      200,
    );
    let t = Date.now();
    // Distinct timestamps: each accept is a new signature (the replay guard refuses a repeated one).
    const accept = async (social) =>
      h['handover-accept']({}, { ...(await b.sign('bind', { alias, seq: '1' }, ++t)), ...(social ? { social } : {}) });
    const waiting = async () => (await h['handovers-for']({ key: b.identityKey }))[1].handovers.length;
    return { a, b, s, h, accept, waiting };
  };

  test('with no sign-in, the accept is refused and the offer still waits', async () => {
    const { a, s, accept, waiting } = await setup('b0asex.x');
    const [st, out] = await accept();
    expect(st).toBe(403);
    expect(out.error).toBe('Sign in with X as @b0asex to accept this name');
    expect(await waiting()).toBe(1);
    expect((await s.getAlias('b0asex.x')).identity_key).toBe(a.identityKey);
  });

  test('a sign-in as a different account is refused and the offer still waits', async () => {
    const { a, s, accept, waiting } = await setup('b0asex.x');
    expect((await accept(proven('someoneelse.x')))[0]).toBe(403);
    expect(await waiting()).toBe(1);
    expect((await s.getAlias('b0asex.x')).identity_key).toBe(a.identityKey);
  });

  test('a sign-in as that account moves the name, even after a refused try', async () => {
    const { b, s, h, accept, waiting } = await setup('b0asex.x');
    expect((await accept())[0]).toBe(403);
    expect((await accept(proven('b0asex.x')))[0]).toBe(200);
    expect(await waiting()).toBe(0);
    expect((await s.getAlias('b0asex.x')).identity_key).toBe(b.identityKey);
    expect(await verify((await h.pki({ handle: 'b0asex.x@pay.test' }))[1])).toBe('signed');
  });

  test('the old owner’s name proof is kept on file but no longer served for the new owner', async () => {
    const { a, s, h, accept } = await setup('rb.gmail');
    const row = { alias: 'rb.gmail', provider: 'google', sub: 'g-1', identity_key: a.identityKey, id_token: 'x.y.z' };
    s.getProof = async (x) => (x === 'rb.gmail' ? row : null);
    expect((await accept(proven('rb.gmail')))[0]).toBe(200);
    const [, out] = await h.pki({ handle: 'rb.gmail@pay.test' });
    expect(out.proof).toBeUndefined();
    // Still on file: it keeps that Google account (sub) locked to this name, so the new owner re-proves with it.
    expect((await s.getProof('rb.gmail')).sub).toBe('g-1');
  });

  test('LinkedIn names can’t be sent yet, and the offer is not spent', async () => {
    const { accept, waiting } = await setup('rb.linkedin');
    const [st, out] = await accept(proven('rb.linkedin'));
    expect(st).toBe(403);
    expect(out.error).toBe("LinkedIn names can't be sent yet");
    expect(await waiting()).toBe(1);
  });

  test('plain names need no sign-in (unchanged)', async () => {
    const { b, s, accept } = await setup('npg');
    expect((await accept())[0]).toBe(200);
    expect((await s.getAlias('npg')).identity_key).toBe(b.identityKey);
  });
});

// b-Aware 25 Oct 2026 (darkasep112): a released name kept its signed binding, so its next owner's bind got 409 forever.
describe('a released name can be bound again by its next owner', () => {
  const setup = async () => {
    const first = user();
    const s = store([{ alias: 'reborn', identity_key: first.identityKey, kind: 'plain' }]);
    const h = pm.makeHandlers({ store: s, env: ENV });
    expect((await h.bind({}, await first.sign('bind', { alias: 'reborn', seq: '1' })))[0]).toBe(200);
    return { first, s, h };
  };
  // What register does when the free name is claimed: the alias row now points at the new key.
  const reclaim = (s, key) => s.aliases.set('reborn', { alias: 'reborn', identity_key: key, kind: 'plain' });

  test('unlink, then a re-claim by another key, then bind succeeds', async () => {
    const { first, s, h } = await setup();
    expect((await h.unlink({}, await first.sign('unlink', { alias: 'reborn' })))[0]).toBe(200);
    expect(s.bindings.has('reborn')).toBe(false);
    const next = user();
    reclaim(s, next.identityKey);
    const [st, out] = await h.bind({}, await next.sign('bind', { alias: 'reborn', seq: '1' }));
    expect(st).toBe(200);
    expect(out.binding.seq).toBe(1);
    const [, pki] = await h.pki({ handle: 'reborn@pay.test' });
    expect(await verify(pki)).toBe('signed');
  });

  test('delete wallet, then a re-claim by another key, then bind succeeds', async () => {
    const { first, s, h } = await setup();
    expect((await h.delete({}, await first.sign('delete', { confirm: 'DELETE' })))[0]).toBe(200);
    expect(s.bindings.has('reborn')).toBe(false);
    const next = user();
    reclaim(s, next.identityKey);
    expect((await h.bind({}, await next.sign('bind', { alias: 'reborn', seq: '1' })))[0]).toBe(200);
  });

  test('without a release, another key still cannot bind (no regression)', async () => {
    const { s, h } = await setup();
    const other = user();
    reclaim(s, other.identityKey); // repointed some other way, e.g. a direct database edit
    expect((await h.bind({}, await other.sign('bind', { alias: 'reborn', seq: '1' })))[0]).toBe(409);
  });
});
