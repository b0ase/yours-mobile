import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, MessageCircle, Megaphone, Trash2 } from 'lucide-react';
import { useBackClose } from '../backStack';
import { useInPeek } from '../phone/pageEl';
import { ChatAvatar as Avatar } from './ChatAvatar';
import { listTimeLabel } from './messages';
import { loadChannel } from './channels';
import {
  CHANNEL_COPY,
  CHANNEL_POST_KINDS,
  CHANNEL_POST_MAX,
  canRemovePost,
  discussDraft,
  postErrorText,
  showComposer,
  type ChannelMe,
  type ChannelPage,
  type ChannelPost,
  type ChannelPostKind,
  type ChannelsApi,
} from './channelsApi';
import { BPulse } from '../../components/BPulse';

/**
 * A token's channel in the Chat tab (chat/channelsApi.ts): header with Follow, the posts newest first with "Load more",
 * "Discuss" on each post (the token's public room, with the post quoted in its composer), a composer only for those
 * who may post, and Remove for the issuer and admins (the agent on its own posts). Opened from Chat › Channels, a
 * holders room's "Channel" chip, or the Wallet token page (chat/ChannelLinks.tsx).
 *
 * Opening it never follows anything: the one call to `api.follow` is in onFollowTap, the Follow button's handler.
 * If the server has no channel here (not open yet), the screen closes itself and shows nothing (onHidden).
 */
const GOLD = 'var(--bw-accent-hi)';
const BG = '#010101';
const PANEL = '#121316';
const LINE = '#1f2127';
const MUTED = '#8a8f98';
const ELLIPSIS = 'overflow-hidden text-ellipsis whitespace-nowrap';

export interface ComposerState {
  text: string;
  kind: ChannelPostKind;
  busy: boolean;
  error: string;
}

