/**
 * Team requests from a site's message to the signature, through the real background.ts, showPermissionPrompt included, and
 * a real wallet (testing/teamPassBackground.child.ts, in a process of its own). Until 31 Dec 2026 every part passed its
 * own tests while showPermissionPrompt refused the wallet's own card.
 */
import { expect, test } from 'bun:test';
import { TEAM_PASS_ENDED_REFUSAL, TEAM_PASS_MANY_REFUSAL } from './teamPass';

const denied = { success: false, code: 'ERR_PERMISSION_DENIED', error: 'Permission denied.' };
const busy = { success: false, code: 'ERR_PROMPT_BUSY', error: 'A team request from this site is already open' };

test('from a site to the signature, through the real background', async () => {
  const p = Bun.spawn([process.execPath, new URL('../testing/teamPassBackground.child.ts', import.meta.url).pathname], {
    stdout: 'pipe',
    stderr: 'inherit',
    timeout: 80_000,
    killSignal: 'SIGKILL',
  });
  const line = (await new Response(p.stdout).text()).split('\n').find((l) => l.startsWith('RESULT '));
  expect(line).toBeDefined();
  const r = JSON.parse(line!.slice(7));

  // The card is drawn, and what is signed checks out against the person's identity key.
  expect(r.pass).toEqual({ card: ['pass'], once: true, signed: true });
  expect(r.end).toEqual({ card: ['end'], once: true, signed: true });

  expect(r.tenEnds).toEqual({
    signed: 10,
    next: { success: false, code: 'ERR_PROMPT_BUSY', error: TEAM_PASS_MANY_REFUSAL },
  });
  expect(r.endedTwice).toEqual([
    ['end', true, 'Permission denied.'],
    ['end', true, 'signed'], // keeps some
    ['end', false, TEAM_PASS_ENDED_REFUSAL],
    ['end', true, 'signed'], // keeps nothing
    ['end', false, TEAM_PASS_ENDED_REFUSAL],
    ['pass', true, 'signed'],
    ['end', true, 'signed'],
    ['end', false, TEAM_PASS_ENDED_REFUSAL],
  ]);

  // Four at once: one card, the others refused without one, and Not now leaves nothing behind it.
  expect(r.fourAtOnce).toEqual({ card: ['pass'], first: denied, refused: [busy, busy, busy] });
  expect(r.passAfterNotNow).toEqual({ r: denied });
  // Not now to a pass doesn't hold an end back; three ends that came to nothing do.
  expect(r.endsRefused).toEqual({
    cards: [['end'], ['end'], ['end'], null, null],
    replies: Array(5).fill('ERR_PERMISSION_DENIED'),
  });

  // Asked in the same moment as who the person is: one card.
  expect(r.withIdentity).toEqual({ card: ['pass', 'identityKey'], signed: true, who: true });

  // A frame the wallet doesn't deal with is refused before the guard, and so is a site inside another one.
  expect(r.frames.replies.map((x: { code: string }) => x.code)).toEqual([
    'ERR_ORIGIN_NOT_ALLOWED',
    'ERR_ORIGIN_NOT_ALLOWED',
    'ERR_PROTOCOL_REFUSED',
  ]);
  expect(r.frames.card).toBeUndefined();

  expect(r.forged).toEqual({ replies: [false, false, false, false] });
  // Block this site, on an End card.
  expect(r.blocked).toEqual({ card: ['end'], first: false, again: 'ERR_SITE_BLOCKED' });
}, 90_000);
