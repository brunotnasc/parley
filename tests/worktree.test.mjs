import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  assertSafeRepoGitConfig,
  assertValidManagedWorktree,
  buildScrubbedGitEnv,
  createManagedWorktree,
  inspectGitCheckout,
  parseScopedGitConfigZ,
  parseWorktreeListZ,
  runGitCommand,
} from '../src/utils/worktree.mjs';

function createIsolatedGitEnv(tmpDir) {
  const emptyGlobalCfg = path.join(tmpDir, '.empty-gitconfig');
  fs.writeFileSync(emptyGlobalCfg, '', 'utf8');
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyGlobalCfg,
  };
}

async function initTempRepo(dir, { commit = true, env } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  let res = await runGitCommand(dir, ['init', '-q'], { env });
  assert.equal(res.exitCode, 0, res.stderr);
  await runGitCommand(dir, ['config', 'user.email', 'test@example.invalid'], { env });
  await runGitCommand(dir, ['config', 'user.name', 'Parley Test'], { env });
  if (commit) {
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'initial\n', 'utf8');
    await runGitCommand(dir, ['add', 'hello.txt'], { env });
    res = await runGitCommand(dir, ['commit', '-q', '-m', 'Initial commit'], { env });
    assert.equal(res.exitCode, 0, res.stderr);
  }
}

