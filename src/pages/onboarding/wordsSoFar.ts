/**
 * After Back, on the first step of Create wallet: what has become of the 12 words already shown? Once a sealed copy or a
 * backup of them is saved (or being saved), pressing again makes nothing new and only leads into the wallet (makeRoom).
 */
export const wordsSoFar = (copy: 'none' | 'saving' | 'saved', viaPasskey: boolean): string => {
  const button = viaPasskey ? 'Create my passkey' : 'Generate Seed';
  if (copy === 'none')
    return `You already have 12 words from a moment ago. If you press ${button} again you get new ones, and the earlier words no longer count.`;
  return `Your wallet is already made, and ${viaPasskey ? 'a sealed copy' : 'a backup'} of its 12 words is ${
    copy === 'saved' ? 'saved' : 'being saved'
  }. Those words still count. Pressing ${button} makes no new ones: it takes you to your wallet.`;
};
