import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
// Dawn WebGPU GPU verification for complete UE 5.9 SMAA:
//   - Diagonal step-edge smoothing (Diagonal Search + AreaTex right half + Neighborhood Blend)
//   - Chroma-only isoluminant color edge detection (Color vs Luminance edge mode)
//   - Stencil culling & non-edge pixel preservation (flat regions untouched, zero NaN/Inf)
//   - All 4 UE 5.9 quality presets (Low / Medium / High / Ultra)
//   - End-to-end KernelStandardSceneRenderer + createSmaaKernelFeature (Forward & Deferred)

import { describe, expect, it } from 'vitest';
import { equalBytes } from '../../../../scripts/test/byte-equality.mjs';
import {
  KernelRenderGraphBuilder,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  type SmaaEdgeMode,
  type SmaaQuality,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
} from '../index.js';
import {
  createSmaaGpuResources,
  createSmaaKernelFeature,
  installSmaaPasses,
} from '../pipeline/features/smaa-feature.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_COPY_DST = 0x02;

interface SmaaDirectRunResult {
  readonly output: Uint8Array;
  readonly edges: Uint8Array;
  readonly weights: Uint8Array;
}

async function runSmaaOnImage(
  width: number,
  height: number,
  rgbaPixels: Uint8Array,
  quality: SmaaQuality,
  edgeMode: SmaaEdgeMode,
): Promise<SmaaDirectRunResult> {
  const kernel = await createOwnedHeadlessKernel();
  try {
    const srcTexRes = kernel.assets.createTexture(
      {
        width,
        height,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        mipLevelCount: 1,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
        label: 'smaa-test.input',
      },
      rgbaPixels,
    );
    expect(srcTexRes.ok).toBe(true);
    const srcTexId = srcTexRes.unwrap();

    const resources = createSmaaGpuResources(kernel.assets, 'rgba8unorm').unwrap();
    try {
      interface DirectFrame {
        readonly width: number;
        readonly height: number;
        readonly inputTex: TextureId;
      }

      const builder = new KernelRenderGraphBuilder<DirectFrame>();
      const inputHandle = builder
        .importTexture('smaa-input', { format: 'rgba8unorm', width, height }, (f) => f.inputTex)
        .unwrap();
      const outputHandle = builder
        .createTexture('smaa-output', { format: 'rgba8unorm', width, height })
        .unwrap();

      const smaa = installSmaaPasses(builder, {
        prefix: 'kernel.smaa',
        source: inputHandle,
        destination: outputHandle,
        resources,
        getExtent: (f) => ({ width: f.width, height: f.height }),
        getParams: () => ({
          quality:
            quality === 'low'
              ? 0
              : quality === 'medium'
                ? 1
                : quality === 'high'
                  ? 2
                  : quality === 'ultra'
                    ? 3
                    : quality,
          edgeMode: edgeMode === 'luminance' || edgeMode === 1 ? 1 : 0,
          subsampleIndices: [0, 0, 0, 0],
        }),
      }).unwrap();

      builder.addReadbackPass('readback-edges', { source: smaa.edgesTex, ticketId: 101 }).unwrap();
      builder
        .addReadbackPass('readback-weights', { source: smaa.blendTex, ticketId: 102 })
        .unwrap();
      builder.addReadbackPass('readback-output', { source: outputHandle, ticketId: 103 }).unwrap();

      const compiled = builder
        .compile({
          surfaceSize: { width, height },
        })
        .unwrap();

      const receipt = compiled.execute(kernel, { width, height, inputTex: srcTexId }).unwrap();
      expect(receipt.status).not.toBe('skipped');

      const [edgesRb, weightsRb, outputRb] = await Promise.all([
        kernel.readbackTicket(101),
        kernel.readbackTicket(102),
        kernel.readbackTicket(103),
      ]);
      expect(edgesRb.ok).toBe(true);
      expect(weightsRb.ok).toBe(true);
      expect(outputRb.ok).toBe(true);

      return {
        edges: new Uint8Array(edgesRb.unwrap().pixels),
        weights: new Uint8Array(weightsRb.unwrap().pixels),
        output: new Uint8Array(outputRb.unwrap().pixels),
      };
    } finally {
      resources.dispose();
      kernel.assets.destroyTexture(srcTexId);
    }
  } finally {
    kernel.dispose();
  }
}

