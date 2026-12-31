import { ExternalLink, Lock } from 'lucide-react';
import { wocTxUrl } from '../mint/mint';
import { Badge } from './Badge';
import type { Item } from './myPics';

/** On a picture whose own record is encrypted, and on nothing else. It says nothing about copies made elsewhere. */
export const EncryptedBadge = ({ it, size = 10 }: { it: Pick<Item, 'encrypted'>; size?: number }) =>
  it.encrypted ? (
    <Badge>
      <Lock size={size} /> Encrypted
    </Badge>
  ) : null;

/** Who can open this copy, said plainly on its page, and a public copy when one is known. */
export const WhoCanOpen = ({ it }: { it: Pick<Item, 'encrypted' | 'publicCopy'> }) =>
  it.encrypted === undefined ? null : (
    <p className="text-sm m-0" style={{ color: it.encrypted ? '#98A2B3' : 'var(--bw-lt-text, #FFB020)' }}>
      {it.encrypted
        ? 'This copy is encrypted. Only your wallet can open it.'
        : "Anyone can open this picture on the chain. It isn't encrypted."}
      {it.publicCopy && (
        <>
          {' '}
          <a
            href={wocTxUrl(it.publicCopy)}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 no-underline"
            style={{ color: 'var(--bw-accent-hi)' }}
          >
            There&rsquo;s also a public copy <ExternalLink size={12} />
          </a>
        </>
      )}
    </p>
  );
