import { useEffect, useMemo, useState } from 'react';
import { Megaphone } from 'lucide-react';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { asMenuItem } from '../tabs/tabs';
import { ChatAvatar as Avatar } from './ChatAvatar';
import { channelsApiFor, channelsEnabled, useChannelProbe } from './channels';
import { CHANNEL_COPY, channelsHidden, type ChannelsApi, type FollowedChannel } from './channelsApi';
import { requestChatChannel } from './nav';
import { sharedChatClient } from './sharedRooms';
import { parseLookup, tokenKey } from './tokenRooms';

/**
 * The ways into a token's channel (chat/ChannelScreen.tsx):
 *   - Chat › "Channels": the channels I chose to follow (FollowedChannels);
 *   - a holders room's header: a "Channel" chip (ChannelChip);
 *   - the Wallet token page, beside "Join the holders room" (TokenChannelButton).
 * Each one shows only once bit-sign answers with a channel. Until channels are open on the server (404 / 503
 * channels_not_ready) all three stay hidden and nothing is said. None of them follows anything.
 * Like token rooms, channels are off in the store build (storeBuild.ts tokenRoomsEnabled).
 */
const GOLD = 'var(--bw-accent-hi)';
const BG = '#010101';
const LINE = '#1f2127';
const MUTED = '#8a8f98';
const ELLIPSIS = 'overflow-hidden text-ellipsis whitespace-nowrap';

/** Chat › Channels: one row per followed channel. Nothing at all when I follow none or channels aren't open. */
export const FollowedChannels = ({
  channels,
  onOpen,
  Label,
}: {
  channels: FollowedChannel[] | null;
  onOpen: (ticker: string) => void;
  Label: (p: { children: React.ReactNode }) => React.ReactNode;
}) => {
  if (!channelsEnabled() || !channels?.length) return null;
  return (
    <>
      <Label>{CHANNEL_COPY.section}</Label>
      <ul className="w-full" data-testid="followed-channels">
        {channels.map((c) => (
          <li key={c.ticker}>
            <button
              type="button"
              onClick={() => onOpen(c.ticker)}
              className="w-full flex items-center gap-3 px-4 py-[10px] text-left active:bg-[#111]"
              style={{ background: BG }}
            >
              <Avatar title={c.name} src={c.avatar} issuer={c.issuer} />
              <div className="flex-1 min-w-0 pb-[10px] -mb-[10px]" style={{ borderBottom: `1px solid ${LINE}` }}>
                <div className={`text-[15px] font-semibold text-white ${ELLIPSIS}`}>{CHANNEL_COPY.title(c.name)}</div>
                <div className={`flex items-center gap-1 text-[13px] ${ELLIPSIS}`} style={{ color: MUTED }}>
                  <Megaphone size={12} className="shrink-0" /> {CHANNEL_COPY.label} · ${c.ticker}
                </div>
              </div>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
};

/** A holders room's header: "Channel" when its token has one (hidden otherwise). */
export const ChannelChip = ({
  api,
  ticker,
  onOpen,
  color,
}: {
  api: ChannelsApi;
  ticker: string;
  onOpen: (ticker: string) => void;
  color?: string;
}) => {
  const channel = useChannelProbe(api, ticker);
  if (!channel) return null;
  return (
    <button
      type="button"
      onClick={() => onOpen(channel.ticker)}
      data-testid="channel-chip"
      className="mt-0.5 ml-1 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-bold active:opacity-60"
      style={{ borderColor: '#3a2f0c', color: color ?? GOLD }}
    >
      <Megaphone size={11} /> {CHANNEL_COPY.label}
    </button>
  );
};

/**
 * Wallet token page, beside "Join the holders room": "Channel", once bit-sign knows the token's room and that room
 * has a channel. Opens the channel in the Chat tab (chat/nav.ts requestChatChannel).
 */
export const TokenChannelButton = ({ kind = 'bsv21', id }: { kind?: 'bsv21' | 'coll'; id: string | undefined }) => {
  const { handleSelect } = useBottomMenu();
  const client = useMemo(() => sharedChatClient(), []);
  const api = useMemo(() => channelsApiFor(client), [client]);
  const key = id ? tokenKey(kind, id) : null;
  const signedIn = !!client.handle;
  const [ticker, setTicker] = useState<string | null>(null);
  useEffect(() => {
    setTicker(null);
    if (!key || !signedIn || !channelsEnabled() || channelsHidden()) return;
    let live = true;
    // The token's room ticker is the channel's ticker (bit-sign token-channel-rules.ts). GET never joins.
    void client
      .tokenRoom(key)
      .then((d) => live && setTicker(parseLookup(d)?.room?.ticker ?? null))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [client, key, signedIn]);
  const channel = useChannelProbe(api, ticker);
  if (!channel) return null;
  return (
    <button
      type="button"
      onClick={() => {
        requestChatChannel(channel.ticker);
        handleSelect(asMenuItem('chat'));
      }}
      data-testid="token-channel-button"
      className="flex items-center justify-center gap-2 flex-1 min-w-0 min-h-11 px-2 rounded-xl text-sm font-bold leading-tight text-center outline-none border cursor-pointer"
      style={{ background: 'var(--bw-surface)', borderColor: '#3a2f0c', color: 'var(--bw-accent-hi)' }}
    >
      <Megaphone size={14} className="shrink-0" />
      {CHANNEL_COPY.label}
    </button>
  );
};
