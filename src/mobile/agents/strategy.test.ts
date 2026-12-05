import { beforeEach, describe, expect, test } from 'bun:test';
import { markAgentAccount, getAgentLog, appendAgentLog } from './agentAccounts';
import {
  checkAgentAction,
  checkRules,
  exampleStrategy,
  getPaperBook,
  loadStrategy,
  unloadStrategy,
  paperFill,
  parseStrategy,
  STRATEGY_FORMAT,
  type Strategy,
  type RuleState,
  type StrategyRules,
} from './strategy';
import { keepGlobals } from '../../testing/stubGlobals';

// bun runs every test file in one process: put back the globals this file swaps so they can't leak into the next.
keepGlobals('localStorage');

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};

const NOW = Date.UTC(2026, 9, 4, 12);
/** Token ids (`<txid>_<vout>`): what a rule names. */
const B0 = `${'b'.repeat(64)}_0`;
const ABC = `${'a'.repeat(64)}_0`;
const st = (p: Partial<RuleState> = {}): RuleState => ({ spentTodayUsd: 0, spentTotalUsd: 0, ...p });
const rules = (p: Partial<StrategyRules> = {}): StrategyRules => ({
  tokens: [B0],
  actions: ['buy'],
  maxPerTradeUsd: 2,
  ...p,
});

describe('strategy file', () => {
  test('the example round-trips', () => {
    const r = parseStrategy(JSON.stringify(exampleStrategy()));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.strategy).toEqual(exampleStrategy());
  });

  test('missing limits are reported, not defaulted', () => {
    const r = parseStrategy({
      format: STRATEGY_FORMAT,
      name: 'x',
      version: '1',
      goals: 'g',
      rules: { tokens: [], actions: ['buy', 'fly'] },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.join(' ')).toContain('rules.tokens');
      expect(r.errors.join(' ')).toContain('maxPerTradeUsd');
    }
    expect(parseStrategy('{nope').ok).toBe(false);
  });

  test('send needs a send list; unknown fields are dropped', () => {
    const base = {
      format: STRATEGY_FORMAT,
      name: 'x',
      version: '1',
      goals: 'g',
      rules: { tokens: ['BSV'], actions: ['send'], maxPerTradeUsd: 1 },
    };
    expect(parseStrategy(base).ok).toBe(false);
    const r = parseStrategy({ ...base, evil: 1, rules: { ...base.rules, sendTo: ['a@bwalletx.com'], widen: true } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect('evil' in r.strategy).toBe(false);
      expect('widen' in r.strategy.rules).toBe(false);
    }
  });
});

describe('rules', () => {
  test('action, token and per-trade limits', () => {
    expect(checkRules(rules(), { kind: 'buy', token: B0.toUpperCase(), usd: 2, priceUsd: 1 }, st()).ok).toBe(true);
    expect(checkRules(rules(), { kind: 'sell', token: B0, usd: 0 }, st())).toMatchObject({
      ok: false,
      rule: 'actions',
    });
    expect(checkRules(rules(), { kind: 'buy', token: ABC, usd: 1 }, st())).toMatchObject({
      ok: false,
      rule: 'tokens',
    });
    expect(checkRules(rules(), { kind: 'buy', token: B0, usd: 2.01 }, st())).toMatchObject({
      ok: false,
      rule: 'maxPerTradeUsd',
    });
    expect(checkRules(rules(), { kind: 'buy', token: B0, usd: -1 }, st()).ok).toBe(false);
  });

  test('day and total limits, price limits', () => {
    const r = rules({ maxPerDayUsd: 5, maxTotalUsd: 10, buyBelowUsd: 0.5 });
    expect(checkRules(r, { kind: 'buy', token: B0, usd: 2, priceUsd: 0.4 }, st({ spentTodayUsd: 4 }))).toMatchObject({
      rule: 'maxPerDayUsd',
    });
    expect(checkRules(r, { kind: 'buy', token: B0, usd: 2, priceUsd: 0.4 }, st({ spentTotalUsd: 9 }))).toMatchObject({
      rule: 'maxTotalUsd',
    });
    expect(checkRules(r, { kind: 'buy', token: B0, usd: 2, priceUsd: 0.6 }, st())).toMatchObject({
      rule: 'buyBelowUsd',
    });
    expect(checkRules(r, { kind: 'buy', token: B0, usd: 2 }, st())).toMatchObject({ rule: 'buyBelowUsd' });
    const s = rules({ actions: ['sell'], sellAboveUsd: 1 });
    expect(checkRules(s, { kind: 'sell', token: B0, usd: 0, priceUsd: 0.9 }, st())).toMatchObject({
      rule: 'sellAboveUsd',
    });
    expect(checkRules(s, { kind: 'sell', token: B0, usd: 0, priceUsd: 1 }, st()).ok).toBe(true);
  });

  test('send list and stop conditions', () => {
    const r = rules({ actions: ['send'], sendTo: ['Bob@bwalletx.com'] });
    expect(checkRules(r, { kind: 'send', token: B0, usd: 1, to: 'bob@bwalletx.com' }, st()).ok).toBe(true);
    expect(checkRules(r, { kind: 'send', token: B0, usd: 1, to: 'eve@x.com' }, st())).toMatchObject({
      rule: 'sendTo',
    });
    const stop = rules({ stop: { holdTokens: 100, downPct: 30 } });
    expect(checkRules(stop, { kind: 'buy', token: B0, usd: 1 }, st({ holding: 100 }))).toMatchObject({
      rule: 'stop',
    });
    expect(
      checkRules(stop, { kind: 'buy', token: B0, usd: 1 }, st({ startValueUsd: 100, valueUsd: 70 })),
    ).toMatchObject({ rule: 'stop' });
    expect(checkRules(stop, { kind: 'buy', token: B0, usd: 1 }, st({ startValueUsd: 100, valueUsd: 71 })).ok).toBe(
      true,
    );
  });
});

