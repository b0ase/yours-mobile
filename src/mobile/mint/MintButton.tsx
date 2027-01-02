import { lazy, Suspense, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useBackClose } from '../backStack';
import { createPortal } from 'react-dom';
import { listOrdinals } from '@1sat/actions';
import { mintMedia } from './mintMedia';
import { MAX_PRIVATE_BYTES, mintPrivateMedia, privateMediaBytes } from '../private/privateMint';
import { mediaKindFor, mintIsPrivate } from '../private/records';
import { PrivacyChoice } from '../private/PrivacyChoice';
import {
  locationVerdict,
  privateMintLocationNote,
  publicMintBlockedMessage,
  type LocationVerdict,
} from '../private/location';
import {
  AppWindow,
  BookOpen,
  Bot,
  ChevronLeft,
  Box,
  Clapperboard,
  Coins,
  ExternalLink,
  FileSignature,
  FileText,
  Gift,
  Megaphone,
  Globe,
  Image as ImageIcon,
  LineChart,
  Link as LinkIcon,
  Music,
  Sparkles,
  Ticket,
  X,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { setAgentDraft } from '../agent/handoff';
import { openAgentCreate } from '../agents/agentCreate';
import { BottomMenuContext } from '../../contexts/BottomMenuContext';
import { routeFor } from '../tabs/tabs';
import {
  DOMAIN_MINT_ENABLED,
  FUNGIBLE_MINT_ENABLED,
  GREETING_CARDS_ENABLED,
  isBWalletX,
  MARKET_ENABLED,
  STORE_BUILD,
} from '../storeBuild';
import { SendConfirmation } from '../../components/SendConfirmation';
import { useApprovedPayments } from '../../hooks/useApprovedPayments';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useTheme } from '../../hooks/useTheme';
import { getOutputName } from '../../utils/format';
import { TicketMint } from '../tickets/TicketMint';
import { TokenMint } from '../tokens/TokenMint';
import type { MintLink } from '../tokens/mintLink';
import { DomainMint } from '../domains/DomainMint';
import { mintChoicesFor } from '../storeBuild';

/** Greeting cards (bWalletX only): lazy chunks, absent from a store build. */
const CardMaker = GREETING_CARDS_ENABLED ? lazy(() => import('../cards/CardMaker')) : null;
const CardSend = GREETING_CARDS_ENABLED ? lazy(() => import('../cards/CardSend')) : null;

/** Store build: media (NFT) only (storeBuild.ts). */
const CHOICES = new Set(mintChoicesFor());
import {
  ACCEPT,
  BLOCKED_MESSAGE,
  blockedText,
  buildMap,
  checkSize,
  DOWNSCALE_SUGGEST_BYTES,
  estimateCost,
  fileToBase64,
  formatBytes,
  isMintableType,
  notifyMinted,
  validateForm,
  wocTxUrl,
  type Collection,
  shouldSelectTitleOnFocus,
  titleFromFileName,
} from './mint';
import { money, moneyWithSats } from '../money/money';
import { captureVideoFrame } from '../wallet/cardVideoFrame';
import {
  detectModel,
  fileFitsKind,
  fmtBsv,
  kindMap,
  maxBytesFor,
  MINT_KINDS,
  mintTxBytes,
  planEditions,
  slowLandWarning,
  validateKindFields,
  type MintKind,
} from './mintKinds';
import { chooserTitle, MintChooser, type ChooserView } from './MintChooser';
import { mintNumberedRun, numberedCost, type NumberedRunInput } from './numberedRun';
import { accountName, beginRun, clearRun, keepPlace, loadRuns, saveRun, type UnfinishedRun } from './unfinishedRun';
import { UnfinishedRuns } from './UnfinishedRunCard';
import { oneJobAtATime, PartUnsureError, payPartOnce, settlePart } from '../account/payOnce';
import { paidParts, partKey } from '../account/paidParts';
import { UnsurePart } from '../account/UnsurePart';
import { forOneAccount } from '../account/oneAccount';
import { accountWatch } from '../account/accountWatch';
import type { MintAction } from './mintCatalog';

/** Upload your archive › one file from a data download: anything the private mint keeps (§9 kinds). */
const UPLOAD_ACCEPT =
  'image/*,video/*,audio/*,application/pdf,application/epub+zip,text/plain,text/markdown,.txt,.md,.pdf,.epub';

/** Cover / poster picture: a small JPEG so the companion inscription stays cheap. */
const POSTER_EDGE = 512;
const dataUriToFile = async (uri: string, name: string) => {
  const b = await (await fetch(uri)).blob();
  return new File([b], name, { type: b.type || 'image/jpeg' });
};
const coverFrom = async (file: File): Promise<File> => {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, POSTER_EDGE / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/jpeg', 0.82));
  if (!blob) throw new Error('Could not read this picture');
  return new File([blob], 'cover.jpg', { type: 'image/jpeg' });
};
/** A numbered copy with no cover picture carries a small gold card (gold by default, never grey). */
const goldCard = async (): Promise<File> => {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(77, 51, 10, 128, 128, 200);
  grad.addColorStop(0, '#4a3806');
  grad.addColorStop(0.6, '#1a1405');
  grad.addColorStop(1, '#0b0c0f');
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 256);
  g.fillStyle = '#E0A800';
  g.font = 'bold 150px Georgia, serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('b', 128, 136);
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/jpeg', 0.82));
  if (!blob) throw new Error('Could not draw the copy picture');
  return new File([blob], 'copy.jpg', { type: 'image/jpeg' });
};

/**
 * "Mint" — gold button beside Receive / Send on the Wallet tab (build-time insert into
 * BsvWallet.tsx, vite.config.mobile.ts). Opens a sheet: Mint a chatroom (a ticket:
 * src/mobile/tickets/TicketMint.tsx), Mint a token (src/mobile/tokens/TokenMint.tsx; every token
 * has a room) or Mint media (NFT).
 *
 * Inscribes through upstream's @1sat/actions with the wallet's own apiContext:
 *   inscribe (no collection) · mintCollection + mintCollectionItem (new collection) ·
 *   mintCollectionItem (existing collection). Nothing is broadcast until the user confirms
 *   the wallet's standard SendConfirmation sheet.
 *
 * List-for-sale is NOT offered: upstream has OrdLock listing creation disabled
 * (ORDLOCK_LISTING_DISABLED in src/utils/cancelOrdLockListings.ts). Re-add once it returns.
 */
const GOLD = 'var(--bw-accent-hi)';
const PANEL = '#17191E';
const BORDER = '#3a2f0c';

type Step = 'choose' | 'ticket' | 'token' | 'domain' | 'media' | 'done' | 'card' | 'picture' | 'ad';
/** `type` is the content type to inscribe (3D: from magic bytes, not the browser's guess). */
type Picked = { file: File; url: string; type: string };

