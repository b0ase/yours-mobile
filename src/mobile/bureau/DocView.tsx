import { useEffect, useRef, useState } from 'react';
import type { DocContent } from './api';

const MAX_PAGES = 40;

/** Every page of a PDF at the pane's width (pdf.js loaded on first use). */
const PdfView = ({ bytes }: { bytes: Uint8Array }) => {
  const box = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'failed'>('loading');
  const [pages, setPages] = useState(0);
  useEffect(() => {
    let live = true;
    let release: (() => Promise<void>) | null = null;
    void (async () => {
      try {
        const { openPdf, renderPage } = await import('./pdf');
        const { doc, destroy } = await openPdf(bytes);
        release = destroy;
        if (!live || !box.current) return;
        const n = Math.min(doc.numPages, MAX_PAGES);
        setPages(doc.numPages);
        box.current.replaceChildren();
        const width = Math.max(280, Math.min(900, box.current.clientWidth - 24));
        for (let i = 1; i <= n && live; i++) {
          const c = document.createElement('canvas');
          c.className = 'bu-pdf-page';
          box.current.appendChild(c);
          await renderPage(doc, i, c, width);
        }
        if (live) setState('ok');
      } catch {
        if (live) setState('failed');
      }
    })();
    return () => {
      live = false;
      void release?.();
    };
  }, [bytes]);
  return (
    <div className="bu-pdf">
      {state === 'loading' && <p className="bu-note">Opening the PDF…</p>}
      {state === 'failed' && <p className="bu-note">This PDF could not be shown.</p>}
      {state === 'ok' && pages > MAX_PAGES && <p className="bu-note">Showing the first {MAX_PAGES} pages.</p>}
      <div ref={box} />
    </div>
  );
};

/** A constant, before the document's own text: it fetches, frames and sends nothing. The text itself is never changed. */
const FETCH_NOTHING =
  "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'\">";

/** A frame still follows a tapped link. Best effort: once it loads anything after the document, it is closed. */
const HtmlView = ({ html, title }: { html: string; title: string }) => {
  const loads = useRef(0);
  const [left, setLeft] = useState(false);
  if (left) return <p className="bu-note">This document tried to open another page.</p>;
  return (
    <iframe
      className="bu-html"
      // No scripts, forms, pop-ups, same origin or top navigation.
      sandbox=""
      srcDoc={FETCH_NOTHING + html}
      title={title}
      onLoad={() => {
        loads.current += 1;
        if (loads.current > 1) setLeft(true);
      }}
    />
  );
};

export const DocView = ({ content, title }: { content: DocContent; title: string }) => {
  switch (content.kind) {
    case 'pdf':
      return <PdfView bytes={content.bytes} />;
    case 'html':
      return <HtmlView key={content.html} html={content.html} title={title} />;
    case 'image':
      return (
        <img
          className="bu-img"
          alt={title}
          src={URL.createObjectURL(new Blob([content.bytes as BlobPart], { type: content.mime }))}
        />
      );
    case 'text':
      return <pre className="bu-text">{content.text}</pre>;
    case 'encrypted':
      return <p className="bu-note">{content.reason} Opening those here is coming.</p>;
    case 'empty':
      return <p className="bu-note">{content.reason}</p>;
    case 'other':
      return <p className="bu-note">This file type ({content.mime}) can’t be shown here.</p>;
  }
};
