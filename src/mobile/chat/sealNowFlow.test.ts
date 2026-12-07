import { describe, expect, test } from 'bun:test';
import {
  SEAL_NOW_FAILED,
  SEAL_NOW_UNRECORDED_WARNING,
  SEAL_NOW_UNSURE,
  sealNowLockingScriptHex,
  sentNotRecordedText,
} from './sealNow';
import {
  SEAL_NOW_ACTION_DESCRIPTION,
  SEAL_NOW_HOLD_KEY,
  heldText,
  sealNow,
  sealNowHold,
  type HeldSealNow,
  type SealNowApproval,
  type SealNowDeps,
} from './sealNowFlow';
import { sealScriptFee } from './sealFee';

const H = 'e387ea70' + '1'.repeat(56);
const TX = 'fd5afeea' + 'a'.repeat(56);
const PAYLOAD = {
  protocol: 'b0ase-bitsign',
  version: '1.0',
  type: 'document_seal',
  documentHash: H,
  publisherHandle: 'boase',
};
const PLAN = { canReinscribe: true, sealPayload: PAYLOAD, restampable: true, message: null };

/** Injected deps that record every call. Each test overrides only what its scenario needs. */
const harness = (o: Partial<SealNowDeps> & { approval?: SealNowApproval } = {}) => {
  const calls: string[] = [];
  const held = new Map<string, HeldSealNow>();
  const actions: Parameters<SealNowDeps['createAction']>[0][] = [];
  const records: Array<{ sigId: string; body: { txid: string; beefHex?: string } }> = [];
  const approvals: Array<{ documentHash: string; feeSats: number }> = [];
  const deps: SealNowDeps = {
    plan: async (id) => {
      calls.push(`plan ${id}`);
      return PLAN;
    },
    approve: async (a) => {
      calls.push('approve');
      approvals.push(a);
      return o.approval ?? 'approved';
    },
    createAction: async (a) => {
      calls.push('createAction');
      actions.push(a);
      return { txid: TX, tx: [1, 2, 0xab] };
    },
    record: async (sigId, body) => {
      calls.push('record');
      records.push({ sigId, body });
      return { ok: true, txid: TX, recorded: true };
    },
    satsPerKb: 100,
    hold: { get: (id) => held.get(id) ?? null, set: (id, h) => void held.set(id, h) },
    now: () => 1000,
    log: (m) => calls.push(`log ${m}`),
    ...o,
  };
  return { deps, calls, held, actions, records, approvals };
};

describe('sealNow flow: the order of seal-now-client sealWithOwnWallet', () => {
  test('plan → sheet → the wallet seals (one 0-sat OP_RETURN, broadcast by the wallet) → recorded with txid + BEEF', async () => {
    const h = harness();
    const out = await sealNow('sig-1', h.deps);
    expect(out).toEqual({ k: 'sealed', txid: TX, warning: null });
    expect(h.calls).toEqual(['plan sig-1', 'approve', 'createAction', 'record']);
    const script = sealNowLockingScriptHex(PAYLOAD);
    expect(h.approvals).toEqual([{ documentHash: H, feeSats: sealScriptFee(script, 100) }]);
    expect(h.actions).toEqual([
      {
        description: SEAL_NOW_ACTION_DESCRIPTION,
        outputs: [{ satoshis: 0, lockingScript: script, outputDescription: 'Document seal (OP_RETURN)' }],
        options: { acceptDelayedBroadcast: false },
      },
    ]);
    expect(h.records).toEqual([{ sigId: 'sig-1', body: { txid: TX, beefHex: '0102ab' } }]);
    expect(h.held.size).toBe(0);
  });

  test('no payload from the server (it may not be sealed) → stop before any money, with its reason', async () => {
    const h = harness({
      plan: async () => ({ canReinscribe: false, sealPayload: null, message: 'Only the owner can re-seal this.' }),
    });
    expect(await sealNow('sig-1', h.deps)).toEqual({
      k: 'not_sent',
      text: `${SEAL_NOW_FAILED} Only the owner can re-seal this.`,
    });
    expect(h.actions).toHaveLength(0);
    expect(h.approvals).toHaveLength(0);
  });

  test('the plan call fails → nothing sent, nothing asked', async () => {
    const h = harness({
      plan: async () => {
        throw new Error('bChat error 500');
      },
    });
    expect(await sealNow('sig-1', h.deps)).toEqual({ k: 'not_sent', text: SEAL_NOW_FAILED });
    expect(h.actions).toHaveLength(0);
  });

  test('Cancel on the sheet, or a prompt that did not complete → Not signed, nothing sent, no wallet call', async () => {
    const declined = harness({ approval: 'declined' });
    expect(await sealNow('sig-1', declined.deps)).toEqual({ k: 'not_sent', text: SEAL_NOW_FAILED });
    expect(declined.actions).toHaveLength(0);

    const face = harness({ approval: 'device_auth_failed' });
    const r = await sealNow('sig-1', face.deps);
    expect(r).toEqual({
      k: 'not_sent',
      text: "Not signed: the seal didn't go through. Face ID didn't complete. Nothing was sent.",
    });
    expect(face.actions).toHaveLength(0);

    const pw = harness({ approval: 'password_failed' });
    expect((await sealNow('sig-1', pw.deps)).k).toBe('not_sent');
    expect(pw.actions).toHaveLength(0);
  });

  test('the wallet refuses (provably nothing went out) → Not signed, and the button may come back', async () => {
    const h = harness({
      createAction: async () => {
        throw new Error('User denied the request');
      },
    });
    expect(await sealNow('sig-1', h.deps)).toEqual({ k: 'not_sent', text: SEAL_NOW_FAILED });
    expect(h.records).toHaveLength(0);
    expect(h.held.size).toBe(0);
  });

  test('an unclear wallet failure (it may have gone out) → held, no record call, never a second press', async () => {
    const h = harness({
      createAction: async () => {
        throw new Error('Failed to fetch');
      },
    });
    expect(await sealNow('sig-1', h.deps)).toEqual({ k: 'held', text: SEAL_NOW_UNSURE, txid: null });
    expect(h.records).toHaveLength(0);
    expect(h.held.get('sig-1')).toEqual({ txid: null, at: 1000 });
  });

  test('a txid with no transaction → still recorded by txid alone (no BEEF)', async () => {
    const h = harness({ createAction: async () => ({ txid: TX }) });
    expect((await sealNow('sig-1', h.deps)).k).toBe('sealed');
    expect(h.records[0].body).toEqual({ txid: TX });
  });

  test('no txid at all → held (it may have gone out)', async () => {
    const h = harness({ createAction: async () => ({}) });
    expect(await sealNow('sig-1', h.deps)).toEqual({ k: 'held', text: SEAL_NOW_UNSURE, txid: null });
    expect(h.records).toHaveLength(0);
  });
});

