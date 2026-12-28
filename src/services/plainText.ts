/**
 * Text a site chose, made safe to put beside the wallet's own words: no control, direction or invisible characters
 * (they can hide part of a name, or turn the words around it), white space as single spaces, and no more marks on one
 * letter than any language writes, so they stay on their own line. Pure.
 */
export const plainText = (text: string): string =>
  text
    .replace(/[\p{Zl}\p{Zp}\p{Zs}\t\n\r]+/gu, ' ')
    .replace(/[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
    .normalize('NFC')
    .replace(/([\p{Mn}\p{Me}]{3})[\p{Mn}\p{Me}]+/gu, '$1')
    .replace(/ {2,}/g, ' ')
    .trim();

/** The same for a name shown inside quotes: it cannot close them and go on in the wallet's voice. */
export const plainName = (text: string): string =>
  plainText(text.replace(/["'`\u2018-\u201F\u00AB\u00BB\u2039\u203A\u2032-\u2037\uFF02\uFF07]/g, '')).trim();

/** Cut to `max` characters, saying so. */
export const cutTo = (text: string, max: number): string => {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
};
