#!/usr/bin/env node
/**
 * Zero-dependency release preparation, validation, tagging, registry verification,
 * and GitHub Release synchronization helper.
 * Excluded from the published npm tarball.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getRepoRoot } from '../src/utils/config.mjs';
import { isMainModule } from '../src/utils/entry.mjs';
import { resolveCommand } from '../src/utils/exec.mjs';
import {
  assertValidSha512Integrity,
  BASELINE_FILE_REL_PATH,
  deriveBaselineTarballUrl,
  loadBaselineRelease,
  writeBaselineRelease,
} from './baseline.mjs';

export { assertValidSha512Integrity };

export const PACKAGE_NAME = '@brunotnasc/parley';
export const EXPECTED_REPOSITORY_URL = 'git+https://github.com/brunotnasc/parley.git';
export const PLUGIN_MANIFEST_REL_PATH = path.join(
  'hosts',
  'antigravity',
  'plugins',
  'parley',
  'plugin.json',
);
export const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org';
export const MIN_OIDC_NPM_VERSION = '11.5.1';
export const MIN_OIDC_DIST_TAG_NPM_11_VERSION = '11.21.0';
export const MIN_OIDC_DIST_TAG_NPM_12_VERSION = '12.2.0';
export const DEFAULT_MAX_TARBALL_BYTES = 16 * 1024 * 1024;
export const DEFAULT_REGISTRY_TIMEOUT_MS = 15_000;
export const DEFAULT_NPM_COMMAND_TIMEOUT_MS = 30_000;

const CANONICAL_CATEGORIES = Object.freeze([
  'Added',
  'Changed',
  'Deprecated',
  'Removed',
  'Fixed',
  'Security',
]);

const BOOLEAN_FLAGS = new Set([
  'commit',
  'push',
  'dry-run',
  'json',
  'prerelease',
  'keep-baseline',
  'help',
]);
const CORE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(.+))?$/;
const PRERELEASE_IDENT_RE = /^(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)$/;
const NUMERIC_IDENT_RE = /^(?:0|[1-9]\d*)$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SAFE_REMOTE_RE = /^[A-Za-z0-9._/@:+-]+$/;
const CHANGELOG_HEADING_RE = /^## \[([^\]]+)\](.*)$/;
const CHANGELOG_RELEASED_TAIL_RE = /^ - (\d{4}-\d{2}-\d{2})$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parses a strict SemVer 2.0.0 release version.
 * Rejects `+build` metadata explicitly as release policy (npm disallows build metadata)
 * and rejects unsafe core integer components.
 */
export function parseSemver(raw, { allowBuildMetadata = false } = {}) {
  if (typeof raw !== 'string' || raw.length === 0 || raw !== raw.trim()) {
    throw new Error(`Invalid SemVer version: "${raw}".`);
  }
  let input = raw;
  const plusIdx = input.indexOf('+');
  if (plusIdx !== -1) {
    if (!allowBuildMetadata) {
      throw new Error(
        `Invalid release version "${raw}": SemVer "+build" metadata is not permitted for npm releases.`,
      );
    }
    const buildPart = input.slice(plusIdx + 1);
    if (!/^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/.test(buildPart)) {
      throw new Error(`Invalid SemVer build metadata in "${raw}".`);
    }
    input = input.slice(0, plusIdx);
  }

  const match = CORE_SEMVER_RE.exec(input);
  if (!match) {
    throw new Error(`Invalid SemVer version: "${raw}".`);
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    throw new Error(`SemVer numeric component exceeds safe integer range in "${raw}".`);
  }

  const prereleaseRaw = match[4];
  const prerelease = [];

  if (prereleaseRaw !== undefined) {
    const parts = prereleaseRaw.split('.');
    for (const part of parts) {
      if (!PRERELEASE_IDENT_RE.test(part)) {
        throw new Error(`Invalid SemVer prerelease identifier "${part}" in "${raw}".`);
      }
      prerelease.push(part);
    }
  }

  const isPrerelease = prerelease.length > 0;
  return {
    raw: input,
    major,
    minor,
    patch,
    prerelease,
    isPrerelease,
    baseVersion: `${major}.${minor}.${patch}`,
    distTag: isPrerelease ? 'next' : 'latest',
  };
}

/**
 * Compares two SemVer 2.0.0 versions per SemVer §11 precedence.
 * Returns -1 if a < b, 0 if a === b, 1 if a > b.
 */
export function compareSemver(aInput, bInput, options = {}) {
  const a = typeof aInput === 'string' ? parseSemver(aInput, options) : aInput;
  const b = typeof bInput === 'string' ? parseSemver(bInput, options) : bInput;

  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) {
      return a[field] < b[field] ? -1 : 1;
    }
  }

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;

    const aNum = NUMERIC_IDENT_RE.test(ai);
    const bNum = NUMERIC_IDENT_RE.test(bi);
    if (aNum && bNum) {
      const aBig = BigInt(ai);
      const bBig = BigInt(bi);
      return aBig < bBig ? -1 : 1;
    }
    if (aNum !== bNum) {
      return aNum ? -1 : 1;
    }
    return ai < bi ? -1 : 1;
  }

  if (aPre.length === bPre.length) return 0;
  return aPre.length < bPre.length ? -1 : 1;
}

/**
 * Validates an ISO `YYYY-MM-DD` calendar date (rejecting e.g. 2026-02-29 or 2026-02-30).
 */
export function isValidCalendarDate(dateStr) {
  if (typeof dateStr !== 'string') return false;
  const match = DATE_RE.exec(dateStr);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

export function getTodayUtcDate(now = new Date()) {
  const y = String(now.getUTCFullYear()).padStart(4, '0');
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Parses Keep-a-Changelog text and enforces:
 * - exactly one `## [Unreleased]` heading (no trailing text)
 * - every released heading uses `## [X.Y.Z] - YYYY-MM-DD` with strict SemVer and real calendar date
 * - no duplicate version headings
 * - strictly descending SemVer order across released sections
 */
export function parseChangelog(rawText) {
  if (typeof rawText !== 'string') {
    throw new Error('CHANGELOG.md content must be a string.');
  }
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const normalized = rawText.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  const headings = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('## ')) {
      const match = CHANGELOG_HEADING_RE.exec(line);
      if (!match) {
        throw new Error(`Malformed CHANGELOG.md heading at line ${i + 1}: "${line}"`);
      }
      headings.push({
        index: i,
        label: match[1],
        tail: match[2],
        rawLine: line,
      });
    }
  }

  const unreleasedHeadings = headings.filter((h) => h.label === 'Unreleased');
  if (unreleasedHeadings.length === 0) {
    throw new Error('CHANGELOG.md must contain a "## [Unreleased]" heading.');
  }
  if (unreleasedHeadings.length > 1) {
    throw new Error('CHANGELOG.md contains duplicate "## [Unreleased]" headings.');
  }
  const unreleasedHeading = unreleasedHeadings[0];
  if (unreleasedHeading.tail !== '') {
    throw new Error(
      `Invalid "## [Unreleased]" heading at line ${unreleasedHeading.index + 1}: "${unreleasedHeading.rawLine}"`,
    );
  }
  if (headings[0] !== unreleasedHeading) {
    throw new Error('"## [Unreleased]" must be the first release heading in CHANGELOG.md.');
  }

  const preamble = lines.slice(0, unreleasedHeading.index).join('\n').trimEnd();
  const nextAfterUnreleased = headings.length > 1 ? headings[1].index : lines.length;
  const unreleasedBody = lines
    .slice(unreleasedHeading.index + 1, nextAfterUnreleased)
    .join('\n')
    .trim();

  const seenVersions = new Set();
  const sections = [];
  for (let hIdx = 1; hIdx < headings.length; hIdx += 1) {
    const heading = headings[hIdx];
    const nextLineIdx = hIdx + 1 < headings.length ? headings[hIdx + 1].index : lines.length;
    const parsed = parseSemver(heading.label);
    const tailMatch = CHANGELOG_RELEASED_TAIL_RE.exec(heading.tail);
    if (!tailMatch) {
      throw new Error(
        `Release heading "${heading.rawLine}" at line ${heading.index + 1} must use format "## [X.Y.Z] - YYYY-MM-DD".`,
      );
    }
    const date = tailMatch[1];
    if (!isValidCalendarDate(date)) {
      throw new Error(
        `Invalid calendar date "${date}" in CHANGELOG.md heading "${heading.rawLine}" at line ${heading.index + 1}.`,
      );
    }
    if (seenVersions.has(parsed.raw)) {
      throw new Error(`Duplicate CHANGELOG.md heading for version "${parsed.raw}".`);
    }
    seenVersions.add(parsed.raw);

    if (sections.length > 0) {
      const previous = sections[sections.length - 1];
      if (compareSemver(previous.parsed, parsed) <= 0) {
        throw new Error(
          `CHANGELOG.md release headings must be in strictly descending SemVer order: "${previous.version}" precedes "${parsed.raw}".`,
        );
      }
    }

    const body = lines.slice(heading.index + 1, nextLineIdx).join('\n').trim();
    sections.push({
      version: parsed.raw,
      date,
      body,
      parsed,
    });
  }

  return {
    eol,
    preamble,
    unreleasedBody,
    sections,
  };
}

/**
 * Merges ordered Keep-a-Changelog section bodies (oldest RC -> newest RC -> optional Unreleased)
 * into a single cleanly categorized release body for prerelease-to-stable promotion.
 */
