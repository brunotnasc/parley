import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildEffectiveEnv,
  expandBatchVariables,
  isSafeExtraPathDir,
  normalizeWindowsDriveLetter,
  resolveCommand,
  spawnProcess,
  unwrapWindowsCmdShim,
} from '../src/utils/exec.mjs';

describe('normalizeWindowsDriveLetter', () => {
  const cases = [
    ['d:\\Projects\\Foo', 'D:\\Projects\\Foo'],
    ['d:/Projects/Foo', 'D:/Projects/Foo'],
    ['\\\\?\\d:\\Foo', '\\\\?\\D:\\Foo'],
    ['\\\\.\\d:\\Foo', '\\\\.\\D:\\Foo'],
    ['d:\\', 'D:\\'],
    ['d:/', 'D:/'],
    ['d:\\Space Here/../Foo\\ ', 'D:\\Space Here/../Foo\\ '],
    ['d:/Foo\\../Bar/', 'D:/Foo\\../Bar/'],
    ['D:\\Foo'],
    ['\\\\?\\D:\\Foo'],
    ['d:foo'],
    ['d:'],
    ['ä:\\Foo'],
    ['\\\\server\\share'],
    ['\\\\?\\UNC\\server\\share'],
    ['\\\\?\\UNC\\d:\\Foo'],
    ['\\\\x\\d:\\Foo'],
    ['//?/d:/Foo'],
    ['/workspace/example'],
    ['./sub'],
    [' d:\\Foo'],
    ['\td:/Foo'],
    [''],
    [undefined],
    [null],
    [42],
    [false],
    [{ cwd: 'd:\\Foo' }],
    [['d:\\Foo']],
  ];

  for (const platform of ['win32', 'linux', 'darwin']) {
    it('preserves path spelling and is idempotent on ' + platform, () => {
      for (const [input, windowsPath = input] of cases) {
        const expected = platform === 'win32' ? windowsPath : input;
        const actual = normalizeWindowsDriveLetter(input, platform);
        assert.equal(actual, expected, JSON.stringify(input));
        assert.equal(normalizeWindowsDriveLetter(actual, platform), actual, JSON.stringify(input));
      }
    });
  }
});

