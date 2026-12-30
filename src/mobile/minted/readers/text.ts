import { Script, Utils } from '@bsv/sdk';

export const TXID = /^[0-9a-f]{64}$/;
export const txidOf = (outpoint: string) => outpoint.split(/[._]/)[0];

/** One line of plain text: no control, hidden or direction-changing characters (joiners some scripts need stay). */
export const plain = (s: string): string =>
  Array.from(
    s
      .replace(/(?![\u200c\u200d])[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, 200)
    .join('');

/** Every push of a script in order; what follows OP_RETURN comes back from the parser as one piece, so it is split. */
export function pushesOf(hex: string): number[][] {
  const out: number[][] = [];
  const walk = (chunks: Script['chunks']) => {
    for (const c of chunks) {
      if (c.op === 0x6a && c.data?.length) walk(Script.fromBinary(c.data).chunks);
      else if (c.data) out.push(c.data);
      else if (c.op === 0) out.push([]);
    }
  };
  walk(Script.fromHex(hex).chunks);
  return out;
}

const MAP_PREFIX = '1PuQa7K62MiKCtssSLKy1kh56WWU7MtUR5';
/** The public MAP fields of a data output, or null. */
export function mapOf(hex: string): Record<string, string> | null {
  try {
    // A long push is content, never a field: not worth turning into text.
    const p = pushesOf(hex).map((b) => (b.length > 2000 ? '' : Utils.toUTF8(b)));
    const at = p.indexOf(MAP_PREFIX);
    if (at < 0 || p[at + 1] !== 'SET') return null;
    const map: Record<string, string> = {};
    for (let i = at + 2; i + 1 < p.length; i += 2) map[p[i]] = p[i + 1];
    return map;
  } catch {
    return null;
  }
}

/** The size of a script's data, near enough for "12 KB": the script less a little wrapping. */
export const scriptBytes = (hex: string) => hex.length / 2;
