import { useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Download, FileText, Image as ImageIcon, Play } from 'lucide-react';
import type { BchatClient } from './api';
import type { ChatMessage } from './messages';
import RoomDocViewer from './RoomDocViewer';
import { formatSize, mediaPayload } from './roomMediaInfo';
import { BPulse } from '../../components/BPulse';

/** Files the wallet opens itself (RoomDocViewer): documents and text. */
const READABLE_RE = /^(text\/|application\/(xhtml\+xml|xml|json)$)/;
const READABLE_NAME_RE = /\.(html?|md|markdown|txt)$/i;

/**
 * Attachments in chat rooms: RoomMediaBubble draws one (bit-sign `kind: 'media'`). Bytes are member-gated, so
 * they are fetched with the session only when shown: images straight away, video and audio on tap, other files
 * on tap to save (browser builds); documents and text open in the wallet's own viewer. Nothing autoplays. Sending lives in the chat bar (chat/ComposerBar.tsx), and
 * link previews in chat/MessageLinks.tsx.
 */
const GOLD = 'var(--bw-accent-hi)';

export const RoomMediaBubble = ({
  client,
  ticker,
  message,
}: {
  client: BchatClient;
  ticker: string;
  message: ChatMessage;
}) => {
  const p = mediaPayload(message);
  const mime = (p?.mime || '').toLowerCase();
  const kind = mime.startsWith('image/')
    ? 'image'
    : mime.startsWith('video/')
      ? 'video'
      : mime.startsWith('audio/')
        ? 'audio'
        : 'file';
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [reading, setReading] = useState(false);
  const urlRef = useRef<string | null>(null);

  const load = async () => {
    if (!p?.media_id || state === 'loading' || url) return;
    setState('loading');
    try {
      const blob = await client.mediaBlob(ticker, p.media_id, mime);
      const u = URL.createObjectURL(blob);
      urlRef.current = u;
      setUrl(u);
      setState('idle');
    } catch {
      setState('error');
    }
  };
  useEffect(() => {
    if (kind === 'image') void load();
    return () => {
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p?.media_id]);

  if (!p) return null;
  const name = p.filename || 'Attachment';
  const size = typeof p.byte_size === 'number' ? formatSize(p.byte_size) : '';
  // Documents and text open in the wallet (owner, 6 Dec 2026: never "open the room on bChatX"). Other files are
  // saved to this computer on tap (web, extension, Desktop); the phone apps have no download folder for them.
  const readable = kind === 'file' && (READABLE_RE.test(mime) || READABLE_NAME_RE.test(p?.filename || ''));
  const savable = kind === 'file' && !readable && !Capacitor.isNativePlatform();
  const save = async () => {
    if (!p.media_id || state === 'loading') return;
    setState('loading');
    try {
      const blob = await client.mediaBlob(ticker, p.media_id, mime);
      const u = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = u;
      a.download = name;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 30_000);
      setState('idle');
    } catch {
      setState('error');
    }
  };

  if (kind === 'image')
    return url ? (
      <img src={url} alt={name} className="block rounded-xl mb-1" style={{ maxHeight: '18rem', maxWidth: '100%' }} />
    ) : (
      <div
        className="flex items-center gap-2 py-6 px-4 rounded-xl mb-1 text-[12px]"
        style={{ background: 'rgba(0,0,0,0.25)' }}
      >
        <ImageIcon size={16} /> {state === 'error' ? 'Could not load photo' : 'Loading photo…'}
      </div>
    );

  if ((kind === 'video' || kind === 'audio') && url)
    return kind === 'video' ? (
      <video
        src={url}
        controls
        playsInline
        preload="metadata"
        className="block rounded-xl mb-1 bg-black"
        style={{ maxHeight: '60vh', maxWidth: '100%' }}
      />
    ) : (
      <audio src={url} controls preload="metadata" className="block mb-1" style={{ maxWidth: '17rem' }} />
    );

  return (
    <>
      <button
        type="button"
        onClick={() => (kind === 'file' ? (readable ? setReading(true) : savable && void save()) : void load())}
        disabled={kind === 'file' && !savable && !readable}
        className="flex w-[16.5rem] max-w-full min-w-0 items-center gap-3 rounded-xl px-3 py-3 mb-1 text-left"
        style={{ background: 'rgba(0,0,0,0.3)' }}
        aria-label={kind === 'file' ? (readable ? `Open ${name}` : savable ? `Save ${name}` : name) : `Play ${name}`}
      >
        <span
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full"
          style={{ background: '#000', border: `1px solid color-mix(in srgb, ${GOLD} 40%, transparent)` }}
        >
          {kind !== 'file' ? (
            <Play size={18} color={GOLD} fill={GOLD} />
          ) : savable ? (
            <Download size={18} color={GOLD} />
          ) : (
            <FileText size={18} color={GOLD} />
          )}
        </span>
        <span className="min-w-0">
          <span className="block truncate text-[13px] font-semibold">{name}</span>
          <span className="block text-[11px] opacity-70">
            {state === 'loading' ? (
              <BPulse size={11} />
            ) : state === 'error' ? (
              'Could not load. Tap to retry.'
            ) : kind === 'file' ? (
              `${size}${size ? ' · ' : ''}${readable ? 'tap to open' : savable ? 'tap to save' : 'file'}`
            ) : (
              `${kind === 'video' ? 'Video' : 'Audio'}${size ? ` · ${size}` : ''} · tap to play`
            )}
          </span>
        </span>
      </button>
      {reading && p.media_id && (
        <RoomDocViewer
          client={client}
          ticker={ticker}
          doc={{ id: '', fileName: name, mediaId: p.media_id, mime: mime || null }}
          info={null}
          state={null}
          onClose={() => setReading(false)}
        />
      )}
    </>
  );
};