export function mergeChangelogBodies(bodies) {
  const looseChunks = [];
  const categoryEntries = new Map();
  const customCategoryOrder = [];

  for (const rawBody of bodies) {
    const trimmed = typeof rawBody === 'string' ? rawBody.trim() : '';
    if (!trimmed) continue;

    const lines = trimmed.replace(/\r\n/g, '\n').split('\n');
    let currentCategory = null;
    let currentLines = [];

    const flush = () => {
      const content = currentLines.join('\n').trim();
      if (!content) {
        currentLines = [];
        return;
      }
      if (currentCategory === null) {
        looseChunks.push(content);
      } else {
        if (!categoryEntries.has(currentCategory)) {
          categoryEntries.set(currentCategory, []);
          if (!CANONICAL_CATEGORIES.includes(currentCategory)) {
            customCategoryOrder.push(currentCategory);
          }
        }
        categoryEntries.get(currentCategory).push(content);
      }
      currentLines = [];
    };

    for (const line of lines) {
      const subMatch = /^###\s+(.+?)\s*$/.exec(line);
      if (subMatch) {
        flush();
        currentCategory = subMatch[1];
      } else {
        currentLines.push(line);
      }
    }
    flush();
  }

  const outBlocks = [];
  if (looseChunks.length > 0) {
    outBlocks.push(looseChunks.join('\n\n'));
  }

  const orderedCategories = [
    ...CANONICAL_CATEGORIES.filter((c) => categoryEntries.has(c)),
    ...customCategoryOrder,
  ];
  for (const category of orderedCategories) {
    const chunks = categoryEntries.get(category);
    outBlocks.push(`### ${category}\n${chunks.join('\n')}`);
  }

  return outBlocks.join('\n\n').trim();
}

function renderChangelog({ eol, preamble, unreleasedBody, sections }) {
  const blocks = [];
  if (preamble) {
    blocks.push(preamble);
  }
  blocks.push(unreleasedBody ? `## [Unreleased]\n\n${unreleasedBody}` : '## [Unreleased]');
  for (const section of sections) {
    const header = `## [${section.version}] - ${section.date}`;
    blocks.push(section.body ? `${header}\n\n${section.body}` : header);
  }
  return `${blocks.join('\n\n')}\n`.replace(/\n/g, eol);
}

export function createGitRunner(cwd) {
  return function runGit(args) {
    const res = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    if (res.error) {
      throw new Error(`Failed to run git ${args.join(' ')}: ${res.error.message}`);
    }
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
    };
  };
}

