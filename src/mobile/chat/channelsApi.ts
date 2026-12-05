/**
 * Token channels (bit-sign PR #844, lib/token-channel-*.ts; owner RB, 5 Dec 2026: "just go for it").
 *
 * Every token has three separate things: its CHANNEL (one-way: the issuer, the admins they name and the token's agent
 * post; anyone reads and may follow), its PUBLIC ROOM (two-way; a channel post's "Discuss" goes there) and its HOLDERS
 * ROOM (gated). This module is the channel's server calls, the parsers for what comes back, and the few rules the
 * screen needs (chat/ChannelScreen.tsx, chat/ChannelLinks.tsx).
 *
 *   GET    /api/public/channels/<T>?limit=&before=   the channel and its posts, newest first (public, no auth)
 *   GET    /api/bitsign/channels/<T>/me               { signedIn, following, role, canPost, canManage?, admins? }
 *   POST   /api/bitsign/channels/<T>/posts            { text, kind? } → 201 { post }
 *   DELETE /api/bitsign/channels/<T>/posts/<id>
 *   POST   /api/bitsign/channels/<T>/follow           → { following: true, ticker }
 *   DELETE /api/bitsign/channels/<T>/follow           → { following: false, ticker }
 *   GET    /api/bitsign/channels/following            → { channels: [...] }
 *
 * ⚠ FOLLOWING IS NEVER AUTOMATIC. `follow` is called only from the Follow button (ChannelScreen's onFollowTap);
 * loading, opening, holding the token or joining a room never follows anything. channels.test.ts checks this.
 *
 * Not live yet: until bit-sign deploys the routes (404) and runs the migration (503 channels_not_ready), every read
 * answers null and the channel UI stays hidden, with no error shown (`noteNotReady`).
 */
import { BCHAT_ORIGIN, ChatApiError } from './api';

export type ChannelRole = 'issuer' | 'admin' | 'agent';
export type ChannelPostKind = 'post' | 'drop' | 'space';
export const CHANNEL_POST_KINDS: readonly ChannelPostKind[] = ['post', 'drop', 'space'];
/** bit-sign POST_MAX / PAGE_MAX. */
export const CHANNEL_POST_MAX = 2000;
export const CHANNEL_PAGE_MAX = 50;

export interface TokenChannel {
  ticker: string;
  name: string;
  avatar: string | null;
  href: string;
  tokenHref: string;
  issuer: string | null;
  /** The token's public room, where a post is discussed; null when it has none. */
  discuss: { ticker: string; name: string } | null;
  followers: number | null;
}

export interface ChannelPost {
  id: string;
  author: { handle: string; display: string | null; role: ChannelRole | null };
  kind: ChannelPostKind;
  text: string;
  createdAt: string;
}

export interface ChannelPage {
  channel: TokenChannel;
  posts: ChannelPost[];
  /** Pass as `before` for the next (older) page; null at the end. */
  nextCursor: string | null;
}

export interface ChannelMe {
  signedIn: boolean;
  following: boolean;
  role: ChannelRole | null;
  canPost: boolean;
  canManage: boolean;
  admins: string[];
}

export interface FollowedChannel {
  ticker: string;
  name: string;
  avatar: string | null;
  href: string;
  tokenHref: string;
  issuer: string | null;
  followedAt: string;
}

