import { describe, expect, test } from 'bun:test';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHotfix } from './buildHotfix';

const repo = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'bwx-hotfix-'));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(k)) delete env[k as keyof typeof env];
  const run = (cmd: string) =>
    execSync(cmd, { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  const commit = (file: string, body: string) => {
    writeFileSync(join(cwd, file), body);
    run(`git add -A && git commit -qm ${file}`);
  };
  run('git init -q -b main && git config user.name t && git config user.email t@example.com');
  commit('package.json', '{\n"version": "1.0.0"\n}\n');
  run('git checkout -qb release');
  commit('package.json', '{\n"version": "1.0.1"\n}\n');
  return { run, commit };
};

// Made as this file loads, not inside the test: each is a dozen git commands, slow to start on a busy machine.
const bumped = repo();
const merged = repo();
merged.run('git checkout -q main && git merge -q --no-ff -m merge release');

describe('buildHotfix', () => {
  test('the bump commit and the merge of its PR are both the release', () => {
    expect(buildHotfix(bumped.run)).toBe('');
    expect(merged.run('git rev-list --count HEAD')).toBe('3');
    expect(buildHotfix(merged.run)).toBe('');
  });
  test('a later change is still a hotfix, and so is a merge that brings other work', () => {
    const { run, commit } = repo();
    run('git checkout -q main');
    commit('other.txt', 'x');
    run('git merge -q --no-ff -m merge release');
    expect(buildHotfix(run)).toBe(run('git rev-parse --short=7 HEAD'));
    commit('fix.txt', 'y');
    expect(buildHotfix(run)).toBe(run('git rev-parse --short=7 HEAD'));
  });
  test('republish drops the label only for the version it names', () => {
    const { run, commit } = repo();
    commit('fix.txt', 'y');
    expect(buildHotfix(run, { republish: '1.0.1', version: '1.0.1' })).toBe('');
    expect(() => buildHotfix(run, { republish: '1.0.0', version: '1.0.1' })).toThrow(/BWX_REPUBLISH/);
  });
});