describe('paper mode', () => {
  test('fills use pretend cash and holdings', () => {
    const b0 = { cashUsd: 10, tokens: {}, spentUsd: 0 };
    const b1 = paperFill(b0, { kind: 'buy', token: ABC, usd: 4, priceUsd: 0.5 });
    expect(b1).toMatchObject({ ok: true, book: { cashUsd: 6, tokens: { [ABC]: 8 }, spentUsd: 4 } });
    if (!b1.ok) return;
    expect(paperFill(b1.book, { kind: 'buy', token: ABC, usd: 7, priceUsd: 1 }).ok).toBe(false);
    expect(paperFill(b1.book, { kind: 'sell', token: ABC, usd: 0, amount: 8, priceUsd: 1 })).toMatchObject({
      ok: true,
      book: { cashUsd: 14 },
    });
    expect(paperFill(b1.book, { kind: 'sell', token: ABC, usd: 0, amount: 9, priceUsd: 1 }).ok).toBe(false);
  });

  beforeEach(() => mem.clear());

  test('the gate fills paper trades, never asks to sign, and logs refusals with the rule', () => {
    markAgentAccount('1A', [], NOW);
    loadStrategy(
      '1A',
      { ...exampleStrategy(ABC), rules: rules({ tokens: [ABC], maxTotalUsd: 5 }) },
      'paper',
      undefined,
      NOW,
    );
    expect(checkAgentAction('1A', { kind: 'buy', token: ABC, usd: 2, priceUsd: 0.1 }, {}, NOW)).toEqual({
      ok: true,
      paper: true,
    });
    expect(getPaperBook('1A')).toMatchObject({ cashUsd: 98, tokens: { [ABC]: 20 } });
    checkAgentAction('1A', { kind: 'buy', token: ABC, usd: 2, priceUsd: 0.1 }, {}, NOW);
    expect(checkAgentAction('1A', { kind: 'buy', token: ABC, usd: 2, priceUsd: 0.1 }, {}, NOW)).toMatchObject({
      ok: false,
      rule: 'maxTotalUsd',
    });
    expect(getAgentLog('1A')[0]).toMatchObject({ action: 'refused', rule: 'maxTotalUsd', usd: 0 });
  });

  test('live mode passes allowed actions to be signed; no strategy = account checks only', () => {
    markAgentAccount('1B', [], NOW);
    expect(checkAgentAction('1B', { kind: 'sell', token: 'ANY', usd: 0 }, {}, NOW)).toEqual({ ok: true, paper: false });
    loadStrategy('1B', { ...exampleStrategy(ABC), rules: rules({ tokens: [ABC] }) }, 'live', undefined, NOW);
    expect(checkAgentAction('1B', { kind: 'buy', token: ABC, usd: 1 }, {}, NOW)).toEqual({ ok: true, paper: false });
    expect(checkAgentAction('1B', { kind: 'sell', token: 'ANY', usd: 0 }, {}, NOW).ok).toBe(false);
    expect(checkAgentAction('1Z', { kind: 'buy', token: ABC, usd: 1 }, {}, NOW)).toMatchObject({
      ok: false,
      reason: 'Not an agent account',
    });
  });

  test('live stop.holdTokens: unknown holdings refuse, enough holdings stop, fewer pass', () => {
    markAgentAccount('1C', [], NOW);
    loadStrategy(
      '1C',
      { ...exampleStrategy(ABC), rules: rules({ tokens: [ABC], stop: { holdTokens: 100 } }) },
      'live',
      undefined,
      NOW,
    );
    const buy = { kind: 'buy' as const, token: ABC, usd: 1 };
    expect(checkAgentAction('1C', buy, {}, NOW)).toMatchObject({ ok: false, rule: 'stop' });
    expect(checkAgentAction('1C', buy, { holding: 100 }, NOW)).toMatchObject({ ok: false, rule: 'stop' });
    expect(checkAgentAction('1C', buy, { holding: 99 }, NOW)).toEqual({ ok: true, paper: false });
  });
});

