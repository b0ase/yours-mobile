import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { ChevronDown, Globe, Shield, X } from 'lucide-react';
import { PageLoader } from '../components/PageLoader';
import { Show } from '../components/Show';
import { SpeedBump } from '../components/SpeedBump';
import { useTheme } from '../hooks/useTheme';
import { useSnackbar } from '../hooks/useSnackbar';
import { ALLOWANCES_ENABLED } from '../services/allowanceFlag';
import type { Envelope } from '../services/envelopes';
import { ENVELOPES_ENABLED } from '../mobile/storeBuild';
import {
  BLOCK_SITE_BASKET,
  CALL_SESSION_BASKET,
  COLLECTIBLES_READ_BASKET,
  COLLECTIBLE_PROOF_BASKET,
  CONTACTS_READ_BASKET,
  MAIL_READ_BASKET,
} from '../services/reservedBaskets';
import { applyStoppedSites, siteSubsLine } from '../mobile/pots/stopSiteSubs';
import { forgetAllVouchers, isBvoucherx } from '../mobile/vouchers/api';
import { BALANCE_READ_BASKET } from '../services/balanceSummary';
import type { LeftUnticked } from '../services/leftUnticked';

/** Permission token as returned by WPM — passed through as-is from background */
interface PermissionToken {
  txid: string;
  outputIndex: number;
  originator: string;
  rawOriginator?: string;
  type: 'protocol' | 'basket' | 'spending' | 'certificate';
  protocol?: string;
  securityLevel?: number;
  counterparty?: string;
  basketName?: string;
  authorizedAmount?: number;
  certType?: string;
  certFields?: string[];
  verifier?: string;
  expiry?: number;
  privileged?: boolean;
  [key: string]: unknown;
}

interface OriginatorGroup {
  originator: string;
  permissions: PermissionToken[];
}

/** A domain with its BRC-100 permission grants. */
interface DomainEntry {
  /** Display key (also used as originator for BRC-100 calls) */
  domain: string;
  /** BRC-100 permission tokens for this originator */
  permissions: PermissionToken[];
}

const extractDomain = (originator: string): string => {
  try {
    if (originator === chrome.runtime.id) {
      return 'This wallet (internal)';
    }
    const url = new URL(originator.includes('://') ? originator : `https://${originator}`);
    return url.host;
  } catch {
    return originator;
  }
};

const tokenKey = (token: PermissionToken): string => `${token.txid}.${token.outputIndex}`;

const typeLabel = (type: PermissionToken['type']): string => {
  switch (type) {
    case 'protocol':
      return 'Protocol';
    case 'basket':
      return 'Data Access';
    case 'spending':
      return 'Spending';
    case 'certificate':
      return 'Certificate';
    default:
      return type;
  }
};

const typeColor = (type: PermissionToken['type']): string => {
  switch (type) {
    case 'protocol':
      return '#5b7fdb';
    case 'basket':
      return '#d4873f';
    case 'spending':
      return '#4db866';
    case 'certificate':
      return '#a855c9';
    default:
      return '#888';
  }
};

/** The badge on a permission row. A "Block this site" record is not access: it reads Blocked, in red. */
// eslint-disable-next-line react-refresh/only-export-components
export const permissionBadge = (
  perm: Pick<PermissionToken, 'type' | 'basketName'>,
): { label: string; color: string } =>
  perm.type === 'basket' && perm.basketName === BLOCK_SITE_BASKET
    ? { label: 'Blocked', color: '#d9463e' }
    : { label: typeLabel(perm.type), color: typeColor(perm.type) };

const friendlyProtocolName = (name?: string): string => {
  if (!name) return 'Unknown protocol';
  const map: Record<string, string> = {
    '1sat-ordinals': 'Ordinals (key derivation)',
    'message signing': 'Message signing',
    'test encryption': 'Encryption',
    PERM_TOKEN_ENCRYPTION_PROTOCOL: 'Permission token encryption',
  };
  return map[name] ?? name;
};

