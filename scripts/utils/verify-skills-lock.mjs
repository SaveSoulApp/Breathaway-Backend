import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const LOCKFILE_NAME = 'skills-lock.json';
const SKILLS_DIR = path.join('.agents', 'skills');
const SKIP_NAMES = new Set([
  'metadata.json',
  '.git',
  '__pycache__',
  '__pypackages__',
]);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/**
 * Checks whether a resolved filesystem path stays within an allowed root directory.
 */
function isWithinRoot(targetRealPath, rootRealPath) {
  const rel = path.relative(rootRealPath, targetRealPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Recursively collects files for a skill folder following the skills-lock v2
 * hashing specification (skipping metadata.json, .git, and Python caches).
 */
function collectSkillFiles(skillRootRealPath, currentDir, visitedDirs, out) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });

  for (const entry of entries) {
    if (SKIP_NAMES.has(entry.name)) {
      continue;
    }

    const fullPath = path.join(currentDir, entry.name);
    let realPath;
    let stats;

    try {
      realPath = fs.realpathSync(fullPath);
      stats = fs.statSync(realPath);
    } catch {
      // Skip broken symlinks as defined by the skills lockfile spec
      continue;
    }

    if (!isWithinRoot(realPath, skillRootRealPath)) {
      throw new Error(
        `Symlink or path escapes skill directory: ${fullPath} -> ${realPath}`,
      );
    }

    if (stats.isDirectory()) {
      if (visitedDirs.has(realPath)) {
        continue;
      }
      visitedDirs.add(realPath);
      collectSkillFiles(skillRootRealPath, fullPath, visitedDirs, out);
      continue;
    }

    if (!stats.isFile()) {
      continue;
    }

    let content = fs.readFileSync(realPath);
    // Normalize CRLF -> LF on text files (files without NUL bytes)
    if (!content.includes(0)) {
      content = Buffer.from(
        content.toString('utf8').replace(/\r\n/g, '\n'),
        'utf8',
      );
    }

    const relPath = path.relative(skillRootRealPath, fullPath);
    const normalizedRel = relPath.split(path.sep).join('/');
    out.push({ path: normalizedRel, content });
  }
}

/**
 * Computes the deterministic SHA-256 hash matching `skills-lock.json` v2 `computedHash`.
 */
function computeSkillFolderHash(skillDir) {
  const skillRootRealPath = fs.realpathSync(skillDir);
  const visitedDirs = new Set([skillRootRealPath]);
  const files = [];

  collectSkillFiles(skillRootRealPath, skillRootRealPath, visitedDirs, files);

  files.sort((a, b) =>
    Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')),
  );

  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file.path, 'utf8');
    hash.update('\0');
    hash.update(String(file.content.length), 'ascii');
    hash.update('\0');
    hash.update(file.content);
  }

  return hash.digest('hex');
}

function main() {
  const repoRoot = process.cwd();
  const lockPath = path.join(repoRoot, LOCKFILE_NAME);

  if (!fs.existsSync(lockPath)) {
    console.error(`Missing ${LOCKFILE_NAME} at ${lockPath}`);
    process.exit(1);
  }

  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (error) {
    console.error(`Failed to parse ${LOCKFILE_NAME}: ${error.message}`);
    process.exit(1);
  }

  if (lock?.version !== 2 || !lock?.skills || typeof lock.skills !== 'object') {
    console.error(
      `Unsupported ${LOCKFILE_NAME} format (expected version 2 with a "skills" map).`,
    );
    process.exit(1);
  }

  const skillsEntries = Object.entries(lock.skills);
  const failures = [];

  for (const [skillName, entry] of skillsEntries) {
    if (
      !skillName ||
      skillName === '.' ||
      skillName === '..' ||
      skillName.includes('/') ||
      skillName.includes('\\')
    ) {
      failures.push(`${skillName}: invalid skill name in ${LOCKFILE_NAME}`);
      continue;
    }

    const expectedHash = entry?.computedHash;
    if (typeof expectedHash !== 'string' || !SHA256_HEX_RE.test(expectedHash)) {
      failures.push(
        `${skillName}: missing or malformed computedHash in ${LOCKFILE_NAME}`,
      );
      continue;
    }

    const skillDir = path.join(repoRoot, SKILLS_DIR, skillName);
    if (!fs.existsSync(skillDir) || !fs.statSync(skillDir).isDirectory()) {
      failures.push(`${skillName}: skill directory missing at ${skillDir}`);
      continue;
    }

    try {
      const actualHash = computeSkillFolderHash(skillDir);
      if (actualHash !== expectedHash) {
        failures.push(
          `${skillName}: hash mismatch (expected ${expectedHash}, got ${actualHash})`,
        );
      }
    } catch (error) {
      failures.push(`${skillName}: ${error.message}`);
    }
  }

  if (failures.length > 0) {
    console.error(
      `AI skills integrity check failed (${failures.length} issue${failures.length === 1 ? '' : 's'}):`,
    );
    for (const failure of failures) {
      console.error(`  - ${failure}`);
    }
    console.error(
      `Reinstall or update locked skills with \`npx skills\` and commit updated ${LOCKFILE_NAME} if intentional.`,
    );
    process.exit(1);
  }

  console.log(
    `Verified ${skillsEntries.length} locked skill(s) in ${SKILLS_DIR} against ${LOCKFILE_NAME}.`,
  );
}

main();
