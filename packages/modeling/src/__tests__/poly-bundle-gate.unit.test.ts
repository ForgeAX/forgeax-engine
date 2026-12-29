import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bakeMaps, composeSurface } from '@forgeax/engine-modeling/bake';
import {
  loadModelingKernel,
  loadModelingKernelPoly,
  model,
  sel,
} from '@forgeax/engine-modeling/edit';
import { captureModels, decodeSnapshot } from '@forgeax/engine-modeling/recipes';
import {
  createModelingProtocolClient,
  getLoadedModelingKernelTier,
  rustNurbsInterpolate,
  unloadModelingKernelWasm,
} from '@forgeax/modeling-kernel';
import { initModelingKernelPolyWasmSync } from '@forgeax/modeling-kernel/wasm/poly';
import { afterAll, describe, expect, it } from 'vitest';

const MODELING_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const REPO_ROOT = resolve(MODELING_ROOT, '../..');
const KERNEL_DIST = resolve(REPO_ROOT, 'packages/modeling-kernel/dist');
const MODELING_DIST = resolve(MODELING_ROOT, 'dist');

const tsupRequire = createRequire(
  realpathSync(resolve(REPO_ROOT, 'node_modules/tsup/package.json')),
);
const { build: esbuild } = tsupRequire('esbuild') as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};

const FULL_WASM_FORBIDDEN_RE =
  /(?:^|[^_A-Za-z0-9])modeling_kernel(?:_bg)?\.wasm(?:\.gz)?(?![_A-Za-z0-9])|@forgeax\/modeling-kernel\/wasm(?!\/poly)/;

function collectLocalDistClosure(entryFile: string): Map<string, string> {
  const visited = new Map<string, string>();
  const queue = [entryFile];
  const importRe = /(?:from|import)\s*\(?['"]([^'"]+)['"]\)?/g;
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (visited.has(file)) continue;
    const code = readFileSync(file, 'utf8');
    visited.set(file, code);
    for (const match of code.matchAll(importRe)) {
      const spec = match[1] as string;
      if (spec.startsWith('.')) {
        queue.push(resolve(dirname(file), spec));
      } else if (spec === '@forgeax/engine-modeling/poly') {
        queue.push(resolve(MODELING_DIST, 'poly/index.mjs'));
      } else if (spec === '@forgeax/modeling-kernel/poly') {
        queue.push(resolve(KERNEL_DIST, 'poly.mjs'));
      } else if (spec === '@forgeax/modeling-kernel/wasm/poly') {
        queue.push(resolve(KERNEL_DIST, 'wasm-poly.mjs'));
      } else if (
        spec === '@forgeax/modeling-kernel' ||
        spec === '@forgeax/modeling-kernel/wasm' ||
        spec === '@forgeax/engine-modeling' ||
        spec === '@forgeax/engine/modeling'
      ) {
        throw new Error(
          `Poly dist closure file ${file} illegally imports full-tier specifier '${spec}'`,
        );
      }
    }
  }
  return visited;
}

