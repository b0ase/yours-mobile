import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  SIGN_AS_TTL_MS,
  addressHoldsLink,
  answerSignAs,
  forAnotherLine,
  cleanSignLink,
  saveSignLinkForSwitch,
  signAsDecision,
  signHandle,
  signHintOf,
  splitSignHint,
  takeStoredSignLink,
  signLinkAfterSwitch,
  type SignAccount,
} from './signAs';
import { parseSignLink, parseWebBappLink, phoneSignUrl } from './signLink';
import { FRAME_BITSIGN_CAPABILITIES, parseXdmRequest } from '../bappFrame/frameBridge';

const ID = '04ea9a26-6e55-4b19-8c16-ee76b8d7397a';
const H = 'ab'.repeat(32);
const ROOM = `/room/DEALROOM?sign=${ID}&h=${H}`;
const VAULT = `/contracts/mine?openDoc=${ID}&h=${H}`;
const web = (to: string) => `https://web.bwalletx.com/bapp/bchatx?to=${encodeURIComponent(to)}`;

const accounts: SignAccount[] = [
  { id: '1Main', session: 'alice', names: ['alice', 'alice.shop'], label: '$alice' },
  { id: '1Bot', session: 'helper1', names: ['helper1'], label: '$helper1' },
  { id: '1New', session: null, names: ['carol'], label: '$carol' },
];

describe('the hint is untrusted text', () => {
  test('only a plain handle is accepted', () => {
    expect(signHandle('$Alice')).toBe('alice');
    expect(signHandle('alice.shop')).toBe('alice.shop');
    for (const bad of ['', null, 'a b', 'a@b.com', '<img>', '../x', 'a..b', 'x'.repeat(65), 'аlice', '%00'])
      expect(signHandle(bad)).toBeNull();
  });
  test('read from every form of a signing link, and only from those', () => {
    expect(signHintOf(`bwalletx://sign/DEALROOM?sign=${ID}&h=${H}&as=alice`)).toBe('alice');
    expect(signHintOf(`https://www.bchatx.com${ROOM}&as=$Alice`)).toBe('alice');
    expect(signHintOf(web(`${ROOM}&as=alice`))).toBe('alice');
    expect(signHintOf(web(`${VAULT}&as=alice`))).toBe('alice');
    expect(signHintOf(web('/u/bmovies?as=alice'))).toBeNull();
    expect(signHintOf(`https://evil.example${ROOM}&as=alice`)).toBeNull();
    expect(signHintOf(web(`${VAULT}&as=%3Cimg%3E`))).toBeNull();
    expect(signHintOf(null)).toBeNull();
  });
  test('without a hint, or with one, the same document opens', () => {
    const plain = parseSignLink(`bwalletx://sign/DEALROOM?sign=${ID}&h=${H}`)!;
    expect(parseSignLink(`bwalletx://sign/DEALROOM?sign=${ID}&h=${H}&as=alice`)).toEqual(plain);
    expect(phoneSignUrl(plain)).toBe(`https://www.bchatx.com${ROOM}`);
    expect(splitSignHint(`${VAULT}&as=alice`)).toEqual({ to: VAULT, as: 'alice' });
    expect(splitSignHint(VAULT)).toEqual({ to: VAULT, as: null });
    expect(splitSignHint('/u/bmovies?as=alice')).toEqual({ to: '/u/bmovies?as=alice', as: null });
    expect(splitSignHint(null)).toEqual({ to: null, as: null });
    expect(parseWebBappLink(web(`${VAULT}&as=alice`))).not.toBeNull();
  });
});

describe('which account a link is for', () => {
  test('the active account already has the handle: open it', () => {
    expect(signAsDecision('alice', '1Main', accounts)).toEqual({ kind: 'here' });
    expect(signAsDecision('alice.shop', '1Main', accounts)).toEqual({ kind: 'here' });
  });
  test('another account here has it: ask', () => {
    expect(signAsDecision('alice', '1Bot', accounts)).toEqual({ kind: 'other', id: '1Main', me: '$helper1' });
    expect(signAsDecision('carol', '1Bot', accounts)).toEqual({ kind: 'other', id: '1New', me: '$helper1' });
  });
  test('nobody here has it: say so', () => {
    expect(signAsDecision('bob', '1Bot', accounts)).toEqual({ kind: 'none' });
  });
  test('the account signed in to bChatX as that handle beats one that only owns a name like it', () => {
    const two: SignAccount[] = [{ id: '1A', session: 'zed', names: ['alice'], label: '$zed' }, accounts[0]];
    expect(signAsDecision('alice', '1A', two)).toEqual({ kind: 'other', id: '1Main', me: '$zed' });
  });
  test('the active account has no known name yet: say nothing, it may be the right one', () => {
    const blank: SignAccount[] = [{ id: '1X', session: null, names: [], label: 'Account 1' }];
    expect(signAsDecision('alice', '1X', blank)).toEqual({ kind: 'here' });
    // Another account is known to have it: that is still worth asking.
    expect(signAsDecision('alice', '1X', [...blank, accounts[0]])).toMatchObject({ kind: 'other', id: '1Main' });
  });
  test('the line claims only what is known', () => {
    expect(forAnotherLine('alice')).toBe("This link is for $alice. If that's another account, switch to it first.");
    expect(forAnotherLine('alice')).not.toContain("isn't in this wallet");
  });
  test('no hint, or no active account yet: open as today', () => {
    expect(signAsDecision(null, '1Bot', accounts)).toEqual({ kind: 'here' });
    expect(signAsDecision('alice', undefined, accounts)).toEqual({ kind: 'here' });
  });
});