describe('exec utilities', () => {
  it('expands Windows batch variables case-insensitively and normalizes with path.win32 cross-OS', () => {
    const expanded = expandBatchVariables(
      '%APPDATA%\\npm\\codex.cmd',
      'C:\\bin',
      { AppData: 'C:\\Users\\example\\AppData\\Roaming' },
    );
    assert.equal(
      expanded,
      path.win32.normalize('C:\\Users\\example\\AppData\\Roaming\\npm\\codex.cmd'),
    );

    const withRelativeAndRedundant = expandBatchVariables(
      '%~dp0\\sub\\\\..\\bin\\tool.js',
      'C:\\Users\\example\\npm',
      {},
    );
    assert.equal(withRelativeAndRedundant, 'C:\\Users\\example\\npm\\bin\\tool.js');
  });

  it(
    'unwraps chained Windows .cmd forwarder -> npm JS shim directly to node + script',
    { skip: process.platform !== 'win32' },
    () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-exec-test-'));
    try {
      const localBin = path.join(tmpDir, 'local-bin');
      const appData = path.join(tmpDir, 'appdata');
      const npmDir = path.join(appData, 'npm');
      const scriptDir = path.join(npmDir, 'node_modules', '@example', 'cli', 'bin');
      fs.mkdirSync(localBin, { recursive: true });
      fs.mkdirSync(scriptDir, { recursive: true });

      const scriptPath = path.join(scriptDir, 'tool.js');
      fs.writeFileSync(scriptPath, 'console.log("ok");\n', 'utf8');

      const npmShim = path.join(npmDir, 'tool.cmd');
      fs.writeFileSync(
        npmShim,
        '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@example\\cli\\bin\\tool.js" %*\r\n',
        'utf8',
      );

      const outerShim = path.join(localBin, 'tool.cmd');
      fs.writeFileSync(
        outerShim,
        '@echo off\r\nrem Forward to npm launcher\r\n"%APPDATA%\\npm\\tool.cmd" %*\r\n',
        'utf8',
      );

      const unwrapped = unwrapWindowsCmdShim(outerShim, { APPDATA: appData });
      assert.equal(unwrapped.executable, process.execPath);
      assert.deepEqual(unwrapped.prefixArgs, [scriptPath]);
      assert.equal(unwrapped.unwrappedTarget, scriptPath);

      const viaResolve = resolveCommand('tool', {
        platform: 'win32',
        env: { PATH: localBin, PATHEXT: '.EXE;.CMD', APPDATA: appData },
      });
      assert.equal(viaResolve.executable, process.execPath);
      assert.deepEqual(viaResolve.prefixArgs, [scriptPath]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    },
  );

  it(
    'prefers PATHEXT .cmd over extensionless npm POSIX shims on Windows',
    { skip: process.platform !== 'win32' },
    () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-npm-shim-test-'));
    try {
      const npmDir = path.join(tmpDir, 'npm');
      const scriptDir = path.join(npmDir, 'node_modules', '@example', 'codex', 'bin');
      fs.mkdirSync(scriptDir, { recursive: true });

      const scriptPath = path.join(scriptDir, 'codex.js');
      fs.writeFileSync(scriptPath, 'console.log("ok");\n', 'utf8');

      // npm on Windows writes both an extensionless POSIX shell script and a .cmd wrapper.
      fs.writeFileSync(path.join(npmDir, 'codex'), '#!/bin/sh\nexec node "$basedir/codex.js"\n', 'utf8');
      fs.writeFileSync(
        path.join(npmDir, 'codex.cmd'),
        '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@example\\codex\\bin\\codex.js" %*\r\n',
        'utf8',
      );

      const resolved = resolveCommand('codex', {
        platform: 'win32',
        env: { PATH: npmDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      });
      assert.equal(resolved.executable, process.execPath);
      assert.deepEqual(resolved.prefixArgs, [scriptPath]);
      assert.equal(resolved.unwrappedTarget, scriptPath);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    },
  );

  it('supports collectOutput=false streaming and reports exitMs/closeMs timings', async () => {
    const streamed = [];
    const handle = spawnProcess({
      command: process.execPath,
      args: ['-e', 'console.log("line-1"); console.log("line-2");'],
      collectOutput: false,
      onStdoutLine: (line) => streamed.push(line),
    });

    const result = await handle.promise;
    assert.equal(result.exitCode, 0);
    assert.deepEqual(streamed, ['line-1', 'line-2']);
    assert.equal(result.stdout, '');
    assert.equal(typeof result.timings.exitMs, 'number');
    assert.equal(typeof result.timings.closeMs, 'number');
    assert.ok(result.timings.closeMs >= result.timings.exitMs);
  });

  it('caps collected stdout at maxOutputBytes and reports truncation while draining child output', async () => {
    const handle = spawnProcess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("A".repeat(2048));'],
      collectOutput: true,
      maxOutputBytes: 128,
    });

    const result = await handle.promise;
    assert.equal(result.exitCode, 0);
    assert.equal(result.outputTruncated.stdout, true);
    assert.equal(result.outputTruncated.stderr, false);
    assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 128);
  });

  it(
    'detects circular .cmd shims and fails cleanly',
    { skip: process.platform !== 'win32' },
    () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cycle-test-'));
      try {
        const a = path.join(tmpDir, 'a.cmd');
        const b = path.join(tmpDir, 'b.cmd');
        fs.writeFileSync(a, '@echo off\r\n"%dp0%\\b.cmd" %*\r\n', 'utf8');
        fs.writeFileSync(b, '@echo off\r\n"%dp0%\\a.cmd" %*\r\n', 'utf8');

        assert.throws(() => unwrapWindowsCmdShim(a, {}), /Circular Windows \.cmd shim/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it('pipes multi-line prompts with quotes, backticks, and $vars cleanly over stdin without shell expansion', async () => {
    const trickyPrompt = [
      'Line 1: "double quotes" and \'single quotes\'',
      'Line 2: `backticks` and $HOME and %APPDATA% and $(whoami)',
      'Line 3: ```js\nconst x = 1 & 2 | 3;\n```',
    ].join('\n');

    const lines = [];
    const handle = spawnProcess({
      command: process.execPath,
      args: [
        '-e',
        'let d=""; process.stdin.setEncoding("utf8"); process.stdin.on("data", c => d += c); process.stdin.on("end", () => process.stdout.write(d));',
      ],
      stdinText: trickyPrompt,
      onStdoutLine: (line) => lines.push(line),
    });

    const result = await handle.promise;
    assert.equal(result.exitCode, 0);
    assert.equal(result.spawnFailed, false);
    assert.equal(result.stdout, trickyPrompt);
    assert.equal(lines.length, 5);
  });

  it('reports spawnFailed=true when the executable does not exist (async child error without pid)', async () => {
    const handle = spawnProcess({
      command: 'parley-nonexistent-binary-00000000',
      args: ['--version'],
    });
    const result = await handle.promise;
    assert.ok(result.error);
    assert.equal(result.spawnFailed, true);
    assert.equal(result.exitCode, null);
  });

  it('waits for close on post-spawn child error (pid defined), drains late stdout lines, and preserves first postSpawnError', async () => {
    const streamed = [];
    const timeline = [];
    const postErr = new Error('synthetic post-spawn error');
    const secondErr = new Error('secondary post-spawn error');
    let settled = false;
    let settledAfterError = null;
    let handle;

    handle = spawnProcess({
      command: process.execPath,
      args: [
        '-e',
        'console.log("early-line"); setTimeout(() => { console.log("late-line-after-error"); }, 120);',
      ],
      onStdoutLine: (line) => {
        streamed.push(line);
        timeline.push(`stdout:${line}`);
        if (line === 'early-line') {
          assert.equal(typeof handle.child.pid, 'number');
          handle.child.emit('error', postErr);
          handle.child.emit('error', secondErr);
          timeline.push('emitted-post-spawn-error');
          setImmediate(() => {
            settledAfterError = settled;
          });
        }
      },
    });

    handle.promise.then(() => {
      settled = true;
      timeline.push('promise-settled');
    });

    const result = await handle.promise;
    assert.equal(settledAfterError, false, 'post-spawn error must not settle promise before close');
    assert.equal(result.spawnFailed, false);
    assert.equal(result.error, postErr);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(streamed, ['early-line', 'late-line-after-error']);
    assert.match(result.stdout, /late-line-after-error/);
    assert.ok(
      timeline.indexOf('emitted-post-spawn-error') < timeline.indexOf('stdout:late-line-after-error'),
    );
    assert.ok(
      timeline.indexOf('stdout:late-line-after-error') < timeline.indexOf('promise-settled'),
    );
  });

  it('filters PARLEY_EXTRA_PATH safely (rejecting node_modules/.bin, _npx, and project bins while allowing $HOME bins)', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-extrapath-'));
    try {
      const fakeHome = path.join(tmpBase, 'home');
      const homeLocalBin = path.join(fakeHome, '.local', 'bin');
      const repoDir = path.join(tmpBase, 'repo');
      const repoBin = path.join(repoDir, 'bin');
      const repoNodeModulesBin = path.join(repoDir, 'node_modules', '.bin');
      const npxCacheDir = path.join(fakeHome, '.npm', '_npx', 'abc', 'node_modules', '.bin');
      for (const d of [homeLocalBin, repoBin, repoNodeModulesBin, npxCacheDir]) {
        fs.mkdirSync(d, { recursive: true });
      }
      fs.writeFileSync(path.join(repoDir, 'package.json'), '{"name":"untrusted"}', 'utf8');

      // When invoked from $HOME, ~/.local/bin must still be accepted!
      assert.equal(
        isSafeExtraPathDir(homeLocalBin, { cwd: fakeHome, homedir: fakeHome, tmpdir: '/non-overlapping-tmp' }),
        true,
      );
      // When invoked from a project dir, project-local bins and node_modules/.bin are rejected.
      assert.equal(
        isSafeExtraPathDir(repoBin, { cwd: repoDir, homedir: fakeHome, tmpdir: '/non-overlapping-tmp' }),
        false,
      );
      assert.equal(
        isSafeExtraPathDir(repoNodeModulesBin, { cwd: repoDir, homedir: fakeHome, tmpdir: '/non-overlapping-tmp' }),
        false,
      );
      assert.equal(
        isSafeExtraPathDir(npxCacheDir, { cwd: fakeHome, homedir: fakeHome, tmpdir: '/non-overlapping-tmp' }),
        false,
      );
      // When invoked from a project subdirectory, enclosing repo-local bins are still rejected.
      const repoSubdir = path.join(repoDir, 'packages', 'sub');
      fs.mkdirSync(repoSubdir, { recursive: true });
      assert.equal(
        isSafeExtraPathDir(repoBin, { cwd: repoSubdir, homedir: fakeHome, tmpdir: '/non-overlapping-tmp' }),
        false,
      );
      // Windows root-relative paths without a drive letter or UNC share must be rejected.
      assert.equal(
        isSafeExtraPathDir('\\bin', {
          cwd: fakeHome,
          homedir: fakeHome,
          tmpdir: '/non-overlapping-tmp',
          platform: 'win32',
          requireExisting: false,
        }),
        false,
      );
      assert.equal(
        isSafeExtraPathDir('relative/bin', { cwd: fakeHome, homedir: fakeHome, tmpdir: '/non-overlapping-tmp', requireExisting: false }),
        false,
      );

      // buildEffectiveEnv appends PARLEY_EXTRA_PATH after inherited PATH and merges Path/PATH on Windows.
      const mergedWin = buildEffectiveEnv(
        {
          Path: 'C:\\Windows\\System32',
          PATH: 'C:\\Tools',
          PARLEY_EXTRA_PATH: 'C:\\Users\\example\\AppData\\Roaming\\npm;relative\\bad;C:\\repo\\node_modules\\.bin',
        },
        { platform: 'win32' },
      );
      assert.equal(mergedWin.Path, undefined);
      assert.equal(
        mergedWin.PATH,
        'C:\\Windows\\System32;C:\\Tools;C:\\Users\\example\\AppData\\Roaming\\npm',
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
