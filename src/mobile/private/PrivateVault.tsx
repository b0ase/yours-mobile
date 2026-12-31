import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { WalletInterface } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import {
  listPrivateMedia,
  planReveal,
  revealMany,
  revealStoppedMessage,
  planToReveal,
  readPublicCopies,
  type PrivateItem,
  type PublicCopies,
} from './privateMint';
import { revealBlockedMessage } from './location';
import { revealsInline } from './records';
import { onMinted } from '../mint/mint';

/**
 * One private item, decrypted in memory, with an object URL for its preview (revoked on unmount). `publicCopy`: the
 * transaction of a public copy, when one is known.
 */
export type PrivatePiece = PrivateItem & { url: string; publicCopy?: string };

const PAGE = 50;
export const PRIVATE_LIST_ERROR = "Couldn't read your private items. They are still on chain. Try again later.";

/**
 * Your private media (spec §9.5), decrypted on this device only, plus the public copies the
 * wallet knows of. Nothing decrypted is written to storage.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the hook and its vault ship together
export function usePrivateMedia(ctx: OneSatContext): {
  items: PrivatePiece[];
  loading: boolean;
  /** The list couldn't be read, so an empty one means nothing. */
  error: string;
  reload: () => void;
  /** There are older ones than those shown; `loadMore` opens the next page of them. */
  hasMore: boolean;
  loadMore: () => void;
} {
  const [opened, setOpened] = useState<(PrivateItem & { url: string })[]>([]);
  const [copies, setCopies] = useState<PublicCopies | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [limit, setLimit] = useState(PAGE);
  const [hasMore, setHasMore] = useState(false);
  const loadMore = useCallback(() => setLimit((n) => n + PAGE), []);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => onMinted(reload), [reload]);
  useEffect(() => {
    let live = true;
    const wallet = ctx.wallet as WalletInterface;
    setLoading(true);
    (async () => {
      const read = await listPrivateMedia(wallet, limit).catch((e) => {
        console.warn('[private] the list could not be read:', e);
        return null;
      });
      if (!read) {
        // What was already open stays open.
        if (live) {
          setError(PRIVATE_LIST_ERROR);
          setLoading(false);
        }
        return;
      }
      if (!live) return;
      setError('');
      setOpened((old) => {
        old.forEach((o) => URL.revokeObjectURL(o.url));
        return read.items.map((i) => ({
          ...i,
          url: URL.createObjectURL(new Blob([i.file], { type: i.header.mime })),
        }));
      });
      setHasMore(read.more);
      setLoading(false);
      if (!read.items.length) return;
      // Filled in after: the list never waits for it. When it can't be read, nothing is said about public copies.
      const found = await readPublicCopies(wallet).catch((e) => {
        console.warn('[private] public copies could not be looked up:', e);
        return null;
      });
      if (live && found) setCopies(found);
    })();
    return () => {
      live = false;
    };
  }, [ctx, tick, limit]);
  useEffect(() => () => opened.forEach((o) => URL.revokeObjectURL(o.url)), [opened]);
  const items = useMemo(() => opened.map((i) => ({ ...i, publicCopy: copies?.of(i) })), [opened, copies]);
  return { items, loading, error, reload, hasMore, loadMore };
}

const items1 = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;

const howRevealed = (i: PrivateItem) =>
  revealsInline(i.header.mime, i.header.bytes)
    ? 'It goes out as one public bChat post with the file in it.'
    : 'The file is inscribed in clear as a normal public ordinal, then a public bChat post points to it.';

/**
 * Reveal one item, or all of a list (one after another). One-way, with a plain warning. Posts are signed with your
 * bChatX posting identity, like any bChatX post. Items with (possible) location metadata are never sent (P0, CEO
 * ruling 5 Nov 2026): a single one is refused with the reason; "Reveal all" lists them and reveals only the rest.
 */
