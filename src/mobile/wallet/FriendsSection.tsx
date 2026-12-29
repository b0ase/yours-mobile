import { lazy, Suspense, useEffect, useState } from 'react';
import { APP_NAME, X_FOLLOWS_IMPORT_ENABLED } from '../storeBuild';
import { heldBsv21Balances } from '../airdrops/heldBalances';
import { type Bsv21Balance } from '@1sat/actions';
import { useServiceContext } from '../../hooks/useServiceContext';
import { FriendToken } from './FriendToken';
import { UserPlus } from 'lucide-react';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { asMenuItem } from '../tabs/tabs';
import { requestDm } from '../chat/segmentNav';
import { useContacts } from '../chat/useContacts';
import { useJoinMatch } from './useJoinMatch';
import { handleOf } from './joinMatch';
import { ContactRow } from '../chat/ContactViews';
import { filterContacts } from '../chat/contacts';
import { resolveCallee } from '../calls/peer';
import { keptText } from '../calls/friends';
import { addContact } from '../book/store';
import { FriendsNotice } from '../friends/FriendsNotice';
import { getPersonalLink, normId } from '../names/personalToken';
import { requestChatRoom } from '../chat/nav';
import { tokenKey } from '../chat/tokenRooms';
import { sameContact, type Contact } from '../chat/contacts';
import { ContactCard } from './ContactCard';

const f = (u: string, i?: RequestInit) => fetch(u, i);

// On by default outside store builds (VITE_X_FOLLOWS_IMPORT=0 turns it off).
const XFollowsImport = X_FOLLOWS_IMPORT_ENABLED
  ? lazy(() => import('./XFollowsImport').then((m) => ({ default: m.XFollowsImport })))
  : null;

/**
 * Wallet › Friends (owner, 4 Oct 2026): the one address book (Calls friends, bChat contacts, Feed
 * follows, merged in chat/contacts.ts) with Message · Call · Pay. A friend needs only a name or
 * paymail; a token or room is optional.
 */
