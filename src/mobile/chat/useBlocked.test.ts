import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createElement as h } from 'react';
import { miniDom } from '../../testing/miniDom';
import { isBlockedCaller, setBlockedCallers } from '../calls/blockedCallers';
import { blankCard } from '../book/cards';
import { blockedHandles, blockLocal, isBlocked, unblockLocal } from '../ugc/ugc';
import { BlockedGroup, BlockedMatches } from './BlockedPeople';
import {
  blockedBy,
  canCall,
  isBlockedContact,
  mergeContacts,
  provenLabel,
  type BookEntry,
  type Contact,
} from './contacts';
import { useNotBlocked, useUnblock } from './useBlocked';

let dom: ReturnType<typeof miniDom>;
beforeAll(() => {
  dom = miniDom();
});
afterEach(async () => {
  await dom.clear();
  setBlockedCallers(null);
});
afterAll(() => dom.restore());

const key = (n: string) => `02${n.repeat(64)}`;
const card = (id: string, c: Partial<BookEntry>): BookEntry => ({ ...blankCard({}), id, ...c }) as BookEntry;
const friend = (k: string, name: string, entry?: BookEntry) => ({ key: k, name, avatar: null, entry });
/** What the screens that offer people list, with a way to ring each. */
const List = ({ people }: { people: Contact[] }) =>
  h(
    'ul',
    null,
    ...useNotBlocked(people).offered.map((c) => h('li', { key: c.id }, `${c.id}${canCall(c) ? ' Call' : ''};`)),
  );
const shown = async (people: Contact[]) => {
  await dom.render(h(List, { people }));
  return dom.text();
};

/** Contacts as the screens draw it: who is offered, then the blocked group; and a search beside it. */
const Contacts = ({ people, query = '' }: { people: Contact[]; query?: string }) => {
  const { offered, blocked } = useNotBlocked(people);
  const unblocker = useUnblock(null);
  return h(
    'div',
    null,
    offered.map((c) => h('p', { key: c.id }, `${c.name};`)),
    h(BlockedGroup, { people: blocked, unblocker }),
    h(BlockedMatches, { people: blocked, query }),
  );
};
describe('blocked people are shown apart, never just gone', () => {
  const proven = new Set([provenLabel('$dave', key('1'))]);
  const people = () => mergeContacts([], [friend(key('1'), '$dave'), friend(key('2'), 'Mum')], [], null, proven);
  test('Contacts ends with a Blocked group; Unblock brings them back', async () => {
    blockLocal('dave');
    await dom.render(h(Contacts, { people: people() }));
    expect(dom.text()).toMatch(/^Mum;Blocked.*dave/);
    expect(dom.has('Call')).toBe(false);
    await dom.click(/^Unblock \$dave/);
    await dom.settle();
    expect(blockedHandles()).toEqual([]);
    expect(dom.text()).toContain('$dave;');
    expect(dom.text()).not.toContain('Blocked');
  });
  test('somebody who only says they are a blocked person can’t get that person unblocked', async () => {
    blockLocal('dave');
    await dom.render(h(Contacts, { people: mergeContacts([], [friend(key('1'), '$dave')], []) }));
    await dom.click(/^Unblock \$dave/);
    await dom.settle();
    expect(blockedHandles()).toEqual(['dave']);
    expect(dom.text()).toContain('You blocked $dave. We can’t confirm that this contact is $dave.');
    await dom.click('Keep blocked');
    expect(blockedHandles()).toEqual(['dave']);
    expect(dom.has('Keep blocked')).toBe(false);
  });
  test('the name is taken off only when that exact name is pressed', async () => {
    ['dave', 'mallory'].forEach(blockLocal);
    // Nothing on the screen says "dave" until it is asked.
    const e = card('c1', { name: 'Gym', handle: 'dave', identityKey: key('1') });
    await dom.render(h(Contacts, { people: mergeContacts([], [friend(key('1'), 'Gym', e)], []) }));
    await dom.click('Unblock Gym');
    await dom.settle();
    await dom.click('Unblock $dave');
    await dom.settle();
    expect(blockedHandles()).toEqual(['mallory']);
    expect(dom.text()).toBe('Gym;');
  });
  test('their own name and key come off at once; a name they only claim is asked about', async () => {
    ['dave', 'erin'].forEach(blockLocal);
    setBlockedCallers([key('1')]);
    const e = card('c1', { name: '$dave', handle: 'erin', identityKey: key('1') });
    const list = mergeContacts([], [friend(key('1'), '$dave', e)], [], null, proven);
    expect(blockedBy(list[0], { name: isBlocked, key: isBlockedCaller })).toEqual({
      own: { name: 'dave', key: key('1') },
      claimed: [{ name: 'erin' }],
    });
    setBlockedCallers(null);
    await dom.render(h(Contacts, { people: list }));
    await dom.click(/^Unblock \$dave/);
    await dom.settle();
    expect(blockedHandles()).toEqual(['erin']);
    expect(dom.has('Unblock $erin')).toBe(true);
  });
  test('a key that is only on my card still hides them, and is asked about too', () => {
    setBlockedCallers([key('3')]);
    const c = { ...people()[0], identityKey: null, mine: card('c1', { identityKey: key('3') }) };
    const by = { name: isBlocked, key: isBlockedCaller };
    expect(isBlockedContact(c, by)).toBe(true);
    expect(blockedBy(c, by)).toEqual({ own: { name: null, key: null }, claimed: [{ key: key('3') }] });
  });
  test('a search for a blocked name shows them greyed, with nothing to press', async () => {
    blockLocal('dave');
    const page = await dom.render(h(Contacts, { people: people(), query: '' }));
    const group = dom.text();
    await page.update(h(Contacts, { people: people(), query: 'dav' }));
    expect(dom.text().length).toBeGreaterThan(group.length);
    expect(dom.text()).toMatch(/dave.*Blocked$/);
    await page.update(h(Contacts, { people: people(), query: 'mum' }));
    expect(dom.text()).toBe(group);
  });
});

