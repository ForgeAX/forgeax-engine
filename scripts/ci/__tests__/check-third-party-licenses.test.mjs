import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import {
  auditRepositoryLicenses,
  classifySpdxExpression,
  DEFAULT_LICENSE_POLICY,
  main,
  parseCargoLock,
  parseCargoTomlMetadata,
  parsePnpmLockfile,
} from '../check-third-party-licenses.mjs';

function writeFixtureFile(root, relPath, content) {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function withTempFixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'forgeax-license-gate-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createSyntheticRepo(root, options = {}) {
  const runtimeDep = options.runtimeDep ?? { name: 'safe-lib', version: '1.0.0', license: 'MIT' };
  const devDep = options.devDep ?? { name: 'dev-tool', version: '2.0.0', license: 'Apache-2.0' };
  const cargoCrate = options.cargoCrate ?? {
    name: 'safe-crate',
    version: '0.1.0',
    license: 'MIT OR Apache-2.0',
  };

  writeFixtureFile(
    root,
    'package.json',
    JSON.stringify({ name: 'fixture-root', private: true, license: 'Apache-2.0' }),
  );
  writeFixtureFile(
    root,
    'packages/core/package.json',
    JSON.stringify({
      name: '@fixture/core',
      private: false,
      license: 'Apache-2.0',
      dependencies: { [runtimeDep.name]: runtimeDep.version },
    }),
  );

  const extraPackages = options.extraLockPackages ?? '';
  const extraSnapshots = options.extraLockSnapshots ?? '';
  const extraRuntimeSnapDeps = options.extraRuntimeSnapDeps ?? '';
  const lockYaml = `---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.15.0
        version: 12.15.0
packages:
  pnpm@12.15.0:
    resolution: {integrity: sha512-test}
snapshots:
  pnpm@12.15.0: {}
---
lockfileVersion: '9.0'
importers:
  .:
    devDependencies:
      '${devDep.name}':
        specifier: ${devDep.version}
        version: ${devDep.version}
  packages/core:
    dependencies:
      '${runtimeDep.name}':
        specifier: ${runtimeDep.version}
        version: ${runtimeDep.version}
packages:
  '${runtimeDep.name}@${runtimeDep.version}':
    resolution: {integrity: sha512-aaa}
  '${devDep.name}@${devDep.version}':
    resolution: {integrity: sha512-bbb}
${extraPackages}snapshots:
  '${runtimeDep.name}@${runtimeDep.version}':
${extraRuntimeSnapDeps || '    {}'}
  '${devDep.name}@${devDep.version}': {}
${extraSnapshots}`;
  writeFixtureFile(root, 'pnpm-lock.yaml', lockYaml);

  const installPkg = (dep) => {
    const dirName = `${dep.name.replace('/', '+')}@${dep.version}`;
    const pkgObj = { name: dep.name, version: dep.version };
    if (dep.license !== undefined) pkgObj.license = dep.license;
    writeFixtureFile(
      root,
      `node_modules/.pnpm/${dirName}/node_modules/${dep.name}/package.json`,
      JSON.stringify(pkgObj),
    );
  };
  installPkg(runtimeDep);
  installPkg(devDep);
  for (const extra of options.extraInstalled ?? []) installPkg(extra);

  writeFixtureFile(
    root,
    'packages/native/Cargo.lock',
    `version = 4

[[package]]
name = "forgeax-fixture-native"
version = "0.1.0"
dependencies = [
 "${cargoCrate.name}",
]

[[package]]
name = "${cargoCrate.name}"
version = "${cargoCrate.version}"
source = "registry+https://github.com/rust-lang/crates.io-index"
`,
  );
  writeFixtureFile(
    root,
    'packages/native/Cargo.toml',
    `[package]
name = "forgeax-fixture-native"
version = "0.1.0"
license = "Apache-2.0"
`,
  );

  const cargoHome = join(root, '.fake-cargo-home');
  if (options.populateCargoCache !== false) {
    const licLine = cargoCrate.license ? `license = "${cargoCrate.license}"\n` : '';
    writeFixtureFile(
      cargoHome,
      `registry/src/index.crates.io-test/${cargoCrate.name}-${cargoCrate.version}/Cargo.toml`,
      `[package]
name = "${cargoCrate.name}"
version = "${cargoCrate.version}"
${licLine}`,
    );
  }
  return { cargoHome };
}

