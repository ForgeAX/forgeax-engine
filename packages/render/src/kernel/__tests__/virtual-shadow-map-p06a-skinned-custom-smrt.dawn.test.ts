import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  mountRenderPluginsSync,
  packFiveStreamSkinned36B,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

function makeMat4(tx: number, ty: number, tz: number, sx = 1, sy = 1, sz = 1): Float32Array {
  return Float32Array.of(sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, tx, ty, tz, 1);
}

function makeSkinnedBoxVertices(box: { readonly vertices: Float32Array }): Float32Array {
  const count = box.vertices.length / 12;
  const out = new Float32Array(count * 20);
  for (let i = 0; i < count; i++) {
    out.set(box.vertices.subarray(i * 12, i * 12 + 12), i * 20);
    // joint 0, weight 1.0
    out[i * 20 + 12] = 0;
    out[i * 20 + 16] = 1.0;
  }
  return out;
}

function roiLuma(
  px: Uint8Array,
  w: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
): number {
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y0 + rh; y++) {
    for (let x = x0; x < x0 + rw; x++) {
      const idx = (y * w + x) * 4;
      sum += (px[idx] ?? 0) * 0.2126 + (px[idx + 1] ?? 0) * 0.7152 + (px[idx + 2] ?? 0) * 0.0722;
      n++;
    }
  }
  return n > 0 ? sum / n : 0;
}