describe('somebody I blocked is not offered', () => {
  test('when their name isn’t confirmed yet', async () => {
    blockLocal('dave');
    const people = mergeContacts([], [friend(key('1'), '$dave'), friend(key('2'), 'Mum')], []);
    expect(people.map((c) => c.handle)).toEqual([null, null]);
    expect(await shown(people)).toBe(`k:${key('2')} Call;`);
  });
  test('when their name is only on my own card', async () => {
    blockLocal('dave');
    const people = mergeContacts(
      [],
      [friend(key('1'), 'Gym', card('c1', { name: 'Gym', handle: 'dave', identityKey: key('1') }))],
      [],
    );
    expect(await shown(people)).toBe('');
  });
  test('when it is the second of two confirmed names', async () => {
    blockLocal('dave');
    const e = card('c1', { name: '$erin', handle: 'dave', identityKey: key('1') });
    const proven = new Set([provenLabel('$erin', key('1')), provenLabel('$dave', key('1'))]);
    const people = mergeContacts([], [friend(key('1'), '$erin', e)], [], null, proven);
    expect(people[0].handle).toBe('erin');
    expect(await shown(people)).toBe('');
  });
  test('when two of my cards were joined and the other name was theirs', async () => {
    blockLocal('dave');
    const people = mergeContacts(
      [],
      [
        friend(key('1'), 'Erin', card('c1', { name: 'Erin', handle: 'erin', identityKey: key('1') })),
        friend(key('1'), 'Gym', card('c2', { name: 'Gym', paymail: 'dave@bwalletx.com', identityKey: key('1') })),
      ],
      [],
    );
    expect(people).toHaveLength(1);
    expect(await shown(people)).toBe('');
  });
  test('by key, when I blocked their calls', async () => {
    setBlockedCallers([key('1').toUpperCase()]);
    const people = mergeContacts([], [friend(key('1'), 'Gym'), friend(key('2'), 'Mum')], []);
    expect(await shown(people)).toBe(`k:${key('2')} Call;`);
  });
  test('the list changes as soon as somebody is blocked or unblocked', async () => {
    const people = mergeContacts([], [friend(key('1'), '$dave')], []);
    expect(await shown(people)).toContain('Call');
    await dom.run(() => blockLocal('$Dave'));
    expect(dom.text()).toBe('');
    await dom.run(() => unblockLocal('dave'));
    expect(dom.text()).toContain('Call');
  });
  test('the same name at another service is somebody else', async () => {
    blockLocal('dave');
    const people = mergeContacts([], [friend(key('1'), 'dave@handcash.io')], []);
    expect(await shown(people)).toContain('Call');
  });
});
