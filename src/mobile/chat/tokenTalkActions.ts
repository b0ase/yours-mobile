import { useBottomMenu } from '../../hooks/useBottomMenu';
import { openDappBrowser } from '../dappBrowser';
import { directoryEntry } from '../exchange/directoryOnly';
import type { IssuerInfo } from '../issuer/issuerVerify';
import { asMenuItem } from '../tabs/tabs';
import { requestPublicRoom } from './nav';
import { requestDm } from './segmentNav';

/** What the talk buttons do (TokenTalk.tsx). */
export const PUBLIC_ROOM_LABEL = 'Open the public room';

/** Open a token's public room in Chat. A directory-only token already has its own public room, so that one opens. */
export const useOpenPublicRoom = () => {
  const { handleSelect } = useBottomMenu();
  return (tokenId: string) => {
    const own = directoryEntry(tokenId);
    if (own) return void openDappBrowser(own.roomUrl);
    requestPublicRoom(tokenId);
    handleSelect(asMenuItem('chat'));
  };
};

export const useMessageIssuer = () => {
  const { handleSelect } = useBottomMenu();
  return (handle: string) => {
    requestDm(handle);
    handleSelect(asMenuItem('chat'));
  };
};

/** The issuer check finished and could not name anyone. */
export const issuerIsUnknown = (issuer: IssuerInfo | null): boolean => !!issuer && issuer.status !== 'verified';
