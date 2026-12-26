/**
 * The hotfix part of the version label, worked out when a build is stamped (vite.config.base.ts).
 *
 * The release commit is the last one that changed package.json's "version" line. '' (a plain release label) when HEAD
 * is that commit, or when HEAD has exactly the same files: merging the bump PR makes a new commit with nothing new in
 * it, and the Mac app built from it was labelled "hotfix" (5.2.80, 25 Dec 2026). Any other HEAD is a build between
 * releases and gets its short commit.
 *
 * `republish` (BWX_REPUBLISH=<version>) is for replacing a published download under the same version on purpose; it
 * must name the version being built, so one left set in a shell can't hide a later hotfix. The full commit is always
 * in Settings.
 */
export const buildHotfix = (run: (cmd: string) => string, opts: { republish?: string; version?: string } = {}) => {
  if (opts.republish) {
    if (opts.republish !== opts.version) {
      throw new Error(`BWX_REPUBLISH is ${opts.republish} but package.json is ${opts.version ?? 'unknown'}`);
    }
    return '';
  }
  try {
    const head = run('git rev-parse --short=7 HEAD');
    const release = run(`git log -1 -G'"version"' --format=%h --abbrev=7 -- package.json`);
    if (!head || !release) return '';
    if (head.startsWith(release) || release.startsWith(head)) return '';
    return run(`git rev-parse ${release}^{tree}`) === run('git rev-parse HEAD^{tree}') ? '' : head;
  } catch {
    return '';
  }
};
