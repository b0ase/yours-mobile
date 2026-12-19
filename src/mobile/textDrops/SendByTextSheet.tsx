/**
 * Send › "Send to a phone number" (Send by text). Verify your own number once (a texted code), then send sats to a UK
 * mobile: bit-sign checks everything first (/sms/drops/check), the wallet pays a seed-derived one-time key, and
 * bit-sign texts the claim link. "Your texts" lists what you sent; an unclaimed text can be taken back once it
 * expires (or at once if the text failed). OFF unless VITE_BWX_SMS=1.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { OneSatContext } from '@1sat/actions';
import { useBackClose } from '../backStack';
import { sharedChatClient } from '../chat/sharedRooms';
import { sendByText, takeBack } from './sendByText';
import {
  MAX_SATS,
  MIN_SATS,
  TTL_DAYS,
  TextDropsApi,
  mayTakeBack,
  refusalText,
  ukMobile,
  type MyDrop,
} from './textDrops';

const GOLD = 'var(--bw-accent-hi)';
const MUTED = '#8a8f98';
const LINE = '#1f2127';
const RED = '#F97066';

const input = 'w-full rounded-xl px-3 py-2.5 text-white bg-transparent outline-none';
const inputStyle = { border: `1px solid ${LINE}` };

const STATUS_TEXT: Record<MyDrop['status'], string> = {
  sent: 'Waiting to be collected',
  claimed: 'Collected',
  reclaimed: 'Taken back',
  failed: 'Text not sent',
};

export const SendByTextSheet = ({
  ctx,
  identity,
  onClose,
}: {
  ctx: OneSatContext;
  identity: string;
  onClose: () => void;
}) => {
  useBackClose(true, onClose);
  const client = useMemo(() => sharedChatClient(), []);
  const api = useMemo(() => new TextDropsApi((m, p, b, a) => client.request(m, p, b, a)), [client]);
  const [phone, setPhone] = useState<{ masked: string } | null | undefined>(undefined);
  const [mine, setMine] = useState<{ testing: boolean; drops: MyDrop[] }>({ testing: false, drops: [] });
  const [own, setOwn] = useState('');
  const [otpSent, setOtpSent] = useState(false);
  const [otp, setOtp] = useState('');
  const [to, setTo] = useState('');
  const [sats, setSats] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [ok, setOk] = useState('');

  const refresh = useCallback(async () => {
    setPhone(await api.myPhone());
    setMine(await api.mine());
  }, [api]);

  useEffect(() => {
    if (!client.handle) return setPhone(null);
    void refresh().catch((e) => {
      setPhone(null);
      setMsg(refusalText(e));
    });
  }, [client.handle, refresh]);

  const run = async (label: string, f: () => Promise<void>) => {
    setBusy(label);
    setMsg('');
    setOk('');
    try {
      await f();
    } catch (e) {
      setMsg(refusalText(e));
    } finally {
      setBusy('');
    }
  };

  const startVerify = () =>
    run('Texting you a code…', async () => {
      const e164 = ukMobile(own);
      if (!e164) throw new Error('Enter a UK mobile number, e.g. 07700 900123.');
      await api.startPhone(e164);
      setOtpSent(true);
    });
  const finishVerify = () =>
    run('Checking…', async () => {
      await api.verifyPhone(otp);
      setOtp('');
      setOtpSent(false);
      await refresh();
    });
  const textsOn = () =>
    run('Turning texts on…', async () => {
      await api.textsOn();
      setOk('Texts to your number are back on.');
    });

  const amount = Math.round(Number(sats));
  const amountOk = Number.isInteger(amount) && amount >= MIN_SATS && amount <= MAX_SATS;
  const send = () =>
    run('Checking…', async () => {
      const e164 = ukMobile(to);
      if (!e164) throw new Error('Enter a UK mobile number, e.g. 07700 900123.');
      if (!amountOk)
        throw new Error(
          `Send between ${MIN_SATS.toLocaleString('en-GB')} and ${MAX_SATS.toLocaleString('en-GB')} sats.`,
        );
      const r = await sendByText(ctx, api, identity, e164, amount, setBusy);
      if (r.ok) {
        setOk(`Texted ${r.to || 'them'}. They have ${TTL_DAYS} days to collect it.`);
        setTo('');
        setSats('');
      } else if (r.tookBack) {
        setMsg(`${r.message} Nothing was sent; the money is back in your wallet.`);
      } else {
        setMsg(`${r.message} The text was not sent. Take the money back from "Your texts" below.`);
      }
      setMine(await api.mine().catch(() => mine));
    });
  const back = (d: MyDrop) =>
    run('Taking it back…', async () => {
      await takeBack(ctx, api, identity, d);
      setOk('Taken back into your wallet.');
      setMine(await api.mine());
    });

  return createPortal(
    <div className="fixed inset-0 z-[160] flex items-end" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div
        className="w-full rounded-t-3xl px-5 pt-4 max-h-[90vh] overflow-y-auto"
        style={{
          background: '#0e0e0e',
          borderTop: `1px solid ${LINE}`,
          paddingBottom: 'calc(env(safe-area-inset-bottom) + 20px)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-3">
          <span className="text-white font-semibold">Send to a phone number</span>
          <button onClick={onClose} aria-label="Close" className="p-1">
            <X size={20} color={MUTED} />
          </button>
        </div>

        {!client.handle ? (
          <p className="text-sm py-4" style={{ color: MUTED }}>
            Open Chat once to sign in, then come back here.
          </p>
        ) : phone === undefined ? (
          <p className="text-sm py-4" style={{ color: MUTED }}>
            Checking…
          </p>
        ) : !phone ? (
          <div className="flex flex-col gap-3">
            <p className="text-sm" style={{ color: MUTED }}>
              First verify your own number. We text you a code. Your number is kept as a private fingerprint, never
              shown to anyone.
            </p>
            {!otpSent ? (
              <>
                <input
                  className={input}
                  style={inputStyle}
                  inputMode="tel"
                  placeholder="Your UK mobile, 07…"
                  value={own}
                  onChange={(e) => setOwn(e.target.value)}
                />
                <button
                  onClick={() => void startVerify()}
                  disabled={!!busy}
                  className="w-full rounded-2xl py-2.5 font-bold disabled:opacity-50"
                  style={{ background: GOLD, color: '#1a1300' }}
                >
                  {busy || 'Text me a code'}
                </button>
              </>
            ) : (
              <>
                <input
                  className={input}
                  style={inputStyle}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="Code"
                  value={otp}
                  onChange={(e) => setOtp(e.target.value)}
                />
                <button
                  onClick={() => void finishVerify()}
                  disabled={!!busy || !otp}
                  className="w-full rounded-2xl py-2.5 font-bold disabled:opacity-50"
                  style={{ background: GOLD, color: '#1a1300' }}
                >
                  {busy || 'Verify'}
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <p className="text-xs" style={{ color: MUTED }}>
              From your number {phone.masked}. UK mobiles only. They get a text from BWALLETX with your $handle, the
              amount and a link. If they don&rsquo;t collect it in {TTL_DAYS} days, take it back.
            </p>
            {mine.testing && (
              <p className="text-xs" style={{ color: '#F5B94A' }}>
                Texts are in testing: only numbers on our test list can receive them.
              </p>
            )}
            <input
              className={input}
              style={inputStyle}
              inputMode="tel"
              placeholder="Their UK mobile, 07…"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
            <input
              className={input}
              style={inputStyle}
              inputMode="numeric"
              placeholder={`Amount in sats (up to ${MAX_SATS.toLocaleString('en-GB')})`}
              value={sats}
              onChange={(e) => setSats(e.target.value.replace(/[^\d]/g, ''))}
            />
            <button
              onClick={() => void send()}
              disabled={!!busy || !to || !amountOk}
              className="w-full rounded-2xl py-2.5 font-bold disabled:opacity-50"
              style={{ background: GOLD, color: '#1a1300' }}
            >
              {busy || 'Send by text'}
            </button>
            <button
              onClick={() => void textsOn()}
              disabled={!!busy}
              className="text-xs underline self-start"
              style={{ color: MUTED }}
            >
              Stopped texts to your own number? Turn texts back on
            </button>
          </div>
        )}

        {msg && (
          <p className="text-sm mt-3" style={{ color: RED }}>
            {msg}
          </p>
        )}
        {ok && <p className="text-sm mt-3 text-white">{ok}</p>}

        {mine.drops.length > 0 && (
          <div className="mt-5">
            <div className="text-white font-semibold mb-2">Your texts</div>
            {mine.drops.map((d) => (
              <div
                key={d.code}
                className="flex items-center justify-between py-2"
                style={{ borderTop: `1px solid ${LINE}` }}
              >
                <div>
                  <div className="text-sm text-white">
                    {d.amount_sats.toLocaleString('en-GB')} sats to {d.to}
                  </div>
                  <div className="text-xs" style={{ color: MUTED }}>
                    {STATUS_TEXT[d.status]}
                  </div>
                </div>
                {mayTakeBack(d) && (
                  <button
                    onClick={() => void back(d)}
                    disabled={!!busy}
                    className="text-sm font-semibold"
                    style={{ color: GOLD }}
                  >
                    Take back
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};

export default SendByTextSheet;