describe('classifySpdxExpression', () => {
  it('accepts permissive Apache-2.0 compatible licenses as green', () => {
    const permissive = [
      'MIT',
      'MIT-0',
      'Apache-2.0',
      'BSD-2-Clause',
      'BSD-3-Clause',
      'ISC',
      'Zlib',
      '0BSD',
      'CC0-1.0',
      'Unlicense',
      'BSL-1.0',
      'Unicode-3.0',
      'Unicode-DFS-2016',
      'WTFPL',
      'BlueOak-1.0.0',
      'Python-2.0',
      'Apache-2.0 WITH LLVM-exception',
    ];
    for (const expr of permissive) {
      const result = classifySpdxExpression(expr);
      assert.equal(result.tier, 'green', `expected green for ${expr}`);
    }
  });

  it('elects permissive branch in OR and legacy Cargo slash expressions', () => {
    assert.equal(classifySpdxExpression('MIT OR Apache-2.0').tier, 'green');
    assert.equal(classifySpdxExpression('Apache-2.0 OR GPL-2.0').tier, 'green');
    assert.equal(classifySpdxExpression('Apache-2.0 OR GPL-2.0').elected, 'Apache-2.0');
    assert.equal(classifySpdxExpression('MIT OR Apache-2.0 OR LGPL-2.1-or-later').tier, 'green');
    assert.equal(classifySpdxExpression('MIT/Apache-2.0').tier, 'green');
    assert.equal(classifySpdxExpression('BSD-3-Clause/MIT').tier, 'green');
    assert.equal(classifySpdxExpression('(WTFPL OR MIT)').tier, 'green');
    assert.equal(
      classifySpdxExpression('Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT').tier,
      'green',
    );
  });

  it('requires every branch of AND expressions to satisfy the tier', () => {
    assert.equal(classifySpdxExpression('(MIT AND Zlib)').tier, 'green');
    assert.equal(classifySpdxExpression('(Apache-2.0 OR MIT) AND BSD-3-Clause').tier, 'green');
    assert.equal(classifySpdxExpression('(MIT OR Apache-2.0) AND Unicode-3.0').tier, 'green');
    assert.equal(classifySpdxExpression('MIT AND MPL-2.0').tier, 'yellow');
    assert.equal(classifySpdxExpression('MIT AND GPL-3.0-only').tier, 'red');
    assert.equal(classifySpdxExpression('(GPL-3.0 OR AGPL-3.0) AND MIT').tier, 'red');
    assert.equal(
      classifySpdxExpression('(MIT OR GPL-3.0) AND (Apache-2.0 OR LGPL-3.0)').tier,
      'green',
    );
  });

  it('classifies weak-copyleft, font, and attribution licenses as yellow', () => {
    for (const expr of [
      'MPL-2.0',
      'OFL-1.1',
      'CC-BY-4.0',
      'LGPL-2.1-or-later',
      'LGPL-3.0-only',
      'EPL-2.0',
      'CDDL-1.0',
      'OpenSSL',
      'Artistic-2.0',
    ]) {
      assert.equal(classifySpdxExpression(expr).tier, 'yellow', `expected yellow for ${expr}`);
    }
  });

  it('classifies strong copyleft, non-commercial, proprietary, and invalid expressions as red', () => {
    for (const expr of [
      'GPL-2.0-only',
      'GPL-3.0-or-later',
      'AGPL-3.0-only',
      'SSPL-1.0',
      'BUSL-1.1',
      'CC-BY-SA-4.0',
      'CC-BY-NC-4.0',
      'UNLICENSED',
      'SEE LICENSE IN LICENSE.txt',
      'LicenseRef-Custom',
      'UNKNOWN',
      '',
      '(MIT',
      'MIT AND',
    ]) {
      assert.equal(classifySpdxExpression(expr).tier, 'red', `expected red for ${expr}`);
    }
  });
});

