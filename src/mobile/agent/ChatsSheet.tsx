import { useState } from 'react';
import { createPortal } from 'react-dom';
import { MessagesSquare, Plus, Trash2 } from 'lucide-react';
import { useBackClose } from '../backStack';
import { chatShortName } from './chatName';
import { whenText, type SavedChat } from './chatHistory';

const GOLD = 'var(--bw-accent-hi)';
const PANEL = '#17191E';
const LINE = '#2b2f36';
const MUTED = '#98A2B3';

/**
 * The gold bar at the top of Ask b (owner, 7 Dec 2026: it was Apps; Apps is still one swipe up). Same look as the
 * Apps bar it replaced (look/chamfer.css .bw-apps-bar).
 */
export const ChatsBar = ({ onOpen, disabled }: { onOpen: () => void; disabled?: boolean }) => (
  <button
    type="button"
    className="bw-apps-bar relative z-10"
    onClick={onOpen}
    disabled={disabled}
    style={disabled ? { opacity: 0.5 } : undefined}
  >
    <MessagesSquare size={15} aria-hidden />
    Chats
  </button>
);

/** "Previous chats": New chat on top, then this account's chats on this device, newest first. */
export const ChatsSheet = ({
  chats,
  currentId,
  onPick,
  onNew,
  onDelete,
  onClose,
}: {
  chats: SavedChat[];
  /** The chat open now (marked, and New chat is the way out of it). */
  currentId: string | null;
  onPick: (chat: SavedChat) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}) => {
  useBackClose(true, onClose);
  // Delete takes two taps: the bin, then "Delete" on the same row.
  const [arming, setArming] = useState<string | null>(null);
  const now = Date.now();
  return createPortal(
    <div className="fixed inset-0 z-[150] flex items-end bg-black/60" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Previous chats"
        className="w-full max-h-[80vh] flex flex-col rounded-t-2xl"
        style={{
          background: PANEL,
          borderTop: `1px solid ${LINE}`,
          paddingBottom: 'max(env(safe-area-inset-bottom), 12px)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 px-5 pt-4 pb-2">
          <p className="m-0 text-base font-bold text-white">Previous chats</p>
          <p className="m-0 mt-0.5 text-[11px]" style={{ color: MUTED }}>
            Kept on this device for this account only.
          </p>
        </div>
        <button
          type="button"
          onClick={onNew}
          className="shrink-0 mx-3 mb-1 flex items-center gap-2 rounded-xl px-3 py-2.5 text-left text-sm font-bold border-0"
          style={{ background: 'transparent', color: GOLD, border: `1px solid ${LINE}` }}
        >
          <Plus size={16} aria-hidden /> New chat
        </button>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-2">
          {chats.length === 0 && (
            <p className="px-2 py-6 text-center text-[13px]" style={{ color: MUTED }}>
              No previous chats yet. Your chats with b will show here.
            </p>
          )}
          {chats.map((c) => {
            const open = c.id === currentId;
            return (
              <div key={c.id} className="flex items-center" style={{ borderBottom: `1px solid ${LINE}` }}>
                <button
                  type="button"
                  onClick={() => onPick(c)}
                  className="min-w-0 flex-1 px-2 py-2.5 text-left border-0 bg-transparent"
                  aria-current={open ? 'true' : undefined}
                >
                  <span className="block truncate text-[14px] font-semibold" style={{ color: open ? GOLD : '#F2F2F0' }}>
                    {c.title}
                  </span>
                  <span className="block truncate text-[11px]" style={{ color: MUTED }}>
                    {open ? 'Open now · ' : ''}
                    {whenText(c.updatedAt, now)} · <span className="font-mono">{chatShortName(c.id)}</span>
                  </span>
                </button>
                {arming === c.id ? (
                  <button
                    type="button"
                    onClick={() => {
                      setArming(null);
                      onDelete(c.id);
                    }}
                    className="shrink-0 rounded-full px-3 py-1 text-xs font-bold border-0"
                    style={{ background: '#ff6b6b', color: '#1a0000' }}
                  >
                    Delete
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label={`Delete chat: ${c.title}`}
                    onClick={() => setArming(c.id)}
                    className="shrink-0 p-2.5 border-0 bg-transparent"
                    style={{ color: MUTED }}
                  >
                    <Trash2 size={16} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
};
