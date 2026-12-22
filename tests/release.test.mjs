import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  BASELINE_FILE_REL_PATH,
  deriveBaselineTarballUrl,
  loadBaselineRelease,
  validateBaselineRecord,
} from '../scripts/baseline.mjs';
import {
  assertMinNpmVersion,
  assertOidcDistTagNpmVersion,
  checkRegistryPrePublish,
  compareSemver,
  computeFileIntegrity,
  createNpmRunner,
  isValidCalendarDate,
  mergeChangelogBodies,
  parseChangelog,
  parseFlags,
  parseSemver,
  prepareRelease,
  pruneSupersededNextDistTag,
  resolveEffectiveNpmRegistry,
  runReleaseCli,
  syncGitHubRelease,
  tagRelease,
  verifyRegistryPublished,
  verifyRelease,
} from '../scripts/release.mjs';
import {
  acquireBaselineTarball,
  assertCleanTarballEntries,
  assertSafePackageManifest,
  BASELINE_RELEASE,
  buildIsolatedFixtureGitEnv,
  computeTarballIntegrity,
  initIsolatedFixtureRepo,
  parseVerifyPackArgs,
  readTarballEntries,
  verifyExternalTarball,
  verifyTarballIntegrity,
} from '../scripts/verify-pack.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function runGit(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    env: buildIsolatedFixtureGitEnv(process.env, path.dirname(cwd)),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

