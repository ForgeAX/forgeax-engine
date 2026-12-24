import { describe, expect, it } from 'vitest';
import type { ColorImage } from '../tools/image-metrics';
import { compareImages, MODEL_COMPARE_REPORT } from '../tools/visual-compare';
import { subject } from './visual-fixture';

const EYE = [0.58, 0.38, 0.06] as const;

describe('model.compare objective image comparison', () => {
  const ref = { image: subject(160, { eye: EYE }) };

  it('measures high silhouette IoU, high SSIM, and low deltaE for an identical subject at another resolution without verdict fields', () => {
    const { report, sheet, heatmap } = compareImages(ref, { image: subject(240, { eye: EYE }) });
    expect(report.schema).toBe(MODEL_COMPARE_REPORT);
    expect(report).not.toHaveProperty('pass');
    expect(report).not.toHaveProperty('verdict');
    expect(report).not.toHaveProperty('fidelity');
    expect(report).not.toHaveProperty('weights');
    expect(report.silhouetteIoU).toBeGreaterThan(0.97);
    expect(report.ssim).toBeGreaterThan(0.9);
    expect(report.deltaE?.mean).toBeLessThan(3);
    expect(sheet.length).toBeGreaterThan(100);
    expect(heatmap.length).toBeGreaterThan(100);
  });

  it('absorbs framing differences through bbox alignment while reporting scaleDelta', () => {
    const framed = subject(160, {
      eye: [0.5 + (EYE[0] - 0.5) * 0.6, 0.5 + (EYE[1] - 0.5) * 0.6, EYE[2] * 0.6],
      body: [0.5, 0.5, 0.18, 0.21],
    });
    const { report } = compareImages(ref, { image: framed });
    expect(report.silhouetteIoU).toBeGreaterThan(0.95);
    expect(report.scaleDelta).toBeGreaterThan(0.3);
  });

  it('reports lower silhouetteIoU for a different silhouette', () => {
    const { report } = compareImages(ref, {
      image: subject(160, { eye: EYE, body: [0.5, 0.5, 0.42, 0.18] }),
    });
    expect(report.silhouetteIoU).toBeLessThan(0.85);
    expect((report.onlyReference ?? 0) + (report.onlyRender ?? 0)).toBeGreaterThan(0);
  });

  it('reports elevated CIEDE2000 deltaE for a wrongly colored render with matching silhouette', () => {
    const { report } = compareImages(ref, {
      image: subject(160, { eye: EYE, rgb: [0.2, 0.3, 0.85] }),
    });
    expect(report.silhouetteIoU).toBeGreaterThan(0.97);
    expect(report.deltaE?.mean as number).toBeGreaterThan(10);
  });

  it('reports unreliable mask facts and empty sheets for a blank or full-frame render', () => {
    const blank: ColorImage = {
      width: 64,
      height: 64,
      rgb: new Float32Array(64 * 64 * 3).fill(0.85),
    };
    const { report, sheet } = compareImages(ref, { image: blank });
    expect(report.masks.render.reliable).toBe(false);
    expect(report.silhouetteIoU).toBeUndefined();
    expect(sheet.length).toBe(0);

    const solid: ColorImage = {
      width: 64,
      height: 64,
      rgb: new Float32Array(64 * 64 * 3).fill(0.2),
    };
    const noisy = { ...solid, rgb: solid.rgb.map((v, i) => (i % 7 === 0 ? 0.9 : v)) };
    const full = compareImages({ image: noisy }, ref);
    expect(full.report.masks.reference.reliable).toBe(false);
    expect(full.sheet.length).toBe(0);
  });

  it('is deterministic and keeps JSON reports bounded', () => {
    const a = compareImages(ref, { image: subject(200, { eye: EYE }) }, { size: 256 });
    const b = compareImages(ref, { image: subject(200, { eye: EYE }) }, { size: 256 });
    expect(JSON.stringify(a.report)).toBe(JSON.stringify(b.report));
    expect(JSON.stringify(a.report).length).toBeLessThan(4000);
  });

  it('uses the alpha channel as the mask when the image has transparency', () => {
    const image = subject(160, { eye: EYE });
    const alpha = new Uint8Array(160 * 160);
    for (let i = 0; i < alpha.length; i++) {
      alpha[i] =
        image.rgb[i * 3] === Math.fround(0.85) && image.rgb[i * 3 + 1] === Math.fround(0.85)
          ? 0
          : 255;
    }
    const { report } = compareImages({ image, alpha }, ref);
    expect(report.masks.reference.source).toBe('alpha');
    expect(report.masks.render.source).toBe('color-key');
    expect(report.silhouetteIoU).toBeGreaterThan(0.97);
  });

  it('measures small non-empty badges on large canvases without empirical coverage rejection and avoids throwing when thin lines vanish on resampling (R3B1-03)', () => {
    const mkRgba = (
      w: number,
      h: number,
      boxes: readonly (readonly [number, number, number, number])[],
      transparent = true,
      bg = 0,
    ) => {
      const rgb = new Float32Array(w * h * 3);
      const alpha = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const on = boxes.some(([u, v, bw, bh]) => x >= u && y >= v && x < u + bw && y < v + bh);
          const idx = y * w + x;
          if (on) {
            rgb[idx * 3] = 214 / 255;
            rgb[idx * 3 + 1] = 153 / 255;
            rgb[idx * 3 + 2] = 83 / 255;
            alpha[idx] = 255;
          } else {
            rgb[idx * 3] = bg / 255;
            rgb[idx * 3 + 1] = bg / 255;
            rgb[idx * 3 + 2] = bg / 255;
            alpha[idx] = transparent ? 0 : 255;
          }
        }
      }
      return { image: { width: w, height: h, rgb }, alpha };
    };

    const badge512 = mkRgba(512, 512, [[52, 52, 16, 16]], true, 0);
    const badgeRes = compareImages(badge512, badge512);
    expect(badgeRes.report.masks.reference.pixels).toBe(256);
    expect(badgeRes.report.masks.reference.reliable).toBe(true);
    expect(badgeRes.report.masks.reference.reason).toBeUndefined();
    expect(badgeRes.report.silhouetteIoU).toBe(1);
    expect(badgeRes.sheet.length).toBeGreaterThan(100);

    const thin = mkRgba(512, 128, [[16, 47, 456, 1]], true, 0);
    const thinRes = compareImages(thin, thin);
    expect(thinRes.report.masks.reference.pixels).toBe(456);
    expect(thinRes.report.masks.reference.reliable).toBe(true);
    expect(thinRes.report.aligned?.unionPixels).toBe(0);
    expect(thinRes.report.unmeasuredReason).toBe('aligned-foreground-empty');
    expect(thinRes.report.silhouetteIoU).toBeUndefined();
  });

  it('preserves detached parts on opaque color-keyed backgrounds and prevents hidden transparent RGB from bleeding into foreground metrics (R3B1-04)', () => {
    const mk = (
      w: number,
      h: number,
      boxes: readonly (readonly [number, number, number, number])[],
      transparent: boolean,
      bg: number,
      fg: readonly [number, number, number] = [214, 153, 83],
    ) => {
      const rgb = new Float32Array(w * h * 3);
      const alpha = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const on = boxes.some(([u, v, bw, bh]) => x >= u && y >= v && x < u + bw && y < v + bh);
          const idx = y * w + x;
          if (on) {
            rgb[idx * 3] = fg[0] / 255;
            rgb[idx * 3 + 1] = fg[1] / 255;
            rgb[idx * 3 + 2] = fg[2] / 255;
            alpha[idx] = 255;
          } else {
            rgb[idx * 3] = bg / 255;
            rgb[idx * 3 + 1] = bg / 255;
            rgb[idx * 3 + 2] = bg / 255;
            alpha[idx] = transparent ? 0 : 255;
          }
        }
      }
      return transparent
        ? { image: { width: w, height: h, rgb }, alpha }
        : { image: { width: w, height: h, rgb } };
    };

    const two = mk(
      176,
      120,
      [
        [24, 24, 72, 72],
        [120, 40, 32, 32],
      ],
      false,
      0,
    );
    const one = mk(176, 120, [[24, 24, 72, 72]], false, 0);
    const partsRes = compareImages(two, one);
    expect(partsRes.report.masks.reference.pixels).toBe(6208);
    expect(partsRes.report.masks.render.pixels).toBe(5184);
    expect(partsRes.report.silhouetteIoU).toBeLessThan(0.9);

    const pinBlack = mk(256, 128, [[16, 64, 208, 2]], true, 0);
    const pinWhite = mk(256, 128, [[16, 64, 208, 2]], true, 255);
    const invisibleRes = compareImages(pinBlack, pinWhite);
    expect(invisibleRes.report.deltaE?.mean).toBeCloseTo(0, 6);
    expect(invisibleRes.report.ssim).toBeCloseTo(1, 6);

    // Positive control: changing visible foreground color still reports high deltaE.
    const pinBlue = mk(256, 128, [[16, 64, 208, 2]], true, 0, [50, 80, 220]);
    const visibleRes = compareImages(pinBlack, pinBlue);
    expect(visibleRes.report.deltaE?.mean ?? 0).toBeGreaterThan(20);
  });

  it('measures high-coverage (>90%) foregrounds on uniform color-key borders without fills-frame blocking (R3-05)', () => {
    const mkBorder = (r: number) => {
      const rgb = new Float32Array(128 * 128 * 3);
      for (let y = 0; y < 128; y++) {
        for (let x = 0; x < 128; x++) {
          const on = x >= 2 && x < 126 && y >= 2 && y < 126;
          const idx = (y * 128 + x) * 3;
          if (on) {
            rgb[idx] = r / 255;
            rgb[idx + 1] = 92 / 255;
            rgb[idx + 2] = 48 / 255;
          }
        }
      }
      return { image: { width: 128, height: 128, rgb } };
    };
    const res = compareImages(mkBorder(232), mkBorder(23));
    expect(res.report.masks.reference.pixels).toBe(15376);
    expect(res.report.masks.reference.coverage).toBeGreaterThan(0.9);
    expect(res.report.masks.reference.borderUniformity).toBe(1);
    expect(res.report.masks.reference.reliable).toBe(true);
    expect(res.report.silhouetteIoU).toBe(1);
    expect(res.report.deltaE?.mean ?? 0).toBeGreaterThan(50);
    expect(res.sheet.length).toBeGreaterThan(100);
    expect(res.heatmap.length).toBeGreaterThan(100);
  });
});
