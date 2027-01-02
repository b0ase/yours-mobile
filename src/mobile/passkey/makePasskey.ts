/**
 * A new passkey that will lock a new wallet. Asked first: is there room for one? Nothing about it is kept here: which
 * passkey opens this browser's wallet is written down only once a wallet is stored with it (storeNewWallet.ts). Until
 * then the passkey that was there before, if any, stays the one that is asked for.
 */
import { createPasskeyWithPrf } from './prf';
import { keystorePasswordFromPrf, passkeyName } from './seedBackup';
import { setPasskeySession } from './session';

export type NewPasskey = { rpId: string; credentialId: string; name: string };

export const makePasskey = async (o: {
  /** False: a wallet is here, so no passkey is made and nobody is asked for a fingerprint. */
  room: () => Promise<boolean>;
  rpId: string;
  create?: typeof createPasskeyWithPrf;
}): Promise<{ password: string; passkey: NewPasskey } | 'here'> => {
  if (!(await o.room())) return 'here';
  const name = passkeyName();
  const { credentialId, prf } = await (o.create ?? createPasskeyWithPrf)(o.rpId, name);
  const password = await keystorePasswordFromPrf(prf);
  // In memory only, so the new words are sealed without a second prompt (session.ts).
  setPasskeySession({ rpId: o.rpId, credentialId, prf: prf.slice() });
  return { password, passkey: { rpId: o.rpId, credentialId, name } };
};
