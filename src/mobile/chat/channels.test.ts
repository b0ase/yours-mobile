import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatApiError } from './api';
import { ChannelBody, type ComposerState } from './ChannelScreen';
import { FollowedChannels } from './ChannelLinks';
import { loadChannel, probeChannel, resetChannelProbes } from './channels';
import {
  CHANNEL_COPY,
  ChannelsApi,
  canRemovePost,
  channelsHidden,
  discussDraft,
  parseMe,
  postErrorText,
  resetChannelsGate,
  showComposer,
  SIGNED_OUT_ME,
  type ChannelMe,
  type ChannelPage,
  type ChannelPost,
  type ChannelsCaller,
} from './channelsApi';

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';

const post = (id: string, handle: string, extra: Partial<ChannelPost> = {}): ChannelPost => ({
  id,
  author: { handle, display: null, role: 'issuer' },
  kind: 'post',
  text: 'Hello holders',
  createdAt: '2026-12-05T10:00:00.000Z',
  ...extra,
});

const PAGE_BODY = {
  channel: {
    ticker: 'SCAM',
    name: '$SCAM',
    avatar: 'https://example.com/a.png',
    href: '/t/SCAM/channel',
    tokenHref: '/t/SCAM',
    issuer: 'boase',
    discuss: { ticker: 'SCAMPUB', name: '$SCAM public' },
    followers: 3,
  },
  posts: [
    post(ID1, 'boase'),
    post(ID2, 'scam.agent', { author: { handle: 'scam.agent', display: 'Agent', role: 'agent' } }),
  ],
  nextCursor: '2026-12-05T09:00:00.000Z',
};

const ME_READER = { signedIn: true, following: false, role: null, canPost: false, canManage: false };
const ME_ISSUER = { signedIn: true, following: true, role: 'issuer', canPost: true, canManage: true, admins: [] };

type Call = { method: string; path: string; body?: Record<string, unknown>; auth?: boolean };
const recorder = (reply: (c: Call) => unknown) => {
  const calls: Call[] = [];
  const call: ChannelsCaller = async (method, path, body, auth) => {
    const c = { method, path, body, auth };
    calls.push(c);
    const r = reply(c);
    if (r instanceof Error) throw r;
    return r;
  };
  return { calls, api: new ChannelsApi(call) };
};
const liveServer = (c: Call) =>
  c.path.startsWith('/api/public/channels/')
    ? PAGE_BODY
    : c.path.endsWith('/me')
      ? ME_READER
      : c.path.endsWith('/following')
        ? { channels: [] }
        : c.path.endsWith('/follow')
          ? { following: c.method === 'POST', ticker: 'SCAM' }
          : c.path.endsWith('/posts')
            ? { post: post(ID1, 'boase', { text: String(c.body?.text ?? '') }) }
            : { ok: true };
const followCalls = (calls: Call[]) => calls.filter((c) => /\/follow$/.test(c.path));

afterEach(() => {
  resetChannelsGate();
  resetChannelProbes();
});

describe('channel API', () => {
  test('routes, methods and the public read', async () => {
    const { calls, api } = recorder(liveServer);
    const page = await api.page('$scam', { before: '2026-12-05T09:00:00.000Z', limit: 99 });
    expect(page?.channel.ticker).toBe('SCAM');
    expect(page?.posts.map((p) => p.id)).toEqual([ID1, ID2]);
    expect(page?.nextCursor).toBe('2026-12-05T09:00:00.000Z');
    await api.me('SCAM');
    await api.post('SCAM', 'Drop at noon', 'drop');
    await api.remove('SCAM', ID1);
    await api.follow('SCAM');
    await api.unfollow('SCAM');
    await api.following();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/public/channels/scam?limit=50&before=2026-12-05T09%3A00%3A00.000Z',
      'GET /api/bitsign/channels/SCAM/me',
      'POST /api/bitsign/channels/SCAM/posts',
      `DELETE /api/bitsign/channels/SCAM/posts/${ID1}`,
      'POST /api/bitsign/channels/SCAM/follow',
      'DELETE /api/bitsign/channels/SCAM/follow',
      'GET /api/bitsign/channels/following',
    ]);
    // Reading a channel is public: no bearer. Only `limit` and `before` (bit-sign 400s anything else).
    expect(calls[0].auth).toBe(false);
    expect(calls[2].body).toEqual({ text: 'Drop at noon', kind: 'drop' });
  });

  test('a plain post sends no kind; a bad answer is not a post', async () => {
    const { calls, api } = recorder((c) => (c.path.endsWith('/posts') ? { post: { id: ID1, text: 'hi' } } : {}));
    await api.post('SCAM', 'hi');
    expect(calls[0].body).toEqual({ text: 'hi' });
    const bad = recorder(() => ({ nope: true }));
    await expect(bad.api.post('SCAM', 'hi')).rejects.toBeInstanceOf(ChatApiError);
  });

  test('signed out here: me is the signed-out answer, following is null', async () => {
    const { api } = recorder(() => new ChatApiError('Not signed in to bChat', 401));
    expect(await api.me('SCAM')).toEqual(SIGNED_OUT_ME);
    expect(await api.following()).toBeNull();
  });

  test('refusals from posting read plainly', () => {
    const msg = 'Only the issuer, the admins they name and the token’s agent can post in this channel.';
    expect(postErrorText(new ChatApiError('not_a_poster', 403, { error: 'not_a_poster', message: msg }))).toBe(msg);
    expect(postErrorText(new ChatApiError('rate_limited', 429, { error: 'rate_limited' }))).toBe(
      CHANNEL_COPY.rateLimited,
    );
    expect(postErrorText(new Error('x'))).toBe(CHANNEL_COPY.postError);
  });

  test('Discuss quotes the post and links it', () => {
    const d = discussDraft('SCAM', post(ID1, 'boase', { text: 'Line one\n\nline two' }), 'https://www.bchatx.com');
    expect(d).toBe(`> Line one line two\nRe: https://www.bchatx.com/t/SCAM/channel#post-${ID1}\n`);
    const long = discussDraft('scam', post(ID1, 'boase', { text: 'x'.repeat(500) }));
    expect(long.split('\n')[0].length).toBeLessThanOrEqual(2 + 140);
  });
});