const downscale = async (file: File, maxEdge = 2048, quality = 0.85): Promise<File> => {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', quality));
  if (!blob) throw new Error('Could not shrink this image');
  return new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
};

export const MintButton = ({ exchangeRate = 0 }: { exchangeRate?: number }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      {/* Gold pill, the same as Receive / Send (mobile.css .bw-pill-gold; owner round 6). */}
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="bw-act-mint order-3 flex flex-1 items-center justify-center gap-2 py-3 font-semibold text-sm outline-none cursor-pointer bw-pill bw-pill-gold"
      >
        <Sparkles size={16} strokeWidth={2.5} />
        Mint
      </button>
      {open && createPortal(<MintSheet exchangeRate={exchangeRate} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
};

/**
 * The Mint sheet. `start` = a MINT_TILES id (bMint hub, bmint/BmintPage.tsx): opens straight at that type's step,
 * the same as tapping its tile here. Agent tiles are not startable (the hub routes those itself).
 */
export const MintSheet = ({
  exchangeRate,
  onClose,
  start,
  file,
  domain,
  tokenLink,
}: {
  exchangeRate: number;
  onClose: () => void;
  start?: string;
  /** start='domain' only: the domain the deep link carried (/m/mint/domain?d=…). */
  domain?: string;
  /** start='coin' only: what a mint link filled in, and where to send the player back (tokens/mintLink.ts). */
  tokenLink?: MintLink;
  /** A file already chosen (bMint's drop zone): the media step opens with it picked, through the same checks. */
  file?: File | null;
}) => {
  useBackClose(true, onClose);
  const { apiContext: wallet, chromeStorageService } = useServiceContext();
  const { apiContext, once } = useApprovedPayments(wallet);
  const { theme } = useTheme();
  const startTile = start ? MINT_TILES.find((t) => t.id === start && t.when() && (t.media || t.step)) : undefined;
  const [step, setStep] = useState<Step>(startTile ? (startTile.media ? 'media' : startTile.step!) : 'choose');
  const navigate = useNavigate();
  const selectTab = useContext(BottomMenuContext)?.handleSelect;
  // An agent account: close this sheet, then Settings › Add account with the Agent switch on.
  const openElsewhere = () => {
    onClose();
    openAgentCreate(selectTab, navigate, routeFor('settings'));
  };
  // The bMint hub links /m/bmint/mint/agent-account: hand straight over.
  useEffect(() => {
    if (start && MINT_TILES.some((t) => t.id === start && t.when() && t.opens)) openElsewhere();
    // Once, on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // What the media step accepts and calls itself, set by the tile that opened it.
  const [media, setMedia] = useState<{ accept: string; label: string }>(
    startTile?.media ?? {
      accept: ACCEPT,
      label: 'photo, video or audio',
    },
  );
  const [picked, setPicked] = useState<Picked | null>(null);
  const [kindSel, setKindSel] = useState<MintKind | null>(startTile?.kind ?? null);
  // Where the chooser is (home › a tile's card › an app…); kept while a flow runs, so its Back returns to the card.
  const [views, setViews] = useState<ChooserView[]>([{ k: 'home' }]);
  const view = views[views.length - 1];
  const pushView = (v: ChooserView) => setViews((vs) => [...vs, v]);
  const popView = () => setViews((vs) => (vs.length > 1 ? vs.slice(0, -1) : vs));
  const [artist, setArtist] = useState('');
  const [album, setAlbum] = useState('');
  const [track, setTrack] = useState('');
  const [editions, setEditions] = useState('1');
  const [price, setPrice] = useState('');
  const [poster, setPoster] = useState<{ file: File; url: string } | null>(null);
  const [posterNote, setPosterNote] = useState('');
  const videoRef = useRef<HTMLVideoElement>(null);
  const coverRef = useRef<HTMLInputElement>(null);
  const [fileError, setFileError] = useState('');
  const [title, setTitle] = useState('');
  const titleTouched = useRef(false);
  const [description, setDescription] = useState('');
  const [collKind, setCollKind] = useState<Collection['kind']>('none');
  const [newColl, setNewColl] = useState('');
  const [existingId, setExistingId] = useState('');
  const [collections, setCollections] = useState<{ id: string; name: string }[]>([]);
  const [formError, setFormError] = useState('');
  // Private by default (owner, 25 Oct 2026): encrypted to this wallet; "Make public now" per mint.
  const [makePublic, setMakePublic] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [txid, setTxid] = useState('');
  // Numbered run (numberedRun.ts): the small picture each copy carries, progress, and where a stopped run carries on.
  const [copyCover, setCopyCover] = useState<File | null>(null);
  const [runProgress, setRunProgress] = useState<{ minted: number; total: number } | null>(null);
  /** A single mint whose answer never came: it isn't offered again before the person has looked in History. */
  const [unsure, setUnsure] = useState<{ part: PartUnsureError; account: string } | null>(null);
  const [numberedDone, setNumberedDone] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  // Set when a greeting card was handed to this mint ("Who's it for?" as a $name, or ''): Done offers Send it.
  const [cardTo, setCardTo] = useState<string | null>(null);

  useEffect(() => () => void (picked && URL.revokeObjectURL(picked.url)), [picked]);

  // Location metadata in the picked file (P0, CEO ruling 5 Nov 2026): a public mint is refused, a private one gets a
  // note. null = not checked yet (or no file).
  const [location, setLocation] = useState<LocationVerdict | null>(null);
  useEffect(() => {
    setLocation(null);
    if (!picked) return;
    // Photos, videos and audio carry location metadata; documents, pages and 3D models are not checked.
    if (!/^(image|video|audio)\//i.test(picked.type)) return setLocation('none');
    let live = true;
    picked.file
      .arrayBuffer()
      .then((buf) => live && setLocation(locationVerdict(new Uint8Array(buf), picked.type)))
      .catch(() => live && setLocation('unknown'));
    return () => {
      live = false;
    };
  }, [picked]);

  // The wallet's own collections (parents it holds), for "Add to existing collection".
  useEffect(() => {
    if (step !== 'media') return;
    listOrdinals
      .execute(apiContext, { tags: ['subType:collection'], limit: 100, offset: 0 })
      .then(({ outputs }) =>
        setCollections(
          outputs.map((o) => ({ id: o.outpoint.replace('.', '_'), name: getOutputName(o, 'Collection') })),
        ),
      )
      .catch(() => setCollections([]));
  }, [step, apiContext]);

  const collection: Collection = useMemo(() => {
    if (collKind === 'new') return { kind: 'new', name: newColl };
    if (collKind === 'existing') {
      const c = collections.find((x) => x.id === existingId);
      return c ? { kind: 'existing', id: c.id, name: c.name } : { kind: 'none' };
    }
    return { kind: 'none' };
  }, [collKind, newColl, existingId, collections]);

  const satsPerKb = chromeStorageService.getCustomFeeRate();
  const privKind = picked ? mediaKindFor(picked.type, kindSel) : mediaKindFor('', kindSel);
  const isPrivate = mintIsPrivate(makePublic, picked ? picked.type : null, kindSel);
  const maxBytes = isPrivate ? Math.min(MAX_PRIVATE_BYTES, maxBytesFor(kindSel)) : maxBytesFor(kindSel);
  const editionCount = !isPrivate && collection.kind === 'none' ? Math.max(1, Math.floor(Number(editions)) || 1) : 1;
  const plan = planEditions(editionCount, picked?.file.size ?? 0);
  const usePoster = !isPrivate && !!poster && collection.kind === 'none';
  const numbered = !!picked && !isPrivate && !!kindSel && collection.kind === 'none' && plan.mode === 'numbered';
  // A numbered run's first tx carries the file (+ cover); the copies follow in their own small txs.
  const txBytes = picked
    ? isPrivate
      ? privateMediaBytes(picked.file.size)
      : mintTxBytes(picked.file.size, plan, usePoster ? poster!.file.size : 0)
    : 0;
  const runCost =
    numbered && picked
      ? numberedCost({
          fileBytes: picked.file.size,
          coverBytes: usePoster ? poster!.file.size : 0,
          copyBytes: copyCover?.size ?? 40_000,
          editions: plan.editions,
          satsPerKb,
        })
      : null;
  const cost = runCost
    ? {
        ...runCost,
        usd: exchangeRate > 0 ? (runCost.totalSats / 1e8) * exchangeRate : null,
      }
    : picked
      ? estimateCost(txBytes, satsPerKb, exchangeRate, { newCollection: !isPrivate && collection.kind === 'new' })
      : null;
  const kindFields = {
    artist,
    album,
    track,
    editions: editionCount,
    priceSats: price.trim() ? Number(price) : undefined,
  };
  const setPosterFile = (f: File | null) => {
    setPoster((old) => {
      if (old) URL.revokeObjectURL(old.url);
      return f ? { file: f, url: URL.createObjectURL(f) } : null;
    });
  };

  // The picture each numbered copy carries: a small copy of the picture, else the cover, else a gold card.
  useEffect(() => {
    if (!numbered || !picked) return setCopyCover(null);
    let live = true;
    const make = kindSel === 'picture' && picked.type.startsWith('image/') ? coverFrom(picked.file) : null;
    (make ?? (poster ? Promise.resolve(poster.file) : goldCard()))
      .then((f) => live && setCopyCover(f))
      .catch(() => live && goldCard().then((f) => live && setCopyCover(f)));
    return () => {
      live = false;
    };
  }, [numbered, picked, poster, kindSel]);

  const openTile = (t: MintTile) => {
    if (t.media) {
      setMedia(t.media);
      setKindSel(t.kind ?? null);
      setStep('media');
    } else if (t.step) setStep(t.step);
    else if (t.opens) openElsewhere();
    else if (t.agent) {
      setAgentDraft(t.agent);
      onClose();
      navigate('/m/ask-b');
    }
  };
  const hasFlow = (id: string) => MINT_TILES.some((t) => t.id === id && t.when());
  // A card's brand chip opens that service's site as a bApp (bWalletX only: a store build has no outbound links, and
  // Rollup drops this and the lazy import).
  const openSite = !STORE_BUILD
    ? (name: string, url: string) => {
        onClose();
        void import('../bappFrame/bappFrame').then((m) => m.openBapp(name, url));
      }
    : undefined;
  // The chooser's cards (mintCatalog.ts) start real flows through here.
  const run = (a: MintAction) => {
    if ('flow' in a) {
      const t = MINT_TILES.find((x) => x.id === a.flow && x.when());
      if (t) openTile(t);
    } else if ('go' in a) {
      onClose();
      navigate(a.go);
    } else if ('site' in a) {
      openSite?.(a.name, `https://${a.site}`);
    } else if ('upload' in a) {
      setMedia({ accept: UPLOAD_ACCEPT, label: 'a photo, video, chat or document' });
      setKindSel(null);
      setStep('media');
    }
  };

  const pick = async (file: File | undefined) => {
    setFileError('');
    setPosterNote('');
    if (!file) return;
    if (kindSel && !fileFitsKind(kindSel, file.type, file.name))
      return setFileError(`Pick ${MINT_KINDS.find((k) => k.id === kindSel)!.hint}.`);
    let type = file.type;
    if (kindSel === '3d') {
      const head = new Uint8Array(
        await file.slice(0, file.name.toLowerCase().endsWith('.gltf') ? file.size : 64).arrayBuffer(),
      );
      const isJson = head[0] === 0x7b || /\.gltf$/i.test(file.name);
      const check = detectModel(isJson ? new Uint8Array(await file.arrayBuffer()) : head);
      if (!check.ok) return setFileError(check.message);
      type = check.contentType;
    } else if (!isMintableType(type))
      return setFileError('Pick a photo, video, audio file, PDF, ebook, text or HTML page.');
    const size = checkSize(file.size, maxBytes);
    if (!size.ok && !type.startsWith('image/')) return setFileError(size.message);
    if (!size.ok) setFileError(size.message);
    const url = URL.createObjectURL(file);
    setPicked({ file, url, type });
    setPosterFile(null);
    if (!title) {
      setTitle(titleFromFileName(file.name));
      titleTouched.current = false;
    }
    // 3D: render a still on this device for the cover (gold card if it can't be drawn; USDZ has no renderer here).
    if (kindSel === '3d' && type !== 'model/vnd.usdz+zip') {
      setPosterNote('Drawing a cover picture…');
      import('../three3d/snapshot')
        .then(({ snapshot }) => snapshot(url, {}, `mint:${file.name}:${file.size}:${file.lastModified}`))
        .then((u) => dataUriToFile(u, 'cover.png'))
        .then((f) => {
          setPosterFile(f);
          setPosterNote('');
        })
        .catch(() => setPosterNote('No cover picture: it shows as a gold card.'));
    }
  };

  // bMint's drop zone hands the file over: pick it once, exactly as if it was chosen here.
  useEffect(() => {
    if (file && step === 'media') void pick(file);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, []);

  // Greeting card → the Picture mint, with the card picked and its title filled in.
  const mintCard = async (f: File, cardTitle: string, to: string) => {
    setKindSel('picture');
    setMedia({ accept: 'image/*', label: 'an image' });
    setStep('media');
    setCardTo(to);
    await pick(f);
    setTitle(cardTitle);
    titleTouched.current = true;
  };

  const takeFrame = async () => {
    const el = videoRef.current;
    if (!el) return;
    try {
      setPosterFile(await dataUriToFile(captureVideoFrame(el, POSTER_EDGE), 'cover.jpg'));
      setPosterNote('');
    } catch (e) {
      setPosterNote(e instanceof Error ? e.message : 'Could not use this frame');
    }
  };

  const pickCover = async (f: File | undefined) => {
    if (!f) return;
    try {
      setPosterFile(await coverFrom(f));
      setPosterNote('');
    } catch (e) {
      setPosterNote(e instanceof Error ? e.message : 'Could not read this picture');
    }
  };

  const shrink = async () => {
    if (!picked) return;
    try {
      const small = await downscale(picked.file);
      const size = checkSize(small.size);
      setFileError(size.ok ? '' : size.message);
      setPicked({ file: small, url: URL.createObjectURL(small), type: small.type });
    } catch (e) {
      setFileError(e instanceof Error ? e.message : 'Could not shrink this image');
    }
  };

  const review = () => {
    if (!picked) return setFormError('Pick a file to mint.');
    const size = checkSize(picked.file.size, maxBytes);
    if (!size.ok) return setFormError(size.message);
    if (!isPrivate && collKind === 'existing' && collection.kind !== 'existing')
      return setFormError('Choose a collection.');
    if (!(isPrivate && privKind)) {
      if (location === null) return setFormError('Checking this file for location data… try again in a moment.');
      if (location !== 'none') return setFormError(publicMintBlockedMessage(picked.type, location));
    }
    const err = isPrivate
      ? validateForm({ title, description, collection: { kind: 'none' } })
      : (validateForm({ title, description, collection }) ??
        (kindSel ? validateKindFields(kindSel, kindFields) : null));
    setFormError(err ?? '');
    if (!err) setConfirming(true);
  };

  /** One mint, paid once: marked before it is sent, and offered again only when it is known not to have gone out. */
  const single = async (
    account: string,
    key: string,
    run: (ctx: typeof apiContext) => Promise<{ txid: string }>,
  ): Promise<string> => {
    const parts = paidParts('mint', account);
    return oneJobAtATime(`mint.${account}.${key}`, async () => {
      const id = await payPartOnce(parts, key, 'This mint', forOneAccount(apiContext), run, (t) => t, {
        signsText: true,
      });
      parts.done([key]);
      return id;
    });
  };
  /** The person looked in History for a mint whose answer never came. */
  const looked = async (txid: string | null) => {
    if (!unsure) return;
    const parts = paidParts('mint', unsure.account);
    const told = await settlePart(parts, unsure.part, txid);
    setUnsure(null);
    setFormError(told);
    if (told || !txid) return;
    parts.done([unsure.part.key]);
    setTxid(txid);
    setStep('done');
    notifyMinted();
  };

  const mint = async () => {
    if (!picked || !cost) return setConfirming(false);
    // Re-check at the moment of broadcast (texts may have been edited).
    if (blockedText({ title, description, collection })) {
      setConfirming(false);
      return setFormError(BLOCKED_MESSAGE);
    }
    // A public mint never publishes location metadata (re-checked here: the file may have changed since review).
    if (!(isPrivate && privKind) && location !== 'none') {
      setConfirming(false);
      return setFormError(publicMintBlockedMessage(picked.type, location ?? 'unknown'));
    }
    setBusy(true);
    let began: UnfinishedRun | null = null;
    // Read once: the page can be locked and opened again as another account while this runs.
    const account = accountName(accountWatch.pageAccount());
    try {
      if (isPrivate && privKind) {
        // Encrypted on this device with the wallet's own keys; only ciphertext goes on chain.
        const bytes = await picked.file.arrayBuffer();
        const id = await single(account, partKey(bytes, 'private', picked.type, picked.file.name), (ctx) =>
          mintPrivateMedia(ctx, {
            file: Array.from(new Uint8Array(bytes)),
            mime: picked.type,
            name: picked.file.name,
            kind: privKind,
            feeSats: cost.feeSats,
          }),
        );
        setTxid(id);
        setConfirming(false);
        setStep('done');
        notifyMinted();
        return;
      }
      if (numbered && kindSel) {
        if (!copyCover) {
          setConfirming(false);
          return setFormError('Preparing the copy picture… try again in a moment.');
        }
        // Kept on the device before anything is sent, under the account open now (UnfinishedRunCard carries it on).
        const kept: UnfinishedRun = {
          id: crypto.randomUUID(),
          account,
          masterId: '',
          from: 1,
          editions: plan.editions,
          title,
          app: 'bWallet',
          ...(kindSel && { kind: kindMap(kindSel, kindFields, plan).kind }),
          copyCover: { base64Content: fileToBase64(await copyCover.arrayBuffer()), contentType: copyCover.type },
        };
        began = kept;
        const input: NumberedRunInput = {
          base64Content: fileToBase64(await picked.file.arrayBuffer()),
          contentType: picked.type,
          title,
          description,
          map: {
            ...buildMap({ title, description, collection }),
            ...kindMap(kindSel, kindFields, plan, usePoster ? 1 : undefined),
          },
          copyCover: kept.copyCover,
          ...(usePoster && {
            poster: {
              base64Content: fileToBase64(await poster!.file.arrayBuffer()),
              contentType: poster!.file.type,
              map: {
                app: 'bWallet',
                type: 'ord',
                name: `${title.trim()} (cover)`.slice(0, 100),
                subType: 'poster',
                posterOf: '_0',
              },
            },
          }),
          editions: plan.editions,
          feeSats: cost.feeSats,
          save: keepPlace(kept),
          onProgress: (p) => setRunProgress({ minted: p.minted, total: p.total }),
        };
        const res = await beginRun(kept, () => mintNumberedRun(apiContext, input));
        clearRun(kept);
        setRunProgress(null);
        setNumberedDone(plan.editions);
        setTxid(res.masterId.replace(/_\d+$/, ''));
        setConfirming(false);
        setStep('done');
        notifyMinted();
        return;
      }
      const none = collection.kind === 'none';
      const posterVout = usePoster ? plan.outputs : undefined;
      const bytes = await picked.file.arrayBuffer();
      const posterFile = usePoster ? fileToBase64(await poster!.file.arrayBuffer()) : '';
      const about = JSON.stringify([title, description, collection, kindSel, kindFields, plan.outputs]);
      const id = await single(account, partKey(bytes, picked.type, about), (ctx) =>
        mintMedia(ctx, {
          base64Content: fileToBase64(bytes),
          contentType: picked.type,
          title,
          description,
          collection,
          feeSats: cost.feeSats,
          ...(none &&
            kindSel && {
              map: {
                ...buildMap({ title, description, collection }),
                ...kindMap(kindSel, kindFields, plan, posterVout),
              },
              copies: plan.outputs,
            }),
          ...(usePoster && {
            poster: {
              base64Content: posterFile,
              contentType: poster!.file.type,
              map: {
                app: 'bWallet',
                type: 'ord',
                name: `${title.trim()} (cover)`.slice(0, 100),
                subType: 'poster',
                posterOf: '_0',
              },
            },
          }),
        }),
      );
      setTxid(id);
      setConfirming(false);
      setStep('done');
      notifyMinted();
    } catch (e) {
      setConfirming(false);
      setRunProgress(null);
      if (e instanceof PartUnsureError) return setUnsure({ part: e, account });
      const id = began?.id;
      const left = id ? loadRuns(account).find((r) => r.id === id) : undefined;
      if (left && (left.masterId || left.sending)) {
        // Part of it is on chain, or may be: never offered from the start again. Its place is kept; with it, why it
        // stopped. The card on the first step takes it from here (UnfinishedRunCard).
        saveRun({ ...left, note: e instanceof Error ? e.message : 'Mint failed' });
        notifyMinted();
        return setStep('choose');
      }
      setFormError(e instanceof Error ? e.message : 'Mint failed');
    } finally {
      setBusy(false);
    }
  };

  const kind = kindSel === '3d' ? 'model' : picked?.type.split('/')[0];
  const input = 'w-full rounded-xl px-3 py-2 text-sm outline-none border bg-transparent';
  const inputStyle = { borderColor: BORDER, color: '#fff' };

  return (
    // z above the bottom tab bar (BottomMenu z-[100]) so the sheet's lower options aren't hidden.
    // One fixed size for every step (owner's prototype, 1 Nov 2026): a bottom sheet on a phone, a centred card
    // (680 wide, up to 860 tall) from 640px; the header stays put and the step scrolls inside.
    <div
      className="fixed inset-0 z-[150] flex items-end justify-center sm:items-center sm:p-4"
      // The web wallet's beta banner (--web-banner-height, web.css) keeps its strip at the top.
      style={{ background: 'rgba(0,0,0,0.6)', paddingTop: 'var(--web-banner-height, 0px)' }}
    >
      <div
        className="flex h-[calc(100dvh_-_env(safe-area-inset-top)_-_var(--web-banner-height,0px)_-_24px)] w-full max-w-md flex-col overflow-hidden rounded-t-[22px] border sm:h-[min(860px,calc(100dvh_-_var(--web-banner-height,0px)_-_32px))] sm:max-w-[680px] sm:rounded-[22px]"
        style={{ background: '#101216', color: '#fff', borderColor: '#262a32' }}
      >
        <div className="flex flex-none items-center gap-2 border-b px-4 py-3" style={{ borderColor: '#262a32' }}>
          {/* The file mint has no Back of its own: this one returns to the card that opened it. */}
          {((step === 'choose' && views.length > 1) || (step === 'media' && !busy)) && (
            <button
              type="button"
              onClick={() => (step === 'media' ? setStep('choose') : popView())}
              className="-ml-1 grid h-8 w-8 place-items-center rounded-lg border-0 bg-transparent cursor-pointer"
              aria-label="Back"
            >
              <ChevronLeft size={20} color="#aaa" />
            </button>
          )}
          <span
            className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[17px] font-bold"
            style={{ color: GOLD }}
          >
            {step === 'choose'
              ? chooserTitle(view)
              : FUNGIBLE_MINT_ENABLED && step === 'ticket'
                ? 'Mint tickets'
                : FUNGIBLE_MINT_ENABLED && step === 'token'
                  ? 'Mint a token'
                  : DOMAIN_MINT_ENABLED && step === 'domain'
                    ? 'Tokenise a domain'
                    : step === 'card'
                      ? 'Greeting card'
                      : step === 'picture' && GREETING_CARDS_ENABLED
                        ? 'AI picture'
                        : step === 'ad' && GREETING_CARDS_ENABLED
                          ? 'Order a bAd'
                          : step === 'done'
                            ? 'Minted'
                            : 'Mint'}
          </span>
          <button type="button" onClick={onClose} className="bg-transparent border-0 cursor-pointer" aria-label="Close">
            <X size={20} color="#aaa" />
          </button>
        </div>

        {/* Their own scrolling part, so any number of them leaves the choices in sight. */}
        {step === 'choose' && (
          <div className="max-h-[40%] flex-none overflow-y-auto empty:hidden" data-testid="unfinished-runs">
            <UnfinishedRuns apiContext={apiContext} satsPerKb={satsPerKb} onMinted={notifyMinted} />
          </div>
        )}
        {step === 'choose' && (
          <MintChooser view={view} push={pushView} back={popView} run={run} hasFlow={hasFlow} openSite={openSite} />
        )}

        {step !== 'choose' && (
          <div
            className="min-h-0 flex-1 overflow-y-auto px-4 pt-3"
            style={{ paddingBottom: 'calc(16px + env(safe-area-inset-bottom))' }}
          >
            {step === 'card' && CardMaker && (
              <Suspense fallback={null}>
                <CardMaker onBack={() => setStep('choose')} onMint={(f, t, to) => void mintCard(f, t, to)} />
              </Suspense>
            )}
            {step === 'picture' && CardMaker && (
              <Suspense fallback={null}>
                <CardMaker
                  initialKind="image"
                  onBack={() => setStep('choose')}
                  onMint={(f, t, to) => void mintCard(f, t, to)}
                />
              </Suspense>
            )}
            {step === 'ad' && CardMaker && (
              <Suspense fallback={null}>
                <CardMaker
                  initialKind="ad"
                  onBack={() => setStep('choose')}
                  onMint={(f, t, to) => void mintCard(f, t, to)}
                />
              </Suspense>
            )}

            {FUNGIBLE_MINT_ENABLED && step === 'ticket' && CHOICES.has('ticket') && (
              <TicketMint exchangeRate={exchangeRate} onBack={() => setStep('choose')} onClose={onClose} />
            )}

            {FUNGIBLE_MINT_ENABLED && step === 'token' && CHOICES.has('token') && (
              <TokenMint
                exchangeRate={exchangeRate}
                onBack={() => setStep('choose')}
                onClose={onClose}
                initial={tokenLink?.initial}
                iconUrl={tokenLink?.iconUrl}
                returnUrl={tokenLink?.returnUrl}
              />
            )}

            {DOMAIN_MINT_ENABLED && step === 'domain' && CHOICES.has('token') && (
              <DomainMint
                exchangeRate={exchangeRate}
                onBack={() => setStep('choose')}
                onClose={onClose}
                initialDomain={domain}
              />
            )}

            {/* The mint tiles open straight here, past the first step: an unfinished run must be seen before a new one is paid for. */}
            {step === 'media' && (
              <div className="-mx-4 mb-3">
                <UnfinishedRuns apiContext={apiContext} satsPerKb={satsPerKb} onMinted={notifyMinted} />
              </div>
            )}
            {step === 'media' && (
              <div className="flex flex-col gap-3 text-sm">
                {kindSel && (
                  <div
                    className="grid grid-cols-4 gap-1 rounded-xl p-1 border"
                    style={{ borderColor: BORDER }}
                    role="tablist"
                  >
                    {MINT_KINDS.map((k) => (
                      <button
                        key={k.id}
                        type="button"
                        role="tab"
                        aria-selected={kindSel === k.id}
                        onClick={() => {
                          if (k.id === kindSel) return;
                          setKindSel(k.id);
                          setMedia({ accept: k.accept, label: k.hint });
                          setPicked(null);
                          setPosterFile(null);
                          setFileError('');
                        }}
                        className="rounded-lg py-2 text-xs font-bold border-0 cursor-pointer"
                        style={
                          kindSel === k.id
                            ? { background: GOLD, color: '#1a1400' }
                            : { background: 'transparent', color: '#ccc' }
                        }
                      >
                        {k.label}
                      </button>
                    ))}
                  </div>
                )}
                <PrivacyChoice
                  isPublic={makePublic}
                  onChange={setMakePublic}
                  available={!picked || privKind !== null}
                />
                <input
                  ref={inputRef}
                  type="file"
                  accept={media.accept}
                  className="hidden"
                  onChange={(e) => void pick(e.target.files?.[0])}
                />
                <button
                  type="button"
                  onClick={() => inputRef.current?.click()}
                  className="rounded-xl border border-dashed py-4 cursor-pointer bg-transparent"
                  style={{ borderColor: GOLD, color: GOLD }}
                >
                  {picked ? 'Choose a different file' : `Choose ${media.label}`}
                </button>
                <p className="text-xs" style={{ color: '#999' }}>
                  {isPrivate
                    ? 'Encrypted: only your wallet can open it. You can reveal it later.'
                    : "Public: anyone can see it on chain, for good. Don't mint anything you don't own or that's illegal."}
                </p>
                {picked && location && location !== 'none' && (
                  <p className="text-xs m-0" role="status" style={{ color: 'var(--bw-lt-text, #FFB020)' }}>
                    {isPrivate && privKind
                      ? privateMintLocationNote(picked.type, location)
                      : publicMintBlockedMessage(picked.type, location)}
                  </p>
                )}
                {picked && (
                  <div className="rounded-xl overflow-hidden border" style={{ borderColor: BORDER }}>
                    {kind === 'image' && (
                      <img src={picked.url} alt="" className="w-full max-h-64 object-contain bg-black" />
                    )}
                    {kind === 'video' && (
                      <video
                        ref={videoRef}
                        src={picked.url}
                        controls
                        playsInline
                        className="w-full max-h-64 bg-black"
                      />
                    )}
                    {kind === 'model' && (
                      <div className="flex items-center gap-2 px-3 py-4 text-sm" style={{ color: '#ddd' }}>
                        {poster ? (
                          <img src={poster.url} alt="" className="w-16 h-16 object-contain rounded-lg bg-black" />
                        ) : (
                          <Box size={20} color={GOLD} />
                        )}{' '}
                        {picked.file.name}
                      </div>
                    )}
                    {kind === 'audio' && <audio src={picked.url} controls className="w-full" />}
                    {(kind === 'application' || kind === 'text') && (
                      <div className="flex items-center gap-2 px-3 py-4 text-sm" style={{ color: '#ddd' }}>
                        <FileText size={20} color={GOLD} /> {picked.file.name}
                      </div>
                    )}
                    <div className="px-3 py-2 text-xs" style={{ color: '#bbb' }}>
                      {picked.type} · {formatBytes(picked.file.size)}
                      {kind === 'image' && picked.file.size > DOWNSCALE_SUGGEST_BYTES && (
                        <button
                          type="button"
                          onClick={shrink}
                          className="ml-2 bg-transparent border-0 cursor-pointer underline"
                          style={{ color: GOLD }}
                        >
                          Shrink photo (cheaper)
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {fileError && <p style={{ color: '#ff6b6b' }}>{fileError}</p>}
                {picked && slowLandWarning(txBytes) && (
                  <p className="text-xs m-0" style={{ color: 'var(--bw-lt-text, #FFB020)' }}>
                    {slowLandWarning(txBytes)}
                  </p>
                )}

                {picked && !isPrivate && (kindSel === 'music' || kindSel === 'video') && (
                  <div className="flex items-center gap-2">
                    {poster ? (
                      <img src={poster.url} alt="Cover" className="w-14 h-14 object-cover rounded-lg" />
                    ) : (
                      <div
                        className="w-14 h-14 rounded-lg flex items-center justify-center"
                        style={{
                          background: 'radial-gradient(circle at 30% 20%, #4a3806 0%, #1a1405 60%, #0b0c0f 100%)',
                        }}
                      >
                        {kindSel === 'music' ? (
                          <Music size={20} color={GOLD} />
                        ) : (
                          <Clapperboard size={20} color={GOLD} />
                        )}
                      </div>
                    )}
                    {kindSel === 'music' ? (
                      <>
                        <input
                          ref={coverRef}
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(e) => void pickCover(e.target.files?.[0])}
                        />
                        <button
                          type="button"
                          onClick={() => coverRef.current?.click()}
                          className="bg-transparent border rounded-xl px-3 py-2 cursor-pointer text-xs"
                          style={{ borderColor: BORDER, color: GOLD }}
                        >
                          {poster ? 'Change cover art' : 'Add cover art (or keep gold)'}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void takeFrame()}
                        className="bg-transparent border rounded-xl px-3 py-2 cursor-pointer text-xs"
                        style={{ borderColor: BORDER, color: GOLD }}
                      >
                        Use the current frame as the cover
                      </button>
                    )}
                    {poster && (
                      <button
                        type="button"
                        onClick={() => setPosterFile(null)}
                        className="bg-transparent border-0 cursor-pointer text-xs underline"
                        style={{ color: '#999' }}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                )}
                {posterNote && (
                  <p className="text-xs m-0" style={{ color: '#999' }}>
                    {posterNote}
                  </p>
                )}

                <input
                  className={input}
                  style={inputStyle}
                  placeholder="Title (required)"
                  value={title}
                  maxLength={100}
                  onChange={(e) => setTitle(e.target.value)}
                  onFocus={(e) => {
                    // The file name is only a suggestion: select it on first focus so typing replaces it.
                    if (shouldSelectTitleOnFocus(titleTouched.current, title)) e.currentTarget.select();
                    titleTouched.current = true;
                  }}
                />
                {kindSel === 'music' && (
                  <>
                    <input
                      className={input}
                      style={inputStyle}
                      placeholder="Artist"
                      value={artist}
                      maxLength={100}
                      onChange={(e) => setArtist(e.target.value)}
                    />
                    <div className="flex gap-2">
                      <input
                        className={input}
                        style={inputStyle}
                        placeholder="Album"
                        value={album}
                        maxLength={100}
                        onChange={(e) => setAlbum(e.target.value)}
                      />
                      <input
                        className={input}
                        style={{ ...inputStyle, maxWidth: 96 }}
                        placeholder="Track #"
                        inputMode="numeric"
                        value={track}
                        maxLength={3}
                        onChange={(e) => setTrack(e.target.value.replace(/\D/g, ''))}
                      />
                    </div>
                  </>
                )}
                {kindSel && !isPrivate && collKind === 'none' && (
                  <div className="flex gap-2 items-center">
                    <label className="flex items-center gap-2 text-xs flex-1" style={{ color: '#bbb' }}>
                      Editions
                      <input
                        className={input}
                        style={{ ...inputStyle, maxWidth: 88 }}
                        inputMode="numeric"
                        aria-label="Editions"
                        value={editions}
                        maxLength={4}
                        onChange={(e) => setEditions(e.target.value.replace(/\D/g, ''))}
                      />
                    </label>
                    {/* A sale price is bWalletX only: a store build mints with no price (S8). */}
                    {MARKET_ENABLED && kindSel === 'music' && (
                      <input
                        className={input}
                        style={{ ...inputStyle, maxWidth: 170 }}
                        placeholder="Original price (sats)"
                        inputMode="numeric"
                        value={price}
                        onChange={(e) => setPrice(e.target.value.replace(/\D/g, ''))}
                      />
                    )}
                  </div>
                )}
                {kindSel && !isPrivate && editionCount > 1 && (
                  <p className="text-xs m-0" style={{ color: '#999' }}>
                    {plan.mode === 'inline'
                      ? `1 of ${editionCount}: ${editionCount} copies in one transaction, each its own NFT.`
                      : `${editionCount.toLocaleString('en-GB')} numbered copies ("#1 of ${editionCount.toLocaleString('en-GB')}" and so on), each its own NFT with a small picture, plus one master copy of the full file that every copy plays.`}
                  </p>
                )}
                <textarea
                  className={input}
                  style={inputStyle}
                  placeholder="Description"
                  rows={3}
                  value={description}
                  maxLength={1000}
                  onChange={(e) => setDescription(e.target.value)}
                />
                {!isPrivate && (
                  <select
                    className={input}
                    style={{ ...inputStyle, background: PANEL }}
                    value={collKind}
                    onChange={(e) => setCollKind(e.target.value as Collection['kind'])}
                  >
                    <option value="none">No collection</option>
                    <option value="new">New collection…</option>
                    {collections.length > 0 && <option value="existing">Add to my collection…</option>}
                  </select>
                )}
                {!isPrivate && collKind === 'new' && (
                  <input
                    className={input}
                    style={inputStyle}
                    placeholder="Collection name"
                    value={newColl}
                    maxLength={100}
                    onChange={(e) => setNewColl(e.target.value)}
                  />
                )}
                {!isPrivate && collKind === 'existing' && (
                  <select
                    className={input}
                    style={{ ...inputStyle, background: PANEL }}
                    value={existingId}
                    onChange={(e) => setExistingId(e.target.value)}
                  >
                    <option value="">Choose a collection</option>
                    {collections.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                )}
                {cost && (
                  <p className="text-xs" style={{ color: '#bbb' }}>
                    Estimated network fee: {money(cost.networkSats, exchangeRate)} ({fmtBsv(cost.networkSats)})
                    {cost.txCount > 1 ? ' (2 transactions: collection + item)' : ''}
                    {cost.feeSats > 0 && <> · bWallet mint fee (1%): {money(cost.feeSats, exchangeRate)}</>} · Total ≈{' '}
                    {moneyWithSats(cost.totalSats, exchangeRate)}
                  </p>
                )}
                {formError && <p style={{ color: '#ff6b6b' }}>{formError}</p>}
                {unsure && (
                  <UnsurePart
                    unsure={unsure.part}
                    needsId
                    onSent={(t) => void looked(t)}
                    onNotSent={() => void looked(null)}
                  />
                )}
                <button
                  type="button"
                  onClick={review}
                  className="h-11 rounded-xl font-bold border-0 cursor-pointer"
                  style={{ background: `linear-gradient(135deg, #FFE27A, #E0A800)`, color: '#1a1400' }}
                >
                  {isPrivate ? 'Review private mint' : 'Review public mint'}
                </button>
              </div>
            )}

            {step === 'done' && (
              <div className="flex flex-col gap-3 text-sm">
                {isPrivate ? (
                  <p>
                    "{title.trim()}" is minted encrypted: only your wallet can open it. It is in bMint › Your vault ›
                    Encrypted, where you can reveal it later.
                  </p>
                ) : numberedDone > 0 ? (
                  <p>
                    "{title.trim()}" was inscribed publicly: one master copy of the file and{' '}
                    {numberedDone.toLocaleString('en-GB')} numbered copies (#1 to #
                    {numberedDone.toLocaleString('en-GB')}
                    ), all in your wallet. They will appear in Media shortly. The link below is the master.
                  </p>
                ) : (
                  <p>
                    "{title.trim()}" was inscribed publicly. It will appear in Media
                    {kindSel === 'music' ? ' › Music' : ''} shortly
                    {txBytes > 10 * 1024 * 1024 ? ' (Pending until it lands, which can take a few minutes)' : ''}.
                  </p>
                )}
                <a
                  href={wocTxUrl(txid)}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-1 break-all"
                  style={{ color: GOLD }}
                >
                  {txid} <ExternalLink size={12} />
                </a>
                {cardTo !== null && CardSend && (
                  <Suspense fallback={null}>
                    <CardSend txid={txid} title={title.trim()} to={cardTo} />
                  </Suspense>
                )}
                <button
                  type="button"
                  onClick={onClose}
                  className="h-11 rounded-xl font-bold border cursor-pointer bg-transparent"
                  style={{ borderColor: BORDER, color: GOLD }}
                >
                  Done
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <SendConfirmation
        show={confirming}
        theme={theme}
        lineItems={[
          {
            address: isPrivate
              ? `Mint "${title.trim()}" privately (encrypted: only your wallet can open it)`
              : runCost
                ? `Inscribe "${title.trim()}" publicly: master + ${plan.editions.toLocaleString('en-GB')} numbered copies`
                : `Inscribe "${title.trim()}" publicly`,
            amount: picked ? formatBytes(runCost ? runCost.bytes : txBytes) : '',
          },
          ...(runCost
            ? [
                {
                  address: 'Transactions',
                  amount: runProgress
                    ? `${runProgress.minted.toLocaleString('en-GB')} of ${runProgress.total.toLocaleString('en-GB')} copies minted`
                    : String(runCost.txCount),
                },
              ]
            : []),
          ...(cost
            ? [
                {
                  address: 'Network fee (est.)',
                  amount: `${money(cost.networkSats, exchangeRate)} · ${fmtBsv(cost.networkSats)}`,
                },
              ]
            : []),
          ...(cost && cost.feeSats > 0
            ? [{ address: 'bWallet mint fee (1%)', amount: `${money(cost.feeSats, exchangeRate)}` }]
            : []),
        ]}
        total={cost ? moneyWithSats(cost.totalSats, exchangeRate) : undefined}
        isProcessing={busy}
        onConfirm={(id) => void once(mint, id)}
        onCancel={() => !busy && setConfirming(false)}
      />
    </div>
  );
};

type MintTile = {
  id: string;
  icon: React.ReactNode;
  title: string;
  sub: string;
  when: () => boolean;
  media?: { accept: string; label: string };
  /** Picture / Music / Video / 3D: the media step shows that type's fields (mintKinds.ts). */
  kind?: MintKind;
  step?: Step;
  agent?: string;
  /** Opens a flow outside this sheet: 'agent-account' = Account menu › Add agent account (agents/agentCreate.ts). */
  opens?: 'agent-account';
};

/**
 * Mint › what to make (owner, 6 Oct 2026): "tokens and NFTs" doesn't sell it; show the things people actually make.
 * Media-like ones open the file mint with the right picker; contracts, strategies and apps open b with the request typed.
 */
const MINT_TILES: MintTile[] = [
  // In the store bundle not even as data (GREETING_CARDS_ENABLED inlines to false).
  ...(GREETING_CARDS_ENABLED
    ? [
        // Split (owner, 1 Nov 2026): someone making pictures all day and someone sending Granny a birthday card
        // are different jobs, so they get different doors into the same maker.
        {
          id: 'picture',
          icon: <Sparkles size={18} />,
          title: 'AI pictures',
          sub: 'Describe it, b paints it, you mint it',
          when: () => GREETING_CARDS_ENABLED,
          step: 'picture' as Step,
        },
        {
          id: 'card',
          icon: <Gift size={18} />,
          title: 'Greeting cards',
          sub: 'Birthdays, Christmas, thank-yous; send it to their $name',
          when: () => GREETING_CARDS_ENABLED,
          step: 'card' as Step,
        },
        {
          id: 'ad',
          icon: <Megaphone size={18} />,
          title: 'Order a bAd',
          sub: 'Describe your business, b makes the ad',
          when: () => GREETING_CARDS_ENABLED,
          step: 'ad' as Step,
        },
      ]
    : []),
  {
    id: 'art',
    icon: <ImageIcon size={18} />,
    title: 'Art & photos',
    sub: 'One of a kind, or a numbered collection',
    when: () => true,
    media: { accept: 'image/*', label: 'an image' },
    kind: 'picture',
  },
  {
    id: 'music',
    icon: <Music size={18} />,
    title: 'Music',
    sub: 'Tracks fans own and play in their wallet',
    when: () => true,
    media: { accept: 'audio/*', label: 'an audio file' },
    kind: 'music',
  },
  {
    id: 'video',
    icon: <Clapperboard size={18} />,
    title: 'Videos & films',
    sub: 'Clips, shorts or a whole film',
    when: () => true,
    media: { accept: 'video/*', label: 'a video' },
    kind: 'video',
  },
  {
    id: '3d',
    icon: <Box size={18} />,
    title: '3D models',
    sub: 'GLB, glTF or USDZ; spin it in the wallet',
    when: () => true,
    media: { accept: MINT_KINDS[3].accept, label: MINT_KINDS[3].hint },
    kind: '3d',
  },
  {
    id: 'books',
    icon: <BookOpen size={18} />,
    title: 'Books & PDFs',
    sub: 'Ebooks, zines, guides, reports',
    when: () => true,
    media: {
      accept: 'application/pdf,application/epub+zip,text/plain,text/markdown',
      label: 'a PDF, ebook or text file',
    },
  },
  {
    id: 'website',
    icon: <Globe size={18} />,
    title: 'A website',
    sub: 'A one-page site, on chain for good',
    when: () => true,
    media: { accept: 'text/html', label: 'an HTML page' },
  },
  // Fungible tokens (tickets, coins) are bWalletX only (FUNGIBLE_MINT_ENABLED; S8): not in a store build, not even as text.
  ...(FUNGIBLE_MINT_ENABLED
    ? [
        {
          id: 'tickets',
          icon: <Ticket size={18} />,
          title: 'Tickets & passes',
          sub: 'Entry to your chatroom, event or site',
          when: () => CHOICES.has('ticket'),
          step: 'ticket' as const,
        },
        {
          id: 'coin',
          icon: <Coins size={18} />,
          title: 'A token or memecoin',
          sub: 'Your own token, fixed supply',
          when: () => CHOICES.has('token'),
          step: 'token' as const,
        },
      ]
    : []),
  // bWalletX only (DOMAIN_MINT_ENABLED): not in a store build, not even as text.
  ...(DOMAIN_MINT_ENABLED
    ? [
        {
          id: 'domain',
          icon: <LinkIcon size={18} />,
          title: 'A domain',
          sub: 'Prove you own it, then tokenise it',
          when: () => CHOICES.has('token'),
          step: 'domain' as const,
        },
      ]
    : []),
  {
    id: 'contract',
    icon: <FileSignature size={18} />,
    title: 'Contracts',
    sub: 'Agreements both sides sign; b drafts it',
    when: () => isBWalletX(),
    agent:
      'Help me create a contract to mint. Ask me who it is between, what each side agrees to, the price and the dates.',
  },
  {
    id: 'strategy',
    icon: <LineChart size={18} />,
    title: 'Trading strategies',
    sub: 'Package a strategy others can buy; b helps',
    when: () => isBWalletX(),
    agent:
      'Help me create a strategy to mint and sell. Ask me what it should do, which tokens, the budget, when it stops and the price.',
  },
  {
    id: 'agent-account',
    icon: <Bot size={18} />,
    title: 'An agent account',
    sub: 'A wallet account your agent trades from, at machine speed',
    when: () => isBWalletX(),
    opens: 'agent-account',
  },
  {
    id: 'app',
    icon: <AppWindow size={18} />,
    title: 'An app',
    sub: 'List your bApp with its own token',
    when: () => isBWalletX(),
    agent:
      'Help me list my app as a bApp with its own token. Ask me for the app name, its website and what the token should do.',
  },
];

/** The Mint sheet's types as the current edition shows them (store gating applied), for the bMint hub. */
// eslint-disable-next-line react-refresh/only-export-components -- the hub reads the same list the sheet shows
export const mintTilesShown = () =>
  MINT_TILES.filter((t) => t.when()).map(({ id, icon, title, sub, agent }) => ({ id, icon, title, sub, agent }));