describe('lockfile and manifest parsers', () => {
  it('parses multi-document pnpm-lock.yaml with quoted scoped keys', () => {
    const parsed = parsePnpmLockfile(`---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.15.0
        version: 12.15.0
packages:
  pnpm@12.15.0:
    resolution: {integrity: sha512-x}
snapshots:
  pnpm@12.15.0: {}
---
lockfileVersion: '9.0'
importers:
  packages/app:
    dependencies:
      '@scope/pkg':
        specifier: 1.0.0
        version: 1.0.0(peer@2.0.0)
packages:
  '@scope/pkg@1.0.0':
    os: [linux]
snapshots:
  '@scope/pkg@1.0.0(peer@2.0.0)':
    dependencies:
      sub-dep: 0.5.0
`);
    assert.ok(parsed.packages['pnpm@12.15.0']);
    assert.deepEqual(parsed.packages['@scope/pkg@1.0.0'].os, ['linux']);
    assert.equal(
      parsed.importers['packages/app'].dependencies['@scope/pkg'].version,
      '1.0.0(peer@2.0.0)',
    );
    assert.equal(parsed.snapshots['@scope/pkg@1.0.0(peer@2.0.0)'].dependencies['sub-dep'], '0.5.0');
  });

  it('parses Cargo.lock and Cargo.toml workspace license inheritance', () => {
    const pkgs = parseCargoLock(`[[package]]
name = "alpha"
version = "1.2.3"
source = "registry+https://github.com/rust-lang/crates.io-index"
`);
    assert.equal(pkgs.length, 1);
    assert.equal(pkgs[0].name, 'alpha');

    const rootMeta = parseCargoTomlMetadata(`[workspace.package]\nlicense = "MIT OR Apache-2.0"\n`);
    const memberMeta = parseCargoTomlMetadata(
      `[package]\nname = "child"\nversion = "0.1.0"\nlicense.workspace = true\n`,
      rootMeta.wsLicense,
    );
    assert.equal(memberMeta.license, 'MIT OR Apache-2.0');
  });
});

