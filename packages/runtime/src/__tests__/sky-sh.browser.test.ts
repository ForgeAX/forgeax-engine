import { halfFloat } from '@forgeax/engine-math';
import { SKY_SH_WGSL } from '@forgeax/engine-shader';
import type { Result } from '@forgeax/engine-types';
import { shaderSourceDescriptor } from '@forgeax/engine-types';
import type { RhiError } from '@forgeax/engine-types/internal/rhi';
import { expect, it } from 'vitest';
import {
  createShaderModule,
  createShaderModuleImmediate,
  disposeDevice,
  rhi,
} from '../../../../scripts/test/webgpu-test-harness';

class DeviceScope {
  private readonly disposers: (() => void)[] = [];
  private readonly children: DeviceScope[] = [];
  static create(_id: number, _label: string): DeviceScope {
    return new DeviceScope();
  }
  createChild(_label: string): DeviceScope {
    const child = new DeviceScope();
    this.children.push(child);
    return child;
  }
  _adopt<T>(_kind: string, resource: T, destroy: (res: T) => void): T {
    this.disposers.push(() => destroy(resource));
    return resource;
  }
  dispose(): void {
    for (let i = this.children.length - 1; i >= 0; i--) this.children[i]?.dispose();
    this.children.length = 0;
    for (let i = this.disposers.length - 1; i >= 0; i--) this.disposers[i]?.();
    this.disposers.length = 0;
  }
}

import type {
  BindGroupEntry,
  BindGroupLayoutEntry,
  Buffer,
  ComputePipeline,
  RenderPipeline,
  RhiCommandEncoder,
  RhiDevice,
  Sampler,
  ShaderModule,
  TextureView,
} from './test-rhi-types.fixture';

const PACKED_VECTORS = 7;
const SKY_SH_BYTES = PACKED_VECTORS * 16;
const TILE_COUNT = 6 * 16 * 16;
const REDUCE_WIDTH = 32;
const STAGE_FRAGMENT = 0x2;
const STAGE_COMPUTE = 0x4;

function constantSkySh(radiance: readonly [number, number, number]): Float32Array {
  const coefficients = new Float32Array(SKY_SH_BYTES / 4);
  coefficients[3] = radiance[0];
  coefficients[7] = radiance[1];
  coefficients[11] = radiance[2];
  return coefficients;
}

type SkyShModuleFactory = (desc: {
  readonly label?: string | undefined;
  readonly code: string;
}) => Result<ShaderModule, RhiError>;

interface SkyShPipeline<T> {
  readonly pipeline: T;
  readonly bindings: ReturnType<RhiDevice['createBindGroupLayout']> extends { unwrap(): infer L }
    ? L
    : never;
}

function createLayout(device: RhiDevice, label: string, entries: BindGroupLayoutEntry[]) {
  const bindings = device.createBindGroupLayout({ label, entries }).unwrap();
  return {
    bindings,
    layout: device.createPipelineLayout({ bindGroupLayouts: [bindings] }).unwrap(),
  };
}

function projectionEntries(visibility: number): BindGroupLayoutEntry[] {
  return [
    { binding: 0, visibility, texture: { sampleType: 'float', viewDimension: 'cube' } },
    { binding: 1, visibility, sampler: { type: 'filtering' } },
    { binding: 2, visibility, buffer: { type: 'uniform', minBindingSize: 16 } },
  ];
}

