import type { TemporalUpscalerCiLaneRecord } from '@forgeax/engine-rhi-debug';
import { afterAll, beforeAll, expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import {
  temporalUpscalerFeedback as createFeedback,
  type TemporalUpscalerFeedbackTelemetry,
} from './temporal-upscaler-feedback';
import { verifyTemporalUpscalerFlickerLuma } from './temporal-upscaler-flicker-luma.fixture';
import { verifyTemporalUpscalerGeometry } from './temporal-upscaler-geometry.fixture';
import { verifyTemporalUpscalerResolve } from './temporal-upscaler-resolve.fixture';
import { verifyTemporalUpscalerSpatial } from './temporal-upscaler-spatial.fixture';
import type { RhiDevice } from './test-rhi-types.fixture';

// A rejected pixel keeps only its current-frame weight, at most 1/16 of the history sample count
//stored in 8 bits rounded up.
const REJECTED_VALIDITY = 17 / 255 + 1e-3;

export function registerTemporalUpscalerFeedbackCases(
  backend: Pick<typeof webgpu, 'rhi' | 'createShaderModuleImmediate' | 'disposeDevice'> = webgpu,
  execution: 'compute' | 'raster' = 'compute',
) {
  const { rhi, createShaderModuleImmediate } = backend;
  let device: RhiDevice;
  beforeAll(async () => {
    device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  });
  afterAll(() => {
    if (device !== undefined) backend.disposeDevice(device);
  });
  const temporalUpscalerFeedback = (...args: Parameters<typeof createFeedback>) =>
    createFeedback(args[0], args[1], args[2], args[3], args[4], execution, args[6]);
  it('preserves coverage halos at f32 phase boundaries in non-power-of-two extents', async () => {
    await verifyTemporalUpscalerGeometry(
      device,
      (d) => createShaderModuleImmediate(device, d),
      'rounding',
      execution,
    );
  });

  it('preserves two-dimensional geometry identity, rejection and edge support in partial groups', async () => {
    await verifyTemporalUpscalerGeometry(
      device,
      (d) => createShaderModuleImmediate(device, d),
      'partial',
      execution,
    );
  });

  it('reprojects the persistent snapshot guide through ClipToResurrectionClip (DecimateHistory resurrection)', async () => {
    const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
    try {
      rig.uploadResurrectionGuide([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]);
      // Shift the snapshot one NDC unit right: x' = x + w, so pixel 0 sees pixel 1 and pixel 1
      // leaves the snapshot screen.
      const shift = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1];
      rig.draw([1, 1, 1, 1, 1, 1, 1, 1], { clipToResurrectionClip: shift });
      const out = await rig.read(rig.stages.resurrected);
      expect(out.slice(0, 4)).toEqual([
        expect.closeTo(0.5, 2),
        expect.closeTo(0.6, 2),
        expect.closeTo(0.7, 2),
        expect.closeTo(0.8, 2),
      ]);
      expect(out.slice(4, 8)).toEqual([0, 0, 0, -1]);
      // A pixel without depth has no surface to reproject.
      rig.draw([1, 1, 1, 1, 1, 1, 1, 1], {
        clipToResurrectionClip: shift,
        temporalPixels: [0, 0, -1, 1, 0, 0, -1, 1],
      });
      expect((await rig.read(rig.stages.resurrected)).filter((_, i) => i % 4 === 3)).toEqual([
        -1, -1,
      ]);
    } finally {
      rig.dispose();
    }
  });

  it('resurrects the snapshot guide only where it explains the input better than the history (RejectShading resurrection)', async () => {
    // closeness,:762-790 measure and decide,:880-882 bit mask.
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const bright = [4, 4, 4, 1, 4, 4, 4, 1];
    const gray = [0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5, 1];
    // The decision mask after settling on gray history, then a jump to bright input.
    const jump = async (snapshot: 'bright' | 'gray', resurrection: boolean) => {
      const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
      try {
        rig.draw(bright);
        const brightGuide = await rig.read(rig.stages.inputGcs);
        rig.uploadResurrectionGuide(snapshot === 'bright' ? brightGuide : [...gray]);
        for (let i = 0; i < 4; i++) rig.draw(gray);
        rig.draw(bright, resurrection ? { clipToResurrectionClip: identity } : {});
        const decision = await rig.read(rig.stages.decision);
        return [Math.round((decision[3] ?? 0) * 255), Math.round((decision[7] ?? 0) * 255)];
      } finally {
        rig.dispose();
      }
    };
    // The bright snapshot matches the input where the gray history does not: bit 1 is set.
    for (const mask of await jump('bright', true)) expect(mask & 2).toBe(2);
    // Without a snapshot source, or when the snapshot is no closer than the history, nothing is resurrected.
    for (const mask of await jump('bright', false)) expect(mask & 2).toBe(0);
    for (const mask of await jump('gray', true)) expect(mask & 2).toBe(0);
  });

  it('reconstructs a resurrected pixel from the snapshot color and stability (UpdateHistory resurrected slice)', async () => {
    // reads the resurrect bit,:982-983 fetch the resurrected slice,
    // :1093 and :1160 exempt a resurrection from the disocclusion handling.
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const bright = [4, 4, 4, 1, 4, 4, 4, 1];
    const gray = [0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5, 1];
    // The stability of the first frame after a jump to bright, given the snapshot validity.
    const jump = async (validity: number, resurrection: boolean) => {
      const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
      try {
        rig.draw(bright);
        rig.uploadResurrectionGuide(await rig.read(rig.stages.inputGcs));
        rig.uploadResurrectionHistory(
          [...bright, ...bright],
          Array(4).fill([validity, 0, 0, 1]).flat(),
        );
        for (let i = 0; i < 4; i++) rig.draw(gray);
        const frame = rig.draw(bright, resurrection ? { clipToResurrectionClip: identity } : {});
        const decision = await rig.read(rig.stages.decision);
        const stability = await rig.read(frame.metadata, 1);
        return {
          resurrected: (Math.round((decision[3] ?? 0) * 255) & 2) !== 0,
          validity: stability[0] ?? Number.NaN,
        };
      } finally {
        rig.dispose();
      }
    };
    const trusted = await jump(1, true);
    const empty = await jump(0, true);
    const unused = await jump(1, false);
    expect([trusted.resurrected, empty.resurrected, unused.resurrected]).toEqual([
      true,
      true,
      false,
    ]);
    // The history validity comes from the snapshot, not from the ordinary history.
    expect(trusted.validity).toBeGreaterThan(0.5);
    expect(empty.validity).toBeLessThan(0.2);
    expect(unused.validity).toBeLessThan(0.5);
  });

  it('rebuilds history confidence faster on a returning scene when the snapshot is resurrected (resurrection purpose)', async () => {
    // Converge on bright (A), settle on gray (B), return to A. The ordinary history rejects the jump
    // and restarts its sample count; the resurrected snapshot of A carries its converged validity.
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const bright = [4, 4, 4, 1, 4, 4, 4, 1];
    const gray = [0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5, 1];
    const returning = async (resurrection: boolean) => {
      const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
      try {
        for (let i = 0; i < 6; i++) rig.draw(bright);
        rig.uploadResurrectionGuide(await rig.read(rig.stages.inputGcs));
        rig.uploadResurrectionHistory([...bright, ...bright], Array(4).fill([1, 0, 0, 1]).flat());
        for (let i = 0; i < 4; i++) rig.draw(gray);
        const options = resurrection ? { clipToResurrectionClip: identity } : {};
        const validity: number[] = [];
        let color = Number.NaN;
        for (let i = 0; i < 3; i++) {
          const frame = rig.draw(bright, options);
          validity.push((await rig.read(frame.metadata, 1))[0] ?? Number.NaN);
          color = (await rig.read(frame.color))[0] ?? Number.NaN;
        }
        return { validity, color };
      } finally {
        rig.dispose();
      }
    };
    const resurrected = await returning(true);
    const ordinary = await returning(false);
    for (let i = 0; i < 3; i++)
      expect(resurrected.validity[i] ?? 0).toBeGreaterThan((ordinary.validity[i] ?? 1) + 0.1);
    // Both land on the returning scene; resurrection must not distort it.
    expect(resurrected.color).toBeCloseTo(4, 1);
    expect(ordinary.color).toBeCloseTo(4, 0);
  });

  it('extrudes the history behind a moving occluder into its disocclusion', async () => {
    // Analyze reads Guide at the original un-shifted coordinate while reconstruction extrudes
    // previousColor behind the moving occluder from x=2 into disoccluded x=4.
    const colors = (pixel: (x: number) => number[]) =>
      Array.from({ length: 16 }, (_, x) => pixel(x)).flat();
    const frame1Colors = colors((x) =>
      x >= 4 && x < 8 ? [0.2, 0.2, 0.2, 1] : x < 4 ? [0.9, 0.9, 0.9, 1] : [0.1, 0.1, 0.1, 1],
    );
    const frame2Colors = colors((x) => (x <= 3 ? [0.9, 0.9, 0.9, 1] : [0.1, 0.1, 0.1, 1]));
    const surface = (x0: number, motion: number) =>
      Array.from({ length: 16 }, (_, x) =>
        x >= x0 && x < x0 + 4 ? [motion, 0, 1, 0] : [0, 0, 2, 0],
      ).flat();
    const uncovered = async (occluderMotion: number) => {
      const rig = temporalUpscalerFeedback(
        device,
        (d) => createShaderModuleImmediate(device, d),
        16,
        32,
      );
      try {
        for (let w = 0; w < 3; w++) {
          rig.draw(frame1Colors, { temporalPixels: surface(4, 0) });
        }
        rig.draw(frame1Colors, { temporalPixels: surface(4, occluderMotion) });
        const next = rig.draw(frame2Colors, { temporalPixels: surface(6, 0.125) });
        const historyGcs = await rig.read(rig.stages.historyGcs);
        const outColor = await rig.read(next.color);
        return {
          guideAt4: historyGcs[4 * 4] ?? Number.NaN,
          reconAt8: outColor[8 * 4] ?? Number.NaN,
        };
      } finally {
        rig.dispose();
      }
    };
    const filled = await uncovered(0.125);
    const still = await uncovered(0);
    // Analyze guide lookup at x=4 reads un-shifted column 4 (0.2 / 0.37 ~ 0.541, not x=2's 0.9 / 1.07 ~ 0.841).
    expect(filled.guideAt4).toBeLessThan(0.65);
    expect(still.guideAt4).toBeLessThan(0.65);
    // Reconstructed output at output column 8 (input x=4) extrudes bright far surface x=2 (0.9) when hole-filled.
    expect(filled.reconAt8).toBeGreaterThan(still.reconAt8 + 0.02);
  });

  it('keeps the history clamp on a velocity edge (DilateVelocity and DecimateHistory)', async () => {
    // borrows the closest neighbour's velocity; ComputeReprojectionEdge
    // and its 3x3 form (:560-607)
    // turn a one pixel velocity step into VelocityEdge 0; limits
    // DisableHistoryClamp by that uncertainty.
    const rig = temporalUpscalerFeedback(
      device,
      (d) => createShaderModuleImmediate(device, d),
      8,
      16,
    );
    try {
      const gray = Array.from({ length: 8 }, () => [0.5, 0.5, 0.5, 1]).flat();
      // Pixels 0-3 are a static far surface (log depth 2); pixels 4-7 a nearer one (log depth 1)
      // moving one input pixel (uv 1/8) per frame.
      const temporalPixels = Array.from({ length: 8 }, (_, x) =>
        x < 4 ? [0, 0, 2, 0] : [0.125, 0, 1, 0],
      ).flat();
      rig.draw(gray, { temporalPixels });
      rig.draw(gray, { temporalPixels });
      const edge = await rig.read(rig.stages.decimate);
      const decision = await rig.read(rig.stages.decision);
      const velocityEdge = (x: number) => edge[x * 4] ?? Number.NaN;
      // Pixel 3 sits behind the near surface: it borrows its velocity and lies on the edge.
      expect(velocityEdge(3)).toBeLessThan(0.1);
      for (const x of [0, 1, 2, 4, 5, 6, 7]) expect(velocityEdge(x)).toBeGreaterThan(0.9);
      expect(decision[3 * 4 + 1] ?? Number.NaN).toBeLessThan(0.1);
      expect(decision[1 * 4 + 1] ?? Number.NaN).toBeGreaterThan(0.5);
    } finally {
      rig.dispose();
    }
  });

  it('carries the reprojected history uncertainty into a disocclusion (DecimateHistory)', async () => {
    // writes ReprojectedHistoryGuideUncertainty for every pixel; only
    // the disoccluded pixel's own clamp relief is dropped. A zeroed value
    // would reach its neighbours through Min3x3(HistoryUncertainty) and keep their clamp.
    const rig = temporalUpscalerFeedback(
      device,
      (d) => createShaderModuleImmediate(device, d),
      16,
      32,
    );
    try {
      const gray = Array.from({ length: 16 }, () => [0.5, 0.5, 0.5, 1]).flat();
      // A moving near surface covers pixels 4-7, then uncovers the static far surface.
      const near = Array.from({ length: 16 }, (_, x) =>
        x >= 4 && x < 8 ? [0.125, 0, 1, 0] : [0, 0, 2, 0],
      ).flat();
      const far = Array.from({ length: 16 }, () => [0, 0, 2, 0]).flat();
      rig.draw(gray, { temporalPixels: near });
      rig.draw(gray, { temporalPixels: far });
      const history = await rig.read(rig.stages.historyGcs);
      const decimate = await rig.read(rig.stages.decimate);
      // Pixel 5 is disoccluded by relative parallax, yet its history uncertainty is last frame's certain interior.
      expect(history[5 * 4 + 3] ?? Number.NaN).toBeLessThan(0.5);
      expect(decimate[5 * 4 + 1] ?? Number.NaN).toBeGreaterThan(0.9);
      //a static depth step with matching screen velocity is
      // subpixel silhouette jitter, not parallax disocclusion, so history stays accepted.
      const staticNear = Array.from({ length: 16 }, (_, x) =>
        x >= 4 && x < 8 ? [0, 0, 1, 0] : [0, 0, 2, 0],
      ).flat();
      rig.draw(gray, { temporalPixels: staticNear });
      rig.draw(gray, { temporalPixels: far });
      const staticHistory = await rig.read(rig.stages.historyGcs);
      expect(staticHistory[5 * 4 + 3] ?? Number.NaN).toBeGreaterThan(0.5);
    } finally {
      rig.dispose();
    }
  });

  it('moves the end of a one pixel staircase toward its edge and reports noise (SpatialAntiAliasing)', async () => {
    await verifyTemporalUpscalerSpatial(
      device,
      (d) => createShaderModuleImmediate(device, d),
      execution,
    );
  });

  it('measures flickering luma as SMCS-to-GCS of the mean channel (MeasureFlickeringLuma)', async () => {
    await verifyTemporalUpscalerFlickerLuma(
      device,
      (d) => createShaderModuleImmediate(device, d),
      execution,
    );
  });

  it('downsamples a 2x history with the Mitchell-Netravali kernel (ResolveHistory)', async () => {
    await verifyTemporalUpscalerResolve(
      device,
      (d) => createShaderModuleImmediate(device, d),
      execution,
    );
  });

  it('reconstructs rejected input below output resolution instead of nearest-texel blocks', async () => {
    const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
    try {
      const frame = rig.draw([1, 0, 0, 1, 0, 0, 1, 1]);
      const pixels = await rig.read(frame.color);
      expect(pixels[4]).toBeGreaterThan(0.5);
      expect(pixels[4]).toBeLessThan(1);
      expect(pixels[6]).toBeGreaterThan(0);
      expect(pixels[6]).toBeLessThan(0.5);
      expect(pixels[7]).toBe(1);
    } finally {
      rig.dispose();
    }
  });

  it('filters the current frame with the five-tap kernel, its sample weights and the exposed HdrWeight', async () => {
    // PLUS_MOVE_FAR taps, weights,
    // ToneWeight = HdrWeight4 of the exposed tap.
    const input = [
      [1, 0.5, 0.25],
      [3, 2, 1],
    ] as const;
    const weight = (dx: number, dy: number) => {
      const x2 = Math.min(1, dx * dx + dy * dy);
      return Math.min(1, Math.max(0, (0.9 * x2 - 1.9) * x2 + 1.005));
    };
    const hdr = (value: readonly number[], exposure: number) =>
      1 / (((value[0] ?? 0) + 2 * (value[1] ?? 0) + (value[2] ?? 0)) * exposure + 4);
    const results: number[][] = [];
    for (const exposure of [1, 16]) {
      // A fresh rig per exposure: the first frame has no history.
      const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
      try {
        const frame = rig.draw([...input[0], 1, ...input[1], 1], { exposure });
        const pixels = await rig.read(frame.color);
        results.push(Array.from(pixels.slice(4, 7)));
        for (let out = 0; out < 4; out++) {
          const source = Math.floor(out / 2);
          // Output pixel centers sit at +-0.25 input pixels from the source center; one input row.
          const dx = out % 2 === 0 ? -0.25 : 0.25;
          const toward = dx < 0 ? -1 : 1;
          // |dKO.x| = 0.25 selects the far-move taps on x; dKO.y = 0 keeps the near tap on y.
          const taps = [
            [0, 0],
            [toward, 0],
            [0, 1],
            [toward, 1],
            [0, -1],
          ] as const;
          const sum = [0, 0, 0];
          let total = 0;
          for (const [ox, oy] of taps) {
            const value = input[Math.max(0, Math.min(1, source + ox))] as readonly number[];
            const w = weight(ox - dx, oy) * hdr(value, exposure);
            total += w;
            for (let c = 0; c < 3; c++) sum[c] = (sum[c] ?? 0) + w * (value[c] ?? 0);
          }
          for (let c = 0; c < 3; c++)
            expect(pixels[out * 4 + c], `output ${out} channel ${c}`).toBeCloseTo(
              (sum[c] ?? 0) / total,
              2,
            );
        }
      } finally {
        rig.dispose();
      }
    }
    // Output 1 mixes both inputs; a higher exposure weighs the brighter tap less, so it moves to the dark one.
    expect(results[1]?.[0] ?? NaN).toBeLessThan(results[0]?.[0] ?? NaN);
  });

  it('accumulates history validity as 1/(n+1) blend weights up to the 16 sample history', async () => {
    //config parameter 16.
    const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
    const white = [4, 2, 1, 0.5, 4, 2, 1, 0.5];
    try {
      const validity: number[] = [];
      for (let i = 0; i < 40; i++) {
        const frame = rig.draw(white);
        validity.push((await rig.read(frame.metadata, 1))[0] ?? NaN);
      }
      // A fresh pixel carries one current-frame weight, at most 1/16 (usf:1166).
      expect(validity[0]).toBeGreaterThan(0.03);
      expect(validity[0]).toBeLessThanOrEqual(REJECTED_VALIDITY);
      // Every accepted frame adds one aligned current-frame weight of at most 1/16.
      for (let n = 1; n < validity.length; n++) {
        const step = (validity[n] ?? NaN) - (validity[n - 1] ?? NaN);
        expect(step, `validity ${validity.slice(0, 8)}`).toBeGreaterThanOrEqual(0);
        expect(step).toBeLessThanOrEqual(1 / 16 + 2 / 255);
      }
      for (let n = 1; n < 5; n++)
        expect(validity[n]).toBeGreaterThan((validity[n - 1] ?? 0) + 0.02);
      // The history saturates at full validity: it holds no more than the 16 sample history.
      expect(validity[39]).toBeGreaterThan(0.95);
      expect(validity[39]).toBeLessThanOrEqual(1);
    } finally {
      rig.dispose();
    }
  });

  it('clamps history to the min and max of the five kernel taps, not the full 3x3 neighborhood', async () => {
    //. History = 100 steps to [1, 20], which lies outside
    // the 3x3 neighborhood so MeasureRejection lowers DisableHistoryClamp. Output pixel 0
    // sits left of input pixel 0 so all five kernel taps are 1 (clamping history to 1), while output
    // pixel 1 reaches input pixel 1 = 20 so its five-tap box admits a substantially higher residue.
    const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
    try {
      for (let i = 0; i < 40; i++) rig.draw([100, 100, 100, 1, 100, 100, 100, 1]);
      const frame = rig.draw([1, 1, 1, 1, 20, 20, 20, 1]);
      const pixels = await rig.read(frame.color);
      expect(pixels[0]).toBeLessThan(5);
      // Output pixel 1 reaches input pixel 1, so its box still admits the history and it stays above
      // pixel 0, whose box excludes it.
      expect(pixels[4]).toBeGreaterThan((pixels[0] ?? 0) * 1.5);
    } finally {
      rig.dispose();
    }
  });

  it('preserves static high-contrast edge validity under high exposure without 3x3 pre-blur rejection', async () => {
    // Regression gate for 1x1 raw jittered InputC0 and
    // jittered inputPixel: a static alternating contrast edge
    // under high auto-exposure (e.g. 8.5x in Sponza) must retain full temporal validity instead
    // of suffering false shading rejection from an unjittered 3x3 box pre-blur.
    const rig = temporalUpscalerFeedback(
      device,
      (d) => createShaderModuleImmediate(device, d),
      8,
      8,
    );
    const edge = [
      0.01, 0.01, 0.01, 1, 0.25, 0.25, 0.25, 1, 0.01, 0.01, 0.01, 1, 0.25, 0.25, 0.25, 1, 0.01,
      0.01, 0.01, 1, 0.25, 0.25, 0.25, 1, 0.01, 0.01, 0.01, 1, 0.25, 0.25, 0.25, 1,
    ];
    try {
      let frame = rig.draw(edge, { exposure: 8.5 });
      for (let i = 1; i < 32; i++) frame = rig.draw(edge, { exposure: 8.5 });
      const meta = await rig.read(frame.metadata, 1);
      for (let x = 1; x < 7; x++) {
        expect(meta[x * 4], `validity at x=${x}`).toBeGreaterThan(0.85);
        expect(meta[x * 4 + 1], `lfr at x=${x}`).toBeGreaterThan(0.95);
      }
    } finally {
      rig.dispose();
    }
  });

  it('retains linear HDR and alpha, grows support, and rejects depth, material and secondary changes', async () => {
    const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
    const white = [4, 2, 1, 0.5, 4, 2, 1, 0.5],
      black = [0, 0, 0, 0.5, 0, 0, 0, 0.5];
    try {
      let frame = rig.draw(white);
      for (let i = 1; i < 60; i++) frame = rig.draw(white);
      expect((await rig.read(frame.color)).slice(0, 4)).toEqual([4, 2, 1, 0.5]);
      expect((await rig.read(frame.metadata, 1))[0]).toBeGreaterThan(0.4);
      for (const options of [
        { depth: 3 },
        { reactive: 1 },
        { reactive: 2 },
        { secondary: 1 },
        { motion: 2 },
        { reset: true },
      ]) {
        for (let i = 0; i < 16; i++) rig.draw(white);
        frame = rig.draw(black, options);
        const values = await rig.read(frame.color);
        expect(values.filter((_, i) => i % 4 !== 3).every((v) => v === 0)).toBe(true);
        expect(values[3]).toBe(0.5);
        expect((await rig.read(frame.metadata, 1))[0]).toBeLessThanOrEqual(REJECTED_VALIDITY);
      }
    } finally {
      rig.dispose();
    }
  });

  it('consumes unfilterable R32F secondary reactivity without float32-filterable', async () => {
    const adapter = (await rhi.requestAdapter()).unwrap();
    const device = (await adapter.requestDevice({ requiredFeatures: [] })).unwrap();
    const rig = temporalUpscalerFeedback(
      device,
      (d) => createShaderModuleImmediate(device, d),
      2,
      4,
      'compact',
      execution,
      'r32float',
    );
    const white = [4, 2, 1, 0.5, 4, 2, 1, 0.5],
      black = [0, 0, 0, 0.5, 0, 0, 0, 0.5];
    try {
      let frame = rig.draw(white);
      for (let i = 1; i < 60; i++) frame = rig.draw(white);
      expect((await rig.read(frame.metadata))[0]).toBeGreaterThan(0.4);
      frame = rig.draw(black, { secondary: 1 });
      expect((await rig.read(frame.color)).slice(0, 4)).toEqual([0, 0, 0, 0.5]);
      expect((await rig.read(frame.metadata))[0]).toBeLessThanOrEqual(REJECTED_VALIDITY);
    } finally {
      rig.dispose();
    }
  });

  it('settles a persistent unmarked HDR shading change within one jitter cycle', async () => {
    const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
    try {
      // A display-visible change is rejected by MeasureRejection
      // and replaces the guide at once, so the output settles within one jitter cycle.
      const settle = async (low: number, high: number) => {
        for (let i = 0; i < 60; i++) rig.draw([low, low, low, 1, low, low, low, 1]);
        let frame = rig.draw([high, high, high, 1, high, high, high, 1]);
        for (let i = 1; i < 8; i++) frame = rig.draw([high, high, high, 1, high, high, high, 1]);
        return (await rig.read(frame.color))[0] ?? NaN;
      };
      expect(await settle(1, 2)).toBeGreaterThan(1.98);
      // 100 -> 200 differs by less than the LDR quantization error in the shading space (SMCS), so
      // keeps the history clamp relaxed (usf:1256-1258) and converges at the accumulation rate instead.
      expect(await settle(100, 200)).toBeGreaterThan(180);
    } finally {
      rig.dispose();
    }
  });

  it('reduces bounded stationary oscillation with the moire error and ignores post-opaque changes', async () => {
    const normal = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
    // config parameter=0: the moire error never widens the clamp box.
    const disabled = temporalUpscalerFeedback(device, (d) =>
      createShaderModuleImmediate(device, {
        ...d,
        code: d.code.replace(
          'vec4<f32>(saturate(error * isStatic - modification), 0.0, 0.0, 0.0)',
          'vec4<f32>(0.0)',
        ),
      }),
    );
    const tail: number[] = [],
      control: number[] = [];
    const pixels = (v: number) => [v, v, v, 1, v, v, v, 1];
    try {
      for (let i = 0; i < 96; i++) {
        const input = pixels(i % 2 === 0 ? 0.8 : 1.2);
        const a = normal.draw(input),
          b = disabled.draw(input);
        if (i >= 80) {
          tail.push((await normal.read(a.color))[0] ?? NaN);
          control.push((await disabled.read(b.color))[0] ?? NaN);
        }
      }
      const variance = (a: number[]) => {
        const mean = a.reduce((s, v) => s + v, 0) / a.length;
        return a.reduce((s, v) => s + (v - mean) ** 2, 0) / a.length;
      };
      // Freeze a 25% reduction before observing the implementation result.
      expect(variance(tail)).toBeLessThan(variance(control) * 0.75);
      expect((await normal.read(normal.stages.moireError))[0]).toBeGreaterThan(0);
      // A final color that differs from the opaque scene color (translucency, fog, post) is not
      // flicker: removes that luma from the moire error.
      normal.draw(pixels(0.8), { opaquePixels: pixels(0) });
      for (let i = 1; i < 16; i++)
        normal.draw(pixels(i % 2 === 0 ? 0.8 : 1.2), { opaquePixels: pixels(0) });
      expect((await normal.read(normal.stages.moireError))[0]).toBe(0);
      const changed = normal.draw(pixels(0), { reactive: 1 });
      expect((await normal.read(changed.color)).slice(0, 3)).toEqual([0, 0, 0]);
    } finally {
      normal.dispose();
      disabled.dispose();
    }
  });

  it('keeps a constant input free of moire error and stores its flicker luma as history', async () => {
    const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
    const pixels = (v: number) => [v, v, v, 1, v, v, v, 1];
    try {
      let frame = rig.draw(pixels(1));
      for (let i = 1; i < 24; i++) frame = rig.draw(pixels(1));
      // MeasureFlickeringLuma of a gray 1 is GCS(1) = 1 / (1 + 0.17).
      expect((await rig.read(frame.moire))[0]).toBeCloseTo(1 / 1.17, 2);
      expect((await rig.read(rig.stages.moireError))[0]).toBe(0);
    } finally {
      rig.dispose();
    }
  });

  it('bounds compact-history error against the same GPU algorithm with FP16 analysis and support', async () => {
    const compile = (d: Parameters<typeof createShaderModuleImmediate>[1]) =>
      createShaderModuleImmediate(device, d);
    const compact = temporalUpscalerFeedback(device, compile),
      reference = temporalUpscalerFeedback(device, compile, 2, 4, 'fp16');
    const errors: number[] = [],
      sample = (v: number) => [v, v * 0.75, v * 0.25, 0.5, v, v * 0.75, v * 0.25, 0.5];
    try {
      for (let i = 0; i < 160; i++) {
        const input = sample(i < 128 ? (i % 2 === 0 ? 0.8 : 1.2) : 100);
        const a = compact.draw(input),
          b = reference.draw(input);
        if (i >= 96) {
          const [av, bv] = await Promise.all([compact.read(a.color), reference.read(b.color)]);
          for (let lane = 0; lane < 3; lane++)
            errors.push(
              Math.abs((av[lane] ?? NaN) - (bv[lane] ?? NaN)) / Math.max(1, bv[lane] ?? 1),
            );
          expect(av[3]).toBe(0.5);
          expect(bv[3]).toBe(0.5);
        }
      }
      // Compression may change local rejection, but cannot bias this frozen
      // oscillation/HDR transition sequence by more than 2% on average.
      expect(errors.reduce((s, v) => s + v, 0) / errors.length).toBeLessThan(0.02);
      expect(Math.max(...errors)).toBeLessThan(0.08);
    } finally {
      compact.dispose();
      reference.dispose();
    }
  });

  it('lets the moire error fade after the oscillation stops, including low frame rates', async () => {
    const rig = temporalUpscalerFeedback(device, (d) => createShaderModuleImmediate(device, d));
    const pixels = (v: number) => [v, v, v, 1, v, v, v, 1];
    try {
      for (const hz of [60, 20]) {
        const options = { deltaSeconds: 1 / hz };
        // Uneven plateaus exercise direction changes, rather than a two-level toggle only.
        for (let i = 0; i < 96; i++) rig.draw(pixels([0.8, 0.8, 1.2, 1.0][i % 4] ?? 1), options);
        const oscillating = (await rig.read(rig.stages.moireError))[0] ?? NaN;
        let frame = rig.draw(pixels(4), options);
        for (let i = 1; i < 8; i++) frame = rig.draw(pixels(4), options);
        // A real change converges to the new level within eight frames (the history started near 1.0)
        // at the accumulation rate, slowed by the Karis HdrWeight of the brighter input (usf:1284-1312).
        // Dawn reaches 3.4+, the WebGL2 raster lane 3.39 (fp16 target rounding); the bound keeps over three quarters of the 1 -> 4 step.
        expect((await rig.read(frame.color))[0]).toBeGreaterThan(3.3);
        expect((await rig.read(rig.stages.moireError))[0] ?? NaN).toBeLessThanOrEqual(oscillating);
        // A disoccluded pixel discards the moire history immediately (usf:455-458).
        frame = rig.draw(pixels(0.8), { ...options, reset: true });
        expect((await rig.read(frame.moire))[3]).toBe(0);
      }
    } finally {
      rig.dispose();
    }
  });

  it('pulls moving history with the Engine motion sign and falsifies the opposite sign', async () => {
    const normal = temporalUpscalerFeedback(
      device,
      (d) => createShaderModuleImmediate(device, d),
      8,
      8,
    );
    const wrong = temporalUpscalerFeedback(
      device,
      (d) =>
        createShaderModuleImmediate(device, {
          ...d,
          code: d.code.replaceAll(
            'let previousUv = uv - motionUv;',
            'let previousUv = uv + motionUv;',
          ),
        }),
      8,
      8,
    );
    const pattern = (shift: number) =>
      Array.from({ length: 8 }, (_, i) => {
        const v = (i - shift + 80) % 8 < 3 ? 1 : 0;
        return [v, v, v, 1];
      }).flat();
    try {
      for (let i = 0; i < 48; i++) {
        normal.draw(pattern(0));
        wrong.draw(pattern(0));
      }
      const input = pattern(1);
      const a = await normal.read(normal.draw(input, { motion: 1 / 8 }).color);
      const b = await wrong.read(wrong.draw(input, { motion: 1 / 8 }).color);
      const error = (values: number[]) =>
        values.reduce((sum, v, i) => sum + (i % 4 === 3 ? 0 : Math.abs(v - (input[i] ?? 0))), 0) /
        24;
      expect(error(a)).toBeLessThan(0.01);
      expect(error(b)).toBeGreaterThan(0.02);
    } finally {
      normal.dispose();
      wrong.dispose();
    }
  });
  it('flags moving and animated pixels in the IsMovingMask and leaves a static camera at zero', async () => {
    const rig = temporalUpscalerFeedback(
      device,
      (d) => createShaderModuleImmediate(device, d),
      8,
      8,
    );
    const pixels = Array.from({ length: 8 }, () => [1, 1, 1, 1]).flat();
    try {
      //world term = residual / 2 pixels - 1, saturated.
      const mask = async () => (await rig.read(rig.stages.dilateEdge))[3];
      rig.draw(pixels);
      expect(await mask()).toBe(0);
      rig.draw(pixels, { motion: 1 / 8 });
      expect(await mask()).toBe(0);
      rig.draw(pixels, { motion: 0.5 });
      expect(await mask()).toBe(1);
      rig.draw(pixels, { reactive: 1 });
      expect(await mask()).toBe(1);
    } finally {
      rig.dispose();
    }
  });
  it('covers partial workgroups and the uncached tiny-DRS coverage footprint without losing validity', async () => {
    const rig = temporalUpscalerFeedback(
      device,
      (d) => createShaderModuleImmediate(device, d),
      9,
      31,
    );
    const pixels = Array.from({ length: 9 }, () => [4, 2, 1, 0.5]).flat();
    try {
      let frame = rig.draw(pixels, { coverageReactive: 0 });
      for (let i = 1; i < 60; i++) frame = rig.draw(pixels, { coverageReactive: 0 });
      const color = await rig.read(frame.color);
      for (let i = 0; i < 31; i++) expect(color.slice(i * 4, i * 4 + 4)).toEqual([4, 2, 1, 0.5]);
      const settled = (await rig.read(frame.metadata, 1)).filter((_, i) => i % 4 === 0);
      // The jitter is fixed here, so output pixels far from every input center keep the validity of
      // their first frame: the narrow accepted kernel gives them zero weight.
      // None may be rejected, and pixels at an input center saturate.
      expect(Math.min(...settled), `validity ${settled}`).toBeGreaterThan(0.03);
      expect(Math.max(...settled)).toBeGreaterThan(0.95);
      frame = rig.draw(pixels, { coverageReactive: 2 });
      expect(
        (await rig.read(frame.metadata, 1))
          .filter((_, i) => i % 4 === 0)
          .every((v) => v <= REJECTED_VALIDITY),
      ).toBe(true);
    } finally {
      rig.dispose();
    }
  });
}

