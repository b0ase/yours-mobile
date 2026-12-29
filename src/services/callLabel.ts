/** A name as the server takes it: no control characters, no spaces round it, at most 80 characters. */
export const callLabel = (raw: unknown): string => {
  if (typeof raw !== 'string') return '';
  let out = '';
  // eslint-disable-next-line no-control-regex
  for (const c of raw.replace(/[\u0000-\u001f\u007f]|\p{Cs}/gu, '').trim()) {
    if (out.length + c.length > 80) break;
    out += c;
  }
  return out.trim();
};
