import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { OLDER_AGREEMENTS_ROUTE } from '../bmail/documents';
import { ChevronLeft } from 'lucide-react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useBackClose } from '../backStack';
import { TopNav } from '../../components/TopNav';
import { DocView } from './DocView';
import { bureauClient } from './session';
import {
  checkVaultSeal,
  onChainTxid,
  vaultItemName,
  vaultSealLine,
  vaultSealNote,
  type VaultCheck,
  type VaultSeal,
} from './legacy';
import { appSealLookup } from './sealProof';
import { classifyBytes, type DocContent, type VaultItem } from './api';
import './agreements.css';

/** Kept for the session: a seal once found isn't looked up again. */
const seals = appSealLookup();
/** How long an opened document waits for its record before it is shown without that check. */
const CHECK_MS = 10_000;
/** What has something to read. The rest is a line saying why there isn't. */
const READABLE: ReadonlySet<DocContent['kind']> = new Set(['html', 'pdf', 'image', 'text']);

/**
 * Import from bit-sign (/m/bmail/older-agreements/bit-sign), opened once from Settings › Tools: the documents this identity
 * signed or stored on bit-sign, read-only, signed in with the wallet's identity key. Not on the Agreements screen
 * (owner, 18 Oct 2026: bit-sign is retired quietly; its documents are reachable, not branded on the main view).
 */
const BitSignImportPage = () => {
  const navigate = useNavigate();
  const { apiContext } = useServiceContext();
  const client = useMemo(() => bureauClient(apiContext), [apiContext]);
  const [rows, setRows] = useState<VaultItem[] | null>(null);
  const [err, setErr] = useState('');
  const [sel, setSel] = useState<VaultItem | null>(null);
  /** The file and what was found about it, always set together: the words are about the file, on its details screen. */
  const [opened, setOpened] = useState<{ id: string; content: DocContent; check: VaultCheck | null } | null>(null);
  // Never the last document, or what was found about it, under another one's name.
  const doc = opened && opened.id === sel?.id ? opened : null;
  const [found, setFound] = useState<Record<string, VaultSeal>>({});
  /** The document itself opens on a screen of its own, where nothing is said about its record. */
  const [preview, setPreview] = useState(false);
  useBackClose(!!sel, () => setSel(null));
  useBackClose(preview, () => setPreview(false));
  // One at a time, newest first: the list shows at once and each seal's line follows.
  useEffect(() => {
    let live = true;
    void (async () => {
      for (const r of rows ?? []) {
        if (!onChainTxid(r)) continue;
        const seal = await checkVaultSeal(r, seals.lookup);
        if (!live) return;
        if (seal) setFound((cur) => ({ ...cur, [r.id]: seal.seal }));
      }
    })();
    return () => {
      live = false;
    };
  }, [rows]);
  useEffect(() => {
    client
      .vault()
      .then(setRows)
      .catch((e: Error) => setErr(e.message));
  }, [client]);
  useEffect(() => {
    if (!sel) return;
    let live = true;
    setOpened(null);
    setPreview(false);
    void (async () => {
      try {
        const got = await client.open(sel.id);
        const check = await Promise.race([
          checkVaultSeal(sel, seals.lookup, got.bytes),
          new Promise<VaultCheck>((done) => setTimeout(() => done({ seal: 'unchecked' }), CHECK_MS)),
        ]);
        const content = check?.shown ? classifyBytes(check.shown, got.mime ?? '') : got.content;
        if (live) setOpened({ id: sel.id, content, check });
      } catch (e) {
        if (live)
          setOpened({
            id: sel.id,
            content: { kind: 'empty', reason: e instanceof Error ? e.message : String(e) },
            check: null,
          });
      }
    })();
    return () => {
      live = false;
    };
  }, [client, sel]);
  if (preview && doc)
    return (
      <div className="ag">
        <TopNav />
        <header className="ag-top">
          <button type="button" className="ag-btn ag-back" onClick={() => setPreview(false)}>
            <ChevronLeft size={16} aria-hidden="true" /> Back
          </button>
          <h1 className="ag-title">Document preview</h1>
        </header>
        <div className="ag-paper ag-doc">
          <DocView content={doc.content} title="Document preview" />
        </div>
      </div>
    );
  return (
    <div className={`ag ag-two ag-pane-${sel ? 'detail' : 'list'}`}>
      {/* The wallet's top bar, as bMail (BMailPage): on the wide layout it is clipped by the shell. */}
      <TopNav />
      <header className="ag-top">
        <button type="button" className="ag-btn ag-back" onClick={() => navigate(OLDER_AGREEMENTS_ROUTE)}>
          <ChevronLeft size={16} aria-hidden="true" /> Agreements
        </button>
        <h1 className="ag-title">Earlier documents</h1>
      </header>
      <div className="ag-body">
        <div className="ag-list">
          {err && <p className="ag-err">{err}</p>}
          {!err && rows === null && <p className="ag-note">Opening your earlier documents…</p>}
          {rows && rows.length === 0 && <p className="ag-note">Nothing to import.</p>}
          {(rows ?? []).map((r) => (
            <div key={r.id} className={`ag-item${sel?.id === r.id ? ' on' : ''}`}>
              <button type="button" className="ag-item-main" onClick={() => setSel(r)}>
                <span className="ag-item-title">{vaultItemName(r)}</span>
                <span className="ag-item-sub">
                  {vaultSealLine(r, found[r.id])} · {new Date(r.created_at).toLocaleDateString()}
                </span>
              </button>
            </div>
          ))}
        </div>
        <div className="ag-view">
          {!sel ? (
            <div className="ag-blank">
              <p>Documents you signed or stored with this identity before agreements moved into bMail, read-only.</p>
            </div>
          ) : (
            <div className="ag-detail">
              <div className="ag-bar">
                <button type="button" className="ag-btn ag-back" onClick={() => setSel(null)}>
                  <ChevronLeft size={16} aria-hidden="true" /> Back
                </button>
                <div className="ag-h ag-grow">{vaultItemName(sel)}</div>
              </div>
              <p className="ag-fine">
                {vaultSealLine(sel, doc?.check?.seal ?? (doc ? 'unchecked' : undefined))}.{' '}
                {vaultSealNote(doc?.check ?? null)}
              </p>
              {!doc && <p className="ag-note">Opening…</p>}
              {doc && READABLE.has(doc.content.kind) && (
                <button type="button" className="ag-btn primary" onClick={() => setPreview(true)}>
                  Read the document
                </button>
              )}
              {doc && !READABLE.has(doc.content.kind) && <DocView content={doc.content} title={vaultItemName(sel)} />}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default BitSignImportPage;
