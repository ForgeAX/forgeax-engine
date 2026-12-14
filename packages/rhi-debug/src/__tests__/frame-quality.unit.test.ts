import { describe, expect, it } from 'vitest';
import {
  analyzeConvergence,
  analyzeSparseRcStats,
  analyzeTemporalStability,
  detectSpatialCheckerboard,
  type RgbaFrameView,
} from '../frame-quality';
import { decodeToRgba8 } from '../texel-decode';
import { computeTexture3dTotalBytes } from '../texel-layout';

function makeFrame(
  width: number,
  height: number,
  fill: (x: number, y: number) => readonly [number, number, number],
): RgbaFrameView {
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = fill(x, y);
      const i = (y * width + x) * 4;
      pixels[i] = r;
      pixels[i + 1] = g;
      pixels[i + 2] = b;
      pixels[i + 3] = 255;
    }
  }
  return { width, height, pixels };
}

describe('frame-quality', () => {
  it('detectSpatialCheckerboard flags 2x2 Nyquist stipple while ignoring smooth gradients', () => {
    const smooth = makeFrame(32, 32, (x, y) => [x * 4, y * 4, (x + y) * 2]);
    const smoothReport = detectSpatialCheckerboard(smooth);
    expect(smoothReport.flaggedBlockCount).toBe(0);
    expect(smoothReport.maxNyquistEnergy).toBeLessThan(0.5);

    const stippled = makeFrame(32, 32, (x, y) => {
      if (x >= 16 && x < 24 && y >= 8 && y < 16) {
        const v = (x + y) % 2 === 0 ? 180 : 120;
        return [v, v, v];
      }
      return [100, 100, 100];
    });
    const stippledReport = detectSpatialCheckerboard(stippled);
    expect(stippledReport.flaggedBlockCount).toBe(1);
    expect(stippledReport.worstBlockPx).toEqual([16, 8]);
    expect(stippledReport.maxNyquistEnergy).toBeGreaterThan(20);
  });

  it('analyzeTemporalStability isolates a single flickering 8x8 macro-block', () => {
    const frames: RgbaFrameView[] = [];
    for (let f = 0; f < 8; f++) {
      const spike = f % 2 === 0 ? 80 : 120;
      frames.push(
        makeFrame(32, 32, (x, y) => {
          if (x >= 8 && x < 16 && y >= 16 && y < 24) {
            return [spike, spike, spike];
          }
          return [64, 64, 64];
        }),
      );
    }
    const report = analyzeTemporalStability(frames);
    expect(report.frameCount).toBe(8);
    expect(report.macro8.worstBlockPx).toEqual([8, 16]);
    expect(report.macro8.maxSpan).toBeCloseTo(40, 1);
    expect(report.macro8.maxSingleFrameJump).toBeCloseTo(40, 1);
    expect(report.macro8.maxStd).toBeCloseTo(20, 1);
    expect(report.macro8.worstBlockSeries).toEqual([80, 120, 80, 120, 80, 120, 80, 120]);
  });

  it('analyzeConvergence measures monotonic error decay against the settled reference', () => {
    const levels = [200, 150, 120, 105, 100];
    const frames = levels.map((v) => makeFrame(16, 16, () => [v, v, v]));
    const refFrame = frames[4];
    expect(refFrame).toBeDefined();
    if (!refFrame) {
      throw new Error('missing reference frame');
    }
    const report = analyzeConvergence(
      frames.slice(0, 4).map((frame, frameIndex) => ({ frameIndex, frame })),
      { frameIndex: 4, frame: refFrame },
    );
    expect(report.referenceFrameIndex).toBe(4);
    expect(report.referenceMeanLuma).toBeCloseTo(100, 1);
    expect(report.samples.map((s) => Math.round(s.madVsRef))).toEqual([100, 50, 20, 5]);
  });

  it('analyzeSparseRcStats validates pool utilization, conservation, churn, and overflow', () => {
    const report = analyzeSparseRcStats([
      {
        frameIndex: 0,
        maxProbes: 8192,
        activeProbes: 2048,
        freeProbes: 6144,
        allocatedThisFrame: 2048,
        freedThisFrame: 0,
        tracedThisFrame: 100,
        overflowCount: 0,
      },
      {
        frameIndex: 1,
        maxProbes: 8192,
        activeProbes: 4096,
        freeProbes: 4096,
        allocatedThisFrame: 2100,
        freedThisFrame: 52,
        tracedThisFrame: 100,
        overflowCount: 0,
      },
      {
        frameIndex: 2,
        maxProbes: 8192,
        activeProbes: 8192,
        freeProbes: 0,
        allocatedThisFrame: 4096,
        freedThisFrame: 0,
        tracedThisFrame: 100,
        overflowCount: 12,
      },
    ]);
    expect(report.frameCount).toBe(3);
    expect(report.maxProbes).toBe(8192);
    expect(report.peakActiveProbes).toBe(8192);
    expect(report.peakUtilization).toBeCloseTo(1.0, 4);
    expect(report.conservationViolations).toBe(0);
    expect(report.totalOverflows).toBe(12);
    expect(report.overflowFrameCount).toBe(1);
    expect(report.maxTracedPerFrame).toBe(100);
  });

  it('decodeToRgba8 renders r32uint sentinels and large pool IDs distinctly', () => {
    const u32 = new Uint32Array([0xffff_ffff, 0xffff_fffe, 42, 4096]);
    const rgba = decodeToRgba8(new Uint8Array(u32.buffer), 'r32uint', 4, 1);
    expect(rgba).not.toBeNull();
    if (!rgba) return;
    // 0xFFFFFFFF -> dark charcoal, not clipped white
    expect([rgba[0], rgba[1], rgba[2], rgba[3]]).toEqual([24, 24, 30, 255]);
    // 0xFFFFFFFE -> bright amber
    expect([rgba[4], rgba[5], rgba[6], rgba[7]]).toEqual([245, 200, 40, 255]);
    // Small ID 42 -> grayscale 42
    expect([rgba[8], rgba[9], rgba[10], rgba[11]]).toEqual([42, 42, 42, 255]);
    // Large pool ID 4096 -> hashed RGB (not saturated white 255,255,255)
    expect(rgba[12] === 255 && rgba[13] === 255 && rgba[14] === 255).toBe(false);
    expect(rgba[15]).toBe(255);
  });

  it('computeTexture3dTotalBytes estimates 3D textures across all mip levels', () => {
    // 48x48x48 r32uint (4 B/texel), 1 mip => 442,368 B
    expect(computeTexture3dTotalBytes('r32uint', 48, 48, 48, 1)).toBe(48 * 48 * 48 * 4);
    // 8x8x8 r8unorm (1 B/texel), 2 mips => 512 + 64 = 576 B
    expect(computeTexture3dTotalBytes('r8unorm', 8, 8, 8, 2)).toBe(576);
  });
});
