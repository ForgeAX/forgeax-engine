import type { KernelPipelineTargets } from '@forgeax/engine-render-kernel';
import { expect, it } from 'vitest';
import { CloudGpuFixture } from '../cloud/__tests__/cloud-mode0-kernels.fixture';
import { cloudFrame, volumeLayer } from '../cloud/__tests__/volume.fixture';
import { cloudDepthWgsl, cloudTraceWgsl } from '../cloud/kernel-wgsl';
import { CLOUD_FOG_FLOATS, CLOUD_LIGHT_FLOATS } from '../cloud/lighting/lighting';
import { CloudFrameUniform, captureCloudCamera } from '../cloud/tracing/frame';
import { cloudPixelOffset, cloudViewLayout } from '../cloud/tracing/view';

async function depthDevice() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  if (process.env.FORGEAX_CLOUD_REQUIRE_HARDWARE === '1') {
    const { vendor, architecture, device, isFallbackAdapter } = adapter.info;
    expect(isFallbackAdapter).toBe(false);
    process.stdout.write(
      `cloud-depth-hardware ${JSON.stringify({ vendor, architecture, device, isFallbackAdapter })}\n`,
    );
  }
  return adapter.requestDevice();
}

it('preserves reverse Z extrema and checker parity through odd edge footprints', async () => {
  const device = await depthDevice();
  const gpu = new CloudGpuFixture(device);
  try {
    const { checker, half, minMax: quarter } = await depthInputs(gpu, 5, 3, 16);
    const codes = async (tex: GPUTexture) => Array.from(await gpu.read(tex), (d) => 16 * d);
    expect(await codes(checker)).toEqual([1, 9, 5, 12, 13, 15]);
    expect(await codes(half)).toEqual([1, 7, 3, 9, 5, 10, 11, 12, 13, 14, 15, 15]);
    expect(await codes(quarter)).toEqual([1, 14, 5, 15]);
  } finally {
    gpu.dispose();
    device.destroy();
  }
});

// Use a unique, exact binary fraction for every scene pixel. The last
// quarter-resolution column and row cover only one source pixel on that axis.
const width = 49;
const height = 13;
const near = 1;
const denominator = 1024;
const sceneZ = (x: number, y: number) => (1 + x + width * y) / denominator;

async function depthInputs(gpu: CloudGpuFixture, w: number, h: number, denom: number) {
  const scene = gpu.target(w, h, 'depth32float');
  const checker = gpu.target(Math.ceil(w / 2), Math.ceil(h / 2), 'depth32float');
  const half = gpu.target(checker.width, checker.height, 'rg16float');
  const minMax = gpu.target(Math.ceil(w / 4), Math.ceil(h / 4), 'rg16float');
  await gpu.draw(
    `
    @vertex fn vs_main(@builtin(vertex_index)i:u32)->@builtin(position)vec4f {
      let p = vec2f(f32((i<<1u)&2u),f32(i&2u));
      return vec4f(p*2.0-1.0,0.0,1.0);
    }
    @fragment fn fs_main(@builtin(position)p:vec4f)->@builtin(frag_depth)f32 {
      return (1.0 + floor(p.x) + ${w}.0*floor(p.y))/${denom}.0;
    }`,
    {},
    [],
    scene,
  );
  await gpu.draw(cloudDepthWgsl('checker'), { 1: scene.createView() }, [], checker);
  await gpu.draw(cloudDepthWgsl('half'), { 1: scene.createView() }, [half]);
  await gpu.draw(cloudDepthWgsl('quarter'), { 1: half.createView() }, [minMax]);
  return { scene, checker, half, minMax };
}

function expectedDepthRange(
  x: number,
  y: number,
  mode: number,
  scale: number,
  minMax: boolean,
  ox: number,
  oy: number,
): readonly [number, number] {
  // CPU oracle from the original 49x13 scene. In CS mode 0 the min/max
  // footprint is the same 4x4 tile in all phases, including partial tiles.
  let farZ: number, nearZ: number;
  if (minMax) {
    farZ = sceneZ(x * 4, y * 4);
    nearZ = sceneZ(Math.min(width - 1, x * 4 + 3), Math.min(height - 1, y * 4 + 3));
  } else if (mode === 0 || mode === 1) {
    const cx = mode === 0 ? Math.min(24, 2 * x + ox) : x;
    const cy = mode === 0 ? Math.min(6, 2 * y + oy) : y;
    const pick = (cx + cy) % 2;
    farZ = nearZ = sceneZ(Math.min(width - 1, cx * 2 + pick), Math.min(height - 1, cy * 2 + pick));
  } else if (mode === 2) {
    // The scene texture is full-size, but the UE source coordinate is
    // capped at (width-1,height-1)/4. At scale 0.4 the second x tap
    // distinguishes the float32 stride of 12 from the old stride of 8.
    const step = scale === 1 ? 4 : 12;
    farZ = nearZ = sceneZ(Math.min(12, x * step + ox), Math.min(3, y * step + oy));
  } else {
    farZ = nearZ = sceneZ(x, y);
  }
  return [farZ, nearZ];
}