/** Every string the channel shows (bit-sign CHANNEL_COPY). Channel, room and token stay separate words. */
export const CHANNEL_COPY = Object.freeze({
  label: 'Channel',
  section: 'Channels',
  title: (name: string) => `${name} channel`,
  about:
    'Announcements from the issuer. Anyone can follow and read. Only the issuer, the people they name and the token’s agent can post.',
  follow: 'Follow',
  following: 'Following',
  unfollow: 'Unfollow',
  discuss: 'Discuss',
  discussTitle: 'Talk about this post in the public room',
  noPublicRoom: 'This token has no public room yet, so posts can’t be discussed here.',
  empty: 'No posts yet.',
  composerPlaceholder: 'Write to everyone who follows this channel',
  post: 'Post',
  remove: 'Remove',
  removeConfirm: 'Remove this post?',
  signInToFollow: 'Sign in to follow',
  loadMore: 'Load more',
  loadError: 'This channel didn’t load. Try again.',
  postError: 'That didn’t post. Try again.',
  notAPoster: 'Only the issuer, the admins they name and the token’s agent can post in this channel.',
  rateLimited: 'That’s a lot of posts. Try again in a few minutes.',
  kinds: { post: 'Post', drop: 'Drop', space: 'Space alert' } as Readonly<Record<ChannelPostKind, string>>,
  followers: (n: number) => `${n} follower${n === 1 ? '' : 's'}`,
});

/** What the module needs from the bChat client (BchatClient.request): one authenticated (or public) JSON call. */
export type ChannelsCaller = (
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
  auth?: boolean,
) => Promise<unknown>;

const bare = (t: string) => t.trim().replace(/^\$/, '');
export const publicChannelPath = (ticker: string) => `/api/public/channels/${encodeURIComponent(bare(ticker))}`;
const channelPath = (ticker: string) => `/api/bitsign/channels/${encodeURIComponent(bare(ticker))}`;
export const FOLLOWING_PATH = '/api/bitsign/channels/following';

// ── Not ready: hide everything, say nothing ─────────────────────────────────────────────────

/** How long the channel UI stays hidden after the server said it has no channels (then it asks again). */
export const NOT_READY_MS = 10 * 60_000;
let hiddenUntil = 0;

/** True while the server is known to have no channels (routes not deployed, or the migration not run). */
export const channelsHidden = (now = Date.now()) => now < hiddenUntil;
export const noteNotReady = (now = Date.now()) => {
  hiddenUntil = now + NOT_READY_MS;
};
/** Tests only. */
export const resetChannelsGate = () => {
  hiddenUntil = 0;
};

const codeOf = (data: unknown): string => {
  const c = (data as { error?: unknown } | null)?.error;
  return typeof c === 'string' ? c : '';
};

/**
 * Should this refusal hide the channel UI? 503 (`channels_not_ready`) and a 404 without bit-sign's JSON `not_found`
 * (the route itself is missing) hide it everywhere for a while; a JSON `not_found` 404 means this one ticker is not a
 * token's room, so only that channel is hidden.
 */
export const isChannelsUnavailable = (e: unknown): boolean =>
  e instanceof ChatApiError && (e.status === 503 || e.status === 404);
const noteIfServerWide = (e: unknown) => {
  if (!(e instanceof ChatApiError)) return;
  if (e.status === 503 || (e.status === 404 && codeOf(e.data) !== 'not_found')) noteNotReady();
};

// ── Parsers ────────────────────────────────────────────────────────────────────────────────

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown) => (typeof v === 'string' && v ? v : null);
const httpsOrNull = (v: unknown) => {
  const s = str(v);
  return /^https:\/\//.test(s) ? s : null;
};
const role = (v: unknown): ChannelRole | null => (v === 'issuer' || v === 'admin' || v === 'agent' ? v : null);
const kind = (v: unknown): ChannelPostKind =>
  CHANNEL_POST_KINDS.includes(v as ChannelPostKind) ? (v as ChannelPostKind) : 'post';

export function parseChannel(v: unknown): TokenChannel | null {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || !str(o.ticker)) return null;
  const d = o.discuss as Record<string, unknown> | null | undefined;
  const followers = o.followers;
  return {
    ticker: str(o.ticker),
    name: str(o.name) || `$${str(o.ticker)}`,
    avatar: httpsOrNull(o.avatar),
    href: str(o.href),
    tokenHref: str(o.tokenHref),
    issuer: strOrNull(o.issuer),
    discuss: d && str(d.ticker) ? { ticker: str(d.ticker), name: str(d.name) || `$${str(d.ticker)}` } : null,
    followers: typeof followers === 'number' && Number.isFinite(followers) && followers >= 0 ? followers : null,
  };
}

