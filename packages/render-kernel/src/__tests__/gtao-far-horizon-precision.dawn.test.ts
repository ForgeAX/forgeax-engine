/// <reference types="@webgpu/types" />
import { decodeImage } from '@forgeax/engine-rhi-debug';
import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Ortho,
  kernelMat4OrthoReverseZ,
  kernelMat4Perspective,
  kernelMat4PerspectiveStandard,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  buildGtaoHorizonWgsl,
  GTAO_HORIZON_UNIFORM_FLOATS,
  packGtaoHorizonUniforms,
} from '../pipeline/features/gtao-feature.js';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

async function readbackGpuTextureBytes(
  device: GPUDevice,
  tex: GPUTexture,
  width: number,
  height: number,
  bytesPerTexel: number,
): Promise<Uint8Array> {
  const rowBytes = width * bytesPerTexel;
  const bytesPerRow = Math.ceil(rowBytes / 256) * 256;
  const staging = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer(
    { texture: tex },
    { buffer: staging, bytesPerRow, rowsPerImage: height },
    { width, height, depthOrArrayLayers: 1 },
  );
  device.queue.submit([enc.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const mapped = new Uint8Array(staging.getMappedRange());
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    out.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + rowBytes), y * rowBytes);
  }
  staging.unmap();
  staging.destroy();
  return out;
}

async function acquireGpuDevice(): Promise<GPUDevice | undefined> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) return undefined;
  return adapter.requestDevice();
}

function packFloat16(val: number): number {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = val;
  const x = u32[0] ?? 0;
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  const frac = x & 0x7fffff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | (frac >>> 13);
}

interface FarPlaneCaseSpec {
  readonly label: string;
  readonly proj: Float32Array;
  readonly useGBufferNormal: boolean;
  readonly reverseZ: boolean;
}

async function runFarPlaneCase(
  device: GPUDevice,
  planePip: GPURenderPipeline,
  gtaoPip: GPURenderPipeline,
  width: number,
  height: number,
  view: Float32Array,
  normalTex: GPUTexture,
  spec: FarPlaneCaseSpec,
) {
  const viewProj = kernelMat4Multiply(spec.proj, view, new Float32Array(16));

  const depthTex = device.createTexture({
    size: [width, height],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const rawAoTex = device.createTexture({
    size: [width, height],
    format: 'rg16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const vpBuf = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const uBuf = device.createBuffer({
    size: GTAO_HORIZON_UNIFORM_FLOATS * 4,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  try {
    device.queue.writeBuffer(vpBuf, 0, viewProj);

    const uData = packGtaoHorizonUniforms(
      {
        proj: spec.proj,
        view,
        width,
        height,
        radius: 0.75,
        thickness: 1.5,
        intensity: 1.25,
        frameIndex: 0,
        useGBufferNormal: spec.useGBufferNormal,
        sliceCount: 3,
        stepsPerSide: 4,
        normalEncodingCode: 0,
      },
      new Float32Array(GTAO_HORIZON_UNIFORM_FLOATS),
    );
    device.queue.writeBuffer(uBuf, 0, uData);

    const planeBg = device.createBindGroup({
      layout: planePip.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: vpBuf } }],
    });
    const gtaoBg = device.createBindGroup({
      layout: gtaoPip.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uBuf } },
        { binding: 1, resource: depthTex.createView() },
        { binding: 2, resource: normalTex.createView() },
      ],
    });

    const enc = device.createCommandEncoder();
    const depthPass = enc.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depthTex.createView(),
        depthClearValue: spec.reverseZ ? 0.0 : 1.0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
    depthPass.setPipeline(planePip);
    depthPass.setBindGroup(0, planeBg);
    depthPass.draw(6);
    depthPass.end();

    const gtaoPass = enc.beginRenderPass({
      colorAttachments: [{ view: rawAoTex.createView(), loadOp: 'clear', storeOp: 'store' }],
    });
    gtaoPass.setPipeline(gtaoPip);
    gtaoPass.setBindGroup(0, gtaoBg);
    gtaoPass.draw(3);
    gtaoPass.end();
    device.queue.submit([enc.finish()]);

    const bytes = await readbackGpuTextureBytes(device, rawAoTex, width, height, 4);
    const img = decodeImage(bytes, { format: 'rg16float', width, height });
    expect(img.ok, spec.label).toBe(true);
    if (!img.ok) return { groundPixels: 0, blackDropouts: -1, minAo: 0, meanAo: 0 };

    let groundPixels = 0;
    let blackDropouts = 0;
    let minAo = 1;
    let sumAo = 0;
    for (let i = 0; i < width * height; i++) {
      const ao = img.value.data[i * 4] ?? 0;
      const vz = img.value.data[i * 4 + 1] ?? 1e4;
      if (vz < 5000) {
        groundPixels++;
        sumAo += ao;
        if (ao < minAo) minAo = ao;
        if (ao < 0.5) blackDropouts++;
      }
    }
    return { groundPixels, blackDropouts, minAo, meanAo: sumAo / Math.max(groundPixels, 1) };
  } finally {
    depthTex.destroy();
    rawAoTex.destroy();
    vpBuf.destroy();
    uBuf.destroy();
  }
}