describe('unified @forgeax/engine/modeling poly browser bundle & capability gate', () => {
  afterAll(async () => {
    await loadModelingKernel();
    expect(getLoadedModelingKernelTier()).toBe('full');
  });

  it('keeps built dist import closure 100% isolated from full modeling_kernel.wasm, B-Rep, and bake modules', () => {
    const facadeEntry = resolve(KERNEL_DIST, 'poly.mjs');
    const closure = collectLocalDistClosure(facadeEntry);
    expect(closure.size).toBeGreaterThanOrEqual(2);

    let sawPolyWasmUrl = false;
    for (const [file, code] of closure) {
      expect(code, `full WASM reference leaked into ${file}`).not.toMatch(FULL_WASM_FORBIDDEN_RE);
      expect(file).not.toMatch(/\/brep\/|\/quad\/|bake-worker/);
      if (code.includes('modeling_kernel_poly.wasm')) {
        sawPolyWasmUrl = true;
      }
    }
    expect(sawPolyWasmUrl).toBe(true);
  });

  it('bundles @forgeax/engine/modeling/poly and browser runtime consumers with esbuild without pulling full modeling_kernel.wasm', async () => {
    const virtualEntry = `
      import { loadModelingKernelPoly, model, sel } from '@forgeax/engine/modeling/edit';
      import { captureModels, decodeSnapshot } from '@forgeax/engine/modeling/recipes';
      import { composeSurface } from '@forgeax/engine/modeling/surface';
      export { captureModels, composeSurface, decodeSnapshot, loadModelingKernelPoly, model, sel };
    `;

    const polyBundle = await esbuild({
      stdin: {
        contents: virtualEntry,
        resolveDir: REPO_ROOT,
        sourcefile: 'poly-consumer-entry.ts',
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
    });

    const bundledJs = polyBundle.outputFiles[0]?.text ?? '';
    expect(bundledJs).toContain('modeling_kernel_poly.wasm');
    expect(bundledJs).not.toMatch(FULL_WASM_FORBIDDEN_RE);

    for (const consumerRel of [
      'apps/feature-lab/src/features/geometry-scene-animation/editable-modeling.ts',
      'apps/feature-lab/src/features/geometry-scene-animation/modeling-step-replay.ts',
    ]) {
      const appBundle = await esbuild({
        entryPoints: [resolve(REPO_ROOT, consumerRel)],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        external: [
          '@forgeax/engine/assets-runtime',
          '@forgeax/engine/ecs',
          '@forgeax/engine/input',
          '@forgeax/engine/render',
          '@forgeax/engine/types',
          '../../lab/*',
        ],
      });
      const text = appBundle.outputFiles[0]?.text ?? '';
      expect(text, `${consumerRel} missing poly WASM reference`).toContain(
        'modeling_kernel_poly.wasm',
      );
      expect(text, `${consumerRel} leaked full WASM reference`).not.toMatch(FULL_WASM_FORBIDDEN_RE);
    }
  });

  it('executes runtime polygon recipes, step replay, and PBR surface composition on poly, and rejects full-only bake/B-Rep capabilities', async () => {
    unloadModelingKernelWasm();
    expect(getLoadedModelingKernelTier()).toBeUndefined();

    const polyBytes = readFileSync(resolve(KERNEL_DIST, 'modeling_kernel_poly.wasm'));
    initModelingKernelPolyWasmSync(polyBytes);
    expect(getLoadedModelingKernelTier()).toBe('poly');

    // 1. Editable polygon modeling recipe (loopCut + inset + extrude + markSharp + uv.project + toMesh + validate)
    const crateCapture = await captureModels(() => {
      const m = model();
      m.box({ size: [1.2, 0.8, 1.0], tag: 'hull', label: 'body' });
      m.loopCut(sel.edges.parallel('y'), { cuts: 2 });
      m.inset(sel.extreme('+y'), { thickness: 0.08, region: 'merged', label: 'panel' });
      m.extrude(sel.createdBy('panel', 'inner'), {
        distance: -0.06,
        region: 'merged',
        label: 'recess',
      });
      m.attributes(sel.edges.dihedral('>', 35), { sharp: true });
      m.uv.project({ mode: 'box', scale: 0.5 });
      return m;
    });
    expect(crateCapture.ok).toBe(true);
    if (!crateCapture.ok) throw crateCapture.error;
    try {
      const crate = crateCapture.value.value;
      const crateMesh = crate.toMesh({ normals: { mode: 'weighted' } });
      expect(crateMesh.ok).toBe(true);
      expect(crate.inspect().faces).toBeGreaterThan(15);
      expect(crate.count(sel.createdBy('recess', 'top'))).toBeGreaterThan(0);
      expect(crate.validate().issues.filter((issue) => issue.severity !== 'info')).toHaveLength(0);
    } finally {
      for (const s of crateCapture.value.sessions) s.dispose();
    }

    // 2. Step-replay polygon boolean + subdivision recipe (captureModels({ steps: true }) + decodeSnapshot)
    const captured = await captureModels(
      () => {
        const body = model();
        body.box({ size: [2.0, 0.7, 1.0], tag: 'chassis' });
        const cutter = model();
        cutter.cylinder({ radiusTop: 0.25, radiusBottom: 0.25, height: 1.4, radialSegments: 16 });
        body.boolean('difference', cutter);
        body.subdivide(sel.all(), { levels: 1 });
        body.uv.project({ mode: 'box', scale: 1 });
        return body;
      },
      { steps: true },
    );
    expect(captured.ok).toBe(true);
    if (!captured.ok) throw captured.error;
    try {
      const session = captured.value.sessions[0];
      expect(session).toBeDefined();
      const steps = session?.diagnostics().steps ?? [];
      expect(steps.length).toBeGreaterThanOrEqual(4);
      const lastStep = steps.at(-1);
      expect(lastStep).toBeDefined();
      if (lastStep !== undefined) {
        const decoded = decodeSnapshot(lastStep.snapshot);
        expect(decoded.ok).toBe(true);
      }
    } finally {
      for (const s of captured.value.sessions) s.dispose();
    }

    // 3. Procedural PBR surface composition (stack + fbm + textures)
    const composed = composeSurface((surface) => {
      const grain = surface.fbm({
        width: 32,
        height: 32,
        scaleX: 4,
        scaleY: 4,
        octaves: 3,
        seed: 7,
      });
      const stack = surface.stack(32);
      stack.layer({
        color: [0.42, 0.45, 0.5],
        roughness: 0.45,
        metallic: 0.2,
        heightMap: grain,
      });
      return stack.textures({ mips: true });
    });
    expect(composed.ok).toBe(true);
    if (!composed.ok) throw composed.error;
    expect(composed.value.baseColor).toBeDefined();
    expect(composed.value.normal).toBeDefined();
    expect(composed.value.orm).toBeDefined();

    // 4. Full-only bake & B-Rep capabilities deterministically report capability-unavailable
    const low = model();
    const high = model();
    try {
      low.box({ size: [1, 1, 1] });
      low.uv.project({ mode: 'box', scale: 1 });
      const surfaceBakeAttempt = composeSurface((surface) => surface.bake(low, { size: 16 }));
      expect(surfaceBakeAttempt.ok).toBe(false);
      if (!surfaceBakeAttempt.ok) {
        expect(surfaceBakeAttempt.error.code).toBe('model-capability-unavailable');
        expect(surfaceBakeAttempt.error.detail?.kernelCode).toBe('kernel-capability-unavailable');
      }

      high.box({ size: [1, 1, 1] });
      const bakeAttempt = bakeMaps({ base: low, detail: high, resolution: 16, maps: ['ao'] });
      expect(bakeAttempt.ok).toBe(false);
      if (!bakeAttempt.ok) {
        expect(bakeAttempt.error.code).toBe('model-capability-unavailable');
      }

      const polyInfo = createModelingProtocolClient().info();
      expect(polyInfo.rpcRoutes).not.toContain('rpc.nurbs.');
      expect(polyInfo.rpcRoutes).not.toContain('rpc.quad.');
      const nurbsAttempt = rustNurbsInterpolate(
        [
          [0, 0, 0],
          [1, 1, 0],
        ],
        { degree: 1 },
      );
      expect(nurbsAttempt.ok).toBe(false);
      if (!nurbsAttempt.ok) {
        expect(nurbsAttempt.error.code).toBe('kernel-capability-unavailable');
      }

      // Upgrade blocked while low/high arena handles are live
      await expect(loadModelingKernel()).rejects.toMatchObject({
        name: 'KernelError',
        code: 'kernel-precondition',
      });
    } finally {
      high.dispose();
      low.dispose();
    }

    await loadModelingKernelPoly();
    expect(getLoadedModelingKernelTier()).toBe('poly');

    // 5. Transparent poly -> full upgrade succeeds once 0 arena handles are live
    await loadModelingKernel();
    expect(getLoadedModelingKernelTier()).toBe('full');
    const fullInfo = createModelingProtocolClient().info();
    expect(fullInfo.rpcRoutes).toContain('rpc.quad.');
    expect(fullInfo.rpcRoutes).not.toContain('rpc.brep.');
    expect(
      rustNurbsInterpolate(
        [
          [0, 0, 0],
          [1, 1, 0],
        ],
        { degree: 1 },
      ).ok,
    ).toBe(true);
  });
});
