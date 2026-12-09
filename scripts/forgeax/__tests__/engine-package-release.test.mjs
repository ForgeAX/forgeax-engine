import assert from 'node:assert/strict';
import { execFile as execute } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { readEngineCandidate } from '../engine-package-release.mjs';

const execFile = promisify(execute);
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const VERSION = '1.4.0';

async function stageCandidateFixture(overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'forgeax-engine-pkg-release-test-'));
  const pkgRoot = join(dir, 'staging', 'package');
  await mkdir(join(pkgRoot, 'authoring'), { recursive: true });
  await mkdir(join(pkgRoot, 'skills', 'forgeax-engine-authoring'), { recursive: true });

  const manifest = {
    name: '@forgeax/engine',
    version: VERSION,
    ...overrides.manifest,
  };
  const authoring = {
    engineCommit: COMMIT,
    engineVersion: VERSION,
    skills: [{ id: 'forgeax-engine-authoring' }],
    ...overrides.authoring,
  };

  await writeFile(join(pkgRoot, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(
    join(pkgRoot, 'authoring', 'engine-authoring.json'),
    `${JSON.stringify(authoring, null, 2)}\n`,
  );
  await writeFile(join(pkgRoot, 'skills', 'forgeax-engine-authoring', 'SKILL.md'), '# Skill\n');
  if (overrides.legacySkillDir) {
    await mkdir(join(pkgRoot, 'skills', 'forgeax-engine-sdk'), { recursive: true });
    await writeFile(join(pkgRoot, 'skills', 'forgeax-engine-sdk', 'SKILL.md'), '# Legacy\n');
  }

  const archiveName = overrides.archiveName ?? `forgeax-engine-${VERSION}.tgz`;
  const archivePath = join(dir, archiveName);
  await execFile('tar', ['-czf', archivePath, '-C', join(dir, 'staging'), 'package']);
  await rm(join(dir, 'staging'), { recursive: true, force: true });

  const { readFile } = await import('node:fs/promises');
  const bytes = await readFile(archivePath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

  const receipt = {
    ok: true,
    package: '@forgeax/engine',
    version: VERSION,
    engineCommit: COMMIT,
    bytes: bytes.length,
    sha256,
    ...overrides.receipt,
  };
  const candidate = {
    ok: true,
    package: '@forgeax/engine',
    version: VERSION,
    engineCommit: COMMIT,
    archive: archiveName,
    bytes: bytes.length,
    sha256,
    integrity,
    consumer: { ok: true, registry: 'isolated' },
    ...overrides.candidate,
  };

  await writeFile(join(dir, 'engine-package.json'), `${JSON.stringify(receipt, null, 2)}\n`);
  await writeFile(join(dir, 'engine-candidate.json'), `${JSON.stringify(candidate, null, 2)}\n`);
  return { dir, sha256, integrity, byteLength: bytes.length };
}

test('readEngineCandidate admits a valid sealed archive and preserves exact hashes', async (t) => {
  const fixture = await stageCandidateFixture();
  t.after(() => rm(fixture.dir, { recursive: true, force: true }));

  const item = await readEngineCandidate(fixture.dir, VERSION, COMMIT);
  assert.equal(item.name, '@forgeax/engine');
  assert.equal(item.version, VERSION);
  assert.equal(item.source, COMMIT);
  assert.equal(item.bytes, fixture.byteLength);
  assert.equal(item.sha256, fixture.sha256);
  assert.equal(item.integrity, fixture.integrity);
});

test('readEngineCandidate rejects manifest, authoring, receipt, source, legacy-skill, and candidate mismatches', async () => {
  const cases = [
    {
      version: `1.5.0-dev.1.ffffffffffff`,
      overrides: {},
      expected: /engine-release-source-version-mismatch/,
    },
    {
      overrides: { manifest: { version: '9.9.9' } },
      expected: /engine-release-producer-identity-mismatch/,
    },
    {
      overrides: { authoring: { engineCommit: 'f'.repeat(40) } },
      expected: /engine-release-producer-identity-mismatch/,
    },
    {
      overrides: { authoring: { engineVersion: undefined, sdkVersion: '0.9.0' } },
      expected: /engine-release-producer-identity-mismatch/,
    },
    {
      overrides: { receipt: { sha256: '0'.repeat(64) } },
      expected: /engine-release-producer-identity-mismatch/,
    },
    {
      overrides: { legacySkillDir: true },
      expected: /engine-release-legacy-skill-in-package/,
    },
    {
      overrides: { candidate: { consumer: { ok: true, registry: 'public' } } },
      expected: /engine-release-sealed-candidate-mismatch/,
    },
  ];

  for (const entry of cases) {
    const fixture = await stageCandidateFixture(entry.overrides);
    try {
      await assert.rejects(
        () => readEngineCandidate(fixture.dir, entry.version ?? VERSION, COMMIT),
        entry.expected,
      );
    } finally {
      await rm(fixture.dir, { recursive: true, force: true });
    }
  }
});
