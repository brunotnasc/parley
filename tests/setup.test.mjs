import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  inspectRegistrationReceipt,
  normalizePathKey,
  normalizeRegistryOwnerKey,
  parseSetupArgs,
  REGISTRATION_SCHEMA_VERSION,
  runSetup,
  toForwardSlashPath,
} from '../scripts/setup.mjs';

function createTempRepoFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-setup-test-'));
  const repoRoot = path.join(tmpDir, 'repo');
  const serverDir = path.join(repoRoot, 'src', 'mcp');
  const utilsDir = path.join(repoRoot, 'src', 'utils');
  const pluginDir = path.join(repoRoot, 'hosts', 'antigravity', 'plugins', 'parley');
  const docsDir = path.join(repoRoot, 'docs');
  fs.mkdirSync(serverDir, { recursive: true });
  fs.mkdirSync(utilsDir, { recursive: true });
  fs.mkdirSync(path.join(pluginDir, 'skills', 'parley'), { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });

  fs.writeFileSync(path.join(repoRoot, 'package.json'), '{"name":"parley","version":"0.1.0"}\n', 'utf8');
  fs.writeFileSync(path.join(serverDir, 'server.mjs'), '// stub server\n', 'utf8');
  fs.writeFileSync(path.join(utilsDir, 'worktree.mjs'), '// stub worktree\n', 'utf8');
  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    '{"name":"parley","version":"0.1.0"}\n',
    'utf8',
  );
  fs.writeFileSync(path.join(pluginDir, 'skills', 'parley', 'SKILL.md'), '# Parley\n', 'utf8');
  fs.writeFileSync(path.join(docsDir, 'council-protocol.md'), '# Protocol\n', 'utf8');
  fs.writeFileSync(path.join(docsDir, 'security.md'), '# Security\n', 'utf8');
  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# Parley\n', 'utf8');

  const homedir = path.join(tmpDir, 'home');
  const pluginsJsonPath = path.join(homedir, '.gemini', 'config', 'plugins.json');
  return { tmpDir, repoRoot, pluginDir, homedir, pluginsJsonPath };
}