describe('channels_not_ready hides the UI', () => {
  test('503 channels_not_ready: every read is null, then nothing more is asked', async () => {
    const { calls, api } = recorder(
      () =>
        new ChatApiError('channels_not_ready', 503, {
          error: 'channels_not_ready',
          message: 'Channels aren’t open yet.',
        }),
    );
    expect(await api.page('SCAM')).toBeNull();
    expect(channelsHidden()).toBe(true);
    expect(await api.me('SCAM')).toBeNull();
    expect(await api.following()).toBeNull();
    expect(await probeChannel(api, 'OTHER')).toBeNull();
    expect(calls).toHaveLength(1);
  });

  test('routes not deployed yet (a 404 page) hide channels everywhere', async () => {
    const { api } = recorder(() => new ChatApiError('bChat error 404', 404, '<!DOCTYPE html>…'));
    expect(await api.following()).toBeNull();
    expect(channelsHidden()).toBe(true);
  });

  test('a ticker with no channel (JSON not_found) hides only that one', async () => {
    const { api } = recorder((c) =>
      c.path.includes('/NOPE') ? new ChatApiError('not_found', 404, { error: 'not_found' }) : liveServer(c),
    );
    expect(await api.page('NOPE')).toBeNull();
    expect(channelsHidden()).toBe(false);
    expect((await api.page('SCAM'))?.channel.ticker).toBe('SCAM');
  });

  test('other failures are errors, not "hidden"', async () => {
    const { api } = recorder(() => new ChatApiError('unavailable', 500, { error: 'unavailable' }));
    await expect(api.page('SCAM')).rejects.toBeInstanceOf(ChatApiError);
    expect(channelsHidden()).toBe(false);
  });

  test('the screen loader reports no channel, so the screen closes quietly', async () => {
    const { api } = recorder(() => new ChatApiError('channels_not_ready', 503, { error: 'channels_not_ready' }));
    expect(await loadChannel(api, 'SCAM')).toEqual({ page: null, me: null });
  });

  test('Chat › Channels renders nothing until there is a list', () => {
    const html = (channels: Parameters<typeof FollowedChannels>[0]['channels']) =>
      renderToStaticMarkup(
        createElement(FollowedChannels, {
          channels,
          onOpen: () => undefined,
          Label: ({ children }) => createElement('div', null, children),
        }),
      );
    expect(html(null)).toBe('');
    expect(html([])).toBe('');
    const shown = html([
      {
        ticker: 'SCAM',
        name: '$SCAM',
        avatar: null,
        href: '/t/SCAM/channel',
        tokenHref: '/t/SCAM',
        issuer: 'boase',
        followedAt: '2026-12-05T10:00:00.000Z',
      },
    ]);
    expect(shown).toContain('Channels');
    expect(shown).toContain('$SCAM channel');
  });
});

