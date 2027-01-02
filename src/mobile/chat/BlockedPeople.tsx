import { Fragment, useState } from 'react';
import { Avatar } from './ContactViews';
import { claimLabel, contactLine, filterContacts, type Claim, type Contact } from './contacts';
import type { Unblocker } from './useBlocked';

const GOLD = 'var(--bw-accent-hi)';
const LINE = '#1f2127';
const MUTED = '#8a8f98';
const BUTTON = 'shrink-0 rounded-xl px-3 py-1 text-[12px] font-bold bg-transparent disabled:opacity-40';
const ELLIPSIS = 'overflow-hidden text-ellipsis whitespace-nowrap';

const Row = ({ c, children }: { c: Contact; children: React.ReactNode }) => (
  <li className="flex items-center gap-3 py-2" style={{ borderBottom: `1px solid ${LINE}` }}>
    <span className="shrink-0" style={{ opacity: 0.45 }}>
      <Avatar title={c.name} src={c.avatar} size={36} />
    </span>
    <span className="flex-1 min-w-0">
      <span className={`block text-[14px] font-semibold ${ELLIPSIS}`} style={{ color: MUTED }}>
        {c.name}
      </span>
      <span className={`block text-[11px] ${ELLIPSIS}`} style={{ color: MUTED }}>
        {contactLine(c)}
      </span>
    </span>
    {children}
  </li>
);

/** The end of Contacts: who is blocked, each with Unblock and nothing else. A name that isn't confirmed is asked about first. */
export const BlockedGroup = ({ people, unblocker }: { people: Contact[]; unblocker: Unblocker }) => {
  const [busy, setBusy] = useState('');
  const [problem, setProblem] = useState('');
  /** What is blocked and only claimed by somebody: each is taken off only by pressing exactly that. */
  const [ask, setAsk] = useState<{ id: string; claims: Claim[] } | null>(null);
  const run = (c: Contact, job: Promise<Claim[]>) => {
    setBusy(c.id);
    setProblem('');
    job
      .then((claims) => setAsk(claims.length ? { id: c.id, claims } : null))
      .catch((e: unknown) => setProblem(`Couldn’t unblock ${c.name}. ${e instanceof Error ? e.message : ''}`.trim()))
      .finally(() => setBusy(''));
  };
  if (!people.length) return null;
  return (
    <section aria-label="Blocked people">
      <div className="mt-4 text-[11px] font-bold uppercase tracking-wide" style={{ color: MUTED }}>
        Blocked
      </div>
      <ul className="m-0 p-0 list-none">
        {people.map((c) => (
          <Fragment key={c.id}>
            <Row c={c}>
              {ask?.id !== c.id && (
                <button
                  type="button"
                  disabled={!!busy}
                  aria-label={`Unblock ${c.name}`}
                  onClick={() => run(c, unblocker.own(c))}
                  className={BUTTON}
                  style={{ border: `1px solid ${LINE}`, color: GOLD }}
                >
                  {busy === c.id ? 'Unblocking…' : 'Unblock'}
                </button>
              )}
            </Row>
            {ask?.id === c.id && (
              <li className="py-2 text-[12px]" style={{ borderBottom: `1px solid ${LINE}`, color: MUTED }}>
                {ask.claims.map((x) => {
                  const who = claimLabel(x);
                  return (
                    <div key={who} className="mb-2">
                      <p className="m-0 mb-2">
                        {`You blocked ${who}. We can’t confirm that this contact is ${who}. Unblocking lets ${who} reach you again, whoever that is.`}
                      </p>
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => {
                          const left = ask.claims.filter((y) => y !== x);
                          run(
                            c,
                            unblocker.claim(x).then(() => left),
                          );
                        }}
                        className={BUTTON}
                        style={{ border: `1px solid ${LINE}`, color: GOLD }}
                      >
                        {`Unblock ${who}`}
                      </button>
                    </div>
                  );
                })}
                <button
                  type="button"
                  onClick={() => setAsk(null)}
                  className={BUTTON}
                  style={{ border: `1px solid ${LINE}`, color: '#fff' }}
                >
                  Keep blocked
                </button>
              </li>
            )}
          </Fragment>
        ))}
      </ul>
      {problem && (
        <p role="alert" className="text-xs mt-2 text-[#F97066]">
          {problem}
        </p>
      )}
    </section>
  );
};

/** Somebody blocked who was searched for: shown, greyed, and not to be picked. */
export const BlockedMatches = ({ people, query }: { people: Contact[]; query: string }) => {
  const found = query.trim() ? filterContacts(people, query) : [];
  if (!found.length) return null;
  return (
    <ul aria-label="Blocked" className="m-0 p-0 list-none">
      {found.map((c) => (
        <Row key={c.id} c={c}>
          <span className="shrink-0 text-[11px] font-bold" style={{ color: MUTED }}>
            Blocked
          </span>
        </Row>
      ))}
    </ul>
  );
};
