import assert from 'node:assert/strict';
import { cameras, primarySun } from '../assets/shared/scene-defaults.ts';

// Fractional bounds [left, top, right, bottom] in display coordinates.
export const regions = {
  sky: [0.08, 0.06, 0.55, 0.38],
  ridge: [0.15, 0.65, 0.55, 0.92],
  canopy: [0.32, 0.15, 0.68, 0.52],
  // Measure Bloom spill on dark walls, mullions and shaded foliage below the sun disc.
  shaftBand: [0.05, 0.25, 0.95, 0.68],
  wallEdge: [0.04, 0.24, 0.36, 0.68],
  wallEdgeLeft: [0.02, 0.24, 0.12, 0.72],
  wallEdgeRight: [0.89, 0.24, 0.98, 0.72],
  upper: [0.12, 0.06, 0.88, 0.56],
  // Right-hand mullion shadows outside the override bloom core.
  floor: [0.64, 0.82, 0.88, 0.96],
};

function luminance(bytes, i) {
  return 0.2126 * bytes[i] + 0.7152 * bytes[i + 1] + 0.0722 * bytes[i + 2];
}

function visit({ width, height, bytes }, [left, top, right, bottom], fn) {
  assert.equal(bytes.length, width * height * 4);
  const x1 = Math.floor(right * width), y1 = Math.floor(bottom * height);
  let count = 0;
  for (let y = Math.floor(top * height); y < y1; y++) {
    for (let x = Math.floor(left * width); x < x1; x++) {
      fn(4 * (y * width + x), x, y, count++);
    }
  }
  assert.ok(count > 0);
  return count;
}

export function difference(a, b, roi, signed = false) {
  assert.equal(a.width, b.width);
  assert.equal(a.height, b.height);
  let sum = 0;
  const count = visit(a, roi, i => {
    const delta = luminance(a.bytes, i) - luminance(b.bytes, i);
    sum += signed ? delta : Math.abs(delta);
  });
  return sum / count;
}

export function occlusionMetrics(on, off, neutral) {
  // Project the authored A1 sun onto the unjittered camera plane.
  const { position, target, fovDeg } = cameras.A1;
  const pitch = Math.atan2(target[1] - position[1], position[2] - target[2]);
  const { direction } = primarySun(true);
  const length = Math.hypot(...direction);
  const [x, y, z] = direction.map(component => -component / length);
  const depth = y * Math.sin(pitch) - z * Math.cos(pitch);
  const focal = on.height / (2 * Math.tan(fovDeg * Math.PI / 360));
  const sx = on.width / 2 + focal * x / depth;
  const sy = on.height / 2 - focal * (y * Math.cos(pitch) + z * Math.sin(pitch)) / depth;
  const bins = Array.from({ length: 90 }, () => ({ on: 0, off: 0, count: 0 }));
  visit(on, regions.sky, (i, x, y) => {
    const angle = Math.floor(Math.atan2(sy - y, sx - x) * 180 / Math.PI);
    const bin = bins[angle];
    bin.on += luminance(on.bytes, i);
    bin.off += luminance(off.bytes, i);
    bin.count++;
  });
  // Compare transmission across rays. Remove slow gradients with a local
  // baseline so a uniform exposure shift cannot pass as a set of bands.
  const rays = bins.filter(b => b.count >= 32 && b.off > 0).map(b => b.on / b.off);
  assert.ok(rays.length >= 15, 'Insufficient lit sky for angular comparison');
  const bands = rays.slice(7, -7).map((v, i) =>
    v - rays.slice(i, i + 15).reduce((sum, n) => sum + n, 0) / 15);
  bands.sort((a, b) => a - b);
  const tail = Math.floor(bands.length * 0.1);
  const sorted = rays.toSorted((a, b) => a - b);
  return {
    skyDiff: difference(on, off, regions.sky),
    skyDarkening: difference(off, on, regions.sky, true),
    foregroundDiff: difference(on, off, regions.ridge),
    neutralDiff: difference(neutral, off, regions.sky),
    darkToBrightRatio: sorted[tail] / sorted.at(-1 - tail),
    modulationContrast: bands.at(-1 - tail) - bands[tail],
    rayTransmission: rays,
  };
}

