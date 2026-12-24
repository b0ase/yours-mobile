/**
 * Cross-tab hand-off for token rooms: "Open room" (Wallet token page, Market token page) → Chat,
 * and "Buy in Market" (a locked room) → that token's Market page. The target tab takes the
 * request when it mounts, or hears it if it is already mounted.
 */
import type { NftListing } from '../market/classify';
import { requestChatSegment } from './segmentNav';

export type TokenRef = { kind: 'bsv21' | 'coll'; id: string };

const EVENT = 'bwallet:token-nav';
const pending: {
  chat: string | null;
  publicRoom: string | null;
  channel: string | null;
  market: TokenRef | null;
  nft: NftListing | null;
} = {
  chat: null,
  publicRoom: null,
  channel: null,
  market: null,
  nft: null,
};

const fire = () => {
  try {
    window.dispatchEvent(new Event(EVENT));
  } catch {
    /* no window (tests) */
  }
};

/** Ask the Chat tab to open (or start) the room for a token key (`bsv21:<id>` / `coll:<id>`). */
export const requestChatRoom = (key: string) => {
  pending.chat = key;
  fire();
};
export const takeChatRoom = (): string | null => {
  const k = pending.chat;
  pending.chat = null;
  return k;
};

/** Ask the Chat tab to open the public room about a token, by its exact id (chat/TokenTalk.tsx). */
export const requestPublicRoom = (tokenId: string) => {
  pending.publicRoom = tokenId;
  // Chat may be showing DMs or Calls: rooms open on its Chatrooms page.
  requestChatSegment('rooms');
  fire();
};
export const takePublicRoom = (): string | null => {
  const id = pending.publicRoom;
  pending.publicRoom = null;
  return id;
};

/** Ask the Chat tab to open a token's channel by its room ticker (Wallet token page › Channel; chat/ChannelLinks.tsx). */
export const requestChatChannel = (ticker: string) => {
  pending.channel = ticker;
  fire();
};
export const takeChatChannel = (): string | null => {
  const t = pending.channel;
  pending.channel = null;
  return t;
};

/** Ask the Market tab to open a token's page. */
export const requestMarketToken = (ref: TokenRef) => {
  pending.market = ref;
  fire();
};
export const takeMarketToken = (): TokenRef | null => {
  const r = pending.market;
  pending.market = null;
  return r;
};

/** Ask the Market tab to open one NFT listing's preview (Feed › b3D → Exchange). */
export const requestMarketNft = (listing: NftListing) => {
  pending.nft = listing;
  fire();
};
export const takeMarketNft = (): NftListing | null => {
  const n = pending.nft;
  pending.nft = null;
  return n;
};

export const onTokenNav = (fn: () => void) => {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
};
