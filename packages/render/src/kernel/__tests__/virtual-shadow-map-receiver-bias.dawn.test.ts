import { createBoxGeometry, createSphereGeometry } from '@forgeax/engine-geometry';
import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  mountRenderPluginsSync,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { summarizeVirtualShadowMapProjectedRoi } from '@forgeax/engine-shader/feature-vsm';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

function makeMat4(tx: number, ty: number, tz: number, sx = 1, sy = 1, sz = 1): Float32Array {
  return Float32Array.of(sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, tx, ty, tz, 1);
}

function makeMat4RotX(
  tx: number,
  ty: number,
  tz: number,
  rx: number,
  sx = 1,
  sy = 1,
  sz = 1,
): Float32Array {
  const c = Math.cos(rx);
  const s = Math.sin(rx);
  return Float32Array.of(sx, 0, 0, 0, 0, sy * c, sy * s, 0, 0, -sz * s, sz * c, 0, tx, ty, tz, 1);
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

describe('VSM unbiased raster & continuous receiver normal bias (Dawn GPU)', () => {
  it('keeps tight shadow contact on a 4.5 cm grounded block at 1.0 m across deferred, compact GBuffer, forward, constant, and SMRT paths', async () => {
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
          key: 'matte',
          baseColor: [0.85, 0.85, 0.85, 1],
          roughness: 0.9,
          metallic: 0,
        })
        .unwrap();

      const w = 256;
      const h = 256;
      const eye: readonly [number, number, number] = [0.0, 0.55, 0.95];
      const view = kernelMat4LookAt(eye, [0.08, 0.02, 0.0], [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective(Math.PI / 3, w / h, 0.05, 120, new Float32Array(16));
      const vp = kernelMat4Multiply(proj, view, new Float32Array(16));

      // Grazing 35-degree sun casting shadow to +X immediately next to a 4.5 cm grounded block.
      const sunLen = Math.hypot(0.819, -0.574, 0.0);
      const sunDir: readonly [number, number, number] = [0.819 / sunLen, -0.574 / sunLen, 0.0];

      const objects = [
        {
          entityId: 1,
          meshKey: 'box',
          materialKey: 'matte',
          worldMatrix: makeMat4(0, -0.25, 0, 20, 0.5, 20),
          castShadow: false,
          receiveShadow: true,
          mobility: 'static' as const,
        },
        {
          entityId: 2,
          meshKey: 'box',
          materialKey: 'matte',
          // 4.5 cm tall, 12 cm wide, 22 cm long block resting directly on y = 0.
          worldMatrix: makeMat4(-0.02, 0.0225, 0.0, 0.12, 0.045, 0.22),
          castShadow: true,
          receiveShadow: true,
          mobility: 'movable' as const,
        },
      ];

      let nextTicket = 700;
      const runCase = async (opts: {
        readonly renderPath: 'deferred' | 'forward';
        readonly compactGbuffer?: boolean;
        readonly shadowBiasMode?: 'receiverPlane' | 'constant';
        readonly shadowFilter?: number;
        readonly shadowAngularRadius?: number;
      }) => {
        const ticketId = nextTicket++;
        owned.native.pushErrorScope('validation');
        renderer
          .renderFrame({
            width: w,
            height: h,
            renderPath: opts.renderPath,
            compactGbuffer: opts.compactGbuffer,
            visibilityBuffer: false,
            virtualShadowMap: {
              enabled: true,
              clipmapLevels: 3,
              firstLevelExtent: 64,
              maxPhysicalPages: 256,
              maxRasterWindows: 64,
              attributionStats: true,
              smrt:
                opts.shadowFilter === 4 ? { enabled: true, rayCount: 4, samplesPerRay: 6 } : false,
            },
            camera: { viewProj: vp, view, proj, position: eye, near: 0.05, far: 120 },
            lights: [
              {
                id: 1,
                kind: 'directional',
                direction: sunDir,
                color: [1, 1, 1],
                intensity: 3.5,
                castShadow: true,
                shadowDistance: 120,
                shadowFilter: opts.shadowFilter ?? 2,
                shadowBiasMode: opts.shadowBiasMode ?? 'receiverPlane',
                shadowNormalBias: 0,
                shadowAngularRadius: opts.shadowAngularRadius,
              },
            ],
            skylight: {
              skyColor: [0.05, 0.05, 0.05],
              groundColor: [0.02, 0.02, 0.02],
              intensity: 0.15,
            },
            objects,
            elapsedSeconds: 0.016 * ticketId,
            deltaSeconds: 0.016,
            readbackTicketId: ticketId,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticketId)).unwrap();
        const diag = renderer.getVirtualShadowMapDiagnostics();
        const attr = await renderer.readVirtualShadowMapAttribution();
        const valErr = await owned.native.popErrorScope();
        return { px: new Uint8Array(rb.pixels), diag, attr, valErr };
      };

      for (const cfg of [
        { label: 'deferred-default', renderPath: 'deferred' as const },
        { label: 'deferred-compact', renderPath: 'deferred' as const, compactGbuffer: true },
        {
          label: 'deferred-constant-zero',
          renderPath: 'deferred' as const,
          shadowBiasMode: 'constant' as const,
        },
        {
          label: 'deferred-smrt',
          renderPath: 'deferred' as const,
          shadowFilter: 4,
          shadowAngularRadius: 0.0045,
        },
        { label: 'forward-default', renderPath: 'forward' as const },
      ]) {
        const res = await runCase(cfg);
        expect(res.valErr?.message ?? null, cfg.label).toBeNull();
        expect(res.diag?.active, cfg.label).toBe(true);
        expect(res.diag?.fallbackReason, cfg.label).toBeUndefined();
        expect(res.attr?.pixelAttribution.sampledByLevel.near ?? 0, cfg.label).toBeGreaterThan(
          1000,
        );
        // Immediate contact shadow strip on +X side right against the 4.5 cm grounded block.
        const contactShadow = roiLuma(res.px, w, 128, 124, 16, 20);
        // Unobstructed lit floor reference on the left (-X) side.
        const sunlitFloor = roiLuma(res.px, w, 24, 124, 32, 24);
        expect(
          sunlitFloor - contactShadow,
          `${cfg.label}: sunlit=${sunlitFloor.toFixed(1)} contact=${contactShadow.toFixed(1)}`,
        ).toBeGreaterThan(35);
        expect(
          sunlitFloor,
          `${cfg.label}: sunlit floor must stay bright without acne (${sunlitFloor.toFixed(1)})`,
        ).toBeGreaterThan(110);
      }

      await owned.native.queue.onSubmittedWorkDone();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 90_000);

  it('preserves 20 cm thin occlusion in outer Level 2 without light leak and keeps unobstructed outer slopes/curves acne-free (including volumetric fog)', async () => {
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
      const sphere = createSphereGeometry(1, 24, 16).unwrap();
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
        .ensureMesh({
          key: 'sphere',
          vertices: sphere.vertices,
          indices: sphere.indices,
          boundsMin: [-1, -1, -1],
          boundsMax: [1, 1, 1],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'matte',
          baseColor: [0.88, 0.88, 0.88, 1],
          roughness: 0.9,
          metallic: 0,
        })
        .unwrap();

      const w = 256;
      const h = 256;
      const eye: readonly [number, number, number] = [0, 22, 0];
      const view = kernelMat4LookAt(eye, [0, 0, -90], [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective(Math.PI / 3, w / h, 0.5, 400, new Float32Array(16));
      const vp = kernelMat4Multiply(proj, view, new Float32Array(16));

      // Sun angled slightly forward-down so camera views the lit upper-front hemisphere of both
      // the 38-degree sloped roof and curved sphere in outer Level 2.
      const sunLen = Math.hypot(0.0, -0.94, -0.34);
      const sunDir: readonly [number, number, number] = [0.0, -0.94 / sunLen, -0.34 / sunLen];

      const objects = [
        // Wide ground plane covering near, middle, and outer Level 2 up to z = -120 m.
        {
          entityId: 1,
          meshKey: 'box',
          materialKey: 'matte',
          worldMatrix: makeMat4(0, -0.5, -60, 140, 1.0, 140),
          castShadow: false,
          receiveShadow: true,
          mobility: 'static' as const,
        },
        // Unobstructed 38-degree sloped roof at z = -90 m, x = +16 m (outer Level 2).
        {
          entityId: 3,
          meshKey: 'box',
          materialKey: 'matte',
          worldMatrix: makeMat4RotX(16, 4.0, -90, (38 * Math.PI) / 180, 18, 0.5, 16),
          castShadow: true,
          receiveShadow: true,
          mobility: 'static' as const,
        },
        // Unobstructed curved sphere at z = -78 m, x = 0 m (outer Level 2 curvature check).
        {
          entityId: 4,
          meshKey: 'sphere',
          materialKey: 'matte',
          worldMatrix: makeMat4(0, 4.5, -78, 4.5, 4.5, 4.5),
          castShadow: true,
          receiveShadow: true,
          mobility: 'static' as const,
        },
      ];

      owned.native.pushErrorScope('validation');
      renderer
        .renderFrame({
          width: w,
          height: h,
          renderPath: 'deferred',
          visibilityBuffer: false,
          virtualShadowMap: {
            enabled: true,
            clipmapLevels: 3,
            firstLevelExtent: 64,
            maxPhysicalPages: 256,
            maxRasterWindows: 64,
            attributionStats: true,
            captureProjectedShadow: true,
          },
          volumetricFog: { enabled: true, density: 0.002 },
          camera: { viewProj: vp, view, proj, position: eye, near: 0.5, far: 400 },
          lights: [
            {
              id: 1,
              kind: 'directional',
              direction: sunDir,
              color: [1, 1, 1],
              intensity: 3.5,
              castShadow: true,
              shadowDistance: 220,
              shadowFilter: 1,
              shadowBiasMode: 'receiverPlane',
              shadowNormalBias: 0,
            },
          ],
          skylight: {
            skyColor: [0.05, 0.05, 0.05],
            groundColor: [0.02, 0.02, 0.02],
            intensity: 0.15,
          },
          objects,
          elapsedSeconds: 0.016,
          deltaSeconds: 0.016,
          readbackTicketId: 801,
        })
        .unwrap();

      const rb = (await renderer.readbackTicket(801)).unwrap();
      const px = new Uint8Array(rb.pixels);
      const diag = renderer.getVirtualShadowMapDiagnostics();
      const attr = await renderer.readVirtualShadowMapAttribution();
      const valErr = await owned.native.popErrorScope();

      expect(valErr?.message ?? null).toBeNull();
      expect(diag?.active).toBe(true);
      expect(diag?.fallbackReason).toBeUndefined();
      // Prove both middle (seam) and outer Level 2 actually sampled these pixels.
      expect(attr?.pixelAttribution.sampledByLevel.middle ?? 0).toBeGreaterThan(500);
      expect(attr?.pixelAttribution.sampledByLevel.outer ?? 0).toBeGreaterThan(5000);

      // 1. Unobstructed 38-degree sloped roof on the right (x = +16, y ~ 4, z = -90) must stay brightly lit (0 self-shadow acne).
      const slopedRoofLuma = roiLuma(px, w, 168, 108, 24, 24);
      // 2. Unobstructed curved sphere lit upper-front hemisphere (x = 0, y = 4.5..9, z = -78 -> screen y = 114..126).
      const curvedSphereLuma = roiLuma(px, w, 122, 114, 12, 12);
      // 3. Open sunlit ground spanning the middle -> outer clipmap seam (z ~ -55..-90) stays bright and continuous.
      const sunlitGroundLuma = roiLuma(px, w, 118, 148, 20, 16);
      const projRgba = attr?.projectedShadow?.rgba;
      expect(projRgba).toBeDefined();
      if (projRgba) {
        const roofVis = summarizeVirtualShadowMapProjectedRoi(projRgba, w, h, {
          x: 168,
          y: 108,
          width: 24,
          height: 24,
        });
        const sphereVis = summarizeVirtualShadowMapProjectedRoi(projRgba, w, h, {
          x: 122,
          y: 114,
          width: 12,
          height: 12,
        });
        expect(roofVis.sampledByLevel.outer).toBeGreaterThan(0);
        expect(roofVis.meanVisibility).toBeGreaterThan(0.95);
        expect(sphereVis.sampledByLevel.outer).toBeGreaterThan(0);
        expect(sphereVis.meanVisibility).toBeGreaterThan(0.95);
      }
      expect(
        slopedRoofLuma,
        `outer slopedRoof=${slopedRoofLuma.toFixed(1)} curvedSphere=${curvedSphereLuma.toFixed(1)} ground=${sunlitGroundLuma.toFixed(1)} outerPx=${attr?.pixelAttribution.sampledByLevel.outer}`,
      ).toBeGreaterThan(100);
      expect(curvedSphereLuma).toBeGreaterThan(100);
      expect(sunlitGroundLuma).toBeGreaterThan(100);

      // Dedicated outer-Level-2 20 cm thin-occluder check (no light leak):
      // Camera at (0, 22, 0) looking at (0, 0, -90) (dist 92.65 m, outer Level 2, w_outer ~ 0.2686 m).
      // A 12 m x 16 m horizontal slab sits at top y = 0.20 m (x in [-12, 0], z in [-98, -82]).
      // Low 7-degree sun from -X casts a ~1.63 m wide shadow strip across x in [0, +1.63], z in [-98, -82]:
      // - Under the old 1.25 * w_outer (~336 mm) bias, the ground receiver lifted above y = 0.20 m (total light leak).
      // - Under continuous bias (~26.75 mm at 60-deg 1:1; ~47.55 mm at 60-deg 16:9), ground stays well below
      //   the 20 cm slab and preserves dark shadow. Test both 1:1 (256x256) and 16:9 (320x180) aspects on Dawn GPU.
      const lowSunLen = Math.hypot(0.9925, -0.1219, 0.0);
      const thinSlabObjects = [
        {
          entityId: 1,
          meshKey: 'box',
          materialKey: 'matte',
          worldMatrix: makeMat4(0, -0.5, -90, 140, 1.0, 100),
          castShadow: false,
          receiveShadow: true,
          mobility: 'static' as const,
        },
        {
          entityId: 5,
          meshKey: 'box',
          materialKey: 'matte',
          worldMatrix: makeMat4(-6, 0.18, -90, 12, 0.04, 16),
          castShadow: true,
          receiveShadow: true,
          mobility: 'static' as const,
        },
      ];
      for (const aspectCase of [
        {
          label: '1:1 (26.75mm)',
          cw: 256,
          ch: 256,
          ticketId: 802,
          sx: 129,
          sy: 123,
          sw: 2,
          sh: 10,
          ox: 150,
          minOuterSamples: 5000,
        },
        {
          label: '16:9 (47.55mm)',
          cw: 320,
          ch: 180,
          ticketId: 803,
          sx: 161,
          sy: 87,
          sw: 1,
          sh: 6,
          ox: 182,
          minOuterSamples: 3000,
        },
      ]) {
        const cProj = kernelMat4Perspective(
          Math.PI / 3,
          aspectCase.cw / aspectCase.ch,
          0.5,
          400,
          new Float32Array(16),
        );
        const cVp = kernelMat4Multiply(cProj, view, new Float32Array(16));
        owned.native.pushErrorScope('validation');
        renderer
          .renderFrame({
            width: aspectCase.cw,
            height: aspectCase.ch,
            renderPath: 'deferred',
            visibilityBuffer: false,
            virtualShadowMap: {
              enabled: true,
              clipmapLevels: 3,
              firstLevelExtent: 64,
              maxPhysicalPages: 256,
              maxRasterWindows: 64,
              attributionStats: true,
              captureProjectedShadow: true,
            },
            camera: { viewProj: cVp, view, proj: cProj, position: eye, near: 0.5, far: 400 },
            lights: [
              {
                id: 1,
                kind: 'directional',
                direction: [0.9925 / lowSunLen, -0.1219 / lowSunLen, 0],
                color: [1, 1, 1],
                intensity: 3.5,
                castShadow: true,
                shadowDistance: 220,
                shadowFilter: 1,
                shadowBiasMode: 'receiverPlane',
                shadowNormalBias: 0,
              },
            ],
            skylight: {
              skyColor: [0.05, 0.05, 0.05],
              groundColor: [0.02, 0.02, 0.02],
              intensity: 0.15,
            },
            objects: thinSlabObjects,
            elapsedSeconds: 0.032 + aspectCase.ticketId * 0.001,
            deltaSeconds: 0.016,
            readbackTicketId: aspectCase.ticketId,
          })
          .unwrap();

        const rb2 = (await renderer.readbackTicket(aspectCase.ticketId)).unwrap();
        const px2 = new Uint8Array(rb2.pixels);
        const diag2 = renderer.getVirtualShadowMapDiagnostics();
        const attr2 = await renderer.readVirtualShadowMapAttribution();
        const valErr2 = await owned.native.popErrorScope();

        expect(valErr2?.message ?? null, aspectCase.label).toBeNull();
        expect(diag2?.active, aspectCase.label).toBe(true);
        expect(diag2?.fallbackReason, aspectCase.label).toBeUndefined();
        expect(attr2?.pixelAttribution.sampledByLevel.outer ?? 0, aspectCase.label).toBeGreaterThan(
          aspectCase.minOuterSamples,
        );

        const projRgba2 = attr2?.projectedShadow?.rgba;
        expect(projRgba2, aspectCase.label).toBeDefined();
        if (projRgba2) {
          const underVis = summarizeVirtualShadowMapProjectedRoi(
            projRgba2,
            aspectCase.cw,
            aspectCase.ch,
            { x: aspectCase.sx, y: aspectCase.sy, width: aspectCase.sw, height: aspectCase.sh },
          );
          const openVis = summarizeVirtualShadowMapProjectedRoi(
            projRgba2,
            aspectCase.cw,
            aspectCase.ch,
            { x: aspectCase.ox, y: aspectCase.sy, width: 16, height: aspectCase.sh },
          );
          expect(underVis.sampledByLevel.outer, aspectCase.label).toBeGreaterThan(0);
          expect(underVis.meanVisibility, aspectCase.label).toBeLessThan(0.15);
          expect(openVis.sampledByLevel.outer, aspectCase.label).toBeGreaterThan(0);
          expect(openVis.meanVisibility, aspectCase.label).toBeGreaterThan(0.95);
        }
        const underThinSlabLuma = roiLuma(
          px2,
          aspectCase.cw,
          aspectCase.sx,
          aspectCase.sy,
          aspectCase.sw,
          aspectCase.sh,
        );
        const openGroundLuma = roiLuma(
          px2,
          aspectCase.cw,
          aspectCase.ox,
          aspectCase.sy,
          16,
          aspectCase.sh,
        );
        expect(
          openGroundLuma - underThinSlabLuma,
          `${aspectCase.label}: openGround=${openGroundLuma.toFixed(1)} under20cmSlab=${underThinSlabLuma.toFixed(1)} outerPx=${attr2?.pixelAttribution.sampledByLevel.outer}`,
        ).toBeGreaterThan(20);
      }

      await owned.native.queue.onSubmittedWorkDone();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 90_000);
});