describe('tokens are pinned by id, never by ticker (b-Aware 523)', () => {
  const file = (tokens: string[]): Strategy => ({
    ...exampleStrategy(),
    rules: { ...exampleStrategy().rules, tokens },
  });
  const VEX = `${'c'.repeat(64)}_1`;
  const FAKE_VEX = `${'d'.repeat(64)}_0`;

  test('a namesake token with the same ticker and a different id is refused; the pinned id is allowed', () => {
    const r = rules({ tokens: [VEX] });
    expect(checkRules(r, { kind: 'buy', token: FAKE_VEX, ticker: 'VEX', usd: 1 }, st())).toMatchObject({
      ok: false,
      rule: 'tokens',
    });
    expect(checkRules(r, { kind: 'buy', token: VEX, ticker: 'VEX', usd: 1 }, st()).ok).toBe(true);
    expect(checkRules(r, { kind: 'buy', token: VEX.replace('_', '.').toUpperCase(), usd: 1 }, st()).ok).toBe(true);
    // A ticker in the request is never enough on its own.
    expect(checkRules(r, { kind: 'buy', token: 'VEX', usd: 1 }, st())).toMatchObject({ ok: false, rule: 'tokens' });
    expect(checkRules(r, { kind: 'buy', token: '$vex', ticker: 'VEX', usd: 1 }, st()).ok).toBe(false);
  });

  test('a ticker in a file is refused in plain words unless the wallet pins it; pinned tickers become ids', () => {
    const vex = parseStrategy(file(['VEX']));
    expect(vex.ok).toBe(false);
    if (!vex.ok) expect(vex.errors.join(' ')).toContain('"VEX" is only a ticker, and anyone can make another token');
    const mnee = parseStrategy(file(['$mnee', 'PNEE', VEX.toUpperCase()]));
    if (!mnee.ok) throw new Error(mnee.errors.join());
    expect(mnee.strategy.rules.tokens).toEqual([
      'ae59f3b898ec61acbdb6cc7a245fabeded0c094bf046f35206a3aec60ef88127_0',
      '1599c4e49a28c7791295f50613e1545aa9246dd592ae8b8f696b81916a475ae4_0',
      VEX,
    ]);
    const bsv = parseStrategy({
      ...file(['bsv']),
      rules: { ...file(['bsv']).rules, actions: ['send'], sendTo: ['a@b.c'] },
    });
    expect(bsv.ok && bsv.strategy.rules.tokens).toEqual(['BSV']);
  });

  test('"BSV" only covers sends', () => {
    const r = rules({ tokens: ['BSV'], actions: ['send', 'buy'], sendTo: ['a@b.c'] });
    expect(checkRules(r, { kind: 'send', token: 'BSV', usd: 1, to: 'a@b.c' }, st()).ok).toBe(true);
    expect(checkRules(r, { kind: 'buy', token: 'BSV', usd: 1 }, st())).toMatchObject({ ok: false, rule: 'tokens' });
    expect(checkRules(r, { kind: 'buy', token: FAKE_VEX, ticker: 'BSV', usd: 1 }, st()).ok).toBe(false);
  });

  test('an old ticker-only strategy fails closed and says it needs re-approving', () => {
    markAgentAccount('1T', [], NOW);
    // Stored before pinning existed: loadStrategy takes it as is, the gate refuses every action.
    loadStrategy('1T', file(['VEX']), 'live', undefined, NOW);
    for (const token of [VEX, FAKE_VEX, 'VEX']) {
      const g = checkAgentAction('1T', { kind: 'buy', token, ticker: 'VEX', usd: 1 }, { holding: 0 }, NOW);
      expect(g).toMatchObject({ ok: false, rule: 'tokens' });
      if (!g.ok) expect(g.reason).toContain('needs re-approving');
    }
    // A mix of an id and a ticker is still refused: the ticker could be a namesake.
    expect(checkRules(rules({ tokens: [VEX, 'NPG'] }), { kind: 'buy', token: VEX, usd: 1 }, st())).toMatchObject({
      ok: false,
      rule: 'tokens',
    });
    expect(getAgentLog('1T')[0]).toMatchObject({ action: 'refused', rule: 'tokens' });
  });

  test('paper holdings count the pinned id only', () => {
    markAgentAccount('1P', [], NOW);
    loadStrategy('1P', file([VEX]), 'paper', undefined, NOW);
    expect(checkAgentAction('1P', { kind: 'buy', token: VEX, usd: 1, priceUsd: 0.0001 }, {}, NOW)).toEqual({
      ok: true,
      paper: true,
    });
    expect(getPaperBook('1P').tokens).toEqual({ [VEX]: 10_000 });
    expect(checkAgentAction('1P', { kind: 'buy', token: FAKE_VEX, ticker: 'VEX', usd: 1 }, {}, NOW).ok).toBe(false);
  });
});

