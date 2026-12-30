/* eslint-disable react-refresh/only-export-components -- a test page's entry script, never hot-reloaded */
/** Browser fixture for approvalOff.test.ts: the two approval cards with their buttons switched off, and on. */
import { createRoot } from 'react-dom/client';
import { ApprovalCard } from '../../components/approval/ApprovalCard';
import { wearConnectedSiteTheme, wearSiteLook } from './accent';
import type { AccentId } from './accents';
import { parseConnectTheme } from './connectSiteTheme';
import { siteLookAccent } from './siteLook';

const w = window as unknown as {
  __READY?: boolean;
  /** Puts a built-in theme on, or a site's. */
  __wear: (pack: AccentId | null, site?: Record<string, unknown>) => void;
};
w.__wear = (pack, site) => {
  wearSiteLook(null);
  wearConnectedSiteTheme(null);
  if (pack) wearConnectedSiteTheme(pack);
  if (!site) return;
  const origin = 'https://fixture.example';
  const p = parseConnectTheme(site, origin);
  if (!p.theme) throw new Error(p.error);
  wearSiteLook(siteLookAccent({ ...p.theme, origin }));
};

const none = () => undefined;
const Card = ({ red, off }: { red: boolean; off: boolean }) => {
  const b = (label: string) => ({ label, onClick: none, disabled: off });
  return (
    <div data-card={`${red ? 'red' : 'gold'}-${off ? 'off' : 'on'}`} style={{ width: 392, height: 250 }}>
      <ApprovalCard
        tone={red ? 'red' : 'gold'}
        site="shop.example"
        title={red ? 'Be careful with this' : 'Connect this site?'}
        hero={null}
        compact
        primary={b(red ? 'Not now' : 'Allow')}
        secondary={b(red ? 'I trust it, allow' : 'Not now')}
        back={red ? undefined : b('Back')}
        tertiary={red ? b('Block this site') : undefined}
      />
    </div>
  );
};

createRoot(document.getElementById('root') as HTMLElement).render(
  <div style={{ display: 'grid', gridTemplateColumns: '392px 392px', gap: 12, padding: 12 }}>
    <Card red off={false} />
    <Card red off />
    <Card red={false} off={false} />
    <Card red={false} off />
  </div>,
);
requestAnimationFrame(() => requestAnimationFrame(() => (w.__READY = true)));
