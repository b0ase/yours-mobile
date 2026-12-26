import { describe, expect, test } from 'bun:test';
import type { AgreementPart } from './agreement';
import type { SealState } from './sealProof';
import {
  countFolders,
  canSeal,
  firstFolder,
  folderOf,
  listFolder,
  stateOf,
  statusLine,
  timeline,
  type AgreementItem,
} from './folders';

const ME = '02' + '1'.repeat(64);
const YOU = '03' + '2'.repeat(64);
const item = (o: {
  author?: string;
  signed?: string[];
  older?: string[];
  seal?: boolean;
  sealState?: SealState;
  archived?: boolean;
  at?: number;
  title?: string;
}): AgreementItem => ({
  part: {
    doc: {
      v: 1,
      id: `${o.at ?? 1}`.padStart(8, '0'),
      title: o.title ?? 'Doc',
      mime: 'text/plain',
      content: 'x',
      sha256: 'a'.repeat(64),
      author: o.author ?? ME,
      parties: [ME, YOU],
      createdAt: o.at ?? 1,
    },
    sigs: [...(o.signed ?? []), ...(o.older ?? [])].map((key, i) => ({
      key,
      svgSha256: '',
      svgPath: '',
      at: 10 + i,
      sig: '',
    })),
    ...(o.seal ? { seal: { txid: 'b'.repeat(64), at: 99, by: ME } } : {}),
  } as AgreementPart,
  signed: o.signed ?? [],
  older: o.older ?? [],
  sealState: o.sealState ?? (o.seal ? 'sealed' : 'none'),
  archived: !!o.archived,
});

describe('agreement folders', () => {
  test('a seal still to check, or not found, is never shown as sealed', () => {
    const both = { signed: [ME, YOU], seal: true };
    const wait = stateOf(item({ ...both, sealState: 'unchecked' }), ME);
    expect(wait.sealed).toBe(false);
    expect(statusLine(wait)).toBe('Signed by everyone · checking its seal on chain');
    expect(canSeal(wait)).toBe(false);
    const none = item({ ...both, sealState: 'notFound' });
    expect(statusLine(stateOf(none, ME))).toBe('Signed by everyone · ready to seal');
    expect(canSeal(stateOf(none, ME))).toBe(true);
    expect(folderOf(none, ME)).toBe('waiting');
    expect(timeline(none, () => 'x').at(-1)).toEqual({ label: 'Sealed on chain', at: null, done: false });
    expect(timeline(item({ ...both, sealState: 'unchecked' }), () => 'x').at(-1)!.label).toBe(
      'Checking its seal on chain',
    );
    // It can't be used to stop me being asked to sign.
    expect(folderOf(item({ author: YOU, seal: true, sealState: 'unchecked' }), ME)).toBe('needs');
  });

  test('state of an agreement', () => {
    const s = stateOf(item({ author: YOU, signed: [YOU] }), ME);
    expect(s).toMatchObject({ mine: false, needsMe: true, complete: false, sealed: false, waitingOn: [ME] });
    expect(statusLine(s)).toBe('Needs your signature');
    expect(statusLine(stateOf(item({ signed: [ME, YOU], seal: true }), ME))).toBe(
      'Signed by everyone · sealed on chain',
    );
  });

  test('older signatures are shown but never make an agreement complete', () => {
    const s = stateOf(item({ signed: [ME], older: [YOU] }), ME);
    expect(s).toMatchObject({ complete: false, waitingOn: [YOU] });
    const mine = stateOf(item({ older: [ME, YOU] }), ME);
    expect(mine).toMatchObject({ complete: false, iSigned: false, iSignedOlder: true, needsMe: true });
    expect(statusLine(mine)).toMatch(/^Sign again/);
    // Sealed already: it stays sealed, without "signed by everyone".
    expect(statusLine(stateOf(item({ older: [ME, YOU], seal: true }), ME))).toBe('Sealed on chain');
    expect(timeline(item({ older: [YOU] }), () => 'Ann')[1].label).toBe('Signed by Ann (older signature)');
  });

  test('every agreement is in exactly one folder', () => {
    expect(folderOf(item({ author: YOU }), ME)).toBe('needs');
    expect(folderOf(item({ signed: [ME] }), ME)).toBe('waiting');
    expect(folderOf(item({ signed: [ME, YOU] }), ME)).toBe('waiting');
    expect(folderOf(item({ signed: [ME, YOU], seal: true }), ME)).toBe('sealed');
    expect(folderOf(item({ seal: true, archived: true }), ME)).toBe('archive');
  });

  test('list: newest first, search by title; counts add up', () => {
    const items = [
      item({ at: 1, title: 'Old NDA', author: YOU }),
      item({ at: 3, title: 'Contract', seal: true }),
      item({ at: 2, title: 'New NDA', archived: true }),
      item({ at: 4, title: 'Lease', author: YOU }),
    ];
    expect(listFolder(items, 'needs', ME).map((i) => i.part.doc.title)).toEqual(['Lease', 'Old NDA']);
    expect(listFolder(items, 'needs', ME, 'nda').map((i) => i.part.doc.title)).toEqual(['Old NDA']);
    const c = countFolders(items, ME);
    expect(c).toEqual({ needs: 2, waiting: 0, sealed: 1, archive: 1 });
    expect(firstFolder(c)).toBe('needs');
    expect(firstFolder({ needs: 0, waiting: 0, sealed: 1, archive: 0 })).toBe('sealed');
  });

  test('timeline: sent, signed in order, still to sign, sealed', () => {
    const name = (k: string) => (k === ME ? 'you' : 'Ann');
    const t = timeline(item({ signed: [YOU, ME], seal: true }), name);
    expect(t.map((x) => x.label)).toEqual(['Sent by you', 'Signed by Ann', 'Signed by you', 'Sealed on chain']);
    expect(t[3].txid).toBe('b'.repeat(64));
    const open = timeline(item({ signed: [ME] }), name);
    expect(open.map((x) => [x.label, x.done])).toEqual([
      ['Sent by you', true],
      ['Signed by you', true],
      ['Signed by Ann', false],
      ['Sealed on chain', false],
    ]);
  });
});
