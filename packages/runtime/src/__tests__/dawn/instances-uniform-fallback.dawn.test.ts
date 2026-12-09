import { createKernelCompatRenderer } from '../../createKernelCompatRenderer';
import {
  expectInstanceGridPixels,
  INSTANCE_GRID_SIZE,
  renderInstanceGrid,
} from '../instance-grid.fixture';
import { shaderManifestUrl as createShaderManifestUrl } from '../shader-manifest-url.fixture';
// World-authored Instances render through storage and uniform bindings on Dawn.
// The restricted RHI advertises no storage buffers while retaining the real
// WebGPU device, shader compiler, validation and pixel readback. This proves
// the emissive Standard uniform lane and its 128-instance chunks, alongside
// stock unlit resident scene rows. WebGL2 backend parity has its own gate.

import { beforeAll, describe, expect, it } from 'vitest';

// Source-level structural check: common.wgsl must carry both the storage
// and uniform declarations of the instances binding under #ifdef / #else
// STORAGE_BUFFER_AVAILABLE.

interface NodeFsW6 {
  readFileSync: (p: string, enc: string) => string;
}
interface NodePathW6 {
  resolve: (...parts: string[]) => string;
  dirname: (p: string) => string;
}
interface NodeModuleW6 {
  createRequire: (filename: string | URL) => { resolve: (id: string) => string };
}

const STORAGE_PATTERN =
  /@group\(3\)\s+@binding\(0\)\s+var<storage,\s*read>\s+instances\s*:\s*array<InstanceData>/;
const UNIFORM_PATTERN =
  /@group\(3\)\s+@binding\(0\)\s+var<uniform>\s+instances\s*:\s*array<InstanceData,\s*128>/;

describe('World Instances storage and uniform submission', () => {
  let ENGINE_MANIFEST_URL_W6: string;
  beforeAll(async () => {
    // Shader production is fixture setup; keep the render assertion's 30s
    // deadline independent of a cold compiler/manifest build.
    const { buildEngineShaderTemplateManifest } = await import(
      '@forgeax/engine-vite-plugin-shader'
    );
    const manifest = await buildEngineShaderTemplateManifest();
    ENGINE_MANIFEST_URL_W6 = createShaderManifestUrl(manifest);
  }, 180_000);

  it('(a) common.wgsl declares uniform-fallback array<InstanceData,128> under #else', async () => {
    const fsId = 'node:fs';
    const pathId = 'node:path';
    const moduleId = 'node:module';
    const fs = (await import(/* @vite-ignore */ fsId)) as NodeFsW6;
    const path = (await import(/* @vite-ignore */ pathId)) as NodePathW6;
    const mod = (await import(/* @vite-ignore */ moduleId)) as NodeModuleW6;
    const req = mod.createRequire(import.meta.url);
    const pkg = req.resolve('@forgeax/engine-shader/package.json');
    const srcDir = path.resolve(path.dirname(pkg), 'src');
    const commonSrc = fs.readFileSync(path.resolve(srcDir, 'common.wgsl'), 'utf8');

    // Both forms must be present
    expect(commonSrc).toMatch(STORAGE_PATTERN);
    expect(commonSrc).toMatch(UNIFORM_PATTERN);

    // The #if/#else must wrap the instances declaration.
    // bug-20260610: switched `#ifdef X` → `#if X == true` (naga_oil's
    // `#ifdef` only checks key presence, not the value; ==/!= is needed
    // to make the false branch actually live).
    expect(commonSrc).toMatch(/#if\s+STORAGE_BUFFER_AVAILABLE\s*==\s*true[\s\S]*@group\(3\)/);
    expect(commonSrc).toMatch(/#else[\s\S]*@group\(3\)/);
    expect(commonSrc).toMatch(/@group\(3\)[\s\S]*#endif/);
  });

  it('(a) common.wgsl InstanceData struct is declared', async () => {
    const fsId = 'node:fs';
    const pathId = 'node:path';
    const moduleId = 'node:module';
    const fs = (await import(/* @vite-ignore */ fsId)) as NodeFsW6;
    const path = (await import(/* @vite-ignore */ pathId)) as NodePathW6;
    const mod = (await import(/* @vite-ignore */ moduleId)) as NodeModuleW6;
    const req = mod.createRequire(import.meta.url);
    const pkg = req.resolve('@forgeax/engine-shader/package.json');
    const srcDir = path.resolve(path.dirname(pkg), 'src');
    const commonSrc = fs.readFileSync(path.resolve(srcDir, 'common.wgsl'), 'utf8');

    // InstanceData struct has localFromInstance mat4 field
    expect(commonSrc).toMatch(/struct\s+InstanceData\s*\{/);
    expect(commonSrc).toMatch(/localFromInstance\s*:\s*mat4x4<f32>/);
  });

  // The uniform-page route (no storage buffers) is WebGL2 only on the kernel-owned device and is
  // covered by instances-uniform-fallback-webgl2.browser.test.ts.
  it.each([
    { grid: 8, sceneDirect: true },
    { grid: 12, sceneDirect: true },
    { grid: 8, sceneDirect: false },
    { grid: 12, sceneDirect: false },
  ])('renders $grid x $grid instances from storage with sceneDirect=$sceneDirect', async ({
    grid,
    sceneDirect,
  }) => {
    const created = await createKernelCompatRenderer(null, {
      width: INSTANCE_GRID_SIZE,
      height: INSTANCE_GRID_SIZE,
      bundler: { shaderManifestUrl: ENGINE_MANIFEST_URL_W6 },
    });
    if (!created.ok) throw created.error;
    const { renderer } = created.value;
    try {
      expect(renderer.inspect().capabilities.storageBuffer).toBe(true);
      expectInstanceGridPixels(await renderInstanceGrid(renderer, grid, sceneDirect), grid);
    } finally {
      expect((await renderer.dispose()).ok).toBe(true);
    }
  }, 60_000);
});
