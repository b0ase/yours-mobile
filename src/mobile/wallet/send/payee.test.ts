import { afterAll, describe, expect, test } from 'bun:test';
import {
  canonPaymail,
  canonPayee,
  hasPaid,
  loadPaid,
  lookalikeOf,
  payeeNote,
  recordPaid,
  SELF_PAY_NOTE,
  sendPayeeMeta,
  shape,
} from './payee';
import { forgetPending, loadRecents, notePending, pendingMeta, rememberSent } from './sendLogic';

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};
const KEY = '02' + 'ab'.repeat(32);

describe('shape', () => {
  test('folds look-alike characters', () => {
    expect(shape('b0ase')).toBe(shape('boase'));
    expect(shape('B0-ASE@bwalletx.com')).toBe('boase');
    expect(shape('$al1ce')).toBe(shape('alice'));
    expect(shape('5teve')).toBe(shape('steve'));
    expect(shape('9reg')).toBe(shape('qreg'));
    expect(shape('rnike')).toBe(shape('mike'));
    expect(shape('vvill')).toBe(shape('will'));
    expect(shape('j_o.h-n')).toBe('john');
    expect(shape('8ob')).toBe(shape('bob'));
    expect(shape('2oe')).toBe(shape('zoe'));
  });
  test('different names stay different', () => {
    expect(shape('alice')).not.toBe(shape('alicia'));
  });
});

describe('canonPaymail', () => {
  test('lowercases and joins our domains', () => {
    expect(canonPaymail('B0ase@BWalletX.com')).toBe(canonPaymail('b0ase@bwallet.space'));
    expect(canonPaymail('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa')).toBe('');
    expect(canonPaymail('x@handcash.io')).toBe('x@handcash.io');
  });
});

describe('lookalikeOf', () => {
  const known = [{ paymail: 'boase@bwalletx.com', label: '$boase' }];
  test('warns for a different name with the same shape', () => {
    expect(lookalikeOf('b0ase@bwalletx.com', known)?.label).toBe('$boase');
  });
  test('exact match is trusted', () => {
    expect(lookalikeOf('boase@bwalletx.com', known)).toBeNull();
    expect(lookalikeOf('BOASE@bwallet.space', known)).toBeNull();
  });
  test('unrelated names and addresses are fine', () => {
    expect(lookalikeOf('alice@bwalletx.com', known)).toBeNull();
    expect(lookalikeOf('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', known)).toBeNull();
  });
});

