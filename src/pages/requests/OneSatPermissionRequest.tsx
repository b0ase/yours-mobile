import { useEffect, useRef, useState } from 'react';
import { OneSatPermissionPrompt } from '@1sat/permission-module-ui';
import { useBottomMenu } from '../../hooks/useBottomMenu';
import { useServiceContext } from '../../hooks/useServiceContext';
import { useTheme } from '../../hooks/useTheme';
import { sendMessage } from '../../utils/chromeHelpers';
import type { OneSatPromptStorageEntry } from '../../services/oneSatPrompt';
import { settleSheet, settledSheet } from '../../services/boughtItem';
import { confirmUsbForApproval } from '../../services/usbPresence';

export type OneSatPermissionRequestProps = {
  request: OneSatPromptStorageEntry;
  onResponse: () => void;
};

/** The prompt cuts long lines off with an ellipsis. What leaves the wallet, and every warning, is read whole. */
export const WHOLE_LINES = `.onesat-sheet :is(.opp-featured-title, .opp-featured-subtitle-text, .opp-featured-meta-value, .opp-row-value) {
  white-space: normal; overflow: visible; text-overflow: unset; overflow-wrap: anywhere;
}`;

/**
 * Render the 1Sat permission prompt fetched from the background's pending
 * map. Approve / reject post `ONE_SAT_PERMISSION_RESPONSE` back to the
 * background script, which resolves the module's pending Promise.
 */
export const OneSatPermissionRequestPage = ({ request, onResponse }: OneSatPermissionRequestProps) => {
  const { theme } = useTheme();
  const { handleSelect, hideMenu } = useBottomMenu();
  // Live verification runs here rather than in the background module: the
  // request reaches this page through chrome.storage, so it can only carry
  // data. The prompt does its own lookups with the wallet's own services.
  const { apiContext, chromeStorageService } = useServiceContext();
  const services = apiContext?.services;

  // "Verified" only for the item the transaction really buys: the module looks up whatever the site named.
  const [sheet, setSheet] = useState(() => settleSheet(request.request, 'unknown'));
  useEffect(() => {
    let live = true;
    setSheet(settleSheet(request.request, 'unknown'));
    void settledSheet(request.request, services).then((s) => live && setSheet(s));
    return () => {
      live = false;
    };
  }, [request.request, services]);

  useEffect(() => {
    handleSelect('bsv');
    hideMenu();
  }, [handleSelect, hideMenu]);

  const [usbError, setUsbError] = useState('');
  const inFlight = useRef(false);

  const respond = async (approved: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    if (approved) {
      setUsbError('');
      const usb = await confirmUsbForApproval(chromeStorageService);
      if (!usb.ok) {
        setUsbError(usb.message);
        inFlight.current = false; // refused: let the user try again once the key is in
        return;
      }
    }
    // A sent response ends this page, so the guard stays set.
    sendMessage({
      action: 'ONE_SAT_PERMISSION_RESPONSE',
      requestID: request.requestID,
      approved,
    });
    onResponse();
  };

  // Pick a theme from the wallet's resolved theme. The component supports
  // 'auto' too, but the wallet already knows the user's preference.
  const isDark =
    theme.color.global.walletBackground.toLowerCase() === '#000000' ||
    /^#[01]/.test(theme.color.global.walletBackground);
  const themeProp = isDark ? 'dark' : 'light';

  return (
    <div
      className="onesat-sheet"
      style={{
        width: '100%',
        height: '100%',
        overflowY: 'auto',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'stretch',
        justifyContent: 'center',
      }}
    >
      <style>{WHOLE_LINES}</style>
      {usbError && (
        <p className="text-xs text-center m-0 pt-2" style={{ color: '#ef4444' }}>
          {usbError}
        </p>
      )}
      <OneSatPermissionPrompt
        request={sheet}
        onApprove={() => void respond(true)}
        onReject={() => void respond(false)}
        theme={themeProp}
        services={services}
      />
    </div>
  );
};