export function createGhRunner(cwd) {
  return function runGh(args) {
    const res = spawnSync('gh', args, {
      cwd,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    if (res.error) {
      throw new Error(`Failed to run gh ${args.join(' ')}: ${res.error.message}`);
    }
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
    };
  };
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJsonFile(filePath, data) {
  const existing = fs.readFileSync(filePath, 'utf8');
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const serialized = `${JSON.stringify(data, null, 2)}\n`.replace(/\n/g, eol);
  fs.writeFileSync(filePath, serialized, 'utf8');
}

function assertCleanGitTree(git) {
  const status = git(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all']);
  if (status.status !== 0) {
    throw new Error(`git status failed: ${status.stderr.trim()}`);
  }
  if (status.stdout.trim().length > 0) {
    throw new Error('Working tree is not clean. Commit or stash changes before running release commands.');
  }
}

function getCurrentBranchOrThrow(git) {
  const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (branch.status !== 0 || !branch.stdout.trim()) {
    throw new Error('Detached HEAD is not allowed for this release operation. Check out a branch first.');
  }
  return branch.stdout.trim();
}

export function assertValidRemoteName(remote) {
  if (typeof remote !== 'string' || remote.length === 0 || remote !== remote.trim()) {
    throw new Error(`Invalid Git remote name: "${remote}".`);
  }
  if (remote.startsWith('-') || !SAFE_REMOTE_RE.test(remote)) {
    throw new Error(`Unsafe Git remote name "${remote}".`);
  }
  return remote;
}

/**
 * Read-only validation of manifests, CHANGELOG.md (requiring the manifest version
 * to match the latest released section), provenance metadata, and optional tag match.
 */
export function verifyRelease({ repoRoot = getRepoRoot(), tag = null, notesOut = null } = {}) {
  const pkgPath = path.join(repoRoot, 'package.json');
  const pluginPath = path.join(repoRoot, PLUGIN_MANIFEST_REL_PATH);
  const changelogPath = path.join(repoRoot, 'CHANGELOG.md');

  const pkg = readJsonFile(pkgPath);
  const plugin = readJsonFile(pluginPath);
  const parsedVersion = parseSemver(pkg.version);

  if (pkg.name !== PACKAGE_NAME) {
    throw new Error(`Unexpected package.json name "${pkg.name}" (expected "${PACKAGE_NAME}").`);
  }
  if (pkg.publishConfig?.access !== 'public') {
    throw new Error('package.json must set publishConfig.access to "public".');
  }
  if (pkg.repository?.type !== 'git' || pkg.repository?.url !== EXPECTED_REPOSITORY_URL) {
    throw new Error(
      `package.json repository must match "${EXPECTED_REPOSITORY_URL}" for npm provenance.`,
    );
  }
  if (plugin.version !== pkg.version) {
    throw new Error(
      `Manifest version mismatch: package.json is "${pkg.version}" but ${PLUGIN_MANIFEST_REL_PATH} is "${plugin.version}".`,
    );
  }

  const expectedTag = `v${parsedVersion.raw}`;
  if (tag !== null && tag !== undefined) {
    if (typeof tag !== 'string' || !tag.startsWith('v')) {
      throw new Error(`Release tag "${tag}" must start with "v" (expected "${expectedTag}").`);
    }
    const parsedTagVersion = parseSemver(tag.slice(1));
    if (parsedTagVersion.raw !== parsedVersion.raw) {
      throw new Error(
        `Tag "${tag}" does not match manifest version "${parsedVersion.raw}" (expected "${expectedTag}").`,
      );
    }
  }

  const changelog = parseChangelog(fs.readFileSync(changelogPath, 'utf8'));
  const latestSection = changelog.sections[0];
  if (!latestSection) {
    throw new Error(
      `CHANGELOG.md is missing a dated section "## [${parsedVersion.raw}] - YYYY-MM-DD".`,
    );
  }
  if (latestSection.version !== parsedVersion.raw) {
    throw new Error(
      `Latest CHANGELOG.md section is "${latestSection.version}", expected manifest version "${parsedVersion.raw}".`,
    );
  }
  if (!latestSection.body || latestSection.body.trim().length === 0) {
    throw new Error(
      `CHANGELOG.md section "## [${parsedVersion.raw}] - ${latestSection.date}" is empty.`,
    );
  }

  const baseline = loadBaselineRelease({ repoRoot });
  const baselineCmp = compareSemver(baseline.version, parsedVersion);
  if (baselineCmp > 0) {
    throw new Error(
      `${BASELINE_FILE_REL_PATH} version "${baseline.version}" cannot be newer than manifest version "${parsedVersion.raw}".`,
    );
  }
  if (parsedVersion.raw !== '0.1.0' && baselineCmp === 0) {
    throw new Error(
      `${BASELINE_FILE_REL_PATH} version "${baseline.version}" must be strictly older than release version "${parsedVersion.raw}".`,
    );
  }

  if (notesOut) {
    fs.mkdirSync(path.dirname(path.resolve(notesOut)), { recursive: true });
    fs.writeFileSync(notesOut, `${latestSection.body.trim()}\n`, 'utf8');
  }

  return {
    ok: true,
    name: pkg.name,
    version: parsedVersion.raw,
    tag: expectedTag,
    date: latestSection.date,
    distTag: parsedVersion.distTag,
    isPrerelease: parsedVersion.isPrerelease,
    baselineVersion: baseline.version,
    notes: latestSection.body.trim(),
  };
}

/**
 * Prepares a release on a non-master release branch:
 * bumps package.json + plugin.json, stamps CHANGELOG.md (supporting RC-to-stable promotion),
 * advances `scripts/verify-baseline.json` when preparing from a newly published stable version
 * (unless `keepBaseline: true`), and optionally creates a plain imperative `Release X.Y.Z`
 * commit when `commit: true`.
 */
export async function prepareRelease({
  repoRoot = getRepoRoot(),
  version,
  date = getTodayUtcDate(),
  commit = false,
  dryRun = false,
  keepBaseline = false,
  registryUrl = DEFAULT_REGISTRY_URL,
  timeoutMs = DEFAULT_REGISTRY_TIMEOUT_MS,
  fetchImpl = fetch,
  git = createGitRunner(repoRoot),
} = {}) {
  const target = parseSemver(version);
  if (!isValidCalendarDate(date)) {
    throw new Error(`Invalid release date "${date}". Expected a real calendar date YYYY-MM-DD.`);
  }

  const branch = getCurrentBranchOrThrow(git);
  if (branch === 'master') {
    throw new Error(
      'Refusing to run "prepare" directly on master. Create a release branch (e.g. git checkout -b release/' +
        target.raw +
        ') for PR review.',
    );
  }
  assertCleanGitTree(git);

  const headRes = git(['rev-parse', 'HEAD']);
  if (headRes.status !== 0 || !headRes.stdout.trim()) {
    throw new Error(`Unable to resolve HEAD: ${headRes.stderr.trim()}`);
  }
  const headShaBefore = headRes.stdout.trim().toLowerCase();

  const pkgPath = path.join(repoRoot, 'package.json');
  const pluginPath = path.join(repoRoot, PLUGIN_MANIFEST_REL_PATH);
  const changelogPath = path.join(repoRoot, 'CHANGELOG.md');

  const pkg = readJsonFile(pkgPath);
  const plugin = readJsonFile(pluginPath);
  const current = parseSemver(pkg.version);
  const currentBaseline = loadBaselineRelease({ repoRoot });

  if (plugin.version !== pkg.version) {
    throw new Error(
      `Manifests are out of sync before prepare: package.json="${pkg.version}", plugin.json="${plugin.version}".`,
    );
  }
  if (compareSemver(target, current) <= 0) {
    throw new Error(
      `Target version "${target.raw}" must be greater than current version "${current.raw}".`,
    );
  }

  const changelog = parseChangelog(fs.readFileSync(changelogPath, 'utf8'));
  if (changelog.sections.some((s) => s.version === target.raw)) {
    throw new Error(`CHANGELOG.md already contains a section for version "${target.raw}".`);
  }
  if (changelog.sections.length > 0 && compareSemver(target, changelog.sections[0].parsed) <= 0) {
    throw new Error(
      `Target version "${target.raw}" must be greater than latest CHANGELOG.md version "${changelog.sections[0].version}".`,
    );
  }

  const matchingPrereleases = !target.isPrerelease
    ? changelog.sections
        .filter((s) => s.parsed.isPrerelease && s.parsed.baseVersion === target.baseVersion)
        .sort((a, b) => compareSemver(a.parsed, b.parsed))
    : [];

  let releaseNotes;
  const promotedFromPrereleases = [];
  if (matchingPrereleases.length > 0) {
    const bodiesToMerge = matchingPrereleases.map((s) => s.body);
    if (changelog.unreleasedBody.trim().length > 0) {
      bodiesToMerge.push(changelog.unreleasedBody);
    }
    releaseNotes = mergeChangelogBodies(bodiesToMerge);
    for (const s of matchingPrereleases) {
      promotedFromPrereleases.push(s.version);
    }
  } else {
    releaseNotes = changelog.unreleasedBody.trim();
  }

  if (!releaseNotes) {
    throw new Error(
      'CHANGELOG.md "## [Unreleased]" section is empty. Add user-visible release notes before running prepare.',
    );
  }

  // Advance scripts/verify-baseline.json automatically when moving off a published stable release
  // newer than the pinned baseline, unless --keep-baseline is explicitly requested.
  const needsBaselineAdvance =
    !current.isPrerelease && compareSemver(current, currentBaseline.version) > 0;
  let nextBaseline = null;
  if (needsBaselineAdvance && !keepBaseline) {
    const packument = await fetchPackument({
      packageName: PACKAGE_NAME,
      registryUrl,
      timeoutMs,
      fetchImpl,
    });
    const { versions } = validatePackumentShape(packument);
    const publishedMeta = versions[current.raw];
    if (!isPlainObject(publishedMeta)) {
      throw new Error(
        `Cannot advance ${BASELINE_FILE_REL_PATH}: "${PACKAGE_NAME}@${current.raw}" is not yet published on npm. ` +
          `Publish ${current.raw} first or pass --keep-baseline to explicitly retain "${currentBaseline.version}".`,
      );
    }
    if (publishedMeta.name !== PACKAGE_NAME) {
      throw new Error(
        `Malformed registry metadata for "${current.raw}": name "${publishedMeta.name}" != "${PACKAGE_NAME}".`,
      );
    }
    if (publishedMeta.version !== current.raw) {
      throw new Error(
        `Malformed registry metadata for "${current.raw}": version "${publishedMeta.version}" != "${current.raw}".`,
      );
    }
    const expectedTarballUrl = deriveBaselineTarballUrl(current.raw);
    if (publishedMeta?.dist?.tarball !== expectedTarballUrl) {
      throw new Error(
        `Malformed registry metadata for "${current.raw}": dist.tarball "${publishedMeta?.dist?.tarball}" != "${expectedTarballUrl}".`,
      );
    }
    const publishedIntegrity = assertValidSha512Integrity(
      publishedMeta?.dist?.integrity,
      `registry dist.integrity for ${current.raw}`,
    );
    nextBaseline = { version: current.raw, integrity: publishedIntegrity };

    // Reverify Git branch, HEAD, and clean working tree after the network await before mutating files.
    if (!dryRun) {
      const branchAfter = getCurrentBranchOrThrow(git);
      if (branchAfter !== branch) {
        throw new Error(
          `Branch changed during prepare ("${branch}" -> "${branchAfter}"). Aborting without writing files.`,
        );
      }
      const headAfterRes = git(['rev-parse', 'HEAD']);
      if (headAfterRes.status !== 0 || headAfterRes.stdout.trim().toLowerCase() !== headShaBefore) {
        throw new Error('HEAD changed during prepare. Aborting without writing files.');
      }
      assertCleanGitTree(git);
    }
  }

  const promotedSet = new Set(promotedFromPrereleases);
  const remainingSections =
    promotedSet.size > 0
      ? changelog.sections.filter((s) => !promotedSet.has(s.version))
      : changelog.sections;
  const updatedSections = [
    {
      version: target.raw,
      date,
      body: releaseNotes,
      parsed: target,
    },
    ...remainingSections,
  ];
  const updatedChangelog = renderChangelog({
    eol: changelog.eol,
    preamble: changelog.preamble,
    unreleasedBody: '',
    sections: updatedSections,
  });

  const commitMessage = `Release ${target.raw}`;

  if (!dryRun) {
    writeJsonFile(pkgPath, { ...pkg, version: target.raw });
    writeJsonFile(pluginPath, { ...plugin, version: target.raw });
    fs.writeFileSync(changelogPath, updatedChangelog, 'utf8');
    if (nextBaseline) {
      writeBaselineRelease({
        repoRoot,
        version: nextBaseline.version,
        integrity: nextBaseline.integrity,
      });
    }

    if (commit) {
      const filesToStage = [
        'package.json',
        PLUGIN_MANIFEST_REL_PATH.replace(/\\/g, '/'),
        'CHANGELOG.md',
      ];
      if (nextBaseline) {
        filesToStage.push(BASELINE_FILE_REL_PATH);
      }
      const addRes = git(['add', '--', ...filesToStage]);
      if (addRes.status !== 0) {
        throw new Error(`git add failed: ${addRes.stderr.trim()}`);
      }
      const commitRes = git(['commit', '-m', commitMessage]);
      if (commitRes.status !== 0) {
        throw new Error(`git commit failed: ${commitRes.stderr.trim()}`);
      }
    }
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    branch,
    fromVersion: current.raw,
    version: target.raw,
    date,
    distTag: target.distTag,
    isPrerelease: target.isPrerelease,
    promotedFromPrereleases,
    baseline: {
      fromVersion: currentBaseline.version,
      toVersion: nextBaseline ? nextBaseline.version : currentBaseline.version,
      integrity: nextBaseline ? nextBaseline.integrity : currentBaseline.integrity,
      updated: Boolean(nextBaseline),
      keptExplicitly: Boolean(needsBaselineAdvance && keepBaseline),
    },
    committed: Boolean(commit && !dryRun),
    willCommit: Boolean(commit),
    commitMessage,
    notes: releaseNotes,
  };
}

function parseLsRemoteSha(stdout, expectedRef) {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2 && parts[1] === expectedRef && /^[0-9a-f]{40,64}$/i.test(parts[0])) {
      return parts[0].toLowerCase();
    }
  }
  return null;
}

/**
 * Creates an annotated release tag on clean, synced `master` (post-merge),
 * optionally pushing it to `origin` when `push: true` with `--no-follow-tags`.
 * Supports safe recovery when a matching local annotated tag already points to HEAD.
 */
export function tagRelease({
  repoRoot = getRepoRoot(),
  version = null,
  push = false,
  dryRun = false,
  remote = 'origin',
  git = createGitRunner(repoRoot),
} = {}) {
  assertValidRemoteName(remote);

  const verified = verifyRelease({ repoRoot });
  if (version !== null && version !== undefined) {
    const normalizedArg = String(version).startsWith('v') ? String(version).slice(1) : String(version);
    const parsedArg = parseSemver(normalizedArg);
    if (parsedArg.raw !== verified.version) {
      throw new Error(
        `Requested version "${version}" does not match current manifest version "${verified.version}".`,
      );
    }
  }

  const branch = getCurrentBranchOrThrow(git);
  if (branch !== 'master') {
    throw new Error(
      `Refusing to tag from branch "${branch}". Release tags must be created post-merge on "master".`,
    );
  }
  assertCleanGitTree(git);

  const headRes = git(['rev-parse', 'HEAD']);
  if (headRes.status !== 0 || !headRes.stdout.trim()) {
    throw new Error(`Unable to resolve HEAD: ${headRes.stderr.trim()}`);
  }
  const headSha = headRes.stdout.trim().toLowerCase();

  // Resolve the single effective push URL and validate that exact push destination.
  const pushUrlsRes = git(['remote', 'get-url', '--push', '--all', remote]);
  if (pushUrlsRes.status !== 0) {
    throw new Error(
      `Unable to resolve push URL for remote "${remote}": ${pushUrlsRes.stderr.trim() || `exit ${pushUrlsRes.status}`}`,
    );
  }
  const pushUrls = pushUrlsRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (pushUrls.length !== 1) {
    throw new Error(
      `Remote "${remote}" must have exactly one push URL (found ${pushUrls.length}).`,
    );
  }
  const pushTarget = pushUrls[0];

  // Read-only remote lookup against the exact push destination (never mutates local refs, safe for --dry-run).
  const remoteMasterRes = git(['ls-remote', pushTarget, 'refs/heads/master']);
  if (remoteMasterRes.status !== 0) {
    throw new Error(
      `Unable to query remote "${remote}" for refs/heads/master: ${remoteMasterRes.stderr.trim() || `exit ${remoteMasterRes.status}`}`,
    );
  }
  const remoteMasterSha = parseLsRemoteSha(remoteMasterRes.stdout, 'refs/heads/master');
  if (!remoteMasterSha) {
    throw new Error(`Remote "${remote}" does not contain refs/heads/master.`);
  }
  if (remoteMasterSha !== headSha) {
    throw new Error(
      `Local master (${headSha.slice(0, 12)}) does not match ${remote}/master (${remoteMasterSha.slice(0, 12)}). Sync master before tagging.`,
    );
  }

  const tagName = verified.tag;
  const tagRef = `refs/tags/${tagName}`;
  const remoteTagRes = git(['ls-remote', pushTarget, tagRef]);
  if (remoteTagRes.status !== 0) {
    throw new Error(
      `Unable to query remote "${remote}" for ${tagRef}: ${remoteTagRes.stderr.trim() || `exit ${remoteTagRes.status}`}`,
    );
  }
  if (parseLsRemoteSha(remoteTagRes.stdout, tagRef)) {
    throw new Error(`Tag "${tagName}" already exists on remote "${remote}".`);
  }

  const localTagRes = git(['rev-parse', '--verify', '--quiet', tagRef]);
  let reusedLocalTag = false;
  if (localTagRes.status === 0) {
    const typeRes = git(['cat-file', '-t', tagRef]);
    const peeledRes = git(['rev-parse', `${tagRef}^{commit}`]);
    const isAnnotated = typeRes.status === 0 && typeRes.stdout.trim() === 'tag';
    const pointsToHead =
      peeledRes.status === 0 && peeledRes.stdout.trim().toLowerCase() === headSha;
    if (!isAnnotated || !pointsToHead) {
      throw new Error(
        `Local tag "${tagName}" already exists and is not an annotated tag pointing to HEAD (${headSha.slice(0, 12)}).`,
      );
    }
    if (!push) {
      throw new Error(
        `Annotated tag "${tagName}" already exists locally at HEAD (${headSha.slice(0, 12)}). Re-run with --push to push it to "${remote}".`,
      );
    }
    reusedLocalTag = true;
  }

  const tagMessage = `Release ${tagName}`;
  if (!dryRun) {
    if (!reusedLocalTag) {
      const createRes = git(['tag', '-a', tagName, '-m', tagMessage]);
      if (createRes.status !== 0) {
        throw new Error(`git tag failed: ${createRes.stderr.trim()}`);
      }
    }
    if (push) {
      const pushRes = git(['push', '--no-follow-tags', remote, `${tagRef}:${tagRef}`]);
      if (pushRes.status !== 0) {
        throw new Error(
          `git push ${remote} ${tagRef} failed: ${pushRes.stderr.trim()}. The local annotated tag "${tagName}" is preserved; re-run with --push after fixing remote connectivity to recover.`,
        );
      }
    }
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    version: verified.version,
    tag: tagName,
    commit: headSha,
    remote,
    reusedLocalTag,
    createdLocalTag: !dryRun && !reusedLocalTag,
    pushed: Boolean(push && !dryRun),
    willPush: Boolean(push),
  };
}

export function computeFileIntegrity(filePath, { maxBytes = DEFAULT_MAX_TARBALL_BYTES } = {}) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`File path is not a regular file: ${filePath}`);
  }
  if (stat.size === 0 || stat.size > maxBytes) {
    throw new Error(
      `File size (${stat.size} bytes) is out of allowed bounds (1..${maxBytes}): ${filePath}`,
    );
  }
  const digest = crypto.createHash('sha512').update(fs.readFileSync(filePath)).digest('base64');
  return `sha512-${digest}`;
}

