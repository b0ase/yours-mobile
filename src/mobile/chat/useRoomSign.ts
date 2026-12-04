import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useServiceContext } from '../../hooks/useServiceContext';
import type { ServiceContextProps } from '../../contexts/ServiceContext';
import { currentAccountId, sendOrQueueReport } from '../agent/reportSend';
import { errorContext } from '../errors/errorReport';
import { openDappBrowser } from '../dappBrowser';
import { isNative } from '../native';
import { NATIVE_SEAL_ENABLED, NATIVE_SEAL_NEW_ENABLED } from '../storeBuild';
import { BchatClient, ChatApiError, defaultHttp, loadSession, saveSession } from './api';
import type { RoomReq } from './nativeSealSource';
import { heldSealRefFor, heldSealStateFor, type HeldSealRef } from './sealStore';
import { walletSigner } from './signer';
import { followSignWhere, reportVaultSignFailure, roomSignWhere, type VaultSignFailure } from './vaultSign';

/**
 * Room Review & sign → the bChatX vault in the wallet's frame (chat/vaultSign.ts). One place for a document's own
 * button, the room's banner and Signed › waiting, so they can't drift apart. A held seal still goes to the native
 * screen to be finished.
 */

export const SIGN_FLAGS = { nativeBuilt: NATIVE_SEAL_ENABLED, nativeNew: NATIVE_SEAL_NEW_ENABLED } as const;

type Services = Pick<ServiceContextProps, 'apiContext' | 'chromeStorageService'>;

/** Report one vault-path failure through "Report to b" (never throws, never waits). */
export const reportVaultSign = (services: Services, f: VaultSignFailure) =>
  reportVaultSignFailure(f, {
    send: (text) =>
      sendOrQueueReport(services.apiContext, currentAccountId(services.chromeStorageService), text).catch(
        () => undefined,
      ),
    ctx: errorContext(),
  });

/** A document's held state on this device (sealStore), false wherever the native screen isn't built. */
export const heldHere = (docId: string): boolean => SIGN_FLAGS.nativeBuilt && heldSealStateFor(docId) !== null;

/** The held seal among these ids of one document (the first wins), null wherever the native screen isn't built. */
export const heldRefHere = (...docIds: string[]): HeldSealRef | null =>
  SIGN_FLAGS.nativeBuilt ? heldSealRefFor(docIds) : null;

/** The wallet's silent bChatX session (as NativeSealPage's), as the room requests nativeSealSource needs. */
export const roomRequester =
  (apiContext: ServiceContextProps['apiContext']): RoomReq =>
  async (method, path, body) => {
    let s = loadSession();
    if (!s) {
      s = await new BchatClient(defaultHttp(isNative)).signIn(walletSigner(apiContext));
      saveSession(s);
    }
    const c = new BchatClient(defaultHttp(isNative), s);
    try {
      return { ok: true, status: 200, body: ((await c.request(method, path, body)) as Record<string, unknown>) ?? {} };
    } catch (e) {
      if (e instanceof ChatApiError)
        return { ok: false, status: e.status, body: (e.data as Record<string, unknown>) ?? { error: e.message } };
      throw e;
    }
  };

/**
 * `open(ticker, docId, from, hash, otherIds)`: navigate to where Review & sign for that document goes. True when it
 * went somewhere. `ticker` may be '' (a Signed row with no room). `otherIds`: the document's other ids, checked for a
 * held seal too.
 */
export const useRoomSign = () => {
  const navigate = useNavigate();
  const { apiContext, chromeStorageService } = useServiceContext();
  return useCallback(
    (ticker: string, docId: string, from: string, hash?: string | null, otherIds: string[] = []): boolean => {
      const heldRef = heldRefHere(docId, ...otherIds);
      const where = roomSignWhere({
        ticker,
        docId,
        hash,
        held: heldHere(docId) || heldRef !== null,
        heldRef,
        flags: SIGN_FLAGS,
      });
      const services = { apiContext, chromeStorageService };
      return followSignWhere(where, {
        navigate,
        noRoute: () =>
          reportVaultSign(services, { step: 'route', error: 'No signing page for this document', ticker, docId, from }),
        browse: (url) =>
          void openDappBrowser(url).catch((e) => {
            console.error('[review & sign]', e);
            reportVaultSign(services, { step: 'browser', error: e, ticker, docId, from });
          }),
      });
    },
    [navigate, apiContext, chromeStorageService],
  );
};