/** The channel's face, without loading or effects (server-rendered in channels.test.ts). */
export const ChannelBody = ({
  page,
  me,
  myHandle,
  followBusy = false,
  loadingMore = false,
  confirming = null,
  composer,
  onFollowTap,
  onDiscuss,
  onRemove,
  onLoadMore,
  onComposer,
  onSubmit,
  onBack,
}: {
  page: ChannelPage;
  me: ChannelMe | null;
  myHandle: string | null;
  followBusy?: boolean;
  loadingMore?: boolean;
  /** The post whose Remove was tapped once (the second tap removes it). */
  confirming?: string | null;
  composer: ComposerState;
  onFollowTap: () => void;
  onDiscuss: (post: ChannelPost) => void;
  onRemove: (post: ChannelPost) => void;
  onLoadMore: () => void;
  onComposer: (next: Partial<ComposerState>) => void;
  onSubmit: () => void;
  onBack: () => void;
}) => {
  const { channel, posts, nextCursor } = page;
  const following = !!me?.following;
  return (
    <>
      <div
        className="flex items-center gap-3 px-2 pb-2 shrink-0"
        style={{
          paddingTop: 8,
          background: 'linear-gradient(180deg, #16140c 0%, #0b0b0b 100%)',
          borderBottom: `1px solid ${LINE}`,
        }}
      >
        <button onClick={onBack} className="p-2 rounded-full active:opacity-60" aria-label="Back">
          <ArrowLeft size={22} color={GOLD} />
        </button>
        <Avatar title={channel.name} size={38} src={channel.avatar} issuer={channel.issuer} place="full" />
        <div className="flex-1 min-w-0">
          <div className={`text-[15px] font-semibold text-white ${ELLIPSIS}`}>{CHANNEL_COPY.title(channel.name)}</div>
          <div className={`flex items-center gap-1 text-[11px] ${ELLIPSIS}`} style={{ color: MUTED }}>
            <Megaphone size={11} className="shrink-0" />
            {CHANNEL_COPY.label}
            {channel.followers !== null ? ` · ${CHANNEL_COPY.followers(channel.followers)}` : ''}
          </div>
        </div>
        <button
          type="button"
          onClick={onFollowTap}
          disabled={followBusy || !me?.signedIn}
          data-testid="channel-follow"
          className="mr-2 shrink-0 rounded-full px-3 py-1.5 text-xs font-bold disabled:opacity-50"
          style={following ? { border: `1px solid ${GOLD}`, color: GOLD } : { background: GOLD, color: '#1a1300' }}
        >
          {!me?.signedIn ? CHANNEL_COPY.signInToFollow : following ? CHANNEL_COPY.following : CHANNEL_COPY.follow}
        </button>
      </div>

      <div className="flex-1 overflow-y-auto">
        <p className="px-4 pt-3 pb-1 text-[12px]" style={{ color: MUTED }}>
          {CHANNEL_COPY.about}
        </p>
        {!channel.discuss && posts.length > 0 && (
          <p className="px-4 pb-1 text-[12px]" style={{ color: MUTED }}>
            {CHANNEL_COPY.noPublicRoom}
          </p>
        )}
        {posts.length === 0 && (
          <p className="px-4 pt-6 text-center text-sm" style={{ color: MUTED }}>
            {CHANNEL_COPY.empty}
          </p>
        )}
        <ul className="w-full">
          {posts.map((p) => {
            const removable = canRemovePost(me, p, myHandle);
            return (
              <li key={p.id} className="mx-3 my-2 rounded-2xl px-3 py-3" style={{ background: PANEL }}>
                <div className="flex items-baseline gap-2 text-[12px]">
                  <span className={`font-semibold text-white ${ELLIPSIS}`}>
                    {p.author.display || `$${p.author.handle}`}
                  </span>
                  {p.kind !== 'post' && (
                    <span
                      className="shrink-0 rounded-full px-2 py-[1px] text-[10px] font-bold"
                      style={{ background: '#2a2208', color: GOLD, border: '1px solid #3a2f0c' }}
                    >
                      {CHANNEL_COPY.kinds[p.kind]}
                    </span>
                  )}
                  <span className="ml-auto shrink-0 text-[11px]" style={{ color: MUTED }}>
                    {listTimeLabel(p.createdAt)}
                  </span>
                </div>
                <div className="mt-1 whitespace-pre-wrap break-words text-[14px] text-white">{p.text}</div>
                <div className="mt-2 flex items-center gap-2">
                  {channel.discuss && (
                    <button
                      type="button"
                      onClick={() => onDiscuss(p)}
                      title={CHANNEL_COPY.discussTitle}
                      className="inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-bold active:opacity-60"
                      style={{ border: `1px solid ${LINE}`, color: GOLD }}
                    >
                      <MessageCircle size={12} /> {CHANNEL_COPY.discuss}
                    </button>
                  )}
                  {removable && (
                    <button
                      type="button"
                      onClick={() => onRemove(p)}
                      data-testid="channel-remove"
                      className="ml-auto inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-bold active:opacity-60"
                      style={{ color: confirming === p.id ? '#F97066' : MUTED }}
                    >
                      <Trash2 size={12} /> {confirming === p.id ? CHANNEL_COPY.removeConfirm : CHANNEL_COPY.remove}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {nextCursor && (
          <div className="flex justify-center py-3">
            <button
              type="button"
              onClick={onLoadMore}
              disabled={loadingMore}
              className="rounded-full px-4 py-1.5 text-xs font-bold disabled:opacity-50"
              style={{ border: `1px solid ${LINE}`, color: GOLD }}
            >
              {loadingMore ? '…' : CHANNEL_COPY.loadMore}
            </button>
          </div>
        )}
      </div>

      {showComposer(me) && (
        <div
          data-testid="channel-composer"
          className="shrink-0 px-3 pt-2 pb-3"
          style={{ background: '#0b0b0b', borderTop: `1px solid ${LINE}` }}
        >
          <div className="mb-2 flex gap-1">
            {CHANNEL_POST_KINDS.map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => onComposer({ kind: k })}
                className="rounded-full px-3 py-1 text-[11px] font-bold"
                style={
                  composer.kind === k
                    ? { background: GOLD, color: '#1a1300' }
                    : { border: `1px solid ${LINE}`, color: MUTED }
                }
              >
                {CHANNEL_COPY.kinds[k]}
              </button>
            ))}
          </div>
          <div className="flex items-end gap-2">
            <textarea
              value={composer.text}
              onChange={(e) => onComposer({ text: e.target.value, error: '' })}
              maxLength={CHANNEL_POST_MAX}
              rows={2}
              placeholder={CHANNEL_COPY.composerPlaceholder}
              className="flex-1 resize-none rounded-2xl px-3 py-2 text-sm text-white outline-none"
              style={{ background: PANEL, border: `1px solid ${LINE}` }}
            />
            <button
              type="button"
              onClick={onSubmit}
              disabled={composer.busy || !composer.text.trim()}
              className="shrink-0 rounded-full px-4 py-2 text-sm font-bold disabled:opacity-40"
              style={{ background: GOLD, color: '#1a1300' }}
            >
              {composer.busy ? '…' : CHANNEL_COPY.post}
            </button>
          </div>
          {composer.error && <div className="mt-1 text-xs text-[#F97066]">{composer.error}</div>}
        </div>
      )}
    </>
  );
};

const EMPTY_COMPOSER: ComposerState = { text: '', kind: 'post', busy: false, error: '' };

export const ChannelScreen = ({
  api,
  ticker,
  myHandle,
  onBack,
  onHidden,
  onDiscuss,
  onFollowChange,
}: {
  api: ChannelsApi;
  ticker: string;
  myHandle: string | null;
  onBack: () => void;
  /** The server has no channel here (not open yet): close without a word. */
  onHidden: () => void;
  /** Open the token's public room with this draft in its composer. */
  onDiscuss: (room: { ticker: string; name: string }, draft: string) => void;
  /** After my own Follow / Unfollow tap, so Chat › Channels can refresh. */
  onFollowChange?: (following: boolean) => void;
}) => {
  useBackClose(true, onBack);
  const offScreen = useInPeek();
  const [page, setPage] = useState<ChannelPage | null>(null);
  const [me, setMe] = useState<ChannelMe | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [followBusy, setFollowBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [composer, setComposer] = useState<ComposerState>(EMPTY_COMPOSER);
  const hiddenRef = useRef(onHidden);
  hiddenRef.current = onHidden;

  const load = useCallback(() => {
    let live = true;
    setState('loading');
    loadChannel(api, ticker)
      .then((r) => {
        if (!live) return;
        if (!r.page) return hiddenRef.current();
        setPage(r.page);
        setMe(r.me);
        setState('ready');
      })
      .catch(() => live && setState('error'));
    return () => {
      live = false;
    };
  }, [api, ticker]);
  useEffect(load, [load]);

  /** ⚠ The only place the wallet follows a channel: the person's own tap. */
  const onFollowTap = async () => {
    if (!me?.signedIn || followBusy) return;
    setFollowBusy(true);
    const want = !me.following;
    try {
      const now = want ? await api.follow(ticker) : await api.unfollow(ticker);
      setMe((cur) => (cur ? { ...cur, following: now } : cur));
      if (now !== me.following)
        setPage((cur) =>
          cur && cur.channel.followers !== null
            ? { ...cur, channel: { ...cur.channel, followers: Math.max(0, cur.channel.followers + (now ? 1 : -1)) } }
            : cur,
        );
      onFollowChange?.(now);
    } catch {
      /* unchanged; the button stays as it was */
    } finally {
      setFollowBusy(false);
    }
  };

  const onLoadMore = async () => {
    if (!page?.nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const more = await api.page(ticker, { before: page.nextCursor });
      if (more)
        setPage((cur) => {
          if (!cur) return cur;
          const seen = new Set(cur.posts.map((p) => p.id));
          return {
            ...cur,
            posts: [...cur.posts, ...more.posts.filter((p) => !seen.has(p.id))],
            nextCursor: more.nextCursor,
          };
        });
    } catch {
      /* the button stays; tap again */
    } finally {
      setLoadingMore(false);
    }
  };

  const onRemove = async (post: ChannelPost) => {
    if (confirming !== post.id) return setConfirming(post.id);
    setConfirming(null);
    try {
      await api.remove(ticker, post.id);
      setPage((cur) => (cur ? { ...cur, posts: cur.posts.filter((p) => p.id !== post.id) } : cur));
    } catch {
      /* still there; nothing changed */
    }
  };

  const onSubmit = async () => {
    const text = composer.text.trim();
    if (!text || composer.busy) return;
    setComposer((c) => ({ ...c, busy: true, error: '' }));
    try {
      const post = await api.post(ticker, text, composer.kind);
      setPage((cur) => (cur ? { ...cur, posts: [post, ...cur.posts] } : cur));
      setComposer(EMPTY_COMPOSER);
    } catch (e) {
      setComposer((c) => ({ ...c, busy: false, error: postErrorText(e) }));
    }
  };

  const discuss = (post: ChannelPost) => {
    if (page?.channel.discuss) onDiscuss(page.channel.discuss, discussDraft(page.channel.ticker, post));
  };

  return createPortal(
    <div
      className="bw-channel-view fixed z-[115] flex flex-col"
      data-channel={ticker}
      style={{
        display: offScreen ? 'none' : undefined,
        left: 'var(--ww-conv-left, 0px)',
        right: 'var(--ww-conv-right, 0px)',
        top: 'calc(var(--wallet-inset-top, 0px) + var(--ww-conv-top, 3.5rem))',
        bottom: 'calc(env(safe-area-inset-bottom) + var(--dock-h, 3.75rem) + var(--ww-conv-bottom, 0px))',
        background: BG,
      }}
    >
      {state === 'ready' && page ? (
        <ChannelBody
          page={page}
          me={me}
          myHandle={myHandle}
          followBusy={followBusy}
          loadingMore={loadingMore}
          confirming={confirming}
          composer={composer}
          onFollowTap={() => void onFollowTap()}
          onDiscuss={discuss}
          onRemove={(p) => void onRemove(p)}
          onLoadMore={() => void onLoadMore()}
          onComposer={(next) => setComposer((c) => ({ ...c, ...next }))}
          onSubmit={() => void onSubmit()}
          onBack={onBack}
        />
      ) : (
        <>
          <div className="flex items-center gap-3 px-2 py-2 shrink-0" style={{ borderBottom: `1px solid ${LINE}` }}>
            <button onClick={onBack} className="p-2 rounded-full active:opacity-60" aria-label="Back">
              <ArrowLeft size={22} color={GOLD} />
            </button>
            <span className="text-[15px] font-semibold text-white">{CHANNEL_COPY.label}</span>
          </div>
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
            {state === 'loading' ? (
              <BPulse size={20} />
            ) : (
              <>
                <p className="text-sm" style={{ color: MUTED }}>
                  {CHANNEL_COPY.loadError}
                </p>
                <button onClick={() => void load()} className="text-sm underline" style={{ color: GOLD }}>
                  Try again
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>,
    document.body,
  );
};
