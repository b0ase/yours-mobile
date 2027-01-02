import { useLayoutEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { noteWalletOpened } from './discardJustMade';

/** Notes that this wallet has been entered, so "Create wallet" in another window never takes it away again. */
export const WalletOpened = ({ id }: { id?: string }) => {
  const { pathname } = useLocation();
  useLayoutEffect(() => noteWalletOpened(id, pathname), [id, pathname]);
  return null;
};
