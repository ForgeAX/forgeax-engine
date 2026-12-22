#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { countPhysicalLines } from './check-code-file-lines.mjs';

export const PACKAGE_README_LINE_LIMIT = 400;
export const PACKAGE_README_BASELINE_FILE = 'scripts/ci/package-readme-line-baseline.json';

function loadBaseline(root) {
  const filePath = resolve(root, PACKAGE_README_BASELINE_FILE);
  if (!existsSync(filePath)) return {};
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  return parsed && typeof parsed.ratchet === 'object' && parsed.ratchet !== null
    ? parsed.ratchet
    : {};
}

/** Validate every packages/<pkg>/README*.md stays within the 400-line ceiling (or shrink-only ratchet). */
export function checkPackageReadmes(root = process.cwd(), options = {}) {
  const limit = options.limit ?? PACKAGE_README_LINE_LIMIT;
  const baseline = options.baseline ?? loadBaseline(root);
  const packagesDir = resolve(root, 'packages');
  const violations = [];
  const checked = [];
  const seenReadmePaths = new Set();

  if (!existsSync(packagesDir)) {
    return { ok: false, violations: ['packages/ directory does not exist'], checked };
  }

  for (const entry of readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory()) continue;
    const pkgDir = resolve(packagesDir, entry.name);
    const hasPkgJson = existsSync(resolve(pkgDir, 'package.json'));
    const primaryReadme = posix.join('packages', entry.name, 'README.md');
    if (hasPkgJson && !existsSync(resolve(root, primaryReadme))) {
      violations.push(`${primaryReadme}: missing README.md for workspace package`);
      continue;
    }

    for (const file of readdirSync(pkgDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!file.isFile() || !/^README(?:\.[A-Za-z0-9-]+)?\.md$/.test(file.name)) continue;
      const relPath = posix.join('packages', entry.name, file.name);
      seenReadmePaths.add(relPath);
      const lines = countPhysicalLines(readFileSync(resolve(root, relPath), 'utf8'));
      checked.push({ path: relPath, lines });

      const ratchetMax = baseline[relPath];
      if (ratchetMax !== undefined) {
        if (typeof ratchetMax !== 'number' || ratchetMax <= limit) {
          violations.push(
            `${relPath}: invalid baseline entry (${String(ratchetMax)}); remove entries <= ${limit}`,
          );
        } else if (lines <= limit) {
          violations.push(
            `${relPath}: now ${lines} lines (<= ${limit}); remove its stale entry from ${PACKAGE_README_BASELINE_FILE}`,
          );
        } else if (lines > ratchetMax) {
          violations.push(
            `${relPath}: ${lines} lines exceeds shrink-only ratchet ${ratchetMax} (target <= ${limit})`,
          );
        }
      } else if (lines > limit) {
        violations.push(`${relPath}: ${lines} lines exceeds max ${limit} lines`);
      }
    }
  }

  for (const baselinePath of Object.keys(baseline).sort()) {
    if (!seenReadmePaths.has(baselinePath)) {
      violations.push(
        `${baselinePath}: stale entry in ${PACKAGE_README_BASELINE_FILE} (file not found)`,
      );
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    checked,
    limit,
    ratchetCount: Object.keys(baseline).length,
  };
}

function main() {
  const root = resolve(process.env.FORGEAX_ROOT ?? process.cwd());
  const result = checkPackageReadmes(root);
  if (!result.ok) {
    console.error(
      `[package-readmes] FAIL (${result.violations.length} violation(s), limit=${result.limit})`,
    );
    for (const violation of result.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }
  const maxLines = result.checked.reduce((m, row) => Math.max(m, row.lines), 0);
  console.log(
    `[package-readmes] PASS files=${result.checked.length} limit=${result.limit} ratchet=${result.ratchetCount} max=${maxLines}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
