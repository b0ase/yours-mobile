import { Lock } from 'lucide-react';
import { Badge } from './Badge';
import type { Item } from './myPics';

/** Private, only on a picture that is really encrypted and hasn't been revealed. */
export const PrivateBadge = ({ it, size = 10 }: { it: Pick<Item, 'opens'>; size?: number }) =>
  it.opens === 'you' ? (
    <Badge>
      <Lock size={size} /> Private
    </Badge>
  ) : null;

const WHO: Record<NonNullable<Item['opens']>, string> = {
  you: 'Only you can open this picture. It was encrypted on this device before it went on chain.',
  anyone: "Anyone can open this picture on the chain. It isn't encrypted.",
  revealed: 'Anyone can open this picture: you made it public.',
  unknown: "Couldn't check who can open this picture. Try again later.",
};

/** Who can open the picture, said plainly on its page. */
export const WhoCanOpen = ({ it }: { it: Pick<Item, 'opens'> }) =>
  it.opens ? (
    <p className="text-sm m-0" style={{ color: it.opens === 'you' ? '#98A2B3' : 'var(--bw-lt-text, #FFB020)' }}>
      {WHO[it.opens]}
    </p>
  ) : null;
