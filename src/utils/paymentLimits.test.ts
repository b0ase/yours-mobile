import { describe, expect, test } from 'bun:test';
import { MAX_SERVER_OUTPUTS, outputBytes, outputsFee, serverOutputsProblem } from './paymentLimits';

const address = { lockingScript: `76a914${'00'.repeat(20)}88ac` };

describe('serverOutputsProblem', () => {
  test('sizes and fees', () => {
    expect(outputBytes(address.lockingScript)).toBe(34);
    expect(outputBytes('00'.repeat(300))).toBe(311);
    expect(outputsFee(Array(100).fill(address))).toBe(340);
  });
  test('ordinary payments pass, small ones too', () => {
    expect(serverOutputsProblem([address], 1)).toBeNull();
    expect(serverOutputsProblem([address, { lockingScript: `006a${'00'.repeat(200)}` }], 100)).toBeNull();
    expect(serverOutputsProblem(Array(MAX_SERVER_OUTPUTS).fill(address), 1000)).toBeNull();
  });
  test('a script that is not text is refused', () => {
    expect(serverOutputsProblem([{ lockingScript: ['00'.repeat(5000)] as never }], 1e9)).toContain('can not be read');
  });
  test('too many, too long, or too much fee for the amount', () => {
    expect(serverOutputsProblem(Array(MAX_SERVER_OUTPUTS + 1).fill(address), 1e9)).toContain('too many');
    expect(serverOutputsProblem([{ lockingScript: '00'.repeat(1001) }], 1e9)).toContain('too large');
    const wide = Array(8).fill({ lockingScript: '00'.repeat(1000) });
    expect(serverOutputsProblem(wide, 20_000)).toContain('fee');
    expect(serverOutputsProblem(wide, 100_000)).toBeNull();
    expect(serverOutputsProblem([...wide, ...wide], 1e12)).toContain('too large');
  });
});
