import { encodePng } from '@forgeax/engine-image/png';
import { maskIoU } from '../drawing-check';
import {
  type ColorImage,
  heatmapPng,
  imageDeltaE,
  luma,
  type PixelMask,
  readPng,
  ssim,
} from './image-metrics';
import { environmentOf, type ToolEnvironment } from './report';
import { type Aligned, alignToGrid, type Foreground, foregroundMask, sobel } from './visual-mask';

/** Version tag of the objective `model.compare` report. */
export const MODEL_COMPARE_REPORT = 'forgeax.model.compare/2';

export interface CompareOptions {
  /** Aligned grid edge in pixels (default 192, 64..512, multiple of 32). */
  readonly size?: number;
}

export interface CompareResult {
  readonly report: ModelCompareReport;
  /** The four-panel sheet (reference, render, delta E, edge difference) as PNG bytes. */
  readonly sheet: Uint8Array;
  readonly heatmap: Uint8Array;
}

export interface MaskFacts {
  readonly source: Foreground['source'];
  readonly pixels: number;
  readonly total: number;
  readonly coverage: number;
  readonly borderUniformity?: number;
  readonly reliable: boolean;
  readonly reason?: Foreground['reason'];
  readonly bbox?: Foreground['bbox'];
}

export interface AlignedMaskFacts {
  readonly referencePixels: number;
  readonly renderPixels: number;
  readonly unionPixels: number;
}

export interface ModelCompareReport {
  readonly schema: typeof MODEL_COMPARE_REPORT;
  readonly environment: ToolEnvironment;
  readonly size: number;
  readonly masks: {
    readonly reference: MaskFacts;
    readonly render: MaskFacts;
  };
  /** Foreground sample counts after resampling onto the `size x size` aligned grid. */
  readonly aligned?: AlignedMaskFacts;
  /** Present when aligned pixel comparison could not run (e.g. a 1 px feature vanished during resampling). */
  readonly unmeasuredReason?: 'aligned-foreground-empty';
  readonly silhouetteIoU?: number;
  readonly onlyReference?: number;
  readonly onlyRender?: number;
  readonly scaleDelta?: number;
  readonly referenceShare?: number;
  readonly renderShare?: number;
  readonly ssim?: number;
  readonly deltaE?: { readonly mean: number; readonly p95: number };
  readonly artifacts?: readonly string[];
}

const maskFacts = (f: Foreground): MaskFacts => ({
  source: f.source,
  pixels: f.pixels,
  total: f.total,
  coverage: f.coverage,
  ...(f.borderUniformity === undefined ? {} : { borderUniformity: f.borderUniformity }),
  reliable: f.reliable,
  ...(f.reason === undefined ? {} : { reason: f.reason }),
  ...(f.bbox === undefined ? {} : { bbox: f.bbox }),
});

export function checkCompareOptions(options: CompareOptions): string | undefined {
  const { size } = options;
  if (
    size !== undefined &&
    !(Number.isInteger(size) && size >= 64 && size <= 512 && size % 32 === 0)
  ) {
    return 'size is a multiple of 32 in 64..512';
  }
  return undefined;
}

function frameShare(f: Foreground, image: ColorImage): number {
  const b = f.bbox as NonNullable<Foreground['bbox']>;
  return ((b.x1 - b.x0) * (b.y1 - b.y0)) / (image.width * image.height);
}

function edgeBits(a: Aligned, size: number): Uint8Array {
  const { magnitude } = sobel(luma(a.image), size, size);
  const inside: number[] = [];
  for (let i = 0; i < magnitude.length; i++) {
    if (a.mask[i] !== 0) inside.push(magnitude[i] as number);
  }
  inside.sort((p, q) => p - q);
  const cut = Math.max(0.02, (inside[Math.floor(0.8 * (inside.length - 1))] ?? 0) * 0.5);
  const bits = new Uint8Array(size * size);
  for (let i = 0; i < bits.length; i++) bits[i] = (magnitude[i] as number) > cut ? 1 : 0;
  return bits;
}

function rgbaOf(image: ColorImage, mask: PixelMask | undefined): Uint8Array {
  const out = new Uint8Array(image.width * image.height * 4);
  for (let i = 0; i < image.width * image.height; i++) {
    const on = mask === undefined || mask[i] !== 0;
    for (let c = 0; c < 3; c++) {
      out[i * 4 + c] = on ? Math.round((image.rgb[i * 3 + c] as number) * 255) : 24;
    }
    out[i * 4 + 3] = 255;
  }
  return out;
}

