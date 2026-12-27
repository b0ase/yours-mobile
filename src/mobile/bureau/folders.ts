import type { AgreementPart } from './agreement';
import type { SealState } from './sealProof';

/**
 * bMail › Agreements folders (owner, 18 Oct 2026): four, each one place an agreement can be, so the counts add up.
 *   needs    I am a party and have not signed
 *   waiting  I signed (or don't sign); someone else still has to, or everyone has and it is not sealed yet
 *   sealed   the hashes-only receipt was found on chain (sealProof.ts)
 *   archive  put away by me (only here)
 */
export type FolderId = 'needs' | 'waiting' | 'sealed' | 'archive';

export const FOLDERS: { id: FolderId; label: string }[] = [
  { id: 'needs', label: 'Needs my signature' },
  { id: 'waiting', label: 'Waiting on others' },
  { id: 'sealed', label: 'Sealed' },
  { id: 'archive', label: 'Archive' },
];

export type AgreementItem = {
  part: AgreementPart;
  /** Keys whose signature verified and covers the title, author and signers shown. Only these count as signed. */
  signed: string[];
  /** Keys with an older signature: it verified, but for the document's contents only. */
  older: string[];
  /** What the check on chain said about the seal. Only 'sealed' is ever shown as sealed. */
  sealState: SealState;
  archived: boolean;
};

export type ItemState = {
  mine: boolean;
  iSigned: boolean;
  /** I signed, but with an older signature. */
  iSignedOlder: boolean;
  needsMe: boolean;
  complete: boolean;
  sealed: boolean;
  sealState: SealState;
  waitingOn: string[];
};

export const stateOf = (it: AgreementItem, me: string): ItemState => {
  const { doc } = it.part;
  const sealed = it.sealState === 'sealed';
  const waitingOn = doc.parties.filter((p) => !it.signed.includes(p));
  const iSigned = it.signed.includes(me);
  return {
    mine: doc.author === me,
    iSigned,
    iSignedOlder: !iSigned && it.older.includes(me),
    needsMe: doc.parties.includes(me) && !iSigned && !sealed,
    complete: waitingOn.length === 0,
    sealed,
    sealState: it.sealState,
    waitingOn,
  };
};

export const folderOf = (it: AgreementItem, me: string): FolderId => {
  if (it.archived) return 'archive';
  const s = stateOf(it, me);
  return s.sealed ? 'sealed' : s.needsMe ? 'needs' : 'waiting';
};

export const listFolder = (items: AgreementItem[], f: FolderId, me: string, q = ''): AgreementItem[] => {
  const text = q.trim().toLowerCase();
  return items
    .filter((it) => folderOf(it, me) === f && (!text || it.part.doc.title.toLowerCase().includes(text)))
    .sort((a, b) => b.part.doc.createdAt - a.part.doc.createdAt);
};

export const countFolders = (items: AgreementItem[], me: string): Record<FolderId, number> => {
  const c: Record<FolderId, number> = { needs: 0, waiting: 0, sealed: 0, archive: 0 };
  for (const it of items) c[folderOf(it, me)]++;
  return c;
};

/** The folder to open first: whatever needs me, else the first one with anything in it. */
export const firstFolder = (c: Record<FolderId, number>): FolderId =>
  (['needs', 'waiting', 'sealed'] as const).find((f) => c[f] > 0) ?? 'needs';

export const SEAL_UNCHECKED = 'Checking its seal on chain';
export const SEAL_NOT_FOUND = 'Its seal was not found on chain';

/** Everyone has signed: can it be sealed now? Not while a seal it may already have is still being checked. */
export const canSeal = (s: ItemState): boolean => s.complete && !s.sealed && s.sealState !== 'unchecked';

/** One line under the title, in words the record supports. */
export const statusLine = (s: ItemState): string =>
  s.sealed
    ? s.complete
      ? 'Signed by everyone · sealed on chain'
      : 'Sealed on chain'
    : s.complete
      ? s.sealState === 'unchecked'
        ? `Signed by everyone · ${SEAL_UNCHECKED.toLowerCase()}`
        : 'Signed by everyone · ready to seal'
      : s.needsMe
        ? s.iSignedOlder
          ? 'Sign again: your older signature does not cover the title or signers'
          : 'Needs your signature'
        : `Waiting on ${s.waitingOn.length} signature${s.waitingOn.length === 1 ? '' : 's'}`;

export type TimelineStep = { label: string; at: number | null; done: boolean; txid?: string };

/** sent → signed by each party (in signing order, then the ones still to sign) → sealed. */
export const timeline = (it: AgreementItem, name: (key: string) => string): TimelineStep[] => {
  const { doc, sigs, seal } = it.part;
  const ok = sigs.filter((s) => it.signed.includes(s.key) || it.older.includes(s.key)).sort((a, b) => a.at - b.at);
  const todo = doc.parties.filter((p) => !ok.some((s) => s.key === p));
  return [
    { label: `Sent by ${name(doc.author)}`, at: doc.createdAt, done: true },
    ...ok.map((s) => ({
      label: `Signed by ${name(s.key)}${it.older.includes(s.key) ? ' (older signature)' : ''}`,
      at: s.at,
      done: true,
    })),
    ...todo.map((k) => ({ label: `Signed by ${name(k)}`, at: null, done: false })),
    // No time: a copy's own word for when it was sealed proves nothing. The transaction's page has it.
    seal && it.sealState === 'sealed'
      ? { label: 'Sealed on chain', at: null, done: true, txid: seal.txid }
      : { label: it.sealState === 'unchecked' ? SEAL_UNCHECKED : 'Sealed on chain', at: null, done: false },
  ];
};
