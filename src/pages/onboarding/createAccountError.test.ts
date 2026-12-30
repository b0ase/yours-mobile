/** An error about the password was still on screen over the recovery phrase (30 Dec 2026). */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('leaving the password step takes its error down', () => {
  // The clean-up of an effect that runs on step 1 only: moving on, going back and closing all end it.
  expect(src('./CreateAccount.tsx')).toContain(
    'useEffect(() => (step === 1 ? () => clearSnackbar() : undefined), [step, clearSnackbar]);',
  );
  const provider = src('../../contexts/providers/SnackbarProvider.tsx');
  expect(provider).toContain('clearSnackbar: clear');
  expect(provider).toMatch(/const clear = useCallback\([\s\S]*?clearTimeout\(timer\.current\)[\s\S]*?\}, \[\]\)/);
});