describe('sealNow flow: ⚠ paid but not recorded', () => {
  test('the record POST fails after the money moved → say so plainly, hold it, and never pay again', async () => {
    const h = harness({
      record: async () => {
        throw new Error('That transaction is not on the chain yet (404).');
      },
    });
    const out = await sealNow('sig-1', h.deps);
    expect(out).toEqual({ k: 'held', text: sentNotRecordedText(TX), txid: TX });
    expect(out.k === 'held' && out.text).toBe(
      "Your wallet sent tx fd5afeeaaaaa…, but it was not recorded. Don't press again.",
    );
    expect(h.held.get('sig-1')).toEqual({ txid: TX, at: 1000 });

    // Pressed again (another card, a remount): nothing is asked, nothing is sent.
    h.calls.length = 0;
    expect(await sealNow('sig-1', h.deps)).toEqual({ k: 'held', text: sentNotRecordedText(TX), txid: TX });
    expect(h.calls).toEqual([]);
    expect(h.actions).toHaveLength(1);
  });

  test('the server answers not ok → held the same way', async () => {
    const h = harness({ record: async () => ({ ok: false, error: 'txid_does_not_match' }) });
    expect(await sealNow('sig-1', h.deps)).toEqual({ k: 'held', text: sentNotRecordedText(TX), txid: TX });
    expect(h.held.has('sig-1')).toBe(true);
  });

  test('on chain but the record did not update (recorded: false) → sealed with a warning, and held', async () => {
    const h = harness({ record: async () => ({ ok: true, txid: TX, recorded: false, warning: 'Do not press again' }) });
    expect(await sealNow('sig-1', h.deps)).toEqual({ k: 'sealed', txid: TX, warning: SEAL_NOW_UNRECORDED_WARNING });
    expect(h.held.get('sig-1')).toEqual({ txid: TX, at: 1000 });
  });

  test('heldText names the tx when there is one', () => {
    expect(heldText({ txid: TX, at: 1 })).toBe(sentNotRecordedText(TX));
    expect(heldText({ txid: null, at: 1 })).toBe(SEAL_NOW_UNSURE);
  });
});

describe('sealNow hold: kept on this phone', () => {
  const kvOf = () => {
    const m = new Map<string, string>();
    return { m, kv: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) } };
  };

  test('persists across instances (an app restart)', () => {
    const { m, kv } = kvOf();
    sealNowHold(() => kv).set('sig-1', { txid: TX, at: 5 });
    expect(JSON.parse(m.get(SEAL_NOW_HOLD_KEY)!)).toEqual({ 'sig-1': { txid: TX, at: 5 } });
    expect(sealNowHold(() => kv).get('sig-1')).toEqual({ txid: TX, at: 5 });
    expect(sealNowHold(() => kv).get('sig-2')).toBeNull();
  });

  test('unreadable or failing storage → held in memory for the session, never thrown', () => {
    const { m, kv } = kvOf();
    m.set(SEAL_NOW_HOLD_KEY, '{not json');
    expect(sealNowHold(() => kv).get('sig-1')).toBeNull();
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    const hold = sealNowHold(() => broken);
    hold.set('sig-1', { txid: null, at: 1 });
    expect(hold.get('sig-1')).toEqual({ txid: null, at: 1 });
  });
});
