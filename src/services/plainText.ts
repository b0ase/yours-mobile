/**
 * Text a site chose, made safe to put beside the wallet's own words: no control, direction or invisible characters
 * (they can hide part of a name, or turn the words around it), and white space as single spaces. Pure.
 */
export const plainText = (text: string): string =>
  text
    .replace(/[\p{Zl}\p{Zp}\p{Zs}\t\n\r]+/gu, ' ')
    .replace(/[\p{C}\u115F\u1160\u3164\uFFA0]/gu, '')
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
