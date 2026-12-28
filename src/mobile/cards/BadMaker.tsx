import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Capacitor } from '@capacitor/core';
import { ArrowLeft, Check } from 'lucide-react';
import { ApprovalCard, Chip } from '../../components/approval/ApprovalCard';
import { PayHero } from '../../components/approval/ApprovalHeroes';
import { CARD } from '../../components/approval/cardTheme';
import { BPulse } from '../../components/BPulse';
import { useServiceContext } from '../../hooks/useServiceContext';
import { saveFile } from '../feed/imageSave';
import { formatBytes } from '../mint/mint';
import { isStillSending } from '../payWait';
import { adTitle, CardError, getPrice, type AdFormatId, type CardPrice, type CardQuote } from './api';
import {
  BAD_LIMITS,
  badFile,
  badLimits,
  badSecret,
  changeFrom,
  DRAFTS,
  finishBad,
  getBad,
  getBadQuote,
  handIn,
  isMaking,
  isUnfinished,
  listBads,
  CHECKING,
  loadNote,
  makingText,
  orderLine,
  payBad,
  STEPS,
  stepOf,
  whoOf,
  type BadNote,
  type BadOrder,
  type BadPart,
} from './bads';
import CardGenerating from './CardGenerating';
import CardMaker from './CardMaker';

/**
 * Order a bAd: Brief → Pay → Pick one of 3 → Change it once, or keep it → Done. bWalletX only (a lazy chunk behind
 * GREETING_CARDS_ENABLED). Orders live on the card service, so this can be closed at any step and opened again on any
 * device with this wallet. While the service doesn't sell it, this is the one-picture advert it still sells.
 */
const f: typeof fetch = (u, i) => fetch(u, i);
const GOLD = '#F5C542';
const BORDER = 'rgba(255,255,255,0.12)';
const POLL_MS = 4000;
const SHAPE: Record<AdFormatId, string> = { square: '1 / 1', story: '9 / 16', banner: '16 / 9' };
const usd = (n: number) => `$${n.toFixed(2).replace(/\.00$/, '')}`;
const said = (e: unknown, otherwise: string) => (e instanceof Error && e.message ? e.message : otherwise);

const gold = 'h-12 rounded-xl font-bold border-0 cursor-pointer disabled:opacity-40 text-sm';
const goldStyle = { background: 'linear-gradient(135deg, #FFE27A, #E0A800)', color: '#1a1400' };
const outline = 'h-12 rounded-xl font-bold border cursor-pointer bg-transparent disabled:opacity-40 text-sm';
const input = 'w-full rounded-xl px-3 py-2.5 text-sm outline-none border bg-transparent';
const inputStyle = { borderColor: BORDER, color: '#fff' };
const muted = { color: '#bbb' };