export function bloomMetrics(on, off) {
  let clipped = 0;
  const { bytes } = on;
  for (let i = 0; i < bytes.length; i += 4) {
    if (bytes[i] >= 252 && bytes[i + 1] >= 252 && bytes[i + 2] >= 252) clipped++;
  }
  return {
    canopyLift: difference(on, off, regions.shaftBand, true),
    wallEdgeLift: difference(on, off, regions.wallEdge, true),
    clippedFraction: clipped / (on.width * on.height),
  };
}

export function checkPixels({ occlusion: a, bloom: b }, check) {
  check(a.skyDiff > 3 && a.skyDarkening > 0, 'Sky must darken with mean absolute change > 3');
  check(a.modulationContrast > 0.01 && a.darkToBrightRatio < 0.98,
    'Expected angular contrast > 0.01 and dark/bright ratio < 0.98');
  if (a.directForegroundDiff !== undefined) {
    check(a.directForegroundDiff < 4, 'Direct-lit foreground ridge (Atmosphere-only) must stay < 4');
  }
  check(a.foregroundDiff < 110, 'Fogged foreground difference must be < 110');
  check(a.neutralDiff < 2, 'Neutral sky difference must be < 2');
  check(b.canopyLift > 4, 'Canopy lift must exceed 4');
  check(b.clippedFraction < 0.35, 'Clipped fraction must be < 0.35');
}

export function luminanceCorrelation(a, b, roi = [0, 0, 1, 1]) {
  // Accumulate centered sums for Pearson correlation in one pass.
  let meanA = 0, meanB = 0, squaresA = 0, squaresB = 0, cross = 0;
  visit(a, roi, (i, _x, _y, index) => {
    const lumA = luminance(a.bytes, i), lumB = luminance(b.bytes, i);
    const deltaA = lumA - meanA, deltaB = lumB - meanB;
    meanA += deltaA / (index + 1);
    meanB += deltaB / (index + 1);
    squaresA += deltaA * (lumA - meanA);
    squaresB += deltaB * (lumB - meanB);
    cross += deltaA * (lumB - meanB);
  });
  const scale = Math.sqrt(squaresA * squaresB);
  return scale > 0 ? cross / scale : 0;
}

export function directionMetrics(base, shifted) {
  return {
    upperDiff: difference(base, shifted, regions.upper),
    floorShadowDiff: difference(base, shifted, regions.floor),
    floorShadowCorrelation: luminanceCorrelation(base, shifted, regions.floor),
  };
}

export function alphaIntegrity({ width, height, bytes }) {
  assert.equal(bytes.length, width * height * 4);
  let semiA = 0, zeroA = 0, fullA = 0, minNonZeroA = 255;
  for (let i = 3; i < bytes.length; i += 4) {
    const a = bytes[i];
    if (a === 0) zeroA++;
    else if (a === 255) fullA++;
    else {
      semiA++;
      if (a < minNonZeroA) minNonZeroA = a;
    }
  }
  return { semiA, zeroA, fullA, minNonZeroA };
}

function secondDiffRms(frames, roi, tile = 16) {
  const { width, height } = frames[0];
  const [left, top, right, bottom] = roi.map((v, i) => Math.floor(v * (i % 2 ? height : width)));
  const w = right - left, h = bottom - top;
  assert.ok(w > 0 && h > 0);
  // Use equal-sized complete tiles, or the whole region if no tile fits.
  const small = w < tile || h < tile;
  const tw = small ? w : tile, th = small ? h : tile;
  const cols = Math.floor(w / tw), rows = Math.floor(h / th);
  const means = frames.map(frame => {
    assert.equal(frame.width, width);
    assert.equal(frame.height, height);
    assert.equal(frame.bytes.length, width * height * 4);
    const values = new Float64Array(cols * rows);
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        let sum = 0;
        for (let y = top + row * th; y < top + (row + 1) * th; y++) {
          let i = 4 * (y * width + left + col * tw);
          for (let x = 0; x < tw; x++, i += 4) sum += luminance(frame.bytes, i);
        }
        values[row * cols + col] = sum / (tw * th);
      }
    }
    return values;
  });
  let squares = 0;
  for (let t = 2; t < frames.length; t++) {
    for (let k = 0; k < cols * rows; k++) {
      const delta = means[t][k] - 2 * means[t - 1][k] + means[t - 2][k];
      squares += delta * delta;
    }
  }
  // The second difference cancels linear drift and multiplies noise variance by 1 + 4 + 1.
  return Math.sqrt(squares / (6 * (frames.length - 2) * cols * rows));
}

