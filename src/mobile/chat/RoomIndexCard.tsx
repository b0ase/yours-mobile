import { Sparkles } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { money } from '../money/money';
import { INDEXING_ENABLED, TOKEN_ROOMS_ENABLED } from '../storeBuild';
import { TokenIndexButton } from '../tokens/TokenIndexButton';
import { ownTokens } from '../tokens/pendingIndexing';
import { useRoomSetup } from '../tokens/useRoomSetup';
import type { BchatClient } from './api';
import {
  isOwnTokenKey,
  notIndexedLine,
  readRoomIndex,
  ROOM_INDEX_POLL_MS,
  roomIndexPending,
  type RoomIndexState,
} from './roomIndexing';

/**
 * An open BSV-21 room whose token 1Sat doesn't list yet (RB, 5 Dec 2026): pinned above the messages, so it is
 * the first thing shown, every time, until 1Sat says the token is active (chat/roomIndexing.ts RoomIndexState).
 *  - The issuer: the indexing card with the price and the pay button (tokens/useRoomSetup: confirm sheet, one tx).
 *    Not dismissible and not once-only, unlike the first-open "Room settings" sheet (roomSetupPrompt.ts).
 *  - Anyone else: one line saying why, and the token page's TokenIndexButton, since any holder may pay.
 * Asks 1Sat again every 30 s while the room is open, so the card goes as soon as the token is listed.
 * Nothing while 1Sat doesn't answer, and nothing in a store build (no paid indexing or token rooms there).
 */
type Props = {
  client: Pick<BchatClient, 'issuerChallenge'>;
  /** The room's ticker (bit-sign's room key), for the issuer check. */
  roomTicker: string;
  tokenId: string;
  symbol: string;
};

export const RoomIndexCard = (props: Props) => (INDEXING_ENABLED && TOKEN_ROOMS_ENABLED ? <Inner {...props} /> : null);

const BOX = 'mx-3 mt-2 flex flex-col gap-2 rounded-2xl px-4 py-3';
const BOX_STYLE = { background: 'var(--bw-surface)', border: '1px solid #3a2f0c' } as const;
const MUTED = '#98A2B3';
const GOLD = 'var(--bw-accent-hi)';

const Inner = ({ client, roomTicker, tokenId, symbol }: Props) => {
  const { apiContext, chromeStorageService } = useServiceContext();
  const [state, setState] = useState<RoomIndexState | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let on = true;
    void readRoomIndex(apiContext, tokenId).then((s) => on && setState(s));
    return () => {
      on = false;
    };
  }, [apiContext, tokenId, tick]);

  // Not listed yet (or 1Sat silent): ask again while the room is open. Listed: stop.
  useEffect(() => {
    if (!state || state.kind === 'active') return;
    const t = window.setTimeout(() => setTick((n) => n + 1), ROOM_INDEX_POLL_MS);
    return () => window.clearTimeout(t);
  }, [state]);

  const pending = roomIndexPending(state);
  // The issuer: a token minted in this wallet (or the account's own $NAME), else bit-sign's claimed issuer.
  const identity = chromeStorageService.getCurrentAccountObject().account?.addresses?.identityAddress;
  const localIssuer = isOwnTokenKey(`bsv21:${tokenId}`, ownTokens(identity));
  const [serverIssuer, setServerIssuer] = useState(false);
  useEffect(() => {
    if (!pending || localIssuer) return;
    let on = true;
    client
      .issuerChallenge(roomTicker)
      .then((c) => on && setServerIssuer(c.youAreIssuer))
      .catch(() => undefined);
    return () => {
      on = false;
    };
  }, [pending, localIssuer, client, roomTicker]);

  if (!state || !pending) return null;
  const issuer = localIssuer || serverIssuer;

  if (issuer && state.kind === 'needs')
    return <IssuerCard tokenId={tokenId} symbol={symbol} onPaid={() => setTick((n) => n + 1)} />;

  if (issuer)
    return (
      <div className={BOX} style={BOX_STYLE} data-testid="room-index-card">
        <Title symbol={symbol} />
        <p className="text-[11px] m-0" style={{ color: MUTED }}>
          Other wallets can't see or receive ${symbol} until its indexing deposit with 1Sat is paid. 1Sat hasn't picked
          up ${symbol} yet, so it can't be priced: the button to pay appears here as soon as it does.
        </p>
      </div>
    );

  return (
    <div className="mt-2" data-testid="room-index-line">
      <p className="mx-4 mb-2 text-[12px] m-0" style={{ color: MUTED }}>
        {notIndexedLine(symbol)}
      </p>
      {state.kind === 'needs' && <TokenIndexButton tokenId={tokenId} ticker={symbol} />}
    </div>
  );
};

const Title = ({ symbol }: { symbol: string }) => (
  <div className="flex items-center gap-2">
    <Sparkles size={15} color={GOLD} />
    <span className="text-sm font-bold" style={{ color: GOLD }}>
      ${symbol} isn't indexed yet
    </span>
  </div>
);

/** The issuer's card: what it costs and the pay button (shared flow: tokens/useRoomSetup.tsx). */
const IssuerCard = ({ tokenId, symbol, onPaid }: { tokenId: string; symbol: string; onPaid: () => void }) => {
  const s = useRoomSetup(tokenId, symbol, { onDone: onPaid });
  return (
    <div className={BOX} style={BOX_STYLE} data-testid="room-index-card">
      <Title symbol={symbol} />
      <p className="text-[11px] m-0" style={{ color: MUTED }}>
        Other wallets can't see or receive ${symbol}, and holders can't prove they hold it, until you pay its indexing
        deposit with 1Sat.
        {s.total &&
          ` One payment of about ${money(s.total.totalSats, s.rate)}, most of which is a prepaid deposit, not a fee: it stays as $${symbol}'s balance with the indexer and pays for its transfers.`}
      </p>
      {s.needs && s.freeNote && (
        <p className="text-[11px] font-semibold m-0" style={{ color: GOLD }}>
          {s.freeNote}
        </p>
      )}
      {s.needs && s.total && (
        <button
          type="button"
          disabled={s.busy}
          onClick={s.start}
          className="h-10 rounded-xl text-sm font-bold border-0 cursor-pointer disabled:opacity-40"
          style={{ background: GOLD, color: '#000' }}
        >
          {`Pay indexing · ${money(s.total.totalSats, s.rate)}`}
        </button>
      )}
      {s.waiting && !s.msg && (
        <p className="text-[11px] m-0" style={{ color: MUTED }}>
          Paid. Waiting for 1Sat to list ${symbol}: this card goes once it does.
        </p>
      )}
      {s.msg && (
        <p className="text-[11px] m-0" style={{ color: MUTED }}>
          {s.msg}
        </p>
      )}
      {s.sheet}
    </div>
  );
};