const coreDegradationLedger: TemporalUpscalerCiLaneRecord[] = [];

export function getTemporalUpscalerCoreDegradationLedger(): readonly TemporalUpscalerCiLaneRecord[] {
  return coreDegradationLedger;
}

export const TEMPORAL_UPSCALER_EXPECTED_COMPUTE_ENTRY_POINTS: readonly string[] = [
  'temporal_upscaler_clear_prev',
  'temporal_upscaler_dilate',
  'temporal_upscaler_analyze',
  'temporal_upscaler_resurrect_guide',
  'temporal_upscaler_moire_clamp',
  'temporal_upscaler_moire_measure',
  'temporal_upscaler_moire_update',
  'temporal_upscaler_moire_history',
  'temporal_upscaler_clamp',
  'temporal_upscaler_measure',
  'temporal_upscaler_resurrect_measure',
  'temporal_upscaler_reject',
  'temporal_upscaler_spatial',
  'temporal_upscaler_reconstruct',
];

export const TEMPORAL_UPSCALER_EXPECTED_RASTER_ENTRY_POINTS: readonly string[] = [
  'temporal_upscaler_fullscreen',
  'temporal_upscaler_dilate_fragment',
  'temporal_upscaler_analyze_fragment',
  'temporal_upscaler_resurrect_guide_fragment',
  'temporal_upscaler_moire_clamp_fragment',
  'temporal_upscaler_moire_measure_fragment',
  'temporal_upscaler_moire_update_fragment',
  'temporal_upscaler_moire_history_fragment',
  'temporal_upscaler_clamp_fragment',
  'temporal_upscaler_measure_fragment',
  'temporal_upscaler_resurrect_measure_fragment',
  'temporal_upscaler_reject_fragment',
  'temporal_upscaler_spatial_fragment',
  'temporal_upscaler_reconstruct_fragment',
];