describe('strategy spend ledger (b-Aware: refusal floods must not reset strategy caps)', () => {
  beforeEach(() => mem.clear());
  const spend = (id: string, usd: number, at: number) =>
    appendAgentLog(id, { at, action: 'buy', detail: `Bought for $${usd}`, usd });
  const load = (id: string, at: number) =>
    loadStrategy(
      id,
      {
        ...exampleStrategy(ABC),
        rules: rules({ tokens: [ABC], maxPerTradeUsd: 5, maxPerDayUsd: 5, maxTotalUsd: 8 }),
      },
      'live',
      undefined,
      at,
    );
  const buy = (usd: number) => ({ kind: 'buy' as const, token: ABC, usd });

  test('600 refusals (distinct and repeated) leave per-day and total limits holding', () => {
    markAgentAccount('1L', [], NOW);
    load('1L', NOW);
    spend('1L', 4, NOW + 1);
    for (let i = 0; i < 300; i++) checkAgentAction('1L', { kind: 'sell', token: `X${i}`, usd: 0 }, {}, NOW + 2 + i);
    for (let i = 0; i < 300; i++) checkAgentAction('1L', { kind: 'sell', token: 'SAME', usd: 0 }, {}, NOW + 400 + i);
    expect(getAgentLog('1L').length).toBeLessThanOrEqual(500);
    expect(getAgentLog('1L')[0]).toMatchObject({ action: 'refused', repeat: 300 });
    expect(checkAgentAction('1L', buy(2), {}, NOW + 800)).toMatchObject({ ok: false, rule: 'maxPerDayUsd' });
    // Even with the log wiped entirely, the ledger still holds both limits.
    mem.delete('bwallet.agentLog.1L');
    expect(checkAgentAction('1L', buy(2), {}, NOW + 801)).toMatchObject({ ok: false, rule: 'maxPerDayUsd' });
    const tomorrow = NOW + 86_400_000;
    spend('1L', 4, tomorrow);
    mem.delete('bwallet.agentLog.1L');
    expect(checkAgentAction('1L', buy(1), {}, tomorrow + 1)).toMatchObject({ ok: false, rule: 'maxTotalUsd' });
  });

  test('reloading a strategy does NOT reset the ledger (b-Aware 315); unloading does', () => {
    markAgentAccount('1R', [], NOW);
    load('1R', NOW);
    spend('1R', 5, NOW + 1);
    mem.delete('bwallet.agentLog.1R');
    expect(checkAgentAction('1R', buy(1), {}, NOW + 2)).toMatchObject({ ok: false, rule: 'maxPerDayUsd' });
    const later = NOW + 86_400_000;
    load('1R', later);
    expect(checkAgentAction('1R', buy(5), {}, later + 1)).toMatchObject({ ok: false, rule: 'maxTotalUsd' });
    unloadStrategy('1R', later + 2);
    load('1R', later + 3);
    expect(checkAgentAction('1R', buy(5), {}, later + 4)).toEqual({ ok: true, paper: false });
  });
});
