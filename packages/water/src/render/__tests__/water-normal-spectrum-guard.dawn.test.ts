import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function fft1d(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i] ?? 0;
      re[i] = re[j] ?? 0;
      re[j] = tr;
      const ti = im[i] ?? 0;
      im[i] = im[j] ?? 0;
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j] ?? 0;
        const uIm = im[i + j] ?? 0;
        const vr = re[i + j + half] ?? 0;
        const vi = im[i + j + half] ?? 0;
        const vRe = vr * wRe - vi * wIm;
        const vIm = vr * wIm + vi * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nwRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nwRe;
      }
    }
  }
}

function fft2dPower(grid: Float64Array, n: number): Float64Array {
  const re = Float64Array.from(grid);
  const im = new Float64Array(n * n);
  const rowRe = new Float64Array(n);
  const rowIm = new Float64Array(n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      rowRe[x] = re[y * n + x] ?? 0;
      rowIm[x] = 0;
    }
    fft1d(rowRe, rowIm);
    for (let x = 0; x < n; x++) {
      re[y * n + x] = rowRe[x] ?? 0;
      im[y * n + x] = rowIm[x] ?? 0;
    }
  }
  for (let x = 0; x < n; x++) {
    for (let y = 0; y < n; y++) {
      rowRe[y] = re[y * n + x] ?? 0;
      rowIm[y] = im[y * n + x] ?? 0;
    }
    fft1d(rowRe, rowIm);
    for (let y = 0; y < n; y++) {
      re[y * n + x] = rowRe[y] ?? 0;
      im[y * n + x] = rowIm[y] ?? 0;
    }
  }
  const power = new Float64Array(n * n);
  for (let i = 0; i < n * n; i++) {
    const r = re[i] ?? 0;
    const m = im[i] ?? 0;
    power[i] = r * r + m * m;
  }
  return power;
}

function measureRadialPowerBands(rgOffX: Float64Array, rgOffY: Float64Array, size: number) {
  const px = fft2dPower(rgOffX, size);
  const py = fft2dPower(rgOffY, size);
  let totalPower = 0;
  let powerLe16 = 0;
  let powerGe25 = 0;
  let axisPower = 0;
  let diagPower = 0;
  for (let y = 0; y < size; y++) {
    const ky = y <= size / 2 ? y : y - size;
    for (let x = 0; x < size; x++) {
      if (x === 0 && y === 0) continue;
      const kx = x <= size / 2 ? x : x - size;
      const kr = Math.hypot(kx, ky);
      const p = (px[y * size + x] ?? 0) + (py[y * size + x] ?? 0);
      totalPower += p;
      if (kr <= 16.001) powerLe16 += p;
      if (kr >= 25.0) powerGe25 += p;
      if (kr >= 2.0 && kr <= 24.0) {
        const ang = Math.abs(Math.atan2(Math.abs(ky), Math.abs(kx)));
        if (ang < 0.25 || ang > Math.PI / 2 - 0.25) axisPower += p;
        else if (Math.abs(ang - Math.PI / 4) < 0.25) diagPower += p;
      }
    }
  }
  return {
    fracLe16: powerLe16 / totalPower,
    fracGe25: powerGe25 / totalPower,
    axisToDiag: axisPower / Math.max(diagPower, 1e-9),
  };
}

function measureTilingCurvatureP50(
  rgOffX: Float64Array,
  rgOffY: Float64Array,
  size: number,
): number {
  const grads = new Float64Array(size * size);
  let idx = 0;
  for (let y = 0; y < size; y++) {
    const yp = (y + 1) % size;
    const ym = (y - 1 + size) % size;
    for (let x = 0; x < size; x++) {
      const xp = (x + 1) % size;
      const xm = (x - 1 + size) % size;
      const dRdx = ((rgOffX[y * size + xp] ?? 0) - (rgOffX[y * size + xm] ?? 0)) * 0.5 * size;
      const dRdy = ((rgOffX[yp * size + x] ?? 0) - (rgOffX[ym * size + x] ?? 0)) * 0.5 * size;
      const dGdx = ((rgOffY[y * size + xp] ?? 0) - (rgOffY[y * size + xm] ?? 0)) * 0.5 * size;
      const dGdy = ((rgOffY[yp * size + x] ?? 0) - (rgOffY[ym * size + x] ?? 0)) * 0.5 * size;
      grads[idx++] = Math.hypot(dRdx, dRdy, dGdx, dGdy);
    }
  }
  grads.sort();
  return grads[Math.floor(grads.length * 0.5)] ?? 0;
}

