/**
 * The sheets that open over a token room (ChatPage.tsx): invite, bans and bounties. Each belongs to the one room it was
 * opened in.
 */
import { usePayments } from '../../hooks/usePayments';
import { type ComponentProps, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Share2, X } from 'lucide-react';
import { type Bsv21Balance } from '@1sat/actions';
import { BPulse } from '../../components/BPulse';
import { SendBsv21View } from '../../components/SendBsv21View';
import { celebrateSend } from '../../components/sent/sent';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useSnackbar } from '../../hooks/useSnackbar';
import { useTheme } from '../../hooks/useTheme';
import { guardedSendBsv21 } from '../../services/tokenSpendGuard';
import { sendBsv } from '../../utils/guardedSendBsv';
import { getErrorMessage } from '../../utils/tools';
import { accountWatch } from '../account/accountWatch';
import { forOneAccount } from '../account/oneAccount';
import { paidParts, type PaidParts } from '../account/paidParts';
import { oneJobAtATime, PartUnsureError, payPartOnce, settlePart } from '../account/payOnce';
import { useHoldForPayment } from '../account/payingNow';
import { UnsurePart } from '../account/UnsurePart';
import { heldBsv21Balances } from '../airdrops/heldBalances';
import { useBackClose } from '../backStack';
import type { BchatClient } from '../chat/api';
import {
  claimCheck,
  loadSeen,
  markSeen,
  parseBounties,
  payoutBlocked,
  payoutKeys,
  preparePayout,
  rewardLabel,
  saveSeen,
  seenKey,
  showPay,
  sortBounties,
  transferLabel,
  type Bounty,
  type Payout,
} from '../chat/bounties';
import { InviteLinksPanel } from '../chat/InviteLinksPanel';
import type { ChatRoom } from '../chat/messages';
import { BuyTokenButton } from '../chat/OpenTokenRoomButton';
import { copyLink, shareLink } from '../chat/shareLink';
import {
  amountLabel,
  formatRaw,
  parseInvitee,
  parseTokenKey,
  toRawAmount,
  type TokenRoomEntry,
} from '../chat/tokenRooms';
import { ErrorActions } from '../errors/ErrorActions';
import { NameInput } from '../names/NameInput';
import { DEFAULT_EXPIRY, parsePage, parseSpaceInvite } from '../spaces/invite';
import { APP_NAME } from '../storeBuild';

