/**
 * The Accept sheet's sign-in for a social name (nameSocial.ts): which account to sign in as, the existing
 * Continue with X / Google / GitHub sign-in, and the proof to send with the accept once it is for exactly that name.
 * The sign-in may leave the app (web: this tab; Android: the browser); the offer is still waiting when the wallet
 * comes back, the sheet opens again, and the proof is here.
 */
import { useEffect, useState } from 'react';
import { clearSocial, onSocialChange, socialError, socialProof, startSocial } from '../social/socialLogin';
import { nameSignIn, proofForName } from './nameSocial';

export const useNameSignIn = (alias: string, owner: string) => {
  const need = nameSignIn(alias);
  const [proof, setProof] = useState(() => (owner ? socialProof(owner) : null));
  const [error, setError] = useState('');
  useEffect(() => {
    if (!owner) return;
    setProof(socialProof(owner));
    return onSocialChange(() => {
      setProof(socialProof(owner));
      setError(socialError());
    });
  }, [owner]);
  const social = need ? proofForName(alias, proof) : null;
  const wrong = !!(need && proof && !social && proof.profile.provider === need.provider);
  return {
    /** null: a plain name, Accept as usual. */
    need,
    /** The proof to send with the accept (only when it is for exactly this name). */
    social: social ?? undefined,
    ready: !need || !!social,
    /** Signed in, but as another account of the same kind. */
    error: error || (wrong && need ? `That sign-in isn't ${need.account}. Sign in as ${need.account}.` : ''),
    signIn: async () => {
      if (!need || !owner) return;
      setError('');
      await startSocial(need.provider, owner, 'name');
      setError(socialError());
    },
    /** After a good accept: the sign-in was used for this name, so it isn't left for anything else. */
    done: () => {
      if (social && proof?.purpose === 'name') clearSocial();
    },
  };
};
