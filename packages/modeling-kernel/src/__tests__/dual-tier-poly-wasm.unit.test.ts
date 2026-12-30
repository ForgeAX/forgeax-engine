import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  initModelingKernelPolyWasmSync,
  loadModelingKernelPoly,
} from '@forgeax/modeling-kernel/wasm/poly';
import { afterAll, describe, expect, it } from 'vitest';
import {
  bakeMeshMaps,
  buildGpuBakeBvhGroups,
  buildGpuBakeBvhGroupsChecked,
  createModelingProtocolClient,
  createRustEditMesh,
  createRustPbrSurface,
  generatePerlinFbm,
  getLoadedModelingKernelTier,
  liveRustImageCount,
  liveRustSurfaceCount,
  loadModelingKernel,
  resolveBakeCageRust,
  rustNurbsInterpolate,
  unloadModelingKernelWasm,
} from '../index';

const PKG_DIR = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'pkg');
const DIST_DIR = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'dist');

describe('Dual-tier WASM distribution (runtime-poly vs full)', () => {
  afterAll(async () => {
    // Restore the full singleton so any subsequent suite in the same worker has full CAD/bake capabilities.
    await loadModelingKernel();
    expect(getLoadedModelingKernelTier()).toBe('full');
  });

  it('tracks multi-artifact schemaVersion 3 provenance and bundler-isolated wasm-poly dist', () => {
    const provenance = JSON.parse(readFileSync(resolve(PKG_DIR, 'provenance.json'), 'utf8'));
    expect(provenance.schemaVersion).toBe(3);

    const polyBytes = readFileSync(resolve(PKG_DIR, 'modeling_kernel_poly.wasm'));
    const fullBytes = readFileSync(resolve(PKG_DIR, 'modeling_kernel.wasm'));
    const polyExportCount = WebAssembly.Module.exports(new WebAssembly.Module(polyBytes)).filter(
      (entry) => entry.kind === 'function',
    ).length;
    const fullExportCount = WebAssembly.Module.exports(new WebAssembly.Module(fullBytes)).filter(
      (entry) => entry.kind === 'function',
    ).length;

    expect(provenance.artifacts.poly.wasmFile).toBe('modeling_kernel_poly.wasm');
    expect(provenance.artifacts.poly.bytes).toBe(polyBytes.byteLength);
    expect(provenance.artifacts.poly.exports).toBe(polyExportCount);
    expect(provenance.artifacts.poly.gzipBytes).toBeGreaterThan(0);
    expect(provenance.artifacts.poly.gzipBytes).toBeLessThan(provenance.artifacts.poly.bytes);

    expect(provenance.artifacts.full.wasmFile).toBe('modeling_kernel.wasm');
    expect(provenance.artifacts.full.bytes).toBe(fullBytes.byteLength);
    expect(provenance.artifacts.full.exports).toBe(fullExportCount);
    expect(provenance.artifacts.full.gzipBytes).toBeGreaterThan(0);
    expect(provenance.artifacts.full.gzipBytes).toBeLessThan(provenance.artifacts.full.bytes);
    expect(fullExportCount).toBeGreaterThanOrEqual(polyExportCount);
    expect(polyExportCount).toBeGreaterThan(0);

    process.stdout.write(
      `[modeling-kernel] dual-tier sizes: poly=${provenance.artifacts.poly.bytes}B/${provenance.artifacts.poly.gzipBytes}B gz (${polyExportCount} exports), full=${provenance.artifacts.full.bytes}B/${provenance.artifacts.full.gzipBytes}B gz (${fullExportCount} exports)\n`,
    );

    const wasmPolyDist = readFileSync(resolve(DIST_DIR, 'wasm-poly.mjs'), 'utf8');
    expect(wasmPolyDist).toContain('modeling_kernel_poly.wasm');
    expect(wasmPolyDist).not.toMatch(/(?:^|[^_A-Za-z0-9])modeling_kernel\.wasm(?![_A-Za-z0-9])/);
    expect(wasmPolyDist).not.toMatch(/@forgeax\/modeling-kernel\/wasm(?!\/poly)/);
  });

  it('executes procedural polygon modeling, boolean, UV, tangent/normal export, and PBR surface generation on modeling_kernel_poly.wasm', () => {
    unloadModelingKernelWasm();
    expect(getLoadedModelingKernelTier()).toBeUndefined();

    const polyBytes = readFileSync(resolve(DIST_DIR, 'modeling_kernel_poly.wasm'));
    initModelingKernelPolyWasmSync(polyBytes);
    expect(getLoadedModelingKernelTier()).toBe('poly');

    const mesh = createRustEditMesh().unwrap();
    const cutter = createRustEditMesh().unwrap();
    try {
      mesh.box({ size: [2, 1, 1.5] }).unwrap();
      mesh.inset(new Int32Array([0]), { thickness: 0.12 }).unwrap();
      mesh.extrude(new Int32Array([0]), { distance: 0.4 }).unwrap();
      // Empty face selection now fails closed rather than silently no-oping.
      const emptySub = mesh.subdivide(new Int32Array([]), { levels: 1 });
      expect(emptySub.ok).toBe(false);
      if (!emptySub.ok) {
        expect(emptySub.error.code).toBe('kernel-selection-empty');
      }

      const liveFaces: number[] = [];
      const fGen = mesh.views().fGen;
      for (let f = 0; f < mesh.counts().faceHighWater; f += 1) {
        if (((fGen[f] ?? 0) & 0x80000000) !== 0) liveFaces.push(f);
      }
      mesh.projectUv(Int32Array.from(liveFaces), { method: 'box', scale: 1 }).unwrap();

      cutter.box({ size: [0.4, 3.0, 0.4] }).unwrap();
      mesh.booleanOp(cutter, 'difference').unwrap();

      const raw = mesh
        .toRawMeshData({
          attributes: [
            { key: 'position', format: 'float32x3' },
            { key: 'normal', format: 'float32x3' },
            { key: 'tangent', format: 'float32x4' },
            { key: 'uv0', format: 'float32x2' },
          ],
          outputMode: 'interleaved',
          topology: 'triangle-list',
        })
        .unwrap();

      expect(raw.vertexCount).toBe(104);
      expect(raw.submeshes.length).toBe(1);
      expect(raw.interleaved?.byteLength).toBe(104 * 48);

      // Bake C-ABI calls return deterministic capability-unavailable instead of JS TypeError
      const bakeRes = bakeMeshMaps(mesh, { width: 32, height: 32, ao: true });
      expect(bakeRes.ok).toBe(false);
      if (!bakeRes.ok) {
        expect(bakeRes.error.code).toBe('kernel-capability-unavailable');
      }
    } finally {
      cutter.dispose();
      mesh.dispose();
    }

    // Procedural PBR surface + Perlin FBM generation runs natively on runtime-poly
    const surf = createRustPbrSurface(64, 64).unwrap();
    const fbm = generatePerlinFbm({
      width: 64,
      height: 64,
      scale: 4,
      octaves: 3,
      seed: 42,
    }).unwrap();
    expect(liveRustSurfaceCount()).toBeGreaterThanOrEqual(1);
    expect(liveRustImageCount()).toBeGreaterThanOrEqual(1);
    fbm.dispose();
    surf.dispose();

    // Compiled RPC route discovery & full-only NURBS / Bake BVH / Cage capability checks
    const polyInfo = createModelingProtocolClient().info();
    expect(polyInfo.rpcRoutes).toBeDefined();
    expect(polyInfo.rpcRoutes).not.toContain('rpc.nurbs.');
    expect(polyInfo.rpcRoutes).not.toContain('rpc.quad.');
    expect(polyInfo.rpcRoutes).not.toContain('rpc.bake.');
    expect(polyInfo.rpcRoutes).not.toContain('rpc.brep.');
    expect(polyInfo.rpcRoutes).not.toContain('rpc.font.');

    const nurbsRes = rustNurbsInterpolate(
      [
        [0, 0, 0],
        [1, 1, 0],
      ],
      { degree: 1 },
    );
    expect(nurbsRes.ok).toBe(false);
    if (!nurbsRes.ok) {
      expect(nurbsRes.error.code).toBe('kernel-capability-unavailable');
    }

    const dummyBvhInput = {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      indices: new Uint32Array([0, 1, 2]),
      slots: new Int32Array([0]),
      floater: new Uint8Array([0]),
      stray: new Uint8Array([0]),
      groupTris: new Uint32Array([0]),
      groupRanges: new Uint32Array([0, 1]),
    };
    expect(buildGpuBakeBvhGroups(dummyBvhInput)).toBeUndefined();
    const checkedBvh = buildGpuBakeBvhGroupsChecked(dummyBvhInput);
    expect(checkedBvh.ok).toBe(false);
    if (!checkedBvh.ok) {
      expect(checkedBvh.error.code).toBe('kernel-capability-unavailable');
    }

    const cageRes = resolveBakeCageRust({
      basePos: dummyBvhInput.positions,
      baseNorm: dummyBvhInput.normals,
      baseIdx: dummyBvhInput.indices,
      detailPos: dummyBvhInput.positions,
      detailIdx: dummyBvhInput.indices,
    });
    expect(cageRes.ok).toBe(false);
    if (!cageRes.ok) {
      expect(cageRes.error.code).toBe('kernel-capability-unavailable');
    }
  });

  it('guards poly -> full upgrade when live handles exist, upgrades cleanly when 0 handles exist, and keeps poly load after full as a no-op', async () => {
    unloadModelingKernelWasm();
    await loadModelingKernelPoly();
    expect(getLoadedModelingKernelTier()).toBe('poly');

    const heldMesh = createRustEditMesh().unwrap();
    try {
      heldMesh.box({ size: [1, 1, 1] }).unwrap();

      await expect(loadModelingKernel()).rejects.toMatchObject({
        name: 'KernelError',
        code: 'kernel-precondition',
      });
      expect(getLoadedModelingKernelTier()).toBe('poly');
    } finally {
      heldMesh.dispose();
    }

    await loadModelingKernel();
    expect(getLoadedModelingKernelTier()).toBe('full');

    // Compiled full routes include NURBS/quad/bake and omit retired B-Rep/font routes
    const fullInfo = createModelingProtocolClient().info();
    expect(fullInfo.rpcRoutes).toContain('rpc.nurbs.');
    expect(fullInfo.rpcRoutes).toContain('rpc.quad.');
    expect(fullInfo.rpcRoutes).toContain('rpc.bake.');
    expect(fullInfo.rpcRoutes).not.toContain('rpc.brep.');
    expect(fullInfo.rpcRoutes).not.toContain('rpc.font.');

    const nurbsCurve = rustNurbsInterpolate(
      [
        [0, 0, 0],
        [1, 1, 0],
      ],
      { degree: 1 },
    );
    expect(nurbsCurve.ok).toBe(true);

    // Loading poly after full is a zero-cost no-op preserving full capabilities
    await loadModelingKernelPoly();
    expect(getLoadedModelingKernelTier()).toBe('full');
  });
});