async function traceDepth(
  gpu: CloudGpuFixture,
  inputs: Awaited<ReturnType<typeof depthInputs>>,
  compute: boolean,
  mode: number,
  scale: number,
  submitted: number,
) {
  const layer = volumeLayer({}, { mode, scale });
  const layout = cloudViewLayout([width, height], layer.rendering);
  const [w, h] = layout.trace;
  const minMax = compute && mode === 0;
  const source = minMax ? inputs.minMax : mode < 2 ? inputs.checker : inputs.scene;
  // A perspective camera facing +Y. All rays meet the shell, but all geometry
  // is in front of its 5 km entry. Mode 2 alone ignores the opaque cut.
  const original = cloudFrame();
  const viewProj = new Float32Array([1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, near, 0]);
  const frame = { ...original, width, height, camera: { ...original.camera, near, viewProj } };
  const ubo = new CloudFrameUniform();
  const offset = cloudPixelOffset(mode, submitted);
  expect(
    ubo.write(frame, layer, {
      camera: captureCloudCamera(frame, new Float32Array(16)),
      layout,
      offset,
      noiseFrame: submitted,
      previous: undefined,
      previousSize: undefined,
      forward: false,
      emptySpace: false,
    }),
  ).toBe(true);
  const code = cloudTraceWgsl(
    layer.material,
    { compute, minMax, direct: false, emptySpace: false },
    {} as KernelPipelineTargets,
  );
  const usage = compute ? GPUTextureUsage.STORAGE_BINDING : 0;
  const color = gpu.target(w, h, 'rgba16float', usage);
  const depth = gpu.target(w, h, 'rgba16float', usage);
  const neutral = gpu.color(1, 1, [0, 0, 0, 1]).createView();
  const resources: Record<number, GPUBindingResource> = {
    0: gpu.uniform(ubo.bytes),
    1: source.createView(),
    2: neutral,
    10: gpu.uniform(new Uint8Array(CLOUD_LIGHT_FLOATS * Float32Array.BYTES_PER_ELEMENT)),
    11: neutral,
    12: neutral,
    13: gpu.device.createSampler(),
    16: gpu.uniform(new Uint8Array(CLOUD_FOG_FLOATS * Float32Array.BYTES_PER_ELEMENT)),
    32: gpu.uniform(layer.material.parameters),
  };
  if (compute) {
    const device = gpu.device;
    resources[5] = color.createView();
    resources[6] = depth.createView();
    if (minMax) resources[7] = gpu.target(w, h, 'rgba16float', usage).createView();
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code }), entryPoint: 'cs_main' },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: Object.entries(resources).map(([binding, resource]) => ({
        binding: Number(binding),
        resource,
      })),
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    pass.end();
    device.queue.submit([encoder.finish()]);
  } else {
    await gpu.draw(code, resources, [color, depth]);
  }
  const values = await gpu.read(depth);
  const [ox, oy] = offset;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [farZ, nearZ] = expectedDepthRange(x, y, mode, scale, minMax, ox, oy);
      const shift = mode === 0 ? 0.5 : 0;
      const dx = layout.reconstruct ? (ox - shift) / layout.reconstruct[0] : 0;
      const dy = layout.reconstruct ? (oy - shift) / layout.reconstruct[1] : 0;
      const distance =
        near * 0.001 * Math.hypot(1, 2 * ((x + 0.5) / w + dx) - 1, 2 * ((y + 0.5) / h + dy) - 1);
      const base = (y * w + x) * 4;
      if (mode === 2) {
        // Mode 2 writes the unoccluded cloud front, not the foreground surface.
        expect(values[base]).toBeGreaterThan(distance / farZ);
      }
      const expected = [
        mode === 2 ? undefined : distance / farZ,
        distance / farZ,
        compute ? distance / nearZ : 0,
        compute ? distance / farZ : 0,
      ];
      for (const [channel, want] of expected.entries()) {
        if (want === undefined) continue;
        const got = values[base + channel] as number;
        const label = `mode=${mode} compute=${compute} phase=${offset} pixel=(${x},${y}) channel=${channel} actual=${got} expected=${want}`;
        // One binary16 unit of relative precision. Even the closest distinct
        // depth codes in the input ramp differ by more than one such unit.
        expect(Math.abs(got - want), label).toBeLessThanOrEqual(want * 2 ** -10);
      }
    }
}

it('reads actual PS and CS trace distances at every odd-sized tile and all four VRT 0 phases', async () => {
  const device = await depthDevice();
  const gpu = new CloudGpuFixture(device);
  device.pushErrorScope('validation');
  try {
    const inputs = await depthInputs(gpu, width, height, denominator);
    for (const compute of [true, false]) {
      for (let i = 0; i < 4; i++) await traceDepth(gpu, inputs, compute, 0, 1, i);
      await traceDepth(gpu, inputs, compute, 1, 1, 0);
      await traceDepth(gpu, inputs, compute, 2, 1, 9);
      await traceDepth(gpu, inputs, compute, 2, 0.4, 15);
      await traceDepth(gpu, inputs, compute, 3, 1, 0);
    }
  } finally {
    const validation = await device.popErrorScope();
    gpu.dispose();
    device.destroy();
    expect(validation, validation?.message).toBeNull();
  }
}, 60000);
