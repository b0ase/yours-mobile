/**
 * Which token listings on screen have a seller who chose "Let buyers message me" (sell/sellerNote.ts), and that
 * seller's $name: the note must verify, the key must have a name on our name server, and it must not be this wallet.
 */
import { useEffect, useMemo, useState } from 'react';
import { useServiceContext } from '../../hooks/useServiceContext';
import { handleFromLabel } from '../chat/contacts';
import { lookupPaymailState } from '../names/paymail';
import { listingSeller } from './sellerNote';

/** How many listings (cheapest first) a page checks for a seller note. */
const SELLER_CHECK_LIMIT = 20;

const names = new Map<string, Promise<string | null>>();

/** The $name (handle, no "$") registered for an identity key, or null. Remembered per session; "couldn't tell" isn't. */
const handleForKey = (key: string): Promise<string | null> => {
  let p = names.get(key);
  if (!p) {
    p = lookupPaymailState(fetch, key).then((r) => {
      if (r.state === 'unknown') names.delete(key);
      return r.state === 'name' ? handleFromLabel(r.paymail) : null;
    });
    names.set(key, p);
  }
  return p;
};

/** Listing outpoint → the seller's $name, for listings whose seller chose to be messaged. */
export const useListingSellers = (tokenId: string, outpoints: readonly string[], on: boolean) => {
  const { apiContext } = useServiceContext();
  const [sellers, setSellers] = useState<Record<string, string>>({});
  const key = useMemo(() => outpoints.slice(0, SELLER_CHECK_LIMIT).join(','), [outpoints]);
  useEffect(() => {
    if (!on || !key) return;
    let live = true;
    void (async () => {
      const me = await apiContext.wallet
        .getPublicKey({ identityKey: true })
        .then((r) => r.publicKey.toLowerCase())
        .catch(() => '');
      const queue = key.split(',');
      const worker = async () => {
        for (let op = queue.shift(); op && live; op = queue.shift()) {
          const seller = await listingSeller(op, tokenId);
          if (!seller || seller === me) continue;
          const handle = await handleForKey(seller);
          if (live && handle) setSellers((s) => (s[op] === handle ? s : { ...s, [op]: handle }));
        }
      };
      await Promise.all([worker(), worker(), worker()]);
    })();
    return () => {
      live = false;
    };
  }, [on, key, tokenId, apiContext]);
  return sellers;
};