export const RevealSheet = ({
  ctx,
  items,
  onClose,
  onDone,
}: {
  ctx: OneSatContext;
  items: PrivatePiece[];
  onClose: () => void;
  onDone: () => void;
}) => {
  const { ok, blocked } = useMemo(() => planReveal(items.filter((i) => !i.publicCopy)), [items]);
  const total = ok.length + blocked.length;
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(0);
  const [error, setError] = useState('');
  const go = async () => {
    let sending = ok.length;
    setBusy(true);
    setError('');
    try {
      // Checked at the press: one that has a public copy, or may have, is never paid for twice.
      const now = await planToReveal(ctx.wallet as WalletInterface, ok).catch(() => null);
      if (!now) return setError("Couldn't check. Try again.");
      sending = now.items.length;
      // revealMany re-checks every item and sends nothing for a blocked one.
      await revealMany(ctx, now.items, { onEach: (n) => setDone(n) });
      onDone();
      const left = [
        ...(now.already ? [`${items1(now.already)} already had a public copy`] : []),
        ...(now.unsure ? [`an earlier try for ${items1(now.unsure)} may still go out`] : []),
      ];
      if (left.length) return setError(`Nothing was sent for some: ${left.join(', and ')}.`);
      onClose();
    } catch (e) {
      setError(revealStoppedMessage(e, sending));
      onDone();
    } finally {
      setBusy(false);
    }
  };
  const single = total === 1;
  const one = single ? (ok[0] ?? blocked[0].item) : null;
  const oneBlocked = single ? (blocked[0] ?? null) : null;
  return createPortal(
    <div className="fixed inset-0 z-[450] flex items-end justify-center" style={{ background: 'rgba(0,0,0,0.6)' }}>
      <div
        className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-t-2xl p-4 flex flex-col gap-3 text-sm"
        style={{ background: '#17191E', color: '#fff', paddingBottom: 'calc(16px + env(safe-area-inset-bottom))' }}
        role="dialog"
        aria-label="Reveal"
      >
        <b className="text-lg" style={{ color: 'var(--bw-accent-hi)' }}>
          {one
            ? oneBlocked
              ? `"${one.header.name}" can't be revealed`
              : `Make "${one.header.name}" public?`
            : `Make ${items1(ok.length)} public?`}
        </b>
        {one && /^image\//.test(one.header.mime) && (
          <img src={one.url} alt="" className="w-full max-h-48 object-contain rounded-xl" />
        )}
        {oneBlocked ? (
          <p className="m-0" role="alert" style={{ color: 'var(--bw-lt-text, #FFB020)' }}>
            {revealBlockedMessage(oneBlocked.item.header.mime, oneBlocked.verdict)}
          </p>
        ) : (
          <>
            <p className="m-0" style={{ color: 'var(--bw-lt-text, #FFB020)' }}>
              This can't be undone. Once revealed, anyone can see it on chain, for good. Your encrypted copy stays as it
              is.
            </p>
            <p className="m-0 text-xs" style={{ color: '#bbb' }}>
              {one ? howRevealed(one) : 'Each one goes out as its own public bChat post.'} Network fees apply, as for
              any post or mint. Your wallet shows the fee before each one is sent.
            </p>
          </>
        )}
        {!single && ok.length > 0 && <Thumbs label={`Will be made public (${ok.length})`} items={ok} />}
        {!single && blocked.length > 0 && (
          <div className="flex flex-col gap-1" role="alert">
            <Thumbs label={`Can't be revealed (${blocked.length}): location data`} items={blocked.map((b) => b.item)} />
            <p className="m-0 text-xs" style={{ color: 'var(--bw-lt-text, #FFB020)' }}>
              {blocked.length === 1 ? 'This item contains' : 'These items contain'} location data (where it was taken).
              Revealing would publish that for good. Location removal is coming soon; until then{' '}
              {blocked.length === 1
                ? 'it stays encrypted and nothing is sent for it'
                : 'they stay encrypted and nothing is sent for them'}
              .
            </p>
          </div>
        )}
        {busy && (
          <p className="m-0 text-xs" style={{ color: '#bbb' }} aria-live="polite">
            Revealing {done + 1} of {ok.length}…
          </p>
        )}
        {error && <p style={{ color: '#ff6b6b' }}>{error}</p>}
        {ok.length > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void go()}
            className="h-11 rounded-xl font-bold border-0 cursor-pointer"
            style={{ background: 'linear-gradient(135deg, #FFE27A, #E0A800)', color: '#1a1400' }}
          >
            {one ? 'Reveal: make it public' : `Reveal ${items1(ok.length)}: make public`}
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={onClose}
          className="h-11 rounded-xl font-bold border bg-transparent cursor-pointer"
          style={{ borderColor: '#3a2f0c', color: '#ccc' }}
        >
          {ok.length ? "Don't reveal" : 'Close'}
        </button>
      </div>
    </div>,
    document.body,
  );
};

/** A labelled row of item thumbnails with names (images previewed; other kinds by type). */
const Thumbs = ({ label, items }: { label: string; items: PrivatePiece[] }) => (
  <div className="flex flex-col gap-1">
    <span className="text-xs font-bold" style={{ color: '#ddd' }}>
      {label}
    </span>
    <ul className="m-0 p-0 list-none flex flex-wrap gap-2">
      {items.map((i) => (
        <li key={i.outpoint} className="flex w-16 flex-col items-center gap-1">
          {/^image\//.test(i.header.mime) ? (
            <img src={i.url} alt="" className="h-16 w-16 rounded-lg object-cover" />
          ) : (
            <span
              className="flex h-16 w-16 items-center justify-center rounded-lg text-[10px]"
              style={{ background: '#22252c', color: '#bbb' }}
            >
              {i.header.mime.split('/')[0]}
            </span>
          )}
          <span
            className="w-16 overflow-hidden text-ellipsis whitespace-nowrap text-[10px]"
            style={{ color: '#bbb' }}
            title={i.header.name}
          >
            {i.header.name}
          </span>
        </li>
      ))}
    </ul>
  </div>
);