describe('following is never automatic', () => {
  test('loading, probing, reading and listing never follow', async () => {
    const { calls, api } = recorder(liveServer);
    await loadChannel(api, 'SCAM');
    await probeChannel(api, 'SCAM');
    await api.page('SCAM', { before: PAGE_BODY.nextCursor });
    await api.following();
    expect(calls.length).toBeGreaterThan(0);
    expect(followCalls(calls)).toEqual([]);
  });

  test('a probe is remembered, so opening rooms does not re-ask', async () => {
    const { calls, api } = recorder(liveServer);
    await probeChannel(api, 'SCAM', 1_000);
    await probeChannel(api, '$scam', 2_000);
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe('/api/public/channels/SCAM?limit=1');
  });

  test('the only follow call in the wallet is the Follow button’s handler', () => {
    const src = (p: string) => readFileSync(join(import.meta.dir, p), 'utf8');
    const files = [
      'ChannelScreen.tsx',
      'ChannelLinks.tsx',
      'channels.ts',
      'nav.ts',
      '../tabs/ChatPage.tsx',
      '../tabs/RoomSheets.tsx',
    ];
    const counts = files.map((f) => (src(f).match(/\.follow\(/g) ?? []).length);
    expect(counts).toEqual([1, 0, 0, 0, 0, 0]);
    const screen = src('ChannelScreen.tsx');
    const at = screen.indexOf('.follow(');
    const handler = screen.lastIndexOf('const onFollowTap', at);
    expect(handler).toBeGreaterThan(-1);
    // Nothing else is defined between the handler's start and the call.
    expect(screen.slice(handler, at)).not.toMatch(/\n {2}const (?!onFollowTap)/);
    // And the handler is wired only to the Follow button.
    expect((screen.match(/onFollowTap\b/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(screen).toMatch(/onClick=\{onFollowTap\}/);
  });
});

describe('who sees the composer and Remove', () => {
  const page = { ...PAGE_BODY } as unknown as ChannelPage;
  const composer: ComposerState = { text: '', kind: 'post', busy: false, error: '' };
  const html = (me: ChannelMe | null, myHandle: string | null = 'someone') =>
    renderToStaticMarkup(
      createElement(ChannelBody, {
        page,
        me,
        myHandle,
        composer,
        onFollowTap: () => undefined,
        onDiscuss: () => undefined,
        onRemove: () => undefined,
        onLoadMore: () => undefined,
        onComposer: () => undefined,
        onSubmit: () => undefined,
        onBack: () => undefined,
      }),
    );
  const count = (m: string, id: string) => (m.match(new RegExp(`data-testid="${id}"`, 'g')) ?? []).length;

  test('the composer shows only when the server says canPost', () => {
    expect(count(html(parseMe(ME_ISSUER), 'boase'), 'channel-composer')).toBe(1);
    expect(count(html(parseMe(ME_READER)), 'channel-composer')).toBe(0);
    expect(count(html(SIGNED_OUT_ME, null), 'channel-composer')).toBe(0);
    expect(count(html(null), 'channel-composer')).toBe(0);
    // canPost without a role is not a poster.
    expect(showComposer(parseMe({ ...ME_READER, canPost: true }))).toBe(false);
  });

  test('readers get Follow, Discuss and Load more; signed out gets "Sign in to follow"', () => {
    const reader = html(parseMe(ME_READER));
    expect(reader).toContain('>Follow<');
    expect(reader).toContain(CHANNEL_COPY.discuss);
    expect(reader).toContain(CHANNEL_COPY.loadMore);
    expect(reader).toContain(CHANNEL_COPY.followers(3));
    expect(count(reader, 'channel-remove')).toBe(0);
    expect(html(SIGNED_OUT_ME, null)).toContain(CHANNEL_COPY.signInToFollow);
    expect(html(parseMe(ME_ISSUER), 'boase')).toContain('>Following<');
  });

  test('no public room: no Discuss button', () => {
    const noRoom = { ...page, channel: { ...page.channel, discuss: null } };
    const m = renderToStaticMarkup(
      createElement(ChannelBody, {
        page: noRoom,
        me: parseMe(ME_READER),
        myHandle: 'x',
        composer,
        onFollowTap: () => undefined,
        onDiscuss: () => undefined,
        onRemove: () => undefined,
        onLoadMore: () => undefined,
        onComposer: () => undefined,
        onSubmit: () => undefined,
        onBack: () => undefined,
      }),
    );
    expect(m).not.toContain(`> ${CHANNEL_COPY.discuss}<`);
    expect(m).toContain(CHANNEL_COPY.noPublicRoom);
  });

  test('Remove: issuer and admins on any post, the agent on its own only', () => {
    const issuer = parseMe(ME_ISSUER);
    const admin = parseMe({ ...ME_ISSUER, role: 'admin', canManage: false });
    const agent = parseMe({ ...ME_ISSUER, role: 'agent', canManage: false });
    const [byIssuer, byAgent] = PAGE_BODY.posts;
    expect(canRemovePost(issuer, byAgent, 'boase')).toBe(true);
    expect(canRemovePost(admin, byIssuer, 'helper')).toBe(true);
    expect(canRemovePost(agent, byAgent, '$Scam.Agent')).toBe(true);
    expect(canRemovePost(agent, byIssuer, 'scam.agent')).toBe(false);
    expect(canRemovePost(parseMe(ME_READER), byIssuer, 'boase')).toBe(false);
    expect(canRemovePost(SIGNED_OUT_ME, byIssuer, null)).toBe(false);
    expect(count(html(issuer, 'boase'), 'channel-remove')).toBe(2);
    expect(count(html(agent, 'scam.agent'), 'channel-remove')).toBe(1);
  });

  test('copy keeps channel, room and token as separate words', () => {
    const all = [
      CHANNEL_COPY.about,
      CHANNEL_COPY.noPublicRoom,
      CHANNEL_COPY.discussTitle,
      CHANNEL_COPY.composerPlaceholder,
      CHANNEL_COPY.notAPoster,
    ].join(' ');
    expect(all).not.toMatch(/rooms? that (?:are|is) also (?:a )?tokens?|tokenised rooms?|invest|profit|returns?\b/i);
  });
});
