import { useEffect, useState } from 'react';
import { tokenRoomsEnabled } from '../storeBuild';
import type { BchatClient } from './api';
import {
  ChannelsApi,
  channelsHidden,
  type ChannelMe,
  type ChannelPage,
  type FollowedChannel,
  type TokenChannel,
} from './channelsApi';

/**
 * Token channels' glue for the screens (chat/ChannelScreen.tsx, chat/ChannelLinks.tsx): the API on the shared bChat
 * client, whether a ticker has a channel, the followed list, and loading a channel. Reads only: nothing here
 * follows anything (chat/channelsApi.ts).
 */

/** Like token rooms, channels are off in the store build (storeBuild.ts tokenRoomsEnabled). */
export const channelsEnabled = () => tokenRoomsEnabled();

export const channelsApiFor = (client: BchatClient) =>
  new ChannelsApi((method, path, body, auth) => client.request(method, path, body, auth));

// ── Is there a channel for this ticker? (one small read, remembered for a few minutes) ───────

const PROBE_MS = 5 * 60_000;
const probes = new Map<string, { at: number; channel: TokenChannel | null }>();

/** The channel for a token room's ticker, or null. Reads one post's worth; never follows. */
export const probeChannel = async (api: ChannelsApi, ticker: string, now = Date.now()) => {
  const k = ticker.replace(/^\$/, '').toUpperCase();
  const hit = probes.get(k);
  if (hit && now - hit.at < PROBE_MS) return hit.channel;
  const channel = (await api.page(k, { limit: 1 }).catch(() => null))?.channel ?? null;
  probes.set(k, { at: now, channel });
  return channel;
};
/** Tests only. */
export const resetChannelProbes = () => probes.clear();

export const useChannelProbe = (api: ChannelsApi | null, ticker: string | null): TokenChannel | null => {
  const [found, setFound] = useState<{ ticker: string; channel: TokenChannel | null } | null>(null);
  useEffect(() => {
    if (!api || !ticker || !channelsEnabled() || channelsHidden()) return;
    let live = true;
    void probeChannel(api, ticker).then((channel) => live && setFound({ ticker, channel }));
    return () => {
      live = false;
    };
  }, [api, ticker]);
  return found && found.ticker === ticker ? found.channel : null;
};

/** The channels I follow, for Chat › Channels; null (section hidden) until bit-sign answers with a list. */
export const useFollowedChannels = (api: ChannelsApi, handle: string | null, reloadKey = 0) => {
  const [list, setList] = useState<FollowedChannel[] | null>(null);
  useEffect(() => {
    if (!handle || !channelsEnabled() || channelsHidden()) return setList(null);
    let live = true;
    void api
      .following()
      .then((l) => live && setList(l))
      .catch(() => live && setList(null));
    return () => {
      live = false;
    };
  }, [api, handle, reloadKey]);
  return list;
};

/**
 * Load a channel and my part in it, for the screen. Reads only: it never follows (channels.test.ts).
 * Null page = no channel to show (hide quietly).
 */
export const loadChannel = async (
  api: ChannelsApi,
  ticker: string,
): Promise<{ page: ChannelPage | null; me: ChannelMe | null }> => {
  const [page, me] = await Promise.all([api.page(ticker), api.me(ticker).catch(() => null)]);
  return { page, me };
};