// The signed mean difference is the change in the region's mean luminance.
function meanDeltaRms(frames, roi) {
  let squares = 0;
  for (let i = 1; i < frames.length; i++) {
    const delta = difference(frames[i], frames[i - 1], roi, true);
    squares += delta * delta;
  }
  return Math.sqrt(squares / (frames.length - 1));
}

export function temporalMetrics(frames) {
  assert.equal(frames.length, 20);
  const wallLeftStd = secondDiffRms(frames, regions.wallEdgeLeft);
  const wallRightStd = secondDiffRms(frames, regions.wallEdgeRight);
  const firstLeft = meanDeltaRms(frames, regions.wallEdgeLeft);
  const firstRight = meanDeltaRms(frames, regions.wallEdgeRight);
  // Weight both spill walls equally. Moving leaves make the canopy diagnostic only.
  return {
    temporalStd: Math.sqrt((wallLeftStd ** 2 + wallRightStd ** 2) / 2),
    wallLeftStd,
    wallRightStd,
    canopyMeanStd: secondDiffRms(frames, regions.canopy),
    firstDiffWallStd: Math.sqrt((firstLeft ** 2 + firstRight ** 2) / 2),
  };
}

export function temporalStd(frames) {
  return temporalMetrics(frames).temporalStd;
}

/**
 * Validates the refactored `inspectLightShafts()` contract (Decision #05):
 * zero private TAA inspection fields,
 * zero `*-taa` passes, and zero `*-occlusion-apply` passes.
 */
export function assertCleanLightShaftInspection(inspection, check, label = 'lightShafts') {
  if (!inspection || typeof inspection !== 'object') {
    check(false, `${label}: missing lightShafts inspection object`);
    return {
      transientBytes: 0,
      occlusionPassCount: 0,
      bloomPassCount: 0,
      passCount: 0,
      activeLightCount: 0,
    };
  }
  check(!('taaActive' in inspection), `${label}: top-level taaActive must be removed`);
  check(!('historyPoolSlots' in inspection), `${label}: top-level historyPoolSlots must be removed`);
  const profileKeys = Object.keys(inspection.profile ?? {}).sort();
  check(JSON.stringify(profileKeys) === JSON.stringify(['blurPasses', 'downSampleFactor', 'enabled', 'firstPassDistance', 'numSamples']), `${label}: unexpected lightShafts.profile keys ${JSON.stringify(profileKeys)}`);
  check(!('taaActive' in (inspection.occlusion ?? {})), `${label}: occlusion.taaActive must be removed`);
  check(!('historyPoolSlots' in (inspection.occlusion ?? {})),
    `${label}: occlusion.historyPoolSlots must be removed`);
  check(!('taaActive' in (inspection.bloom ?? {})), `${label}: bloom.taaActive must be removed`);
  check(!('historyPoolSlots' in (inspection.bloom ?? {})),
    `${label}: bloom.historyPoolSlots must be removed`);

  const occPasses = inspection.occlusion?.passNames ?? [];
  const bloomPasses = inspection.bloom?.passNames ?? [];
  const allPasses = [...occPasses, ...bloomPasses];
  check(!allPasses.some(name => name.endsWith('-taa')),
    `${label}: unexpected private light-shaft *-taa pass in ${JSON.stringify(allPasses)}`);
  check(!allPasses.some(name => name.endsWith('-occlusion-apply')),
    `${label}: unexpected *-occlusion-apply pass in ${JSON.stringify(allPasses)}`);

  return {
    transientBytes: inspection.estimatedTransientBytes ?? 0,
    occlusionPassCount: occPasses.length,
    bloomPassCount: bloomPasses.length,
    passCount: allPasses.length,
    activeLightCount: inspection.bloom?.activeLightCount ?? 0,
  };
}

