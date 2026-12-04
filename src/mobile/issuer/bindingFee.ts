import { ISSUER_BINDING_ENABLED } from '../storeBuild';

/** The line every mint approval sheet shows for it (SendConfirmation cuts labels over 16 characters). */
export const BINDING_FEE_LABEL = '+ issuer proof';
/** One funding input, the ~300 B statement and change. */
export const BINDING_TX_BYTES = 520;
/** Estimated network fee of the issuer proof tx (bindingPublish.ts) at `satsPerKb`; 0 while publishing is off. */
export const bindingFeeSats = (satsPerKb: number, enabled: boolean = ISSUER_BINDING_ENABLED): number =>
  enabled ? Math.max(1, Math.ceil((BINDING_TX_BYTES * satsPerKb) / 1000)) : 0;