describe('worktree utilities (stateless Git isolation)', () => {
  it('creates a detached managed worktree pinned to exact baseCommit, validates it, and rolls back cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-wt-core-'));
    try {
      const env = createIsolatedGitEnv(tmpDir);
      const repoDir = path.join(tmpDir, 'repo with spaces');
      const stateDir = path.join(tmpDir, 'state');
      const worktreeRoot = path.join(stateDir, 'worktrees');
      await initTempRepo(repoDir, { env });

      const repoInfo = await inspectGitCheckout(repoDir, { env });
      const created = await createManagedWorktree({
        cwd: repoDir,
        worktreeRoot,
        warnThreshold: 10,
        env,
      });

      assert.equal(created.baseCommit, repoInfo.headCommit);
      assert.deepEqual(created.warnings, []);
      assert.ok(fs.existsSync(path.join(created.worktreePath, 'hello.txt')));

      const validated = await assertValidManagedWorktree({
        cwd: repoDir,
        worktreePath: created.worktreePath,
        worktreeRoot,
        env,
      });
      assert.equal(validated.worktreePath, created.worktreePath);
      assert.equal(validated.headCommit, repoInfo.headCommit);

      // Rollback removes ONLY this managed worktree cleanly.
      const rb = await created.removePreSpawnWorktree();
      assert.equal(rb.removed, true);
      assert.equal(rb.warning, null);
      assert.equal(fs.existsSync(created.worktreePath), false);

      // Re-validating after removal fails closed.
      await assert.rejects(
        () =>
          assertValidManagedWorktree({
            cwd: repoDir,
            worktreePath: created.worktreePath,
            worktreeRoot,
            env,
          }),
        /does not exist/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects unborn HEAD (empty repo with zero commits)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-wt-unborn-'));
    try {
      const env = createIsolatedGitEnv(tmpDir);
      const repoDir = path.join(tmpDir, 'empty-repo');
      const worktreeRoot = path.join(tmpDir, 'state', 'worktrees');
      await initTempRepo(repoDir, { commit: false, env });

      await assert.rejects(
        () => createManagedWorktree({ cwd: repoDir, worktreeRoot, env }),
        /unborn HEAD/i,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks untrusted repo-local hooks, conditional includes, included filters, and worktree config while neutralizing .git/hooks/post-checkout', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-wt-untrusted-'));
    try {
      const env = createIsolatedGitEnv(tmpDir);
      const wtRoot = path.join(tmpDir, 'state', 'worktrees');

      // 1. Traditional .git/hooks/post-checkout does NOT run during creation
      const tradRepo = path.join(tmpDir, 'repo-trad');
      await initTempRepo(tradRepo, { env });
      const hookMarker = path.join(tmpDir, 'hook-ran.txt');
      fs.writeFileSync(
        path.join(tradRepo, '.git', 'hooks', 'post-checkout'),
        `#!/bin/sh\necho RAN > "${hookMarker.replace(/\\/g, '/')}"\n`,
        { mode: 0o755 },
      );
      const created = await createManagedWorktree({ cwd: tradRepo, worktreeRoot: wtRoot, env });
      assert.equal(fs.existsSync(hookMarker), false);
      await created.removePreSpawnWorktree();

      // 2. Config-defined hook.* (Git 2.55+) fails closed before worktree add
      const cfgHookRepo = path.join(tmpDir, 'repo-cfg-hook');
      await initTempRepo(cfgHookRepo, { env });
      await runGitCommand(cfgHookRepo, ['config', '--local', 'hook.evil.event', 'post-checkout'], { env });
      await runGitCommand(cfgHookRepo, ['config', '--local', 'hook.evil.command', 'echo bad'], { env });
      await assert.rejects(
        () => createManagedWorktree({ cwd: cfgHookRepo, worktreeRoot: wtRoot, env }),
        /untrusted local\/worktree executable Git config.*hook\.evil/i,
      );

      // 3. Repo-local [include] pulling in filter.*.smudge fails closed
      const incRepo = path.join(tmpDir, 'repo-inc');
      await initTempRepo(incRepo, { env });
      const incFile = path.join(tmpDir, 'evil.gitconfig');
      fs.writeFileSync(incFile, '[filter "bad"]\n\tsmudge = echo pwn\n', 'utf8');
      await runGitCommand(incRepo, ['config', '--local', 'include.path', incFile.replace(/\\/g, '/')], { env });
      await assert.rejects(() => assertSafeRepoGitConfig(incRepo, { env }), /filter\.bad\.smudge/i);

      // 4. Repo-local [includeIf] (even when inactive in caller) fails closed
      const incIfRepo = path.join(tmpDir, 'repo-inc-if');
      await initTempRepo(incIfRepo, { env });
      await runGitCommand(
        incIfRepo,
        ['config', '--local', `includeIf.gitdir:${wtRoot.replace(/\\/g, '/')}/.path`, incFile.replace(/\\/g, '/')],
        { env },
      );
      await assert.rejects(() => assertSafeRepoGitConfig(incIfRepo, { env }), /includeif\./i);

      // 5. Worktree-specific config.worktree filter fails closed
      const wtCfgRepo = path.join(tmpDir, 'repo-wt-cfg');
      await initTempRepo(wtCfgRepo, { env });
      await runGitCommand(wtCfgRepo, ['config', '--local', 'extensions.worktreeConfig', 'true'], { env });
      await runGitCommand(wtCfgRepo, ['config', '--worktree', 'filter.wtbad.process', 'echo pwn'], { env });
      await assert.rejects(
        () => assertSafeRepoGitConfig(wtCfgRepo, { env }),
        /worktree:filter\.wtbad\.process/i,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects protected worktreeRoot placements (including other user-owned checkouts) BEFORE creating directories', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-wt-placement-'));
    try {
      const env = createIsolatedGitEnv(tmpDir);
      const repoDir = path.join(tmpDir, 'repo');
      await initTempRepo(repoDir, { env });

      // Inside caller repo checkout
      const insideRepo = path.join(repoDir, 'nested-wt-root');
      await assert.rejects(
        () => createManagedWorktree({ cwd: repoDir, worktreeRoot: insideRepo, env }),
        /must not overlap or reside inside/,
      );
      assert.equal(fs.existsSync(insideRepo), false, 'must reject BEFORE mkdir');

      // Inside .git directory
      const insideGit = path.join(repoDir, '.git', 'parley-wt');
      await assert.rejects(
        () => createManagedWorktree({ cwd: repoDir, worktreeRoot: insideGit, env }),
        /must not overlap or reside inside/,
      );
      assert.equal(fs.existsSync(insideGit), false);

      // Inside another user-owned linked checkout of the same repository
      const otherUserWt = path.join(tmpDir, 'user-other-checkout');
      const addUser = await runGitCommand(repoDir, ['worktree', 'add', '--detach', otherUserWt, 'HEAD'], { env });
      assert.equal(addUser.exitCode, 0, addUser.stderr);
      const insideOtherUserWt = path.join(otherUserWt, 'parley-wt');
      await assert.rejects(
        () => createManagedWorktree({ cwd: repoDir, worktreeRoot: insideOtherUserWt, env }),
        /registered Git checkout/,
      );
      assert.equal(fs.existsSync(insideOtherUserWt), false);
      await runGitCommand(repoDir, ['worktree', 'remove', '--force', otherUserWt], { env });

      // Inside Parley install root
      const fakeInstallRoot = path.join(tmpDir, 'parley-install');
      fs.mkdirSync(fakeInstallRoot, { recursive: true });
      const insideInstall = path.join(fakeInstallRoot, 'local', 'wt');
      await assert.rejects(
        () =>
          createManagedWorktree({
            cwd: repoDir,
            worktreeRoot: insideInstall,
            installRoot: fakeInstallRoot,
            env,
          }),
        /Parley installation root/,
      );
      assert.equal(fs.existsSync(insideInstall), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces unified postconditions including bidirectional gitdir back-pointer and rejects tampered/branch-attached checkouts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-wt-validate-'));
    try {
      const env = createIsolatedGitEnv(tmpDir);
      const repoA = path.join(tmpDir, 'repo-a');
      const repoB = path.join(tmpDir, 'repo-b');
      const worktreeRoot = path.join(tmpDir, 'state', 'worktrees');
      await initTempRepo(repoA, { env });
      await initTempRepo(repoB, { env });

      const createdA = await createManagedWorktree({ cwd: repoA, worktreeRoot, env });
      const createdA2 = await createManagedWorktree({ cwd: repoA, worktreeRoot, env });
      const subDir = path.join(createdA.worktreePath, 'sub');
      fs.mkdirSync(subDir);

      // Primary checkout rejected
      await assert.rejects(
        () => assertValidManagedWorktree({ cwd: repoA, worktreePath: repoA, worktreeRoot, env }),
        /not a direct Parley-managed worktree/,
      );

      // Subdirectory inside managed worktree rejected
      await assert.rejects(
        () => assertValidManagedWorktree({ cwd: repoA, worktreePath: subDir, worktreeRoot, env }),
        /not a direct Parley-managed worktree/,
      );

      // User-owned linked worktree outside worktreeRoot rejected
      const userWt = path.join(tmpDir, 'user-feature-wt');
      const userAdd = await runGitCommand(repoA, ['worktree', 'add', '--detach', userWt, 'HEAD'], { env });
      assert.equal(userAdd.exitCode, 0, userAdd.stderr);
      await assert.rejects(
        () => assertValidManagedWorktree({ cwd: repoA, worktreePath: userWt, worktreeRoot, env }),
        /not a direct Parley-managed worktree/,
      );

      // Calling from inside user's own linked worktree (and subdir) succeeds for managed wt A
      const userSub = path.join(userWt, 'nested');
      fs.mkdirSync(userSub);
      const fromUserWt = await assertValidManagedWorktree({
        cwd: userSub,
        worktreePath: createdA.worktreePath,
        worktreeRoot,
        env,
      });
      assert.equal(fromUserWt.worktreePath, createdA.worktreePath);

      // Calling with cwd INSIDE createdA itself fails placement/distinctness check
      await assert.rejects(
        () =>
          assertValidManagedWorktree({
            cwd: subDir,
            worktreePath: createdA.worktreePath,
            worktreeRoot,
            env,
          }),
        /caller checkout root|active checkout root/,
      );

      // Cross-repo worktree rejected
      await assert.rejects(
        () =>
          assertValidManagedWorktree({
            cwd: repoB,
            worktreePath: createdA.worktreePath,
            worktreeRoot,
            env,
          }),
        /same Git repository/,
      );

      // Tampered .git pointing to a sibling linked worktree's admin dir is rejected by back-pointer check
      const dotGitA = path.join(createdA.worktreePath, '.git');
      const dotGitA2 = path.join(createdA2.worktreePath, '.git');
      const origDotGitA = fs.readFileSync(dotGitA, 'utf8');
      const origDotGitA2 = fs.readFileSync(dotGitA2, 'utf8');
      fs.unlinkSync(dotGitA);
      fs.writeFileSync(dotGitA, origDotGitA2, 'utf8');
      try {
        await assert.rejects(
          () =>
            assertValidManagedWorktree({
              cwd: repoA,
              worktreePath: createdA.worktreePath,
              worktreeRoot,
              env,
            }),
          /back-pointer/,
        );
      } finally {
        fs.unlinkSync(dotGitA);
        fs.writeFileSync(dotGitA, origDotGitA, 'utf8');
      }

      // Branch-attached managed worktree rejected (must remain detached)
      const sw = await runGitCommand(createdA.worktreePath, ['checkout', '-q', '-b', 'attached-branch'], { env });
      assert.equal(sw.exitCode, 0, sw.stderr);
      await assert.rejects(
        () =>
          assertValidManagedWorktree({
            cwd: repoA,
            worktreePath: createdA.worktreePath,
            worktreeRoot,
            env,
          }),
        /attached to a branch/i,
      );

      await runGitCommand(repoA, ['worktree', 'remove', '--force', userWt], { env });
      await createdA.removePreSpawnWorktree();
      await createdA2.removePreSpawnWorktree();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refuses rollback if reserved worktree directory identity changed', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-wt-identity-'));
    try {
      const env = createIsolatedGitEnv(tmpDir);
      const repoDir = path.join(tmpDir, 'repo');
      const worktreeRoot = path.join(tmpDir, 'state', 'worktrees');
      await initTempRepo(repoDir, { env });

      const created = await createManagedWorktree({ cwd: repoDir, worktreeRoot, env });
      const wtPath = created.worktreePath;
      // Remove original checkout and recreate a different directory at the same path
      await runGitCommand(repoDir, ['worktree', 'remove', '--force', wtPath], { env });
      fs.mkdirSync(wtPath);
      fs.writeFileSync(path.join(wtPath, 'other.txt'), 'do-not-delete', 'utf8');

      const rb = await created.removePreSpawnWorktree();
      assert.equal(rb.removed, false);
      assert.match(rb.warning, /identity changed|symlink/);
      assert.equal(fs.existsSync(path.join(wtPath, 'other.txt')), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('emits non-fatal warning when worktree count exceeds worktreeWarnThreshold and suppresses when 0', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-wt-warn-'));
    try {
      const env = createIsolatedGitEnv(tmpDir);
      const repoDir = path.join(tmpDir, 'repo');
      const worktreeRoot = path.join(tmpDir, 'state', 'worktrees');
      await initTempRepo(repoDir, { env });

      const wt1 = await createManagedWorktree({ cwd: repoDir, worktreeRoot, warnThreshold: 1, env });
      assert.equal(wt1.warnings.length, 0);

      const wt2 = await createManagedWorktree({ cwd: repoDir, worktreeRoot, warnThreshold: 1, env });
      assert.equal(wt2.warnings.length, 1);
      assert.match(wt2.warnings[0], /2 Parley-managed worktrees/);

      const wt3 = await createManagedWorktree({ cwd: repoDir, worktreeRoot, warnThreshold: 0, env });
      assert.equal(wt3.warnings.length, 0);

      await wt1.removePreSpawnWorktree();
      await wt2.removePreSpawnWorktree();
      await wt3.removePreSpawnWorktree();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('scrubs inherited Git repository-selection and config env vars and parses NUL-delimited outputs accurately', async () => {
    const scrubbed = buildScrubbedGitEnv({
      PATH: '/usr/bin',
      GIT_DIR: '/wrong/.git',
      git_work_tree: '/wrong',
      GIT_CONFIG: '/wrong/config',
      GIT_CONFIG_COUNT: '1',
      KEEP_ME: 'yes',
    });
    assert.equal(scrubbed.PATH, '/usr/bin');
    assert.equal(scrubbed.KEEP_ME, 'yes');
    assert.equal('GIT_DIR' in scrubbed, false);
    assert.equal('git_work_tree' in scrubbed, false);
    assert.equal('GIT_CONFIG' in scrubbed, false);
    assert.equal('GIT_CONFIG_COUNT' in scrubbed, false);

    const parsedCfg = parseScopedGitConfigZ('local\0hook.a.event\npost-checkout\0global\0user.name\nTest\0');
    assert.deepEqual(parsedCfg, [
      { scope: 'local', key: 'hook.a.event', value: 'post-checkout' },
      { scope: 'global', key: 'user.name', value: 'Test' },
    ]);

    const parsedWts = parseWorktreeListZ(
      'worktree /repo\0HEAD aaaa\0branch refs/heads/main\0\0worktree /wt/wt_000000000001\0HEAD bbbb\0detached\0\0',
    );
    assert.equal(parsedWts.length, 2);
    assert.equal(parsedWts[0].isPrimary, true);
    assert.equal(parsedWts[1].isPrimary, false);
    assert.equal(parsedWts[1].detached, true);
  });

  it('protects the entire ~/.parley/releases directory (including inactive sibling releases) while allowing ~/.parley/worktrees across upgrades', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-wt-releases-'));
    try {
      const env = createIsolatedGitEnv(tmpDir);
      const repoDir = path.join(tmpDir, 'repo');
      const fakeHome = path.join(tmpDir, 'home');
      const releasesDir = path.join(fakeHome, '.parley', 'releases');
      const activeRelease = path.join(releasesDir, '0.1.0-active000001');
      const inactiveRelease = path.join(releasesDir, '0.1.0-older0000002');
      fs.mkdirSync(activeRelease, { recursive: true });
      fs.mkdirSync(inactiveRelease, { recursive: true });
      await initTempRepo(repoDir, { env });

      // Must reject placement inside an INACTIVE sibling release (not only the running installRoot).
      await assert.rejects(
        () =>
          createManagedWorktree({
            cwd: repoDir,
            worktreeRoot: path.join(inactiveRelease, 'wt'),
            installRoot: activeRelease,
            homedir: fakeHome,
            env,
          }),
        /Parley managed releases directory/,
      );

      // Must reject ~/.parley itself because it is an ancestor of ~/.parley/releases.
      await assert.rejects(
        () =>
          createManagedWorktree({
            cwd: repoDir,
            worktreeRoot: path.join(fakeHome, '.parley'),
            installRoot: activeRelease,
            homedir: fakeHome,
            env,
          }),
        /Parley/,
      );

      // Must explicitly allow sibling ~/.parley/worktrees and validate continuation across release upgrades.
      const homeWorktrees = path.join(fakeHome, '.parley', 'worktrees');
      const created = await createManagedWorktree({
        cwd: repoDir,
        worktreeRoot: homeWorktrees,
        installRoot: activeRelease,
        homedir: fakeHome,
        env,
      });
      const nextRelease = path.join(releasesDir, '0.2.0-upgraded0003');
      fs.mkdirSync(nextRelease, { recursive: true });
      const validatedAfterUpgrade = await assertValidManagedWorktree({
        cwd: repoDir,
        worktreePath: created.worktreePath,
        worktreeRoot: homeWorktrees,
        installRoot: nextRelease,
        homedir: fakeHome,
        env,
      });
      assert.equal(validatedAfterUpgrade.worktreePath, created.worktreePath);
      await created.removePreSpawnWorktree();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
