import type { ReactNode } from 'react';
import type { SealSheet } from '../../services/sealPass';
import { Check } from '../../components/approval/ApprovalCard';
import { CARD } from '../../components/approval/cardTheme';

/**
 * The one Seal sheet (services/sealPass.ts, owner 2 Nov 2026): what is sealed, by whom, where, and the most it can
 * cost, on one card with one button. It leads with the document's fingerprint, the same "#…" the phone shows under the
 * document, so the two can be matched at a glance. Used by BundleSheet; kept apart so it can be previewed alone.
 */
export const SEAL_SITE_SUB = 'One approval: signs and seals';
export const SEAL_BUTTON = 'Seal';

/** In parts, so a card too short for all of them puts the rest on its next step. */
export const SEAL_PARTS = 3;
export const sealParts = (props: {
  seal: SealSheet;
  feeText: string;
  signingAs?: ReactNode;
  px?: (px: number) => number;
}): ReactNode[] => {
  const { seal, feeText, signingAs, px = (n: number) => n } = props;
  return [
    <span key="hash" data-testid="seal-hash">
      <span style={{ fontSize: px(26), fontWeight: 800, color: CARD.gold }}>#{seal.docHash.slice(0, 8)}</span>
      <span style={{ display: 'block', fontSize: px(13), color: CARD.soft }}>
        Document fingerprint, as under the document
      </span>
    </span>,
    <div key="signer" className="flex flex-col" style={{ gap: 4 }}>
      <div
        className="flex items-center gap-2 flex-wrap"
        style={{ fontSize: px(15), fontWeight: 600 }}
        data-testid="seal-signer"
      >
        <Check size={18} />
        Signed as <span style={{ color: CARD.gold }}>${seal.handle.replace(/^\$/, '')}</span>
        {seal.roles.length > 0 && <span style={{ color: CARD.muted, fontWeight: 400 }}>· {seal.roles.join(', ')}</span>}
      </div>
      <div className="flex items-center gap-2" style={{ fontSize: px(15), fontWeight: 600 }} data-testid="seal-cost">
        <Check size={18} />
        Network fee only, at most {feeText}
      </div>
    </div>,
    <div key="where" className="flex flex-col" style={{ gap: 4 }}>
      <span style={{ fontSize: px(13), color: CARD.soft }}>
        Only on {seal.site}. Hashes on chain, not the document. The next payment asks again.
      </span>
      {signingAs && (
        <p className="m-0" data-testid="signing-as" style={{ fontSize: px(12), color: CARD.muted }}>
          Signing with {signingAs}
        </p>
      )}
    </div>,
  ];
};