describe('the link survives one reload, for one account, for a few minutes', () => {
  const store = () => {
    const m = new Map<string, string>();
    return {
      m,
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    };
  };
  let s = store();
  beforeEach(() => (s = store()));
  const link = `https://www.bchatx.com${ROOM}`;
  const now = 1_000_000;

  test('opens once on the account it was saved for', () => {
    expect(saveSignLinkForSwitch(link, '1Main', now, s)).toBe(true);
    takeStoredSignLink(s);
    expect(s.m.size).toBe(0); // gone from storage as soon as the reload reads it
    expect(signLinkAfterSwitch('1Main', now + 5_000)).toBe(link);
    expect(signLinkAfterSwitch('1Main', now + 5_000)).toBeNull();
  });
  test('a second reload finds nothing', () => {
    saveSignLinkForSwitch(link, '1Main', now, s);
    takeStoredSignLink(s);
    takeStoredSignLink(s);
    expect(signLinkAfterSwitch('1Main', now)).toBeNull();
  });
  test('another account never opens it, and it is dropped', () => {
    saveSignLinkForSwitch(link, '1Main', now, s);
    takeStoredSignLink(s);
    expect(signLinkAfterSwitch('1Bot', now)).toBeNull();
    expect(signLinkAfterSwitch('1Main', now)).toBeNull();
  });
  test('waits while the account is not known yet', () => {
    saveSignLinkForSwitch(link, '1Main', now, s);
    takeStoredSignLink(s);
    expect(signLinkAfterSwitch(undefined, now)).toBeNull();
    expect(signLinkAfterSwitch('1Main', now)).toBe(link);
  });
  test('expires (a wallet left locked), and a clock that went backwards counts as expired', () => {
    expect(SIGN_AS_TTL_MS).toBeLessThanOrEqual(5 * 60_000);
    for (const at of [now + SIGN_AS_TTL_MS + 1, now - 60_000]) {
      saveSignLinkForSwitch(link, '1Main', now, s);
      takeStoredSignLink(s);
      expect(signLinkAfterSwitch('1Main', at)).toBeNull();
    }
  });
  test('only a rebuilt signing link is ever stored or replayed', () => {
    expect(saveSignLinkForSwitch('https://evil.example/x', '1Main', now, s)).toBe(false);
    expect(s.m.size).toBe(0);
    for (const junk of ['{', '{"link":"https://evil.example/x","account":"1Main","at":1000000}', '[]', '"x"']) {
      s.setItem('bwallet.signAs.next', junk);
      takeStoredSignLink(s);
      expect(signLinkAfterSwitch('1Main', now)).toBeNull();
    }
    expect(cleanSignLink(`bwalletx://sign/DEALROOM?sign=${ID}&h=${H}&as=alice&x=1`)).toBe(link);
    expect(cleanSignLink(web(`${VAULT}&as=alice`))).toBe(web(VAULT));
    expect(cleanSignLink(web('/u/bmovies'))).toBeNull();
  });
});

