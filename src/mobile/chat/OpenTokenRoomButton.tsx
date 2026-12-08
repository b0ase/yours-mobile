import { tokenRoomsEnabled } from '../storeBuild';
import { MessageCircle, ShoppingCart } from 'lucide-react';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { asMenuItem } from '../tabs/tabs';
import { requestChatRoom, requestMarketToken } from './nav';
import { MARKET_ENABLED } from '../storeBuild';
import { tokenKey } from './tokenRooms';
import { HOLDERS_ROOM_LABEL } from './roomClass';
import { useMarketAllowed } from '../region/useRegion';
import { TokenChannelButton } from './ChannelLinks';
import { isDirectoryOnly } from '../exchange/directoryOnly';

/**
 * "Join the holders room" — opens (or starts) this token's holders room in the Chat tab. Mounted on the Wallet's
 * token page by a build-time insert (vite.config.mobile.ts → SendBsv21View, on its own full-width row: `row`) and
 * on Market token pages. The label may wrap to two lines in a narrow button rather than push the row sideways.
 * On the Wallet token page (`row`) the token's "Channel" sits beside it once bit-sign has one (chat/ChannelLinks.tsx).
 */
export const OpenTokenRoomButton = ({
  kind = 'bsv21',
  id,
  className,
  style,
  label = HOLDERS_ROOM_LABEL,
  row = false,
}: {
  kind?: 'bsv21' | 'coll';
  id: string | undefined;
  className?: string;
  style?: React.CSSProperties;
  label?: string;
  /** Its own full-width row under an action row (the Wallet token page). */
  row?: boolean;
}) => {
  const { handleSelect } = useBottomMenu();
  const key = id ? tokenKey(kind, id) : null;
  // Store build: token rooms don't open (storeBuild.ts).
  if (!key || !tokenRoomsEnabled()) return null;
  const button = (
    <button
      type="button"
      onClick={() => {
        requestChatRoom(key);
        handleSelect(asMenuItem('chat'));
      }}
      className={
        className ??
        'flex items-center justify-center gap-2 flex-1 min-w-0 min-h-11 px-2 rounded-xl text-sm font-bold leading-tight text-center outline-none border cursor-pointer'
      }
      style={style ?? { background: 'var(--bw-surface)', borderColor: '#3a2f0c', color: 'var(--bw-accent-hi)' }}
    >
      <MessageCircle size={14} className="shrink-0" />
      {label}
    </button>
  );
  return row ? (
    <div className="flex gap-2 px-4 -mt-2 mb-4">
      {button}
      <TokenChannelButton kind={kind} id={id} />
    </div>
  ) : (
    button
  );
};

/** Token page "Buy": that token's page in bWalletX's own Market tab (not the external 1Sat site). */
export const BuyTokenButton = ({ kind = 'bsv21', id }: { kind?: 'bsv21' | 'coll'; id: string | undefined }) => {
  const { handleSelect } = useBottomMenu();
  // UK gate (region/region.ts): no Buy for a restricted visitor (fail closed).
  const market = useMarketAllowed();
  if (!id || !MARKET_ENABLED) return null;
  if (!market) return null;
  // A directory-only token (exchange/directoryOnly.ts, $SCAMMERS): no Buy anywhere.
  if (kind === 'bsv21' && isDirectoryOnly(id)) return null;
  return (
    <button
      type="button"
      onClick={() => {
        requestMarketToken({ kind, id });
        handleSelect(asMenuItem('market'));
      }}
      className="flex items-center justify-center gap-2 flex-1 h-11 rounded-xl text-sm font-bold outline-none border cursor-pointer"
      style={{ background: 'var(--bw-surface)', borderColor: '#3a2f0c', color: 'var(--bw-accent-hi)' }}
    >
      <ShoppingCart size={14} />
      Buy
    </button>
  );
};