export function parsePost(v: unknown): ChannelPost | null {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || !str(o.id) || !str(o.text)) return null;
  const a = (o.author ?? {}) as Record<string, unknown>;
  return {
    id: str(o.id),
    author: { handle: str(a.handle), display: strOrNull(a.display), role: role(a.role) },
    kind: kind(o.kind),
    text: str(o.text),
    createdAt: str(o.createdAt),
  };
}

export function parsePage(v: unknown): ChannelPage | null {
  const o = v as { channel?: unknown; posts?: unknown; nextCursor?: unknown } | null;
  const channel = parseChannel(o?.channel);
  if (!channel) return null;
  const posts = Array.isArray(o?.posts) ? o.posts.map(parsePost).filter((p): p is ChannelPost => !!p) : [];
  return { channel, posts, nextCursor: strOrNull(o?.nextCursor) };
}

export const SIGNED_OUT_ME: ChannelMe = Object.freeze({
  signedIn: false,
  following: false,
  role: null,
  canPost: false,
  canManage: false,
  admins: [],
}) as ChannelMe;

export function parseMe(v: unknown): ChannelMe {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || o.signedIn !== true) return SIGNED_OUT_ME;
  const r = role(o.role);
  return {
    signedIn: true,
    following: o.following === true,
    role: r,
    // The server decides; a reader (no role) never gets a composer, whatever else it says.
    canPost: o.canPost === true && !!r,
    canManage: o.canManage === true,
    admins: Array.isArray(o.admins) ? o.admins.filter((a): a is string => typeof a === 'string') : [],
  };
}

export function parseFollowing(v: unknown): FollowedChannel[] {
  const list = (v as { channels?: unknown } | null)?.channels;
  if (!Array.isArray(list)) return [];
  return list
    .map((x) => x as Record<string, unknown>)
    .filter((x) => x && str(x.ticker))
    .map((x) => ({
      ticker: str(x.ticker),
      name: str(x.name) || `$${str(x.ticker)}`,
      avatar: httpsOrNull(x.avatar),
      href: str(x.href),
      tokenHref: str(x.tokenHref),
      issuer: strOrNull(x.issuer),
      followedAt: str(x.followedAt),
    }));
}

// ── Rules the screen uses ──────────────────────────────────────────────────────────────────

const bareHandle = (h: string | null | undefined) =>
  String(h ?? '')
    .trim()
    .replace(/^[@$]+/, '')
    .toLowerCase();

/** bit-sign mayRemove: the issuer and admins remove any post; the agent only its own; nobody else. */
export const canRemovePost = (me: ChannelMe | null, post: ChannelPost, myHandle: string | null): boolean => {
  if (!me?.signedIn) return false;
  if (me.role === 'issuer' || me.role === 'admin') return true;
  return me.role === 'agent' && !!bareHandle(myHandle) && bareHandle(post.author.handle) === bareHandle(myHandle);
};

/** The composer shows only for someone the server says may post. */
export const showComposer = (me: ChannelMe | null): boolean => !!me?.signedIn && me.canPost && !!me.role;

/** The post's own address on bChatX (bit-sign channelHref + postAnchor). */
export const postUrl = (ticker: string, postId: string, origin = BCHAT_ORIGIN) =>
  `${origin.replace(/\/+$/, '')}/t/${encodeURIComponent(bare(ticker).toUpperCase())}/channel#post-${postId}`;

/** What "Discuss" puts in the public room's composer: the post quoted (one short line), then its link. */
export const discussDraft = (ticker: string, post: ChannelPost, origin = BCHAT_ORIGIN) => {
  const flat = post.text.replace(/\s+/g, ' ').trim();
  const quote = flat.length > 140 ? `${flat.slice(0, 139).trimEnd()}…` : flat;
  return `> ${quote}\nRe: ${postUrl(ticker, post.id, origin)}\n`;
};