describe('bChatX asks from inside the frame', () => {
  const link = `bwalletx://sign/DEALROOM?sign=${ID}&h=${H}`;
  const SAME = { success: true as const, data: { received: true } };
  const run = (origin: string, args: unknown, current = '1Bot', tapped = true, visible = true) => {
    const asked: unknown[] = [];
    const reply = answerSignAs(origin, args, {
      current,
      accounts,
      tapped,
      visible,
      ask: (a) => void asked.push(a),
    });
    return { reply, asked };
  };
  test('one of the signers is an account here: the wallet shows its own screen', () => {
    const { reply, asked } = run('https://www.bchatx.com', { link, handles: ['bob', 'alice'] });
    expect(reply).toEqual(SAME);
    expect(asked).toEqual([{ as: 'alice', me: '$helper1', target: '1Main', link: `https://www.bchatx.com${ROOM}` }]);
  });
  test('nobody here, already on it, or a bad request: nothing is shown', () => {
    expect(run('https://www.bchatx.com', { link, handles: ['bob'] })).toEqual({ reply: SAME, asked: [] });
    expect(run('https://www.bchatx.com', { link, handles: ['alice'] }, '1Main').asked).toEqual([]);
    expect(run('https://www.bchatx.com', { link: 'https://evil.example', handles: ['alice'] }).asked).toEqual([]);
    expect(run('https://www.bchatx.com', { link, handles: 'alice' }).asked).toEqual([]);
    expect(run('https://www.bchatx.com', null).asked).toEqual([]);
  });
  test('only while the page is on screen and just after a real tap', () => {
    const args = { link, handles: ['alice'] };
    expect(run('https://www.bchatx.com', args, '1Bot', false, true)).toEqual({ reply: SAME, asked: [] });
    expect(run('https://www.bchatx.com', args, '1Bot', true, false)).toEqual({ reply: SAME, asked: [] });
    const host = readFileSync(new URL('../bappFrame/BappFrameHost.tsx', import.meta.url), 'utf8');
    expect(host).toContain('tapped: realTap()');
    expect(host).toMatch(/visible: getBappFrameState\(\)\.visible/);
  });
  test('the reply never says whether an account is here', () => {
    const replies = [['alice'], ['bob'], ['helper1'], [], 'junk'].map((handles) =>
      JSON.stringify(run('https://www.bchatx.com', { link, handles }).reply),
    );
    expect(new Set(replies).size).toBe(1);
  });
  test('no other site may ask', () => {
    const { reply, asked } = run('https://evil.example', { link, handles: ['alice'] });
    expect(reply.success).toBe(false);
    expect(asked).toEqual([]);
  });
  test('the frame says it can, and lets the call in', () => {
    expect(FRAME_BITSIGN_CAPABILITIES).toMatchObject({ signAs: true });
    const m = { type: 'CWI', isInvocation: true, id: '1', call: 'bchatx.signAs', args: { link, handles: ['alice'] } };
    expect(parseXdmRequest(m)?.call).toBe('bchatx.signAs');
  });
});

describe('wiring', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  test('the link is saved only once the switch has worked, right before the reload', () => {
    const s = src('../account/accountSwitch.ts');
    const at = (t: string) => s.indexOf(t);
    expect(at('switchAccountForReload(identityAddress)')).toBeGreaterThan(0);
    expect(at('beforeReload?.()')).toBeGreaterThan(at('switchAccountForReload(identityAddress)'));
    expect(at('beforeReload?.()')).toBeLessThan(at('await closeAndReload(wallet)'));
  });
  test('the web wallet keeps the link in its address bar, so it is not stored too (never opened twice)', () => {
    // Whoever asked, the link's own page or bChatX inside the frame: decided once, from the address bar itself.
    const at = (path: string) => `https://web.bwalletx.com/bapp/bchatx?to=${encodeURIComponent(path)}`;
    const roomLink = `https://www.bchatx.com${ROOM}`;
    expect(addressHoldsLink(roomLink, at(`${ROOM}&as=alice`))).toBe(true);
    expect(addressHoldsLink(web(VAULT), at(VAULT))).toBe(true);
    expect(addressHoldsLink(web(VAULT), at(ROOM))).toBe(false);
    expect(addressHoldsLink(roomLink, 'https://web.bwalletx.com/apps')).toBe(false);
    expect(addressHoldsLink(roomLink, 'not a url')).toBe(false);
    expect(src('./SignAsHost.tsx')).toContain(
      'isWebApp() && !WIDE_ON && addressHoldsLink(req.link, window.location.href)',
    );
  });
  test("the tap only switches, and the screen repeats the claim as the link's", () => {
    const s = src('./SignAsHost.tsx');
    expect(s).toContain('`Switch to $${as} and open it`');
    expect(s).toContain('This link is for <span');
    expect(s).not.toContain('and sign`');
  });
  test('the screen is mounted once in each layout, and nothing switches without it', () => {
    expect(src('../phone/PhoneShell.tsx')).toContain('<SignAsHost />');
    expect(src('../tabs/TopNav.tsx')).toContain('{!phoneLayoutOn() && <SignAsHost />}');
    for (const f of ['./useSignLinks.ts', '../bappFrame/BappLinkPage.tsx', './signAs.ts'])
      expect(src(f)).not.toContain('switchAccount(');
    expect(src('./SignAsHost.tsx')).not.toContain('dangerouslySetInnerHTML');
  });
});