function measureRiverCurlRms(riverNx: Float64Array, riverNy: Float64Array, size: number): number {
  let curlSqSum = 0;
  for (let y = 0; y < size; y++) {
    const yp = (y + 1) % size;
    const ym = (y - 1 + size) % size;
    for (let x = 0; x < size; x++) {
      const xp = (x + 1) % size;
      const xm = (x - 1 + size) % size;
      const dnydx = ((riverNy[y * size + xp] ?? 0) - (riverNy[y * size + xm] ?? 0)) * 0.5 * size;
      const dnxdy = ((riverNx[yp * size + x] ?? 0) - (riverNx[ym * size + x] ?? 0)) * 0.5 * size;
      const curl = dnydx - dnxdy;
      curlSqSum += curl * curl;
    }
  }
  return Math.sqrt(curlSqSum / (size * size));
}

function measureBakedWaterTextures(
  tilingBytes: Uint8Array,
  riverBytes: Uint8Array,
  foamBytes: Uint8Array,
  size: number,
) {
  const totalTexels = size * size;
  const rgOffX = new Float64Array(totalTexels);
  const rgOffY = new Float64Array(totalTexels);
  const riverNx = new Float64Array(totalTexels);
  const riverNy = new Float64Array(totalTexels);
  let sumRgOffSq = 0;
  let sumRiverNxySq = 0;
  let sumRiverEx = 0;
  let sumRiverEy = 0;
  let calmCount = 0;
  let foamMax = 0;
  for (let i = 0; i < totalTexels; i++) {
    const ox = (tilingBytes[i * 4] ?? 128) / 255 - 0.5;
    const oy = (tilingBytes[i * 4 + 1] ?? 128) / 255 - 0.5;
    rgOffX[i] = ox;
    rgOffY[i] = oy;
    sumRgOffSq += ox * ox + oy * oy;

    const nx = ((riverBytes[i * 4] ?? 128) / 255) * 2 - 1;
    const ny = ((riverBytes[i * 4 + 1] ?? 128) / 255) * 2 - 1;
    riverNx[i] = nx;
    riverNy[i] = ny;
    sumRiverNxySq += nx * nx + ny * ny;
    sumRiverEx += nx * nx;
    sumRiverEy += ny * ny;
    if (Math.hypot(nx * 0.5, ny * 0.5) < 0.071) calmCount++;

    const r = (foamBytes[i * 4] ?? 0) / 255;
    if (r > foamMax) foamMax = r;
  }
  const bands = measureRadialPowerBands(rgOffX, rgOffY, size);
  return {
    rmsRgOffset: Math.sqrt(sumRgOffSq / totalTexels),
    p50Curvature: measureTilingCurvatureP50(rgOffX, rgOffY, size),
    rmsRiverNxy: Math.sqrt(sumRiverNxySq / totalTexels),
    riverAnisotropy: sumRiverEy / Math.max(sumRiverEx, 1e-9),
    riverCalmFraction: calmCount / totalTexels,
    riverCurlRms: measureRiverCurlRms(riverNx, riverNy, size),
    foamMax,
    ...bands,
  };
}

