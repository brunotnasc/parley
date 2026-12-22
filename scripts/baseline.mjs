/**
 * Shared loader, validator, and writer for the pinned cross-version verification baseline
 * (`scripts/verify-baseline.json`). Excluded from the published npm tarball.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getRepoRoot } from '../src/utils/config.mjs';

export const BASELINE_PACKAGE_NAME = '@brunotnasc/parley';
export const BASELINE_REGISTRY_ORIGIN = 'https://registry.npmjs.org';
export const BASELINE_FILE_REL_PATH = 'scripts/verify-baseline.json';

const STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA512_SRI_RE = /^sha512-[A-Za-z0-9+/]{86}==$/;
const ALLOWED_BASELINE_KEYS = new Set(['version', 'integrity']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates that `integrity` is a canonical 64-byte Base64 SHA-512 Subresource Integrity digest.
 */
export function assertValidSha512Integrity(integrity, label = 'expected integrity digest') {
  if (typeof integrity !== 'string' || !SHA512_SRI_RE.test(integrity)) {
    throw new Error(`Invalid ${label}: "${integrity}". Expected canonical 64-byte sha512-... SRI.`);
  }
  const b64 = integrity.slice('sha512-'.length);
  const decoded = Buffer.from(b64, 'base64');
  if (decoded.length !== 64 || decoded.toString('base64') !== b64) {
    throw new Error(`Invalid ${label}: "${integrity}". Expected canonical 64-byte sha512-... SRI.`);
  }
  return integrity;
}

/**
 * Derives the canonical public npm tarball URL from trusted package constants and a validated
 * stable release version.
 */
export function deriveBaselineTarballUrl(version) {
  if (typeof version !== 'string' || !STABLE_SEMVER_RE.test(version)) {
    throw new Error(
      `Invalid baseline version "${version}". Expected a stable SemVer version (X.Y.Z without prerelease or +build).`,
    );
  }
  const [major, minor, patch] = version.split('.').map(Number);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    throw new Error(`Baseline version "${version}" exceeds safe integer range.`);
  }
  return `${BASELINE_REGISTRY_ORIGIN}/${BASELINE_PACKAGE_NAME}/-/parley-${version}.tgz`;
}

/**
 * Validates a parsed `scripts/verify-baseline.json` record and returns the derived baseline spec.
 */
export function validateBaselineRecord(raw) {
  if (!isPlainObject(raw)) {
    throw new Error(`${BASELINE_FILE_REL_PATH} must contain a JSON object.`);
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_BASELINE_KEYS.has(key)) {
      throw new Error(`${BASELINE_FILE_REL_PATH} contains unexpected key "${key}".`);
    }
  }
  const url = deriveBaselineTarballUrl(raw.version);
  const integrity = assertValidSha512Integrity(raw.integrity, `${BASELINE_FILE_REL_PATH} integrity`);

  return Object.freeze({
    name: BASELINE_PACKAGE_NAME,
    version: raw.version,
    url,
    integrity,
  });
}

/**
 * Loads and validates `scripts/verify-baseline.json` from `repoRoot`.
 */
export function loadBaselineRelease({ repoRoot = getRepoRoot() } = {}) {
  const filePath = path.join(repoRoot, BASELINE_FILE_REL_PATH);
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(
      `Unable to read ${BASELINE_FILE_REL_PATH}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${BASELINE_FILE_REL_PATH}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validateBaselineRecord(parsed);
}

/**
 * Validates and writes `scripts/verify-baseline.json` preserving existing line endings.
 */
export function writeBaselineRelease({ repoRoot = getRepoRoot(), version, integrity }) {
  const validated = validateBaselineRecord({ version, integrity });
  const filePath = path.join(repoRoot, BASELINE_FILE_REL_PATH);
  let eol = '\n';
  if (fs.existsSync(filePath)) {
    const existing = fs.readFileSync(filePath, 'utf8');
    if (existing.includes('\r\n')) eol = '\r\n';
  }
  const serialized = `${JSON.stringify({ version: validated.version, integrity: validated.integrity }, null, 2)}\n`.replace(
    /\n/g,
    eol,
  );
  fs.writeFileSync(filePath, serialized, 'utf8');
  return validated;
}
