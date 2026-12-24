import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkPackageReadmes, PACKAGE_README_LINE_LIMIT } from '../check-package-readmes.mjs';

function makeTempWorkspace() {
  return mkdtempSync(join(tmpdir(), 'forgeax-readme-gate-'));
}

function linesOf(count) {
  return `${Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n')}\n`;
}

test('passes when all package READMEs are within the 400-line ceiling', () => {
  const root = makeTempWorkspace();
  try {
    mkdirSync(join(root, 'packages/alpha'), { recursive: true });
    writeFileSync(join(root, 'packages/alpha/package.json'), '{"name":"@forgeax/alpha"}\n');
    writeFileSync(join(root, 'packages/alpha/README.md'), linesOf(PACKAGE_README_LINE_LIMIT));
    const res = checkPackageReadmes(root, { baseline: {} });
    assert.equal(res.ok, true);
    assert.deepEqual(res.violations, []);
    assert.equal(res.checked.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fails when an unlisted package README exceeds 400 lines or a package lacks README.md', () => {
  const root = makeTempWorkspace();
  try {
    mkdirSync(join(root, 'packages/big'), { recursive: true });
    writeFileSync(join(root, 'packages/big/package.json'), '{"name":"@forgeax/big"}\n');
    writeFileSync(join(root, 'packages/big/README.md'), linesOf(401));

    mkdirSync(join(root, 'packages/bare'), { recursive: true });
    writeFileSync(join(root, 'packages/bare/package.json'), '{"name":"@forgeax/bare"}\n');

    const res = checkPackageReadmes(root, { baseline: {} });
    assert.equal(res.ok, false);
    assert.ok(
      res.violations.some((v) => v.includes('packages/big/README.md: 401 lines exceeds max 400')),
    );
    assert.ok(res.violations.some((v) => v.includes('packages/bare/README.md: missing README.md')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('enforces shrink-only ratchet and rejects growth or stale baseline entries', () => {
  const root = makeTempWorkspace();
  try {
    mkdirSync(join(root, 'packages/legacy'), { recursive: true });
    writeFileSync(join(root, 'packages/legacy/package.json'), '{"name":"@forgeax/legacy"}\n');
    writeFileSync(join(root, 'packages/legacy/README.md'), linesOf(501));

    mkdirSync(join(root, 'packages/cleaned'), { recursive: true });
    writeFileSync(join(root, 'packages/cleaned/package.json'), '{"name":"@forgeax/cleaned"}\n');
    writeFileSync(join(root, 'packages/cleaned/README.md'), linesOf(300));

    const res = checkPackageReadmes(root, {
      baseline: {
        'packages/legacy/README.md': 500,
        'packages/cleaned/README.md': 600,
        'packages/ghost/README.md': 450,
      },
    });
    assert.equal(res.ok, false);
    assert.ok(
      res.violations.some((v) =>
        v.includes('packages/legacy/README.md: 501 lines exceeds shrink-only ratchet 500'),
      ),
    );
    assert.ok(
      res.violations.some((v) => v.includes('packages/cleaned/README.md: now 300 lines (<= 400)')),
    );
    assert.ok(res.violations.some((v) => v.includes('packages/ghost/README.md: stale entry')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
