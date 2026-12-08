import { beforeEach, describe, expect, test } from 'bun:test';
import {
  MAX_CHATS,
  MAX_MESSAGES,
  TITLE_MAX,
  chatTitle,
  deleteChat,
  getChat,
  listChats,
  saveChat,
  whenText,
} from './chatHistory';
import { loadThread, openThread, saveThread, threadId } from './thread';
import type { AgentMessage } from './agent';
import { parseCards } from './askCards';
import { keepGlobals } from '../../testing/stubGlobals';

// bun runs every test file in one process: put back the globals this file swaps so they can't leak into the next.
keepGlobals('localStorage');

const store = new Map<string, string>();
let full = false;
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (full) throw new Error('QuotaExceededError');
    store.set(k, v);
  },
  removeItem: (k: string) => void store.delete(k),
};

const T0 = 1_800_000_000_000;
const ask = (text: string): AgentMessage[] => [
  { role: 'user', text },
  { role: 'assistant', text: `About ${text}` },
];

beforeEach(() => {
  store.clear();
  full = false;
});

describe('Ask b previous chats', () => {
  test('saves a chat and lists newest first', () => {
    saveChat('1A', 'c1', ask('how do I send'), T0);
    saveChat('1A', 'c2', ask('what is a paymail'), T0 + 1000);
    saveChat('1A', 'c3', ask('backup'), T0 + 2000);
    expect(listChats('1A').map((c) => c.id)).toEqual(['c3', 'c2', 'c1']);
    const c = getChat('1A', 'c2');
    expect(c?.title).toBe('what is a paymail');
    expect(c?.messages).toHaveLength(2);
    // Something new said in an older chat moves it to the top; createdAt stays.
    saveChat('1A', 'c1', [...ask('how do I send'), { role: 'user', text: 'thanks' }], T0 + 3000);
    expect(listChats('1A').map((c) => c.id)).toEqual(['c1', 'c3', 'c2']);
    expect(getChat('1A', 'c1')?.createdAt).toBe(T0);
  });

  test('reopening an unchanged chat does not move it', () => {
    saveChat('1A', 'old', ask('first'), T0);
    saveChat('1A', 'new', ask('second'), T0 + 1000);
    saveChat('1A', 'old', ask('first'), T0 + 5000);
    expect(listChats('1A')[0]!.id).toBe('new');
    expect(getChat('1A', 'old')?.updatedAt).toBe(T0);
  });

  test('keeps each account apart', () => {
    saveChat('1A', 'a1', ask('mine'), T0);
    saveChat('1B', 'b1', ask('theirs'), T0);
    expect(listChats('1A').map((c) => c.id)).toEqual(['a1']);
    expect(listChats('1B').map((c) => c.id)).toEqual(['b1']);
    expect(getChat('1B', 'a1')).toBeNull();
    deleteChat('1B', 'a1');
    expect(listChats('1A')).toHaveLength(1);
    expect(listChats(null)).toEqual([]);
    saveChat(null, 'x', ask('nobody'), T0);
    saveChat('1A', null, ask('no id'), T0);
    expect(listChats('1A')).toHaveLength(1);
  });

  test('caps the number of chats, dropping the oldest', () => {
    for (let i = 0; i < MAX_CHATS + 5; i++) saveChat('1A', `c${i}`, ask(`q${i}`), T0 + i);
    const list = listChats('1A');
    expect(list).toHaveLength(MAX_CHATS);
    expect(list[0]!.id).toBe(`c${MAX_CHATS + 4}`);
    expect(list.some((c) => c.id === 'c0')).toBe(false);
  });

  test('caps messages per chat to the latest', () => {
    const many: AgentMessage[] = Array.from({ length: MAX_MESSAGES + 10 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      text: `m${i}`,
    }));
    saveChat('1A', 'long', many, T0);
    const c = getChat('1A', 'long')!;
    expect(c.messages).toHaveLength(MAX_MESSAGES);
    expect(c.messages.at(-1)!.text).toBe(`m${MAX_MESSAGES + 9}`);
  });

  test('deletes only that chat', () => {
    saveChat('1A', 'keep', ask('keep'), T0);
    saveChat('1A', 'gone', ask('gone'), T0 + 1);
    deleteChat('1A', 'gone');
    expect(listChats('1A').map((c) => c.id)).toEqual(['keep']);
    deleteChat('1A', 'keep');
    expect(listChats('1A')).toEqual([]);
    expect(store.size).toBe(0);
  });

  test('does not save an empty chat', () => {
    saveChat('1A', 'e', [], T0);
    saveChat('1A', 'e', [{ role: 'user', text: '   ' }], T0);
    expect(listChats('1A')).toEqual([]);
  });

  test('a resumed chat keeps its id, so new turns continue it', () => {
    saveChat('1A', 'chat-1', ask('fees'), T0);
    saveThread('1A', ask('something else'));
    const other = threadId('1A');
    expect(other).not.toBe('chat-1');
    const saved = getChat('1A', 'chat-1')!;
    openThread('1A', saved.id, saved.messages);
    expect(threadId('1A')).toBe('chat-1');
    expect(loadThread('1A')).toEqual(saved.messages);
    const next: AgentMessage[] = [...saved.messages, { role: 'user', text: 'and for tokens?' }];
    saveThread('1A', next);
    saveChat('1A', threadId('1A'), next, T0 + 10);
    expect(threadId('1A')).toBe('chat-1');
    expect(listChats('1A')).toHaveLength(1);
    expect(getChat('1A', 'chat-1')?.messages).toHaveLength(3);
  });

  test('survives broken or full storage', () => {
    store.set('bwallet.agent.chats.1A', '{not json');
    expect(listChats('1A')).toEqual([]);
    store.set('bwallet.agent.chats.1A', JSON.stringify([{ id: 'ok', messages: ask('ok'), updatedAt: T0 }, { id: 3 }]));
    expect(listChats('1A').map((c) => c.id)).toEqual(['ok']);
    full = true;
    expect(() => saveChat('1A', 'n', ask('new'), T0 + 1)).not.toThrow();
    expect(() => deleteChat('1A', 'ok')).not.toThrow();
    const saved = globalThis.localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = undefined;
    expect(listChats('1A')).toEqual([]);
    expect(() => saveChat('1A', 'n', ask('new'), T0)).not.toThrow();
    (globalThis as { localStorage?: unknown }).localStorage = saved;
  });

  test('titles from the first thing asked', () => {
    expect(chatTitle([{ role: 'user', text: '  how\n do   I  send?  ' }])).toBe('how do I send?');
    const long = chatTitle([{ role: 'user', text: 'x'.repeat(200) }]);
    expect(long.length).toBe(TITLE_MAX);
    expect(long.endsWith('…')).toBe(true);
    expect(chatTitle([{ role: 'assistant', text: 'hello' }])).toBe('hello');
    expect(chatTitle([])).toBe('Chat with b');
  });

  test('relative dates', () => {
    const now = new Date(2026, 11, 7, 12).getTime();
    expect(whenText(now - 10_000, now)).toBe('Just now');
    expect(whenText(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(whenText(now - 3 * 3_600_000, now)).toBe('3 h ago');
    expect(whenText(now - 30 * 3_600_000, now)).toBe('Yesterday');
    expect(whenText(now - 4 * 86_400_000, now)).toBe('4 days ago');
    expect(whenText(new Date(2026, 10, 12).getTime(), now)).toBe('12 Nov');
    expect(whenText(new Date(2025, 10, 12).getTime(), now)).toBe('12 Nov 2025');
  });

  test("a chat reopened later still has b's action cards (askCards.ts)", () => {
    let n = 0;
    const cards = parseCards(
      {
        cards: [
          {
            kind: 'mint_token',
            name: 'minty fresh',
            ticker: 'MINTY',
            supply: '1000000000',
            decimals: 0,
            ask: ['icon'],
          },
          {
            kind: 'private_offer',
            ticker: 'MINTY',
            qty: '100000000',
            pct: '10',
            price: { usd: 1 },
            priceText: '$1',
            to: 'scammers@bwalletx.com',
            toLabel: '$scammers',
            afterMint: true,
          },
        ],
      },
      () => `card-${++n}-abc`,
    );
    expect(cards).toHaveLength(2);
    const chat: AgentMessage[] = [
      { role: 'user', text: 'make minty fresh and offer 10% to $scammers for $1' },
      { role: 'assistant', text: 'Ready to mint, then your offer.', cards },
    ];
    saveChat('acct', 'c-cards', chat, T0);

    // Reopened (as the Chats menu does): the cards come back with the same ids, so their saved state still matches.
    const back = getChat('acct', 'c-cards')!;
    expect(back.messages[1]!.cards).toEqual(cards);
    expect(back.messages[0]!.cards).toBeUndefined();
    openThread('acct', back.id, back.messages);
    expect(loadThread('acct')[1]!.cards).toEqual(cards);

    // Unchanged (cards and all): left where it is. A reply with new cards counts as a change.
    saveChat('acct', 'c-cards', back.messages, T0 + 1);
    expect(getChat('acct', 'c-cards')!.updatedAt).toBe(T0);
    const fewer = [chat[0]!, { ...chat[1]!, cards: cards.slice(0, 1) }];
    saveChat('acct', 'c-cards', fewer, T0 + 2);
    expect(getChat('acct', 'c-cards')!.messages[1]!.cards).toHaveLength(1);
    expect(getChat('acct', 'c-cards')!.updatedAt).toBe(T0 + 2);

    // Tampered or unknown cards in storage are dropped; the chat itself survives.
    const raw = JSON.parse(store.get('bwallet.agent.chats.acct')!);
    raw[0].messages[1].cards = [
      { kind: 'send_all', id: 'card-9-abc' },
      { kind: 'mint_token', id: 'x' },
    ];
    store.set('bwallet.agent.chats.acct', JSON.stringify(raw));
    const cleaned = getChat('acct', 'c-cards')!;
    expect(cleaned.messages).toHaveLength(2);
    expect(cleaned.messages[1]!.cards).toBeUndefined();
  });
});
