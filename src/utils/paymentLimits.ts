import { FEE_PER_KB } from './constants';

/**
 * One limit for outputs somebody else's server chose (a paymail host, a quote, a room's price): how many, how long each
 * script is, and what network fee they add for the person paying. The amounts are checked elsewhere; this keeps the size
 * of the transaction, and so its fee, close to what was approved. Every path that signs server-given outputs uses it.
 *
 * The fee is worked out at the default rate. A higher rate the user chose for themselves is their own setting.
 */
export type ServerOutput = { lockingScript?: string; satoshis?: number };
export type ServerOutputLimits = {
  /** Outputs in one payment. Paymail hosts return one, or a handful when they split a payment. */
  maxOutputs?: number;
  /** Bytes in one script. A normal address is 25; order references and commitments are a few hundred. */
  maxScriptBytes?: number;
  /** Skip the fee check: only for outputs this wallet builds itself from a list of addresses. */
  countOnly?: boolean;
};

export const MAX_SERVER_OUTPUTS = 100;
export const MAX_SERVER_SCRIPT_BYTES = 1_000;
/** All of one server's outputs together, whatever the amount. */
export const MAX_SERVER_TOTAL_BYTES = 10_000;
/** The fee these outputs may add: this much, or 1% of the payment when that is more. */
export const MIN_SERVER_FEE_LIMIT_SATS = 500;

const varIntBytes = (n: number) => (n < 0xfd ? 1 : n <= 0xffff ? 3 : 5);
/** Bytes one output takes in the transaction: amount, script length, script. */
export const outputBytes = (scriptHex = ''): number => {
  const len = Math.ceil(scriptHex.length / 2);
  return 8 + varIntBytes(len) + len;
};

/** The network fee `outputs` add at the default rate, in sats. */
export const outputsFee = (outputs: readonly ServerOutput[]): number =>
  Math.ceil((outputs.reduce((n, o) => n + outputBytes(o.lockingScript), 0) * FEE_PER_KB) / 1000);

/** Why these outputs are refused ("the … asked for …"), or null when they are fine. Pure. */
export const serverOutputsProblem = (
  outputs: readonly ServerOutput[],
  approvedSats: number,
  limits: ServerOutputLimits = {},
): string | null => {
  if (outputs.length > (limits.maxOutputs ?? MAX_SERVER_OUTPUTS)) return 'it is split into too many parts';
  // From a server's JSON: anything but text has no length to go by.
  if (outputs.some((o) => o.lockingScript !== undefined && typeof o.lockingScript !== 'string'))
    return 'part of it can not be read';
  const maxScript = limits.maxScriptBytes ?? MAX_SERVER_SCRIPT_BYTES;
  if (outputs.some((o) => (o.lockingScript?.length ?? 0) > maxScript * 2)) return 'part of it is too large';
  if (limits.countOnly) return null;
  if (outputs.reduce((n, o) => n + outputBytes(o.lockingScript), 0) > MAX_SERVER_TOTAL_BYTES) return 'it is too large';
  if (outputsFee(outputs) > Math.max(MIN_SERVER_FEE_LIMIT_SATS, Math.floor(approvedSats / 100)))
    return 'the network fee would be too high for this amount';
  return null;
};