/**
 * Computes View.PreExposure invariance error metrics between two RGBA8 display frames
 * (e.g. PreExposure active vs neutral preExposure=1.0, or reciprocal radiance*exposure pairs).
 */
export function preExposureInvarianceMetrics(reference, candidate, options = {}) {
  assert.equal(reference.width, candidate.width);
  assert.equal(reference.height, candidate.height);
  assert.equal(reference.bytes.length, reference.width * reference.height * 4);
  assert.equal(candidate.bytes.length, candidate.width * candidate.height * 4);

  const maxMaeRgb = options.maxMaeRgb ?? 1.5;
  const maxP99Delta = options.maxP99Delta ?? 4;
  const maxClippedDelta = options.maxClippedDelta ?? 0.01;
  const shaftRoi = options.roi ?? regions.shaftBand;

  const pixelCount = reference.width * reference.height;
  const hist = new Uint32Array(256);
  let absChannelSum = 0;
  let sqChannelSum = 0;
  let maxAbsDelta = 0;
  let refClipped = 0;
  let candClipped = 0;

  const refBytes = reference.bytes;
  const candBytes = candidate.bytes;
  for (let i = 0; i < refBytes.length; i += 4) {
    const dR = Math.abs(candBytes[i] - refBytes[i]);
    const dG = Math.abs(candBytes[i + 1] - refBytes[i + 1]);
    const dB = Math.abs(candBytes[i + 2] - refBytes[i + 2]);
    absChannelSum += dR + dG + dB;
    sqChannelSum += dR * dR + dG * dG + dB * dB;
    const pxMax = Math.max(dR, dG, dB);
    hist[pxMax]++;
    if (pxMax > maxAbsDelta) maxAbsDelta = pxMax;
    if (refBytes[i] >= 252 && refBytes[i + 1] >= 252 && refBytes[i + 2] >= 252) refClipped++;
    if (candBytes[i] >= 252 && candBytes[i + 1] >= 252 && candBytes[i + 2] >= 252) candClipped++;
  }

  const p99Target = Math.ceil(pixelCount * 0.99);
  let cumulative = 0;
  let p99AbsDelta = 0;
  for (let d = 0; d < 256; d++) {
    cumulative += hist[d];
    if (cumulative >= p99Target) {
      p99AbsDelta = d;
      break;
    }
  }

  const maeRgb = absChannelSum / (pixelCount * 3);
  const rmseRgb = Math.sqrt(sqChannelSum / (pixelCount * 3));
  const shaftLumaDiff = difference(candidate, reference, shaftRoi, false);
  const referenceClippedFraction = refClipped / pixelCount;
  const candidateClippedFraction = candClipped / pixelCount;
  const overexposedRatioDelta = Math.abs(candidateClippedFraction - referenceClippedFraction);
  const withinFp16Tolerance =
    maeRgb <= maxMaeRgb &&
    p99AbsDelta <= maxP99Delta &&
    overexposedRatioDelta <= maxClippedDelta;

  return {
    maeRgb: Number(maeRgb.toFixed(6)),
    maeNorm: Number((maeRgb / 255).toFixed(6)),
    rmseRgb: Number(rmseRgb.toFixed(6)),
    p99AbsDelta,
    maxAbsDelta,
    shaftLumaDiff: Number(shaftLumaDiff.toFixed(6)),
    referenceClippedFraction: Number(referenceClippedFraction.toFixed(6)),
    candidateClippedFraction: Number(candidateClippedFraction.toFixed(6)),
    overexposedRatioDelta: Number(overexposedRatioDelta.toFixed(6)),
    withinFp16Tolerance,
  };
}

/**
 * Detects out-of-bounds black borders or split-seam discontinuities at `renderScale < 1`
 * (e.g. `renderScale = 0.75` with `none` or `fxaa`, ensuring scene-extent light-shaft
 * passes cover the full scaled viewport without clipped borders).
 */