const friendlyBasketName = (name?: string): string => {
  if (!name) return 'Unknown data';
  const map: Record<string, string> = {
    default: 'Payment UTXOs',
    ordinals: 'Ordinals',
    bsv21: 'BSV-21 Tokens',
    locks: 'Locked BSV',
    'admin protocol-permission': 'Protocol permissions (admin)',
    'admin basket-access': 'Basket access (admin)',
    'admin spending-authorization': 'Spending authorizations (admin)',
    'admin certificate-access': 'Certificate access (admin)',
    'bwalletx.trust-site': 'Sign-in and signing without asking',
    [BALANCE_READ_BASKET]: 'Your balance (read-only)',
    [COLLECTIBLES_READ_BASKET]: 'Your collectibles (read-only)',
    [COLLECTIBLE_PROOF_BASKET]: 'Proving a collectible is yours',
    [MAIL_READ_BASKET]: 'Your mail (read-only)',
    [CONTACTS_READ_BASKET]: 'Your contacts (read-only)',
    [CALL_SESSION_BASKET]: 'Making and answering calls as you',
    [BLOCK_SITE_BASKET]: 'Every request from this site is refused. Revoke All Access to unblock it.',
  };
  return map[name] ?? name;
};

const formatSatoshis = (sats: number): string => {
  if (sats >= 100_000_000) return `${(sats / 100_000_000).toFixed(8)} BSV`;
  return `${sats.toLocaleString()} sats`;
};

// eslint-disable-next-line react-refresh/only-export-components
export const formatPermissionDetail = (perm: PermissionToken, spent?: number): string => {
  switch (perm.type) {
    case 'protocol': {
      const name = friendlyProtocolName(perm.protocol);
      const level = perm.securityLevel != null ? ` · Level ${perm.securityLevel}` : '';
      return `${name}${level}`;
    }
    case 'basket':
      if (
        perm.basketName === 'bwalletx.trust-site' ||
        perm.basketName === BLOCK_SITE_BASKET ||
        perm.basketName === BALANCE_READ_BASKET ||
        perm.basketName === COLLECTIBLES_READ_BASKET ||
        perm.basketName === COLLECTIBLE_PROOF_BASKET ||
        perm.basketName === MAIL_READ_BASKET ||
        perm.basketName === CONTACTS_READ_BASKET ||
        perm.basketName === CALL_SESSION_BASKET
      )
        return friendlyBasketName(perm.basketName);
      return `Can access: ${friendlyBasketName(perm.basketName)}`;
    case 'spending': {
      // Envelopes by default: an old stored allowance grants nothing (services/allowanceFlag.ts).
      if (!ALLOWANCES_ENABLED)
        return ENVELOPES_ENABLED
          ? 'Old monthly allowance: no longer used. Payments ask, or come from the envelope'
          : 'Old monthly allowance: no longer used. Payments ask';
      const limit =
        perm.authorizedAmount != null ? `Up to ${formatSatoshis(perm.authorizedAmount)}` : 'Unlimited spending';
      if (spent != null) {
        const remaining = perm.authorizedAmount != null ? Math.max(0, perm.authorizedAmount - spent) : null;
        const remainingText = remaining != null ? ` · ${formatSatoshis(remaining)} remaining` : '';
        return `${limit} · ${formatSatoshis(spent)} spent this month${remainingText}`;
      }
      return limit;
    }
    case 'certificate': {
      const fields = perm.certFields?.length ? ` (${perm.certFields.join(', ')})` : '';
      return `Certificate access${fields}`;
    }
    default:
      return perm.type;
  }
};

export interface PermissionsManagerProps {
  onBack: () => void;
}

