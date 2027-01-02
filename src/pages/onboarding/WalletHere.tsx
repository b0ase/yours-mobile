import { Wallet } from 'lucide-react';
import { Button } from '../../components/Button';
import { useTheme } from '../../hooks/useTheme';
import { ObsidianBackdrop } from '../../mobile/ui/ObsidianBackdrop';

/**
 * Create wallet was pressed, and a wallet is here already. Nothing new was made, and this leads into the one there is.
 * The page is loaded anew: it may hold another password's state, and the start of the app knows whether to ask for one.
 */
export const WalletHere = ({
  gone,
  open = () => window.location.reload(),
}: {
  /** The wallet made on this page was removed in another window before its words were put away. */
  gone?: boolean;
  open?: () => void;
}) => {
  const { theme } = useTheme();
  const { contrast, gray } = theme.color.global;
  return (
    <div
      className="flex flex-col items-center w-full px-6 pt-16 pb-6 text-center"
      style={{ isolation: 'isolate' }}
      role="alert"
    >
      <ObsidianBackdrop />
      <Wallet size={44} color={theme.color.component.primaryButtonLeftGradient} aria-hidden />
      <h2 className="text-xl font-bold mt-4 mb-2" style={{ color: contrast }}>
        {gone ? 'This wallet was removed in another window' : 'A wallet already exists here'}
      </h2>
      <p className="text-sm m-0 mb-3 leading-relaxed" style={{ color: gray }}>
        {gone
          ? 'The 12 words you were just shown are not the words of anything on this device.'
          : 'No new wallet was made, and no new words. The wallet that is here keeps its own 12 words and its own password.'}
      </p>
      {!gone && (
        <p className="text-sm m-0 mb-3 leading-relaxed" style={{ color: gray }}>
          To add another account, open it first, then choose Add account.
        </p>
      )}
      <Button theme={theme} type="primary" label={gone ? 'Go to the start' : 'Open the wallet'} onClick={open} />
    </div>
  );
};