describe('VSM Phase 6A: Skinned casters, Custom Shadow casters & SMRT Soft Shadows (Dawn GPU)', () => {
  it('rasterizes skinned casters in VSM, moves shadow via setSkinJoints with bounded invalidation, and admits custom shadow casters', async () => {
    const owned = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const kernel = owned.kernel;
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      shadowMapSize: 1024,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const box = createBoxGeometry(1, 1, 1).unwrap();
      const skinnedVerts = makeSkinnedBoxVertices(box);
      renderer
        .ensureMesh({
          key: 'floor',
          vertices: box.vertices,
          indices: box.indices,
          boundsMin: [-0.5, -0.5, -0.5],
          boundsMax: [0.5, 0.5, 0.5],
        })
        .unwrap();
      renderer
        .ensureMesh({
          key: 'skinned-pillar',
          skinned: true,
          vertices: skinnedVerts,
          indices: box.indices,
          boundsMin: [-3.5, -1.5, -1.5],
          boundsMax: [3.5, 1.5, 1.5],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'stone',
          baseColor: [0.85, 0.85, 0.85, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'alpha-hash-mat',
          baseColor: [0.8, 0.8, 0.8, 0.85],
          roughness: 0.7,
          metallic: 0,
          alphaHash: true,
          shadowCullMode: 'none',
        })
        .unwrap();

      const eye: [number, number, number] = [0, 6.5, 8.5];
      const tgt: [number, number, number] = [0, 0.0, 0.0];
      const view = kernelMat4LookAt(eye, tgt, [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective(0.85, 256 / 192, 0.1, 80, new Float32Array(16));
      const vp = kernelMat4Multiply(proj, view, new Float32Array(16));

      const renderStep = async (
        ticketId: number,
        elapsed: number,
        includeAlphaHash: boolean,
        shadowFilter: 1 | 5 = 1,
        shadowAngularRadius = 0,
        sunDir: readonly [number, number, number] = [0.0, -1.0, -0.05],
      ) => {
        const objects: Array<{
          entityId: number;
          meshKey: string;
          materialKey: string;
          worldMatrix: Float32Array;
          castShadow: boolean;
          receiveShadow: boolean;
          mobility: 'static' | 'movable';
          skinSlot?: number;
          skinInLocalSpace?: boolean;
        }> = [
          {
            entityId: 1,
            meshKey: 'floor',
            materialKey: 'stone',
            worldMatrix: makeMat4(0, -0.25, 0, 20, 0.5, 20),
            castShadow: false,
            receiveShadow: true,
            mobility: 'static',
          },
          {
            entityId: 2,
            meshKey: 'skinned-pillar',
            materialKey: 'stone',
            worldMatrix: makeMat4(0, 1.5, 0, 1, 1, 1),
            castShadow: true,
            receiveShadow: true,
            mobility: 'movable',
            skinSlot: 1,
            skinInLocalSpace: true,
          },
        ];
        if (includeAlphaHash) {
          objects.push({
            entityId: 3,
            meshKey: 'floor',
            materialKey: 'alpha-hash-mat',
            worldMatrix: makeMat4(-2.5, 1.5, 0, 1.2, 2.0, 1.2),
            castShadow: true,
            receiveShadow: true,
            mobility: 'static',
          });
        }
        renderer
          .renderFrame({
            width: 256,
            height: 192,
            deferredPath: true,
            virtualShadowMap: {
              enabled: true,
              clipmapLevels: 2,
              firstLevelExtent: 24,
              maxPhysicalPages: 256,
              maxRasterWindows: 64,
            },
            camera: {
              viewProj: vp,
              view,
              proj,
              position: eye,
              near: 0.1,
              far: 80,
            },
            lights: [
              {
                id: 1,
                kind: 'directional',
                direction: sunDir,
                color: [1, 1, 1],
                intensity: 3.5,
                castShadow: true,
                shadowDistance: 40,
                shadowFilter,
                shadowAngularRadius,
              },
            ],
            skylight: {
              skyColor: [0.05, 0.05, 0.05],
              groundColor: [0.02, 0.02, 0.02],
              intensity: 0.2,
            },
            objects,
            elapsedSeconds: elapsed,
            deltaSeconds: 0.016,
            readbackTicketId: ticketId,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticketId)).unwrap();
        return {
          px: new Uint8Array(rb.pixels),
          diag: renderer.getVirtualShadowMapDiagnostics(),
        };
      };

      // Pose A: bone translated to x = -2.2
      renderer.setSkinJoints(0, makeMat4(-2.2, 0, 0, 1.5, 2.5, 1.5)).unwrap();
      const poseA = await renderStep(101, 0.016, false);
      expect(poseA.diag?.active).toBe(true);
      expect(poseA.diag?.fallbackReason).toBeUndefined();

      // Pose B: move bone via setSkinJoints to x = +2.2 (no transform edit on entity!)
      renderer.setSkinJoints(0, makeMat4(2.2, 0, 0, 1.5, 2.5, 1.5)).unwrap();
      const poseB = await renderStep(102, 0.032, false);
      expect(poseB.diag?.active).toBe(true);
      expect(poseB.diag?.fallbackReason).toBeUndefined();
      expect(poseB.diag?.invalidationReasons).toContain('bounds-update');
      expect(poseB.diag?.invalidationReasons).not.toContain('bounds-history-overflow');

      // Left floor patch should be darker in Pose A than Pose B; right floor patch darker in Pose B than Pose A
      const leftA = roiLuma(poseA.px, 256, 54, 96, 40, 40);
      const leftB = roiLuma(poseB.px, 256, 54, 96, 40, 40);
      const rightA = roiLuma(poseA.px, 256, 162, 96, 40, 40);
      const rightB = roiLuma(poseB.px, 256, 162, 96, 40, 40);
      expect(leftB - leftA).toBeGreaterThan(15);
      expect(rightA - rightB).toBeGreaterThan(15);

      // Tier 2 Custom shadow caster (alphaHash + shadowCullMode: 'none') admitted natively in VSM
      const withCustom = await renderStep(103, 0.048, true);
      expect(withCustom.diag?.active).toBe(true);
      expect(withCustom.diag?.fallbackReason).toBeUndefined();
      expect(withCustom.diag?.regularCasterCandidateCount).toBeGreaterThanOrEqual(2);

      // SMRT soft shadows (shadowFilter: 5 + angular radius 0.14 rad) vs hard shadow (shadowFilter: 1)
      // Tilt sun so the tall pillar casts a long shadow across the open floor away from the pillar body.
      renderer.setSkinJoints(0, makeMat4(0, 0, 0, 1.0, 3.6, 1.0)).unwrap();
      const smrtSun: [number, number, number] = [-0.55, -0.8, -0.2];
      const hard = await renderStep(104, 0.064, false, 1, 0, smrtSun);
      const smrt = await renderStep(105, 0.08, false, 5, 0.14, smrtSun);
      expect(hard.diag?.active).toBe(true);
      expect(smrt.diag?.active).toBe(true);
      let diffPixels = 0;
      let smrtMidGray = 0;
      let hardMidGray = 0;
      // Floor ROI to the left of the pillar (x = 16..108, y = 75..155) where the angled shadow falls.
      for (let y = 75; y < 155; y++) {
        for (let x = 16; x < 108; x++) {
          const i = (y * 256 + x) * 4;
          const lh = hard.px[i] ?? 0;
          const ls = smrt.px[i] ?? 0;
          if (Math.abs(lh - ls) >= 8) diffPixels++;
          if (ls >= 35 && ls <= 185) smrtMidGray++;
          if (lh >= 35 && lh <= 185) hardMidGray++;
        }
      }
      expect(diffPixels).toBeGreaterThan(30);
      expect(smrtMidGray).toBeGreaterThan(hardMidGray);
      await owned.native.queue.onSubmittedWorkDone();
      expect(await owned.native.popErrorScope()).toBeNull();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 90_000);

  it('Phase 6B: preserves static shadow depth cache and skips static caster redraws when only a dynamic caster moves', async () => {
    const owned = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const kernel = owned.kernel;
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      shadowMapSize: 1024,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const box = createBoxGeometry(1, 1, 1).unwrap();
      renderer
        .ensureMesh({
          key: 'box',
          vertices: box.vertices,
          indices: box.indices,
          boundsMin: [-0.5, -0.5, -0.5],
          boundsMax: [0.5, 0.5, 0.5],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'stone',
          baseColor: [0.85, 0.85, 0.85, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();

      const eye: [number, number, number] = [0, 7.0, 8.0];
      const tgt: [number, number, number] = [0, 0.0, 0.0];
      const view = kernelMat4LookAt(eye, tgt, [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective(0.85, 256 / 192, 0.1, 80, new Float32Array(16));
      const vp = kernelMat4Multiply(proj, view, new Float32Array(16));

      const renderFrameAt = async (ticketId: number, elapsed: number, dynX: number) => {
        renderer
          .renderFrame({
            width: 256,
            height: 192,
            deferredPath: true,
            virtualShadowMap: {
              enabled: true,
              clipmapLevels: 2,
              firstLevelExtent: 28,
              maxPhysicalPages: 256,
              maxRasterWindows: 64,
              attributionStats: true,
              separateStaticCache: true,
            },
            camera: { viewProj: vp, view, proj, position: eye, near: 0.1, far: 80 },
            lights: [
              {
                id: 1,
                kind: 'directional',
                direction: [0.0, -1.0, -0.05],
                color: [1, 1, 1],
                intensity: 3.5,
                castShadow: true,
                shadowDistance: 40,
                shadowFilter: 1,
              },
            ],
            skylight: {
              skyColor: [0.05, 0.05, 0.05],
              groundColor: [0.02, 0.02, 0.02],
              intensity: 0.2,
            },
            objects: [
              {
                entityId: 1,
                meshKey: 'box',
                materialKey: 'stone',
                worldMatrix: makeMat4(0, -0.25, 0, 20, 0.5, 20),
                castShadow: false,
                receiveShadow: true,
                mobility: 'static',
              },
              // Static pillar at x = -2.2
              {
                entityId: 2,
                meshKey: 'box',
                materialKey: 'stone',
                worldMatrix: makeMat4(-2.2, 1.5, 0, 1.4, 2.5, 1.4),
                castShadow: true,
                receiveShadow: true,
                mobility: 'static',
              },
              // Dynamic pillar that moves across the SAME courtyard near-level pages!
              {
                entityId: 3,
                meshKey: 'box',
                materialKey: 'stone',
                worldMatrix: makeMat4(dynX, 1.5, 0, 1.2, 2.5, 1.2),
                castShadow: true,
                receiveShadow: true,
                mobility: 'movable',
              },
            ],
            elapsedSeconds: elapsed,
            deltaSeconds: 0.016,
            readbackTicketId: ticketId,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticketId)).unwrap();
        await owned.native.queue.onSubmittedWorkDone();
        const attr = await renderer.readVirtualShadowMapAttribution();
        return {
          px: new Uint8Array(rb.pixels),
          diag: renderer.getVirtualShadowMapDiagnostics(),
          attr,
        };
      };

      // Frame 1 (cold start): populates BOTH static & dynamic slices
      const f1 = await renderFrameAt(201, 0.016, 1.8);
      expect(f1.diag?.active).toBe(true);
      expect(f1.diag?.separateStaticCacheActive).toBe(true);
      const totalEmittedF1 =
        (f1.attr?.near.regular.uniqueInstancesEmitted ?? 0) +
        (f1.attr?.outer.regular.uniqueInstancesEmitted ?? 0);
      expect(totalEmittedF1).toBeGreaterThanOrEqual(2);

      // Frame 2: move ONLY the dynamic pillar from x=+1.8 -> x=-1.8 (directly overlapping static pillar's pages!)
      const f2 = await renderFrameAt(202, 0.032, -1.8);
      expect(f2.diag?.active).toBe(true);
      expect(f2.diag?.separateStaticCacheActive).toBe(true);
      expect(f2.diag?.cacheMode).toBe('cached');
      // Static pillar MUST NOT be re-emitted on dynamic-only invalidation (only the 1 dynamic caster redraws!)
      const nearEmittedF2 = f2.attr?.near.regular.uniqueInstancesEmitted ?? 0;
      const outerEmittedF2 = f2.attr?.outer.regular.uniqueInstancesEmitted ?? 0;
      expect(nearEmittedF2).toBeLessThanOrEqual(1);
      expect(outerEmittedF2).toBeLessThanOrEqual(1);
      expect(nearEmittedF2 + outerEmittedF2).toBeGreaterThanOrEqual(1);

      // Frame 3: move dynamic pillar far right (+2.8) — static pillar's shadow at x=-2.2 MUST STILL BE INTACT (copied from static cache)!
      const f3 = await renderFrameAt(203, 0.048, 2.8);
      expect(f3.diag?.separateStaticCacheActive).toBe(true);
      const staticShadowLuma = roiLuma(f3.px, 256, 60, 95, 24, 30);
      const openLitFloorLuma = roiLuma(f3.px, 256, 118, 125, 24, 24);
      expect(openLitFloorLuma - staticShadowLuma).toBeGreaterThan(25);
      // Old dynamic shadow at x=+1.8 (from f1) should be brighter in f2 when dynamic moved away
      const oldDynRoiF1 = roiLuma(f1.px, 256, 155, 95, 24, 30);
      const oldDynRoiF2 = roiLuma(f2.px, 256, 155, 95, 24, 30);
      expect(oldDynRoiF2 - oldDynRoiF1).toBeGreaterThan(15);

      await owned.native.queue.onSubmittedWorkDone();
      expect(await owned.native.popErrorScope()).toBeNull();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 90_000);

  it('Phase 6C: casts wide-FOV perspective shadows from RectLight in both Deferred (with VSM) and Forward paths', async () => {
    const owned = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const kernel = owned.kernel;
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      shadowMapSize: 1024,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const box = createBoxGeometry(1, 1, 1).unwrap();
      renderer
        .ensureMesh({
          key: 'box',
          vertices: box.vertices,
          indices: box.indices,
          boundsMin: [-0.5, -0.5, -0.5],
          boundsMax: [0.5, 0.5, 0.5],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'stone',
          baseColor: [0.85, 0.85, 0.85, 1],
          roughness: 0.8,
          metallic: 0,
        })
        .unwrap();

      const eye: [number, number, number] = [0, 6.0, 7.5];
      const tgt: [number, number, number] = [0, 0.0, 0.0];
      const view = kernelMat4LookAt(eye, tgt, [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective(0.85, 256 / 192, 0.1, 80, new Float32Array(16));
      const vp = kernelMat4Multiply(proj, view, new Float32Array(16));

      const renderRect = async (ticketId: number, deferredPath: boolean, castShadow: boolean) => {
        // Overhead RectLight at y = 5 emitting downward (-Y):
        // halfWidthAxis = [1, 0, 0], halfHeightAxis = [0, 0, -1] => cross(halfH, halfW) = [0, -1, 0]!
        renderer
          .renderFrame({
            width: 256,
            height: 192,
            deferredPath,
            virtualShadowMap: deferredPath
              ? { enabled: true, clipmapLevels: 2, firstLevelExtent: 24, maxPhysicalPages: 256 }
              : false,
            camera: { viewProj: vp, view, proj, position: eye, near: 0.1, far: 80 },
            lights: [
              {
                id: 10,
                kind: 'rect',
                position: [0, 5.0, 0],
                direction: [1, 0, 0],
                range: 1.0,
                rectHalfHeight: [0, 0, -1, 1.0],
                rectRange: 25,
                color: [1, 1, 1],
                intensity: 14.0,
                castShadow,
              },
            ],
            skylight: {
              skyColor: [0.01, 0.01, 0.01],
              groundColor: [0.01, 0.01, 0.01],
              intensity: 0.05,
            },
            objects: [
              {
                entityId: 1,
                meshKey: 'box',
                materialKey: 'stone',
                worldMatrix: makeMat4(0, -0.25, 0, 20, 0.5, 20),
                castShadow: false,
                receiveShadow: true,
                mobility: 'static',
              },
              // Floating blocker slab between RectLight (y=5) and floor (y=0)
              {
                entityId: 2,
                meshKey: 'box',
                materialKey: 'stone',
                worldMatrix: makeMat4(0, 2.2, 0, 2.4, 0.25, 2.4),
                castShadow: true,
                receiveShadow: true,
                mobility: 'static',
              },
            ],
            elapsedSeconds: 0.016,
            deltaSeconds: 0.016,
            readbackTicketId: ticketId,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticketId)).unwrap();
        return new Uint8Array(rb.pixels);
      };

      for (const deferredPath of [true, false]) {
        const unshadowed = await renderRect(deferredPath ? 301 : 303, deferredPath, false);
        const shadowed = await renderRect(deferredPath ? 302 : 304, deferredPath, true);
        // Floor directly beneath blocker (centered around x=112..144, y=108..140) must darken significantly!
        const litCenter = roiLuma(unshadowed, 256, 112, 112, 32, 32);
        const shCenter = roiLuma(shadowed, 256, 112, 112, 32, 32);
        // Outer lit floor outside blocker shadow stays bright
        const shOuter = roiLuma(shadowed, 256, 20, 120, 32, 32);
        let maxAbsDiff = 0;
        for (let p = 0; p < unshadowed.length; p += 4) {
          const d = Math.abs((unshadowed[p] ?? 0) - (shadowed[p] ?? 0));
          if (d > maxAbsDiff) maxAbsDiff = d;
        }
        expect(
          litCenter - shCenter,
          `deferredPath=${deferredPath} litCenter=${litCenter.toFixed(1)} shCenter=${shCenter.toFixed(1)} shOuter=${shOuter.toFixed(1)} maxAbsDiff=${maxAbsDiff}`,
        ).toBeGreaterThan(25);
        expect(shOuter - shCenter).toBeGreaterThan(20);
      }

      await owned.native.queue.onSubmittedWorkDone();
      expect(await owned.native.popErrorScope()).toBeNull();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 90_000);

  it('rasterizes 36B 5-stream packed (uint16x4+unorm8x4) skinned casters in VSM and updates shadow across bone poses', async () => {
    const owned = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const kernel = owned.kernel;
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      shadowMapSize: 1024,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const box = createBoxGeometry(1, 1, 1).unwrap();
      const skinnedVerts = makeSkinnedBoxVertices(box);
      const vertexCount = skinnedVerts.length / 20;
      const packed36 = packFiveStreamSkinned36B(skinnedVerts, vertexCount);
      const packedFloatView = new Float32Array(
        packed36.bytes.buffer,
        packed36.bytes.byteOffset,
        packed36.bytes.byteLength / 4,
      );

      renderer
        .ensureMesh({
          key: 'floor',
          vertices: box.vertices,
          indices: box.indices,
          boundsMin: [-0.5, -0.5, -0.5],
          boundsMax: [0.5, 0.5, 0.5],
        })
        .unwrap();
      renderer
        .ensureMesh({
          key: 'packed36-skinned-pillar',
          skinned: true,
          vertices: skinnedVerts,
          splitVertexData: packedFloatView,
          vertexStreams: packed36.streams,
          indices: box.indices,
          boundsMin: [-3.5, -1.5, -1.5],
          boundsMax: [3.5, 1.5, 1.5],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'stone',
          baseColor: [0.85, 0.85, 0.85, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'stone-tf32',
          baseColor: [0.85, 0.85, 0.85, 1],
          roughness: 0.85,
          metallic: 0,
          skinned: true,
          tangentFrame32: true,
        })
        .unwrap();

      const eye: [number, number, number] = [0, 6.5, 8.5];
      const tgt: [number, number, number] = [0, 0.0, 0.0];
      const view = kernelMat4LookAt(eye, tgt, [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective(0.85, 256 / 192, 0.1, 80, new Float32Array(16));
      const vp = kernelMat4Multiply(proj, view, new Float32Array(16));

      const renderPose = async (ticketId: number, elapsed: number) => {
        renderer
          .renderFrame({
            width: 256,
            height: 192,
            deferredPath: true,
            virtualShadowMap: {
              enabled: true,
              clipmapLevels: 2,
              firstLevelExtent: 24,
              maxPhysicalPages: 256,
              maxRasterWindows: 64,
            },
            camera: { viewProj: vp, view, proj, position: eye, near: 0.1, far: 80 },
            lights: [
              {
                id: 1,
                kind: 'directional',
                direction: [0.0, -1.0, -0.05],
                color: [1, 1, 1],
                intensity: 3.5,
                castShadow: true,
                shadowDistance: 40,
                shadowFilter: 1,
              },
            ],
            skylight: {
              skyColor: [0.05, 0.05, 0.05],
              groundColor: [0.02, 0.02, 0.02],
              intensity: 0.2,
            },
            objects: [
              {
                entityId: 1,
                meshKey: 'floor',
                materialKey: 'stone',
                worldMatrix: makeMat4(0, -0.25, 0, 20, 0.5, 20),
                castShadow: false,
                receiveShadow: true,
                mobility: 'static',
              },
              {
                entityId: 2,
                meshKey: 'packed36-skinned-pillar',
                materialKey: 'stone-tf32',
                worldMatrix: makeMat4(0, 1.5, 0, 1, 1, 1),
                castShadow: true,
                receiveShadow: true,
                mobility: 'movable',
                skinSlot: 1,
                skinInLocalSpace: true,
              },
            ],
            elapsedSeconds: elapsed,
            deltaSeconds: 0.016,
            readbackTicketId: ticketId,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticketId)).unwrap();
        return {
          px: new Uint8Array(rb.pixels),
          diag: renderer.getVirtualShadowMapDiagnostics(),
        };
      };

      renderer.setSkinJoints(0, makeMat4(-2.2, 0, 0, 1.5, 2.5, 1.5)).unwrap();
      const poseA = await renderPose(401, 0.016);
      expect(poseA.diag?.active).toBe(true);
      expect(poseA.diag?.fallbackReason).toBeUndefined();

      renderer.setSkinJoints(0, makeMat4(2.2, 0, 0, 1.5, 2.5, 1.5)).unwrap();
      const poseB = await renderPose(402, 0.032);
      expect(poseB.diag?.active).toBe(true);
      expect(poseB.diag?.fallbackReason).toBeUndefined();
      expect(poseB.diag?.invalidationReasons).toContain('bounds-update');

      const leftA = roiLuma(poseA.px, 256, 54, 96, 40, 40);
      const leftB = roiLuma(poseB.px, 256, 54, 96, 40, 40);
      const rightA = roiLuma(poseA.px, 256, 162, 96, 40, 40);
      const rightB = roiLuma(poseB.px, 256, 162, 96, 40, 40);
      const valErr = await owned.native.popErrorScope();
      expect(valErr?.message ?? null).toBeNull();
      expect(
        leftB - leftA,
        `leftA=${leftA.toFixed(1)} leftB=${leftB.toFixed(1)} rightA=${rightA.toFixed(1)} rightB=${rightB.toFixed(1)} diagA=${JSON.stringify(poseA.diag)} diagB=${JSON.stringify(poseB.diag)}`,
      ).toBeGreaterThan(15);
      expect(rightA - rightB).toBeGreaterThan(15);

      await owned.native.queue.onSubmittedWorkDone();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 90_000);

  it('rasterizes far-from-origin world-space skinned casters using shadowBoundsMatrix on Dawn GPU', async () => {
    const owned = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const kernel = owned.kernel;
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      shadowMapSize: 1024,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const box = createBoxGeometry(1, 1, 1).unwrap();
      const skinnedVerts = makeSkinnedBoxVertices(box);
      const vertexCount = skinnedVerts.length / 20;
      const packed36 = packFiveStreamSkinned36B(skinnedVerts, vertexCount);
      const packedFloatView = new Float32Array(
        packed36.bytes.buffer,
        packed36.bytes.byteOffset,
        packed36.bytes.byteLength / 4,
      );

      renderer
        .ensureMesh({
          key: 'floor',
          vertices: box.vertices,
          indices: box.indices,
          boundsMin: [-0.5, -0.5, -0.5],
          boundsMax: [0.5, 0.5, 0.5],
        })
        .unwrap();
      renderer
        .ensureMesh({
          key: 'ws-packed36-pillar',
          skinned: true,
          vertices: skinnedVerts,
          splitVertexData: packedFloatView,
          vertexStreams: packed36.streams,
          indices: box.indices,
          boundsMin: [-3.5, -1.5, -1.5],
          boundsMax: [3.5, 1.5, 1.5],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'stone',
          baseColor: [0.85, 0.85, 0.85, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'stone-tf32',
          baseColor: [0.85, 0.85, 0.85, 1],
          roughness: 0.85,
          metallic: 0,
          skinned: true,
          tangentFrame32: true,
        })
        .unwrap();

      const ox = -1820;
      const oy = 5.7;
      const oz = 1205;
      const eye: [number, number, number] = [ox, oy + 6.5, oz + 8.5];
      const tgt: [number, number, number] = [ox, oy, oz];
      const view = kernelMat4LookAt(eye, tgt, [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective(0.85, 256 / 192, 0.1, 80, new Float32Array(16));
      const vp = kernelMat4Multiply(proj, view, new Float32Array(16));
      const identity = makeMat4(0, 0, 0, 1, 1, 1);

      const renderPose = async (ticketId: number, elapsed: number) => {
        renderer
          .renderFrame({
            width: 256,
            height: 192,
            deferredPath: true,
            virtualShadowMap: {
              enabled: true,
              clipmapLevels: 2,
              firstLevelExtent: 24,
              maxPhysicalPages: 256,
              maxRasterWindows: 64,
            },
            camera: { viewProj: vp, view, proj, position: eye, near: 0.1, far: 80 },
            lights: [
              {
                id: 1,
                kind: 'directional',
                direction: [0.0, -1.0, -0.05],
                color: [1, 1, 1],
                intensity: 3.5,
                castShadow: true,
                shadowDistance: 40,
                shadowFilter: 1,
              },
            ],
            skylight: {
              skyColor: [0.05, 0.05, 0.05],
              groundColor: [0.02, 0.02, 0.02],
              intensity: 0.2,
            },
            objects: [
              {
                entityId: 1,
                meshKey: 'floor',
                materialKey: 'stone',
                worldMatrix: makeMat4(ox, oy - 0.25, oz, 20, 0.5, 20),
                castShadow: false,
                receiveShadow: true,
                mobility: 'static',
              },
              {
                entityId: 2,
                meshKey: 'ws-packed36-pillar',
                materialKey: 'stone-tf32',
                worldMatrix: identity,
                shadowBoundsMatrix: makeMat4(ox, oy + 1.5, oz, 1, 1, 1),
                castShadow: true,
                receiveShadow: true,
                mobility: 'movable',
                skinSlot: 1,
                skinInLocalSpace: false,
              },
            ],
            elapsedSeconds: elapsed,
            deltaSeconds: 0.016,
            readbackTicketId: ticketId,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticketId)).unwrap();
        return {
          px: new Uint8Array(rb.pixels),
          diag: renderer.getVirtualShadowMapDiagnostics(),
        };
      };

      renderer.setSkinJoints(0, makeMat4(ox - 2.2, oy + 1.5, oz, 1.5, 2.5, 1.5)).unwrap();
      const poseA = await renderPose(501, 0.016);
      expect(poseA.diag?.active).toBe(true);
      expect(poseA.diag?.fallbackReason).toBeUndefined();

      renderer.setSkinJoints(0, makeMat4(ox + 2.2, oy + 1.5, oz, 1.5, 2.5, 1.5)).unwrap();
      const poseB = await renderPose(502, 0.032);
      expect(poseB.diag?.active).toBe(true);
      expect(poseB.diag?.fallbackReason).toBeUndefined();
      expect(poseB.diag?.invalidationReasons).toContain('bounds-update');

      const leftA = roiLuma(poseA.px, 256, 54, 96, 40, 40);
      const leftB = roiLuma(poseB.px, 256, 54, 96, 40, 40);
      const rightA = roiLuma(poseA.px, 256, 162, 96, 40, 40);
      const rightB = roiLuma(poseB.px, 256, 162, 96, 40, 40);
      const valErr = await owned.native.popErrorScope();
      expect(valErr?.message ?? null).toBeNull();
      expect(leftB - leftA).toBeGreaterThan(15);
      expect(rightA - rightB).toBeGreaterThan(15);

      await owned.native.queue.onSubmittedWorkDone();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 90_000);
});