export function describeAdapterGpuBackend(adapterInfo: {
  readonly vendor?: string;
  readonly architecture?: string;
  readonly device?: string;
  readonly description?: string;
}): string {
  const parts = [
    adapterInfo.vendor,
    adapterInfo.architecture,
    adapterInfo.device,
    adapterInfo.description,
  ]
    .map((part) => (part ?? '').trim())
    .filter((part) => part.length > 0);
  const unique = [...new Set(parts)];
  return unique.length > 0 ? `webgpu:${unique.join('/')}` : 'webgpu:unknown-adapter';
}

// PR checks build the head selected by ci.yml. GITHUB_SHA may name GitHub's
// synthetic merge instead of the checkout that produced these shaders.
export function resolveTemporalUpscalerProductSha(): string {
  return process.env.EXPECTED_PRODUCT_SHA || process.env.GITHUB_SHA || 'local-untracked-sha';
}

export function resolveCiJobName(coreProfile: boolean): string {
  const ciJob = process.env.GITHUB_JOB?.trim();
  if (ciJob && ciJob.length > 0) {
    return coreProfile ? `${ciJob}:core` : ciJob;
  }
  return coreProfile ? 'local-vitest-dawn:core' : 'local-vitest-dawn:full';
}

export function buildObservedTemporalUpscalerCiLaneRecord(params: {
  readonly id: string;
  readonly executionChannel: 'compute' | 'raster';
  readonly required: boolean;
  readonly expectedFrames: number;
  readonly expectedDrawSubmissions: number;
  readonly expectedReadbacks: number;
  readonly expectedEntryPoints: readonly string[];
  readonly gpuBackend: string;
  readonly coreProfile: boolean;
  readonly rigs: readonly TemporalUpscalerFeedbackTelemetry[];
  readonly reason: string;
}): TemporalUpscalerCiLaneRecord {
  const completedFrames = params.rigs.reduce((sum, r) => sum + r.completedFrames, 0);
  const drawSubmissions = params.rigs.reduce((sum, r) => sum + r.drawSubmissions, 0);
  const readbackSubmissions = params.rigs.reduce((sum, r) => sum + r.readbackSubmissions, 0);
  const completedReadbacks = params.rigs.reduce((sum, r) => sum + r.completedReadbacks, 0);
  const observedEntries = [...new Set(params.rigs.flatMap((r) => r.observedEntryPoints))];
  const bindingSummary = params.rigs
    .map((r, idx) => `rig${idx}[${r.inputWidth}->${r.outputWidth}:${r.bindingSummary}]`)
    .join(';');
  return {
    id: params.id,
    execution: params.executionChannel,
    executionChannel: params.executionChannel,
    required: params.required,
    status: completedFrames > 0 && drawSubmissions > 0 ? 'executed' : 'fallback',
    antialiasMode: 'temporal-upscaler',
    expectedFrames: params.expectedFrames,
    completedFrames,
    gpuSubmissions: drawSubmissions,
    expectedDrawSubmissions: params.expectedDrawSubmissions,
    drawSubmissions,
    readbackSubmissions,
    expectedReadbacks: params.expectedReadbacks,
    completedReadbacks,
    jobName: resolveCiJobName(params.coreProfile),
    commitSha: resolveTemporalUpscalerProductSha(),
    deviceBackend: params.gpuBackend,
    gpuBackend: params.gpuBackend,
    expectedEntryPoints: params.expectedEntryPoints,
    shaderEntryPoints: observedEntries,
    bindingSummary,
    requireStructuredMetadata: true,
    reason: params.reason,
  };
}

