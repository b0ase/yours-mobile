/**
 * Whether a collectible's locking script can be moved by one key only (its hash given): a script that merely mentions
 * the key says nothing about who can spend it, so only shapes known in full count:
 *  - a plain payment to the key, with an inscription before or after it, and data after an OP_RETURN;
 *  - a listing (OrdLock) the key can cancel, with an inscription before it. Anyone may buy it at its price.
 */
import { ORD_LOCK_PREFIX, ORD_LOCK_SUFFIX } from '@1sat/types';
import { OP, Script, type ScriptChunk } from '@bsv/sdk';

const hexOf = (chunks: ScriptChunk[]) => new Script(chunks).toHex().toLowerCase();

/** Index just after the inscription envelope starting at `i` (OP_0 OP_IF <pushes only> OP_ENDIF), else `i`. */
function pastEnvelope(ch: ScriptChunk[], i: number): number {
  if (ch[i]?.op !== OP.OP_0 || ch[i + 1]?.op !== OP.OP_IF) return i;
  let j = i + 2;
  while (j < ch.length && ch[j].op <= OP.OP_16) j++;
  return ch[j]?.op === OP.OP_ENDIF ? j + 1 : i;
}

const isListingBy = (script: string, hash: string): boolean => {
  const head = `${ORD_LOCK_PREFIX}14${hash}`.toLowerCase();
  const tail = ORD_LOCK_SUFFIX.toLowerCase();
  if (!script.startsWith(head) || !script.endsWith(tail) || script.length <= head.length + tail.length) return false;
  // Between them, the one push that says what a buyer pays and to whom.
  const pay = Script.fromHex(script.slice(head.length, script.length - tail.length)).chunks;
  return pay.length === 1 && (pay[0].data?.length ?? 0) > 9;
};

export function collectibleLockedTo(scriptHex: string, keyHash: string): boolean {
  const script = scriptHex.toLowerCase();
  const hash = keyHash.toLowerCase();
  try {
    let ch = Script.fromHex(script).chunks;
    if (hexOf(ch) !== script) return false; // not read the way it is written
    ch = ch.slice(pastEnvelope(ch, 0));
    if (isListingBy(hexOf(ch), hash)) return true;
    // OP_RETURN at the top level ends the script: what follows it is only data.
    const end = ch.findIndex((c) => c.op === OP.OP_RETURN);
    const pay = `76a914${hash}88ac`;
    if (hexOf(ch.slice(0, 5)) !== pay) return false;
    const rest = pastEnvelope(ch, 5);
    return rest === ch.length || rest === end;
  } catch {
    return false;
  }
}