function sheetOf(
  size: number,
  ref: Aligned,
  test: Aligned,
  heat: Uint8Array,
  edgeDiff: { readonly reference: Uint8Array; readonly test: Uint8Array },
): Uint8Array {
  const panels: Uint8Array[] = [
    rgbaOf(ref.image, ref.mask),
    rgbaOf(test.image, test.mask),
    heat,
    (() => {
      const out = new Uint8Array(size * size * 4);
      for (let i = 0; i < size * size; i++) {
        const a = edgeDiff.reference[i] !== 0;
        const b = edgeDiff.test[i] !== 0;
        const rgb =
          a && b ? [235, 235, 235] : a ? [230, 60, 60] : b ? [60, 200, 230] : [24, 24, 28];
        out.set([...rgb, 255], i * 4);
      }
      return out;
    })(),
  ];
  const sheet = new Uint8Array(size * 4 * size * 4);
  panels.forEach((p, k) => {
    for (let y = 0; y < size; y++) {
      sheet.set(p.subarray(y * size * 4, (y + 1) * size * 4), (y * size * 4 + k * size) * 4);
    }
  });
  return encodePng(size * 4, size, sheet);
}

function decodeHeat(png: Uint8Array, size: number): Uint8Array {
  const { image } = readPng(png);
  return rgbaOf(image, undefined).subarray(0, size * size * 4);
}

/**
 * Align two PNG-decoded images onto a common subject-bbox grid and measure objective
 * visual differences (silhouette IoU, frame share delta, SSIM, CIEDE2000 heatmap, and
 * 4-panel comparison sheet) without imposing weighted pass/fail verdicts.
 */
export function compareImages(
  reference: { readonly image: ColorImage; readonly alpha?: Uint8Array },
  render: { readonly image: ColorImage; readonly alpha?: Uint8Array },
  options: CompareOptions = {},
): CompareResult {
  const size = options.size ?? 192;
  const fgR = foregroundMask(reference.image, reference.alpha);
  const fgT = foregroundMask(render.image, render.alpha);
  const masks = { reference: maskFacts(fgR), render: maskFacts(fgT) };
  const empty = new Uint8Array(0);
  if (!fgR.reliable || !fgT.reliable) {
    return {
      report: {
        schema: MODEL_COMPARE_REPORT,
        environment: environmentOf(),
        size,
        masks,
      },
      sheet: empty,
      heatmap: empty,
    };
  }
  const a = alignToGrid(reference.image, fgR.mask, fgR.bbox as never, size);
  const b = alignToGrid(render.image, fgT.mask, fgT.bbox as never, size);
  const referenceShare = frameShare(fgR, reference.image);
  const renderShare = frameShare(fgT, render.image);
  const scaleDelta = Math.abs(referenceShare - renderShare) / Math.max(referenceShare, renderShare);
  const union = new Uint8Array(size * size);
  let referencePixels = 0;
  let renderPixels = 0;
  let unionPixels = 0;
  for (let i = 0; i < union.length; i++) {
    const onR = a.mask[i] !== 0;
    const onT = b.mask[i] !== 0;
    if (onR) referencePixels++;
    if (onT) renderPixels++;
    if (onR || onT) {
      union[i] = 1;
      unionPixels++;
    }
  }
  const aligned: AlignedMaskFacts = { referencePixels, renderPixels, unionPixels };
  if (unionPixels === 0) {
    return {
      report: {
        schema: MODEL_COMPARE_REPORT,
        environment: environmentOf(),
        size,
        masks,
        aligned,
        unmeasuredReason: 'aligned-foreground-empty',
        scaleDelta,
        referenceShare,
        renderShare,
      },
      sheet: empty,
      heatmap: empty,
    };
  }
  const iouResult = maskIoU(a.mask, b.mask);
  const silhouetteIoU = iouResult.ok ? iouResult.value.iou : 0;
  const onlyReference = iouResult.ok ? iouResult.value.onlyA : 0;
  const onlyRender = iouResult.ok ? iouResult.value.onlyB : 0;
  const ssimMean = ssim(a.image, b.image, union).mean;
  const de = imageDeltaE(a.image, b.image, union);
  const heatmap = heatmapPng(de.map, size, size, 20, union);
  const edgeDiff = { reference: edgeBits(a, size), test: edgeBits(b, size) };
  return {
    report: {
      schema: MODEL_COMPARE_REPORT,
      environment: environmentOf(),
      size,
      masks,
      aligned,
      silhouetteIoU,
      onlyReference,
      onlyRender,
      scaleDelta,
      referenceShare,
      renderShare,
      ssim: ssimMean,
      deltaE: { mean: de.mean, p95: de.p95 },
    },
    sheet: sheetOf(size, a, b, decodeHeat(heatmap, size), edgeDiff),
    heatmap,
  };
}