export function scaledViewportBorderMetrics(image, renderScale = 0.75) {
  const { width, height, bytes } = image;
  assert.equal(bytes.length, width * height * 4);
  assert.ok(renderScale > 0 && renderScale < 1, 'Expected renderScale in (0, 1)');

  const splitX = Math.max(2, Math.min(width - 2, Math.round(width * renderScale)));
  const splitY = Math.max(2, Math.min(height - 2, Math.round(height * renderScale)));

  function regionStats(x0, y0, x1, y1) {
    let lumaSum = 0;
    let blackPixels = 0;
    let count = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = 4 * (y * width + x);
        const lum = luminance(bytes, i);
        lumaSum += lum;
        if (bytes[i] <= 1 && bytes[i + 1] <= 1 && bytes[i + 2] <= 1) blackPixels++;
        count++;
      }
    }
    return {
      count,
      meanLuma: count > 0 ? lumaSum / count : 0,
      blackFraction: count > 0 ? blackPixels / count : 1,
    };
  }

  const interior = regionStats(0, 0, splitX, splitY);
  const rightBand = regionStats(splitX, 0, width, height);
  const bottomBand = regionStats(0, splitY, width, height);
  const corner = regionStats(splitX, splitY, width, height);

  let seamSumX = 0, adjSumX = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const lPrev2 = luminance(bytes, 4 * (row + splitX - 2));
    const lPrev1 = luminance(bytes, 4 * (row + splitX - 1));
    const lSplit = luminance(bytes, 4 * (row + splitX));
    seamSumX += Math.abs(lSplit - lPrev1);
    adjSumX += Math.abs(lPrev1 - lPrev2);
  }
  const seamStepX = seamSumX / height;
  const adjacentStepX = adjSumX / height;

  let seamSumY = 0, adjSumY = 0;
  for (let x = 0; x < width; x++) {
    const lPrev2 = luminance(bytes, 4 * ((splitY - 2) * width + x));
    const lPrev1 = luminance(bytes, 4 * ((splitY - 1) * width + x));
    const lSplit = luminance(bytes, 4 * (splitY * width + x));
    seamSumY += Math.abs(lSplit - lPrev1);
    adjSumY += Math.abs(lPrev1 - lPrev2);
  }
  const seamStepY = seamSumY / width;
  const adjacentStepY = adjSumY / width;

  const hasBlackBorder =
    rightBand.blackFraction > 0.02 ||
    bottomBand.blackFraction > 0.02 ||
    corner.blackFraction > 0.02 ||
    rightBand.meanLuma < 1.0 ||
    bottomBand.meanLuma < 1.0 ||
    corner.meanLuma < 1.0 ||
    seamStepX > Math.max(12, adjacentStepX * 6) ||
    seamStepY > Math.max(12, adjacentStepY * 6);

  return {
    renderScale,
    splitX,
    splitY,
    interiorMeanLuma: Number(interior.meanLuma.toFixed(4)),
    rightBandMeanLuma: Number(rightBand.meanLuma.toFixed(4)),
    rightBandBlackFraction: Number(rightBand.blackFraction.toFixed(6)),
    bottomBandMeanLuma: Number(bottomBand.meanLuma.toFixed(4)),
    bottomBandBlackFraction: Number(bottomBand.blackFraction.toFixed(6)),
    cornerMeanLuma: Number(corner.meanLuma.toFixed(4)),
    cornerBlackFraction: Number(corner.blackFraction.toFixed(6)),
    seamStepX: Number(seamStepX.toFixed(4)),
    adjacentStepX: Number(adjacentStepX.toFixed(4)),
    seamStepY: Number(seamStepY.toFixed(4)),
    adjacentStepY: Number(adjacentStepY.toFixed(4)),
    hasBlackBorder,
  };
}

/**
 * Verifies full-extent texel coverage on a decoded RGBA8 scene color target
 * read back directly from RHI ReplaySession, ensuring the right/bottom regions
 * contain valid non-zero scene pixels.
 */
export function compositeTexelCoverageMetrics(rgba8Bytes, width, height, splitFraction = 0.75) {
  const image = { width, height, bytes: rgba8Bytes };
  const border = scaledViewportBorderMetrics(image, splitFraction);
  return {
    width,
    height,
    fullValidCoverage: !border.hasBlackBorder && border.interiorMeanLuma > 1.0,
    ...border,
  };
}
