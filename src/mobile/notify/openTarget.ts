/** What a tapped row in the notifications list opens: one rule for the phone's sheet and the Desktop page. */
import { openBMail } from '../bmail/store';
import { CALLS_ROUTE } from '../calls/route';
import { requestRoomByTicker } from '../chat/segmentNav';
import { requestPost } from '../feed/postNav';
import type { MobileTab } from '../tabs/tabs';
import type { NotifyTarget } from './notify';

export const openNotifyTarget = (
  t: NotifyTarget | undefined,
  go: { navigate: (path: string) => void; select: (tab: MobileTab) => void },
): void => {
  if (!t) return;
  switch (t.type) {
    case 'post':
      requestPost(t);
      return go.navigate('/m/feed');
    case 'room':
      go.select('chat');
      return requestRoomByTicker(t.ticker, t.dm === true);
    case 'bmail':
      return openBMail();
    case 'calls':
      return go.navigate(CALLS_ROUTE);
    case 'connections':
      return go.navigate('/m/settings');
    default:
      return go.select('bsv');
  }
};