describe('scripts/setup.mjs', () => {
  it('stages an immutable release under ~/.parley/releases/<version>-<hash>, writes receipt, preserves plugins.json, and uninstalls cleanly (Option B)', () => {
    const { tmpDir, repoRoot, homedir, pluginsJsonPath } = createTempRepoFixture();
    try {
      fs.mkdirSync(path.dirname(pluginsJsonPath), { recursive: true });
      fs.writeFileSync(
        pluginsJsonPath,
        JSON.stringify(
          {
            inherits: [{ path: '/shared/plugins.json' }],
            entries: [{ path: '/existing/plugins', customFilter: true }],
          },
          null,
          2,
        ),
        'utf8',
      );

      const first = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeExecPath: '/usr/local/bin/node',
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        env: { PATH: '' },
        log: () => {},
      });

      assert.equal(first.action, 'install');
      assert.equal(first.mode, 'staged');
      assert.equal(first.alreadyRegistered, false);
      assert.match(first.releaseId, /^0\.1\.0-[a-f0-9]{12}$/);
      assert.equal(fs.existsSync(path.join(first.releaseDir, 'src', 'mcp', 'server.mjs')), true);
      assert.equal(fs.existsSync(path.join(first.releaseDir, 'src', 'utils', 'worktree.mjs')), true);
      assert.equal(fs.existsSync(path.join(first.releaseDir, 'docs', 'council-protocol.md')), true);
      assert.equal(fs.existsSync(first.receiptPath), true);

      const mcpParsed = JSON.parse(fs.readFileSync(first.mcpConfigPath, 'utf8'));
      assert.equal(mcpParsed.mcpServers.parley.command, '/usr/local/bin/node');
      assert.match(mcpParsed.mcpServers.parley.args[0], /releases\/0\.1\.0-[a-f0-9]{12}\/src\/mcp\/server\.mjs$/);

      const pluginsParsed = JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8'));
      assert.deepEqual(pluginsParsed.inherits, [{ path: '/shared/plugins.json' }]);
      assert.equal(pluginsParsed.entries.length, 2);
      assert.deepEqual(pluginsParsed.entries[0], { path: '/existing/plugins', customFilter: true });
      assert.match(pluginsParsed.entries[1].path, /releases\/0\.1\.0-[a-f0-9]{12}\/plugins$/);

      // Re-run with identical payload + launcher is deterministic and idempotent.
      const second = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeExecPath: '/usr/local/bin/node',
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        env: { PATH: '' },
        log: () => {},
      });
      assert.equal(second.releaseId, first.releaseId);
      assert.equal(second.alreadyRegistered, true);
      assert.equal(JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8')).entries.length, 2);

      // Upgrading to a new release hash preserves entry-level settings (such as disabled: true).
      const beforeUpgrade = JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8'));
      beforeUpgrade.entries[1].disabled = true;
      fs.writeFileSync(pluginsJsonPath, JSON.stringify(beforeUpgrade, null, 2), 'utf8');
      fs.writeFileSync(path.join(repoRoot, 'src', 'mcp', 'server.mjs'), '// upgraded server\n', 'utf8');
      const upgraded = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeExecPath: '/usr/local/bin/node',
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        env: { PATH: '' },
        log: () => {},
      });
      assert.notEqual(upgraded.releaseId, first.releaseId);
      const afterUpgrade = JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8'));
      assert.equal(afterUpgrade.entries.length, 2);
      assert.equal(afterUpgrade.entries[1].disabled, true);
      assert.match(afterUpgrade.entries[1].path, new RegExp(`${upgraded.releaseId}/plugins$`));

      // Uninstalling against an unrelated --plugins-json must NOT delete releases owned by the primary registry.
      const otherPluginsJson = path.join(tmpDir, 'other-plugins.json');
      fs.writeFileSync(otherPluginsJson, JSON.stringify({ entries: [] }), 'utf8');
      const unrelatedUninstall = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath: otherPluginsJson,
        uninstall: true,
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        log: () => {},
      });
      assert.equal(unrelatedUninstall.deletedReleases, false);
      assert.equal(fs.existsSync(path.join(homedir, '.parley', 'releases')), true);

      // User config survives Option B uninstall while managed releases + registration are removed.
      const userCfgPath = path.join(homedir, '.parley', 'config.json');
      fs.writeFileSync(userCfgPath, '{"defaultWaitMs":60000}\n', 'utf8');

      const uninstalled = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        uninstall: true,
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        log: () => {},
      });
      assert.equal(uninstalled.removedEntry, true);
      assert.equal(uninstalled.deletedReceipt, true);
      assert.equal(uninstalled.deletedReleases, true);
      assert.equal(fs.existsSync(path.join(homedir, '.parley', 'releases')), false);
      assert.equal(fs.existsSync(userCfgPath), true);
      assert.deepEqual(JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8')).entries, [
        { path: '/existing/plugins', customFilter: true },
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports --link zero-copy dev mode, --dry-run, and --use-node-from-path', () => {
    const { tmpDir, repoRoot, pluginDir, homedir, pluginsJsonPath } = createTempRepoFixture();
    try {
      const dry = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        link: true,
        dryRun: true,
        useNodeFromPath: true,
        nodeVersion: 'v24.18.0',
        env: { PATH: '' },
        log: () => {},
      });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.mcpConfig.mcpServers.parley.command, 'node');
      assert.equal(fs.existsSync(path.join(pluginDir, 'mcp_config.json')), false);
      assert.equal(fs.existsSync(pluginsJsonPath), false);

      const linked = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        link: true,
        nodeVersion: 'v24.18.0',
        env: { PATH: '' },
        log: () => {},
      });
      assert.equal(linked.mode, 'link');
      assert.equal(fs.existsSync(path.join(pluginDir, 'mcp_config.json')), true);

      const unlinked = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        link: true,
        uninstall: true,
        nodeVersion: 'v24.18.0',
        log: () => {},
      });
      assert.equal(unlinked.removedEntry, true);
      assert.equal(unlinked.deletedMcpConfig, true);
      assert.equal(fs.existsSync(path.join(pluginDir, 'mcp_config.json')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates plugins.json (malformed JSON and non-array entries) BEFORE writing any files and preserves shared plugins dirs', () => {
    const { tmpDir, repoRoot, pluginDir, homedir, pluginsJsonPath } = createTempRepoFixture();
    try {
      assert.throws(
        () => runSetup({ repoRoot, homedir, pluginsJsonPath, nodeVersion: 'v22.5.0', log: () => {} }),
        /requires Node\.js >= 24\.0\.0/,
      );

      fs.mkdirSync(path.dirname(pluginsJsonPath), { recursive: true });
      fs.writeFileSync(pluginsJsonPath, '{ broken json', 'utf8');
      assert.throws(
        () => runSetup({ repoRoot, homedir, pluginsJsonPath, link: true, nodeVersion: 'v24.18.0', log: () => {} }),
        /Failed to parse existing/,
      );
      assert.equal(fs.existsSync(path.join(pluginDir, 'mcp_config.json')), false);
      assert.equal(fs.existsSync(path.join(homedir, '.parley', 'releases')), false);

      // Non-array entries must fail closed before writing.
      fs.writeFileSync(pluginsJsonPath, JSON.stringify({ entries: 'not-an-array' }), 'utf8');
      assert.throws(
        () => runSetup({ repoRoot, homedir, pluginsJsonPath, nodeVersion: 'v24.18.0', log: () => {} }),
        /"entries" field to be an array/,
      );
      assert.equal(fs.existsSync(path.join(homedir, '.parley', 'releases')), false);

      // Shared parent directory containing sibling plugin + parley must NOT be overwritten or duplicated.
      const sharedRoot = path.join(tmpDir, 'shared-plugins');
      fs.mkdirSync(path.join(sharedRoot, 'parley'), { recursive: true });
      fs.mkdirSync(path.join(sharedRoot, 'other-plugin'), { recursive: true });
      fs.writeFileSync(path.join(sharedRoot, 'parley', 'plugin.json'), '{"name":"parley"}', 'utf8');
      fs.writeFileSync(path.join(sharedRoot, 'other-plugin', 'plugin.json'), '{"name":"other"}', 'utf8');
      fs.writeFileSync(pluginsJsonPath, JSON.stringify({ entries: [{ path: sharedRoot }] }), 'utf8');

      assert.throws(
        () => runSetup({ repoRoot, homedir, pluginsJsonPath, nodeVersion: 'v24.18.0', log: () => {} }),
        /shared or non-managed plugins directory/,
      );
      assert.deepEqual(JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8')).entries, [{ path: sharedRoot }]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents silent policy reset when migrating from a legacy clone with local/config.json and materializes relative worktreeRoot with --migrate-config', () => {
    const { tmpDir, repoRoot, homedir, pluginsJsonPath } = createTempRepoFixture();
    try {
      // First register the legacy clone via --link and create repo/local/config.json.
      runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        link: true,
        nodeVersion: 'v24.18.0',
        env: { PATH: '' },
        log: () => {},
      });
      // Remove receipt so it simulates a pre-receipt legacy clone registration.
      fs.rmSync(path.join(homedir, '.parley', 'registration.json'), { force: true });
      fs.mkdirSync(path.join(repoRoot, 'local'), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, 'local', 'config.json'),
        JSON.stringify({ maxDelegationDepth: 0, worktreeRoot: '../legacy-worktrees' }),
        'utf8',
      );

      // Switching to staged without --migrate-config must fail and keep the legacy registration intact.
      assert.throws(
        () =>
          runSetup({
            repoRoot,
            homedir,
            pluginsJsonPath,
            nodeVersion: 'v24.18.0',
            env: { PATH: '' },
            log: () => {},
          }),
        /would silently drop that policy.*--migrate-config/,
      );
      const afterBlocked = JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8'));
      assert.match(afterBlocked.entries[0].path, /hosts\/antigravity\/plugins$/);

      // With --migrate-config, policy is migrated and relative worktreeRoot is materialized to absolute path.
      const migrated = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        migrateConfig: true,
        nodeVersion: 'v24.18.0',
        env: { PATH: '' },
        log: () => {},
      });
      assert.equal(migrated.migratedConfig, true);
      const homeCfg = JSON.parse(
        fs.readFileSync(path.join(homedir, '.parley', 'config.json'), 'utf8'),
      );
      assert.equal(homeCfg.maxDelegationDepth, 0);
      assert.equal(homeCfg.worktreeRoot, path.resolve(repoRoot, '../legacy-worktrees'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('unregisters cleanly via registration receipt even after release files have vanished', () => {
    const { tmpDir, repoRoot, homedir, pluginsJsonPath } = createTempRepoFixture();
    try {
      const installed = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeVersion: 'v24.18.0',
        env: { PATH: '' },
        log: () => {},
      });
      // Simulate user deleting the release folder manually before uninstall.
      fs.rmSync(installed.releaseDir, { recursive: true, force: true });
      const res = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        uninstall: true,
        nodeVersion: 'v24.18.0',
        log: () => {},
      });
      assert.equal(res.removedEntry, true);
      assert.deepEqual(JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8')).entries, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('writes schemaVersion: 1 in registration.json, accepts legacy unversioned receipts, and fails closed on unknown future schemas', () => {
    const { tmpDir, repoRoot, homedir, pluginsJsonPath } = createTempRepoFixture();
    try {
      const installed = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeVersion: 'v24.18.0',
        env: { PATH: '' },
        log: () => {},
      });

      const receiptPath = installed.receiptPath;
      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      assert.equal(receipt.schemaVersion, REGISTRATION_SCHEMA_VERSION);
      assert.equal(receipt.schemaVersion, 1);

      // Simulate an unversioned legacy v0.1.0 receipt (absent schemaVersion) and confirm upgrade + uninstall work.
      const { schemaVersion: _omitted, ...legacyReceipt } = receipt;
      fs.writeFileSync(receiptPath, JSON.stringify(legacyReceipt, null, 2), 'utf8');
      const inspectedLegacy = inspectRegistrationReceipt(receiptPath);
      assert.equal(inspectedLegacy.status, 'ok');
      assert.equal(inspectedLegacy.legacyUnversioned, true);
      assert.equal(inspectedLegacy.schemaVersion, 1);

      const upgraded = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeVersion: 'v24.18.0',
        env: { PATH: '' },
        log: () => {},
      });
      assert.equal(JSON.parse(fs.readFileSync(upgraded.receiptPath, 'utf8')).schemaVersion, 1);

      // Simulate an unknown future receipt schema (schemaVersion: 2): both setup and uninstall must fail closed
      // without touching plugins.json, registration.json, or ~/.parley/releases/.
      const pluginsBefore = fs.readFileSync(pluginsJsonPath, 'utf8');
      const futureReceipt = { ...receipt, schemaVersion: 2 };
      fs.writeFileSync(receiptPath, JSON.stringify(futureReceipt, null, 2), 'utf8');

      assert.throws(
        () =>
          runSetup({
            repoRoot,
            homedir,
            pluginsJsonPath,
            uninstall: true,
            nodeVersion: 'v24.18.0',
            log: () => {},
          }),
        /Unsupported Parley registration receipt schemaVersion \(2\)/,
      );
      assert.throws(
        () =>
          runSetup({
            repoRoot,
            homedir,
            pluginsJsonPath,
            nodeVersion: 'v24.18.0',
            env: { PATH: '' },
            log: () => {},
          }),
        /Unsupported Parley registration receipt schemaVersion \(2\)/,
      );
      assert.equal(fs.readFileSync(pluginsJsonPath, 'utf8'), pluginsBefore);
      assert.equal(fs.existsSync(receiptPath), true);
      assert.equal(fs.existsSync(installed.releaseDir), true);

      // Simulate an unreadable receipt (filesystem read error such as EISDIR): must fail closed too.
      fs.rmSync(receiptPath, { force: true });
      fs.mkdirSync(receiptPath);
      const unreadableInfo = inspectRegistrationReceipt(receiptPath);
      assert.equal(unreadableInfo.status, 'read-error');
      assert.throws(
        () =>
          runSetup({
            repoRoot,
            homedir,
            pluginsJsonPath,
            uninstall: true,
            nodeVersion: 'v24.18.0',
            log: () => {},
          }),
        /Failed to read Parley registration receipt/,
      );
      assert.equal(fs.readFileSync(pluginsJsonPath, 'utf8'), pluginsBefore);
      assert.equal(fs.existsSync(installed.releaseDir), true);
      fs.rmSync(receiptPath, { recursive: true, force: true });

      // Restore legacy unversioned receipt and verify uninstall succeeds cleanly.
      fs.writeFileSync(receiptPath, JSON.stringify(legacyReceipt, null, 2), 'utf8');
      const uninstalled = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        uninstall: true,
        nodeVersion: 'v24.18.0',
        log: () => {},
      });
      assert.equal(uninstalled.removedEntry, true);
      assert.equal(uninstalled.deletedReceipt, true);
      assert.equal(uninstalled.deletedReleases, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects a second plugins.json registry from claiming an owned Parley home and preserves releases on malformed or ownerless receipts', () => {
    const { tmpDir, repoRoot, pluginDir, homedir, pluginsJsonPath } = createTempRepoFixture();
    try {
      // 1. Register primary registry A.
      const installed = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeExecPath: '/usr/local/bin/node',
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        env: { PATH: '' },
        log: () => {},
      });
      const receiptBefore = fs.readFileSync(installed.receiptPath, 'utf8');
      const registryABefore = fs.readFileSync(pluginsJsonPath, 'utf8');

      // 2. Attempting setup against a different registry B (staged, --link, or --dry-run) must fail BEFORE mutating anything.
      const otherPluginsJson = path.join(tmpDir, 'other', 'plugins.json');
      for (const extraOpts of [{}, { link: true }, { dryRun: true }]) {
        assert.throws(
          () =>
            runSetup({
              repoRoot,
              homedir,
              pluginsJsonPath: otherPluginsJson,
              nodeExecPath: '/usr/local/bin/node',
              nodeVersion: 'v24.18.0',
              platform: 'linux',
              env: { PATH: '' },
              log: () => {},
              ...extraOpts,
            }),
          /already registered to/,
        );
      }
      assert.equal(fs.existsSync(otherPluginsJson), false);
      assert.equal(fs.existsSync(path.join(pluginDir, 'mcp_config.json')), false);
      assert.equal(fs.readFileSync(installed.receiptPath, 'utf8'), receiptBefore);
      assert.equal(fs.readFileSync(pluginsJsonPath, 'utf8'), registryABefore);

      // 3. Uninstalling against a POPULATED registry B (carrying a copied linked entry while A owns a linked checkout)
      //    must remove B's entry without deleting A's active repo mcp_config.json, receipt, or releases.
      const repoMcp = path.join(pluginDir, 'mcp_config.json');
      fs.writeFileSync(repoMcp, '{"mcpServers":{}}\n', 'utf8');
      fs.mkdirSync(path.dirname(otherPluginsJson), { recursive: true });
      fs.writeFileSync(
        otherPluginsJson,
        JSON.stringify({ entries: [{ path: path.join(repoRoot, 'hosts', 'antigravity', 'plugins') }] }),
        'utf8',
      );
      const otherUninstall = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath: otherPluginsJson,
        link: true,
        uninstall: true,
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        log: () => {},
      });
      assert.equal(otherUninstall.removedEntry, true);
      assert.equal(otherUninstall.deletedReceipt, false);
      assert.equal(otherUninstall.deletedReleases, false);
      assert.equal(otherUninstall.deletedMcpConfig, false);
      assert.equal(fs.existsSync(repoMcp), true);
      assert.equal(fs.existsSync(installed.receiptPath), true);
      assert.equal(fs.existsSync(installed.releaseDir), true);
      fs.rmSync(otherPluginsJson, { force: true });
      fs.rmSync(repoMcp, { force: true });

      // 4. Corrupt JSON receipt: setup must fail closed, and uninstall on default registry must NOT delete receipt or releases.
      fs.writeFileSync(installed.receiptPath, '{ broken json', 'utf8');
      assert.throws(
        () =>
          runSetup({
            repoRoot,
            homedir,
            pluginsJsonPath,
            nodeExecPath: '/usr/local/bin/node',
            nodeVersion: 'v24.18.0',
            platform: 'linux',
            env: { PATH: '' },
            log: () => {},
          }),
        /registration receipt.*malformed/i,
      );
      const corruptUninstall = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        uninstall: true,
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        log: () => {},
      });
      assert.equal(corruptUninstall.removedEntry, true);
      assert.equal(corruptUninstall.deletedReceipt, false);
      assert.equal(corruptUninstall.deletedReleases, false);
      assert.ok(corruptUninstall.leftoverPaths.includes(installed.receiptPath));
      assert.ok(corruptUninstall.leftoverPaths.includes(path.join(homedir, '.parley', 'releases')));
      assert.equal(fs.existsSync(installed.receiptPath), true);
      assert.equal(fs.existsSync(installed.releaseDir), true);

      // 5. Ownerless or relative-path v1 receipt: classified as corrupt, rejected by setup,
      //    and never grants release cleanup authority even when invoked from a matching cwd.
      const prevCwd = process.cwd();
      try {
        process.chdir(path.dirname(pluginsJsonPath));
        for (const badReceipt of [
          { schemaVersion: 1 },
          { schemaVersion: 1, pluginsJsonPath: path.basename(pluginsJsonPath) },
          { schemaVersion: 1, pluginsJsonPath: 'C:plugins.json' },
        ]) {
          fs.writeFileSync(installed.receiptPath, JSON.stringify(badReceipt), 'utf8');
          assert.equal(inspectRegistrationReceipt(installed.receiptPath).status, 'corrupt');
          assert.throws(
            () =>
              runSetup({
                repoRoot,
                homedir,
                pluginsJsonPath,
                nodeExecPath: '/usr/local/bin/node',
                nodeVersion: 'v24.18.0',
                platform: 'linux',
                env: { PATH: '' },
                log: () => {},
              }),
            /missing a valid absolute pluginsJsonPath/i,
          );
          const badUninstall = runSetup({
            repoRoot,
            homedir,
            pluginsJsonPath,
            uninstall: true,
            nodeVersion: 'v24.18.0',
            platform: 'linux',
            log: () => {},
          });
          assert.equal(badUninstall.deletedReceipt, false);
          assert.equal(badUninstall.deletedReleases, false);
          assert.equal(fs.existsSync(installed.receiptPath), true);
          assert.equal(fs.existsSync(installed.releaseDir), true);
        }
      } finally {
        process.chdir(prevCwd);
      }

      // 6. After restoring A's valid receipt and uninstalling A cleanly, test interrupted first install
      //    (receipt persisted before plugins.json write fails): B cannot hijack, A retry succeeds.
      fs.writeFileSync(installed.receiptPath, receiptBefore, 'utf8');
      const cleanA = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        uninstall: true,
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        log: () => {},
      });
      assert.equal(cleanA.deletedReceipt, true);
      assert.equal(cleanA.deletedReleases, true);

      assert.throws(
        () =>
          runSetup({
            repoRoot,
            homedir,
            pluginsJsonPath,
            nodeExecPath: '/usr/local/bin/node',
            nodeVersion: 'v24.18.0',
            platform: 'linux',
            env: { PATH: '' },
            log: () => {},
            _writeJsonAtomic: (target, data) => {
              if (path.resolve(target) === path.resolve(pluginsJsonPath)) {
                throw new Error('Injected plugins.json write failure');
              }
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
            },
          }),
        /Injected plugins\.json write failure/,
      );
      assert.equal(fs.existsSync(installed.receiptPath), true);

      // Registry B cannot claim the home after A's interrupted first install.
      assert.throws(
        () =>
          runSetup({
            repoRoot,
            homedir,
            pluginsJsonPath: otherPluginsJson,
            nodeExecPath: '/usr/local/bin/node',
            nodeVersion: 'v24.18.0',
            platform: 'linux',
            env: { PATH: '' },
            log: () => {},
          }),
        /already registered to/,
      );

      // Retrying with registry A recovers cleanly, then uninstalling A lets B register.
      const recoveredA = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeExecPath: '/usr/local/bin/node',
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        env: { PATH: '' },
        log: () => {},
      });
      assert.equal(recoveredA.action, 'install');
      runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        uninstall: true,
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        log: () => {},
      });

      const installedB = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath: otherPluginsJson,
        nodeExecPath: '/usr/local/bin/node',
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        env: { PATH: '' },
        log: () => {},
      });
      assert.equal(installedB.action, 'install');
      assert.equal(fs.existsSync(otherPluginsJson), true);

      // 7. Windows UNC paths survive toForwardSlashPath serialization round-trip in inspectRegistrationReceipt.
      const uncReceiptPath = path.join(tmpDir, 'unc-receipt.json');
      const serializedUnc = toForwardSlashPath('\\\\fileserver\\share\\plugins.json');
      assert.equal(serializedUnc, '//fileserver/share/plugins.json');
      fs.writeFileSync(
        uncReceiptPath,
        JSON.stringify({ schemaVersion: 1, pluginsJsonPath: serializedUnc }),
        'utf8',
      );
      const uncInspected = inspectRegistrationReceipt(uncReceiptPath, { platform: 'win32' });
      assert.equal(uncInspected.status, 'ok');
      assert.equal(uncInspected.receipt.pluginsJsonPath, serializedUnc);

      // 8. Owner paths are never trimmed: distinct trailing-space filenames never alias each other.
      const spacedOwnerPath = `${otherPluginsJson} `;
      fs.writeFileSync(
        installedB.receiptPath,
        JSON.stringify({ ...JSON.parse(fs.readFileSync(installedB.receiptPath, 'utf8')), pluginsJsonPath: spacedOwnerPath }),
        'utf8',
      );
      assert.throws(
        () =>
          runSetup({
            repoRoot,
            homedir,
            pluginsJsonPath: otherPluginsJson,
            dryRun: true,
            nodeExecPath: '/usr/local/bin/node',
            nodeVersion: 'v24.18.0',
            platform: 'linux',
            env: { PATH: '' },
            log: () => {},
          }),
        /already registered to/,
      );
      const nonMatchingDryUninstall = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath: otherPluginsJson,
        uninstall: true,
        dryRun: true,
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        log: () => {},
      });
      assert.equal(nonMatchingDryUninstall.deletedReceipt, false);
      assert.equal(nonMatchingDryUninstall.deletedReleases, false);
      if (process.platform !== 'win32') {
        const matchingSpacedUninstall = runSetup({
          repoRoot,
          homedir,
          pluginsJsonPath: spacedOwnerPath,
          uninstall: true,
          nodeVersion: 'v24.18.0',
          platform: 'linux',
          log: () => {},
        });
        assert.equal(matchingSpacedUninstall.deletedReceipt, true);
        assert.equal(matchingSpacedUninstall.deletedReleases, true);
      }

      // 9. POSIX owner keys preserve literal backslashes so `/state/team\plugins.json` never aliases `/state/team/plugins.json`.
      assert.notEqual(
        normalizeRegistryOwnerKey('/state/team\\plugins.json', 'linux'),
        normalizeRegistryOwnerKey('/state/team/plugins.json', 'linux'),
      );
      assert.equal(
        normalizeRegistryOwnerKey('C:\\State\\Team\\plugins.json', 'win32'),
        normalizeRegistryOwnerKey('c:/state/team/plugins.json', 'win32'),
      );
      if (process.platform !== 'win32') {
        const bsDir = path.join(tmpDir, 'bs-owner');
        fs.mkdirSync(path.join(bsDir, 'team'), { recursive: true });
        const backslashFile = path.join(bsDir, 'team\\plugins.json');
        const slashFile = path.join(bsDir, 'team', 'plugins.json');
        const bsInstalled = runSetup({
          repoRoot,
          homedir,
          pluginsJsonPath: backslashFile,
          nodeExecPath: '/usr/local/bin/node',
          nodeVersion: 'v24.18.0',
          platform: 'linux',
          env: { PATH: '' },
          log: () => {},
        });
        assert.equal(
          JSON.parse(fs.readFileSync(bsInstalled.receiptPath, 'utf8')).pluginsJsonPath,
          backslashFile,
        );
        const wrongSlashUninstall = runSetup({
          repoRoot,
          homedir,
          pluginsJsonPath: slashFile,
          uninstall: true,
          nodeVersion: 'v24.18.0',
          platform: 'linux',
          log: () => {},
        });
        assert.equal(wrongSlashUninstall.deletedReceipt, false);
        assert.equal(wrongSlashUninstall.deletedReleases, false);
        assert.equal(fs.existsSync(bsInstalled.receiptPath), true);
        assert.equal(fs.existsSync(bsInstalled.releaseDir), true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves an aged home lock held by a live process and reclaims locks from exited processes', () => {
    const { tmpDir, repoRoot, homedir, pluginsJsonPath } = createTempRepoFixture();
    try {
      const receiptPath = path.join(homedir, '.parley', 'registration.json');
      const lockPath = `${receiptPath}.parley.lock`;
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });

      // 1. Aged lock (>30s old) owned by the current live PID must NOT be evicted.
      const liveLockContent = `${JSON.stringify({ pid: process.pid, token: 'live-owner-token', createdAt: Date.now() - 120_000 })}\n`;
      fs.writeFileSync(lockPath, liveLockContent, 'utf8');
      const oldDate = new Date(Date.now() - 120_000);
      fs.utimesSync(lockPath, oldDate, oldDate);

      assert.throws(
        () =>
          runSetup({
            repoRoot,
            homedir,
            pluginsJsonPath,
            nodeExecPath: '/usr/local/bin/node',
            nodeVersion: 'v24.18.0',
            platform: 'linux',
            env: { PATH: '' },
            log: () => {},
            _lockWaitMs: 120,
            _lockStaleMs: 10,
          }),
        /Timed out waiting for Parley lock/,
      );
      assert.equal(fs.existsSync(lockPath), true);
      assert.equal(fs.readFileSync(lockPath, 'utf8'), liveLockContent);

      // 2. Lock held by a confirmed-exited child PID is reclaimed cleanly.
      const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
      assert.equal(deadChild.status, 0);
      assert.ok(deadChild.pid > 0);
      fs.writeFileSync(
        lockPath,
        `${JSON.stringify({ pid: deadChild.pid, token: 'dead-owner-token', createdAt: Date.now() })}\n`,
        'utf8',
      );

      const installed = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeExecPath: '/usr/local/bin/node',
        nodeVersion: 'v24.18.0',
        platform: 'linux',
        env: { PATH: '' },
        log: () => {},
        _lockWaitMs: 500,
      });
      assert.equal(installed.action, 'install');
      assert.equal(fs.existsSync(lockPath), false);
      assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);

      // 3. When a sidecar reclaim lock is already held by another reclaimer, a concurrent waiter
      //    must NOT unlink the target lockfile directly.
      fs.writeFileSync(
        lockPath,
        `${JSON.stringify({ pid: deadChild.pid, token: 'dead-contested', createdAt: Date.now() })}\n`,
        'utf8',
      );
      fs.writeFileSync(`${lockPath}.reclaim`, 'held\n', 'utf8');
      assert.throws(
        () =>
          runSetup({
            repoRoot,
            homedir,
            pluginsJsonPath,
            nodeExecPath: '/usr/local/bin/node',
            nodeVersion: 'v24.18.0',
            platform: 'linux',
            env: { PATH: '' },
            log: () => {},
            _lockWaitMs: 120,
          }),
        /Timed out waiting for Parley lock/,
      );
      assert.equal(fs.existsSync(lockPath), true);
      fs.rmSync(`${lockPath}.reclaim`, { force: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('normalizes path keys case-insensitively on Windows and parses CLI flags', () => {
    assert.equal(
      normalizePathKey('C:\\Workspace\\Parley\\', 'win32'),
      normalizePathKey('c:/workspace/parley', 'win32'),
    );
    assert.notEqual(
      normalizePathKey('/Workspace/Parley', 'linux'),
      normalizePathKey('/workspace/parley', 'linux'),
    );

    const parsed = parseSetupArgs([
      '--dry-run',
      '--link',
      '--migrate-config',
      '--use-node-from-path',
      '--plugins-json',
      '/tmp/plugins.json',
    ]);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.link, true);
    assert.equal(parsed.migrateConfig, true);
    assert.equal(parsed.uninstall, false);
    assert.equal(parsed.useNodeFromPath, true);
    assert.equal(parsed.pluginsJsonPath, '/tmp/plugins.json');
  });

  it('ships a valid Antigravity plugin manifest matching package.json version with an existing square SVG logo', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const pluginDir = path.join(repoRoot, 'hosts', 'antigravity', 'plugins', 'parley');
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'parley');
    assert.equal(manifest.version, pkg.version);
    assert.equal(typeof manifest.logo, 'string');
    assert.equal(path.isAbsolute(manifest.logo), false);
    assert.equal(manifest.logo.includes('..'), false);
    assert.match(manifest.logo, /\.svg$/i);

    const logoPath = path.join(pluginDir, manifest.logo);
    assert.equal(fs.existsSync(logoPath), true);
    const svg = fs.readFileSync(logoPath, 'utf8');
    const viewBox = svg.match(/viewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/);
    assert.ok(viewBox, 'Expected explicit numeric viewBox starting at 0 0');
    assert.equal(viewBox[1], viewBox[2], 'Expected square viewBox');
    assert.equal(svg.includes('<mask'), false, 'Expected baked mask-free SVG paths');
  });
});
