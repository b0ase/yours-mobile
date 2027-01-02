/**
 * Where a tapped notification goes, as calls into the app (PushEngine.tsx passes the real tab switch and browser).
 * Rooms and DMs: only the ticker and the sender's guess are passed on; the Chat pages look the room up in the wallet's
 * own list and decide which of the two it is (chat/roomTap.ts).
 */
import { openBMail, openBMailMeeting } from '../bmail/store';
import { requestChatSegment, requestRoomByTicker } from '../chat/segmentNav';
import { requestPost } from '../feed/postNav';
import { requestPartnerRequest } from '../placement/partnership/openRequest';
import { requestSignIns } from '../settings/signIns';
import { offerAppLink } from '../spaces/inviteLinks';
import { requestSettingsScreen } from '../../utils/settingsSearch';
import type { MobileTab } from '../tabs/tabs';
import type { PushRoute } from './logic';
import { placeOf, placeRoute, requestPlaceRoute } from './places';

export type GoDeps = {
  /** Show this tab, also when it was the last one picked and another screen is open over it. */
  tab: (t: MobileTab) => void;
  /** A browser tab beside the wallet (Desktop, extension), or null on phones and the web. */
  browser: ((url: string) => void) | null;
};

export const openPushRoute = (r: PushRoute, go: GoDeps): void => {
  switch (r.segment) {
    case 'signins':
      go.tab('settings');
      return requestSignIns();
    // space_live: the same path as a bwalletx://space/<slug> link (dropped where Spaces are off).
    case 'space':
      return void offerAppLink(`bwalletx://space/${r.ticker}`);
    // Shared account request: the Lock page › Partnership shares, scrolled to the request.
    case 'partner':
      requestPartnerRequest(r.ticker, r.id ?? null);
      return requestPlaceRoute('/m/lock');
    // meeting_invite before it starts: the bMail Inbox, on the invite (owner, 26 Oct 2026). No ticker: the Inbox.
    case 'mail':
      return r.ticker ? openBMailMeeting(r.ticker) : openBMail();
    case 'post':
      if (!r.id) return;
      requestPost({ txid: r.id, twetchId: r.twetchId });
      return go.tab('feed');
    case 'place': {
      const p = placeOf(r.place, r.id);
      if (!p) return;
      const route = placeRoute(p);
      if (route) return requestPlaceRoute(route);
      if (p.place === 'wallet') return go.tab('bsv');
      go.tab('settings');
      return requestSettingsScreen('verify');
    }
    // A chat notice that names no room: the Chat tab. A missed call: Chat › Calls.
    case 'chat':
      return go.tab('chat');
    case 'calls':
      go.tab('chat');
      return requestChatSegment('calls');
    default:
      // A live meeting on Desktop or the extension also opens the bChatX room page (logic.ts meetingRoute builds
      // openUrl from the ticker; it is always https://www.bchatx.com/room/<TICKER>).
      if (r.openUrl) go.browser?.(r.openUrl);
      go.tab('chat');
      return requestRoomByTicker(r.ticker, r.segment === 'dms', r.doc);
  }
};
