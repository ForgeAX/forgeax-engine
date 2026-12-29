import { cp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { assertPortableRustArtifact, portableRustFlags } from '../../../scripts/lib/rust-build-paths.mjs';

/** Publish a browser-only transport; the native Host retains its scalar payload. */
export async function buildSimdPayload({ root, work, bindings, staged, cache, run }) {
  const manifestPath = join(bindings, 'builds/rapier3d/Cargo.toml');
  const manifest = await readFile(manifestPath, 'utf8');
  if (manifest.split("'--dce',").length !== 2)
    throw new Error('Rapier wasm-opt profile changed; requalify SIMD production');
  const wasm = join(work, 'wasm-simd');
  const target = join(resolve(process.env.CARGO_TARGET_DIR ?? join(cache, 'target')), '3d-simd');
  try {
    await writeFile(manifestPath, manifest.replace("'--dce',", "'--dce',\n    '--enable-simd',"));
    run(
      'wasm-pack',
      ['build', '--target', 'web', '--release', '--out-dir', wasm, '--', '--locked'],
      join(bindings, 'builds/rapier3d'),
      {
        CARGO_ENCODED_RUSTFLAGS:
          portableRustFlags(resolve(root, '../..'), { ...process.env, CARGO_TARGET_DIR: target }) +
          '\x1f-C\x1ftarget-feature=+simd128',
        CARGO_TARGET_DIR: target,
        CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? '4',
      },
    );
  } finally {
    await writeFile(manifestPath, manifest);
  }
  const bytes = await readFile(join(wasm, 'rapier_wasm3d_bg.wasm'));
  assertPortableRustArtifact(bytes);
  // Keep the exact generated ABI paired with its own binary; do not patch or
  // borrow the scalar glue even when wasm-bindgen currently emits equal exports.
  const js = join(work, 'js-simd');
  await cp(join(work, 'js'), js, { recursive: true });
  for (const name of ['rapier_wasm3d.js', 'rapier_wasm3d.d.ts', 'rapier_wasm3d_bg.wasm'])
    await cp(join(wasm, name), join(js, name));
  {
    const simdGluePath = join(js, 'rapier_wasm3d.js');
    const simdGlue = await readFile(simdGluePath, 'utf8');
    const rewritten = simdGlue.replace(
      "new URL('rapier_wasm3d_bg.wasm', import.meta.url)",
      "new URL('./rapier-simd.wasm', import.meta.url)",
    );
    if (rewritten === simdGlue)
      throw new Error('Expected wasm-bindgen default URL in rapier_wasm3d.js');
    await writeFile(simdGluePath, rewritten);
  }
  await writeFile(
    join(js, 'init.ts'),
    `import initWasm from './rapier_wasm3d.js';
export async function init() {
  const source = new URL('./rapier-simd.wasm', import.meta.url);
  if (source.protocol === 'file:') {
    const { readFile } = globalThis.process.getBuiltinModule('node:fs/promises');
    await initWasm({ module_or_path: await readFile(source) });
  } else {
    await initWasm({ module_or_path: source });
  }
}
`,
  );
  await cp(join(wasm, 'rapier_wasm3d_bg.wasm'), join(staged, 'rapier-simd.wasm'));
  await build({
    entryPoints: [join(js, 'rapier.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    outfile: join(staged, 'rapier-simd.mjs'),
    legalComments: 'eof',
    minify: true,
  });
  await writeFile(
    join(staged, 'rapier-simd.d.mts'),
    "export { default } from './rapier.mjs';\nexport * from './rapier.mjs';\n",
  );
}