const GOLD = 'var(--bw-accent-hi)';
const PANEL = '#121316';
const LINE = '#1f2127';
const MUTED = '#8a8f98';
const ELLIPSIS = 'overflow-hidden text-ellipsis whitespace-nowrap';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const Sheet = ({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) => {
  useBackClose(true, onClose);
  // Portal to body + z above BottomMenu (z-[100]): sheets must also clear the room view (z-[110]).
  return createPortal(
    <div className="fixed inset-0 z-[150] flex items-end" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div
        className="w-full rounded-t-3xl px-5 pt-4"
        style={{
          background: '#0e0e0e',
          borderTop: `1px solid ${LINE}`,
          paddingBottom: 'calc(env(safe-area-inset-bottom) + 20px)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-3">
          <span className="text-white font-semibold">{title}</span>
          <button onClick={onClose} aria-label="Close" className="p-1">
            <X size={20} color={MUTED} />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
};

/**
 * Invite to a token room (owner, 8 Oct 2026). Two ways, both behind token rooms (tokenRoomsEnabled):
 *
 * 1. A link. "Copy room page" is the permanent /r/<ticker> page (entry rule, real price, "Buy 1 $X
 *    and enter"); the invite panel makes an ephemeral /i/<code> with expiry and max uses, and lists
 *    yours with their uses and Revoke. Opening either without the token shows the room's existing
 *    get-entry screen; with it, the room.
 * 2. Send the entry token. The recipient box is the Send screen's own NameInput ($handle, paymail,
 *    OpNS or address, with the same address-poisoning warning); Next opens the wallet's existing
 *    BSV-21 send view (SendBsv21View) already filled, whose confirm screen does the send. After a
 *    send, it offers to share the room link with them too.
 */
const InviteForRoom = ({
  client,
  ticker,
  roomName,
  entry,
  onClose,
}: {
  client: BchatClient;
  ticker: string;
  roomName: string;
  entry: TokenRoomEntry;
  onClose: () => void;
}) => {
  const { apiContext } = useServiceContext();
  const { theme } = useTheme();
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState(() => formatRaw(entry.gate.minRaw, entry.gate.dec));
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [short, setShort] = useState(false);
  const [sending, setSending] = useState<{
    token: { isConfirmed: boolean; info: Bsv21Balance };
    amountInput: string;
    /** Who it is for, as it was when Next was pressed. */
    to: string;
  } | null>(null);
  const [sentTo, setSentTo] = useState('');
  const [note, setNote] = useState('');
  const symbol = entry.gate.symbol;

  const roomPage = async () => {
    const page = parsePage(await client.roomPage(ticker).catch(() => null));
    return page?.url || '';
  };
  const copyRoomPage = async () => {
    const url = await roomPage();
    if (!url) return setNote('The room page isn’t available yet.');
    setNote((await copyLink(url)) === 'copied' ? 'Room link copied.' : url);
  };
  const shareRoom = async () => {
    // An invite link if the server has them on, else the permanent room page.
    const inv = parseSpaceInvite(
      await client.createRoomInvite(ticker, { expires_in: DEFAULT_EXPIRY }).catch(() => null),
    );
    const url = inv?.url || (await roomPage());
    if (!url) return setNote('The room link isn’t available yet.');
    const r = await shareLink({ title: roomName, text: `Join ${roomName}`, url });
    if (r === 'copied') setNote('Room link copied.');
    if (r === 'failed') setNote(url);
  };
  const createInvite = useCallback(
    (opts: { expires_in: string; max_uses?: number }) => client.createRoomInvite(ticker, opts),
    [client, ticker],
  );
  const listInvites = useCallback(() => client.roomInvites(ticker), [client, ticker]);
  const revokeInvite = useCallback((code: string) => client.revokeRoomInvite(ticker, code), [client, ticker]);

  const next = async () => {
    setError('');
    setShort(false);
    if (!to) return setError('Enter a $handle, paymail or address, and confirm the name.');
    const raw = toRawAmount(amount, entry.gate.dec);
    if (!raw || raw === '0') return setError('Enter an amount.');
    setBusy('Checking balance…');
    try {
      const balances = await heldBsv21Balances(apiContext);
      const id = (entry.holding.id || '').toLowerCase().replace('.', '_');
      const info = balances.find((b) => (b.id || '').toLowerCase().replace('.', '_') === id);
      const held = info ? info.all.confirmed : 0n;
      if (!info || held < BigInt(raw)) return setShort(true);
      setSending({ token: { isConfirmed: true, info }, amountInput: amount, to });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  };

  if (sending) {
    return createPortal(
      <div className="fixed inset-0 z-[160] flex" style={{ background: theme.color.global.walletBackground }}>
        <SendBsv21View
          token={sending.token}
          prefill={{ address: sending.to, amountInput: sending.amountInput }}
          onBack={(sentAtomic) => {
            setSending(null);
            if (sentAtomic && sentAtomic > 0n) setSentTo(sending.to);
          }}
        />
      </div>,
      document.body,
    );
  }

  return (
    <Sheet title="Invite to this room" onClose={onClose}>
      <div className="max-h-[75vh] overflow-y-auto pb-2">
        {sentTo ? (
          <div className="rounded-2xl p-4 mb-4" style={{ background: PANEL, border: `1px solid ${GOLD}` }}>
            <p className="text-sm text-white font-semibold">Sent. Share the room link with them too?</p>
            <div className="flex gap-2 mt-3">
              <button
                onClick={() => void shareRoom()}
                className="flex-1 rounded-2xl py-2.5 font-bold flex items-center justify-center gap-2"
                style={{ background: GOLD, color: '#1a1300' }}
              >
                <Share2 size={15} /> Share link
              </button>
              <button
                onClick={() => setSentTo('')}
                className="flex-1 rounded-2xl py-2.5 font-bold text-white"
                style={{ background: PANEL, border: `1px solid ${LINE}` }}
              >
                Done
              </button>
            </div>
          </div>
        ) : null}

        <div className="text-[11px] font-semibold uppercase tracking-wide mb-2" style={{ color: MUTED }}>
          Room link
        </div>
        <p className="text-xs mb-3" style={{ color: MUTED }}>
          Anyone with the link can see the room and buy {amountLabel(entry.gate.minRaw, entry.gate)} to enter.
        </p>
        <div className="flex gap-2 mb-4">
          <button
            onClick={() => void copyRoomPage()}
            className="flex-1 rounded-2xl py-2.5 font-semibold flex items-center justify-center gap-2"
            style={{ border: `1px solid ${GOLD}`, color: GOLD }}
          >
            <Copy size={15} /> Copy link
          </button>
          <button
            onClick={() => void shareRoom()}
            className="flex-1 rounded-2xl py-2.5 font-semibold flex items-center justify-center gap-2"
            style={{ border: `1px solid ${GOLD}`, color: GOLD }}
          >
            <Share2 size={15} /> Share
          </button>
        </div>
        <InviteLinksPanel
          create={createInvite}
          list={listInvites}
          revoke={revokeInvite}
          title={roomName}
          onNote={setNote}
        />

        <div className="text-[11px] font-semibold uppercase tracking-wide mt-6 mb-2" style={{ color: MUTED }}>
          Send token to
        </div>
        <NameInput
          theme={theme}
          asset="token"
          value={to}
          onChange={setTo}
          placeholder={`$name (${APP_NAME}), paymail or address`}
        />
        <div
          className="mt-2 flex items-center gap-2 rounded-2xl px-3"
          style={{ background: PANEL, border: `1px solid ${LINE}` }}
        >
          <input
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
            inputMode="decimal"
            className="flex-1 bg-transparent py-3 text-white outline-none"
            aria-label="Amount"
          />
          <span className="text-sm font-semibold" style={{ color: GOLD }}>
            ${symbol}
          </span>
        </div>
        {short ? (
          <div className="mt-3">
            <p className="text-sm text-[#F97066]">You don’t hold enough ${symbol}.</p>
            <div className="mt-2 flex gap-2">
              <BuyTokenButton kind={entry.holding.kind === 'coll' ? 'coll' : 'bsv21'} id={entry.holding.id} />
            </div>
          </div>
        ) : null}
        <button
          onClick={() => void next()}
          disabled={!!busy || !to}
          className="w-full mt-3 rounded-2xl py-3 font-bold disabled:opacity-50"
          style={{ background: GOLD, color: '#1a1300' }}
        >
          {busy || 'Next'}
        </button>
        {error && (
          <div className="flex flex-col gap-1.5">
            <p className="text-xs text-[#F97066] mt-2">{error}</p>
            <ErrorActions message={String(error)} />
          </div>
        )}
        {note && (
          <button
            onClick={() => setNote('')}
            className="mt-3 w-full text-left text-xs break-all"
            style={{ color: MUTED }}
          >
            {note}
          </button>
        )}
      </div>
    </Sheet>
  );
};

/**
 * Room admin: ban a $handle or an address. Membership = holds the token AND not banned; the
 * server enforces it on every read/post, so a banned holder is out on their next request.
 */
const BansForRoom = ({ client, ticker, onClose }: { client: BchatClient; ticker: string; onClose: () => void }) => {
  const [bans, setBans] = useState<{ handle: string | null; address: string | null }[] | null>(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    client
      .bans(ticker)
      .then(setBans)
      .catch((e) => setError(errText(e)));
  }, [client, ticker]);
  useEffect(load, [load]);
  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      setInput('');
      load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const who = parseInvitee(input);
  return (
    <Sheet title="Banned from this room" onClose={onClose}>
      <p className="text-xs mb-3" style={{ color: MUTED }}>
        A banned handle or address can't read or post here, even holding the token.
      </p>
      <div
        className="flex items-center gap-2 rounded-2xl px-3"
        style={{ background: PANEL, border: `1px solid ${LINE}` }}
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={`$name (${APP_NAME}) or address`}
          autoCapitalize="none"
          autoCorrect="off"
          className="flex-1 bg-transparent py-3 text-white outline-none"
        />
      </div>
      <button
        onClick={() => who && act(() => client.ban(ticker, 'address' in who ? who.address : `$${who.handle}`))}
        disabled={busy || !who}
        className="w-full mt-3 rounded-2xl py-3 font-bold disabled:opacity-50"
        style={{ background: GOLD, color: '#1a1300' }}
      >
        Ban
      </button>
      <ul className="mt-3 flex flex-col gap-2">
        {bans?.length === 0 && (
          <li className="text-xs" style={{ color: MUTED }}>
            Nobody is banned.
          </li>
        )}
        {bans?.map((b) => {
          const target = b.handle ? `$${b.handle}` : (b.address ?? '');
          return (
            <li key={target} className="flex items-center justify-between text-sm text-white">
              <span className={ELLIPSIS}>{target}</span>
              <button
                onClick={() => act(() => client.unban(ticker, target))}
                disabled={busy}
                className="text-xs underline"
                style={{ color: GOLD }}
              >
                Unban
              </button>
            </li>
          );
        })}
      </ul>
      {error && (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs text-[#F97066] mt-2">{error}</p>
          <ErrorActions message={String(error)} />
        </div>
      )}
    </Sheet>
  );
};

const STATUS_COLOR: Record<string, string> = {
  open: '#32D583',
  claimed: 'var(--bw-accent-hi)',
  merged: '#53B1FD',
  paid: '#8a8f98',
};

/**
 * Bounties sheet: open / claimed / merged / paid, with reward. Claim = paste the PR URL. Pay
 * (room admin / treasury holder) = fetch the server's transfer spec, confirm here, and the wallet
 * sends it with its normal approval; the txid is posted back and the bounty becomes paid.
 */
const BountiesForRoom = ({
  client,
  room,
  entry,
  me,
  onClose,
}: {
  client: BchatClient;
  room: ChatRoom;
  entry: TokenRoomEntry | null;
  me: string;
  onClose: () => void;
}) => {
  const { apiContext } = useServiceContext();
  const payOnce = usePayments(apiContext);
  const { addSnackbar } = useSnackbar();
  const [bounties, setBounties] = useState<Bounty[] | null>(null);
  const [error, setError] = useState('');
  const [claiming, setClaiming] = useState<Bounty | null>(null);
  const [prUrl, setPrUrl] = useState('');
  const [agent, setAgent] = useState('');
  const [payout, setPayout] = useState<Payout | null>(null);
  const paying = payout?.spec ?? null;
  const [busy, setBusy] = useState('');
  const gateToken = entry ? parseTokenKey(entry.gate.key) : null;
  const token =
    entry && gateToken?.kind === 'bsv21' ? { id: gateToken.id, symbol: entry.gate.symbol, dec: entry.gate.dec } : null;
  const isAdmin = String((room as { created_by_handle?: unknown }).created_by_handle ?? '') === me;

  const load = useCallback(async () => {
    try {
      const list = sortBounties(parseBounties(await client.bounties(room.ticker)));
      setBounties(list);
      saveSeen(markSeen(room.ticker, list, loadSeen()));
      window.dispatchEvent(new Event('bwallet:bounties-seen'));
    } catch (e) {
      setError(errText(e));
      setBounties([]);
    }
  }, [client, room.ticker]);
  useEffect(() => {
    load();
  }, [load]);

  const claim = async () => {
    if (!claiming) return;
    const why = claimCheck(claiming, me, prUrl);
    if (why) return setError(why);
    setBusy('Claiming…');
    setError('');
    try {
      await client.claimBounty(room.ticker, claiming.bounty_no, prUrl, agent);
      addSnackbar(`Claimed #${claiming.bounty_no}`, 'success');
      setClaiming(null);
      setPrUrl('');
      setAgent('');
      await load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  };

  const startPay = async (b: Bounty) => {
    setBusy('Preparing…');
    setError('');
    try {
      // `b` is the row that was tapped: a list refreshed meanwhile changes nothing here.
      setPayout(
        await preparePayout(room.ticker, b, token?.id ?? null, {
          spec: () => client.bountyPayoutSpec(room.ticker, b.bounty_no),
          token: async (id) => apiContext.services?.bsv21.getTokenDetails(id),
        }),
      );
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  };

  /** Pay was pressed, and how it went is still to be read here: a tapped notice waits. */
  const [attempted, setAttempted] = useState(false);
  useHoldForPayment(attempted);

  /** A transfer that may have gone out: only the person can say, after looking in History. */
  const [unsure, setUnsure] = useState<{ part: PartUnsureError; paid: PaidParts } | null>(null);
  const looked = async (txid: string | null) => {
    if (!unsure) return;
    const told = await settlePart(unsure.paid, unsure.part, txid);
    setUnsure(null);
    setError(told);
  };

  const pay = () =>
    payOnce('payout', async (apiContext) => {
      if (!payout || !paying) return;
      setUnsure(null);
      // The very payout on the sheet, held once more to the room and bounty it is for, just before the wallet is asked.
      const blocked = payoutBlocked(payout, room.ticker);
      if (blocked) return setError(blocked);
      setAttempted(true);
      setBusy('Sending…');
      setError('');
      let confirmed = false;
      let lastTxid = '';
      let sent = 0;
      const ctx = forOneAccount(apiContext);
      // A bounty is paid once: each transfer is noted for good, so another press, or another tab, never sends it again.
      const account = accountWatch.pageAccount();
      const paid = paidParts('bounty', account);
      // The room it was made ready in, from here on: never the one on show when an answer comes back.
      const job = seenKey(payout.room, paying.bountyNo);
      const keys = payoutKeys(payout.room, paying);
      const send = async () => {
        for (const [i, t] of paying.transfers.entries()) {
          const part = `${transferLabel(t, payout?.token ?? null)} to ${t.address}`;
          lastTxid = await payPartOnce(
            paid,
            keys[i],
            part,
            ctx,
            async (c) => {
              const res =
                t.type === 'bsv21'
                  ? await guardedSendBsv21.execute(c, {
                      tokenId: t.tokenId,
                      recipients: [{ amount: BigInt(t.amountRaw), destination: { address: t.address } }],
                    })
                  : await sendBsv.execute(c, { requests: [{ address: t.address, satoshis: t.sats }] });
              return res.txid ? res : { error: getErrorMessage(res.error) };
            },
            (id) => id,
          );
          sent++;
          // Record the FIRST broadcast at once, so a failure on a later leg can never lead to paying twice.
          if (!confirmed) {
            await client.confirmBountyPayout(payout.room, paying.bountyNo, lastTxid);
            confirmed = true;
          }
        }
      };
      try {
        await oneJobAtATime(`bounty.${account ?? 'default'}.${job}`, send);
        const shown = celebrateSend(lastTxid, {
          amount: {
            kind: 'token',
            display: paying.transfers.map((t) => transferLabel(t, payout?.token ?? null)).join(' + '),
            ticker: '',
          },
          recipients: [`$${paying.claimant}`],
          title: 'Paid!',
        });
        setAttempted(false);
        if (!shown) addSnackbar(`Paid #${paying.bountyNo} to $${paying.claimant}`, 'success');
        setPayout(null);
        await load();
      } catch (e) {
        if (e instanceof PartUnsureError) setUnsure({ part: e, paid });
        const words = (ts: typeof paying.transfers) =>
          ts.map((t) => `${transferLabel(t, payout?.token ?? null)} to ${t.address}`).join(', ');
        setError(
          sent
            ? `${confirmed ? 'Recorded as paid, but not' : 'Not'} all of it went out: ${errText(e)} Sent: ${words(paying.transfers.slice(0, sent))}. ${e instanceof PartUnsureError ? 'Not known to be sent' : 'Not sent'}: ${words(paying.transfers.slice(sent))}.`
            : errText(e),
        );
        if (confirmed) await load();
      } finally {
        setBusy('');
      }
    });

  if (paying) {
    return (
      <Sheet title={`Pay bounty #${paying.bountyNo}`} onClose={onClose}>
        <div className="rounded-2xl p-4 text-sm" style={{ background: PANEL, border: `1px solid ${LINE}` }}>
          {paying.transfers.map((t, i) => (
            <div key={i} className="flex justify-between mt-1">
              <span style={{ color: MUTED }}>Send</span>
              <span className="text-white font-semibold">{transferLabel(t, payout?.token ?? null)}</span>
            </div>
          ))}
          <div className="flex justify-between mt-2">
            <span style={{ color: MUTED }}>To</span>
            <span className="text-white font-semibold">${paying.claimant}</span>
          </div>
          <div className="text-[11px] mt-2 break-all" style={{ color: MUTED }}>
            {paying.transfers[0].address}
          </div>
        </div>
        <div className="flex gap-2 mt-4">
          <button
            onClick={() => {
              setPayout(null);
              setAttempted(false);
            }}
            disabled={!!busy}
            className="flex-1 rounded-2xl py-3 font-bold text-white"
            style={{ background: PANEL }}
          >
            Back
          </button>
          <button
            onClick={pay}
            disabled={!!busy || !!unsure}
            className="flex-1 rounded-2xl py-3 font-bold disabled:opacity-50"
            style={{ background: GOLD, color: '#1a1300' }}
          >
            {busy || 'Pay'}
          </button>
        </div>
        {unsure && (
          <div className="mt-3">
            <UnsurePart
              unsure={unsure.part}
              needsId
              onSent={(id) => void looked(id)}
              onNotSent={() => void looked(null)}
            />
          </div>
        )}
        {error && (
          <div className="flex flex-col gap-1.5">
            <p className="text-xs text-[#F97066] mt-2">{error}</p>
            <ErrorActions message={String(error)} />
          </div>
        )}
      </Sheet>
    );
  }

  if (claiming) {
    return (
      <Sheet title={`Claim #${claiming.bounty_no}`} onClose={onClose}>
        <p className="text-xs mb-3" style={{ color: MUTED }}>
          {claiming.title} — {rewardLabel(claiming, token)}. Paid to your proven receive address when the PR merges.
        </p>
        <input
          autoFocus
          value={prUrl}
          onChange={(e) => setPrUrl(e.target.value)}
          placeholder="https://github.com/owner/repo/pull/123"
          autoCapitalize="none"
          autoCorrect="off"
          className="w-full rounded-2xl px-3 py-3 bg-transparent text-white outline-none"
          style={{ background: PANEL, border: `1px solid ${LINE}` }}
        />
        <input
          value={agent}
          onChange={(e) => setAgent(e.target.value)}
          placeholder="Agent (optional, e.g. claude)"
          autoCapitalize="none"
          className="w-full mt-2 rounded-2xl px-3 py-3 bg-transparent text-white outline-none"
          style={{ background: PANEL, border: `1px solid ${LINE}` }}
        />
        <div className="flex gap-2 mt-4">
          <button
            onClick={() => setClaiming(null)}
            disabled={!!busy}
            className="flex-1 rounded-2xl py-3 font-bold text-white"
            style={{ background: PANEL }}
          >
            Back
          </button>
          <button
            onClick={claim}
            disabled={!!busy || !prUrl.trim()}
            className="flex-1 rounded-2xl py-3 font-bold disabled:opacity-50"
            style={{ background: GOLD, color: '#1a1300' }}
          >
            {busy || 'Claim'}
          </button>
        </div>
        {error && (
          <div className="flex flex-col gap-1.5">
            <p className="text-xs text-[#F97066] mt-2">{error}</p>
            <ErrorActions message={String(error)} />
          </div>
        )}
      </Sheet>
    );
  }

  return (
    <Sheet title="Bounties" onClose={onClose}>
      <div className="max-h-[60vh] overflow-y-auto flex flex-col gap-2">
        {bounties === null && <BPulse size={16} label="Loading bounties" />}
        {bounties?.length === 0 && !error && (
          <p className="text-xs" style={{ color: MUTED }}>
            No bounties in this room yet.
          </p>
        )}
        {bounties?.map((b) => (
          <div key={b.bounty_no} className="rounded-2xl p-3" style={{ background: PANEL, border: `1px solid ${LINE}` }}>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-bold uppercase" style={{ color: STATUS_COLOR[b.status] ?? MUTED }}>
                {b.status}
              </span>
              <span className={`flex-1 text-sm text-white ${ELLIPSIS}`}>
                #{b.bounty_no} {b.title}
              </span>
            </div>
            <div className="text-xs mt-1" style={{ color: GOLD }}>
              {rewardLabel(b, token)}
            </div>
            {b.claimed_by && (
              <div className="text-[11px] mt-1" style={{ color: MUTED }}>
                ${b.claimed_by}
                {b.agent_label ? ` via ${b.agent_label}` : ''}
                {b.github_pr_url ? ` · ${b.github_pr_url.replace('https://github.com/', '')}` : ''}
              </div>
            )}
            {b.status === 'open' && b.created_by !== me && (
              <button
                onClick={() => {
                  setError('');
                  setClaiming(b);
                }}
                className="mt-2 w-full rounded-xl py-2 text-sm font-bold"
                style={{ background: GOLD, color: '#1a1300' }}
              >
                Claim with PR
              </button>
            )}
            {showPay(b, me, isAdmin) && (
              <button
                onClick={() => startPay(b)}
                disabled={!!busy}
                className="mt-2 w-full rounded-xl py-2 text-sm font-bold disabled:opacity-50"
                style={{ background: GOLD, color: '#1a1300' }}
              >
                {busy || 'Pay'}
              </button>
            )}
          </div>
        ))}
      </div>
      {error && (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs text-[#F97066] mt-2">{error}</p>
          <ErrorActions message={String(error)} />
        </div>
      )}
    </Sheet>
  );
};

// Each belongs to one room: what was typed, chosen or made ready to pay in it is that room's, so when the page goes to
// another room (a tapped notice), that room gets a fresh sheet.
export const InviteSheet = (p: ComponentProps<typeof InviteForRoom>) => <InviteForRoom key={p.ticker} {...p} />;
export const BansSheet = (p: ComponentProps<typeof BansForRoom>) => <BansForRoom key={p.ticker} {...p} />;
export const BountiesSheet = (p: ComponentProps<typeof BountiesForRoom>) => (
  <BountiesForRoom key={p.room.ticker} {...p} />
);
