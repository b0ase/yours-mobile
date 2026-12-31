import type { ReactNode } from 'react';

export const Badge = ({ children, tone = 'dark' }: { children: ReactNode; tone?: 'dark' | 'gold' }) => (
  <span
    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold"
    style={
      tone === 'gold'
        ? { background: 'var(--bw-accent-hi)', color: '#1a1400' }
        : { background: 'rgba(0,0,0,0.65)', color: '#eee', backdropFilter: 'blur(4px)' }
    }
  >
    {children}
  </span>
);
