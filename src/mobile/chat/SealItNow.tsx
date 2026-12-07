import { useEffect, useState } from 'react';
import { FileSignature } from 'lucide-react';
import { useSheetPrice } from '../../components/DollarAmount';
import { useServiceContext } from '../../hooks/useServiceContext';
import { nativeAuth } from '../siteGateNative';
import { askWalletPassword } from '../siteGatePassword';
import type { BchatClient } from './api';
import { docInfoFromHtml, type CardState, type DocInfo } from './roomDocState';
import { approveSealPaymentResult, approveSealWithSheetOutcome } from './sealApproval';
import {
  SEAL_NOW_BUSY_LABEL,
  SEAL_NOW_LABEL,
  decodeExact,
  parseSealNowPlan,
  sealNowQuery,
  sealNowView,
  sealedNowState,
  type SealNowPlan,
} from './sealNow';
import { heldText, sealNow, sealNowHold } from './sealNowFlow';
import { SealPaySheet } from './SealPaySheet';
import { sealReason, type SealSheetInfo } from './sealScreen';
import { forgetDocStatus, loadDocBytes, type RoomDocRef } from './useRoomDoc';

const GOLD = 'var(--bw-accent-hi)';

/**
 * "Seal it now" on a room document card that is fully signed with no transaction on record (owner, 7 Dec 2026;
 * rules: sealNow.ts; the seal: sealNowFlow.ts). Loaded lazily by RoomDocCard behind NATIVE_SEAL_ENABLED, so a store
 * build carries none of it, and mounted only while the card is 'unsealed'.
 *
 * It looks first, once per document: a seal already on chain → the card shows it (onSealed) and nobody pays; the
 * viewer's own record → the gold button; someone else's → "Only $x can seal it."; a failed lookup → nothing (the
 * card keeps its label). The button seals from this wallet after its own approval sheet and Face ID / password.
 */

/** One lookup per document (and signer list) per session. A failed one is forgotten, so a later mount asks again. */
const plans = new Map<string, Promise<SealNowPlan | null>>();
/** Records being sealed right now, across cards: one press, one seal. */
const sealing = new Set<string>();
const hold = sealNowHold(() => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
});

const planKey = (doc: RoomDocRef, signers: readonly string[]) => `${doc.id}|${doc.mediaId ?? ''}|${signers.join(',')}`;

const planFor = (
  client: BchatClient,
  ticker: string,
  doc: RoomDocRef,
  signers: readonly string[],
): Promise<SealNowPlan | null> | null => {
  const key = planKey(doc, signers);
  const hit = plans.get(key);
  if (hit) return hit;
  // The upload's bytes, from the card's own cache (useRoomDoc loadDocBytes): never read twice.
  const bytes = loadDocBytes(client, ticker, doc);
  if (!bytes) return null;
  const p = bytes
    .then(async (b) => {
      const text = decodeExact(b) ?? '';
      const manifest = docInfoFromHtml(text)?.fields.map((f) => f.signerHandle) ?? [];
      const q = sealNowQuery(b, [...signers, ...manifest]);
      return q ? parseSealNowPlan(await client.sealNowLookup(q)) : null;
    })
    .catch((e: unknown) => {
      plans.delete(key);
      throw e;
    });
  plans.set(key, p);
  return p;
};