describe('procedural water normal spectrum, energy conservation, and porous foam guards', () => {
  it('bakes softened non-Cartesian trochoidal water normals, calm-plateau curl-rich river normals, and porous foam', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('Dawn adapter required');
    const device = await adapter.requestDevice();

    const normalFieldWgsl = readFileSync(
      new URL('../../shaders/water-normal-field.wgsl', import.meta.url),
      'utf8',
    ).replace(/^#define_import_path[^\n]*\n/m, '');

    const size = 256;
    const bytesPerRow = size * 4;
    const scalarTex = device.createTexture({
      size: [size, size, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const makeOutTex = () =>
      device.createTexture({
        size: [size, size, 1],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
    const makeReadBuf = () =>
      device.createBuffer({
        size: bytesPerRow * size,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });

    const tilingTex = makeOutTex();
    const riverTex = makeOutTex();
    const foamTex = makeOutTex();
    const tilingBuf = makeReadBuf();
    const riverBuf = makeReadBuf();
    const foamBuf = makeReadBuf();

    try {
      const fullscreenVs = `
struct BakeVertexOut {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_bake(@builtin(vertex_index) idx: u32) -> BakeVertexOut {
  let clipX = select(-1.0, 3.0, idx == 1u);
  let clipY = select(-1.0, 3.0, idx == 2u);
  return BakeVertexOut(vec4<f32>(clipX, clipY, 0.0, 1.0), vec2<f32>(clipX * 0.5 + 0.5, 0.5 - clipY * 0.5));
}
`;
      const module = device.createShaderModule({
        code: `${fullscreenVs}\n${normalFieldWgsl}`,
      });
      const messages = (await module.getCompilationInfo()).messages.filter(
        (m) => m.type === 'error',
      );
      expect(messages).toEqual([]);

      const scalarPipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs_bake' },
        fragment: {
          module,
          entryPoint: 'fs_water_scalar_fields',
          targets: [{ format: 'rgba16float' }],
        },
      });
      const tilingPipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs_bake' },
        fragment: {
          module,
          entryPoint: 'fs_water_normal_from_scalar',
          targets: [{ format: 'rgba8unorm' }],
        },
      });
      const riverPipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs_bake' },
        fragment: {
          module,
          entryPoint: 'fs_water_flow_normal_from_scalar',
          targets: [{ format: 'rgba8unorm' }],
        },
      });
      const foamPipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs_bake' },
        fragment: {
          module,
          entryPoint: 'fs_water_foam_from_scalar',
          targets: [{ format: 'rgba8unorm' }],
        },
      });

      const encoder = device.createCommandEncoder();
      {
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: scalarTex.createView(),
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 0],
            },
          ],
        });
        pass.setPipeline(scalarPipe);
        pass.draw(3);
        pass.end();
      }

      for (const [pipe, tex] of [
        [tilingPipe, tilingTex],
        [riverPipe, riverTex],
        [foamPipe, foamTex],
      ] as const) {
        const bg = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: scalarTex.createView() }],
        });
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: tex.createView(),
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 0],
            },
          ],
        });
        pass.setPipeline(pipe);
        pass.setBindGroup(0, bg);
        pass.draw(3);
        pass.end();
      }

      encoder.copyTextureToBuffer({ texture: tilingTex }, { buffer: tilingBuf, bytesPerRow }, [
        size,
        size,
        1,
      ]);
      encoder.copyTextureToBuffer({ texture: riverTex }, { buffer: riverBuf, bytesPerRow }, [
        size,
        size,
        1,
      ]);
      encoder.copyTextureToBuffer({ texture: foamTex }, { buffer: foamBuf, bytesPerRow }, [
        size,
        size,
        1,
      ]);
      device.queue.submit([encoder.finish()]);

      await Promise.all([
        tilingBuf.mapAsync(GPUMapMode.READ),
        riverBuf.mapAsync(GPUMapMode.READ),
        foamBuf.mapAsync(GPUMapMode.READ),
      ]);

      const tilingBytes = new Uint8Array(tilingBuf.getMappedRange()).slice();
      const riverBytes = new Uint8Array(riverBuf.getMappedRange()).slice();
      const foamBytes = new Uint8Array(foamBuf.getMappedRange()).slice();
      tilingBuf.unmap();
      riverBuf.unmap();
      foamBuf.unmap();

      const metrics = measureBakedWaterTextures(tilingBytes, riverBytes, foamBytes, size);
      expect(metrics.rmsRgOffset).toBeGreaterThanOrEqual(0.34);
      expect(metrics.rmsRgOffset).toBeLessThanOrEqual(0.375);
      expect(metrics.p50Curvature).toBeLessThanOrEqual(14.5);
      expect(metrics.axisToDiag).toBeGreaterThanOrEqual(0.65);
      expect(metrics.axisToDiag).toBeLessThanOrEqual(1.35);
      expect(metrics.fracLe16).toBeGreaterThanOrEqual(0.86);
      expect(metrics.fracLe16).toBeLessThanOrEqual(0.96);
      expect(metrics.fracGe25).toBeLessThan(0.05);
      expect(metrics.rmsRiverNxy).toBeGreaterThanOrEqual(0.27);
      expect(metrics.rmsRiverNxy).toBeLessThanOrEqual(0.32);
      expect(metrics.riverAnisotropy).toBeGreaterThanOrEqual(1.4);
      expect(metrics.riverAnisotropy).toBeLessThanOrEqual(2.3);
      expect(metrics.riverCalmFraction).toBeGreaterThanOrEqual(0.2);
      expect(metrics.riverCurlRms).toBeGreaterThanOrEqual(5.0);
      expect(metrics.foamMax).toBeGreaterThanOrEqual(0.95);
    } finally {
      scalarTex.destroy();
      tilingTex.destroy();
      riverTex.destroy();
      foamTex.destroy();
      tilingBuf.destroy();
      riverBuf.destroy();
      foamBuf.destroy();
      device.destroy();
    }
  });
});