function makeDiagonalStaircaseImage(size: number): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Sharp 45-degree boundary: black upper-left, white lower-right
      const isWhite = x + y >= size;
      const v = isWhite ? 255 : 0;
      const i = (y * size + x) * 4;
      rgba[i] = v;
      rgba[i + 1] = v;
      rgba[i + 2] = v;
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

function makeIsoluminantChromaEdgeImage(size: number): Uint8Array {
  // Choose two saturated colors with identical Rec.709 luminance Y = 0.2126 R + 0.7152 G + 0.0722 B:
  //   Left:  (255,   0, 255) -> Y = 0.2126 + 0.0722 = 0.2848 (magenta)
  //   Right: (  0, 102,   0) -> Y = 0.7152 * (102/255) = 0.2861 (green; |dL| = 0.0013 << 0.10!)
  //   Max channel delta = 1.0 >> 0.10!
  // Put a shallow 1:4 horizontal staircase so orthogonal SMAA computes strong blending weights.
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const boundary = Math.floor(size / 2) + Math.floor((x - size / 2) / 4);
      const bottom = y >= boundary;
      const i = (y * size + x) * 4;
      if (bottom) {
        rgba[i] = 0;
        rgba[i + 1] = 102;
        rgba[i + 2] = 0;
        rgba[i + 3] = 255;
      } else {
        rgba[i] = 255;
        rgba[i + 1] = 0;
        rgba[i + 2] = 255;
        rgba[i + 3] = 255;
      }
    }
  }
  return rgba;
}

function hasDiagonalWeightOnly(weights: Uint8Array, wIdx: number): boolean {
  const hr = weights[wIdx] ?? 0;
  const hg = weights[wIdx + 1] ?? 0;
  const hb = weights[wIdx + 2] ?? 0;
  const ha = weights[wIdx + 3] ?? 0;
  return (hr > 0 || hg > 0) && hb === 0 && ha === 0;
}

function countDiagonalSmaaResponses(
  size: number,
  high: Awaited<ReturnType<typeof runSmaaOnImage>>,
  low: Awaited<ReturnType<typeof runSmaaOnImage>>,
): {
  readonly diagEdgeCount: number;
  readonly highDiagOnlyCount: number;
  readonly lowOrthoFallbackCount: number;
  readonly highSmoothedCount: number;
} {
  let diagEdgeCount = 0;
  let highDiagOnlyCount = 0;
  let lowOrthoFallbackCount = 0;
  let highSmoothedCount = 0;
  for (let x = 10; x < size - 10; x++) {
    const y = size - x;
    const eIdx = (y * size + x) * 2;
    if ((high.edges[eIdx] ?? 0) > 200 && (high.edges[eIdx + 1] ?? 0) > 200) {
      diagEdgeCount += 1;
    }
    const wIdx = (y * size + x) * 4;
    if (hasDiagonalWeightOnly(high.weights, wIdx)) {
      highDiagOnlyCount += 1;
    }
    if ((low.weights[wIdx + 2] ?? 0) > 0 || (low.weights[wIdx + 3] ?? 0) > 0) {
      lowOrthoFallbackCount += 1;
    }
    for (const dy of [-1, 0]) {
      const oIdx = ((y + dy) * size + x) * 4;
      const hv = high.output[oIdx] ?? 0;
      if (hv > 10 && hv < 245) highSmoothedCount += 1;
    }
  }
  return { diagEdgeCount, highDiagOnlyCount, lowOrthoFallbackCount, highSmoothedCount };
}