export function assertMinNpmVersion(versionString, minVersion = MIN_OIDC_NPM_VERSION) {
  const trimmed = String(versionString ?? '').trim();
  const parsed = parseSemver(trimmed, { allowBuildMetadata: true });
  const minParsed = parseSemver(minVersion);
  if (compareSemver(parsed, minParsed) < 0) {
    throw new Error(
      `npm CLI ${parsed.raw} is too old for OIDC Trusted Publishing (minimum required: ${minParsed.raw}).`,
    );
  }
  return parsed.raw;
}

/**
 * Verifies npm CLI support for tokenless OIDC Trusted Publishing `npm dist-tag` commands
 * (requires npm >=11.21.0 on 11.x, >=12.2.0 on 12.x, or >=13.0.0).
 */
export function assertOidcDistTagNpmVersion(versionString) {
  const trimmed = String(versionString ?? '').trim();
  const parsed = parseSemver(trimmed, { allowBuildMetadata: true });
  const supported =
    (parsed.major === 11 && compareSemver(parsed, MIN_OIDC_DIST_TAG_NPM_11_VERSION) >= 0) ||
    (parsed.major === 12 && compareSemver(parsed, MIN_OIDC_DIST_TAG_NPM_12_VERSION) >= 0) ||
    compareSemver(parsed, '13.0.0') >= 0;
  if (!supported) {
    throw new Error(
      `npm CLI ${parsed.raw} does not support OIDC Trusted Publishing dist-tag management ` +
        `(minimum required: >=${MIN_OIDC_DIST_TAG_NPM_11_VERSION} on npm 11.x or >=${MIN_OIDC_DIST_TAG_NPM_12_VERSION} on npm 12.x).`,
    );
  }
  return parsed.raw;
}

function validatePackumentShape(packument) {
  if (!isPlainObject(packument)) {
    throw new Error('Malformed registry response: packument must be a JSON object.');
  }
  if (!isPlainObject(packument.versions)) {
    throw new Error('Malformed registry response: packument is missing a valid "versions" object.');
  }
  if (!isPlainObject(packument['dist-tags'])) {
    throw new Error('Malformed registry response: packument is missing a valid "dist-tags" object.');
  }
  return {
    versions: packument.versions,
    distTags: packument['dist-tags'],
  };
}

