/**
 * App-wide drops checker (contract §7), mounted by NotifyEngine only while unlocked and only behind
 * SCAMCITY_DROPS_ENABLED. Checks on open, every 10 minutes while open, on resume when the last check is 10 minutes
 * old, and on "Check drops". Shows one approval sheet at a time and a short notice for anything paid or refused.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { notifyPot } from '../pots/notifyPots';
import { DropPaySheet } from './DropPaySheet';
import { blockPickers, payFromSheet, runDrops, withDropsLock, type SheetRequest } from './engine';
import { accountEligible, CHECK_EVENT, publishCheck, useDropsDeps } from './useDrops';
import { CHECK_INTERVAL_MS } from './voucher';

const MUTED = '#98A2B3';

const DropsHost = () => {
  const deps = useDropsDeps();
  const [queue, setQueue] = useState<SheetRequest[]>([]);
  const [notice, setNotice] = useState('');
  const last = useRef(0);
  const sheetOpen = useRef(false);
  sheetOpen.current = queue.length > 0;

  const say = useCallback((msgs: string[]) => {
    if (!msgs.length) return;
    setNotice(msgs.join(' '));
    for (const m of msgs) void notifyPot('Scam City drops', m);
  }, []);

  const check = useCallback(async () => {
    if (!deps || sheetOpen.current) return;
    last.current = Date.now();
    if (!(await accountEligible(deps.account))) return publishCheck({ at: Date.now(), eligible: false, result: null });
    const result = await withDropsLock(deps.account, () => runDrops(deps));
    if (!result) return;
    publishCheck({ at: Date.now(), eligible: true, result });
    say(result.notices);
    setQueue(result.sheets);
  }, [deps, say]);

  useEffect(() => {
    if (!deps) return;
    void check();
    const timer = setInterval(() => void check(), CHECK_INTERVAL_MS);
    const resume = () => {
      if (document.visibilityState === 'visible' && Date.now() - last.current >= CHECK_INTERVAL_MS) void check();
    };
    const manual = () => void check();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener(CHECK_EVENT, manual);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener(CHECK_EVENT, manual);
    };
  }, [deps, check]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), 8000);
    return () => clearTimeout(t);
  }, [notice]);

  const head = queue[0];
  const next = () => setQueue((q) => q.slice(1));

  return (
    <>
      {head && deps && (
        <DropPaySheet
          key={head.batch.drop.dropId}
          request={head}
          live={deps.live}
          onPay={async (opts) => {
            const r = await payFromSheet(deps, head.batch, opts);
            say([r.notice]);
            next();
          }}
          onLater={(blocked) => {
            if (deps.live) blockPickers(deps.account, blocked);
            next();
          }}
        />
      )}
      {notice && (
        <div
          role="status"
          className="fixed left-4 right-4 z-[160] rounded-2xl px-4 py-3 text-sm text-white"
          style={{
            top: 'calc(env(safe-area-inset-top) + 12px)',
            background: '#17191E',
            border: `1px solid ${MUTED}44`,
          }}
          onClick={() => setNotice('')}
        >
          {notice}
        </div>
      )}
    </>
  );
};

export default DropsHost;
