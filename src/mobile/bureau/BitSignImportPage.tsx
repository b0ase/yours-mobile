import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { OLDER_AGREEMENTS_ROUTE } from '../bmail/documents';
import { ChevronLeft } from 'lucide-react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useBackClose } from '../backStack';
import { TopNav } from '../../components/TopNav';
import { DocView } from './DocView';
import { bureauClient } from './session';
import { checkVaultSeal, onChainTxid, vaultItemName, vaultSealLine, type VaultSeal } from './legacy';
import { appSealLookup } from './sealProof';
import type { DocContent, VaultItem } from './api';
import './agreements.css';

/** Kept for the session: a seal once found isn't looked up again. */
const seals = appSealLookup();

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
  const [content, setContent] = useState<DocContent | null>(null);
  const [found, setFound] = useState<Record<string, VaultSeal>>({});
  useBackClose(!!sel, () => setSel(null));
  // One at a time, newest first: the list shows at once and each seal's line follows.
  useEffect(() => {
    let live = true;
    void (async () => {
      for (const r of rows ?? []) {
        if (!onChainTxid(r)) continue;
        const seal = await checkVaultSeal(r, seals.lookup);
        if (!live) return;
        // One opened meanwhile has the fuller answer.
        if (seal) setFound((cur) => (cur[r.id] === 'sealed' ? cur : { ...cur, [r.id]: seal }));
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
    setContent(null);
    void (async () => {
      try {
        const doc = await client.open(sel.id);
        if (!live) return;
        setContent(doc.content);
        // Only an opened document can be held to its seal.
        const seal = await checkVaultSeal(sel, seals.lookup, doc.bytes);
        if (live && seal) setFound((cur) => ({ ...cur, [sel.id]: seal }));
      } catch (e) {
        if (live) setContent({ kind: 'empty', reason: e instanceof Error ? e.message : String(e) });
      }
    })();
    return () => {
      live = false;
    };
  }, [client, sel]);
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
              <p className="ag-fine">{vaultSealLine(sel, found[sel.id])}</p>
              <div className="ag-paper ag-doc">
                {content ? (
                  <DocView content={content} title={vaultItemName(sel)} />
                ) : (
                  <p className="ag-note">Opening…</p>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default BitSignImportPage;
