/**
 * Whether a collectible's locking script can be moved by one key only (its hash given): a script that merely mentions
 * the key says nothing about who can spend it, so only shapes known in full count:
 *  - a plain payment to the key, with an inscription before or after it;
 *  - a listing (OrdLock, v1 or v2) the key can cancel, with an inscription before it. Anyone may buy it at its price.
 * Either may be followed by data after an OP_RETURN, which ends the script.
 */
import { OrdLockV2 } from '@1sat/templates';
import { ORD_LOCK_PREFIX, ORD_LOCK_SUFFIX } from '@1sat/types';
import { OP, Script, Utils, type ScriptChunk } from '@bsv/sdk';

const hexOf = (chunks: ScriptChunk[]) => new Script(chunks).toHex().toLowerCase();

/** Index just after the inscription envelope starting at `i` (OP_0 OP_IF <pushes only> OP_ENDIF), else `i`. */
function pastEnvelope(ch: ScriptChunk[], i: number): number {
  if (ch[i]?.op !== OP.OP_0 || ch[i + 1]?.op !== OP.OP_IF) return i;
  let j = i + 2;
  while (j < ch.length && ch[j].op <= OP.OP_16) j++;
  return ch[j]?.op === OP.OP_ENDIF ? j + 1 : i;
}

/** What may follow a complete lock: nothing, or an OP_RETURN and its data. */
const endsHere = (after: string) => after === '' || after.startsWith('6a');

/** One push written the shortest way. */
const push = (data: number[]) => new Script().writeBin(data).toHex();

/** A complete transaction output and nothing over: 8-byte amount, length, and exactly that much script. */
const isOutput = (b: number[]): boolean => {
  if (b.length < 10) return false;
  const r = new Utils.Reader(b.slice(8));
  const script = r.read(r.readVarIntNum());
  const again = new Utils.Writer().write(b.slice(0, 8)).writeVarIntNum(script.length).write(script).toArray();
  return script.length > 0 && Utils.toHex(again) === Utils.toHex(b);
};

/** The listing is rebuilt from what it says and must be the very same bytes. */
function isListingBy(script: string, hash: string): boolean {
  const v2 = OrdLockV2.decode(Script.fromHex(script));
  if (v2) {
    const built = OrdLockV2.lockRaw(Utils.toArray(hash, 'hex'), v2.payout).toHex().toLowerCase();
    return v2.offset === 0 && isOutput(v2.payout) && script.startsWith(built) && endsHere(script.slice(built.length));
  }
  const head = `${ORD_LOCK_PREFIX}14${hash}`.toLowerCase();
  const tail = ORD_LOCK_SUFFIX.toLowerCase();
  if (!script.startsWith(head)) return false;
  const pay = Script.fromHex(script.slice(head.length)).chunks[0]?.data;
  if (!pay || !isOutput(pay)) return false;
  const built = `${head}${push(pay)}${tail}`;
  return script.startsWith(built) && endsHere(script.slice(built.length));
}

export function collectibleLockedTo(scriptHex: string, keyHash: string): boolean {
  const script = scriptHex.toLowerCase();
  const hash = keyHash.toLowerCase();
  try {
    let ch = Script.fromHex(script).chunks;
    if (hexOf(ch) !== script) return false; // not read the way it is written
    const start = pastEnvelope(ch, 0);
    ch = ch.slice(start);
    const lock = hexOf(ch);
    if (isListingBy(lock, hash)) return true;
    if (!lock.startsWith(`76a914${hash}88ac`)) return false;
    return endsHere(hexOf(ch.slice(pastEnvelope(ch, 5))));
  } catch {
    return false;
  }
}