// onBack is consumed by the parent (Settings) header — kept for API stability
export const PermissionsManager = ({ onBack: _onBack }: PermissionsManagerProps) => {
  const { theme } = useTheme();
  const { addSnackbar } = useSnackbar();

  const [groups, setGroups] = useState<OriginatorGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedDomain, setExpandedDomain] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<Set<string>>(new Set());
  const [spentAmounts, setSpentAmounts] = useState<Map<string, number>>(new Map());
  const [showSpeedBump, setShowSpeedBump] = useState(false);
  const [revokeAllTarget, setRevokeAllTarget] = useState<string | null>(null);
  const [fullyRevokingDomain, setFullyRevokingDomain] = useState<string | null>(null);

  const contrast = theme.color.global.contrast;
  const gray = theme.color.global.gray;

  const loadData = useCallback(async () => {
    try {
      // Permissions from service worker
      const response = await chrome.runtime.sendMessage({ action: 'PERMISSIONS_LIST_ALL' });
      if (response.success) {
        setGroups(response.data?.groups ?? []);
      } else {
        addSnackbar(response.error || 'Failed to load permissions', 'error');
      }
    } catch (error) {
      addSnackbar('Failed to load: ' + (error instanceof Error ? error.message : String(error)), 'error');
    } finally {
      setLoading(false);
    }
  }, [addSnackbar]);

  useEffect(() => {
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Each site's envelope (services/envelopes.ts), with Coin return inside its card. bWalletX only (storeBuild.ts).
  const [envelopes, setEnvelopes] = useState<{ list: Envelope[]; usdPerBsv?: number }>({ list: [] });
  const loadEnvelopes = useCallback(async () => {
    if (!ENVELOPES_ENABLED) return;
    const r = await chrome.runtime.sendMessage({ action: 'ENVELOPES_LIST' }).catch(() => null);
    if (r?.success) setEnvelopes({ list: r.data?.envelopes ?? [], usdPerBsv: r.data?.usdPerBsv });
  }, []);
  useEffect(() => {
    void loadEnvelopes();
  }, [loadEnvelopes]);
  const envelopeFor = (domain: string) =>
    envelopes.list.find((e) => e.originator === domain || e.originator === extractDomain(domain));
  const coinReturn = async (originator: string) => {
    if (!ENVELOPES_ENABLED) return;
    const r = await chrome.runtime.sendMessage({ action: 'ENVELOPE_COIN_RETURN', originator }).catch(() => null);
    if (r?.success) addSnackbar('Envelope closed. What was left stays in your wallet', 'success');
    else addSnackbar(r?.error || 'Could not close the envelope', 'error');
    await loadEnvelopes();
  };

  // What was left unticked on a sheet (services/leftUnticked.ts): shown, and each can be asked for again.
  const [left, setLeft] = useState<{ site: string; items: LeftUnticked[] }[]>([]);
  const loadLeft = useCallback(async () => {
    const r = await chrome.runtime.sendMessage({ action: 'PERMISSIONS_LEFT_LIST' }).catch(() => null);
    if (r?.success && Array.isArray(r.data)) setLeft(r.data);
  }, []);
  useEffect(() => {
    void loadLeft();
  }, [loadLeft]);
  const askAgain = async (site: string, key: string) => {
    const r = await chrome.runtime
      .sendMessage({ action: 'PERMISSIONS_LEFT_FORGET', originator: site, key })
      .catch(() => null);
    if (r?.success) addSnackbar(`${site} can ask you again`, 'success');
    else addSnackbar(r?.error || 'Could not change this. Try again', 'error');
    await loadLeft();
  };

  // One entry per originator that holds permission grants.
  const entries: DomainEntry[] = useMemo(
    () =>
      groups
        .map((group) => ({ domain: group.originator, permissions: group.permissions }))
        .sort((a, b) => a.domain.localeCompare(b.domain)),
    [groups],
  );

  const handleToggleExpand = async (domain: string) => {
    if (expandedDomain === domain) {
      setExpandedDomain(null);
      return;
    }
    setExpandedDomain(domain);

    // Fetch spent amounts for any spending tokens under this domain
    const entry = entries.find((e) => e.domain === domain);
    if (!entry) return;
    const spendingTokens = entry.permissions.filter((p) => p.type === 'spending');
    for (const token of spendingTokens) {
      const key = tokenKey(token);
      if (spentAmounts.has(key)) continue;
      try {
        const response = await chrome.runtime.sendMessage({
          action: 'PERMISSIONS_QUERY_SPENT',
          token,
        });
        if (response.success && response.data?.satoshisSpent != null) {
          setSpentAmounts((prev) => new Map(prev).set(key, response.data.satoshisSpent));
        }
      } catch {
        // ignore query failures
      }
    }
  };

  const handleRevokeOne = async (token: PermissionToken) => {
    const key = tokenKey(token);
    setRevoking((prev) => new Set(prev).add(key));
    try {
      const response = await chrome.runtime.sendMessage({
        action: 'PERMISSIONS_REVOKE_ONE',
        token,
      });
      if (response.success) {
        setGroups((prev) =>
          prev.map((g) =>
            g.originator === token.originator
              ? { ...g, permissions: g.permissions.filter((p) => tokenKey(p) !== key) }
              : g,
          ),
        );
        addSnackbar('Permission revoked', 'success');
      } else {
        addSnackbar(response.error || 'Revoke failed', 'error');
      }
    } catch (error) {
      addSnackbar('Revoke failed: ' + (error instanceof Error ? error.message : String(error)), 'error');
    } finally {
      setRevoking((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const promptRevokeAll = (domain: string) => {
    setRevokeAllTarget(domain);
    setShowSpeedBump(true);
  };

  const confirmRevokeAll = async () => {
    const domain = revokeAllTarget;
    setShowSpeedBump(false);
    setRevokeAllTarget(null);
    if (!domain) return;

    // Same as Connections: revoking bVoucherX forgets the Vouchers card's choice and cached list first.
    if (isBvoucherx(domain)) forgetAllVouchers();
    setFullyRevokingDomain(domain);
    try {
      const response = await chrome.runtime.sendMessage({
        action: 'PERMISSIONS_REVOKE_ALL',
        originator: domain,
      });
      await applyStoppedSites(chrome.storage.local).catch(() => undefined); // now, not at the next payment run
      if (response.success) {
        setGroups((prev) => prev.filter((g) => g.originator !== domain));
        // Revoking everything also closes its envelope.
        const env = envelopeFor(domain);
        if (env) await coinReturn(env.originator);
      } else {
        addSnackbar(response.error || 'Revoke failed', 'error');
        // Partly revoked (the background ran every step and reports the ones that failed): reload, so the list shows
        // what is left rather than what was there before.
        if (typeof response.data?.revokedCount === 'number') {
          await loadData();
          await loadEnvelopes();
        }
        return;
      }

      await loadLeft(); // Revoke all forgets those too
      if (expandedDomain === domain) setExpandedDomain(null);
      addSnackbar(`Revoked access for ${extractDomain(domain)}`, 'success');
    } catch (error) {
      addSnackbar('Revoke failed: ' + (error instanceof Error ? error.message : String(error)), 'error');
    } finally {
      setFullyRevokingDomain(null);
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center w-full py-2">
        <PageLoader theme={theme} message="Loading permissions..." />
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center w-full py-2 px-3 pb-20">
      <SpeedBump
        theme={theme}
        message={`Revoke all access for ${revokeAllTarget ? extractDomain(revokeAllTarget) : 'this app'}? This revokes every permission granted to this app.${revokeAllTarget ? siteSubsLine(revokeAllTarget) : ''}`}
        showSpeedBump={showSpeedBump}
        onCancel={() => {
          setShowSpeedBump(false);
          setRevokeAllTarget(null);
        }}
        onConfirm={confirmRevokeAll}
      />

      {/* Empty state */}
      <Show when={entries.length === 0 && left.length === 0}>
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="flex flex-col items-center justify-center py-12 gap-3 w-full"
        >
          <div
            className="w-12 h-12 rounded-2xl flex items-center justify-center"
            style={{ backgroundColor: 'rgba(161,255,139,0.1)' }}
          >
            <Shield size={22} color="#A1FF8B" />
          </div>
          <p className="text-sm" style={{ color: gray }}>
            No apps connected
          </p>
        </motion.div>
      </Show>

      {/* Unified domain cards */}
      <div className="w-full flex flex-col gap-2">
        {entries.map((entry) => {
          const isExpanded = expandedDomain === entry.domain;
          const permissionCount = entry.permissions.length;
          const displayDomain = extractDomain(entry.domain);
          const isFullyRevoking = fullyRevokingDomain === entry.domain;

          return (
            <div
              key={entry.domain}
              className="rounded-xl overflow-hidden"
              style={{ border: `1px solid ${gray}15`, backgroundColor: '#17191E' }}
            >
              {/* Header row */}
              <motion.button
                whileTap={{ scale: 0.99 }}
                onClick={() => handleToggleExpand(entry.domain)}
                className="flex items-center justify-between w-full px-3 py-2.5 cursor-pointer border-0 outline-none text-left bg-transparent"
              >
                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                  <div
                    className="w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0"
                    style={{ backgroundColor: 'rgba(161,255,139,0.1)' }}
                  >
                    <Globe size={14} color="#A1FF8B" />
                  </div>

                  <div className="flex flex-col min-w-0 flex-1">
                    <span className="text-sm font-semibold truncate" style={{ color: contrast }}>
                      {displayDomain}
                    </span>
                    <div className="flex items-center gap-1.5 mt-0.5">
                      {permissionCount > 0 && (
                        <span className="text-[10px]" style={{ color: gray }}>
                          {permissionCount} permission{permissionCount === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <motion.div animate={{ rotate: isExpanded ? 180 : 0 }} transition={{ duration: 0.2 }}>
                  <ChevronDown size={14} color={gray} />
                </motion.div>
              </motion.button>

              {/* Expanded content */}
              <AnimatePresence>
                {isExpanded && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.2, ease: 'easeInOut' }}
                    className="overflow-hidden"
                  >
                    {/* Individual permission rows */}
                    {entry.permissions.map((perm) => {
                      const key = tokenKey(perm);
                      return (
                        <div
                          key={key}
                          className="flex items-start gap-2 px-3 py-2"
                          style={{ borderTop: `1px solid ${gray}12` }}
                        >
                          <span
                            className="inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold text-white shrink-0 mt-0.5"
                            style={{ backgroundColor: permissionBadge(perm).color }}
                          >
                            {permissionBadge(perm).label}
                          </span>
                          <span
                            className="text-xs flex-1 leading-snug break-words"
                            style={{ color: contrast, minWidth: 0 }}
                          >
                            {formatPermissionDetail(perm, spentAmounts.get(key))}
                          </span>
                          <button
                            onClick={() => handleRevokeOne(perm)}
                            disabled={revoking.has(key)}
                            className="shrink-0 p-1 rounded-md cursor-pointer border-0 bg-transparent disabled:opacity-40 disabled:cursor-not-allowed hover:bg-red-500/10 transition-colors"
                          >
                            <X size={14} color="#ef4444" />
                          </button>
                        </div>
                      );
                    })}

                    {/* No permissions hint */}
                    {entry.permissions.length === 0 && (
                      <div
                        className="px-3 py-2.5 text-[11px]"
                        style={{ borderTop: `1px solid ${gray}12`, color: gray }}
                      >
                        No granular permissions granted yet.
                      </div>
                    )}

                    {ENVELOPES_ENABLED &&
                      (() => {
                        const env = envelopeFor(entry.domain);
                        if (!env) return null;
                        const left = envelopes.usdPerBsv
                          ? `$${((env.balanceSats / 1e8) * envelopes.usdPerBsv).toFixed(2)}`
                          : formatSatoshis(env.balanceSats);
                        return (
                          <div
                            className="flex items-center gap-2 px-3 py-2.5"
                            style={{ borderTop: `1px solid ${gray}12` }}
                            data-testid="permissions-envelope"
                          >
                            <span className="text-[11px] flex-1" style={{ color: contrast }}>
                              Envelope: {left} left
                            </span>
                            <button
                              onClick={() => void coinReturn(env.originator)}
                              className="shrink-0 px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer bg-transparent"
                              style={{ color: contrast, borderColor: `${gray}40` }}
                            >
                              Coin return
                            </button>
                          </div>
                        );
                      })()}

                    {/* Revoke All — nested inside the dropdown */}
                    <div className="px-3 py-2.5" style={{ borderTop: `1px solid ${gray}12` }}>
                      <button
                        onClick={() => promptRevokeAll(entry.domain)}
                        disabled={isFullyRevoking}
                        className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        style={{
                          background: 'rgba(239,68,68,0.08)',
                          color: '#ef4444',
                          borderColor: 'rgba(239,68,68,0.3)',
                        }}
                      >
                        <X size={12} />
                        {isFullyRevoking ? 'Revoking...' : 'Revoke All Access'}
                      </button>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          );
        })}
      </div>

      {left.length > 0 && (
        <section className="w-full mt-5" data-testid="left-unticked">
          <h2 className="text-sm font-bold m-0" style={{ color: contrast }}>
            Left unticked
          </h2>
          <p className="text-xs mt-1 mb-2" style={{ color: gray }}>
            These sites can&apos;t do this. They ask again only after you tap something on the site.
          </p>
          <div className="flex flex-col gap-2">
            {left.map(({ site, items }) => (
              <div
                key={site}
                className="rounded-xl px-3 py-1"
                style={{ border: `1px solid ${gray}15`, backgroundColor: '#17191E' }}
              >
                <p className="text-xs font-semibold m-0 pt-2 break-all" style={{ color: contrast }}>
                  {site}
                </p>
                {items.map((e) => (
                  <div key={e.key} className="flex items-center gap-3" style={{ minHeight: 48 }}>
                    <span className="text-xs flex-1 min-w-0 break-words" style={{ color: gray }}>
                      {e.text}
                    </span>
                    <button
                      onClick={() => void askAgain(site, e.key)}
                      className="shrink-0 px-3 rounded-lg text-xs font-semibold border cursor-pointer bg-transparent"
                      style={{ color: contrast, borderColor: `${gray}40`, minHeight: 44 }}
                    >
                      Let it ask again
                    </button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
