import { useEffect, useMemo, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { ArrowLeft, BadgeCheck, Lock, MessageCircle, Wallet } from 'lucide-react';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { asMenuItem } from '../tabs/tabs';
import { requestDm } from '../chat/segmentNav';
import { requestPay } from './payNav';
import { Avatar } from '../chat/ContactViews';
import { canMessage, payTarget, type Contact } from '../chat/contacts';
import { defaultHttp } from '../chat/api';
import { buildCard, loadCardInputs, type CardInputs } from './contactCardData';
import { editContact, writesFreeHere } from '../book/store';
import { EVERYWHERE } from '../book/cards';
import { useDraft } from '../book/draft';

const f = (u: string, i?: RequestInit) => fetch(u, i);
const http = defaultHttp(Capacitor.isNativePlatform());
const getJson = async (url: string) => {
  const r = await http({ method: 'GET', url, headers: {} });
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  return r.data;
};

const MUTED = '#98A2B3';
const NAMES_SHOWN = 3;

const Line = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="bw-abook-card-line">
    <span className="bw-abook-card-label">{label}</span>
    <div className="min-w-0 flex-1">{children}</div>
  </div>
);

const Verified = ({ title }: { title: string }) => (
  <BadgeCheck size={13} aria-label={title} style={{ color: 'var(--bw-accent)', flexShrink: 0 }} />
);