describe.skipIf(SKIP_DAWN)('GTAO far-horizon precision regression', () => {
  it('avoids self-texel FMA striping and viewport-edge wrap artifacts on distant flat planes (perspective + ortho)', async () => {
    const device = await acquireGpuDevice();
    expect(device).toBeTruthy();
    if (!device) return;

    const width = 1280;
    const height = 720;
    const far = 260;
    const view = kernelMat4LookAt([0.5, 24, 42], [0.5, 0.5, -2], [0, 1, 0], new Float32Array(16));

    const normalTex = device.createTexture({
      size: [width, height],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });

    try {
      const nPacked = new Uint16Array(width * height * 4);
      const nx16 = packFloat16(view[4] ?? 0);
      const ny16 = packFloat16(view[5] ?? 1);
      const nz16 = packFloat16(view[6] ?? 0);
      const one16 = packFloat16(1);
      for (let i = 0; i < width * height; i++) {
        nPacked[i * 4] = nx16;
        nPacked[i * 4 + 1] = ny16;
        nPacked[i * 4 + 2] = nz16;
        nPacked[i * 4 + 3] = one16;
      }
      device.queue.writeTexture({ texture: normalTex }, nPacked, { bytesPerRow: width * 8 }, [
        width,
        height,
      ]);

      const planeMod = device.createShaderModule({
        code: `
@group(0) @binding(0) var<uniform> viewProj: mat4x4<f32>;
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  var xz = array<vec2<f32>, 6>(
    vec2(-200.0, -200.0), vec2(200.0, -200.0), vec2(-200.0, 200.0),
    vec2(-200.0, 200.0), vec2(200.0, -200.0), vec2(200.0, 200.0),
  );
  let p = xz[idx];
  return viewProj * vec4<f32>(p.x, 0.0, p.y, 1.0);
}
@fragment fn fs_main() {}
`,
      });
      const planePipReverseZ = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: planeMod, entryPoint: 'vs_main' },
        fragment: { module: planeMod, entryPoint: 'fs_main', targets: [] },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
      });
      const planePipStandardZ = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: planeMod, entryPoint: 'vs_main' },
        fragment: { module: planeMod, entryPoint: 'fs_main', targets: [] },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' },
      });

      const gtaoMod = device.createShaderModule({ code: buildGtaoHorizonWgsl(false) });
      const gtaoPip = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: gtaoMod, entryPoint: 'vs_main' },
        fragment: {
          module: gtaoMod,
          entryPoint: 'fs_main',
          targets: [{ format: 'rg16float' }],
        },
      });

      const cases: readonly FarPlaneCaseSpec[] = [
        {
          label: 'perspective near=0.15 gbuffer-normal',
          proj: kernelMat4Perspective(
            (55 * Math.PI) / 180,
            width / height,
            0.15,
            far,
            new Float32Array(16),
          ),
          useGBufferNormal: true,
          reverseZ: true,
        },
        {
          label: 'perspective near=0.05 gbuffer-normal',
          proj: kernelMat4Perspective(
            (55 * Math.PI) / 180,
            width / height,
            0.05,
            far,
            new Float32Array(16),
          ),
          useGBufferNormal: true,
          reverseZ: true,
        },
        {
          label: 'perspective near=0.15 depth-normal',
          proj: kernelMat4Perspective(
            (55 * Math.PI) / 180,
            width / height,
            0.15,
            far,
            new Float32Array(16),
          ),
          useGBufferNormal: false,
          reverseZ: true,
        },
        {
          label: 'orthographic reverse-z gbuffer-normal',
          proj: kernelMat4OrthoReverseZ(-32, 32, -18, 18, 0.5, far, new Float32Array(16)),
          useGBufferNormal: true,
          reverseZ: true,
        },
        {
          label: 'perspective standard-z near=0.15 gbuffer-normal',
          proj: kernelMat4PerspectiveStandard(
            (55 * Math.PI) / 180,
            width / height,
            0.15,
            far,
            new Float32Array(16),
          ),
          useGBufferNormal: true,
          reverseZ: false,
        },
        {
          label: 'orthographic standard-z gbuffer-normal',
          proj: kernelMat4Ortho(-32, 32, -18, 18, 0.5, far, new Float32Array(16)),
          useGBufferNormal: true,
          reverseZ: false,
        },
      ];

      for (const spec of cases) {
        const res = await runFarPlaneCase(
          device,
          spec.reverseZ ? planePipReverseZ : planePipStandardZ,
          gtaoPip,
          width,
          height,
          view,
          normalTex,
          spec,
        );
        expect(res.groundPixels, spec.label).toBeGreaterThan(200_000);
        expect(res.blackDropouts, spec.label).toBe(0);
        expect(res.minAo, spec.label).toBeGreaterThan(0.7);
        expect(res.meanAo, spec.label).toBeGreaterThan(0.95);
      }
    } finally {
      normalTex.destroy();
      device.destroy();
    }
  });
});