async function fetchPackument({
  packageName,
  registryUrl = DEFAULT_REGISTRY_URL,
  timeoutMs = DEFAULT_REGISTRY_TIMEOUT_MS,
  bypassCache = true,
  fetchImpl = fetch,
}) {
  const base = registryUrl.replace(/\/+$/, '');
  const parsedUrl = new URL(`${base}/${encodeURIComponent(packageName)}`);
  // Bypass npm's 300s Cloudflare edge cache (`public, max-age=300` ignores client
  // `Cache-Control: no-cache`; `?write=true` routes directly to origin as DYNAMIC).
  if (bypassCache) {
    parsedUrl.searchParams.set('write', 'true');
  }
  const url = parsedUrl.toString();
  const res = await fetchImpl(url, {
    headers: {
      Accept: 'application/json',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`Registry GET ${url} returned HTTP ${res.status}.`);
  }
  return res.json();
}

/**
 * Pre-publish registry gate:
 * - requires valid packument shape and valid `dist-tags.latest` baseline
 * - enforces `distTag === parsed.distTag` (stable -> latest, prerelease -> next)
 * - blocks dist-tag regressions (older release moving `latest` or `next` backwards)
 * - supports safe publication recovery if the exact version + integrity is already published
 * - fails closed if the version already exists with conflicting integrity
 */
export async function checkRegistryPrePublish({
  packageName = PACKAGE_NAME,
  version,
  distTag,
  isPrerelease = false,
  expectedIntegrity,
  registryUrl = DEFAULT_REGISTRY_URL,
  timeoutMs = DEFAULT_REGISTRY_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  const parsed = parseSemver(version);
  if (distTag !== 'latest' && distTag !== 'next') {
    throw new Error(`Unsupported dist-tag "${distTag}". Expected "latest" or "next".`);
  }
  if (Boolean(isPrerelease) !== parsed.isPrerelease) {
    throw new Error(`Prerelease flag does not match version "${parsed.raw}".`);
  }
  if (distTag !== parsed.distTag) {
    throw new Error(
      `Version "${parsed.raw}" must publish under dist-tag "${parsed.distTag}", not "${distTag}".`,
    );
  }
  assertValidSha512Integrity(expectedIntegrity);

  const packument = await fetchPackument({ packageName, registryUrl, timeoutMs, fetchImpl });
  const { versions, distTags } = validatePackumentShape(packument);

  if (typeof distTags.latest !== 'string' || distTags.latest.trim().length === 0) {
    throw new Error(
      `Malformed registry response: "${packageName}" is missing a valid "dist-tags.latest" baseline.`,
    );
  }
  const prePublishLatest = parseSemver(distTags.latest).raw;

  if (distTags.next !== undefined && distTags.next !== null) {
    if (typeof distTags.next !== 'string' || distTags.next.trim().length === 0) {
      throw new Error('Malformed registry response: "dist-tags.next" must be a non-empty SemVer string.');
    }
    parseSemver(distTags.next);
  }

  const existingTargetTagVersion = typeof distTags[distTag] === 'string' ? distTags[distTag] : null;
  if (existingTargetTagVersion) {
    const existingTagParsed = parseSemver(existingTargetTagVersion);
    if (compareSemver(parsed, existingTagParsed) < 0) {
      throw new Error(
        `Refusing to publish "${parsed.raw}" to "${distTag}": registry "${distTag}" is already at newer version "${existingTagParsed.raw}".`,
      );
    }
  }

  const existingVersion = versions[parsed.raw];
  if (existingVersion !== undefined) {
    if (!isPlainObject(existingVersion)) {
      throw new Error(`Malformed registry response: versions["${parsed.raw}"] is not an object.`);
    }
    const publishedIntegrity = existingVersion?.dist?.integrity ?? null;
    if (publishedIntegrity !== expectedIntegrity) {
      throw new Error(
        `Permanent integrity conflict: "${packageName}@${parsed.raw}" is already published with integrity "${publishedIntegrity}", expected "${expectedIntegrity}".`,
      );
    }
    return {
      ok: true,
      action: 'skip-publish',
      alreadyPublished: true,
      version: parsed.raw,
      distTag,
      prePublishLatest,
    };
  }

  return {
    ok: true,
    action: 'publish',
    alreadyPublished: false,
    version: parsed.raw,
    distTag,
    prePublishLatest,
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getProvenancePredicateType(versionMeta) {
  const attestations = versionMeta?.dist?.attestations;
  if (!isPlainObject(attestations)) return null;
  if (typeof attestations.url !== 'string' || attestations.url.trim().length === 0) return null;
  const predicateType = attestations?.provenance?.predicateType;
  if (typeof predicateType !== 'string' || !predicateType.startsWith('https://slsa.dev/provenance/')) {
    return null;
  }
  return predicateType;
}

/**
 * Post-publish registry propagation retry loop with permanent-failure fast-fail:
 * - enforces `distTag === parsed.distTag` and requires `prePublishLatest` for prereleases
 * - fails immediately on integrity mismatch or prerelease `latest` violation
 * - retries boundedly while waiting for version visibility, dist-tag, or provenance propagation
 */
export async function verifyRegistryPublished({
  packageName = PACKAGE_NAME,
  version,
  distTag,
  isPrerelease = false,
  expectedIntegrity,
  prePublishLatest = null,
  registryUrl = DEFAULT_REGISTRY_URL,
  maxAttempts = 12,
  delayMs = 5000,
  timeoutMs = DEFAULT_REGISTRY_TIMEOUT_MS,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
} = {}) {
  const parsed = parseSemver(version);
  if (distTag !== 'latest' && distTag !== 'next') {
    throw new Error(`Unsupported dist-tag "${distTag}". Expected "latest" or "next".`);
  }
  if (Boolean(isPrerelease) !== parsed.isPrerelease) {
    throw new Error(`Prerelease flag does not match version "${parsed.raw}".`);
  }
  if (distTag !== parsed.distTag) {
    throw new Error(
      `Version "${parsed.raw}" must verify against dist-tag "${parsed.distTag}", not "${distTag}".`,
    );
  }
  assertValidSha512Integrity(expectedIntegrity);

  let expectedLatestBaseline = null;
  if (isPrerelease) {
    if (typeof prePublishLatest !== 'string' || prePublishLatest.trim().length === 0) {
      throw new Error(
        `Prerelease verification for "${parsed.raw}" requires a valid prePublishLatest baseline.`,
      );
    }
    expectedLatestBaseline = parseSemver(prePublishLatest).raw;
  } else if (prePublishLatest !== null && prePublishLatest !== undefined && prePublishLatest !== '') {
    expectedLatestBaseline = parseSemver(prePublishLatest).raw;
  }

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`maxAttempts must be a positive integer (got ${maxAttempts}).`);
  }
  if (!Number.isInteger(delayMs) || delayMs < 0) {
    throw new Error(`delayMs must be a non-negative integer (got ${delayMs}).`);
  }

  let lastPendingReason = 'unknown';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let packument;
    try {
      packument = await fetchPackument({ packageName, registryUrl, timeoutMs, fetchImpl });
    } catch (err) {
      lastPendingReason = `registry query failed: ${err instanceof Error ? err.message : String(err)}`;
      if (attempt < maxAttempts) {
        await sleepImpl(delayMs);
        continue;
      }
      break;
    }

    let versions;
    let distTags;
    try {
      ({ versions, distTags } = validatePackumentShape(packument));
    } catch (err) {
      lastPendingReason = err instanceof Error ? err.message : String(err);
      if (attempt < maxAttempts) {
        await sleepImpl(delayMs);
        continue;
      }
      break;
    }

    if (typeof distTags.latest !== 'string' || distTags.latest.trim().length === 0) {
      lastPendingReason = 'registry response missing dist-tags.latest';
      if (attempt < maxAttempts) {
        await sleepImpl(delayMs);
        continue;
      }
      break;
    }
    const currentLatest = parseSemver(distTags.latest).raw;

    if (isPrerelease) {
      if (currentLatest === parsed.raw) {
        throw new Error(
          `Permanent dist-tag violation: prerelease "${parsed.raw}" moved "latest" to "${currentLatest}".`,
        );
      }
      if (currentLatest !== expectedLatestBaseline) {
        throw new Error(
          `Permanent dist-tag violation: "latest" changed from "${expectedLatestBaseline}" to "${currentLatest}" during prerelease publish.`,
        );
      }
    }

    const versionMeta = versions[parsed.raw];
    if (!versionMeta) {
      lastPendingReason = `version "${parsed.raw}" not yet visible on registry`;
    } else if (!isPlainObject(versionMeta)) {
      throw new Error(`Malformed registry response: versions["${parsed.raw}"] is not an object.`);
    } else {
      const publishedIntegrity = versionMeta?.dist?.integrity ?? null;
      if (publishedIntegrity !== expectedIntegrity) {
        throw new Error(
          `Permanent integrity mismatch for "${packageName}@${parsed.raw}": registry has "${publishedIntegrity}", expected "${expectedIntegrity}".`,
        );
      }

      const predicateType = getProvenancePredicateType(versionMeta);
      if (!predicateType) {
        lastPendingReason = 'provenance attestation metadata not yet present in dist.attestations';
      } else if (distTags[distTag] !== parsed.raw) {
        lastPendingReason = `dist-tag "${distTag}" is "${distTags[distTag] ?? 'unset'}", waiting for "${parsed.raw}"`;
      } else {
        return {
          ok: true,
          attempts: attempt,
          version: parsed.raw,
          distTag,
          integrity: publishedIntegrity,
          provenancePredicateType: predicateType,
          latest: currentLatest,
        };
      }
    }

    if (attempt < maxAttempts) {
      await sleepImpl(delayMs);
    }
  }

  throw new Error(
    `Timed out after ${maxAttempts} attempt(s) verifying "${packageName}@${parsed.raw}" on registry: ${lastPendingReason}.`,
  );
}

export function createNpmRunner(
  env = process.env,
  { timeoutMs = DEFAULT_NPM_COMMAND_TIMEOUT_MS, spawnSyncImpl = spawnSync } = {},
) {
  return function runNpm(args) {
    const resolved = resolveNpmInvocation(env);
    const res = spawnSyncImpl(resolved.executable, [...resolved.prefixArgs, ...args], {
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
    });
    if (res.error) {
      if (res.error.code === 'ETIMEDOUT') {
        throw new Error(`npm ${args.join(' ')} timed out after ${timeoutMs}ms.`);
      }
      throw new Error(`Failed to run npm ${args.join(' ')}: ${res.error.message}`);
    }
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
    };
  };
}

