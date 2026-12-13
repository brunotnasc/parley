import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_INSTALL_ROOT = path.resolve(MODULE_DIR, '..', '..');

function realpathOrResolve(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Symlink-safe main-module check so Unix npm global bin symlinks and Windows
 * drive-letter casing differences resolve reliably.
 */
export function isMainModule(
  importMetaUrl,
  argv1 = process.argv[1],
  platform = process.platform,
) {
  if (!argv1) return false;
  const target = realpathOrResolve(argv1);
  const current = realpathOrResolve(fileURLToPath(importMetaUrl));
  if (platform === 'win32') {
    return target.toLowerCase() === current.toLowerCase();
  }
  return target === current;
}

/**
 * Reads Parley's package version from `package.json` at the installation root.
 */
export function getPackageVersion(installRoot = DEFAULT_INSTALL_ROOT) {
  try {
    const pkgPath = path.join(installRoot, 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (typeof parsed?.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fall back to default below if package.json is absent in synthetic test fixtures.
  }
  return '0.1.0';
}

export function getParleyHome({ homedir = os.homedir() } = {}) {
  return path.join(homedir, '.parley');
}

export function getParleyReleasesDir(options = {}) {
  return path.join(getParleyHome(options), 'releases');
}

export function getParleyRegistrationPath(options = {}) {
  return path.join(getParleyHome(options), 'registration.json');
}

export function getParleyHomeConfigPath(options = {}) {
  return path.join(getParleyHome(options), 'config.json');
}