describe('auditRepositoryLicenses end-to-end policy enforcement', () => {
  it('passes on a clean permissive npm + Cargo repository', () => {
    withTempFixture((root) => {
      const { cargoHome } = createSyntheticRepo(root);
      const report = auditRepositoryLicenses(root, { cargoHomes: [cargoHome] });
      assert.equal(report.ok, true);
      assert.equal(report.npm.green, 2);
      assert.equal(report.cargo.green, 2);
      assert.equal(report.violations.length, 0);
    });
  });

  it('hard-fails on any red license in dev npm or Cargo dependencies', () => {
    withTempFixture((root) => {
      const { cargoHome } = createSyntheticRepo(root, {
        devDep: { name: 'gpl-tool', version: '1.0.0', license: 'GPL-3.0-only' },
        cargoCrate: { name: 'agpl-crate', version: '0.2.0', license: 'AGPL-3.0-or-later' },
      });
      const report = auditRepositoryLicenses(root, { cargoHomes: [cargoHome] });
      assert.equal(report.ok, false);
      assert.equal(report.npm.red, 1);
      assert.equal(report.cargo.red, 1);
      assert.equal(report.violations.length, 2);
    });
  });

  it('blocks unreviewed yellow licenses and enforces scope boundaries for dev-only exceptions', () => {
    withTempFixture((root) => {
      // axe-core is allowlisted for dev ONLY -> must pass in devDependencies
      const { cargoHome } = createSyntheticRepo(root, {
        devDep: { name: 'axe-core', version: '4.14.0', license: 'MPL-2.0' },
      });
      const devOk = auditRepositoryLicenses(root, {
        cargoHomes: [cargoHome],
        policy: DEFAULT_LICENSE_POLICY,
      });
      assert.equal(devOk.ok, true);
      assert.equal(devOk.npm.yellowAllowed, 1);
    });

    withTempFixture((root) => {
      // axe-core promoted into shipped runtime MUST FAIL
      const { cargoHome } = createSyntheticRepo(root, {
        runtimeDep: { name: 'axe-core', version: '4.14.0', license: 'MPL-2.0' },
      });
      const runtimeFail = auditRepositoryLicenses(root, {
        cargoHomes: [cargoHome],
        policy: DEFAULT_LICENSE_POLICY,
      });
      assert.equal(runtimeFail.ok, false);
      assert.equal(runtimeFail.npm.yellowBlocked, 1);
      assert.equal(runtimeFail.violations[0].failureKind, 'unreviewed-yellow');
    });
  });

  it('fails when an installed npm package omits its license field', () => {
    withTempFixture((root) => {
      const { cargoHome } = createSyntheticRepo(root, {
        runtimeDep: { name: 'mystery-pkg', version: '1.0.0', license: undefined },
      });
      const report = auditRepositoryLicenses(root, { cargoHomes: [cargoHome] });
      assert.equal(report.ok, false);
      assert.equal(report.npm.red, 1);
    });
  });

  it('inherits platform-sibling licenses for uninstalled OS-specific optional packages', () => {
    withTempFixture((root) => {
      const { cargoHome } = createSyntheticRepo(root, {
        runtimeDep: { name: 'native-bin-wrapper', version: '1.0.0', license: 'MIT' },
        extraLockPackages: `  native-bin-darwin-arm64@1.0.0:\n    os: [darwin]\n  native-bin-linux-x64@1.0.0:\n    os: [linux]\n`,
        extraRuntimeSnapDeps: `    optionalDependencies:\n      native-bin-darwin-arm64: 1.0.0\n      native-bin-linux-x64: 1.0.0`,
        extraLockSnapshots: `  native-bin-darwin-arm64@1.0.0: {}\n  native-bin-linux-x64@1.0.0: {}\n`,
        extraInstalled: [{ name: 'native-bin-darwin-arm64', version: '1.0.0', license: 'MPL-2.0' }],
      });
      const report = auditRepositoryLicenses(root, { cargoHomes: [cargoHome] });
      assert.equal(report.ok, false);
      // Both installed darwin-arm64 and uninstalled sibling linux-x64 are flagged as unreviewed yellow
      assert.equal(report.npm.yellowBlocked, 2);
    });
  });

  it('gracefully reports missing cargo cache unless --strict-cargo-cache is set', () => {
    withTempFixture((root) => {
      const { cargoHome } = createSyntheticRepo(root, { populateCargoCache: false });
      const lenient = auditRepositoryLicenses(root, { cargoHomes: [cargoHome] });
      assert.equal(lenient.ok, true);
      assert.equal(lenient.cargo.unresolved, 1);

      const strict = auditRepositoryLicenses(root, {
        cargoHomes: [cargoHome],
        strictCargoCache: true,
      });
      assert.equal(strict.ok, false);
      assert.equal(strict.violations[0].failureKind, 'unresolved-cargo-cache');
    });
  });

  it('returns exit code 0 for --summary on a clean fixture and 1 on violations', () => {
    withTempFixture((root) => {
      const { cargoHome } = createSyntheticRepo(root);
      const code = main(['--root', root, '--cargo-home', cargoHome, '--summary']);
      assert.equal(code, 0);
    });
    withTempFixture((root) => {
      const { cargoHome } = createSyntheticRepo(root, {
        cargoCrate: { name: 'bad-gpl', version: '1.0.0', license: 'GPL-3.0-only' },
      });
      const code = main(['--root', root, '--cargo-home', cargoHome, '--json']);
      assert.equal(code, 1);
    });
  });
});