const SealItNow = ({
  client,
  ticker,
  doc,
  info,
  title,
  onSealed,
  onOffer,
}: {
  client: BchatClient;
  ticker: string;
  doc: RoomDocRef;
  info: Pick<DocInfo, 'fields'> | null;
  title: string;
  /** A seal on chain for this document (found, or just made here), as the card's sealed state; and any warning. */
  onSealed: (state: CardState, warning: string | null) => void;
  /** Whether the gold button is up (the card then drops its own Open button; tapping the card still opens it). */
  onOffer: (offering: boolean) => void;
}) => {
  const { apiContext, chromeStorageService } = useServiceContext();
  const price = useSheetPrice();
  const [plan, setPlan] = useState<SealNowPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [, setHeldTick] = useState(0);
  const [sheet, setSheet] = useState<{ info: SealSheetInfo; busy: boolean; answer: (ok: boolean) => void } | null>(
    null,
  );
  const signersKey = (info?.fields ?? [])
    .map((f) => f.signerHandle)
    .filter(Boolean)
    .join(',');

  useEffect(() => {
    let live = true;
    planFor(client, ticker, doc, signersKey ? signersKey.split(',') : [])
      ?.then((p) => live && setPlan(p))
      .catch(() => undefined /* the card keeps its label; nothing is offered */);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, ticker, doc.id, doc.mediaId, signersKey]);

  const view = sealNowView(plan, (id) => {
    const h = hold.get(id);
    return h ? heldText(h) : null;
  });
  const sealedTx = view.kind === 'sealed' && view.state.kind === 'sealed' ? view.state.txid : '';
  useEffect(() => {
    if (view.kind === 'sealed') onSealed(view.state, null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sealedTx]);
  const offering = view.kind === 'button';
  useEffect(() => onOffer(offering), [offering, onOffer]);

  /** Shows the approval sheet; resolves true on Approve (it stays up, busy, through Face ID), false on Cancel. */
  const showSheet = (s: SealSheetInfo) =>
    new Promise<boolean>((resolve) =>
      setSheet({
        info: s,
        busy: false,
        answer: (ok) => {
          if (ok) setSheet((cur) => (cur ? { ...cur, busy: true } : cur));
          else setSheet(null);
          resolve(ok);
        },
      }),
    );

  const press = async (sigId: string) => {
    if (busy || sealing.has(sigId)) return;
    sealing.add(sigId);
    setBusy(true);
    setMsg(null);
    try {
      const out = await sealNow(sigId, {
        plan: (id) => client.reinscribePlan(id),
        record: (id, body) => client.reinscribeRecord(id, body),
        // ⚠ The money moves inside this call (sealNowFlow step 3): the wallet funds, signs and broadcasts.
        createAction: (a) => apiContext.wallet.createAction(a as never) as Promise<{ txid?: string; tx?: number[] }>,
        satsPerKb: chromeStorageService.getCustomFeeRate(),
        hold,
        approve: async ({ documentHash, feeSats }) => {
          const s: SealSheetInfo = {
            title,
            ticker: ticker.replace(/^\$/, '').toUpperCase(),
            docHash: documentHash.slice(0, 8),
            handle: (client.handle ?? '').replace(/^\$/, ''),
            feeSats,
            blocks: 0,
          };
          try {
            // EVERY seal: the sheet, then Face ID / passcode, or the wallet password. Never a silent pass.
            return await approveSealWithSheetOutcome(s, {
              showSheet,
              confirm: () =>
                approveSealPaymentResult(sealReason(s), 'bChatX', {
                  auth: nativeAuth,
                  passwordAuth: askWalletPassword,
                }),
            });
          } finally {
            setSheet(null);
          }
        },
      });
      if (out.k === 'sealed') {
        plans.delete(planKey(doc, signersKey ? signersKey.split(',') : []));
        forgetDocStatus(doc.id);
        onSealed(sealedNowState({ txid: out.txid, at: new Date().toISOString(), sealedId: sigId }), out.warning);
      } else if (out.k === 'held') {
        setHeldTick((n) => n + 1); // the card now shows the held line, and no button
      } else {
        setMsg(out.text);
      }
    } finally {
      sealing.delete(sigId);
      setBusy(false);
    }
  };

  return (
    <>
      {view.kind === 'button' && (
        <button
          type="button"
          onClick={() => void press(view.sigId)}
          disabled={busy}
          className="inline-flex items-center gap-2 rounded-xl px-3 py-2 text-[13px] font-bold"
          style={{ background: GOLD, color: '#1a1300', opacity: busy ? 0.7 : 1 }}
          data-testid="seal-it-now"
        >
          <FileSignature size={15} />
          {busy ? SEAL_NOW_BUSY_LABEL : SEAL_NOW_LABEL}
        </button>
      )}
      {view.kind === 'line' && (
        <span className="basis-full break-words text-[11px] opacity-80" data-testid="seal-it-now-line">
          {view.text}
        </span>
      )}
      {msg && (
        <span role="alert" className="basis-full break-words text-[11px]" style={{ color: '#fcd34d' }}>
          {msg}
        </span>
      )}
      {sheet && (
        <SealPaySheet
          info={sheet.info}
          price={price}
          busy={sheet.busy}
          resealOnly
          onApprove={() => sheet.answer(true)}
          onCancel={() => sheet.answer(false)}
        />
      )}
    </>
  );
};

export default SealItNow;
