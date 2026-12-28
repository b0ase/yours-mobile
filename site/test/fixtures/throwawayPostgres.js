// A throwaway Postgres for tests, never a real database: its own temporary folder, a socket in it, no network port. It
// uses the Postgres programs already on the machine (GitHub's runners have them) or those in PG_BIN.
import { SQL } from 'bun';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const complete = (bin) => ['initdb', 'pg_ctl', 'postgres'].every((p) => existsSync(join(bin, p)));

/** The folder with this machine's Postgres programs, or null. */
export const findPostgres = () => {
  if (process.env.PG_BIN) return process.env.PG_BIN;
  const roots = ['/usr/lib/postgresql', '/opt/homebrew/opt', '/usr/local/opt'];
  return (
    roots
      .flatMap((r) => (existsSync(r) ? readdirSync(r).map((n) => join(r, n, 'bin')) : []))
      .reverse()
      .find(complete) ?? null
  );
};

/** Starts it. `connect()` opens one more connection; `stop()` ends everything and removes the folder. */
export const startPostgres = (bin) => {
  // A socket's path may only be about 100 characters long, so not under the usual temporary folder.
  const dir = mkdtempSync('/tmp/paymail-pg-');
  const run = (prog, args) => execFileSync(join(bin, prog), args, { stdio: 'ignore' });
  run('initdb', ['-D', join(dir, 'd'), '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-sync']);
  run('pg_ctl', [
    ...['-D', join(dir, 'd'), '-l', join(dir, 'log'), '-w'],
    ...['-o', `-k ${dir} -c listen_addresses='' -c fsync=off -c deadlock_timeout=200ms`, 'start'],
  ]);
  const open = [];
  return {
    connect: () => {
      const sql = new SQL({
        ...{ adapter: 'postgres', path: join(dir, '.s.PGSQL.5432'), username: 'postgres', database: 'postgres' },
        ...{ max: 1, idleTimeout: 0, onnotice: () => undefined },
      });
      open.push(sql);
      return sql;
    },
    stop: async () => {
      await Promise.all(open.map((s) => s.close({ timeout: 1 }).catch(() => undefined)));
      try {
        run('pg_ctl', ['-D', join(dir, 'd'), '-m', 'immediate', 'stop']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
};
