/**
 * "Create wallet": makes room, makes the words and stores the account, in that order. Which passkey opens it is noted as
 * pending just before, and becomes this browser's record only once the account is stored (seedBackup.ts). 'here': somebody has a wallet here, nothing was touched, and its own passkey is still the one
 * this browser asks for.
 */
import { WalletHereError } from '../../services/accountErrors';
import type { ChromeStorageService } from '../../services/ChromeStorage.service';
import type { KeysService } from '../../services/Keys.service';
import { noteWhatOpensIt, pendWhatOpensIt } from '../../mobile/passkey/seedBackup';
import { setPasskeySession } from '../../mobile/passkey/session';
import type { NewPasskey } from '../../mobile/passkey/makePasskey';
import { makeRoom, type JustMade } from './discardJustMade';

type Keys = Awaited<ReturnType<KeysService['generateSeedAndStoreEncrypted']>>;

export const storeNewWallet = async (o: {
  cs: ChromeStorageService;
  keys: Pick<KeysService, 'generateSeedAndStoreEncrypted'>;
  password: string;
  made: JustMade | null;
  kept: boolean;
  /** The passkey the password comes from, or null when the person typed it. */
  passkey: NewPasskey | null;
  /** There is room now, and nothing of an earlier press is left. */
  onRoom?: (replaced: boolean) => void;
}): Promise<'here' | { replaced: boolean; keys: Keys }> => {
  let stored = false;
  try {
    const room = await makeRoom(o.cs, o.made, o.kept);
    if (room === 'here') return 'here';
    o.onRoom?.(room === 'replaced');
    const keys = await o.keys.generateSeedAndStoreEncrypted(
      o.password,
      true,
      undefined,
      null,
      null,
      null,
      undefined,
      (next) => pendWhatOpensIt(o.passkey, next),
    );
    stored = true;
    noteWhatOpensIt(o.passkey);
    return { replaced: room === 'replaced', keys };
  } catch (e) {
    if (e instanceof WalletHereError) return 'here';
    throw e;
  } finally {
    // That passkey locks nothing, so it must not seal anybody's words either.
    if (!stored) setPasskeySession(null);
  }
};
