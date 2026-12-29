import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import { assertPortableRustArtifact } from '../../lib/rust-build-paths.mjs';
import { ENGINE_SOURCE_WASM } from '../engine-package-lib.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const execute = promisify(execFile);
const require = createRequire(resolve(root, 'package.json'));
const { build } = createRequire(require.resolve('tsup'))('esbuild');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function assertNativeBundle(source) {
  assert.doesNotMatch(source, /AGFzbQ/);
  const parsed = ts.createSourceFile(
    'native.mjs',
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  assert.equal(parsed.parseDiagnostics.length, 0, 'native bundle must parse as JavaScript');
  const visit = (node) => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
      assert.ok(
        node.text !== 'WebAssembly' && node.text !== 'atob',
        `native bundle references browser WASM API ${node.text}`,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
}

test('native bundle inspection separates diagnostics from browser WASM references', () => {
  assertNativeBundle(
    'throw new Error("WebAssembly.validate returned false for the SIMD test module");',
  );
  assertNativeBundle(
    '// WebAssembly and atob belong to the browser loader\nexport const native = true;',
  );
  for (const source of [
    'WebAssembly.instantiate(bytes);',
    'globalThis.WebAssembly.validate(bytes);',
    'atob(encoded);',
    'globalThis["WebAssembly"].instantiate(bytes);',
    'globalThis?.["atob"](encoded);',
    'globalThis[`WebAssembly`].validate(bytes);',
    'const bytes = "AGFzbQAAAA==";',
    'export const broken = ;',
  ])
    assert.throws(() => assertNativeBundle(source));
});

for (const dimension of ['3d']) {
  test(`native Rapier ${dimension}: actual Host retry, singleton and 60-step collision`, async () => {
    const { stdout } = await execute(
      process.execPath,
      [
        '--conditions=forgeax-native',
        fileURLToPath(new URL('./fixtures/rapier-native-host.mjs', import.meta.url)),
        dimension,
      ],
      { cwd: root, timeout: 30_000 },
    );
    const evidence = JSON.parse(stdout.trim());
    assert.equal(evidence.frames, 60);
    assert.equal(evidence.instantiations, 1);
  });

  test(`native Rapier ${dimension}: published identity closes over binary, glue and producer`, async () => {
    const owner = resolve(root, `packages/physics-rapier${dimension}`);
    const provenance = JSON.parse(await readFile(resolve(owner, 'pkg/provenance.json'), 'utf8'));
    assert.deepEqual(
      provenance.source,
      JSON.parse(
        await readFile(resolve(root, 'packages/physics-rapier3d/scripts/source.json'), 'utf8'),
      ),
    );
    assert.equal(provenance.toolchain.wasmBindgen, '0.2.121');
    assert.equal(provenance.toolchain.rustVersion.split(' ')[1], provenance.source.rust);
    assert.equal(provenance.toolchain.wasmPackVersion, `wasm-pack ${provenance.source.wasmPack}`);
    assert.equal(
      provenance.toolchain.esbuildVersion,
      createRequire(resolve(root, 'packages/physics-rapier3d/package.json'))('esbuild').version,
    );
    assert.equal(provenance.contentKey, sha256(JSON.stringify(provenance.inputHashes)));
    assert.equal(
      Object.keys(provenance.inputHashes).some((path) => path.startsWith('patches/')),
      dimension === '3d',
    );
    for (const [path, hash] of Object.entries(provenance.inputHashes))
      assert.equal(
        sha256(await readFile(resolve(root, 'packages/physics-rapier3d', path))),
        hash,
        path,
      );
    assert.deepEqual(Object.keys(provenance.artifacts).sort(), [
      'LICENSE',
      'rapier-native.d.mts',
      'rapier-native.mjs',
      ...(dimension === '3d' ? ['rapier-simd.d.mts', 'rapier-simd.mjs', 'rapier-simd.wasm'] : []),
      'rapier.d.mts',
      'rapier.mjs',
      'rapier.wasm',
    ]);
    const publication = ENGINE_SOURCE_WASM.find(
      (entry) => entry.package === `@forgeax/engine-physics-rapier${dimension}`,
    );
    assert.deepEqual(
      [...(publication?.files ?? [])].sort(),
      [...Object.keys(provenance.artifacts), 'provenance.json'].sort(),
      'SDK source must retain the complete verified payload without requiring Rust',
    );
    for (const [path, hash] of Object.entries(provenance.artifacts))
      assert.equal(sha256(await readFile(resolve(owner, 'pkg', path))), hash, path);
    const { artifact } = await import(pathToFileURL(resolve(owner, 'pkg/rapier-native.mjs')).href);
    const bytes = await readFile(resolve(owner, 'pkg/rapier.wasm'));
    assertPortableRustArtifact(bytes);
    assert.deepEqual(artifact, { bytes: bytes.length, sha256: sha256(bytes) });
    const scalarPath = resolve(owner, 'pkg/rapier.mjs');
    const scalar = await readFile(scalarPath, 'utf8');
    assert.doesNotMatch(scalar, /AGFzbQ/);
    assert.match(scalar, /new URL\(["']\.\/rapier\.wasm["'],\s*import\.meta\.url\)/);
    if (dimension === '3d') {
      const simdBytes = await readFile(resolve(owner, 'pkg/rapier-simd.wasm'));
      assertPortableRustArtifact(simdBytes);
      assert.ok(WebAssembly.validate(simdBytes), 'rapier-simd.wasm must be valid WebAssembly');
      const simdPath = resolve(owner, 'pkg/rapier-simd.mjs');
      const simdGlue = await readFile(simdPath, 'utf8');
      assert.doesNotMatch(simdGlue, /AGFzbQ/);
      assert.match(simdGlue, /new URL\(["']\.\/rapier-simd\.wasm["'],\s*import\.meta\.url\)/);
      const { default: simd } = await import(pathToFileURL(simdPath).href);
      await simd.init();
      const simdWorld = new simd.World({ x: 0, y: 0, z: 0 });
      try {
        const body = simdWorld.createRigidBody(simd.RigidBodyDesc.dynamic());
        simdWorld.step();
        assert.deepEqual({ ...body.translation() }, { x: 0, y: 0, z: 0 });
      } finally {
        simdWorld.free();
      }
    }
    const { default: rapier } = await import(pathToFileURL(scalarPath).href);
    await rapier.init();
    const zero = dimension === '2d' ? { x: 0, y: 0 } : { x: 0, y: 0, z: 0 };
    const world = new rapier.World(zero);
    try {
      const body = world.createRigidBody(rapier.RigidBodyDesc.dynamic());
      world.step();
      assert.deepEqual({ ...body.translation() }, zero);
    } finally {
      world.free();
    }
  });

  test(`native Rapier ${dimension}: bundler selects native glue without compat or base64`, async () => {
    const owner = resolve(root, `packages/physics-rapier${dimension}`);
    const packageName = `@forgeax/engine-physics-rapier${dimension}`;
    const upper = dimension.toUpperCase();
    const options = {
      stdin: {
        contents: `export { loadRapier${upper} } from '${packageName}';\nexport { initializeNativeRapier${upper} } from '${packageName}/native';`,
        resolveDir: owner,
        loader: 'js',
      },
      bundle: true,
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
      write: false,
      metafile: true,
      mainFields: ['browser', 'module', 'main'],
      logLevel: 'silent',
    };
    const result = await build({ ...options, conditions: ['forgeax-native'] });
    const inputs = Object.keys(result.metafile.inputs);
    assert.ok(inputs.some((path) => path.endsWith('/dist/native.mjs')));
    assert.ok(inputs.some((path) => path.endsWith('/pkg/rapier-native.mjs')));
    assert.ok(
      !inputs.some((path) => path.includes('-compat') || path.endsWith('/wasm-browser.mjs')),
    );
    assertNativeBundle(result.outputFiles[0].text);
    const browser = await build({ ...options, conditions: [] });
    assert.ok(
      Object.keys(browser.metafile.inputs).some((path) =>
        path.endsWith(`/physics-rapier${dimension}/pkg/rapier.mjs`),
      ),
      'default browser entry must retain the package-owned scalar loader',
    );
  });
}
