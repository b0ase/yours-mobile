import { useKeepOpen } from '../../services/keepOpen';
import { useEffect, useMemo, useState } from 'react';
import { drawNote } from './claimedHost';
import { SignaturePad } from '../signature/SignaturePad';
import { docCard } from '../signature/docCard';
import { useServiceContext } from '../../hooks/useServiceContext';
import {
  DRAW_REVIEW,
  answerDrawRequest,
  currentDrawRequest,
  drawRequestSeq,
  keepDrawing,
  onDrawRequest,
  shortHash,
  takeKeptDrawing,
} from './bitsign';

/**
 * Shows the pad for a paired site's bitsign.drawSignature (bitsign.ts), one request at a time. Done sends the
 * drawing back; Cancel, Back or close is "declined". Nothing is signed with keys or put on-chain here.
 * Lengthwise on a landscape phone with the buttons on the right (SignaturePad sideways, owner 7 Nov 2026). A page that
 * takes Review gets the Review button and "Sign & seal": Review answers { action: 'review' } and keeps the drawing for
 * that page's next ask on the same document.
 */
export function BitsignHost() {
  const [req, setReq] = useState(currentDrawRequest);
  useKeepOpen(!!req);
  useEffect(() => {
    const f = () => setReq(currentDrawRequest());
    f();
    return onDrawRequest(f);
  }, []);
  // Taken once per request (its sequence number): the drawing kept over this page's last Review, if any, for the
  // active account only.
  const { chromeStorageService } = useServiceContext();
  const account = chromeStorageService.getCurrentAccountObject().account?.pubKeys?.identityPubKey ?? '';
  const seq = drawRequestSeq();
  const kept = useMemo(() => (req ? takeKeptDrawing(req, account) : undefined), [req, seq]); // eslint-disable-line react-hooks/exhaustive-deps
  const card = useMemo(() => (req ? docCard() : undefined), [req, seq]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!req) return null;
  const who = req.signerHandle ? (req.signerHandle.startsWith('$') ? req.signerHandle : `$${req.signerHandle}`) : '';
  return (
    <SignaturePad
      key={seq}
      sideways
      initialStrokes={kept}
      card={card}
      onCancel={() => answerDrawRequest(null)}
      onSave={(path) => answerDrawRequest(path)}
      onReview={
        req.review
          ? (strokes) => {
              keepDrawing(req, strokes, account);
              answerDrawRequest(DRAW_REVIEW);
            }
          : undefined
      }
      // NATIVE_SEAL_ENABLED written out (literal env) so a store bundle drops the words (review 24 S1).
      saveLabel={
        req.review &&
        !(
          import.meta.env.VITE_STORE_BUILD === '1' ||
          import.meta.env.VITE_CHANNEL === 'ios-store' ||
          import.meta.env.VITE_CHANNEL === 'android-play'
        )
          ? 'Sign & seal'
          : 'Done'
      }
      turnInfo={{ title: req.title || 'Document', code: `#${req.docHash.slice(0, 8)}`, signer: who || undefined }}
      note={drawNote(req.origin, !!req.review)}
      details={
        <div className="bw-sigpad-doc">
          <strong>{req.title || 'Document'}</strong>
          {req.ref && <span>Ref {req.ref}</span>}
          {req.fieldLabel && <span>{req.fieldLabel}</span>}
          <span>Document {shortHash(req.docHash)}</span>
          {who && <span>Sign as {who}</span>}
        </div>
      }
    />
  );
}

export default BitsignHost;