/** A refusal from posting, in plain words (bit-sign answers a code in `error` and the sentence in `message`). */
export const postErrorText = (e: unknown): string => {
  if (!(e instanceof ChatApiError)) return CHANNEL_COPY.postError;
  const msg = (e.data as { message?: unknown } | null)?.message;
  if (typeof msg === 'string' && msg) return msg;
  if (e.status === 403) return CHANNEL_COPY.notAPoster;
  if (e.status === 429) return CHANNEL_COPY.rateLimited;
  return CHANNEL_COPY.postError;
};

// ── The calls ──────────────────────────────────────────────────────────────────────────────

export class ChannelsApi {
  constructor(private readonly call: ChannelsCaller) {}

  /** The channel and a page of posts; null when there is no channel (not a token's room, or not open yet). */
  async page(ticker: string, opts: { before?: string | null; limit?: number } = {}): Promise<ChannelPage | null> {
    if (channelsHidden()) return null;
    // Only `limit` and `before`: bit-sign answers 400 to any other parameter.
    const q = new URLSearchParams();
    if (opts.limit) q.set('limit', String(Math.min(CHANNEL_PAGE_MAX, Math.max(1, Math.floor(opts.limit)))));
    if (opts.before) q.set('before', opts.before);
    const qs = q.toString();
    try {
      return parsePage(await this.call('GET', `${publicChannelPath(ticker)}${qs ? `?${qs}` : ''}`, undefined, false));
    } catch (e) {
      if (!isChannelsUnavailable(e)) throw e;
      noteIfServerWide(e);
      return null;
    }
  }

  /** My part in the channel. Signed out here (no bChat session) = the signed-out answer; no channel = null. */
  async me(ticker: string): Promise<ChannelMe | null> {
    if (channelsHidden()) return null;
    try {
      return parseMe(await this.call('GET', `${channelPath(ticker)}/me`));
    } catch (e) {
      if (e instanceof ChatApiError && e.status === 401) return SIGNED_OUT_ME;
      if (!isChannelsUnavailable(e)) throw e;
      noteIfServerWide(e);
      return null;
    }
  }

  /** The channels I chose to follow; null when channels aren't open (or I'm signed out), so the section hides. */
  async following(): Promise<FollowedChannel[] | null> {
    if (channelsHidden()) return null;
    try {
      return parseFollowing(await this.call('GET', FOLLOWING_PATH));
    } catch (e) {
      if (e instanceof ChatApiError && e.status === 401) return null;
      if (!isChannelsUnavailable(e)) throw e;
      noteIfServerWide(e);
      return null;
    }
  }

  async post(ticker: string, text: string, k: ChannelPostKind = 'post'): Promise<ChannelPost> {
    const body: Record<string, unknown> = { text };
    if (k !== 'post') body.kind = k;
    const r = (await this.call('POST', `${channelPath(ticker)}/posts`, body)) as { post?: unknown } | null;
    const post = parsePost(r?.post);
    if (!post) throw new ChatApiError(CHANNEL_COPY.postError, 0, r);
    return post;
  }

  async remove(ticker: string, postId: string): Promise<void> {
    await this.call('DELETE', `${channelPath(ticker)}/posts/${encodeURIComponent(postId)}`);
  }

  /** ⚠ Only ever from the person's own tap on Follow (see the module note). */
  async follow(ticker: string): Promise<boolean> {
    const r = (await this.call('POST', `${channelPath(ticker)}/follow`)) as { following?: unknown } | null;
    return r?.following !== false;
  }

  async unfollow(ticker: string): Promise<boolean> {
    const r = (await this.call('DELETE', `${channelPath(ticker)}/follow`)) as { following?: unknown } | null;
    return r?.following === true;
  }
}