export const FriendsSection = () => {
  const joined = useJoinMatch(useContacts());
  const contacts = joined.contacts;
  const { apiContext, chromeStorageService } = useServiceContext();
  const [held, setHeld] = useState<Bsv21Balance[]>([]);
  useEffect(() => {
    void heldBsv21Balances(apiContext)
      .then(setHeld)
      .catch(() => undefined);
  }, [apiContext]);
  const { handleSelect } = useBottomMenu();
  // Your own $NAME token, pinned at the top of Friends (owner, 5 Oct 2026).
  const account = chromeStorageService.getCurrentAccountObject().account?.addresses.identityAddress;
  const me = getPersonalLink(account);
  const [open, setOpen] = useState<Contact | null>(null);
  const mine = me ? held.find((b) => b.id && normId(b.id) === normId(me.tokenId)) : undefined;
  const mineAmount = mine ? Number(mine.all.confirmed) / 10 ** (mine.dec ?? 0) : 0;
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const add = async () => {
    const raw = adding.trim();
    if (!raw) return;
    setBusy(true);
    setMsg('');
    try {
      const peer = await resolveCallee(f, raw);
      const kept = await addContact({ key: peer.key, name: peer.label });
      setAdding('');
      setMsg(keptText(kept, `${peer.label} added.`));
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not add that name');
    } finally {
      setBusy(false);
    }
  };

  const shown = filterContacts(contacts, query);
  // As they are in the address book now, not when the card was opened.
  if (open) return <ContactCard c={sameContact(contacts, open)} onBack={() => setOpen(null)} />;
  return (
    <div className="w-[92%] mx-auto flex flex-col gap-3 pb-6">
      {me && (
        <div
          className="flex items-center gap-3 rounded-xl px-3 py-3"
          style={{ background: 'var(--bw-surface)', border: '1px solid rgb(var(--bw-accent-rgb)/0.27)' }}
        >
          <div className="flex-1 min-w-0">
            <div className="text-sm font-bold text-white">${me.ticker.replace(/^\$/, '')}</div>
            <div className="text-xs" style={{ color: '#98A2B3' }}>
              Your token · you hold {mineAmount.toLocaleString()}
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              const key = tokenKey('bsv21', me.tokenId);
              if (key) requestChatRoom(key);
              handleSelect(asMenuItem('chat'));
            }}
            className="shrink-0 rounded-lg px-3 py-1.5 text-xs font-bold border-0"
            style={{ background: 'rgb(var(--bw-accent-rgb)/0.13)', color: 'var(--bw-accent)' }}
          >
            Your room
          </button>
        </div>
      )}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void add();
        }}
      >
        <input
          value={adding}
          onChange={(e) => setAdding(e.target.value)}
          placeholder="Add a friend: name or paymail"
          className="flex-1 min-w-0 rounded-xl bg-[var(--bw-surface)] border border-[#2b2f36] px-3 py-2 text-sm text-white outline-none"
          autoCapitalize="none"
          autoCorrect="off"
        />
        <button
          type="submit"
          disabled={busy || !adding.trim()}
          aria-label="Add friend"
          className="shrink-0 w-10 rounded-xl border-0 flex items-center justify-center"
          style={{ background: 'var(--bw-accent)', color: '#000', opacity: busy || !adding.trim() ? 0.4 : 1 }}
        >
          <UserPlus size={16} />
        </button>
      </form>
      {XFollowsImport && (
        <Suspense fallback={null}>
          <XFollowsImport
            onInviteRest={
              me
                ? (handles: string[]) => {
                    // Open Drops live in your room › Invites (chat/XInvitesSheet), which opens on its confirm.
                    void import('../chat/xInvites').then((m) => {
                      m.requestInvitePrefill(handles);
                      const key = tokenKey('bsv21', me.tokenId);
                      if (key) requestChatRoom(key);
                      handleSelect(asMenuItem('chat'));
                    });
                  }
                : null
            }
          />
        </Suspense>
      )}
      {msg && (
        <p className="text-xs m-0" style={{ color: '#98A2B3' }}>
          {msg}
        </p>
      )}
      <FriendsNotice />
      {joined.notices.map((n) => (
        <div
          key={n.name}
          role="status"
          className="flex items-center justify-between gap-2 rounded-xl border border-[#3a3220] bg-[var(--bw-surface)] px-3 py-2 text-sm text-white"
        >
          <span>
            <span style={{ color: '#E6B84C' }}>Joined {APP_NAME}</span> · {n.who} joined: {handleOf(n.paymail)}
          </span>
          <button
            type="button"
            className="text-xs"
            style={{ color: '#98A2B3' }}
            aria-label={`Dismiss ${n.who} joined`}
            onClick={() => joined.dismiss(n.name)}
          >
            OK
          </button>
        </div>
      ))}
      {contacts.length > 6 && (
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search friends"
          className="rounded-xl bg-[var(--bw-surface)] border border-[#2b2f36] px-3 py-2 text-sm text-white outline-none"
        />
      )}
      {contacts.length === 0 ? (
        <p className="text-sm text-center py-8 m-0" style={{ color: '#98A2B3' }}>
          No friends yet. Add someone by their name or paymail. People you call, chat with or follow show up here too.
        </p>
      ) : (
        <ul className="m-0 p-0 list-none">
          {shown.map((c) => (
            <ContactRow
              key={c.id}
              c={c}
              busy={false}
              onRemove={null}
              onOpen={setOpen}
              messageLabel="Chat"
              extra={<FriendToken c={c} held={held} />}
              onMessage={(x) => {
                if (!x.handle) return;
                requestDm(x.handle);
                handleSelect(asMenuItem('chat'));
              }}
            />
          ))}
        </ul>
      )}
    </div>
  );
};