function normalizeRegistryUrl(rawUrl, label = 'registry URL') {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error(`Invalid ${label}: expected a non-empty URL.`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid ${label}: "${rawUrl}".`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported ${label} protocol "${parsed.protocol}" in "${rawUrl}".`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Resolves the effective npm registry URL for `packageName` (honoring `@scope:registry`
 * before falling back to default `registry`) via `npm config list --json`.
 */
export function resolveEffectiveNpmRegistry({
  packageName = PACKAGE_NAME,
  runNpm = createNpmRunner(),
} = {}) {
  const res = runNpm(['config', 'list', '--json']);
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || `exit code ${res.status}`).trim();
    throw new Error(`Unable to determine effective npm registry via "npm config list --json": ${detail}`);
  }
  let cfg;
  try {
    cfg = JSON.parse(res.stdout);
  } catch (err) {
    throw new Error(
      `Malformed JSON from "npm config list --json": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(cfg)) {
    throw new Error('Malformed JSON from "npm config list --json": expected an object.');
  }
  const scope = packageName.startsWith('@') && packageName.includes('/')
    ? packageName.slice(0, packageName.indexOf('/'))
    : null;
  const scopedRegistry = scope ? cfg[`${scope}:registry`] : undefined;
  const effectiveRaw =
    typeof scopedRegistry === 'string' && scopedRegistry.trim().length > 0
      ? scopedRegistry
      : cfg.registry;
  return normalizeRegistryUrl(effectiveRaw, 'effective npm registry');
}

function hasExplicitNextProperty(distTags) {
  return Object.prototype.hasOwnProperty.call(distTags, 'next') && distTags.next !== undefined;
}

function inspectNextDistTagEligibility(distTags, targetParsed, packageName) {
  if (typeof distTags.latest !== 'string' || distTags.latest.trim().length === 0) {
    throw new Error(
      `Malformed registry response: "${packageName}" is missing a valid "dist-tags.latest" baseline.`,
    );
  }
  const latest = parseSemver(distTags.latest).raw;
  if (latest !== targetParsed.raw) {
    throw new Error(
      `Refusing to prune "next" dist-tag: registry "latest" is "${latest}", expected "${targetParsed.raw}".`,
    );
  }
  if (!hasExplicitNextProperty(distTags)) {
    return {
      eligible: false,
      result: {
        ok: true,
        action: 'noop',
        reason: 'next-absent',
        version: targetParsed.raw,
        latest,
        removedNext: null,
        attempts: 0,
      },
    };
  }
  if (typeof distTags.next !== 'string' || distTags.next.trim().length === 0) {
    throw new Error('Malformed registry response: "dist-tags.next" must be a non-empty SemVer string.');
  }
  const nextParsed = parseSemver(distTags.next);
  if (!nextParsed.isPrerelease) {
    return {
      eligible: false,
      result: {
        ok: true,
        action: 'preserved',
        reason: 'next-not-prerelease',
        version: targetParsed.raw,
        latest,
        next: nextParsed.raw,
        removedNext: null,
        attempts: 0,
      },
    };
  }
  if (compareSemver(nextParsed, targetParsed) > 0) {
    return {
      eligible: false,
      result: {
        ok: true,
        action: 'preserved',
        reason: 'next-newer-than-stable',
        version: targetParsed.raw,
        latest,
        next: nextParsed.raw,
        removedNext: null,
        attempts: 0,
      },
    };
  }
  return {
    eligible: true,
    latest,
    nextParsed,
  };
}

function formatSafePruneRemediation(packageName, version) {
  return (
    `Inspect current dist-tags with "npm dist-tag ls ${packageName}" and remove "next" only if it still ` +
    `points to a superseded prerelease (or re-run "node scripts/release.mjs prune-next --version ${version}").`
  );
}

/**
 * Removes a superseded prerelease `next` dist-tag after a stable release is verified on `latest`:
 * - requires a stable target version and fresh registry `dist-tags.latest === version`
 * - no-ops when `next` is absent; preserves `next` when non-prerelease or newer than `version`
 * - rejects explicit `next: null` or malformed dist-tag values
 * - verifies npm CLI OIDC dist-tag support (>=11.21.0 / >=12.2.0) and effective registry match
 * - performs a final fresh eligibility check immediately before `npm dist-tag rm --fetch-retries=0`
 * - re-reads fresh registry state on CLI failure/timeout rather than blindly retrying a deletion
 * - verifies `next` removal and unchanged `latest` with bounded uncached retries
 */
export async function pruneSupersededNextDistTag({
  packageName = PACKAGE_NAME,
  version,
  registryUrl = DEFAULT_REGISTRY_URL,
  maxAttempts = 6,
  delayMs = 5000,
  timeoutMs = DEFAULT_REGISTRY_TIMEOUT_MS,
  npmVersion = null,
  effectiveRegistry = null,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  runNpm = createNpmRunner(),
} = {}) {
  const parsed = parseSemver(version);
  if (parsed.isPrerelease) {
    throw new Error(`Cannot prune "next" dist-tag for prerelease version "${parsed.raw}".`);
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`maxAttempts must be a positive integer (got ${maxAttempts}).`);
  }
  if (!Number.isInteger(delayMs) || delayMs < 0) {
    throw new Error(`delayMs must be a non-negative integer (got ${delayMs}).`);
  }
  const normalizedTargetRegistry = normalizeRegistryUrl(registryUrl, 'registryUrl');
  const safeRemediation = formatSafePruneRemediation(packageName, parsed.raw);

  const initialPackument = await fetchPackument({
    packageName,
    registryUrl: normalizedTargetRegistry,
    timeoutMs,
    bypassCache: true,
    fetchImpl,
  });
  const { distTags: initialDistTags } = validatePackumentShape(initialPackument);
  const initialCheck = inspectNextDistTagEligibility(initialDistTags, parsed, packageName);
  if (!initialCheck.eligible) {
    return initialCheck.result;
  }

  const resolvedNpmVersion = assertOidcDistTagNpmVersion(npmVersion ?? getLocalNpmVersion());
  const resolvedEffectiveRegistry = normalizeRegistryUrl(
    effectiveRegistry ?? resolveEffectiveNpmRegistry({ packageName, runNpm }),
    'effective npm registry',
  );
  if (resolvedEffectiveRegistry !== normalizedTargetRegistry) {
    throw new Error(
      `Refusing to prune "next" dist-tag: effective npm registry "${resolvedEffectiveRegistry}" does not match target registry "${normalizedTargetRegistry}".`,
    );
  }

  // Final fresh eligibility re-check immediately before mutation to narrow the check-to-delete window.
  const preDeletePackument = await fetchPackument({
    packageName,
    registryUrl: normalizedTargetRegistry,
    timeoutMs,
    bypassCache: true,
    fetchImpl,
  });
  const { distTags: preDeleteDistTags } = validatePackumentShape(preDeletePackument);
  const preDeleteCheck = inspectNextDistTagEligibility(preDeleteDistTags, parsed, packageName);
  if (!preDeleteCheck.eligible) {
    return preDeleteCheck.result;
  }
  const { nextParsed } = preDeleteCheck;

  let cliError = null;
  let cliRes = null;
  try {
    cliRes = runNpm(['dist-tag', 'rm', packageName, 'next', '--fetch-retries=0']);
  } catch (err) {
    cliError = err instanceof Error ? err.message : String(err);
  }
  if (!cliError && cliRes.status !== 0) {
    const detail = (cliRes.stderr || cliRes.stdout || `exit code ${cliRes.status}`).trim();
    cliError = `npm dist-tag rm ${packageName} next failed (status ${cliRes.status}): ${detail}`;
  }

  if (cliError) {
    let recheckPackument;
    try {
      recheckPackument = await fetchPackument({
        packageName,
        registryUrl: normalizedTargetRegistry,
        timeoutMs,
        bypassCache: true,
        fetchImpl,
      });
    } catch (recheckErr) {
      throw new Error(
        `${cliError}; registry re-check also failed (${recheckErr instanceof Error ? recheckErr.message : String(recheckErr)}). ${safeRemediation}`,
      );
    }

    const { distTags: recheckDistTags } = validatePackumentShape(recheckPackument);
    if (typeof recheckDistTags.latest !== 'string' || recheckDistTags.latest.trim().length === 0) {
      throw new Error(
        `${cliError}; registry re-check missing valid "dist-tags.latest". ${safeRemediation}`,
      );
    }
    const recheckLatest = parseSemver(recheckDistTags.latest).raw;
    if (recheckLatest !== parsed.raw) {
      throw new Error(
        `${cliError}; registry "latest" changed unexpectedly to "${recheckLatest}" (expected "${parsed.raw}"). Do not blindly delete "next"; ${safeRemediation}`,
      );
    }
    if (!hasExplicitNextProperty(recheckDistTags)) {
      return {
        ok: true,
        action: 'removed',
        reason: 'recovered-after-cli-error',
        version: parsed.raw,
        latest: recheckLatest,
        removedNext: nextParsed.raw,
        npmVersion: resolvedNpmVersion,
        recoveredFromCliError: true,
        cliError,
        attempts: 1,
      };
    }
    if (typeof recheckDistTags.next !== 'string' || recheckDistTags.next.trim().length === 0) {
      throw new Error(
        `${cliError}; registry re-check returned malformed "dist-tags.next". ${safeRemediation}`,
      );
    }
    const recheckNextParsed = parseSemver(recheckDistTags.next);
    if (recheckNextParsed.raw !== nextParsed.raw) {
      throw new Error(
        `${cliError}; concurrent dist-tag change detected ("next" is now "${recheckNextParsed.raw}", was "${nextParsed.raw}"). Do not delete "next" unless confirmed superseded; inspect with "npm dist-tag ls ${packageName}".`,
      );
    }
    throw new Error(
      `${cliError}; dist-tag "next" is still "${recheckNextParsed.raw}". ${safeRemediation}`,
    );
  }

  let lastPendingReason = 'unknown';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let packument;
    try {
      packument = await fetchPackument({
        packageName,
        registryUrl: normalizedTargetRegistry,
        timeoutMs,
        bypassCache: true,
        fetchImpl,
      });
    } catch (err) {
      lastPendingReason = `registry query failed: ${err instanceof Error ? err.message : String(err)}`;
      if (attempt < maxAttempts) {
        await sleepImpl(delayMs);
        continue;
      }
      break;
    }

    let distTags;
    try {
      ({ distTags } = validatePackumentShape(packument));
    } catch (err) {
      lastPendingReason = err instanceof Error ? err.message : String(err);
      if (attempt < maxAttempts) {
        await sleepImpl(delayMs);
        continue;
      }
      break;
    }

    if (typeof distTags.latest !== 'string' || distTags.latest.trim().length === 0) {
      lastPendingReason = 'registry response missing dist-tags.latest';
      if (attempt < maxAttempts) {
        await sleepImpl(delayMs);
        continue;
      }
      break;
    }
    const verifiedLatest = parseSemver(distTags.latest).raw;
    if (verifiedLatest !== parsed.raw) {
      throw new Error(
        `Unexpected "latest" dist-tag change while verifying "next" removal: expected "${parsed.raw}", got "${verifiedLatest}". Do not blindly delete "next"; inspect with "npm dist-tag ls ${packageName}".`,
      );
    }

    if (!hasExplicitNextProperty(distTags)) {
      return {
        ok: true,
        action: 'removed',
        reason: 'superseded-prerelease-removed',
        version: parsed.raw,
        latest: verifiedLatest,
        removedNext: nextParsed.raw,
        npmVersion: resolvedNpmVersion,
        recoveredFromCliError: false,
        attempts: attempt,
      };
    }
    if (typeof distTags.next !== 'string' || distTags.next.trim().length === 0) {
      throw new Error('Malformed registry response: "dist-tags.next" must be a non-empty SemVer string.');
    }
    const verifiedNext = parseSemver(distTags.next).raw;
    if (verifiedNext !== nextParsed.raw) {
      throw new Error(
        `Concurrent dist-tag change detected: "next" changed from "${nextParsed.raw}" to "${verifiedNext}" during cleanup. Do not delete "next" unless confirmed superseded; inspect with "npm dist-tag ls ${packageName}".`,
      );
    }

    lastPendingReason = `dist-tag "next" is still "${verifiedNext}"`;
    if (attempt < maxAttempts) {
      await sleepImpl(delayMs);
    }
  }

  throw new Error(
    `Timed out after ${maxAttempts} attempt(s) verifying removal of "next" dist-tag ("${nextParsed.raw}") for "${packageName}": ${lastPendingReason}. ${safeRemediation}`,
  );
}

/**
 * Idempotently creates or verifies a published GitHub Release for a release tag:
 * - rejects unpublished draft releases
 * - verifies tagName, peeled commit, prerelease flag, and exact changelog notes on existing releases
 * - prevents reruns of an older stable release from moving GitHub's Latest badge backwards
 */
export function syncGitHubRelease({
  tag,
  targetSha,
  isPrerelease = false,
  notesFile,
  cwd = getRepoRoot(),
  runGh = createGhRunner(cwd),
  runGit = createGitRunner(cwd),
} = {}) {
  if (typeof tag !== 'string' || !tag.startsWith('v')) {
    throw new Error(`Invalid GitHub release tag "${tag}".`);
  }
  const parsedVersion = parseSemver(tag.slice(1));
  if (Boolean(isPrerelease) !== parsedVersion.isPrerelease) {
    throw new Error(`Prerelease flag does not match tag "${tag}".`);
  }
  if (typeof targetSha !== 'string' || !/^[0-9a-f]{40}$/i.test(targetSha)) {
    throw new Error(`Invalid target commit SHA "${targetSha}".`);
  }
  const normalizedTargetSha = targetSha.toLowerCase();
  const expectedNotes = fs.readFileSync(notesFile, 'utf8').replace(/\r\n/g, '\n').trim();
  if (!expectedNotes) {
    throw new Error(`Release notes file "${notesFile}" is empty.`);
  }

  // Always verify local tag peels to the expected target commit before verifying or creating a release.
  const peeled = runGit(['rev-parse', `refs/tags/${tag}^{commit}`]);
  if (peeled.status !== 0 || peeled.stdout.trim().toLowerCase() !== normalizedTargetSha) {
    throw new Error(
      `Release tag "${tag}" does not resolve to ${normalizedTargetSha} (got "${peeled.stdout.trim()}").`,
    );
  }

  const view = runGh([
    'release',
    'view',
    tag,
    '--json',
    'tagName,targetCommitish,isDraft,isPrerelease,publishedAt,body',
  ]);

  if (view.status === 0) {
    const existing = JSON.parse(view.stdout);
    if (existing.isDraft === true || !existing.publishedAt) {
      throw new Error(
        `Existing GitHub Release "${tag}" is an unpublished draft (isDraft=${existing.isDraft}, publishedAt=${existing.publishedAt ?? 'null'}).`,
      );
    }
    if (existing.tagName !== tag) {
      throw new Error(`Existing release tagName "${existing.tagName}" != "${tag}".`);
    }
    if (
      typeof existing.targetCommitish === 'string' &&
      /^[0-9a-f]{40}$/i.test(existing.targetCommitish) &&
      existing.targetCommitish.toLowerCase() !== normalizedTargetSha
    ) {
      throw new Error(
        `Existing release targetCommitish "${existing.targetCommitish}" != "${normalizedTargetSha}".`,
      );
    }
    if (Boolean(existing.isPrerelease) !== Boolean(isPrerelease)) {
      throw new Error(
        `Existing release isPrerelease=${existing.isPrerelease}, expected ${Boolean(isPrerelease)}.`,
      );
    }
    const actualNotes = String(existing.body ?? '').replace(/\r\n/g, '\n').trim();
    if (actualNotes !== expectedNotes) {
      throw new Error(`Existing release body for "${tag}" does not match CHANGELOG.md.`);
    }
    return {
      ok: true,
      action: 'verified-existing',
      tag,
      isPrerelease: Boolean(isPrerelease),
      isLatest: null,
    };
  }

  const viewErr = `${view.stderr || ''}\n${view.stdout || ''}`.trim();
  if (!/release not found/i.test(viewErr)) {
    throw new Error(`gh release view failed for "${tag}": ${viewErr || `exit ${view.status}`}`);
  }

  let markLatest = !isPrerelease;
  if (!isPrerelease) {
    // Query GitHub's current Latest release directly (avoids list pagination limits).
    const latestRes = runGh(['release', 'view', '--json', 'tagName,isDraft,isPrerelease']);
    if (latestRes.status === 0) {
      const latestRel = JSON.parse(latestRes.stdout);
      if (
        latestRel &&
        !latestRel.isDraft &&
        !latestRel.isPrerelease &&
        typeof latestRel.tagName === 'string' &&
        latestRel.tagName.startsWith('v')
      ) {
        const latestSemver = parseSemver(latestRel.tagName.slice(1));
        if (!latestSemver.isPrerelease && compareSemver(latestSemver, parsedVersion) > 0) {
          markLatest = false;
        }
      }
    } else {
      const latestErr = `${latestRes.stderr || ''}\n${latestRes.stdout || ''}`.trim();
      if (!/release not found/i.test(latestErr)) {
        throw new Error(
          `gh release view (latest) failed before creating "${tag}": ${latestErr || `exit ${latestRes.status}`}`,
        );
      }
    }
  }

  const createArgs = [
    'release',
    'create',
    tag,
    '--verify-tag',
    '--title',
    tag,
    '--notes-file',
    notesFile,
  ];
  if (isPrerelease) {
    createArgs.push('--prerelease', '--latest=false');
  } else if (markLatest) {
    createArgs.push('--latest');
  } else {
    createArgs.push('--latest=false');
  }

  const created = runGh(createArgs);
  if (created.status !== 0) {
    throw new Error(
      `gh release create failed for "${tag}": ${created.stderr.trim() || created.stdout.trim() || `exit ${created.status}`}`,
    );
  }

  return {
    ok: true,
    action: 'created',
    tag,
    isPrerelease: Boolean(isPrerelease),
    isLatest: markLatest,
  };
}

/**
 * Parses CLI flags strictly:
 * - rejects `--flag=value` for presence-only boolean flags (e.g. `--push=false`, `--commit=false`, `--dry-run=`)
 * - rejects duplicate flags
 */
export function parseFlags(argv) {
  const positionals = [];
  const flags = new Map();

  const setUnique = (name, value) => {
    if (flags.has(name)) {
      throw new Error(`Duplicate flag "--${name}".`);
    }
    flags.set(name, value);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const name = arg.slice(2, eqIdx);
      const value = arg.slice(eqIdx + 1);
      if (BOOLEAN_FLAGS.has(name)) {
        throw new Error(
          `Boolean flag "--${name}" does not accept a value (got "${arg}"). Pass "--${name}" to enable it or omit it.`,
        );
      }
      if (!value) {
        throw new Error(`Flag "--${name}" requires a non-empty value.`);
      }
      setUnique(name, value);
      continue;
    }
    const name = arg.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      setUnique(name, true);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Flag "--${name}" requires a value.`);
    }
    setUnique(name, next);
    i += 1;
  }
  return { positionals, flags };
}