function prepareSkyShProjection(
  device: RhiDevice,
  scope: DeviceScope,
  scratchScope: DeviceScope,
  source: TextureView,
  sampler: Sampler,
  cameraCube: boolean,
  compile: SkyShModuleFactory,
  useCompute = device.caps.compute && device.caps.storageBuffer,
): { readonly coefficients: Buffer; record(encoder: RhiCommandEncoder): void } {
  const module = compile(shaderSourceDescriptor(SKY_SH_WGSL, 'sky-sh')).unwrap();
  const compute = useCompute && device.caps.compute && device.caps.storageBuffer;
  const allocBuffer = (owner: DeviceScope, label: string, size: number, usage: number): Buffer => {
    const value = device.createBuffer({ label, size, usage }).unwrap();
    owner._adopt('buffer', value, (buf) => {
      device.destroyBuffer(buf).unwrap();
    });
    return value;
  };
  const parameters = allocBuffer(
    scratchScope,
    'sky-sh-projection-parameters',
    16,
    GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  );
  device.queue.writeBuffer(parameters, 0, new Uint32Array([Number(cameraCube), 0, 0, 0])).unwrap();
  const inputs: BindGroupEntry[] = [
    { binding: 0, resource: { kind: 'textureView', value: source } },
    { binding: 1, resource: { kind: 'sampler', value: sampler } },
    { binding: 2, resource: { kind: 'buffer', value: { buffer: parameters } } },
  ];
  const coefficients = allocBuffer(
    scope,
    'sky-sh-coefficients',
    SKY_SH_BYTES,
    GPUBufferUsage.UNIFORM |
      GPUBufferUsage.COPY_SRC |
      (compute ? GPUBufferUsage.STORAGE : GPUBufferUsage.COPY_DST),
  );

  if (compute) {
    const scratchEntry: BindGroupLayoutEntry = {
      binding: 4,
      visibility: STAGE_COMPUTE,
      buffer: { type: 'storage', minBindingSize: SKY_SH_BYTES * TILE_COUNT },
    };
    const makeCompute = (
      label: string,
      entryPoint: string,
      entries: BindGroupLayoutEntry[],
    ): SkyShPipeline<ComputePipeline> => {
      const { bindings, layout } = createLayout(device, label, entries);
      const pipeline = device
        .createComputePipeline({ label, layout, compute: { module, entryPoint } })
        .unwrap();
      return { pipeline, bindings };
    };
    const project = makeCompute('sky-sh-project', 'sky_sh_compute_project', [
      ...projectionEntries(STAGE_COMPUTE),
      scratchEntry,
    ]);
    const reduce = makeCompute('sky-sh-reduce', 'sky_sh_compute_reduce', [
      scratchEntry,
      {
        binding: 5,
        visibility: STAGE_COMPUTE,
        buffer: { type: 'storage', minBindingSize: SKY_SH_BYTES },
      },
    ]);
    const scratch = allocBuffer(
      scratchScope,
      'sky-sh-partials',
      SKY_SH_BYTES * TILE_COUNT,
      GPUBufferUsage.STORAGE,
    );
    const projectGroup = device
      .createBindGroup({
        label: 'sky-sh-project',
        layout: project.bindings,
        entries: [
          ...inputs,
          { binding: 4, resource: { kind: 'buffer', value: { buffer: scratch } } },
        ],
      })
      .unwrap();
    const reduceGroup = device
      .createBindGroup({
        label: 'sky-sh-reduce',
        layout: reduce.bindings,
        entries: [
          { binding: 4, resource: { kind: 'buffer', value: { buffer: scratch } } },
          { binding: 5, resource: { kind: 'buffer', value: { buffer: coefficients } } },
        ],
      })
      .unwrap();
    return {
      coefficients,
      record(encoder) {
        const p = encoder.beginComputePass({ label: 'sky-sh-project' });
        p.setPipeline(project.pipeline);
        p.setBindGroup(0, projectGroup);
        p.dispatchWorkgroups(Math.ceil((PACKED_VECTORS * TILE_COUNT) / 64));
        p.end();
        const r = encoder.beginComputePass({ label: 'sky-sh-reduce' });
        r.setPipeline(reduce.pipeline);
        r.setBindGroup(0, reduceGroup);
        r.dispatchWorkgroups(1);
        r.end();
      },
    };
  }

  const projLayout = createLayout(device, 'sky-sh-project', projectionEntries(STAGE_FRAGMENT));
  const redLayout = createLayout(device, 'sky-sh-reduce', [
    {
      binding: 3,
      visibility: STAGE_FRAGMENT,
      texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
    },
  ]);
  const makeRaster = (
    label: string,
    entryPoint: string,
    { bindings, layout }: typeof projLayout,
  ): SkyShPipeline<RenderPipeline> => ({
    pipeline: device
      .createRenderPipeline({
        label,
        layout,
        vertex: { module, entryPoint: 'sky_sh_fullscreen' },
        fragment: { module, entryPoint, targets: [{ format: 'rgba32float' }] },
      })
      .unwrap(),
    bindings,
  });
  const project = makeRaster('sky-sh-project', 'sky_sh_project', projLayout);
  const reduce = makeRaster('sky-sh-reduce', 'sky_sh_reduce', redLayout);
  const finish = makeRaster('sky-sh-finish', 'sky_sh_finish', redLayout);
  const rasterTarget = (label: string, height: number) => {
    const texture = device
      .createTexture({
        label,
        size: { width: PACKED_VECTORS, height, depthOrArrayLayers: 1 },
        format: 'rgba32float',
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC,
      })
      .unwrap();
    scratchScope._adopt('texture', texture, (tex) => {
      device.destroyTexture(tex).unwrap();
    });
    return { texture, view: device.createTextureView(texture, { dimension: '2d' }).unwrap() };
  };
  const projected = rasterTarget('sky-sh-partials', TILE_COUNT);
  const reduced = rasterTarget('sky-sh-subtotals', Math.ceil(TILE_COUNT / REDUCE_WIDTH));
  const packed = rasterTarget('sky-sh-packed', 1);
  const steps = [
    { label: 'sky-sh-project', pipeline: project, target: projected.view, entries: inputs },
    {
      label: 'sky-sh-reduce-0',
      pipeline: reduce,
      target: reduced.view,
      entries: [{ binding: 3, resource: { kind: 'textureView' as const, value: projected.view } }],
    },
    {
      label: 'sky-sh-reduce-1',
      pipeline: finish,
      target: packed.view,
      entries: [{ binding: 3, resource: { kind: 'textureView' as const, value: reduced.view } }],
    },
  ].map(({ entries, ...step }) => ({
    ...step,
    bindGroup: device
      .createBindGroup({ label: step.label, layout: step.pipeline.bindings, entries })
      .unwrap(),
  }));
  return {
    coefficients,
    record(encoder) {
      for (const step of steps) {
        const pass = encoder.beginRenderPass({
          label: step.label,
          colorAttachments: [
            {
              view: step.target,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
            },
          ],
        });
        pass.setPipeline(step.pipeline.pipeline);
        pass.setBindGroup(0, step.bindGroup);
        pass.draw(3);
        pass.end();
      }
      encoder.copyTextureToBuffer(
        { texture: packed.texture },
        { buffer: coefficients },
        { width: PACKED_VECTORS, height: 1, depthOrArrayLayers: 1 },
      );
    },
  };
}

