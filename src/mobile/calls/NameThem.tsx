import { useState } from 'react';
import { addContact } from '../book/store';

/** Saved under a short key, because the name they gave couldn't be checked: the person can type one of their own. */
export const NameThem = ({ of, onDone }: { of: string; onDone: (problem?: string) => void }) => {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const save = () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    void addContact({ key: of, name: name.trim() }).then(
      () => onDone(),
      (e) => onDone(e instanceof Error ? e.message : String(e)),
    );
  };
  return (
    <form
      data-testid="name-them"
      className="w-full rounded-xl p-3 flex flex-col gap-2 text-left text-white"
      style={{ background: 'var(--bw-surface)', border: '1px solid #2b2f36' }}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <span className="text-[13px]">Added. We couldn’t check the name they gave. What do you call them?</span>
      <div className="flex gap-2">
        <input
          aria-label="Their name"
          autoFocus
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          className="flex-1 min-w-0 rounded-lg px-3 text-[15px] text-white"
          style={{ background: 'var(--bw-bg)', border: '1px solid #2b2f36', minHeight: 44 }}
        />
        <button
          type="submit"
          disabled={!name.trim() || busy}
          className="rounded-lg px-4 font-semibold disabled:opacity-50"
          style={{ background: 'var(--bw-accent)', color: '#1a1300', minHeight: 44 }}
        >
          Save
        </button>
      </div>
      <button
        type="button"
        onClick={() => onDone()}
        className="self-start text-xs text-[#98A2B3]"
        style={{ minHeight: 32 }}
      >
        Not now
      </button>
    </form>
  );
};