export function registerTemporalUpscalerCoreDegradationCases(
  backend: Pick<typeof webgpu, 'rhi' | 'createShaderModuleImmediate' | 'disposeDevice'> = webgpu,
  execution: 'compute' | 'raster' = 'compute',
  coreProfile = false,
) {
  const { rhi, createShaderModuleImmediate } = backend;
  let device: RhiDevice;
  let gpuBackend = 'webgpu:uninitialized';
  beforeAll(async () => {
    const adapter = (await rhi.requestAdapter()).unwrap();
    gpuBackend = describeAdapterGpuBackend(adapter.info);
    device = (await adapter.requestDevice()).unwrap();
  });
  afterAll(() => {
    if (device !== undefined) backend.disposeDevice(device);
  });
  const temporalUpscalerFeedback = (...args: Parameters<typeof createFeedback>) =>
    createFeedback(args[0], args[1], args[2], args[3], args[4], execution, args[6], args[7]);
  const expectedEntryPoints =
    execution === 'compute'
      ? TEMPORAL_UPSCALER_EXPECTED_COMPUTE_ENTRY_POINTS
      : TEMPORAL_UPSCALER_EXPECTED_RASTER_ENTRY_POINTS;

  it(`[core-${execution}] detects motion velocity sign degradation and preserves true moving edge`, async () => {
    const normal = temporalUpscalerFeedback(
      device,
      (d) => createShaderModuleImmediate(device, d),
      8,
      8,
    );
    const wrong = temporalUpscalerFeedback(
      device,
      (d) =>
        createShaderModuleImmediate(device, {
          ...d,
          code: d.code.replaceAll(
            'let previousUv = uv - motionUv;',
            'let previousUv = uv + motionUv;',
          ),
        }),
      8,
      8,
    );
    const pattern = (shift: number) =>
      Array.from({ length: 8 }, (_, i) => {
        const v = (i - shift + 80) % 8 < 3 ? 1 : 0;
        return [v, v, v, 1];
      }).flat();
    try {
      for (let i = 0; i < 24; i++) {
        normal.draw(pattern(0));
        wrong.draw(pattern(0));
      }
      const input = pattern(1);
      const a = await normal.read(normal.draw(input, { motion: 1 / 8 }).color);
      const b = await wrong.read(wrong.draw(input, { motion: 1 / 8 }).color);
      const error = (values: number[]) =>
        values.reduce((sum, v, i) => sum + (i % 4 === 3 ? 0 : Math.abs(v - (input[i] ?? 0))), 0) /
        24;
      expect(error(a)).toBeLessThan(0.01);
      expect(error(b)).toBeGreaterThan(0.02);
      coreDegradationLedger.push(
        buildObservedTemporalUpscalerCiLaneRecord({
          id: `temporal-upscaler-core-motion-sign-${execution}`,
          executionChannel: execution,
          required: true,
          expectedFrames: 50,
          expectedDrawSubmissions: 50,
          expectedReadbacks: 2,
          expectedEntryPoints,
          gpuBackend,
          coreProfile,
          rigs: [normal.telemetry(), wrong.telemetry()],
          reason: `Observed ${execution} motion-sign & degradation falsifier (25 normal + 25 sign-flipped frames, coreProfile=${coreProfile})`,
        }),
      );
    } finally {
      normal.dispose();
      wrong.dispose();
    }
  });

  it(`[core-${execution}] clamps disoccluded history and bounds pixel-animation reactivity without losing stability`, async () => {
    const rig = temporalUpscalerFeedback(
      device,
      (d) => createShaderModuleImmediate(device, d),
      8,
      16,
    );
    const bright = Array.from({ length: 8 }, () => [3, 3, 3, 1]).flat();
    const dark = Array.from({ length: 8 }, () => [0.05, 0.05, 0.05, 1]).flat();
    try {
      for (let i = 0; i < 16; i++) rig.draw(bright);
      // Sudden shading/disocclusion step to dark must reject stale bright radiance
      const stepFrame = rig.draw(dark, { reactive: 0.85 });
      const stepColor = await rig.read(stepFrame.color);
      const meanR = stepColor.filter((_, idx) => idx % 4 === 0).reduce((a, b) => a + b, 0) / 16;
      expect(meanR).toBeLessThan(0.15);
      // Pixel animation (0.85 < 1.0) still retains bounded anti-aliasing validity (> 1/16 single-frame weight)
      let animFrame = stepFrame;
      for (let i = 0; i < 6; i++) animFrame = rig.draw(dark, { reactive: 0.85 });
      const animValidity = (await rig.read(animFrame.metadata, 1)).filter(
        (_, idx) => idx % 4 === 0,
      );
      expect(Math.max(...animValidity)).toBeGreaterThan(0.12);
      expect(Math.max(...animValidity)).toBeLessThan(0.45);
      coreDegradationLedger.push(
        buildObservedTemporalUpscalerCiLaneRecord({
          id: `temporal-upscaler-core-disocclusion-pixel-anim-${execution}`,
          executionChannel: execution,
          required: true,
          expectedFrames: 23,
          expectedDrawSubmissions: 23,
          expectedReadbacks: 2,
          expectedEntryPoints,
          gpuBackend,
          coreProfile,
          rigs: [rig.telemetry()],
          reason: `Observed ${execution} 50%-scale disocclusion & pixel-animation clamp witness`,
        }),
      );
    } finally {
      rig.dispose();
    }
  });
}
