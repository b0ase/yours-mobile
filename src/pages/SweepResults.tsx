import { motion } from 'framer-motion';
import { AlertTriangle, Check, CheckCircle, ExternalLink, Shield, X } from 'lucide-react';
import { Button } from '../components/Button';
import { unreadLine } from '../sweep/scanner';
import type { AddressScanStatus, SweepTxResult } from '../sweep/types';
import type { Theme } from '../theme.types';

const EXPLORER_BASE = 'https://bananablocks.com/tx/';

const fadeUp = {
  hidden: { opacity: 0, y: 16 },
  show: { opacity: 1, y: 0 },
};
const staggerContainer = {
  hidden: {},
  show: { transition: { staggerChildren: 0.07 } },
};

/** The old-key sweep's last page. Complete only when everything went through and every old address was read in full. */
export const SweepResults = ({
  theme,
  results,
  unread,
  onDone,
  onScanAgain,
}: {
  theme: Theme;
  results: SweepTxResult[];
  unread: AddressScanStatus[];
  onDone: () => void;
  onScanAgain: () => void;
}) => {
  const accent = theme.color.component.primaryButtonLeftGradient;
  const contrast = theme.color.global.contrast;
  const gray = '#98A2B3';
  const errorColor = '#F87171';
  const successes = results.filter((r) => r.txid);
  const failures = results.filter((r) => r.error && !r.txid);
  const allGood = failures.length === 0 && unread.length === 0;
  return (
    <motion.div
      className="flex flex-col items-center w-full"
      variants={staggerContainer}
      initial="hidden"
      animate="show"
    >
      {/* Result icon */}
      <motion.div
        variants={fadeUp}
        className="mb-5"
        animate={allGood ? { scale: [0.8, 1.1, 1] } : {}}
        transition={{ duration: 0.5, delay: 0.1 }}
      >
        <div
          className="w-16 h-16 rounded-2xl flex items-center justify-center"
          style={{
            background: allGood ? `color-mix(in srgb, ${accent} 8%, transparent)` : `${errorColor}15`,
            border: `1px solid ${allGood ? accent : errorColor}30`,
          }}
        >
          {allGood ? (
            <CheckCircle size={28} style={{ color: accent }} />
          ) : (
            <AlertTriangle size={28} style={{ color: errorColor }} />
          )}
        </div>
      </motion.div>

      <motion.h1 variants={fadeUp} className="text-2xl font-bold mb-2 text-center" style={{ color: contrast }}>
        {allGood ? 'Migration Complete' : 'Partially complete'}
      </motion.h1>
      <motion.p variants={fadeUp} className="text-sm text-center mb-5" style={{ color: gray }}>
        {successes.length} swept{failures.length > 0 ? `, ${failures.length} failed` : allGood ? ' successfully' : ''}
      </motion.p>
      {unread.length > 0 && (
        <motion.div variants={fadeUp} className="w-full mb-4 text-center">
          <p className="text-sm mb-2 break-words" style={{ color: errorColor }}>
            {unreadLine(unread)}
          </p>
          <Button theme={theme} type="secondary-outline" label="Scan again" onClick={onScanAgain} />
        </motion.div>
      )}

      {/* Result cards */}
      <motion.div
        variants={staggerContainer}
        className="w-full flex flex-col gap-2 overflow-y-auto mb-4"
        style={{ maxHeight: '18rem' }}
      >
        {results.map((r, i) => {
          const ok = !!r.txid;
          return (
            <motion.div
              key={i}
              variants={fadeUp}
              className="flex items-start gap-3 rounded-2xl px-4 py-3"
              style={{
                background: ok ? `color-mix(in srgb, ${accent} 3%, transparent)` : `${errorColor}08`,
                borderLeft: `3px solid ${ok ? accent : errorColor}`,
              }}
            >
              <div
                className="w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 mt-0.5"
                style={{ background: ok ? `color-mix(in srgb, ${accent} 13%, transparent)` : `${errorColor}20` }}
              >
                {ok ? <Check size={12} style={{ color: accent }} /> : <X size={12} style={{ color: errorColor }} />}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium" style={{ color: contrast }}>
                  {r.label}
                </p>
                {r.txid && (
                  <a
                    href={`${EXPLORER_BASE}${r.txid}`}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center gap-1 mt-0.5 hover:underline"
                    style={{ color: accent }}
                  >
                    <span className="text-xs font-mono">{r.txid.slice(0, 16)}...</span>
                    <ExternalLink size={10} />
                  </a>
                )}
                {r.error && !r.txid && (
                  <p className="text-xs mt-0.5" style={{ color: errorColor }}>
                    {r.error}
                  </p>
                )}
              </div>
            </motion.div>
          );
        })}

        {/* Preserved-keys notice */}
        <div
          className="rounded-2xl p-3 flex gap-2 items-start"
          style={{
            background: `color-mix(in srgb, ${accent} 3%, transparent)`,
            borderLeft: `3px solid color-mix(in srgb, ${accent} 25%, transparent)`,
          }}
        >
          <Shield size={13} style={{ color: accent, marginTop: 2, flexShrink: 0 }} />
          <p className="text-xs leading-relaxed" style={{ color: `color-mix(in srgb, ${contrast} 67%, transparent)` }}>
            Your legacy keys are preserved. Return anytime via <strong>Tools → Migrate Legacy Assets</strong>.
          </p>
        </div>
      </motion.div>

      <motion.div variants={fadeUp} className="w-full">
        <Button theme={theme} type="primary" label="Done" onClick={onDone} />
      </motion.div>
    </motion.div>
  );
};