function Steps({ at }: { at: number }) {
  return (
    <ol className="m-0 p-0 flex gap-1 list-none" aria-label="Steps">
      {STEPS.map((s, i) => (
        <li key={s} className="flex-1 flex flex-col gap-1" aria-current={i === at ? 'step' : undefined}>
          <span className="h-1 rounded-full" style={{ background: i <= at ? GOLD : BORDER }} />
          <span className="text-[11px] font-bold" style={{ color: i === at ? GOLD : i < at ? '#ddd' : '#888' }}>
            {s}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** The order's pictures as local addresses: they can only be read with this wallet's secret. */
function useFiles(secret: string, order: BadOrder | null) {
  const [files, setFiles] = useState<Partial<Record<BadPart, { file: File; url: string }>>>({});
  const got = useRef(new Map<string, string>());
  const [failed, setFailed] = useState(0);
  const id = order?.id;
  useEffect(() => {
    const urls = got.current;
    setFiles({});
    return () => {
      for (const u of urls.values()) if (u) URL.revokeObjectURL(u);
      urls.clear();
    };
  }, [id]);
  const parts = order?.files.map((x) => x.part).join() ?? '';
  useEffect(() => {
    if (!order) return;
    let live = true;
    for (const { part } of order.files) {
      const key = `${order.id}/${part}`;
      if (got.current.has(key)) continue;
      got.current.set(key, '');
      badFile(f, secret, order, part)
        .then((file) => {
          if (!got.current.has(key)) return;
          const url = URL.createObjectURL(file);
          got.current.set(key, url);
          setFiles((m) => ({ ...m, [part]: { file, url } }));
        })
        .catch(() => {
          got.current.delete(key);
          if (live) setTimeout(() => setFailed((n) => n + 1), POLL_MS);
        });
    }
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the order object is new on every poll; its parts say it
  }, [id, parts, failed, secret]);
  return files;
}

export default function BadMaker({
  onBack,
  onPicture,
  onMint,
  onMintBad,
}: {
  onBack: () => void;
  /** One AI picture instead. */
  onPicture: () => void;
  /** The one-picture advert's mint (only while the service still sells that). */
  onMint: (file: File, title: string, to: string) => void;
  /** Hand the picture or the loop to the normal mint; `cover` is the loop's picture. */
  onMintBad: (file: File, title: string, cover: File | null) => void;
}) {
  const { apiContext } = useServiceContext();
  const [price, setPrice] = useState<CardPrice | null>(null);
  const [secret, setSecret] = useState('');
  const [orders, setOrders] = useState<BadOrder[] | null>(null);
  const [order, setOrder] = useState<BadOrder | null>(null);
  const [note, setNote] = useState<BadNote | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');

  const [business, setBusiness] = useState('');
  const [headline, setHeadline] = useState('');
  const [offer, setOffer] = useState('');
  const [audience, setAudience] = useState('');
  const [style, setStyle] = useState('');
  const [colours, setColours] = useState('');
  const [format, setFormat] = useState<AdFormatId>('square');
  const [quote, setQuote] = useState<(CardQuote & { usd: number }) | null>(null);
  const [details, setDetails] = useState(false);

  const [look, setLook] = useState(1);
  const [picked, setPicked] = useState(0);
  const [newHead, setNewHead] = useState('');
  const [change, setChange] = useState('');
  const [show, setShow] = useState<'loop' | 'still'>('loop');
  const [saved, setSaved] = useState('');
  const files = useFiles(secret, order);
  const offerNow = price?.bad ?? null;

  useEffect(() => {
    let live = true;
    getPrice(f)
      .then((p) => live && setPrice(p))
      .catch((e) => live && setErr(said(e, "Couldn't get the price")));
    badSecret(apiContext.wallet)
      .then(async (s) => {
        const list = await listBads(f, s).catch(() => []);
        if (!live) return;
        setSecret(s);
        setNote(loadNote(whoOf(s)));
        setOrders(list);
      })
      .catch(() => live && setOrders([]));
    return () => {
      live = false;
    };
  }, [apiContext]);

  const open = (o: BadOrder) => {
    setErr('');
    setSaved('');
    setPicked(0);
    setLook(1);
    setChange('');
    setNewHead(o.headline);
    setShow('loop');
    setOrder(o);
  };

  const giveIn = useCallback(
    async (n: BadNote) => {
      setErr('');
      setBusy('paid');
      try {
        const o = await handIn(f, secret, apiContext.wallet, n);
        setNote(null);
        if (!o) setErr('That payment never went out. Nothing was charged, and you can order again.');
        else {
          setQuote(null);
          setNewHead(o.headline);
          setOrder(o);
        }
      } catch (e) {
        setNote(loadNote(whoOf(secret)));
        setErr(said(e, 'b has not seen your payment yet.'));
      } finally {
        setBusy('');
      }
    },
    [apiContext, secret],
  );
  // A payment made just before the app closed: hand it in as soon as this opens.
  const resumed = useRef(false);
  useEffect(() => {
    if (!secret || !note || resumed.current) return;
    resumed.current = true;
    void giveIn(note);
  }, [secret, note, giveIn]);

  // While b is making something, look again every few seconds (not while the app is in the background).
  const making = !!order && isMaking(order);
  useEffect(() => {
    if (!making || !order) return;
    const id = order.id;
    let live = true;
    const t = setInterval(() => {
      if (document.hidden) return;
      getBad(f, secret, id)
        .then((o) => live && setOrder(o))
        .catch(() => undefined);
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restarts per order, not per poll
  }, [making, order?.id, secret]);

  // Each new step starts at the top.
  const top = useRef<HTMLDivElement>(null);
  const at = order ? `${order.id}/${order.state}/${picked > 0}` : '';
  useEffect(() => {
    top.current?.scrollIntoView({ block: 'end' });
  }, [at]);

  const leaveOrder = () => {
    setErr('');
    setOrder(null);
    listBads(f, secret)
      .then(setOrders)
      .catch(() => undefined);
  };

  const ask = async () => {
    if (!offerNow || !price) return;
    setErr('');
    setBusy('quote');
    try {
      setQuote(
        await getBadQuote(
          f,
          secret,
          { business, headline, offer, audience, style, colours, format },
          badLimits(offerNow, price.payTo),
        ),
      );
    } catch (e) {
      setErr(
        `${said(e, 'Something went wrong.')}${e instanceof CardError && e.code === 'refused' ? ' Nothing was charged.' : ''}`,
      );
    } finally {
      setBusy('');
    }
  };

  const pay = async () => {
    if (!quote || !offerNow || !price) return;
    setErr('');
    setBusy('pay');
    let n: BadNote;
    try {
      n = await payBad(apiContext, whoOf(secret), quote, badLimits(offerNow, price.payTo));
    } catch (e) {
      setBusy('');
      // It may have gone out: this account can't pay again until that is known.
      const kept = loadNote(whoOf(secret));
      if (kept || isStillSending(e)) {
        setQuote(null);
        resumed.current = true;
        setNote(kept);
      }
      return setErr(isStillSending(e) ? CHECKING : said(e, 'The payment failed.'));
    }
    resumed.current = true;
    setNote(n);
    setQuote(null);
    await giveIn(n);
  };

  const choose = async (keep: boolean) => {
    if (!order) return;
    const c = keep ? {} : changeFrom(order, newHead, change);
    if (!c) return;
    setErr('');
    setBusy(keep ? 'keep' : 'change');
    try {
      setOrder(await finishBad(f, secret, order.id, { pick: picked, ...c }));
    } catch (e) {
      const refused = e instanceof CardError && e.code === 'refused';
      setErr(
        `${said(e, 'Something went wrong.')}${refused ? ' You still have your one change: try other words.' : ''}`,
      );
      if (e instanceof CardError && e.status === 409) await getBad(f, secret, order.id).then(setOrder, () => undefined);
    } finally {
      setBusy('');
    }
  };

  const save = async (file: File) => {
    setSaved('');
    try {
      if ((await saveFile(file, Capacitor.isNativePlatform())) === 'saved')
        setSaved('Saved. Post it anywhere you like.');
    } catch (e) {
      setErr(said(e, "Couldn't save it"));
    }
  };

  const error = err && (
    <p role="alert" className="m-0 rounded-xl p-3" style={{ background: '#2A1414', color: '#fca5a5' }}>
      {err}
    </p>
  );
  const back = (to: () => void, label = 'Back') => (
    <button
      type="button"
      onClick={to}
      className="self-start flex items-center gap-1 p-0 bg-transparent border-0 cursor-pointer text-xs"
      style={{ color: '#aaa' }}
    >
      <ArrowLeft size={14} /> {label}
    </button>
  );

  // ── Pay: one approval sheet for the whole order ──
  if (quote) {
    const paying = busy === 'pay';
    return createPortal(
      <div
        className="fixed inset-0 z-[1110] flex flex-col"
        data-testid="bad-pay-sheet"
        style={{
          background: CARD.bg,
          paddingTop: 'env(safe-area-inset-top)',
          paddingBottom: 'env(safe-area-inset-bottom)',
        }}
      >
        <ApprovalCard
          ours
          site="bWalletX"
          siteSub="bAd · made by b"
          onClose={() => setQuote(null)}
          closeLabel="Close"
          closeDisabled={paying}
          hero={<PayHero amount={usd(quote.usd)} sub={`${quote.sats.toLocaleString()} sats`} />}
          title={<>Pay for your bAd</>}
          primary={{
            label: paying ? 'Paying…' : `Pay ${usd(quote.usd)}`,
            onClick: () => void pay(),
            disabled: paying,
            busy: paying,
          }}
          secondary={{ label: 'Not now', onClick: () => setQuote(null), disabled: paying }}
          details={
            <span>
              {quote.sats.toLocaleString()} sats to {quote.payTo}. The price holds until{' '}
              {new Date(quote.expiresAt).toLocaleTimeString()}. If a piece fails, b tries again for free. If b still
              can&apos;t finish, you&apos;re owed your money back and keep the best picture made. Your bAd is kept for{' '}
              {offerNow?.keepDays ?? 90} days from today, finished or not, so save it before then. Minting is extra, and
              you see the cost first.
            </span>
          }
          detailsOpen={details}
          onToggleDetails={() => setDetails(!details)}
          error={err || undefined}
        >
          <div className="flex flex-col" style={{ gap: 10 }}>
            <div style={{ fontSize: 14, color: '#fff' }}>
              One payment. 3 drafts, one change, the finished picture and a {offerNow?.loopSeconds ?? 6}-second loop.
              Nothing more to pay b.
            </div>
            <div className="flex flex-wrap" style={{ gap: 8 }}>
              <Chip>{business.trim()}</Chip>
              <Chip>{offerNow?.formats.find((x) => x.id === format)?.label ?? 'bAd'}</Chip>
              <Chip>Paid in BSV</Chip>
            </div>
            <div style={{ fontSize: 13, color: CARD.soft }}>
              To <span style={{ fontFamily: 'monospace', color: '#fff', wordBreak: 'break-all' }}>{quote.payTo}</span>
            </div>
          </div>
        </ApprovalCard>
      </div>,
      document.body,
    );
  }

  // The service doesn't sell bAds yet, and there is none to come back to: today's one-picture advert.
  if (price && !offerNow && orders && !orders.length && !note)
    return <CardMaker initialKind="ad" onBack={onBack} onMint={onMint} />;

  if ((!price && !err) || !orders)
    return (
      <div className="grid place-items-center py-16">
        <BPulse size={48} />
      </div>
    );

  // ── An order ──
  if (order) {
    const frame = (part: BadPart, alt: string) => (
      <div
        className="w-full overflow-hidden rounded-2xl border grid place-items-center mx-auto"
        style={{
          aspectRatio: SHAPE[order.format],
          maxHeight: '50dvh',
          maxWidth: `calc(50dvh * ${SHAPE[order.format]})`,
          borderColor: BORDER,
          background: '#000',
        }}
      >
        {files[part] ? (
          part === 'loop' ? (
            <video
              src={files[part]!.url}
              aria-label={alt}
              autoPlay
              loop
              muted
              playsInline
              className="w-full h-full object-contain"
            />
          ) : (
            <img src={files[part]!.url} alt={alt} className="w-full h-full object-contain" />
          )
        ) : (
          <BPulse size={36} />
        )}
      </div>
    );
    const title = adTitle(order.business);
    const actions = (part: BadPart) => (
      <>
        <button
          type="button"
          disabled={!files[part]}
          onClick={() => files[part] && void save(files[part]!.file)}
          className={gold}
          style={goldStyle}
        >
          {part === 'loop' ? 'Save or share the loop' : 'Save or share the picture'}
        </button>
        <button
          type="button"
          disabled={!files[part]}
          onClick={() =>
            files[part] && onMintBad(files[part]!.file, title, part === 'loop' ? (files.still?.file ?? null) : null)
          }
          className={outline}
          style={{ borderColor: GOLD, color: GOLD }}
        >
          {part === 'loop' ? 'Mint the loop' : 'Mint the picture'}
        </button>
        {saved && (
          <p role="status" className="m-0 text-center font-bold" style={{ color: GOLD }}>
            {saved}
          </p>
        )}
      </>
    );
    const m = makingText(order);
    const showing: BadPart = show === 'loop' && order.files.some((x) => x.part === 'loop') ? 'loop' : 'still';
    const size = order.files.find((x) => x.part === showing)?.bytes ?? 0;
    return (
      <div className="flex flex-col gap-4 text-sm" data-testid="bad-order">
        <div ref={top} className="-mb-4" />
        {order.state === 'pick' && picked ? back(() => setPicked(0), 'The 3 drafts') : back(leaveOrder, 'Your bAds')}
        <Steps at={stepOf(order, picked > 0)} />

        {order.state === 'drafts' && <CardGenerating line={m.title} note={m.note} />}

        {order.state === 'pick' && !picked && (
          <>
            <h2 className="m-0 text-lg font-bold">Pick your favourite</h2>
            {frame(DRAFTS[look - 1], `Draft ${look}`)}
            <div className="grid grid-cols-3 gap-2" role="group" aria-label="The 3 drafts">
              {DRAFTS.map((d, i) => (
                <button
                  key={d}
                  type="button"
                  aria-pressed={look === i + 1}
                  aria-label={`See draft ${i + 1}`}
                  onClick={() => setLook(i + 1)}
                  className="p-0 overflow-hidden rounded-xl border-2 cursor-pointer grid place-items-center"
                  style={{
                    background: '#000',
                    aspectRatio: order.format === 'story' ? '1 / 1' : SHAPE[order.format],
                    borderColor: look === i + 1 ? GOLD : 'transparent',
                  }}
                >
                  {files[d] ? (
                    <img src={files[d]!.url} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <BPulse size={20} />
                  )}
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={!files[DRAFTS[look - 1]]}
              onClick={() => {
                setPicked(look);
                setErr('');
              }}
              className={gold}
              style={goldStyle}
            >
              Pick draft {look}
            </button>
            <p className="m-0 text-center text-xs" style={muted}>
              Next you can change it once, or keep it as it is.
            </p>
          </>
        )}

        {order.state === 'pick' && picked > 0 && (
          <>
            <h2 className="m-0 text-lg font-bold">Change it once, or keep it</h2>
            {frame(DRAFTS[picked - 1], `Draft ${picked}`)}
            <button
              type="button"
              disabled={!!busy}
              onClick={() => void choose(true)}
              className={gold}
              style={goldStyle}
            >
              {busy === 'keep' ? 'One moment…' : 'Keep it as it is'}
            </button>
            <div className="flex flex-col gap-3 rounded-2xl border p-3" style={{ borderColor: BORDER }}>
              <b>Or make your one change</b>
              <label className="flex flex-col gap-1 text-xs" style={muted}>
                The headline
                <input
                  className={input}
                  style={inputStyle}
                  value={newHead}
                  maxLength={BAD_LIMITS.headline}
                  onChange={(e) => setNewHead(e.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs" style={muted}>
                What should change in the picture?
                <textarea
                  className={input}
                  style={inputStyle}
                  rows={3}
                  placeholder="Make the background darker and add a cup of coffee"
                  value={change}
                  maxLength={BAD_LIMITS.change}
                  onChange={(e) => setChange(e.target.value)}
                />
              </label>
              {error}
              <button
                type="button"
                disabled={!!busy || !changeFrom(order, newHead, change)}
                onClick={() => void choose(false)}
                className={outline}
                style={{ borderColor: GOLD, color: GOLD }}
              >
                {busy === 'change' ? 'Checking…' : 'Make this change'}
              </button>
              <span className="text-xs" style={muted}>
                You get one, so put everything in it. After this, b finishes your bAd.
              </span>
            </div>
          </>
        )}

        {(order.state === 'change' || order.state === 'loop') && (
          <>
            <h2 className="m-0 text-lg font-bold">
              {order.state === 'loop' ? 'Your picture is ready' : 'b has your change'}
            </h2>
            {order.best && frame(order.best, order.state === 'loop' ? 'Your finished picture' : 'The draft you picked')}
            <div className="flex items-center gap-3 rounded-2xl border p-3" style={{ borderColor: GOLD }} role="status">
              <BPulse size={32} decorative />
              <span>
                <b className="block">{m.title}</b>
                <span className="text-xs" style={muted}>
                  {m.note}
                </span>
              </span>
            </div>
          </>
        )}

        {order.state === 'done' && (
          <>
            <h2 className="m-0 text-lg font-bold flex items-center gap-2">
              <Check size={20} color={GOLD} /> Done. Your bAd is ready.
            </h2>
            <div
              className="grid grid-cols-2 gap-1 rounded-xl p-1 border"
              style={{ borderColor: BORDER }}
              role="tablist"
            >
              {(['loop', 'still'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={showing === k}
                  onClick={() => {
                    setShow(k);
                    setSaved('');
                  }}
                  className="rounded-lg py-2.5 text-xs font-bold border-0 cursor-pointer"
                  style={
                    showing === k
                      ? { background: GOLD, color: '#1a1400' }
                      : { background: 'transparent', color: '#ccc' }
                  }
                >
                  {k === 'loop' ? 'The loop' : 'The picture'}
                </button>
              ))}
            </div>
            {frame(showing, title)}
            {actions(showing)}
            <p className="m-0 text-xs" style={muted}>
              {showing === 'loop' ? 'An MP4 with no sound' : 'A JPEG picture'}, {formatBytes(size)}. Minting puts it on
              chain as yours. It costs extra, and you see how much first.
              {order.keepUntil
                ? ` b keeps a copy until ${new Date(order.keepUntil).toLocaleDateString()}: save yours before then.`
                : ''}
            </p>
          </>
        )}

        {order.state === 'refund' && (
          <>
            <h2 className="m-0 text-lg font-bold">
              {order.refunded
                ? 'Your money has been sent back'
                : "b couldn't finish this one. You're owed your money back."}
            </h2>
            {!order.refunded && (
              <p className="m-0">
                b tried 3 times. We know about it and will send your {order.sats.toLocaleString()} sats back. Email{' '}
                <b>support@bwalletx.com</b> with where to send it and this reference:
                <span
                  className="block mt-2 select-all rounded-lg p-2 text-xs"
                  style={{ background: '#000', fontFamily: 'monospace', wordBreak: 'break-all' }}
                >
                  {order.id}
                </span>
              </p>
            )}
            {order.best && (
              <>
                <p className="m-0" style={muted}>
                  This is the best picture b made. It&apos;s yours to keep.
                </p>
                {frame(order.best, title)}
                {actions(order.best)}
              </>
            )}
          </>
        )}
        {!(order.state === 'pick' && picked) && error}
      </div>
    );
  }

  // ── The brief ──
  const openOrders = orders.filter(isUnfinished),
    rest = orders.filter((o) => !isUnfinished(o));
  const row = (o: BadOrder) => (
    <button
      key={o.id}
      type="button"
      onClick={() => open(o)}
      className="w-full flex items-center gap-3 text-left rounded-xl border p-3 cursor-pointer bg-transparent"
      style={{ borderColor: isUnfinished(o) ? GOLD : BORDER, color: '#fff' }}
    >
      <span className="min-w-0 flex-1">
        <b className="block truncate">{o.business}</b>
        <span className="text-xs" style={muted}>
          {orderLine(o)}
        </span>
      </span>
      <span className="text-xs font-bold" style={{ color: GOLD }}>
        {isUnfinished(o) ? 'Continue' : 'Open'}
      </span>
    </button>
  );
  const ready = !!offerNow && !!secret && !!business.trim() && !!headline.trim() && !!offer.trim() && !busy && !note;
  const field = (label: string, value: string, set: (v: string) => void, max: number, hint: string) => (
    <label className="flex flex-col gap-1 text-xs" style={muted}>
      {label}
      <input
        className={input}
        style={inputStyle}
        value={value}
        maxLength={max}
        placeholder={hint}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  );
  return (
    <div className="flex flex-col gap-4 text-sm" data-testid="bad-maker">
      {back(onBack)}
      {note && (
        <div className="rounded-xl border p-3 flex flex-col gap-2" style={{ borderColor: GOLD }}>
          <b>
            {busy === 'paid'
              ? note.txid
                ? 'Paid. Telling b…'
                : 'Checking your payment…'
              : 'b is checking a payment for a bAd.'}
          </b>
          {busy !== 'paid' && (
            <button
              type="button"
              onClick={() => void giveIn(note)}
              disabled={!secret}
              className={gold}
              style={goldStyle}
            >
              Check again
            </button>
          )}
          <span className="text-xs" style={muted}>
            Reference {note.quoteId}
          </span>
        </div>
      )}
      {openOrders.length > 0 && (
        <section className="flex flex-col gap-2">
          <b>Your bAds</b>
          {openOrders.map(row)}
        </section>
      )}
      {offerNow && (
        <>
          <Steps at={0} />
          <div
            className="flex flex-col gap-2 rounded-2xl border p-4"
            style={{ borderColor: BORDER, background: '#17191E' }}
          >
            <div className="flex items-baseline justify-between gap-3">
              <h2 className="m-0 text-lg font-bold">b makes your advert</h2>
              <b className="text-lg" style={{ color: GOLD }}>
                {usd(offerNow.usd)}
              </b>
            </div>
            <ul className="m-0 p-0 flex flex-col gap-1 list-none">
              {[
                '3 different drafts to choose from',
                'One change, or keep it as it is',
                `The finished picture and a ${offerNow.loopSeconds}-second loop`,
                'Your headline and name spelled exactly as you type them',
              ].map((t) => (
                <li key={t} className="flex gap-2">
                  <Check size={16} color={GOLD} aria-hidden className="mt-0.5 flex-none" /> {t}
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={onPicture}
              className="self-start p-0 bg-transparent border-0 cursor-pointer text-xs underline text-left"
              style={muted}
            >
              Only want one picture? An AI picture is {usd(price!.kinds.find((k) => k.id === 'image')?.usd ?? 0.5)}: no
              drafts, change or loop
            </button>
          </div>
          {field('Your business name', business, setBusiness, BAD_LIMITS.business, "Rosa's Bakery")}
          {field(
            'The headline: these exact words go on the ad',
            headline,
            setHeadline,
            BAD_LIMITS.headline,
            'Fresh sourdough, every morning',
          )}
          <label className="flex flex-col gap-1 text-xs" style={muted}>
            What are you advertising?
            <textarea
              className={input}
              style={inputStyle}
              rows={3}
              value={offer}
              maxLength={BAD_LIMITS.offer}
              placeholder="A small bakery. Sourdough baked at 5am, with a queue out of the door."
              onChange={(e) => setOffer(e.target.value)}
            />
          </label>
          <div className="flex flex-col gap-2 text-xs" style={muted}>
            Shape
            <div className="grid grid-cols-3 gap-2" role="group" aria-label="Shape">
              {offerNow.formats.map((x) => (
                <button
                  key={x.id}
                  type="button"
                  aria-pressed={format === x.id}
                  onClick={() => setFormat(x.id)}
                  className="rounded-xl border py-3 px-1 flex flex-col items-center justify-end gap-2 text-xs font-bold cursor-pointer bg-transparent"
                  style={{ borderColor: format === x.id ? GOLD : BORDER, color: format === x.id ? GOLD : '#ccc' }}
                >
                  <span
                    aria-hidden
                    className="rounded border-2 border-current"
                    style={{
                      aspectRatio: SHAPE[x.id],
                      ...(x.id === 'banner' ? { width: 44 } : { height: x.id === 'story' ? 40 : 28 }),
                    }}
                  />
                  {x.label}
                </button>
              ))}
            </div>
          </div>
          <details>
            <summary className="cursor-pointer text-xs font-bold" style={{ color: '#ddd' }}>
              Audience, style and colours (optional)
            </summary>
            <div className="flex flex-col gap-3 pt-3">
              {field('Who is it for?', audience, setAudience, BAD_LIMITS.audience, 'People who live nearby')}
              {field('Style', style, setStyle, BAD_LIMITS.style, 'Warm and simple')}
              {field('Colours', colours, setColours, BAD_LIMITS.colours, 'Cream and dark green')}
            </div>
          </details>
          {error}
          <button type="button" disabled={!ready} onClick={() => void ask()} className={gold} style={goldStyle}>
            {busy === 'quote' ? 'b is reading it…' : `Next: pay ${usd(offerNow.usd)}`}
          </button>
        </>
      )}
      {!offerNow && error}
      {!offerNow && price && (
        <p className="m-0" style={muted}>
          b isn&apos;t taking new bAds right now. Yours are safe here.
        </p>
      )}
      {rest.length > 0 && (
        <section className="flex flex-col gap-2">
          <b>Finished</b>
          {rest.map(row)}
        </section>
      )}
    </div>
  );
}