describe('paid store + payeeNote', () => {
  test('first payment, then trusted; look-alike flagged', () => {
    const s = mem();
    expect(payeeNote('acct', 'boase@bwalletx.com', { label: '$boase' }, s, [])?.firstTime).toBe(true);
    recordPaid('acct', [{ paymail: 'boase@bwalletx.com', label: '$boase' }], 1, s);
    recordPaid('acct', [{ paymail: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', label: 'x' }], 2, s);
    expect(loadPaid('acct', s)).toHaveLength(1);
    expect(hasPaid('acct', 'boase@bwallet.space', s)).toBe(true);
    const same = payeeNote('acct', 'boase@bwalletx.com', { label: '$boase', pubkey: KEY }, s, []);
    expect(same?.firstTime).toBe(false);
    expect(same?.lookalike).toBeUndefined();
    expect(same?.fingerprint).toBe('02abab…abab');
    const other = payeeNote('acct', 'b0ase@bwalletx.com', { label: '$b0ase' }, s, []);
    expect(other?.firstTime).toBe(true);
    expect(other?.lookalike?.name).toBe('$boase');
  });
  test('contacts count for look-alikes but are trusted on exact match', () => {
    const s = mem();
    const contacts = [{ paymail: 'alice@bwalletx.com', label: '$alice' }];
    expect(payeeNote('acct', 'al1ce@bwalletx.com', undefined, s, contacts)?.lookalike?.name).toBe('$alice');
    expect(payeeNote('acct', 'alice@bwalletx.com', undefined, s, contacts)?.lookalike).toBeUndefined();
  });
  test('plain address with no name: no note', () => {
    expect(payeeNote('acct', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', undefined, mem(), [])).toBeUndefined();
  });
});

describe('payment to self (P0, 11 Nov 2026: 1¢ to own boase@bwalletx.com)', () => {
  const OWN = '03' + 'cd'.repeat(32);
  test('a name that resolves to this wallet\'s own identity key says "This is you", nothing else', () => {
    const s = mem();
    const n = payeeNote('acct', 'boase@bwalletx.com', { label: '$boase', pubkey: OWN.toUpperCase() }, s, [], OWN);
    expect(n?.self).toBe(true);
    expect(n?.firstTime).toBeUndefined();
    expect(n?.lookalike).toBeUndefined();
    expect(SELF_PAY_NOTE).toBe('This is you. Only the network fee will be spent.');
  });
  test('someone else, an unresolved name, or no own key: no self note', () => {
    const s = mem();
    expect(payeeNote('acct', 'alice@bwalletx.com', { label: '$alice', pubkey: KEY }, s, [], OWN)?.self).toBeUndefined();
    expect(payeeNote('acct', 'boase@bwalletx.com', { label: '$boase' }, s, [], OWN)?.self).toBeUndefined();
    expect(payeeNote('acct', 'boase@bwalletx.com', { label: '$boase', pubkey: OWN }, s, [])?.self).toBeUndefined();
  });
  test('⚠ an OpNS name whose key only the index vouches for never says "This is you" nor shows that key', () => {
    // The name's owner writes opns.idKey: an attacker sets it to the victim's own key while the BSV goes to him.
    const s = mem();
    const opns = {
      input: 'satchmo',
      target: '1Attacker',
      targetKind: 'address' as const,
      via: 'opns-owner' as const,
      displayName: 'satchmo',
      pubkey: OWN,
      opnsChecked: 'chain' as const,
      opnsKeySigned: false,
    };
    const meta = sendPayeeMeta(opns, 'satchmo');
    expect(meta.pubkey).toBeUndefined();
    const n = payeeNote('acct', opns.target, meta, s, [], OWN);
    expect(n?.self).toBeUndefined();
    expect(n?.fingerprint).toBeUndefined();
    expect(sendPayeeMeta({ ...opns, opnsChecked: 'index' }, 'satchmo').pubkey).toBeUndefined();
    // Checked on chain AND signed by that key: the key is the owner's own.
    expect(sendPayeeMeta({ ...opns, opnsKeySigned: true }, 'satchmo').pubkey).toBe(OWN);
    // A paymail keeps its key (its binding is checked elsewhere).
    const pm = { input: 'boase@bwalletx.com', target: 'boase@bwalletx.com', targetKind: 'paymail' as const };
    expect(sendPayeeMeta({ ...pm, via: 'p2p-paymail', pubkey: OWN, avatar: 'a.png' }, '$boase')).toEqual({
      input: 'boase@bwalletx.com',
      label: '$boase',
      avatar: 'a.png',
      pubkey: OWN,
    });
  });
  test('the confirm sheet shows the note and still offers Send (informational, never blocks)', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { SendConfirmation } = await import('../../../components/SendConfirmation');
    const { theme } = await import('../../../theme');
    const html = (self: boolean) =>
      renderToStaticMarkup(
        createElement(SendConfirmation, {
          show: true,
          theme,
          usdPerBsv: 50,
          lineItems: [
            {
              address: 'boase@bwalletx.com',
              amount: '0.00061088 BSV',
              sats: 61_088,
              payee: payeeNote(
                'acct',
                'boase@bwalletx.com',
                { label: '$boase', pubkey: self ? OWN : KEY },
                mem(),
                [],
                OWN,
              ),
            },
          ],
          totalSats: 61_088,
          onConfirm: () => undefined,
          onCancel: () => undefined,
        }),
      );
    // framer-motion decides "browser" once, at import: if an earlier test file in this process left a `document`
    // global, it builds projection nodes and checks `instanceof SVGElement`, which bun doesn't define. Give it one
    // for this render only, so the result doesn't depend on which files ran first.
    const g = globalThis as { SVGElement?: unknown };
    const hadSvg = 'SVGElement' in g;
    if (!hadSvg) g.SVGElement = class {};
    let mine: string;
    let theirs: string;
    try {
      mine = html(true);
      theirs = html(false);
    } finally {
      if (!hadSvg) delete g.SVGElement;
    }
    expect(mine).toContain(SELF_PAY_NOTE);
    expect(mine).not.toContain('First payment to');
    expect(mine).toMatch(/>Send</); // the Send button is there as always
    expect(theirs).not.toContain(SELF_PAY_NOTE);
  });
});

describe('OpNS names get the same warnings (b-Aware 899)', () => {
  test('canonPayee: paymail, OpNS name, nothing for addresses and keys', () => {
    expect(canonPayee('Boase@BWalletX.com')).toBe('boase@bwalletx.com');
    expect(canonPayee('Frog')).toBe('opns:frog');
    expect(canonPayee('1BoatSLRHtKNngkdXEeobR76b53LETtpyT')).toBe('');
    expect(canonPayee(KEY)).toBe('');
  });

  test('first payment to an OpNS name is flagged, then remembered', () => {
    const s = mem();
    expect(payeeNote('acct', 'frog', { label: 'frog' }, s, [])?.firstTime).toBe(true);
    recordPaid('acct', [{ paymail: 'frog', label: 'frog' }], 1, s);
    expect(hasPaid('acct', 'frog', s)).toBe(true);
    expect(payeeNote('acct', 'frog', { label: 'frog' }, s, [])?.firstTime).toBe(false);
  });

  // As the Send card does it: what is paid is the address the name resolved to.
  const sheetFor = (r: Parameters<typeof sendPayeeMeta>[0] & { target: string }, s: ReturnType<typeof mem>) => {
    notePending(r.target, sendPayeeMeta(r, r.input));
    return payeeNote('acct', r.target, pendingMeta(r.target), s, []);
  };
  const A = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
  const B = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
  // What a name led to is kept for the session: other test files run in this same one.
  afterAll(() => [A, B].forEach(forgetPending));
  const opns = (input: string, target: string) => ({ input, target, via: 'opns-owner' as const });

  test('paying a name by its address warns of a look-alike, and the name paid is remembered', () => {
    const s = mem();
    expect(sheetFor(opns('boase', A), s)?.firstTime).toBe(true);
    rememberSent('acct', [A], 1, s);
    expect(sheetFor(opns('boase', A), s)).toMatchObject({ firstTime: false, lookalike: undefined });
    const other = sheetFor(opns('b0ase', B), s);
    expect(other?.firstTime).toBe(true);
    expect(other?.lookalike?.name).toBe('boase');
    expect(loadRecents('acct', s)[0]).toEqual({ input: 'boase', label: 'boase', at: 1 });
  });

  test('so does a paymail whose host only gives an address; a bare address has no name to check', () => {
    const s = mem();
    recordPaid('acct', [{ paymail: 'boase@bwalletx.com', label: '$boase' }], 1, s);
    for (const input of ['$b0ase', 'b0ase@bwalletx.com'])
      expect(sheetFor({ input, target: A, via: 'paymail-address' }, s)?.lookalike?.name).toBe('$boase');
    expect(sheetFor({ input: A, target: A, via: 'address' }, s)).toMatchObject({
      firstTime: false,
      lookalike: undefined,
    });
  });

  test('an OpNS name shaped like someone already paid is a look-alike', () => {
    const s = mem();
    recordPaid('acct', [{ paymail: 'boase@bwalletx.com', label: '$boase' }], 1, s);
    expect(payeeNote('acct', 'b0ase', { label: 'b0ase' }, s, [])?.lookalike?.name).toBe('$boase');
    expect(lookalikeOf('b0ase', [{ paymail: 'b0ase', label: 'b0ase' }])).toBeNull();
  });
});