function assertAllowedFlags(flags, allowed) {
  const allowedSet = new Set(allowed);
  for (const key of flags.keys()) {
    if (!allowedSet.has(key)) {
      throw new Error(`Unknown flag "--${key}".`);
    }
  }
}

function formatHelp() {
  return [
    'Usage:',
    '  node scripts/release.mjs prepare <version> [--date YYYY-MM-DD] [--commit] [--keep-baseline] [--dry-run] [--json]',
    '  node scripts/release.mjs verify [--tag vX.Y.Z] [--notes-out <path>] [--json]',
    '  node scripts/release.mjs tag [version] [--push] [--dry-run] [--remote origin] [--json]',
    '  node scripts/release.mjs hash <filePath>',
    '  node scripts/release.mjs pre-publish --version <v> --dist-tag <tag> --integrity <sha512-...> [--prerelease] [--min-npm 11.5.1] [--json]',
    '  node scripts/release.mjs post-publish --version <v> --dist-tag <tag> --integrity <sha512-...> [--prerelease] [--pre-publish-latest <v>] [--attempts 12] [--delay-ms 5000] [--json]',
    '  node scripts/release.mjs prune-next --version <v> [--attempts 6] [--delay-ms 5000] [--json]',
    '  node scripts/release.mjs github-release --tag vX.Y.Z --target-sha <sha> --notes-file <path> [--prerelease] [--json]',
  ].join('\n');
}

function resolveNpmInvocation(env = process.env) {
  if (process.platform !== 'win32') {
    return resolveCommand('npm', { env });
  }
  const candidates = [];
  if (process.env.npm_execpath && /\.(?:[cm]?js)$/i.test(process.env.npm_execpath)) {
    candidates.push(process.env.npm_execpath);
  }
  candidates.push(path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const pathVal = env.PATH ?? env.Path ?? '';
  for (const dir of pathVal.split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { executable: process.execPath, prefixArgs: [candidate] };
    }
  }
  return resolveCommand('npm', { env });
}