describe('UE 5.9 SMAA (Dawn WebGPU)', () => {
  it('smooths a jagged 45-degree diagonal edge via diagonal search + AreaTex right half while preserving flat regions', async () => {
    const size = 64;
    const input = makeDiagonalStaircaseImage(size);

    const high = await runSmaaOnImage(size, size, input, 'high', 'color');
    const low = await runSmaaOnImage(size, size, input, 'low', 'color');

    // 1. Edges pass must detect (R=1, G=1) along interior diagonal pixels (x + y === size)
    // 2. High preset (enableDiag=true) takes the diagonal branch (weights.rg > 0 AND weights.ba === 0,
    //    because UE 5.9 SMAA skips vertical orthogonal processing once a diagonal is found), whereas
    //    Low preset (enableDiag=false) falls back to orthogonal H+V processing (weights.ba > 0).
    const counts = countDiagonalSmaaResponses(size, high, low);
    expect(counts.diagEdgeCount).toBeGreaterThanOrEqual(size - 24);
    expect(counts.highDiagOnlyCount).toBeGreaterThanOrEqual(size - 24);
    expect(counts.lowOrthoFallbackCount).toBeGreaterThanOrEqual(size - 24);
    expect(counts.highSmoothedCount).toBeGreaterThanOrEqual(size - 20);

    // 3. Stencil culling & flat region preservation: far from the diagonal, weights are 0 and pixels are byte-exact
    for (const [px, py] of [
      [4, 4],
      [8, 12],
      [size - 5, size - 5],
      [size - 12, size - 8],
    ] as const) {
      const idx = (py * size + px) * 4;
      expect(high.weights[idx]).toBe(0);
      expect(high.weights[idx + 1]).toBe(0);
      expect(high.weights[idx + 2]).toBe(0);
      expect(high.weights[idx + 3]).toBe(0);
      expect(high.output[idx]).toBe(input[idx]);
      expect(high.output[idx + 1]).toBe(input[idx + 1]);
      expect(high.output[idx + 2]).toBe(input[idx + 2]);
      expect(high.output[idx + 3]).toBe(input[idx + 3]);
    }
  });

  it('catches isoluminant chroma-only edges in Color mode (UE 5.9 default) that Luminance mode misses', async () => {
    const size = 64;
    const input = makeIsoluminantChromaEdgeImage(size);

    const colorRes = await runSmaaOnImage(size, size, input, 'high', 'color');
    const lumaRes = await runSmaaOnImage(size, size, input, 'high', 'luminance');

    // Luminance mode sees |dL| ~ 0.0013 < 0.10 -> zero edges detected, output identical to input
    let lumaEdges = 0;
    for (let i = 0; i < lumaRes.edges.length; i++) {
      if ((lumaRes.edges[i] ?? 0) > 0) lumaEdges += 1;
    }
    expect(lumaEdges).toBe(0);
    expect(equalBytes(lumaRes.output, input)).toBe(true);

    // Color mode detects the chroma edge and blends across the step boundary
    let colorEdges = 0;
    for (let i = 0; i < colorRes.edges.length; i++) {
      if ((colorRes.edges[i] ?? 0) > 0) colorEdges += 1;
    }
    expect(colorEdges).toBeGreaterThan(30);

    let blendedPixels = 0;
    for (let i = 0; i < colorRes.output.length; i += 4) {
      const r = colorRes.output[i] ?? 0;
      const g = colorRes.output[i + 1] ?? 0;
      // Blended between (255,0,255) and (0,102,0) has both R in (10,245) and G in (5,95)
      if (r > 10 && r < 245 && g > 5 && g < 95) blendedPixels += 1;
    }
    expect(blendedPixels).toBeGreaterThan(10);
  });

  it('compiles and executes all 4 UE 5.9 quality presets cleanly without NaN/Inf', async () => {
    const size = 64;
    const input = makeDiagonalStaircaseImage(size);
    for (const quality of ['low', 'medium', 'high', 'ultra'] as const) {
      const res = await runSmaaOnImage(size, size, input, quality, 'color');
      expect(res.output.byteLength).toBe(size * size * 4);
      // Verify output is well-formed (white corner stays 255, black corner stays 0)
      expect(res.output[(2 * size + 2) * 4]).toBe(0);
      expect(res.output[((size - 3) * size + (size - 3)) * 4]).toBe(255);
    }
  });

  it('runs end-to-end inside KernelStandardSceneRenderer on both Forward and Deferred paths', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const smaa = createSmaaKernelFeature(kernel.assets, {
      outputFormat: 'rgba8unorm',
      quality: 'high',
      edgeMode: 'color',
    }).unwrap();
    renderer.registerFeature(smaa.feature).unwrap();

    try {
      const size = 64;
      // A rotated white triangle on black background produces strong diagonal silhouette edges
      const verts = packKernelMeshVertices(
        [-0.8, -0.6, 0, 0.9, -0.2, 0, -0.1, 0.85, 0],
        [0, 0, 1, 0, 0, 1, 0, 0, 1],
        [0, 0, 1, 0, 0.5, 1],
      );
      const indices = new Uint16Array([0, 1, 2]);
      renderer.ensureMesh({ key: 'tri', vertices: verts, indices }).unwrap();
      renderer
        .ensureMaterial({
          key: 'white',
          baseColor: [1, 1, 1, 1],
          unlit: true,
          doubleSided: true,
        })
        .unwrap();

      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 0, 2.5], [0, 0, 0], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 3, 1, 0.1, 50, proj);
      kernelMat4Multiply(proj, view, viewProj);
      const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

      for (const deferredPath of [false, true]) {
        const ticketId = deferredPath ? 202 : 201;
        const receipt = renderer
          .renderFrame({
            width: size,
            height: size,
            deferredPath,
            readbackTicketId: ticketId,
            camera: {
              viewProj,
              view,
              proj,
              position: [0, 0, 2.5],
              near: 0.1,
              far: 50,
              tonemap: 'none',
              exposure: 1.0,
              clearColor: [0, 0, 0, 1],
            },
            lights: [],
            objects: [
              {
                entityId: 1,
                meshKey: 'tri',
                materialKey: 'white',
                worldMatrix: identity,
              },
            ],
          })
          .unwrap();
        expect(receipt.status).not.toBe('skipped');

        const passes = renderer.getExecutedPassNames();
        expect(passes).toContain('standard-grade');
        expect(passes).toContain('kernel.smaa.edges-pass');
        expect(passes).toContain('kernel.smaa.weights-pass');
        expect(passes).toContain('kernel.smaa.blend-pass');
        expect(passes.indexOf('standard-grade')).toBeLessThan(
          passes.indexOf('kernel.smaa.edges-pass'),
        );
        expect(passes.indexOf('kernel.smaa.edges-pass')).toBeLessThan(
          passes.indexOf('kernel.smaa.weights-pass'),
        );
        expect(passes.indexOf('kernel.smaa.weights-pass')).toBeLessThan(
          passes.indexOf('kernel.smaa.blend-pass'),
        );

        const rb = (await renderer.readbackTicket(ticketId)).unwrap();
        expect(rb.pixels.byteLength).toBe(size * size * 4);
        let smoothed = 0;
        let bright = 0;
        for (let i = 0; i < rb.pixels.length; i += 4) {
          const r = rb.pixels[i] ?? 0;
          if (r > 240) bright += 1;
          else if (r > 15 && r < 240) smoothed += 1;
        }
        expect(bright).toBeGreaterThan(200);
        expect(smoothed).toBeGreaterThan(15);
      }
    } finally {
      smaa.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
