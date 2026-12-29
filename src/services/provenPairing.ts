/**
 * Which paired sessions proved the site they name (originKey.ts pairedOrigin). The relay only reports an Origin header,
 * which a script can set to anything, so without proof the name is a claim. mobile/pair/sessions.ts sets the check;
 * until it does, nobody has proved anything. Asked afresh each time, so a proof that ends stops counting at once.
 */
let check: (originator: string) => boolean = () => false;
export const setProvenPairingCheck = (fn: (originator: string) => boolean) => void (check = fn);
export const provenPairing = (originator: string): boolean => check(originator) === true;