function getLocalNpmVersion(env = process.env) {
  const resolved = resolveNpmInvocation(env);
  const res = spawnSync(resolved.executable, [...resolved.prefixArgs, '--version'], {
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: DEFAULT_NPM_COMMAND_TIMEOUT_MS,
  });
  if (res.error || res.status !== 0) {
    throw new Error(`Unable to determine npm version: ${res.error?.message ?? res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

export async function runReleaseCli(
  argv,
  {
    repoRoot = getRepoRoot(),
    stdout = console.log,
    fetchImpl = fetch,
    runNpm = undefined,
    npmVersion = null,
    effectiveRegistry = null,
    sleepImpl = defaultSleep,
  } = {},
) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    stdout(formatHelp());
    return 0;
  }

  const { positionals, flags } = parseFlags(rest);
  if (flags.get('help')) {
    stdout(formatHelp());
    return 0;
  }

  if (command === 'prepare') {
    assertAllowedFlags(flags, ['date', 'commit', 'keep-baseline', 'dry-run', 'registry-url', 'json']);
    if (positionals.length !== 1) {
      throw new Error('prepare requires exactly one <version> argument.');
    }
    const result = await prepareRelease({
      repoRoot,
      version: positionals[0],
      date: flags.has('date') ? String(flags.get('date')) : getTodayUtcDate(),
      commit: flags.get('commit') === true,
      dryRun: flags.get('dry-run') === true,
      keepBaseline: flags.get('keep-baseline') === true,
      registryUrl: flags.has('registry-url') ? String(flags.get('registry-url')) : DEFAULT_REGISTRY_URL,
    });
    if (flags.get('json') === true) {
      stdout(JSON.stringify(result));
    } else {
      const prefix = result.dryRun ? '[DRY-RUN] ' : '[OK] ';
      const baselineNote = result.baseline.updated
        ? ` (baseline ${result.baseline.fromVersion} -> ${result.baseline.toVersion})`
        : result.baseline.keptExplicitly
          ? ` (WARNING: --keep-baseline retained ${result.baseline.fromVersion})`
          : '';
      stdout(
        `${prefix}Prepared ${result.version} (${result.distTag}) on branch ${result.branch}` +
          (result.promotedFromPrereleases.length > 0
            ? ` (promoted from ${result.promotedFromPrereleases.join(', ')})`
            : '') +
          baselineNote +
          (result.committed
            ? ` and committed "${result.commitMessage}".`
            : result.willCommit
              ? ` (would commit "${result.commitMessage}").`
              : ' (files edited; not committed).'),
      );
    }
    return 0;
  }

  if (command === 'verify') {
    assertAllowedFlags(flags, ['tag', 'notes-out', 'json']);
    if (positionals.length > 0) {
      throw new Error(`verify does not accept positional arguments (got: ${positionals.join(' ')}).`);
    }
    const result = verifyRelease({
      repoRoot,
      tag: flags.has('tag') ? String(flags.get('tag')) : null,
      notesOut: flags.has('notes-out') ? String(flags.get('notes-out')) : null,
    });
    if (flags.get('json') === true) {
      stdout(JSON.stringify(result));
    } else {
      stdout(
        `[OK] Verified release ${result.version} (tag ${result.tag}, date ${result.date}, dist-tag ${result.distTag}).`,
      );
    }
    return 0;
  }

  if (command === 'tag') {
    assertAllowedFlags(flags, ['push', 'dry-run', 'remote', 'json']);
    if (positionals.length > 1) {
      throw new Error('tag accepts at most one [version] argument.');
    }
    const result = tagRelease({
      repoRoot,
      version: positionals[0] ?? null,
      push: flags.get('push') === true,
      dryRun: flags.get('dry-run') === true,
      remote: flags.has('remote') ? String(flags.get('remote')) : 'origin',
    });
    if (flags.get('json') === true) {
      stdout(JSON.stringify(result));
    } else {
      const prefix = result.dryRun ? '[DRY-RUN] ' : '[OK] ';
      stdout(
        `${prefix}Tag ${result.tag} at ${result.commit.slice(0, 12)}` +
          (result.reusedLocalTag ? ' (reused verified local annotated tag)' : '') +
          (result.pushed
            ? ` pushed to ${result.remote}.`
            : result.willPush
              ? ` (would push to ${result.remote}).`
              : ' created locally (not pushed).'),
      );
    }
    return 0;
  }

  if (command === 'hash') {
    assertAllowedFlags(flags, []);
    if (positionals.length !== 1) {
      throw new Error('hash requires exactly one <filePath> argument.');
    }
    stdout(computeFileIntegrity(path.resolve(positionals[0])));
    return 0;
  }

  if (command === 'pre-publish') {
    assertAllowedFlags(flags, [
      'version',
      'dist-tag',
      'integrity',
      'prerelease',
      'min-npm',
      'registry-url',
      'json',
    ]);
    if (positionals.length > 0) {
      throw new Error('pre-publish does not accept positional arguments.');
    }
    const minNpm = flags.has('min-npm') ? String(flags.get('min-npm')) : MIN_OIDC_NPM_VERSION;
    const npmVersion = assertMinNpmVersion(getLocalNpmVersion(), minNpm);
    const result = await checkRegistryPrePublish({
      version: String(flags.get('version') ?? ''),
      distTag: String(flags.get('dist-tag') ?? ''),
      isPrerelease: flags.get('prerelease') === true,
      expectedIntegrity: String(flags.get('integrity') ?? ''),
      registryUrl: flags.has('registry-url') ? String(flags.get('registry-url')) : DEFAULT_REGISTRY_URL,
    });
    const payload = { ...result, npmVersion };
    if (flags.get('json') === true) {
      stdout(JSON.stringify(payload));
    } else {
      stdout(`[OK] Pre-publish check passed (npm ${npmVersion}, action=${result.action}).`);
    }
    return 0;
  }

  if (command === 'post-publish') {
    assertAllowedFlags(flags, [
      'version',
      'dist-tag',
      'integrity',
      'prerelease',
      'pre-publish-latest',
      'attempts',
      'delay-ms',
      'registry-url',
      'json',
    ]);
    if (positionals.length > 0) {
      throw new Error('post-publish does not accept positional arguments.');
    }
    const maxAttempts = flags.has('attempts') ? Number(flags.get('attempts')) : 12;
    const delayMs = flags.has('delay-ms') ? Number(flags.get('delay-ms')) : 5000;
    const result = await verifyRegistryPublished({
      version: String(flags.get('version') ?? ''),
      distTag: String(flags.get('dist-tag') ?? ''),
      isPrerelease: flags.get('prerelease') === true,
      expectedIntegrity: String(flags.get('integrity') ?? ''),
      prePublishLatest: flags.has('pre-publish-latest')
        ? String(flags.get('pre-publish-latest'))
        : null,
      maxAttempts,
      delayMs,
      registryUrl: flags.has('registry-url') ? String(flags.get('registry-url')) : DEFAULT_REGISTRY_URL,
    });
    if (flags.get('json') === true) {
      stdout(JSON.stringify(result));
    } else {
      stdout(
        `[OK] Verified ${PACKAGE_NAME}@${result.version} on registry after ${result.attempts} attempt(s) (dist-tag=${result.distTag}, provenance=${result.provenancePredicateType}).`,
      );
    }
    return 0;
  }

  if (command === 'prune-next') {
    assertAllowedFlags(flags, ['version', 'attempts', 'delay-ms', 'json']);
    if (positionals.length > 0) {
      throw new Error('prune-next does not accept positional arguments.');
    }
    const maxAttempts = flags.has('attempts') ? Number(flags.get('attempts')) : 6;
    const delayMs = flags.has('delay-ms') ? Number(flags.get('delay-ms')) : 5000;
    const result = await pruneSupersededNextDistTag({
      version: String(flags.get('version') ?? ''),
      maxAttempts,
      delayMs,
      fetchImpl,
      ...(runNpm ? { runNpm } : {}),
      ...(npmVersion !== null ? { npmVersion } : {}),
      ...(effectiveRegistry !== null ? { effectiveRegistry } : {}),
      sleepImpl,
    });
    if (flags.get('json') === true) {
      stdout(JSON.stringify(result));
    } else if (result.action === 'removed') {
      stdout(
        `[OK] Removed superseded "next" dist-tag (${result.removedNext}) for ${PACKAGE_NAME}@${result.version} after ${result.attempts} verification attempt(s).`,
      );
    } else if (result.action === 'preserved') {
      stdout(
        `[OK] Preserved "next" dist-tag (${result.next}) for ${PACKAGE_NAME}@${result.version} (${result.reason}).`,
      );
    } else {
      stdout(`[OK] No "next" dist-tag to prune for ${PACKAGE_NAME}@${result.version}.`);
    }
    return 0;
  }

  if (command === 'github-release') {
    assertAllowedFlags(flags, ['tag', 'target-sha', 'notes-file', 'prerelease', 'json']);
    if (positionals.length > 0) {
      throw new Error('github-release does not accept positional arguments.');
    }
    const result = syncGitHubRelease({
      tag: String(flags.get('tag') ?? ''),
      targetSha: String(flags.get('target-sha') ?? ''),
      notesFile: String(flags.get('notes-file') ?? ''),
      isPrerelease: flags.get('prerelease') === true,
      cwd: repoRoot,
    });
    if (flags.get('json') === true) {
      stdout(JSON.stringify(result));
    } else {
      stdout(`[OK] GitHub Release ${result.tag}: ${result.action}.`);
    }
    return 0;
  }

  throw new Error(`Unknown release command "${command}". Run with --help for usage.`);
}

if (isMainModule(import.meta.url)) {
  runReleaseCli(process.argv.slice(2)).catch((err) => {
    console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