function createFixtureRepo({
  version = '0.1.0',
  pluginVersion = version,
  baselineVersion = '0.1.0',
  baselineIntegrity = `sha512-${Buffer.alloc(64, 0x10).toString('base64')}`,
  changelog = null,
  withOrigin = false,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-release-test-'));
  const repoDir = path.join(root, 'repo');
  const originDir = path.join(root, 'origin.git');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'hosts', 'antigravity', 'plugins', 'parley'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });

  const pkg = {
    name: '@brunotnasc/parley',
    version,
    publishConfig: { access: 'public' },
    repository: {
      type: 'git',
      url: 'git+https://github.com/brunotnasc/parley.git',
    },
  };
  const plugin = {
    name: 'parley',
    displayName: 'Parley',
    version: pluginVersion,
  };
  const defaultChangelog = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '### Added',
    '- Automated OIDC release workflow.',
    '',
    '## [0.1.0] - 2026-12-13',
    '',
    '### Added',
    '- Initial public release.',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(repoDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'hosts', 'antigravity', 'plugins', 'parley', 'plugin.json'),
    `${JSON.stringify(plugin, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, 'CHANGELOG.md'), changelog ?? defaultChangelog, 'utf8');
  fs.writeFileSync(
    path.join(repoDir, BASELINE_FILE_REL_PATH),
    `${JSON.stringify({ version: baselineVersion, integrity: baselineIntegrity }, null, 2)}\n`,
    'utf8',
  );

  runGit(repoDir, ['init', '-b', 'master']);
  runGit(repoDir, ['config', 'user.name', 'Test Maintainer']);
  runGit(repoDir, ['config', 'user.email', 'test@example.com']);
  runGit(repoDir, ['config', 'commit.gpgsign', 'false']);
  runGit(repoDir, ['config', 'tag.gpgsign', 'false']);
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'Initial fixture commit']);

  if (withOrigin) {
    fs.mkdirSync(originDir, { recursive: true });
    runGit(originDir, ['init', '--bare']);
    runGit(repoDir, ['remote', 'add', 'origin', originDir]);
    runGit(repoDir, ['push', '-u', 'origin', 'master']);
  }

  return {
    root,
    repoDir,
    originDir,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function buildUstarEntry({
  name,
  prefix = '',
  typeflag = '0',
  content = Buffer.alloc(0),
  magic = 'ustar\0',
  corruptChecksum = false,
}) {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(header, 0, 0, Math.min(name.length, 100));
  Buffer.from('0000644\0', 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  const sizeOctal = `${content.length.toString(8).padStart(11, '0')}\0`;
  Buffer.from(sizeOctal, 'ascii').copy(header, 124);
  Buffer.from('14000000000\0', 'ascii').copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  Buffer.from(magic, 'utf8').copy(header, 257, 0, Math.min(magic.length, 6));
  Buffer.from('00', 'ascii').copy(header, 263);
  if (prefix) {
    Buffer.from(prefix, 'utf8').copy(header, 345, 0, Math.min(prefix.length, 155));
  }

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) {
    checksum += header[i];
  }
  if (corruptChecksum) checksum += 1;
  const chksumField = `${checksum.toString(8).padStart(6, '0')}\0 `;
  Buffer.from(chksumField, 'ascii').copy(header, 148);

  const paddedLen = Math.ceil(content.length / 512) * 512;
  const body = Buffer.alloc(paddedLen, 0);
  content.copy(body, 0);
  return Buffer.concat([header, body]);
}

function writeGzipTarball(filePath, entryBuffers, { terminatorBlocks = 2, truncateBytes = 0 } = {}) {
  const terminator = Buffer.alloc(terminatorBlocks * 512, 0);
  let tar = Buffer.concat([...entryBuffers, terminator]);
  if (truncateBytes > 0) {
    tar = tar.subarray(0, tar.length - truncateBytes);
  }
  fs.writeFileSync(filePath, zlib.gzipSync(tar));
}

describe('Release SemVer, calendar dates, CLI flag safety, and changelog parsing', () => {
  it('enforces strict SemVer, numeric prerelease precedence, safe integers, and rejects +build metadata', () => {
    assert.equal(compareSemver('0.1.1-rc.9', '0.1.1-rc.10'), -1);
    assert.equal(compareSemver('0.1.1-rc.10', '0.1.1'), -1);
    assert.equal(compareSemver('0.1.1-alpha.1', '0.1.1-alpha.beta'), -1);
    assert.equal(compareSemver('0.1.1-beta', '0.1.1-beta.2'), -1);
    assert.equal(parseSemver('0.1.1-rc.1').distTag, 'next');
    assert.equal(parseSemver('0.1.1').distTag, 'latest');

    assert.throws(() => parseSemver('0.1.1+build.1'), /\+build/);
    assert.throws(() => parseSemver('0.1.1-rc.01'), /prerelease identifier/);
    assert.throws(() => parseSemver('01.1.0'), /Invalid SemVer/);
    assert.throws(() => parseSemver('0.1.1-'), /Invalid SemVer/);
    assert.throws(() => parseSemver('9007199254740993.0.0'), /safe integer range/);
    assert.equal(parseSemver('11.5.1+ci', { allowBuildMetadata: true }).raw, '11.5.1');
  });

  it('rejects assigned values on boolean flags and duplicate flags without mutating repositories', async () => {
    assert.throws(() => parseFlags(['--push=false']), /Boolean flag "--push" does not accept a value/);
    assert.throws(() => parseFlags(['--push=0']), /Boolean flag "--push" does not accept a value/);
    assert.throws(() => parseFlags(['--commit=false']), /Boolean flag "--commit" does not accept a value/);
    assert.throws(() => parseFlags(['--keep-baseline=false']), /Boolean flag "--keep-baseline" does not accept a value/);
    assert.throws(() => parseFlags(['--dry-run=']), /Boolean flag "--dry-run" does not accept a value/);
    assert.throws(() => parseFlags(['--push', '--push']), /Duplicate flag "--push"/);
    assert.throws(
      () => parseFlags(['--date', '2026-12-21', '--date', '2026-12-22']),
      /Duplicate flag "--date"/,
    );

    // End-to-end CLI regression: malformed flags must not edit, commit, tag, or push.
    const fixture = createFixtureRepo({ withOrigin: true });
    try {
      runGit(fixture.repoDir, ['checkout', '-b', 'release/0.1.1']);
      const beforeHead = runGit(fixture.repoDir, ['rev-parse', 'HEAD']);

      await assert.rejects(
        () =>
          runReleaseCli(['prepare', '0.1.1', '--commit=false'], {
            repoRoot: fixture.repoDir,
            stdout: () => {},
          }),
        /Boolean flag "--commit" does not accept a value/,
      );
      await assert.rejects(
        () =>
          runReleaseCli(['prepare', '0.1.1', '--dry-run='], {
            repoRoot: fixture.repoDir,
            stdout: () => {},
          }),
        /Boolean flag "--dry-run" does not accept a value/,
      );
      assert.equal(runGit(fixture.repoDir, ['rev-parse', 'HEAD']), beforeHead);
      assert.equal(runGit(fixture.repoDir, ['status', '--porcelain']), '');

      runGit(fixture.repoDir, ['checkout', 'master']);
      await assert.rejects(
        () =>
          runReleaseCli(['tag', '--push=false'], {
            repoRoot: fixture.repoDir,
            stdout: () => {},
          }),
        /Boolean flag "--push" does not accept a value/,
      );
      await assert.rejects(
        () =>
          runReleaseCli(['tag', '--remote', '-bad'], {
            repoRoot: fixture.repoDir,
            stdout: () => {},
          }),
        /Unsafe Git remote name/,
      );
      assert.equal(runGit(fixture.repoDir, ['tag', '-l']), '');
      assert.equal(runGit(fixture.originDir, ['tag', '-l']), '');
    } finally {
      fixture.cleanup();
    }
  });

  it('validates real calendar dates and rejects duplicate headings, invalid dates, and misordered versions', () => {
    assert.equal(isValidCalendarDate('2024-02-29'), true);
    assert.equal(isValidCalendarDate('2026-12-21'), true);
    assert.equal(isValidCalendarDate('2026-02-29'), false);
    assert.equal(isValidCalendarDate('2026-02-30'), false);
    assert.equal(isValidCalendarDate('2026-13-01'), false);
    assert.equal(isValidCalendarDate('2026-1-01'), false);

    assert.throws(
      () => parseChangelog('# Changelog\n\n## [0.1.0] - 2026-12-13\n- x\n'),
      /\[Unreleased\]/,
    );
    assert.throws(
      () =>
        parseChangelog(
          '# Changelog\n\n## [Unreleased]\n\n## [0.1.1] - 2026-02-30\n- bad date\n',
        ),
      /Invalid calendar date/,
    );
    assert.throws(
      () =>
        parseChangelog(
          '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-12-13\n- a\n\n## [0.1.0] - 2026-12-12\n- b\n',
        ),
      /Duplicate CHANGELOG\.md heading/,
    );
    assert.throws(
      () =>
        parseChangelog(
          '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-12-13\n- a\n\n## [0.1.1] - 2026-12-14\n- b\n',
        ),
      /strictly descending SemVer order/,
    );
  });

  it('merges Keep-a-Changelog subsection bodies cleanly in canonical category order', () => {
    const merged = mergeChangelogBodies([
      '### Added\n- First feature.\n\n### Fixed\n- First fix.',
      '### Fixed\n- Second fix.\n\n### Security\n- Hardened check.',
      '### Added\n- Third feature.',
    ]);
    assert.equal(
      merged,
      [
        '### Added',
        '- First feature.',
        '- Third feature.',
        '',
        '### Fixed',
        '- First fix.',
        '- Second fix.',
        '',
        '### Security',
        '- Hardened check.',
      ].join('\n'),
    );
  });
});

describe('scripts/release.mjs prepare, verify, baseline automation, and tag workflows', () => {
  it('supports prepare (default edit-only, --dry-run, --commit), verify latest-section + baseline ordering, and RC -> RC -> stable promotion', async () => {
    const fixture = createFixtureRepo();
    try {
      // Refuses master branch and detached HEAD.
      await assert.rejects(
        () => prepareRelease({ repoRoot: fixture.repoDir, version: '0.1.1-rc.1', date: '2026-12-21' }),
        /Refusing to run "prepare" directly on master/,
      );

      const sha = runGit(fixture.repoDir, ['rev-parse', 'HEAD']);
      runGit(fixture.repoDir, ['checkout', '--detach', sha]);
      await assert.rejects(
        () => prepareRelease({ repoRoot: fixture.repoDir, version: '0.1.1-rc.1', date: '2026-12-21' }),
        /Detached HEAD/,
      );

      runGit(fixture.repoDir, ['checkout', '-b', 'release/0.1.1']);

      // --dry-run mutates nothing.
      const dry = await prepareRelease({
        repoRoot: fixture.repoDir,
        version: '0.1.1-rc.1',
        date: '2026-12-21',
        commit: true,
        dryRun: true,
      });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.committed, false);
      assert.equal(dry.baseline.updated, false);
      assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.repoDir, 'package.json'), 'utf8')).version, '0.1.0');
      assert.equal(runGit(fixture.repoDir, ['status', '--porcelain']), '');

      // Default prepare edits files without committing; 0.1.0 -> 0.1.1-rc.1 preserves 0.1.0 baseline without network.
      const rc1 = await prepareRelease({
        repoRoot: fixture.repoDir,
        version: '0.1.1-rc.1',
        date: '2026-12-21',
        fetchImpl: async () => {
          throw new Error('should not fetch when current === baseline');
        },
      });
      assert.equal(rc1.committed, false);
      assert.equal(rc1.distTag, 'next');
      assert.equal(rc1.isPrerelease, true);
      assert.equal(rc1.baseline.toVersion, '0.1.0');
      assert.ok(runGit(fixture.repoDir, ['status', '--porcelain']).includes('package.json'));

      // Verify passes on edited tree and extracts notes.
      const notesFile = path.join(fixture.root, 'rc1-notes.md');
      const verifiedRc1 = verifyRelease({
        repoRoot: fixture.repoDir,
        tag: 'v0.1.1-rc.1',
        notesOut: notesFile,
      });
      assert.equal(verifiedRc1.version, '0.1.1-rc.1');
      assert.equal(verifiedRc1.distTag, 'next');
      assert.equal(verifiedRc1.baselineVersion, '0.1.0');
      assert.match(fs.readFileSync(notesFile, 'utf8'), /Automated OIDC release workflow/);

      runGit(fixture.repoDir, ['add', '.']);
      runGit(fixture.repoDir, ['commit', '-m', 'Release 0.1.1-rc.1']);

      // verifyRelease rejects a historical version if a newer changelog section exists.
      const pkgPath = path.join(fixture.repoDir, 'package.json');
      const pluginPath = path.join(fixture.repoDir, 'hosts', 'antigravity', 'plugins', 'parley', 'plugin.json');
      const savedPkg = fs.readFileSync(pkgPath, 'utf8');
      const savedPlugin = fs.readFileSync(pluginPath, 'utf8');
      fs.writeFileSync(pkgPath, savedPkg.replace('0.1.1-rc.1', '0.1.0'), 'utf8');
      fs.writeFileSync(pluginPath, savedPlugin.replace('0.1.1-rc.1', '0.1.0'), 'utf8');
      assert.throws(
        () => verifyRelease({ repoRoot: fixture.repoDir }),
        /Latest CHANGELOG\.md section is "0\.1\.1-rc\.1", expected manifest version "0\.1\.0"/,
      );
      fs.writeFileSync(pkgPath, savedPkg, 'utf8');
      fs.writeFileSync(pluginPath, savedPlugin, 'utf8');

      // Preparing rc.2 with empty [Unreleased] fails.
      await assert.rejects(
        () => prepareRelease({ repoRoot: fixture.repoDir, version: '0.1.1-rc.2', date: '2026-12-22' }),
        /\[Unreleased\]" section is empty/,
      );

      // Add a fix under [Unreleased], prepare rc.2 with --commit (prerelease keeps 0.1.0 baseline without network).
      const clPath = path.join(fixture.repoDir, 'CHANGELOG.md');
      const withRc2Note = fs
        .readFileSync(clPath, 'utf8')
        .replace('## [Unreleased]\n', '## [Unreleased]\n\n### Fixed\n- Fix tarball check.\n');
      fs.writeFileSync(clPath, withRc2Note, 'utf8');
      runGit(fixture.repoDir, ['add', 'CHANGELOG.md']);
      runGit(fixture.repoDir, ['commit', '-m', 'Add rc2 changelog note']);

      const rc2 = await prepareRelease({
        repoRoot: fixture.repoDir,
        version: '0.1.1-rc.2',
        date: '2026-12-22',
        commit: true,
        fetchImpl: async () => {
          throw new Error('prerelease must not hit registry to advance baseline');
        },
      });
      assert.equal(rc2.committed, true);
      assert.equal(rc2.baseline.updated, false);
      assert.equal(runGit(fixture.repoDir, ['log', '-1', '--pretty=%s']), 'Release 0.1.1-rc.2');

      // Promote 0.1.1-rc.2 -> 0.1.1 with EMPTY [Unreleased]: rolls up rc.1 + rc.2 into 0.1.1 and keeps 0.1.0 baseline.
      const stableEmpty = await prepareRelease({
        repoRoot: fixture.repoDir,
        version: '0.1.1',
        date: '2026-12-23',
        dryRun: true,
        fetchImpl: async () => {
          throw new Error('RC promotion must keep prior stable baseline without network');
        },
      });
      assert.deepEqual(stableEmpty.promotedFromPrereleases, ['0.1.1-rc.1', '0.1.1-rc.2']);
      assert.equal(stableEmpty.baseline.toVersion, '0.1.0');
      assert.match(stableEmpty.notes, /Automated OIDC release workflow/);
      assert.match(stableEmpty.notes, /Fix tarball check/);

      // Add one more [Unreleased] change before promoting to 0.1.1 and commit it.
      const withFinalFix = fs
        .readFileSync(clPath, 'utf8')
        .replace('## [Unreleased]\n', '## [Unreleased]\n\n### Fixed\n- Polish release notes.\n');
      fs.writeFileSync(clPath, withFinalFix, 'utf8');
      runGit(fixture.repoDir, ['add', 'CHANGELOG.md']);
      runGit(fixture.repoDir, ['commit', '-m', 'Add final fix note']);

      const stable = await prepareRelease({
        repoRoot: fixture.repoDir,
        version: '0.1.1',
        date: '2026-12-23',
        commit: true,
      });
      assert.equal(stable.committed, true);
      assert.equal(stable.distTag, 'latest');
      assert.equal(stable.baseline.toVersion, '0.1.0');
      assert.deepEqual(stable.promotedFromPrereleases, ['0.1.1-rc.1', '0.1.1-rc.2']);
      assert.match(stable.notes, /Automated OIDC release workflow/);
      assert.match(stable.notes, /Fix tarball check/);
      assert.match(stable.notes, /Polish release notes/);

      const parsedCl = parseChangelog(fs.readFileSync(clPath, 'utf8'));
      assert.deepEqual(
        parsedCl.sections.map((s) => s.version),
        ['0.1.1', '0.1.0'],
      );
      assert.equal(parsedCl.unreleasedBody, '');
    } finally {
      fixture.cleanup();
    }
  });

  it('automatically advances scripts/verify-baseline.json on prepare from published stable versions and fails closed on errors', async () => {
    const integrity011 = `sha512-${Buffer.alloc(64, 0x11).toString('base64')}`;
    const integrity999 = `sha512-${Buffer.alloc(64, 0x99).toString('base64')}`;
    const fixture = createFixtureRepo({
      version: '0.1.1',
      baselineVersion: '0.1.0',
      changelog: [
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '### Fixed',
        '- Next patch fix.',
        '',
        '## [0.1.1] - 2026-12-22',
        '',
        '### Added',
        '- OIDC release automation.',
        '',
        '## [0.1.0] - 2026-12-13',
        '',
        '### Added',
        '- Initial public release.',
        '',
      ].join('\n'),
    });

    try {
      runGit(fixture.repoDir, ['checkout', '-b', 'release/0.1.2-rc.1']);
      const headBefore = runGit(fixture.repoDir, ['rev-parse', 'HEAD']);

      // verifyRelease rejects a baseline equal to a post-0.1.0 release version (must be strictly older).
      const baselinePath = path.join(fixture.repoDir, BASELINE_FILE_REL_PATH);
      const savedBaseline = fs.readFileSync(baselinePath, 'utf8');
      fs.writeFileSync(
        baselinePath,
        `${JSON.stringify({ version: '0.1.1', integrity: integrity011 }, null, 2)}\n`,
        'utf8',
      );
      assert.throws(
        () => verifyRelease({ repoRoot: fixture.repoDir }),
        /must be strictly older than release version "0\.1\.1"/,
      );
      fs.writeFileSync(baselinePath, savedBaseline, 'utf8');

      // Unpublished current version fails closed with ZERO file or git mutations.
      await assert.rejects(
        () =>
          prepareRelease({
            repoRoot: fixture.repoDir,
            version: '0.1.2-rc.1',
            date: '2026-12-25',
            fetchImpl: async () => ({
              ok: true,
              status: 200,
              json: async () => ({ 'dist-tags': { latest: '0.1.0' }, versions: {} }),
            }),
          }),
        /is not yet published on npm/,
      );
      assert.equal(runGit(fixture.repoDir, ['status', '--porcelain']), '');

      // Malformed registry metadata (wrong tarball URL) fails closed with zero mutations.
      await assert.rejects(
        () =>
          prepareRelease({
            repoRoot: fixture.repoDir,
            version: '0.1.2-rc.1',
            date: '2026-12-25',
            fetchImpl: async () => ({
              ok: true,
              status: 200,
              json: async () => ({
                'dist-tags': { latest: '0.1.1' },
                versions: {
                  '0.1.1': {
                    name: '@brunotnasc/parley',
                    version: '0.1.1',
                    dist: {
                      tarball: 'https://evil.example/parley-0.1.1.tgz',
                      integrity: integrity011,
                    },
                  },
                },
              }),
            }),
          }),
        /dist\.tarball/,
      );
      assert.equal(runGit(fixture.repoDir, ['status', '--porcelain']), '');

      // Network failure fails closed with zero mutations.
      await assert.rejects(
        () =>
          prepareRelease({
            repoRoot: fixture.repoDir,
            version: '0.1.2-rc.1',
            date: '2026-12-25',
            fetchImpl: async () => {
              throw new Error('ENETUNREACH');
            },
          }),
        /ENETUNREACH/,
      );
      assert.equal(runGit(fixture.repoDir, ['status', '--porcelain']), '');

      // --keep-baseline skips network fetch and retains 0.1.0 explicitly (still validates verify-baseline.json).
      const keptDry = await prepareRelease({
        repoRoot: fixture.repoDir,
        version: '0.1.2-rc.1',
        date: '2026-12-25',
        keepBaseline: true,
        dryRun: true,
        fetchImpl: async () => {
          throw new Error('must not fetch when keepBaseline is true');
        },
      });
      assert.equal(keptDry.baseline.updated, false);
      assert.equal(keptDry.baseline.keptExplicitly, true);
      assert.equal(keptDry.baseline.toVersion, '0.1.0');

      // Registry packument has latest=0.9.9, but prepare MUST resolve exact versions["0.1.1"] (never latest).
      const validFetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          'dist-tags': { latest: '0.9.9' },
          versions: {
            '0.1.1': {
              name: '@brunotnasc/parley',
              version: '0.1.1',
              dist: {
                tarball: deriveBaselineTarballUrl('0.1.1'),
                integrity: integrity011,
              },
            },
            '0.9.9': {
              name: '@brunotnasc/parley',
              version: '0.9.9',
              dist: {
                tarball: deriveBaselineTarballUrl('0.9.9'),
                integrity: integrity999,
              },
            },
          },
        }),
      });

      // --dry-run previews advancement to 0.1.1 without touching files or git.
      const advDry = await prepareRelease({
        repoRoot: fixture.repoDir,
        version: '0.1.2-rc.1',
        date: '2026-12-25',
        commit: true,
        dryRun: true,
        fetchImpl: validFetch,
      });
      assert.equal(advDry.baseline.updated, true);
      assert.equal(advDry.baseline.fromVersion, '0.1.0');
      assert.equal(advDry.baseline.toVersion, '0.1.1');
      assert.equal(advDry.baseline.integrity, integrity011);
      assert.equal(loadBaselineRelease({ repoRoot: fixture.repoDir }).version, '0.1.0');
      assert.equal(runGit(fixture.repoDir, ['rev-parse', 'HEAD']), headBefore);

      // Real prepare --commit advances scripts/verify-baseline.json to 0.1.1 and includes it in the commit!
      const advCommit = await prepareRelease({
        repoRoot: fixture.repoDir,
        version: '0.1.2-rc.1',
        date: '2026-12-25',
        commit: true,
        fetchImpl: validFetch,
      });
      assert.equal(advCommit.committed, true);
      assert.equal(advCommit.baseline.toVersion, '0.1.1');
      const reloaded = loadBaselineRelease({ repoRoot: fixture.repoDir });
      assert.equal(reloaded.version, '0.1.1');
      assert.equal(reloaded.integrity, integrity011);
      assert.equal(reloaded.url, deriveBaselineTarballUrl('0.1.1'));
      const committedFiles = runGit(fixture.repoDir, [
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '-r',
        'HEAD',
      ])
        .split(/\r?\n/)
        .sort();
      assert.deepEqual(committedFiles, [
        'CHANGELOG.md',
        'hosts/antigravity/plugins/parley/plugin.json',
        'package.json',
        'scripts/verify-baseline.json',
      ]);
      assert.equal(verifyRelease({ repoRoot: fixture.repoDir }).baselineVersion, '0.1.1');
    } finally {
      fixture.cleanup();
    }
  });

  it('enforces master sync, --no-follow-tags, actual failed push recovery, and remote safety', () => {
    const fixture = createFixtureRepo({
      version: '0.1.1',
      changelog: [
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '## [0.1.1] - 2026-12-21',
        '',
        '### Fixed',
        '- Patch release.',
        '',
        '## [0.1.0] - 2026-12-13',
        '',
        '### Added',
        '- Initial release.',
        '',
      ].join('\n'),
      withOrigin: true,
    });
    try {
      // Reject non-master and detached HEAD.
      runGit(fixture.repoDir, ['checkout', '-b', 'feature/test']);
      assert.throws(
        () => tagRelease({ repoRoot: fixture.repoDir }),
        /must be created post-merge on "master"/,
      );
      const headSha = runGit(fixture.repoDir, ['rev-parse', 'HEAD']);
      runGit(fixture.repoDir, ['checkout', '--detach', headSha]);
      assert.throws(() => tagRelease({ repoRoot: fixture.repoDir }), /Detached HEAD/);
      runGit(fixture.repoDir, ['checkout', 'master']);

      // Reject dirty working tree.
      fs.writeFileSync(path.join(fixture.repoDir, 'scratch.tmp'), 'dirty\n', 'utf8');
      assert.throws(() => tagRelease({ repoRoot: fixture.repoDir }), /Working tree is not clean/);
      fs.rmSync(path.join(fixture.repoDir, 'scratch.tmp'));

      // Reject unreachable remote, multiple push URLs, and option-like remote names.
      assert.throws(
        () => tagRelease({ repoRoot: fixture.repoDir, remote: 'nonexistent-remote' }),
        /Unable to resolve push URL for remote "nonexistent-remote"/,
      );
      assert.throws(
        () => tagRelease({ repoRoot: fixture.repoDir, remote: '--upload-pack=bad' }),
        /Unsafe Git remote name/,
      );

      const extraPushDir = path.join(fixture.root, 'extra-push.git');
      fs.mkdirSync(extraPushDir, { recursive: true });
      runGit(extraPushDir, ['init', '--bare']);
      runGit(fixture.repoDir, ['remote', 'set-url', '--add', '--push', 'origin', fixture.originDir]);
      runGit(fixture.repoDir, ['remote', 'set-url', '--add', '--push', 'origin', extraPushDir]);
      assert.throws(
        () => tagRelease({ repoRoot: fixture.repoDir }),
        /must have exactly one push URL \(found 2\)/,
      );
      runGit(fixture.repoDir, ['config', '--unset-all', 'remote.origin.pushurl']);

      // Reject diverged separate push URL (validates exact push destination, not fetch URL).
      runGit(fixture.repoDir, ['remote', 'set-url', '--push', 'origin', extraPushDir]);
      assert.throws(
        () => tagRelease({ repoRoot: fixture.repoDir }),
        /does not contain refs\/heads\/master/,
      );
      runGit(fixture.repoDir, ['config', '--unset-all', 'remote.origin.pushurl']);

      // Reject ahead/diverged local master.
      fs.writeFileSync(path.join(fixture.repoDir, 'extra.txt'), 'unpushed\n', 'utf8');
      runGit(fixture.repoDir, ['add', 'extra.txt']);
      runGit(fixture.repoDir, ['commit', '-m', 'Unpushed commit']);
      assert.throws(() => tagRelease({ repoRoot: fixture.repoDir }), /does not match origin\/master/);
      runGit(fixture.repoDir, ['push', 'origin', 'master']);

      // --dry-run creates no tag and mutates no refs.
      const dry = tagRelease({ repoRoot: fixture.repoDir, push: true, dryRun: true });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.createdLocalTag, false);
      assert.equal(dry.pushed, false);
      assert.equal(runGit(fixture.repoDir, ['tag', '-l']), '');

      // Reject existing lightweight local tag.
      runGit(fixture.repoDir, ['tag', 'v0.1.1']);
      assert.throws(
        () => tagRelease({ repoRoot: fixture.repoDir, push: true }),
        /not an annotated tag pointing to HEAD/,
      );
      runGit(fixture.repoDir, ['tag', '-d', 'v0.1.1']);

      // Create an unrelated local annotated tag and enable push.followTags=true to prove --no-follow-tags isolates it.
      runGit(fixture.repoDir, ['tag', '-a', 'v0.1.0-local-extra', '-m', 'Unrelated local annotated tag']);
      runGit(fixture.repoDir, ['config', 'push.followTags', 'true']);

      // Exercise an ACTUAL failed push via a bare-remote pre-receive hook, then recover cleanly.
      const preReceiveHook = path.join(fixture.originDir, 'hooks', 'pre-receive');
      fs.writeFileSync(preReceiveHook, '#!/bin/sh\necho "simulated push rejection" >&2\nexit 1\n', {
        encoding: 'utf8',
        mode: 0o755,
      });
      assert.throws(
        () => tagRelease({ repoRoot: fixture.repoDir, push: true }),
        /local annotated tag "v0\.1\.1" is preserved; re-run with --push/,
      );
      // Confirm local annotated tag exists, remote still lacks it.
      assert.equal(runGit(fixture.repoDir, ['cat-file', '-t', 'refs/tags/v0.1.1']), 'tag');
      assert.equal(runGit(fixture.originDir, ['tag', '-l']), '');
      fs.rmSync(preReceiveHook, { force: true });

      // Re-running without --push provides recovery hint.
      assert.throws(
        () => tagRelease({ repoRoot: fixture.repoDir }),
        /Re-run with --push to push it/,
      );

      // Re-running with --push recovers cleanly and pushes ONLY v0.1.1 (NOT v0.1.0-local-extra).
      const recovered = tagRelease({ repoRoot: fixture.repoDir, push: true });
      assert.equal(recovered.reusedLocalTag, true);
      assert.equal(recovered.pushed, true);
      assert.equal(runGit(fixture.originDir, ['tag', '-l']), 'v0.1.1');

      // Once present on remote, refuses to re-tag or overwrite.
      assert.throws(
        () => tagRelease({ repoRoot: fixture.repoDir, push: true }),
        /already exists on remote "origin"/,
      );
    } finally {
      fixture.cleanup();
    }
  });
});

describe('Registry pre-publish and post-publish verification helpers', () => {
  const integrityA = `sha512-${'A'.repeat(86)}==`;
  const integrityB = `sha512-${'B'.repeat(86)}==`;

  it('enforces minimum npm CLI version for OIDC Trusted Publishing', () => {
    assert.equal(assertMinNpmVersion('11.5.1'), '11.5.1');
    assert.equal(assertMinNpmVersion('12.2.3'), '12.2.3');
    assert.throws(() => assertMinNpmVersion('11.5.0'), /too old for OIDC Trusted Publishing/);
    assert.throws(() => assertMinNpmVersion('10.9.4'), /too old for OIDC Trusted Publishing/);
  });

  it('fails closed on malformed packuments, missing latest, wrong dist-tag, regressions, and conflicting integrity', async () => {
    const makeFetch = (payload) => async () => ({ ok: true, status: 200, json: async () => payload });

    // Empty / malformed packument fails closed.
    await assert.rejects(
      () =>
        checkRegistryPrePublish({
          version: '0.1.1',
          distTag: 'latest',
          isPrerelease: false,
          expectedIntegrity: integrityA,
          fetchImpl: makeFetch({}),
        }),
      /Malformed registry response/,
    );

    // Missing `dist-tags.latest` fails closed.
    await assert.rejects(
      () =>
        checkRegistryPrePublish({
          version: '0.1.1',
          distTag: 'latest',
          isPrerelease: false,
          expectedIntegrity: integrityA,
          fetchImpl: makeFetch({ 'dist-tags': {}, versions: {} }),
        }),
      /missing a valid "dist-tags\.latest" baseline/,
    );

    // Stable version under `next` rejected.
    await assert.rejects(
      () =>
        checkRegistryPrePublish({
          version: '0.1.1',
          distTag: 'next',
          isPrerelease: false,
          expectedIntegrity: integrityA,
          fetchImpl: makeFetch({ 'dist-tags': { latest: '0.1.0' }, versions: {} }),
        }),
      /must publish under dist-tag "latest", not "next"/,
    );

    // Non-canonical SHA-512 padding bits rejected.
    const nonCanonicalSri = `sha512-${'A'.repeat(85)}B==`;
    await assert.rejects(
      () =>
        checkRegistryPrePublish({
          version: '0.1.1',
          distTag: 'latest',
          isPrerelease: false,
          expectedIntegrity: nonCanonicalSri,
          fetchImpl: makeFetch({ 'dist-tags': { latest: '0.1.0' }, versions: {} }),
        }),
      /canonical 64-byte sha512/,
    );

    // Fresh prerelease publish captures prePublishLatest and uses ?write=true to bypass CDN cache.
    const prePublishUrls = [];
    const fresh = await checkRegistryPrePublish({
      version: '0.1.1-rc.1',
      distTag: 'next',
      isPrerelease: true,
      expectedIntegrity: integrityA,
      fetchImpl: async (url) => {
        prePublishUrls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            'dist-tags': { latest: '0.1.0' },
            versions: { '0.1.0': { dist: { integrity: integrityB } } },
          }),
        };
      },
    });
    assert.equal(fresh.action, 'publish');
    assert.equal(fresh.prePublishLatest, '0.1.0');
    assert.deepEqual(prePublishUrls, ['https://registry.npmjs.org/%40brunotnasc%2Fparley?write=true']);

    // Already published with matching integrity -> safe skip-publish recovery.
    const recovery = await checkRegistryPrePublish({
      version: '0.1.1-rc.1',
      distTag: 'next',
      isPrerelease: true,
      expectedIntegrity: integrityA,
      fetchImpl: makeFetch({
        'dist-tags': { latest: '0.1.0', next: '0.1.1-rc.1' },
        versions: { '0.1.1-rc.1': { dist: { integrity: integrityA } } },
      }),
    });
    assert.equal(recovery.action, 'skip-publish');
    assert.equal(recovery.alreadyPublished, true);

    // Already published with DIFFERENT integrity -> permanent conflict failure.
    await assert.rejects(
      () =>
        checkRegistryPrePublish({
          version: '0.1.1-rc.1',
          distTag: 'next',
          isPrerelease: true,
          expectedIntegrity: integrityA,
          fetchImpl: makeFetch({
            'dist-tags': { latest: '0.1.0', next: '0.1.1-rc.1' },
            versions: { '0.1.1-rc.1': { dist: { integrity: integrityB } } },
          }),
        }),
      /Permanent integrity conflict/,
    );

    // Older release cannot move `latest` or `next` backwards.
    await assert.rejects(
      () =>
        checkRegistryPrePublish({
          version: '0.1.0',
          distTag: 'latest',
          isPrerelease: false,
          expectedIntegrity: integrityA,
          fetchImpl: makeFetch({
            'dist-tags': { latest: '0.1.1' },
            versions: { '0.1.1': { dist: { integrity: integrityB } } },
          }),
        }),
      /already at newer version "0\.1\.1"/,
    );
    await assert.rejects(
      () =>
        checkRegistryPrePublish({
          version: '0.1.1-rc.1',
          distTag: 'next',
          isPrerelease: true,
          expectedIntegrity: integrityA,
          fetchImpl: makeFetch({
            'dist-tags': { latest: '0.1.0', next: '0.1.1-rc.2' },
            versions: { '0.1.1-rc.2': { dist: { integrity: integrityB } } },
          }),
        }),
      /already at newer version "0\.1\.1-rc\.2"/,
    );
  });

  it('retries propagation delays, fast-fails integrity/latest violations, requires prerelease baseline, and reports exhausted retries', async () => {
    const noSleep = async () => {};

    // Prerelease verification without baseline fails closed.
    await assert.rejects(
      () =>
        verifyRegistryPublished({
          version: '0.1.1-rc.1',
          distTag: 'next',
          isPrerelease: true,
          expectedIntegrity: integrityA,
          prePublishLatest: null,
          maxAttempts: 2,
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        }),
      /requires a valid prePublishLatest baseline/,
    );

    // Stable version under `next` fails closed.
    await assert.rejects(
      () =>
        verifyRegistryPublished({
          version: '0.1.1',
          distTag: 'next',
          isPrerelease: false,
          expectedIntegrity: integrityA,
          maxAttempts: 2,
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        }),
      /must verify against dist-tag "latest", not "next"/,
    );

    // Propagation retry: attempt 1 missing version, attempt 2 missing provenance, attempt 3 complete.
    let calls = 0;
    const responses = [
      { 'dist-tags': { latest: '0.1.0' }, versions: {} },
      {
        'dist-tags': { latest: '0.1.0', next: '0.1.1-rc.1' },
        versions: { '0.1.1-rc.1': { dist: { integrity: integrityA } } },
      },
      {
        'dist-tags': { latest: '0.1.0', next: '0.1.1-rc.1' },
        versions: {
          '0.1.1-rc.1': {
            dist: {
              integrity: integrityA,
              attestations: {
                url: 'https://registry.npmjs.org/-/npm/v1/attestations/@brunotnasc%2fparley@0.1.1-rc.1',
                provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
              },
            },
          },
        },
      },
    ];
    const postPublishUrls = [];
    const ok = await verifyRegistryPublished({
      version: '0.1.1-rc.1',
      distTag: 'next',
      isPrerelease: true,
      expectedIntegrity: integrityA,
      prePublishLatest: '0.1.0',
      maxAttempts: 5,
      delayMs: 0,
      sleepImpl: noSleep,
      fetchImpl: async (url) => {
        postPublishUrls.push(url);
        return { ok: true, status: 200, json: async () => responses[calls++] };
      },
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.attempts, 3);
    assert.equal(ok.latest, '0.1.0');
    assert.equal(postPublishUrls.length, 3);
    assert.ok(
      postPublishUrls.every((u) => u === 'https://registry.npmjs.org/%40brunotnasc%2Fparley?write=true'),
    );

    // Immediate fast-fail on integrity mismatch (1 attempt only).
    let mismatchCalls = 0;
    await assert.rejects(
      () =>
        verifyRegistryPublished({
          version: '0.1.1',
          distTag: 'latest',
          isPrerelease: false,
          expectedIntegrity: integrityA,
          maxAttempts: 5,
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => {
            mismatchCalls += 1;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                'dist-tags': { latest: '0.1.1' },
                versions: { '0.1.1': { dist: { integrity: integrityB } } },
              }),
            };
          },
        }),
      /Permanent integrity mismatch/,
    );
    assert.equal(mismatchCalls, 1);

    // Immediate fast-fail if prerelease changed `latest` to another stable version.
    await assert.rejects(
      () =>
        verifyRegistryPublished({
          version: '0.1.1-rc.1',
          distTag: 'next',
          isPrerelease: true,
          expectedIntegrity: integrityA,
          prePublishLatest: '0.1.0',
          maxAttempts: 3,
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
              'dist-tags': { latest: '0.1.2', next: '0.1.1-rc.1' },
              versions: {
                '0.1.1-rc.1': {
                  dist: {
                    integrity: integrityA,
                    attestations: {
                      url: 'https://example.test/att',
                      provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
                    },
                  },
                },
              },
            }),
          }),
        }),
      /changed from "0\.1\.0" to "0\.1\.2"/,
    );

    // Exhausted retries surface diagnostic reason.
    await assert.rejects(
      () =>
        verifyRegistryPublished({
          version: '0.1.1',
          distTag: 'latest',
          isPrerelease: false,
          expectedIntegrity: integrityA,
          maxAttempts: 2,
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
              'dist-tags': { latest: '0.1.0' },
              versions: { '0.1.1': { dist: { integrity: integrityA } } },
            }),
          }),
        }),
      /Timed out after 2 attempt\(s\).*provenance attestation metadata not yet present/,
    );
  });

  it('enforces multi-branch npm CLI floors for OIDC dist-tag management', () => {
    assert.equal(assertOidcDistTagNpmVersion('11.21.0'), '11.21.0');
    assert.equal(assertOidcDistTagNpmVersion('11.21.3'), '11.21.3');
    assert.equal(assertOidcDistTagNpmVersion('12.2.0'), '12.2.0');
    assert.equal(assertOidcDistTagNpmVersion('12.5.1+ci'), '12.5.1');
    assert.equal(assertOidcDistTagNpmVersion('13.0.0'), '13.0.0');

    for (const unsupported of [
      '10.9.0',
      '11.5.1',
      '11.20.9',
      '11.21.0-next.0',
      '12.0.0',
      '12.1.9',
      '13.0.0-alpha.1',
    ]) {
      assert.throws(
        () => assertOidcDistTagNpmVersion(unsupported),
        /does not support OIDC Trusted Publishing dist-tag management/,
      );
    }
  });

  it('prunes superseded prerelease next dist-tags and preserves newer, non-prerelease, or absent next', async () => {
    const noSleep = async () => {};
    const expectedUrl = 'https://registry.npmjs.org/%40brunotnasc%2Fparley?write=true';

    // Policy cases 1 & 2: 0.1.1 removes 0.1.1-rc.1, and 0.1.2 removes 0.1.1-rc.1 (with pre-delete re-check + verification retry).
    for (const stableVersion of ['0.1.1', '0.1.2']) {
      const seenUrls = [];
      const npmCalls = [];
      const payloads = [
        { 'dist-tags': { latest: stableVersion, next: '0.1.1-rc.1' }, versions: {} },
        { 'dist-tags': { latest: stableVersion, next: '0.1.1-rc.1' }, versions: {} },
        { 'dist-tags': { latest: stableVersion, next: '0.1.1-rc.1' }, versions: {} },
        { 'dist-tags': { latest: stableVersion }, versions: {} },
      ];
      let idx = 0;
      const res = await pruneSupersededNextDistTag({
        version: stableVersion,
        npmVersion: '11.21.3',
        effectiveRegistry: 'https://registry.npmjs.org/',
        maxAttempts: 4,
        delayMs: 0,
        sleepImpl: noSleep,
        fetchImpl: async (url) => {
          seenUrls.push(url);
          return { ok: true, status: 200, json: async () => payloads[idx++] };
        },
        runNpm: (args) => {
          npmCalls.push(args);
          return { status: 0, stdout: '-next: @brunotnasc/parley@0.1.1-rc.1\n', stderr: '' };
        },
      });
      assert.equal(res.action, 'removed');
      assert.equal(res.removedNext, '0.1.1-rc.1');
      assert.equal(res.latest, stableVersion);
      assert.equal(res.attempts, 2);
      assert.equal(res.recoveredFromCliError, false);
      assert.deepEqual(npmCalls, [['dist-tag', 'rm', '@brunotnasc/parley', 'next', '--fetch-retries=0']]);
      assert.ok(seenUrls.every((u) => u === expectedUrl));
    }

    // Policy case 3: 0.1.2 preserves newer prerelease 0.2.0-rc.1 without invoking npm.
    let called = false;
    const preservedNewer = await pruneSupersededNextDistTag({
      version: '0.1.2',
      npmVersion: '11.21.3',
      effectiveRegistry: 'https://registry.npmjs.org',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ 'dist-tags': { latest: '0.1.2', next: '0.2.0-rc.1' }, versions: {} }),
      }),
      runNpm: () => {
        called = true;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(preservedNewer.action, 'preserved');
    assert.equal(preservedNewer.reason, 'next-newer-than-stable');
    assert.equal(preservedNewer.next, '0.2.0-rc.1');
    assert.equal(called, false);

    // Non-prerelease next tag is preserved without invoking npm.
    const preservedStable = await pruneSupersededNextDistTag({
      version: '0.1.2',
      npmVersion: '11.21.3',
      effectiveRegistry: 'https://registry.npmjs.org',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ 'dist-tags': { latest: '0.1.2', next: '0.1.1' }, versions: {} }),
      }),
      runNpm: () => {
        called = true;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(preservedStable.action, 'preserved');
    assert.equal(preservedStable.reason, 'next-not-prerelease');
    assert.equal(called, false);

    // Policy case 4 (and rerun idempotency): absent next is a clean no-op.
    const noop = await pruneSupersededNextDistTag({
      version: '0.1.2',
      npmVersion: '11.21.3',
      effectiveRegistry: 'https://registry.npmjs.org',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ 'dist-tags': { latest: '0.1.2' }, versions: {} }),
      }),
      runNpm: () => {
        called = true;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(noop.action, 'noop');
    assert.equal(noop.reason, 'next-absent');
    assert.equal(called, false);

    // Final pre-delete re-check aborts deletion cleanly if next advances before mutation.
    let recheckIdx = 0;
    const recheckPayloads = [
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2', next: '0.2.0-rc.1' }, versions: {} },
    ];
    const preservedByRecheck = await pruneSupersededNextDistTag({
      version: '0.1.2',
      npmVersion: '11.21.3',
      effectiveRegistry: 'https://registry.npmjs.org',
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => recheckPayloads[recheckIdx++] }),
      runNpm: () => {
        called = true;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(preservedByRecheck.action, 'preserved');
    assert.equal(preservedByRecheck.next, '0.2.0-rc.1');
    assert.equal(called, false);
  });

  it('rejects malformed next (including null), latest mismatch, prerelease targets, unsupported npm, and registry mismatch before mutating', async () => {
    let deleteCalled = false;
    const guardNpm = (args) => {
      if (args[0] === 'config') {
        return {
          status: 0,
          stdout: JSON.stringify({ registry: 'https://registry.npmjs.org/' }),
          stderr: '',
        };
      }
      deleteCalled = true;
      return { status: 0, stdout: '', stderr: '' };
    };

    // resolveEffectiveNpmRegistry prefers scoped @brunotnasc:registry over default registry.
    assert.equal(
      resolveEffectiveNpmRegistry({
        packageName: '@brunotnasc/parley',
        runNpm: () => ({
          status: 0,
          stdout: JSON.stringify({
            registry: 'https://registry.npmjs.org/',
            '@brunotnasc:registry': 'https://npm.internal.example/registry/',
          }),
          stderr: '',
        }),
      }),
      'https://npm.internal.example/registry',
    );
    assert.equal(
      resolveEffectiveNpmRegistry({
        packageName: '@brunotnasc/parley',
        runNpm: () => ({
          status: 0,
          stdout: JSON.stringify({ registry: 'https://registry.npmjs.org/' }),
          stderr: '',
        }),
      }),
      'https://registry.npmjs.org',
    );

    await assert.rejects(
      () =>
        pruneSupersededNextDistTag({
          version: '0.2.0-rc.1',
          fetchImpl: async () => {
            throw new Error('should not fetch for prerelease target');
          },
          runNpm: guardNpm,
        }),
      /Cannot prune "next" dist-tag for prerelease version/,
    );
    await assert.rejects(
      () =>
        pruneSupersededNextDistTag({
          version: '0.1.2',
          npmVersion: '11.21.3',
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({ 'dist-tags': { latest: '0.1.1', next: '0.1.1-rc.1' }, versions: {} }),
          }),
          runNpm: guardNpm,
        }),
      /registry "latest" is "0\.1\.1", expected "0\.1\.2"/,
    );
    for (const badNext of [null, '', 'not-semver', 42]) {
      await assert.rejects(
        () =>
          pruneSupersededNextDistTag({
            version: '0.1.2',
            npmVersion: '11.21.3',
            fetchImpl: async () => ({
              ok: true,
              status: 200,
              json: async () => ({ 'dist-tags': { latest: '0.1.2', next: badNext }, versions: {} }),
            }),
            runNpm: guardNpm,
          }),
        /Malformed registry response: "dist-tags\.next"|Invalid SemVer/,
      );
    }
    await assert.rejects(
      () =>
        pruneSupersededNextDistTag({
          version: '0.1.2',
          npmVersion: '12.1.0',
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({ 'dist-tags': { latest: '0.1.2', next: '0.1.1-rc.1' }, versions: {} }),
          }),
          runNpm: guardNpm,
        }),
      /does not support OIDC Trusted Publishing dist-tag management/,
    );
    await assert.rejects(
      () =>
        pruneSupersededNextDistTag({
          version: '0.1.2',
          npmVersion: '11.21.3',
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({ 'dist-tags': { latest: '0.1.2', next: '0.1.1-rc.1' }, versions: {} }),
          }),
          runNpm: (args) => {
            if (args[0] === 'config') {
              return {
                status: 0,
                stdout: JSON.stringify({
                  registry: 'https://registry.npmjs.org/',
                  '@brunotnasc:registry': 'https://other.registry.example/',
                }),
                stderr: '',
              };
            }
            deleteCalled = true;
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
      /effective npm registry "https:\/\/other\.registry\.example" does not match target registry/,
    );
    assert.equal(deleteCalled, false);
  });

  it('recovers safely from ambiguous CLI errors/timeouts and never advises unconditional deletion on concurrent changes', async () => {
    const noSleep = async () => {};

    // Ambiguous CLI exit error: re-read shows next is gone -> recovers without retrying npm.
    let errRecoverNpmCalls = 0;
    let errRecoverFetchIdx = 0;
    const errRecoverPayloads = [
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2' }, versions: {} },
    ];
    const recovered = await pruneSupersededNextDistTag({
      version: '0.1.2',
      npmVersion: '12.2.0',
      effectiveRegistry: 'https://registry.npmjs.org',
      delayMs: 0,
      sleepImpl: noSleep,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => errRecoverPayloads[errRecoverFetchIdx++] }),
      runNpm: () => {
        errRecoverNpmCalls += 1;
        return { status: 1, stdout: '', stderr: 'E503 transient gateway reset' };
      },
    });
    assert.equal(recovered.action, 'removed');
    assert.equal(recovered.recoveredFromCliError, true);
    assert.equal(errRecoverNpmCalls, 1);

    // Thrown runner error (e.g., subprocess timeout): triggers re-read and recovers if deletion landed.
    let timeoutNpmCalls = 0;
    let timeoutFetchIdx = 0;
    const timeoutPayloads = [
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2' }, versions: {} },
    ];
    const recoveredFromTimeout = await pruneSupersededNextDistTag({
      version: '0.1.2',
      npmVersion: '11.21.3',
      effectiveRegistry: 'https://registry.npmjs.org',
      delayMs: 0,
      sleepImpl: noSleep,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => timeoutPayloads[timeoutFetchIdx++] }),
      runNpm: () => {
        timeoutNpmCalls += 1;
        throw new Error('npm dist-tag rm timed out after 30000ms.');
      },
    });
    assert.equal(recoveredFromTimeout.action, 'removed');
    assert.equal(recoveredFromTimeout.recoveredFromCliError, true);
    assert.equal(timeoutNpmCalls, 1);

    // Ambiguous CLI error where next is still present: safe inspect-first remediation (no unconditional rm).
    let persistentErrNpmCalls = 0;
    await assert.rejects(
      () =>
        pruneSupersededNextDistTag({
          version: '0.1.2',
          npmVersion: '11.21.3',
          effectiveRegistry: 'https://registry.npmjs.org',
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({ 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} }),
          }),
          runNpm: () => {
            persistentErrNpmCalls += 1;
            return { status: 1, stdout: '', stderr: 'E403 Forbidden' };
          },
        }),
      (err) => {
        assert.match(err.message, /E403 Forbidden.*dist-tag "next" is still "0\.1\.2-rc\.1"/);
        assert.match(err.message, /npm dist-tag ls @brunotnasc\/parley/);
        assert.doesNotMatch(err.message, /Manual remediation: npm dist-tag rm/);
        return true;
      },
    );
    assert.equal(persistentErrNpmCalls, 1);

    // Ambiguous CLI error followed by newer next (0.2.0-rc.1) or changed latest (0.1.3): warns NOT to delete next.
    let cliNewerIdx = 0;
    const cliNewerPayloads = [
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2', next: '0.2.0-rc.1' }, versions: {} },
    ];
    await assert.rejects(
      () =>
        pruneSupersededNextDistTag({
          version: '0.1.2',
          npmVersion: '11.21.3',
          effectiveRegistry: 'https://registry.npmjs.org',
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => cliNewerPayloads[cliNewerIdx++] }),
          runNpm: () => ({ status: 1, stdout: '', stderr: 'E500' }),
        }),
      (err) => {
        assert.match(err.message, /concurrent dist-tag change detected.*0\.2\.0-rc\.1/);
        assert.match(err.message, /Do not delete "next"/);
        assert.match(err.message, /npm dist-tag ls @brunotnasc\/parley/);
        return true;
      },
    );

    let cliLatestChangedIdx = 0;
    const cliLatestChangedPayloads = [
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.3', next: '0.2.0-rc.1' }, versions: {} },
    ];
    await assert.rejects(
      () =>
        pruneSupersededNextDistTag({
          version: '0.1.2',
          npmVersion: '11.21.3',
          effectiveRegistry: 'https://registry.npmjs.org',
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => cliLatestChangedPayloads[cliLatestChangedIdx++],
          }),
          runNpm: () => ({ status: 1, stdout: '', stderr: 'E500' }),
        }),
      (err) => {
        assert.match(err.message, /registry "latest" changed unexpectedly to "0\.1\.3"/);
        assert.match(err.message, /Do not blindly delete "next"/);
        return true;
      },
    );

    // createNpmRunner propagates bounded timeout and classifies ETIMEDOUT clearly.
    let capturedOpts = null;
    const timedOutRunner = createNpmRunner(process.env, {
      timeoutMs: 1234,
      spawnSyncImpl: (_exe, _args, opts) => {
        capturedOpts = opts;
        const err = new Error('spawnSync npm ETIMEDOUT');
        err.code = 'ETIMEDOUT';
        return { error: err, status: null, stdout: '', stderr: '' };
      },
    });
    assert.throws(
      () => timedOutRunner(['dist-tag', 'rm', '@brunotnasc/parley', 'next', '--fetch-retries=0']),
      /timed out after 1234ms/,
    );
    assert.equal(capturedOpts?.timeout, 1234);
    assert.equal(capturedOpts?.shell, false);
  });

  it('fast-fails on post-removal verification races, explicit next: null, and reports safe remediation on timeout', async () => {
    const noSleep = async () => {};

    // Concurrent next mutation during verification -> fast-fails on attempt 1.
    let raceFetchIdx = 0;
    const racePayloads = [
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2', next: '0.2.0-rc.1' }, versions: {} },
    ];
    await assert.rejects(
      () =>
        pruneSupersededNextDistTag({
          version: '0.1.2',
          npmVersion: '11.21.3',
          effectiveRegistry: 'https://registry.npmjs.org',
          maxAttempts: 4,
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => racePayloads[raceFetchIdx++] }),
          runNpm: () => ({ status: 0, stdout: '', stderr: '' }),
        }),
      /Concurrent dist-tag change detected.*0\.1\.2-rc\.1.*0\.2\.0-rc\.1.*Do not delete "next"/,
    );
    assert.equal(raceFetchIdx, 3);

    // Explicit next: null during verification is rejected as malformed rather than treated as absent.
    let nullVerifyIdx = 0;
    const nullVerifyPayloads = [
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2', next: null }, versions: {} },
    ];
    await assert.rejects(
      () =>
        pruneSupersededNextDistTag({
          version: '0.1.2',
          npmVersion: '11.21.3',
          effectiveRegistry: 'https://registry.npmjs.org',
          maxAttempts: 4,
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => nullVerifyPayloads[nullVerifyIdx++] }),
          runNpm: () => ({ status: 0, stdout: '', stderr: '' }),
        }),
      /Malformed registry response: "dist-tags\.next"/,
    );
    assert.equal(nullVerifyIdx, 3);

    // Concurrent latest mutation during verification -> fast-fails on attempt 1.
    let latestRaceFetchIdx = 0;
    const latestRacePayloads = [
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} },
      { 'dist-tags': { latest: '0.1.3' }, versions: {} },
    ];
    await assert.rejects(
      () =>
        pruneSupersededNextDistTag({
          version: '0.1.2',
          npmVersion: '11.21.3',
          effectiveRegistry: 'https://registry.npmjs.org',
          maxAttempts: 4,
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => latestRacePayloads[latestRaceFetchIdx++] }),
          runNpm: () => ({ status: 0, stdout: '', stderr: '' }),
        }),
      /Unexpected "latest" dist-tag change.*expected "0\.1\.2", got "0\.1\.3"/,
    );
    assert.equal(latestRaceFetchIdx, 3);

    // Verification retry exhaustion surfaces safe inspect-first remediation.
    await assert.rejects(
      () =>
        pruneSupersededNextDistTag({
          version: '0.1.2',
          npmVersion: '11.21.3',
          effectiveRegistry: 'https://registry.npmjs.org',
          maxAttempts: 2,
          delayMs: 0,
          sleepImpl: noSleep,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({ 'dist-tags': { latest: '0.1.2', next: '0.1.2-rc.1' }, versions: {} }),
          }),
          runNpm: () => ({ status: 0, stdout: '', stderr: '' }),
        }),
      /Timed out after 2 attempt\(s\).*npm dist-tag ls @brunotnasc\/parley/,
    );
  });

  it('validates prune-next CLI flags (rejecting --registry-url and positional args) and emits JSON output', async () => {
    await assert.rejects(
      () =>
        runReleaseCli(['prune-next', '--version', '0.1.2', '--registry-url', 'https://evil.example'], {
          stdout: () => {},
        }),
      /Unknown flag "--registry-url"/,
    );
    await assert.rejects(
      () =>
        runReleaseCli(['prune-next', 'extra-pos', '--version', '0.1.2'], {
          stdout: () => {},
        }),
      /does not accept positional arguments/,
    );

    const outLines = [];
    const code = await runReleaseCli(['prune-next', '--version', '0.1.2', '--attempts', '2', '--delay-ms', '0', '--json'], {
      stdout: (line) => outLines.push(line),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ 'dist-tags': { latest: '0.1.2' }, versions: {} }),
      }),
    });
    assert.equal(code, 0);
    assert.equal(outLines.length, 1);
    const parsed = JSON.parse(outLines[0]);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.action, 'noop');
    assert.equal(parsed.version, '0.1.2');
  });
});

describe('syncGitHubRelease idempotency, draft rejection, and latest protection', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);

  function withNotesFile(notes, fn) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-ghrel-'));
    const notesFile = path.join(tmp, 'notes.md');
    fs.writeFileSync(notesFile, notes, 'utf8');
    try {
      return fn(notesFile);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  it('rejects draft releases, mismatched notes, mismatched targets, and GitHub API errors', () => {
    withNotesFile('### Fixed\n- Bug fix.\n', (notesFile) => {
      const matchingGit = () => ({ status: 0, stdout: `${shaA}\n`, stderr: '' });

      // Draft release rejected.
      assert.throws(
        () =>
          syncGitHubRelease({
            tag: 'v0.1.1',
            targetSha: shaA,
            isPrerelease: false,
            notesFile,
            runGit: matchingGit,
            runGh: () => ({
              status: 0,
              stdout: JSON.stringify({
                tagName: 'v0.1.1',
                targetCommitish: shaA,
                isDraft: true,
                isPrerelease: false,
                publishedAt: null,
                body: '### Fixed\n- Bug fix.',
              }),
              stderr: '',
            }),
          }),
        /unpublished draft/,
      );

      // Mismatched notes rejected.
      assert.throws(
        () =>
          syncGitHubRelease({
            tag: 'v0.1.1',
            targetSha: shaA,
            isPrerelease: false,
            notesFile,
            runGit: matchingGit,
            runGh: () => ({
              status: 0,
              stdout: JSON.stringify({
                tagName: 'v0.1.1',
                targetCommitish: shaA,
                isDraft: false,
                isPrerelease: false,
                publishedAt: '2026-12-21T00:00:00Z',
                body: '### Fixed\n- Different notes.',
              }),
              stderr: '',
            }),
          }),
        /does not match CHANGELOG\.md/,
      );

      // Mismatched targetCommitish rejected.
      assert.throws(
        () =>
          syncGitHubRelease({
            tag: 'v0.1.1',
            targetSha: shaA,
            isPrerelease: false,
            notesFile,
            runGit: matchingGit,
            runGh: () => ({
              status: 0,
              stdout: JSON.stringify({
                tagName: 'v0.1.1',
                targetCommitish: shaB,
                isDraft: false,
                isPrerelease: false,
                publishedAt: '2026-12-21T00:00:00Z',
                body: '### Fixed\n- Bug fix.',
              }),
              stderr: '',
            }),
          }),
        /targetCommitish/,
      );

      // Matching published release succeeds idempotently.
      const verified = syncGitHubRelease({
        tag: 'v0.1.1',
        targetSha: shaA,
        isPrerelease: false,
        notesFile,
        runGit: matchingGit,
        runGh: () => ({
          status: 0,
          stdout: JSON.stringify({
            tagName: 'v0.1.1',
            targetCommitish: shaA,
            isDraft: false,
            isPrerelease: false,
            publishedAt: '2026-12-21T00:00:00Z',
            body: '### Fixed\n- Bug fix.\r\n',
          }),
          stderr: '',
        }),
      });
      assert.equal(verified.action, 'verified-existing');

      // Non-404 GitHub API failure propagates cleanly.
      assert.throws(
        () =>
          syncGitHubRelease({
            tag: 'v0.1.1',
            targetSha: shaA,
            isPrerelease: false,
            notesFile,
            runGit: matchingGit,
            runGh: () => ({ status: 1, stdout: '', stderr: 'HTTP 502 Bad Gateway' }),
          }),
        /gh release view failed/,
      );
    });
  });

  it('rejects mismatched local tag commit before creating a new release, and uses --latest=false when recovering older stable', () => {
    withNotesFile('### Fixed\n- Patch.\n', (notesFile) => {
      const matchingGit = () => ({ status: 0, stdout: `${shaA}\n`, stderr: '' });
      const mismatchedGit = () => ({ status: 0, stdout: `${shaB}\n`, stderr: '' });

      // Mismatched peeled tag MUST block release creation before invoking gh.
      let ghInvoked = false;
      assert.throws(
        () =>
          syncGitHubRelease({
            tag: 'v0.1.1',
            targetSha: shaA,
            isPrerelease: false,
            notesFile,
            runGit: mismatchedGit,
            runGh: () => {
              ghInvoked = true;
              return { status: 0, stdout: '{}', stderr: '' };
            },
          }),
        /does not resolve to/,
      );
      assert.equal(ghInvoked, false);

      const calls = [];
      const makeRunner = (currentLatest) => (args) => {
        calls.push(args);
        if (args[1] === 'view' && args[2] === '--json') {
          if (!currentLatest) {
            return { status: 1, stdout: '', stderr: 'release not found' };
          }
          return { status: 0, stdout: JSON.stringify(currentLatest), stderr: '' };
        }
        if (args[1] === 'view') {
          return { status: 1, stdout: '', stderr: 'release not found' };
        }
        if (args[1] === 'create') {
          return { status: 0, stdout: 'https://github.com/brunotnasc/parley/releases/tag/v0.1.1\n', stderr: '' };
        }
        throw new Error(`Unexpected gh args: ${args.join(' ')}`);
      };

      // Older stable 0.1.1 recovered after 0.1.2 is already Latest -> MUST pass --latest=false.
      const olderRecovery = syncGitHubRelease({
        tag: 'v0.1.1',
        targetSha: shaA,
        isPrerelease: false,
        notesFile,
        runGit: matchingGit,
        runGh: makeRunner({ tagName: 'v0.1.2', isDraft: false, isPrerelease: false }),
      });
      assert.equal(olderRecovery.action, 'created');
      assert.equal(olderRecovery.isLatest, false);
      assert.ok(calls.at(-1).includes('--latest=false'));

      // Newest stable 0.1.2 -> MUST pass --latest.
      const newestStable = syncGitHubRelease({
        tag: 'v0.1.2',
        targetSha: shaA,
        isPrerelease: false,
        notesFile,
        runGit: matchingGit,
        runGh: makeRunner({ tagName: 'v0.1.0', isDraft: false, isPrerelease: false }),
      });
      assert.equal(newestStable.action, 'created');
      assert.equal(newestStable.isLatest, true);
      assert.ok(calls.at(-1).includes('--latest'));

      // Prerelease -> MUST pass --prerelease and --latest=false without querying Latest.
      const prerelease = syncGitHubRelease({
        tag: 'v0.1.2-rc.1',
        targetSha: shaA,
        isPrerelease: true,
        notesFile,
        runGit: matchingGit,
        runGh: makeRunner(null),
      });
      assert.equal(prerelease.action, 'created');
      assert.equal(prerelease.isLatest, false);
      assert.ok(calls.at(-1).includes('--prerelease'));
      assert.ok(calls.at(-1).includes('--latest=false'));
    });
  });
});

describe('scripts/verify-pack.mjs tarball parser, manifest safety, and argument validation', () => {
  const validAllowlist = [
    'package.json',
    'bin/parley.mjs',
    'src/mcp/server.mjs',
    'src/council/rubrics/default.md',
    'src/council/rubrics/architecture.md',
    'src/council/rubrics/debugging.md',
    'src/council/rubrics/review.md',
    'src/utils/worktree.mjs',
    'src/utils/entry.mjs',
    'scripts/setup.mjs',
    'scripts/doctor.mjs',
    'hosts/antigravity/plugins/parley/plugin.json',
    'hosts/antigravity/plugins/parley/README.md',
    'hosts/antigravity/plugins/parley/assets/logo.svg',
    'hosts/antigravity/plugins/parley/mcp_config.example.json',
    'hosts/antigravity/plugins/parley/skills/parley/SKILL.md',
    'hosts/antigravity/plugins/parley/skills/council/SKILL.md',
    'config.example.json',
    'docs/architecture.md',
    'docs/compatibility.md',
    'docs/council-protocol.md',
    'docs/security.md',
    'CHANGELOG.md',
    'README.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'LICENSE',
  ];

  it('validates CLI flags, manifest lifecycle/dependency guards, and scripts/release.mjs exclusion', () => {
    const sampleSri = `sha512-${'A'.repeat(86)}==`;
    assert.throws(() => parseVerifyPackArgs(['--expected-integrity', sampleSri]), /requires "--tarball/);
    assert.throws(() => parseVerifyPackArgs(['--unknown']), /Unknown verify-pack argument/);
    assert.throws(() => parseVerifyPackArgs(['--tarball', 'a.tgz', '--tarball', 'b.tgz']), /Duplicate verify-pack argument/);
    const parsed = parseVerifyPackArgs([
      '--tarball',
      'pkg.tgz',
      '--expected-integrity',
      sampleSri,
      '--baseline-tarball',
      'base.tgz',
    ]);
    assert.equal(parsed.expectedIntegrity, sampleSri);
    assert.ok(parsed.tarballPath.endsWith('pkg.tgz'));
    assert.ok(parsed.baselineTarballPath.endsWith('base.tgz'));

    assert.throws(
      () => assertCleanTarballEntries([...validAllowlist, 'scripts/release.mjs'], 'unit'),
      /must exclude scripts\/release\.mjs/,
    );
    assert.throws(
      () => assertCleanTarballEntries([...validAllowlist, 'scripts/baseline.mjs'], 'unit'),
      /must exclude scripts\/baseline\.mjs/,
    );
    assert.throws(
      () => assertCleanTarballEntries([...validAllowlist, 'scripts/verify-baseline.json'], 'unit'),
      /must exclude scripts\/verify-baseline\.json/,
    );

    // Baseline schema validation rejects prereleases, extra keys, and bad integrity.
    const validSampleSri = `sha512-${Buffer.alloc(64, 0x33).toString('base64')}`;
    const derived = validateBaselineRecord({ version: '0.1.1', integrity: validSampleSri });
    assert.equal(derived.name, '@brunotnasc/parley');
    assert.equal(derived.url, 'https://registry.npmjs.org/@brunotnasc/parley/-/parley-0.1.1.tgz');
    assert.throws(
      () => validateBaselineRecord({ version: '0.1.1-rc.1', integrity: validSampleSri }),
      /Expected a stable SemVer/,
    );
    assert.throws(
      () => validateBaselineRecord({ version: '0.1.1', integrity: validSampleSri, url: 'https://evil.test/x.tgz' }),
      /unexpected key "url"/,
    );
    assert.throws(
      () => validateBaselineRecord({ version: '0.1.1', integrity: 'sha512-bad' }),
      /canonical 64-byte sha512/,
    );

    assert.throws(
      () => assertSafePackageManifest({ scripts: { postinstall: 'echo pwn' } }, 'unit'),
      /must not declare "postinstall"/,
    );
    assert.throws(
      () => assertSafePackageManifest({ scripts: { preinstall: 'echo pwn' } }, 'unit'),
      /must not declare "preinstall"/,
    );
    assert.throws(
      () => assertSafePackageManifest({ scripts: { install: 'echo pwn' } }, 'unit'),
      /must not declare "install"/,
    );
    assert.throws(
      () => assertSafePackageManifest({ dependencies: { evil: '1.0.0' } }, 'unit'),
      /zero runtime dependencies/,
    );
  });

  it('enforces bounded reads before hashing, ustar prefixes, directory collisions, and pre-install manifest rejection', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-tar-unit-'));
    try {
      // Valid tarball with ustar prefix.
      const validPath = path.join(tmpDir, 'valid.tgz');
      writeGzipTarball(validPath, [
        buildUstarEntry({ name: 'package/package.json', content: Buffer.from('{"name":"@brunotnasc/parley"}\n') }),
        buildUstarEntry({
          prefix: 'package/hosts/antigravity/plugins/parley',
          name: 'plugin.json',
          content: Buffer.from('{"version":"0.1.0"}\n'),
        }),
      ]);
      const integrity = computeTarballIntegrity(validPath);
      assert.equal(integrity, computeFileIntegrity(validPath));
      assert.equal(verifyTarballIntegrity(validPath, integrity), integrity);
      assert.throws(
        () => verifyTarballIntegrity(validPath, 'sha512-AAAA'),
        /canonical 64-byte sha512/,
      );
      assert.throws(
        () => verifyTarballIntegrity(validPath, `sha512-${'A'.repeat(86)}==`),
        /Tarball SHA-512 mismatch/,
      );

      // Compressed-size bound enforced BEFORE hashing in both helpers.
      assert.throws(
        () => computeTarballIntegrity(validPath, { maxCompressedBytes: 10 }),
        /compressed size .* out of allowed bounds/,
      );
      assert.throws(
        () => computeFileIntegrity(validPath, { maxBytes: 10 }),
        /File size .* out of allowed bounds/,
      );

      const parsed = readTarballEntries(validPath);
      assert.deepEqual(parsed.files, [
        'package.json',
        'hosts/antigravity/plugins/parley/plugin.json',
      ]);

      // Oversized decompressed tarball rejected.
      assert.throws(
        () => readTarballEntries(validPath, { maxDecompressedBytes: 512 }),
        /Failed to decompress tarball within 512-byte limit/,
      );

      // Corrupted checksum rejected.
      const badSum = path.join(tmpDir, 'badsum.tgz');
      writeGzipTarball(badSum, [
        buildUstarEntry({ name: 'package/package.json', corruptChecksum: true }),
      ]);
      assert.throws(() => readTarballEntries(badSum), /checksum mismatch/);

      // Truncated tarball rejected.
      const truncated = path.join(tmpDir, 'truncated.tgz');
      writeGzipTarball(
        truncated,
        [buildUstarEntry({ name: 'package/package.json', content: Buffer.from('hello') })],
        { terminatorBlocks: 1 },
      );
      assert.throws(() => readTarballEntries(truncated), /missing second 512-byte zero terminator/);

      // Duplicate file, duplicate directory, and file/directory collision rejected.
      const dup = path.join(tmpDir, 'dup.tgz');
      writeGzipTarball(dup, [
        buildUstarEntry({ name: 'package/package.json', content: Buffer.from('{}') }),
        buildUstarEntry({ name: 'package/package.json', content: Buffer.from('{}') }),
      ]);
      assert.throws(() => readTarballEntries(dup), /duplicate or colliding entry/);

      const dupDir = path.join(tmpDir, 'dupdir.tgz');
      writeGzipTarball(dupDir, [
        buildUstarEntry({ name: 'package/src/', typeflag: '5' }),
        buildUstarEntry({ name: 'package/src/', typeflag: '5' }),
        buildUstarEntry({ name: 'package/package.json', content: Buffer.from('{}') }),
      ]);
      assert.throws(() => readTarballEntries(dupDir), /duplicate or colliding entry/);

      const dirFileCollision = path.join(tmpDir, 'collision.tgz');
      writeGzipTarball(dirFileCollision, [
        buildUstarEntry({ name: 'package/src/', typeflag: '5' }),
        buildUstarEntry({ name: 'package/src', content: Buffer.from('x') }),
      ]);
      assert.throws(() => readTarballEntries(dirFileCollision), /duplicate or colliding entry/);

      // Traversal, absolute, symlink, and PAX rejected.
      const traversal = path.join(tmpDir, 'traversal.tgz');
      writeGzipTarball(traversal, [
        buildUstarEntry({ name: 'package/../evil.txt', content: Buffer.from('x') }),
      ]);
      assert.throws(() => readTarballEntries(traversal), /traversal path segment/);

      const absPath = path.join(tmpDir, 'abs.tgz');
      writeGzipTarball(absPath, [
        buildUstarEntry({ name: '/etc/passwd', content: Buffer.from('x') }),
      ]);
      assert.throws(() => readTarballEntries(absPath), /absolute or drive-qualified/);

      const symlink = path.join(tmpDir, 'symlink.tgz');
      writeGzipTarball(symlink, [buildUstarEntry({ name: 'package/link', typeflag: '2' })]);
      assert.throws(() => readTarballEntries(symlink), /Unsupported tar entry typeflag "2"/);

      const pax = path.join(tmpDir, 'pax.tgz');
      writeGzipTarball(pax, [buildUstarEntry({ name: 'package/pax', typeflag: 'x' })]);
      assert.throws(() => readTarballEntries(pax), /Unsupported tar entry typeflag "x"/);

      // Pre-install verifyExternalTarball rejects tampered manifest / postinstall before installation.
      const badManifestTar = path.join(tmpDir, 'bad-manifest.tgz');
      const entries = validAllowlist.map((rel) => {
        if (rel === 'package.json') {
          return buildUstarEntry({
            name: `package/${rel}`,
            content: Buffer.from(
              JSON.stringify({
                name: '@brunotnasc/parley',
                version: '0.1.0',
                scripts: { postinstall: 'echo evil' },
              }),
            ),
          });
        }
        if (rel === 'hosts/antigravity/plugins/parley/plugin.json') {
          return buildUstarEntry({
            name: `package/${rel}`,
            content: Buffer.from(JSON.stringify({ version: '0.1.0' })),
          });
        }
        return buildUstarEntry({ name: `package/${rel}`, content: Buffer.from('ok\n') });
      });
      writeGzipTarball(badManifestTar, entries);
      assert.throws(
        () => verifyExternalTarball(badManifestTar, null, validAllowlist, { repoRoot: REPO_ROOT }),
        /must not declare "postinstall"/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('acquires baseline tarballs with streaming size bounds, retries on transient errors, and immediate integrity/4xx rejection', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-baseline-unit-'));
    const noSleep = async () => {};
    try {
      const sampleTarPath = path.join(tmpDir, 'sample-0.1.0.tgz');
      writeGzipTarball(sampleTarPath, [
        buildUstarEntry({
          name: 'package/package.json',
          content: Buffer.from(
            JSON.stringify({ name: '@brunotnasc/parley', version: '0.1.0' }),
          ),
        }),
        buildUstarEntry({
          name: 'package/hosts/antigravity/plugins/parley/plugin.json',
          content: Buffer.from(JSON.stringify({ version: '0.1.0' })),
        }),
      ]);
      const sampleBuf = fs.readFileSync(sampleTarPath);
      const sampleIntegrity = computeTarballIntegrity(sampleBuf);
      // Use a fully independent synthetic baseline fixture so future baseline updates cannot break this test.
      const customBaseline = {
        name: '@brunotnasc/parley',
        version: '0.1.0',
        url: 'https://registry.example.test/@brunotnasc/parley/-/parley-0.1.0.tgz',
        integrity: sampleIntegrity,
      };

      const makeStreamResponse = (chunks, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        body: {
          getReader() {
            let idx = 0;
            return {
              async read() {
                if (idx >= chunks.length) return { done: true, value: undefined };
                return { done: false, value: chunks[idx++] };
              },
              async cancel() {},
              releaseLock() {},
            };
          },
        },
      });

      // Transient network error + HTTP 503 -> succeeds on attempt 3, passes redirect:'error', and writes exact verified bytes.
      let attempts = 0;
      const seenRedirectModes = [];
      const destPath = path.join(tmpDir, 'downloaded-0.1.0.tgz');
      const ok = await acquireBaselineTarball({
        destPath,
        baseline: customBaseline,
        maxAttempts: 3,
        baseDelayMs: 0,
        sleepImpl: noSleep,
        fetchImpl: async (_url, init) => {
          seenRedirectModes.push(init?.redirect);
          attempts += 1;
          if (attempts === 1) throw new Error('ECONNRESET');
          if (attempts === 2) return makeStreamResponse([], 503);
          return makeStreamResponse([sampleBuf.subarray(0, 64), sampleBuf.subarray(64)]);
        },
      });
      assert.equal(attempts, 3);
      assert.deepEqual(seenRedirectModes, ['error', 'error', 'error']);
      assert.equal(ok.version, '0.1.0');
      assert.deepEqual(fs.readFileSync(destPath), sampleBuf);

      // Non-retryable HTTP 404 fails on attempt 1 without retries.
      let notFoundCalls = 0;
      await assert.rejects(
        () =>
          acquireBaselineTarball({
            baseline: customBaseline,
            maxAttempts: 3,
            baseDelayMs: 0,
            sleepImpl: noSleep,
            fetchImpl: async () => {
              notFoundCalls += 1;
              return makeStreamResponse([], 404);
            },
          }),
        /HTTP 404/,
      );
      assert.equal(notFoundCalls, 1);

      // Streaming oversized body fails immediately regardless of Content-Length.
      let oversizedCalls = 0;
      await assert.rejects(
        () =>
          acquireBaselineTarball({
            baseline: customBaseline,
            maxAttempts: 3,
            baseDelayMs: 0,
            maxCompressedBytes: 64,
            sleepImpl: noSleep,
            fetchImpl: async () => {
              oversizedCalls += 1;
              return makeStreamResponse([Buffer.alloc(40, 1), Buffer.alloc(40, 2)]);
            },
          }),
        /exceeded maximum allowed size/,
      );
      assert.equal(oversizedCalls, 1);

      // Integrity mismatch fails immediately (no retries) and does not write destPath.
      const badDest = path.join(tmpDir, 'should-not-exist.tgz');
      let mismatchCalls = 0;
      await assert.rejects(
        () =>
          acquireBaselineTarball({
            destPath: badDest,
            baseline: { ...customBaseline, integrity: `sha512-${'A'.repeat(86)}==` },
            maxAttempts: 3,
            baseDelayMs: 0,
            sleepImpl: noSleep,
            fetchImpl: async () => {
              mismatchCalls += 1;
              return makeStreamResponse([sampleBuf]);
            },
          }),
        /Tarball SHA-512 mismatch/,
      );
      assert.equal(mismatchCalls, 1);
      assert.equal(fs.existsSync(badDest), false);

      // Retry exhaustion on persistent HTTP 429 fails after maxAttempts.
      let throttleCalls = 0;
      await assert.rejects(
        () =>
          acquireBaselineTarball({
            baseline: customBaseline,
            maxAttempts: 2,
            baseDelayMs: 0,
            sleepImpl: noSleep,
            fetchImpl: async () => {
              throttleCalls += 1;
              return makeStreamResponse([], 429);
            },
          }),
        /HTTP 429/,
      );
      assert.equal(throttleCalls, 2);

      // Local --baseline-tarball path verifies integrity and succeeds offline.
      const localOk = await acquireBaselineTarball({
        baselineTarballPath: sampleTarPath,
        baseline: customBaseline,
      });
      assert.equal(localOk.version, '0.1.0');

      // Local --baseline-tarball with wrong integrity fails immediately with ZERO network fallback.
      let networkFallbackCalled = false;
      const otherCanonicalIntegrity = `sha512-${Buffer.alloc(64, 0x22).toString('base64')}`;
      await assert.rejects(
        () =>
          acquireBaselineTarball({
            baselineTarballPath: sampleTarPath,
            baseline: { ...customBaseline, integrity: otherCanonicalIntegrity },
            fetchImpl: async () => {
              networkFallbackCalled = true;
              throw new Error('should never fetch');
            },
          }),
        /Tarball SHA-512 mismatch/,
      );
      assert.equal(networkFallbackCalled, false);

      // Misleading tiny Content-Length header on oversized stream still rejected immediately.
      let misleadingHeaderCalls = 0;
      await assert.rejects(
        () =>
          acquireBaselineTarball({
            baseline: customBaseline,
            maxAttempts: 3,
            baseDelayMs: 0,
            maxCompressedBytes: 64,
            sleepImpl: noSleep,
            fetchImpl: async () => {
              misleadingHeaderCalls += 1;
              return {
                ...makeStreamResponse([Buffer.alloc(40, 3), Buffer.alloc(40, 4)]),
                headers: new Headers({ 'content-length': '10' }),
              };
            },
          }),
        /exceeded maximum allowed size/,
      );
      assert.equal(misleadingHeaderCalls, 1);

      // Actual AbortSignal timeout activation and mid-stream interruption both retry and recover cleanly.
      let timeoutAttempts = 0;
      const recoveredTimeout = await acquireBaselineTarball({
        baseline: customBaseline,
        maxAttempts: 3,
        baseDelayMs: 0,
        timeoutMs: 25,
        sleepImpl: noSleep,
        fetchImpl: async (_url, init) => {
          timeoutAttempts += 1;
          if (timeoutAttempts === 1) {
            return new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () => reject(init.signal.reason));
            });
          }
          if (timeoutAttempts === 2) {
            return {
              ok: true,
              status: 200,
              body: {
                getReader() {
                  let step = 0;
                  return {
                    async read() {
                      if (step === 0) {
                        step += 1;
                        return { done: false, value: sampleBuf.subarray(0, 32) };
                      }
                      throw new Error('stream reset mid-transfer');
                    },
                    async cancel() {},
                    releaseLock() {},
                  };
                },
              },
            };
          }
          return makeStreamResponse([sampleBuf]);
        },
      });
      assert.equal(timeoutAttempts, 3);
      assert.equal(recoveredTimeout.version, '0.1.0');

      // Correctly hashed archives with wrong package name, version, plugin version, lifecycle script, or malformed tar fail closed.
      const rejectCases = [
        {
          label: 'wrong-name',
          entries: [
            buildUstarEntry({
              name: 'package/package.json',
              content: Buffer.from(JSON.stringify({ name: '@other/pkg', version: '0.1.0' })),
            }),
            buildUstarEntry({
              name: 'package/hosts/antigravity/plugins/parley/plugin.json',
              content: Buffer.from(JSON.stringify({ version: '0.1.0' })),
            }),
          ],
          pattern: /package name/,
        },
        {
          label: 'wrong-pkg-version',
          entries: [
            buildUstarEntry({
              name: 'package/package.json',
              content: Buffer.from(JSON.stringify({ name: '@brunotnasc/parley', version: '0.2.0' })),
            }),
            buildUstarEntry({
              name: 'package/hosts/antigravity/plugins/parley/plugin.json',
              content: Buffer.from(JSON.stringify({ version: '0.1.0' })),
            }),
          ],
          pattern: /package version/,
        },
        {
          label: 'wrong-plugin-version',
          entries: [
            buildUstarEntry({
              name: 'package/package.json',
              content: Buffer.from(JSON.stringify({ name: '@brunotnasc/parley', version: '0.1.0' })),
            }),
            buildUstarEntry({
              name: 'package/hosts/antigravity/plugins/parley/plugin.json',
              content: Buffer.from(JSON.stringify({ version: '0.2.0' })),
            }),
          ],
          pattern: /plugin version/,
        },
        {
          label: 'forbidden-postinstall',
          entries: [
            buildUstarEntry({
              name: 'package/package.json',
              content: Buffer.from(
                JSON.stringify({
                  name: '@brunotnasc/parley',
                  version: '0.1.0',
                  scripts: { postinstall: 'echo pwn' },
                }),
              ),
            }),
            buildUstarEntry({
              name: 'package/hosts/antigravity/plugins/parley/plugin.json',
              content: Buffer.from(JSON.stringify({ version: '0.1.0' })),
            }),
          ],
          pattern: /must not declare "postinstall"/,
        },
        {
          label: 'malformed-symlink-tar',
          entries: [buildUstarEntry({ name: 'package/link', typeflag: '2' })],
          pattern: /Unsupported tar entry typeflag/,
        },
      ];
      for (const tc of rejectCases) {
        const tarPath = path.join(tmpDir, `${tc.label}.tgz`);
        writeGzipTarball(tarPath, tc.entries);
        const matchingIntegrity = computeTarballIntegrity(tarPath);
        await assert.rejects(
          () =>
            acquireBaselineTarball({
              baselineTarballPath: tarPath,
              baseline: { ...customBaseline, integrity: matchingIntegrity },
            }),
          tc.pattern,
          `Expected ${tc.label} to fail`,
        );
      }

      // Fixture Git initialization must NOT touch an inherited caller repository (GIT_DIR / GIT_WORK_TREE).
      const callerRepo = path.join(tmpDir, 'caller-repo');
      const callerHome = path.join(tmpDir, 'caller-home');
      fs.mkdirSync(callerRepo, { recursive: true });
      fs.writeFileSync(path.join(callerRepo, 'CALLER.txt'), 'original caller file\n', 'utf8');
      runGit(callerRepo, ['init', '-b', 'master']);
      runGit(callerRepo, ['config', 'user.name', 'Caller Original']);
      runGit(callerRepo, ['config', 'user.email', 'caller@example.com']);
      runGit(callerRepo, ['config', 'commit.gpgsign', 'false']);
      runGit(callerRepo, ['add', 'CALLER.txt']);
      runGit(callerRepo, ['commit', '-m', 'Caller initial commit']);
      const callerHeadBefore = runGit(callerRepo, ['rev-parse', 'HEAD']);
      const callerNameBefore = runGit(callerRepo, ['config', '--local', 'user.name']);
      const callerStatusBefore = runGit(callerRepo, ['status', '--porcelain']);

      const fixtureRepo = path.join(tmpDir, 'isolated-fixture-repo');
      const pollutedEnv = {
        ...buildIsolatedFixtureGitEnv(process.env, callerHome),
        GIT_DIR: path.join(callerRepo, '.git'),
        GIT_WORK_TREE: callerRepo,
        GIT_INDEX_FILE: path.join(callerRepo, '.git', 'index'),
      };
      initIsolatedFixtureRepo(fixtureRepo, { env: pollutedEnv, fakeHome: path.join(tmpDir, 'fixture-home') });

      assert.equal(runGit(callerRepo, ['rev-parse', 'HEAD']), callerHeadBefore);
      assert.equal(runGit(callerRepo, ['config', '--local', 'user.name']), callerNameBefore);
      assert.equal(runGit(callerRepo, ['status', '--porcelain']), callerStatusBefore);
      assert.equal(fs.existsSync(path.join(fixtureRepo, '.git')), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Release workflow (.github/workflows/release.yml) structural invariants', () => {
  function extractJobs(yamlText) {
    const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
    const jobsStart = lines.findIndex((l) => l === 'jobs:');
    assert.ok(jobsStart !== -1, 'Workflow must define top-level jobs:');
    const jobs = new Map();
    let currentJob = null;
    for (let i = jobsStart + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^[A-Za-z0-9_-]+:/.test(line)) break;
      const jobMatch = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
      if (jobMatch) {
        currentJob = jobMatch[1];
        jobs.set(currentJob, []);
      } else if (currentJob) {
        jobs.get(currentJob).push(line);
      }
    }
    return new Map([...jobs.entries()].map(([id, body]) => [id, body.join('\n')]));
  }

  function stripYamlComments(text) {
    return text
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
  }

  it('enforces distinct job IDs, SHA-pinned actions, OIDC isolation, concurrency queue, step order, and recovery gating', () => {
    const ciYaml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    const releaseYaml = fs.readFileSync(
      path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'),
      'utf8',
    );

    const ciJobs = extractJobs(ciYaml);
    const releaseJobs = extractJobs(releaseYaml);

    // Distinct job IDs from ci.yml.
    for (const jobId of releaseJobs.keys()) {
      assert.equal(ciJobs.has(jobId), false, `release.yml job "${jobId}" must not collide with ci.yml`);
    }
    assert.deepEqual([...releaseJobs.keys()], [
      'prepare',
      'verify-artifact',
      'publish-npm',
      'github-release',
    ]);

    // Serialized release concurrency with queue: max and cancel-in-progress: false.
    assert.match(
      releaseYaml,
      /^concurrency:\n  group: release-publish\n  queue: max\n  cancel-in-progress: false$/m,
    );

    // Every uses: line is SHA-pinned (40 hex chars) and restricted to official actions/*.
    const usesMatches = [...stripYamlComments(releaseYaml).matchAll(/uses:\s*([^\s#]+)/g)].map(
      (m) => m[1],
    );
    assert.ok(usesMatches.length >= 8, 'Expected SHA-pinned actions across release workflow');
    for (const ref of usesMatches) {
      assert.match(
        ref,
        /^actions\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/,
        `Workflow action "${ref}" must be a SHA-pinned official actions/* reference`,
      );
    }

    const prepareBody = stripYamlComments(releaseJobs.get('prepare'));
    const verifyBody = stripYamlComments(releaseJobs.get('verify-artifact'));
    const publishBody = stripYamlComments(releaseJobs.get('publish-npm'));
    const ghReleaseBody = stripYamlComments(releaseJobs.get('github-release'));

    const assertOrdered = (text, substrings, label) => {
      let prevIdx = -1;
      for (const token of substrings) {
        const idx = text.indexOf(token);
        assert.ok(idx >= 0, `[${label}] missing expected token: ${token}`);
        assert.ok(idx > prevIdx, `[${label}] expected "${token}" to appear in order`);
        prevIdx = idx;
      }
    };

    assert.match(prepareBody, /fetch-depth:\s*0/);
    assert.match(prepareBody, /git cat-file -t/);
    assert.match(prepareBody, /merge-base --is-ancestor/);
    assert.match(prepareBody, /retention-days:\s*14/);
    assertOrdered(
      prepareBody,
      ['git cat-file -t', 'scripts/release.mjs', 'npm pack --ignore-scripts', 'actions/upload-artifact@'],
      'prepare',
    );
    assert.doesNotMatch(prepareBody, /id-token:\s*write/);
    assert.doesNotMatch(prepareBody, /contents:\s*write/);

    assert.match(verifyBody, /needs:\s*\[prepare\]/);
    assert.match(verifyBody, /os:\s*\[ubuntu-latest,\s*macos-latest,\s*windows-latest\]/);
    assert.match(verifyBody, /artifact-ids:/);
    assertOrdered(
      verifyBody,
      ['actions/download-artifact@', 'node --test tests/*.test.mjs', 'scripts/verify-pack.mjs'],
      'verify-artifact',
    );
    assert.match(verifyBody, /--tarball/);
    assert.match(verifyBody, /--expected-integrity/);
    assert.doesNotMatch(verifyBody, /id-token:\s*write/);
    assert.doesNotMatch(verifyBody, /contents:\s*write/);

    assert.match(publishBody, /needs:\s*\[prepare,\s*verify-artifact\]/);
    assert.match(publishBody, /environment:\s*npm\b/);
    assert.match(publishBody, /id-token:\s*write/);
    assert.doesNotMatch(publishBody, /contents:\s*write/);
    assert.doesNotMatch(publishBody, /registry-url:/);
    assert.doesNotMatch(publishBody, /NODE_AUTH_TOKEN|NPM_TOKEN/);
    assert.match(publishBody, /artifact-ids:/);
    assert.match(publishBody, /if:\s*steps\.precheck\.outputs\.action == 'publish'/);
    assert.match(publishBody, /if:\s*needs\.prepare\.outputs\.is_prerelease == 'false'/);
    assert.match(publishBody, /::warning title=Stale next dist-tag cleanup failed::/);
    assert.match(publishBody, /npm dist-tag ls @brunotnasc\/parley/);
    assert.doesNotMatch(publishBody, /process\.stdout\.write\(res\.stdout\)/);
    assert.doesNotMatch(publishBody, /process\.stderr\.write\(res\.stderr\)/);
    assert.doesNotMatch(publishBody, /Manual remediation:\s*npm dist-tag rm/);
    assert.match(
      publishBody,
      /npm publish "\.\/\$\{TARBALL_NAME\}" --access public --provenance --tag "\$\{DIST_TAG\}" --ignore-scripts/,
    );
    assertOrdered(
      publishBody,
      ['scripts/release.mjs hash', '"pre-publish"', 'npm publish', '"post-publish"', '"prune-next"'],
      'publish-npm',
    );

    // Execute the exact prune-next workflow wrapper script against a fake child emitting
    // multiline workflow-command injection payloads to verify zero raw output escapes.
    const pruneSectionIdx = publishBody.indexOf('name: Prune superseded next dist-tag on stable release');
    assert.ok(pruneSectionIdx >= 0);
    const pruneSection = publishBody.slice(pruneSectionIdx);
    const scriptMatch = /node -e '\n([\s\S]*?)\n\s*'/.exec(pruneSection);
    assert.ok(scriptMatch, 'Expected inline node -e script in prune-next workflow step');
    const wrapperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-wf-prune-'));
    try {
      fs.mkdirSync(path.join(wrapperDir, 'scripts'), { recursive: true });
      fs.writeFileSync(
        path.join(wrapperDir, 'scripts', 'release.mjs'),
        `process.stdout.write('::error::injected-stdout\\n100% raw\\r\\n');\n` +
          `process.stderr.write('::error::injected-stderr\\n50% bad\\r\\n');\n` +
          `process.exit(1);\n`,
        'utf8',
      );
      const runRes = spawnSync(process.execPath, ['-e', scriptMatch[1]], {
        cwd: wrapperDir,
        env: { ...process.env, VERSION: '0.1.2' },
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
      });
      assert.equal(runRes.status, 0, 'Cleanup failure wrapper must remain non-blocking');
      assert.equal(runRes.stderr, '', 'Raw child stderr must not be forwarded');
      const lines = runRes.stdout.trim().split(/\r?\n/);
      assert.equal(lines.length, 1, 'Expected exactly one sanitized warning line');
      assert.ok(lines[0].startsWith('::warning title=Stale next dist-tag cleanup failed::'));
      assert.match(lines[0], /%0A/);
      assert.match(lines[0], /50%25 bad/);
      assert.match(lines[0], /npm dist-tag ls @brunotnasc\/parley/);
      assert.doesNotMatch(lines[0], /npm dist-tag rm/);
    } finally {
      fs.rmSync(wrapperDir, { recursive: true, force: true });
    }

    assert.match(ghReleaseBody, /needs:\s*\[prepare,\s*publish-npm\]/);
    assert.match(ghReleaseBody, /contents:\s*write/);
    assert.doesNotMatch(ghReleaseBody, /id-token:\s*write/);
    assertOrdered(
      ghReleaseBody,
      ['scripts/release.mjs verify', '"github-release"'],
      'github-release',
    );
  });
});
