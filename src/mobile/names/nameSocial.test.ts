import { describe, expect, test } from 'bun:test';
import {
  aliasForProfile,
  canSendName,
  nameSignIn,
  proofForName,
  recipientSignInLine,
  signInButton,
  signInLine,
} from './nameSocial';

const proof = (provider: 'x' | 'google' | 'github' | 'linkedin', name: string) => ({
  profile: { provider, name },
  ticket: 't',
  secret: 's',
});

describe('sending a social name', () => {
  test('X, Google and GitHub names can be sent; LinkedIn names can not yet; plain names can', () => {
    expect(canSendName('b0asex.x@bwalletx.com')).toBe(true);
    expect(canSendName('rb.gmail')).toBe(true);
    expect(canSendName('b0ase.github')).toBe(true);
    expect(canSendName('npg')).toBe(true);
    expect(canSendName('rb.linkedin@bwalletx.com')).toBe(false);
  });

  test('plain names need no sign-in to accept', () => {
    expect(nameSignIn('npg')).toBeNull();
    expect(nameSignIn('npg@bwalletx.com')).toBeNull();
    expect(nameSignIn('rb.linkedin')).toBeNull();
  });

  test('the accept sheet says which account to sign in as', () => {
    const x = nameSignIn('b0asex.x')!;
    expect(x.provider).toBe('x');
    expect(signInLine(x)).toBe("You'll sign in with X as @b0asex to accept");
    expect(signInButton(x)).toBe('Continue with X');
    expect(nameSignIn('the-boss.x')!.account).toBe('@the_boss');
    expect(signInLine(nameSignIn('rb.gmail@bwalletx.com')!)).toBe(
      "You'll sign in with Google as rb@gmail.com to accept",
    );
    expect(nameSignIn('rb.gmail')!.provider).toBe('google');
    expect(signInLine(nameSignIn('b0ase.github')!)).toBe("You'll sign in with GitHub as b0ase to accept");
    expect(recipientSignInLine(x)).toBe("They'll sign in with X as @b0asex to accept.");
  });

  test('a sign-in proves the same name the server would (mirror of socialAliasFor)', () => {
    expect(aliasForProfile({ provider: 'x', name: 'b0aseX' })).toBe('b0asex.x');
    expect(aliasForProfile({ provider: 'x', name: '@The_Boss' })).toBe('the-boss.x');
    expect(aliasForProfile({ provider: 'github', name: 'b0ase' })).toBe('b0ase.github');
    expect(aliasForProfile({ provider: 'google', name: 'R.B+news@gmail.com' })).toBe('rb.gmail');
    expect(aliasForProfile({ provider: 'google', name: 'rb@example.com' })).toBeNull();
    expect(aliasForProfile({ provider: 'linkedin', name: 'abc' })).toBeNull();
    expect(aliasForProfile(null)).toBeNull();
  });

  test('the proof goes with the accept only when it is for exactly that name', () => {
    expect(proofForName('b0asex.x@bwalletx.com', proof('x', 'b0aseX'))).toEqual({ ticket: 't', secret: 's' });
    expect(proofForName('b0asex.x', proof('x', 'someoneelse'))).toBeNull();
    expect(proofForName('b0asex.x', proof('github', 'b0asex'))).toBeNull();
    expect(proofForName('b0asex.x', null)).toBeNull();
  });
});
