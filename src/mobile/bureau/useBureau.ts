import { useCallback, useEffect, useMemo, useState } from 'react';
import type { WalletInterface } from '@bsv/sdk';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useBMail } from '../bmail/useBMail';
import { openMail } from '../bmail/client';
import { isLive, updateMail } from '../bmail/store';
import { quote, PENNY_POST_USD } from '../bmail/route';
import { fetchPeerBPhone } from '../calls/bphone';
import { usdToSats } from '../money/money';
import { mergeParts, parsePart, partKey, type AgreementPart, type MergedPart } from './agreement';
import { appSealLookup, settleAgreement, type Settled } from './sealProof';

const f = (u: string, i?: RequestInit) => fetch(u, i);
/** How many unopened letters the Bureau decrypts to find agreements (newest first). */
const SCAN_MAX = 200;
/** How long before a seal the chain gave no answer for is looked up again. */
const SEAL_AGAIN_MS = 35_000;
/** Kept for the session, so opening this page again doesn't look every seal up again. */
const seals = appSealLookup();
type Checked = { of: MergedPart[]; list: Settled[] };

const archKey = (me: string) => `bwallet.bureau.archived.${me}`;
const readArchived = (me: string): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(archKey(me)) || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

const scanKey = (me: string) => `bwallet.bureau.scan.${me}`;
const readScan = (me: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(localStorage.getItem(scanKey(me)) || '{}') as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const writeScan = (me: string, v: Record<string, unknown>) => {
  try {
    localStorage.setItem(scanKey(me), JSON.stringify(v));
  } catch {
    /* storage full or unavailable: scanned again next time */
  }
};

/**
 * bMail › Agreements data: agreements found in bMail (sent + received, quarantined mail never opened), merged per
 * agreement, signatures verified. Sending an agreement or an update is a normal bMail send with postage.
 */
export const useBureau = () => {
  const { apiContext } = useServiceContext();
  const wallet = apiContext.wallet as unknown as WalletInterface;
  const mail = useBMail();
  const { me, state, rate } = mail;

  // Look inside letters not opened yet for an agreement, without opening them in bMail (no read mark, no
  // preview): the result is kept in the Bureau's own cache, per letter id (null = not an agreement).
  const [scan, setScan] = useState<Record<string, unknown>>({});
  useEffect(() => setScan(me ? readScan(me) : {}), [me]);
  useEffect(() => {
    if (!me) return;
    const blocked = state.blocked ?? [];
    const known = readScan(me);
    const todo = state.received
      .filter((r) => !r.opened && !r.erased && isLive(r, blocked) && !(r.id in known))
      .sort((a, b) => b.at - a.at)
      .slice(0, SCAN_MAX);
    if (!todo.length) return;
    let live = true;
    void (async () => {
      for (const r of todo) {
        if (!live) return;
        const sealed = await openMail(wallet, r.env).catch(() => null);
        if (!sealed) continue;
        const next = { ...readScan(me), [r.id]: sealed.agreement ?? null };
        writeScan(me, next);
        if (live) setScan(next);
      }
    })();
    return () => {
      live = false;
    };
  }, [me, wallet, state.received, state.blocked]);

  const parts = useMemo(() => {
    const raw = [
      ...state.received.filter((r) => !r.deleted && !r.spam).map((r) => r.opened?.agreement ?? scan[r.id]),
      ...state.sent.map((s) => s.agreement),
    ];
    return mergeParts(raw.map(parsePart).filter((p): p is AgreementPart => !!p));
  }, [state.received, state.sent, scan]);

  const [archived, setArchivedIds] = useState<string[]>([]);
  useEffect(() => setArchivedIds(me ? readArchived(me) : []), [me]);
  const setArchived = useCallback(
    (part: AgreementPart, on: boolean) => {
      const key = partKey(part);
      const rest = readArchived(me).filter((x) => x !== key && (on || x !== part.doc.id));
      const next = on ? [...rest, key] : rest;
      try {
        localStorage.setItem(archKey(me), JSON.stringify(next));
      } catch {
        /* storage unavailable */
      }
      setArchivedIds(next);
    },
    [me],
  );

  // Shown at once with every seal still to check, then again once the chain has answered.
  const [settled, setSettled] = useState<Checked>({ of: [], list: [] });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      const first = await Promise.all(parts.map((p) => settleAgreement(p, async () => ({ state: 'unclear' }))));
      if (live) setSettled((cur) => (cur.of === parts ? cur : { of: parts, list: first }));
      const list = await Promise.all(parts.map((p) => settleAgreement(p, seals.lookup)));
      if (!live) return;
      setSettled({ of: parts, list });
      if (list.some((x) => x.sealState === 'unchecked' || x.sealState === 'notFound'))
        timer = setTimeout(() => setRound((n) => n + 1), SEAL_AGAIN_MS);
    })();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [parts, round]);
  const withArchive = useMemo(
    () =>
      settled.list.map((it) => ({
        ...it,
        archived: archived.includes(partKey(it.part)) || archived.includes(it.part.doc.id),
      })),
    [settled, archived],
  );

  /** Postage to each party (their bMail price, Penny post when unknown), in sats. */
  const postageFor = useCallback(
    async (key: string) => {
      const card = await fetchPeerBPhone(f, key).catch(() => null);
      const usd = card?.profile.mail?.usd ?? PENNY_POST_USD;
      return quote(usdToSats(usd, rate) ?? 0, 'standard').total;
    },
    [rate],
  );

  /** Send this agreement part to every other party by bMail (one letter each, normal postage). */
  const deliver = useCallback(
    async (part: AgreementPart, subject: string, body: string, labels: Record<string, string> = {}) => {
      for (const to of part.doc.parties.filter((p) => p !== me)) {
        await mail.send({
          to,
          toLabel: labels[to] ?? to.slice(0, 10),
          sealed: { subject, body, agreement: part },
          sats: await postageFor(to),
          replyPaidSats: 0,
        });
      }
      // A copy for me even with no other party (a note to self is still a record I keep).
      if (part.doc.parties.every((p) => p === me)) {
        updateMail(me, (s) => ({
          ...s,
          sent: [
            {
              id: part.doc.id + Date.now().toString(16),
              to: me,
              toLabel: 'me',
              at: Date.now(),
              subject,
              body,
              sats: 0,
              replyPaidSats: 0,
              agreement: part,
            },
            ...s.sent,
          ],
        }));
      }
    },
    [me, mail, postageFor],
  );

  /** Postage I paid per agreement (every letter that carried it), and the names I sent them to. */
  const { postagePaid, labels } = useMemo(() => {
    const paid: Record<string, number> = {};
    const names: Record<string, string> = {};
    for (const s of state.sent) {
      const p = parsePart(s.agreement);
      if (!p) continue;
      const key = partKey(p);
      paid[key] = (paid[key] ?? 0) + (s.sats || 0);
      if (s.to !== me && s.toLabel && !/^0[23][0-9a-f]{8}$/i.test(s.toLabel)) names[s.to] = s.toLabel;
    }
    return { postagePaid: paid, labels: names };
  }, [state.sent, me]);

  return {
    me,
    wallet,
    postagePaid,
    labels,
    items: withArchive,
    setArchived,
    deliver,
    sealSent: seals.made,
    postageFor,
    rate,
    refresh: mail.refresh,
    loading: mail.loading,
    error: mail.error,
  };
};