const normals = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
  [1, 1, 0],
  [-1, -1, 0],
  [0, 1, 1],
  [0, -1, -1],
  [1, 0, 1],
  [-1, 0, -1],
] as const;

it('stores constant radiance in the three constant lanes of the 112-byte polynomial', () => {
  expect(SKY_SH_BYTES).toBe(112);
  const packed = constantSkySh([0.25, 1, 2]);
  expect(packed.byteLength).toBe(112);
  expect(Array.from(packed).filter((lane) => lane !== 0)).toEqual([0.25, 1, 2]);
  expect([packed[3], packed[7], packed[11]]).toEqual([0.25, 1, 2]);
});

it.each([
  'compute',
  'raster',
] as const)('%s projects constant and directional cube radiance into a packed diffuse polynomial', async (mode) => {
  const raster = mode === 'raster';
  const adapter = (await rhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const scope = DeviceScope.create(0, 'sky-sh-test');
  try {
    expect(device.caps.compute).toBe(true);
    (await createShaderModule(device, { code: SKY_SH_WGSL, label: 'sky-sh-validation' })).unwrap();
    const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' }).unwrap();
    const side = 17;
    const cube = device
      .createTexture({
        label: 'sky-sh-oracle-cube',
        size: { width: side, height: side, depthOrArrayLayers: 6 },
        format: 'rgba16float',
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      })
      .unwrap();
    const view = device.createTextureView(cube, { dimension: 'cube', arrayLayerCount: 6 }).unwrap();
    const output = device
      .createTexture({
        label: 'sky-sh-uniform-consumer',
        size: { width: normals.length, height: 1, depthOrArrayLayers: 1 },
        format: 'rgba32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      })
      .unwrap();
    const target = device.createTextureView(output, { dimension: '2d' }).unwrap();
    const consumer = createShaderModuleImmediate(device, {
      code: `${SKY_SH_WGSL}
@group(0) @binding(6) var<uniform> packed: SkyShPolynomial;
@fragment fn evaluateUniform(@builtin(position) position: vec4f) -> @location(0) vec4f {
  var n = vec3f(1.0, 0.0, 0.0);
  switch u32(position.x) {
    ${normals.map((n, i) => `case ${i}u: { n = vec3f(${n.map((x) => x.toFixed(1)).join(', ')}); }`).join(' ')}
    default: {}
  }
  return vec4f(evaluateSkyPolynomial(packed, normalize(n)), 0.0);
}`,
    }).unwrap();
    const layout = device
      .createBindGroupLayout({
        entries: [
          { binding: 6, visibility: 2, buffer: { type: 'uniform', minBindingSize: SKY_SH_BYTES } },
        ],
      })
      .unwrap();
    const pipeline = device
      .createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap(),
        vertex: { module: consumer, entryPoint: 'sky_sh_fullscreen' },
        fragment: {
          module: consumer,
          entryPoint: 'evaluateUniform',
          targets: [{ format: 'rgba32float' }],
        },
      })
      .unwrap();
    const readback = device
      .createBuffer({
        size: normals.length * 16,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      })
      .unwrap();
    const scratch = scope.createChild('projection');

    for (const directional of [false, true]) {
      const sideScale = 2 / side;
      const expected = new Float64Array(normals.length * 4);
      let totalWeight = 0;
      for (let face = 0; face < 6; face++) {
        const data = new Uint16Array(side * 128);
        for (let y = 0; y < side; y++) {
          for (let x = 0; x < side; x++) {
            const u = (x + 0.5) * sideScale - 1;
            const v = (y + 0.5) * sideScale - 1;
            const direction = [
              [1, -v, -u],
              [-1, -v, u],
              [u, 1, v],
              [u, -1, -v],
              [u, -v, 1],
              [-u, -v, -1],
            ] as const;
            const xyz = direction[face];
            if (xyz === undefined) throw new Error('invalid cube face');
            const length = Math.hypot(...xyz);
            const nx = xyz[0] / length;
            const ny = xyz[1] / length;
            const nz = xyz[2] / length;
            const colors = directional
              ? [
                  2 - 0.75 * nx - 0.25 * nx * ny + 0.8 * (nx * nx - ny * ny),
                  3 - ny + 0.5 * (3 * nz * nz - 1) + 0.4 * ny * nz,
                  4 + 1.5 * nz - 0.7 * nx * nz,
                ]
              : [0.25, 1, 2];
            const encoded = colors.map(halfFloat.f32ToF16);
            data.set([...encoded, 0x3c00], y * 128 + x * 4);
            const weight = 1 / length ** 3;
            totalWeight += weight;
            // SH addition theorem for the cosine-convolved first three bands.
            // The common 4pi factor cancels against the total solid angle.
            normals.forEach(([tx, ty, tz], i) => {
              const cosine = (nx * tx + ny * ty + nz * tz) / Math.hypot(tx, ty, tz);
              const kernel = 1 + 2 * cosine + (5 / 8) * (3 * cosine * cosine - 1);
              encoded.forEach((color, channel) => {
                const lane = i * 4 + channel;
                expected[lane] =
                  (expected[lane] ?? 0) + halfFloat.f16ToF32(color) * kernel * weight;
              });
            });
          }
        }
        device.queue
          .writeTexture(
            { texture: cube, origin: { x: 0, y: 0, z: face } },
            data,
            { bytesPerRow: 256, rowsPerImage: side },
            { width: side, height: side, depthOrArrayLayers: 1 },
          )
          .unwrap();
      }

      const projection = prepareSkyShProjection(
        device,
        scope,
        scratch,
        view,
        sampler,
        false,
        (descriptor) => createShaderModuleImmediate(device, descriptor),
        !raster,
      );
      const encoder = device.createCommandEncoder().unwrap();
      projection.record(encoder);
      const group = device
        .createBindGroup({
          layout,
          entries: [
            {
              binding: 6,
              resource: { kind: 'buffer', value: { buffer: projection.coefficients } },
            },
          ],
        })
        .unwrap();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: target,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
      encoder.copyTextureToBuffer(
        { texture: output },
        { buffer: readback },
        { width: normals.length, height: 1, depthOrArrayLayers: 1 },
      );
      device.queue.submit([encoder.finish().unwrap()]).unwrap();
      const mapped = (await readback.mapAsync(GPUBufferUsage.MAP_READ)).unwrap();
      const actual = new Float32Array(mapped.getMappedRange().unwrap());
      expected.forEach((value, i) => {
        const reference = Math.max(value / totalWeight, 0);
        expect(actual[i], `irradiance lane ${i}`).toBeCloseTo(reference, 4);
      });
      mapped.unmap();
    }

    device.destroyBuffer(readback).unwrap();
    device.destroyTexture(cube).unwrap();
    device.destroyTexture(output).unwrap();
  } finally {
    await device.queue.onSubmittedWorkDone();
    scope.dispose();
    disposeDevice(device);
  }
});