/** One contact, opened from a notebook row. Public half: published or provable only. Private half: their card in the address book. */
export const ContactCard = ({ c, onBack }: { c: Contact; onBack: () => void }) => {
  const { handleSelect } = useBottomMenu();
  const [inputs, setInputs] = useState<CardInputs>({ contact: c });
  const [pic, setPic] = useState(0);
  const [allNames, setAllNames] = useState(false);
  const [saved, setSaved] = useState('');
  const keep = (...edit: [Parameters<typeof editContact>[2], Parameters<typeof editContact>[3]?]) =>
    setSaved(
      editContact(c.cards ?? [], c, ...edit)
        ? 'Saved on this device.'
        : 'No room on this device: only kept while the app is open.',
    );
  const mine = useDraft({ email: c.mine?.email ?? '', phone: c.mine?.phone ?? '', notes: c.mine?.notes ?? '' }, keep);
  // `c` is new whenever the address book changes, so this follows it.
  const free = !!c.identityKey && writesFreeHere(c.identityKey);

  useEffect(() => {
    let live = true;
    void loadCardInputs(c, f, getJson).then((i) => live && setInputs(i));
    return () => {
      live = false;
    };
  }, [c]);

  const card = useMemo(() => buildCard(inputs), [inputs]);
  const avatar = card.avatars[Math.min(pic, card.avatars.length - 1)] ?? null;
  const pay = payTarget(c);
  const names = allNames ? card.opnsNames : card.opnsNames.slice(0, NAMES_SHOWN);

  const chat = () => {
    if (!c.handle) return;
    requestDm(c.handle);
    handleSelect(asMenuItem('chat'));
  };
  const payNow = () => {
    if (!pay) return;
    requestPay(pay);
    handleSelect(asMenuItem('bsv'));
  };
  const edit = (k: 'email' | 'phone' | 'notes') => (e: { target: { value: string } }) => {
    setSaved('');
    mine.type(k, e.target.value);
  };
  const save = () => {
    setSaved('Saved on this device.');
    mine.keep('email', 'phone', 'notes');
  };

  return (
    <div className="bw-abook-card">
      <button type="button" className="bw-abook-card-back" onClick={onBack}>
        <ArrowLeft size={14} aria-hidden="true" /> All contacts
      </button>

      <div className="flex items-center gap-3">
        <Avatar title={card.title} src={avatar} size={72} />
        <div className="min-w-0">
          <div className="text-[17px] font-bold text-white truncate">{card.title}</div>
          {card.main && (
            <div className="text-xs truncate" style={{ color: MUTED }}>
              {card.main}
            </div>
          )}
        </div>
      </div>
      {card.avatars.length > 1 && (
        <div className="bw-abook-card-thumbs" aria-label="Their pictures">
          {card.avatars.map((u, i) => (
            <button
              key={u}
              type="button"
              aria-label={`Picture ${i + 1}`}
              aria-pressed={i === pic}
              onClick={() => setPic(i)}
            >
              <img src={u} alt="" />
            </button>
          ))}
        </div>
      )}

      <div className="flex gap-2">
        <button type="button" className="bw-abook-card-btn" disabled={!canMessage(c)} onClick={chat}>
          <MessageCircle size={14} aria-hidden="true" /> Chat
        </button>
        <button type="button" className="bw-abook-card-btn" disabled={!pay} onClick={payNow}>
          <Wallet size={14} aria-hidden="true" /> Pay
        </button>
        {card.opnsNames.length > NAMES_SHOWN && (
          <button type="button" className="bw-abook-card-btn" onClick={() => setAllNames((v) => !v)}>
            {allNames ? 'Fewer names' : 'View names'}
          </button>
        )}
      </div>

      {card.otherPaymails.length > 0 && (
        <Line label="Also">
          {card.otherPaymails.map((p) => (
            <div key={p} className="truncate">
              {p}
            </div>
          ))}
        </Line>
      )}
      {names.length > 0 && (
        <Line label="Names">
          {names.map((n) => (
            <div key={n} className="flex items-center gap-1">
              <span className="truncate">{n}</span>
              <Verified title="Verified on chain" />
              <span className="text-[10px]" style={{ color: MUTED }}>
                verified on chain
              </span>
            </div>
          ))}
        </Line>
      )}
      {card.x && (
        <Line label="X">
          <span className="flex items-center gap-1">
            {card.x} <Verified title="Signed in with X" />
            <span className="text-[10px]" style={{ color: MUTED }}>
              signed in with X
            </span>
          </span>
        </Line>
      )}
      {card.twetch && <Line label="Twetch">{card.twetch}</Line>}
      {card.businesses.length > 0 && (
        <Line label="Work">
          {card.businesses.map((b) => (
            <div key={b.label} className="flex items-center gap-1">
              {b.url ? (
                <a href={b.url} target="_blank" rel="noopener noreferrer" className="underline">
                  {b.label}
                </a>
              ) : (
                <span style={b.verified ? undefined : { color: MUTED }}>{b.label}</span>
              )}
              {b.verified && <Verified title="From a public register" />}
            </div>
          ))}
        </Line>
      )}
      {card.bio && (
        <Line label="Bio">
          <p className="bw-abook-card-bio m-0">
            <span className="text-[10px]" style={{ color: MUTED }}>
              says{' '}
            </span>
            {card.bio}
          </p>
        </Line>
      )}

      <section className="bw-abook-card-private" aria-label="Private notes">
        <div className="flex items-center gap-1 text-xs font-bold" style={{ color: 'var(--bw-accent)' }}>
          <Lock size={12} aria-hidden="true" /> Only you can see this
        </div>
        {c.cards?.length || c.identityKey || c.handle || c.paymail || c.address ? (
          <>
            <input
              type="email"
              placeholder="Email"
              value={mine.text('email')}
              onChange={edit('email')}
              autoCapitalize="none"
              autoComplete="off"
            />
            <input
              type="tel"
              placeholder="Phone"
              value={mine.text('phone')}
              onChange={edit('phone')}
              autoComplete="off"
            />
            <textarea placeholder="Notes" rows={3} value={mine.text('notes')} onChange={edit('notes')} />
            {c.identityKey && (
              <label className="flex items-center gap-2 text-xs text-white">
                <input
                  type="checkbox"
                  style={{ width: 'auto', flex: 'none', accentColor: 'var(--bw-accent)' }}
                  checked={free}
                  onChange={(e) => keep({ writesFree: e.target.checked ? EVERYWHERE : [] })}
                />
                Their mail to you needs no stamp
              </label>
            )}
            <div className="flex items-center gap-2">
              <button type="button" className="bw-abook-card-btn" onClick={save}>
                Save
              </button>
              {saved && (
                <span className="text-[11px]" style={{ color: MUTED }}>
                  {saved}
                </span>
              )}
            </div>
          </>
        ) : (
          <p className="text-[11px] m-0" style={{ color: MUTED }}>
            Notes need a name, paymail or key for this contact.
          </p>
        )}
      </section>
    </div>
  );
};
