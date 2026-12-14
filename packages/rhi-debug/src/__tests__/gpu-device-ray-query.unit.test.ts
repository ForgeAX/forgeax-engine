import { describe, expect, it, vi } from 'vitest';
import {
  attachGpuDeviceRecorder,
  BLAS_INPUT_BUFFER_USAGE,
  buildFrameModel,
  decodeTape,
  openReplay,
  usesAccelerationStructures,
} from '../index';
import { createStubGpuDevice } from './helpers/stub-gpu-device';

interface RayQueryGpuDevice extends GPUDevice {
  createBlas(descriptor: unknown): { destroy(): void };
  createTlas(descriptor: unknown): { destroy(): void };
}

interface RayQueryCommandEncoder extends GPUCommandEncoder {
  buildAccelerationStructures(blas: readonly unknown[], tlas: readonly unknown[]): void;
}

function createMockRayQueryGpuDevice() {
  const raw = createStubGpuDevice({
    features: ['wgpu-ray-query'],
    limits: {
      maxBlasGeometryCount: 4,
      maxBlasPrimitiveCount: 1024,
      maxTlasInstanceCount: 16,
      maxAccelerationStructuresPerShaderStage: 2,
    },
  });
  const blasDestroys: ReturnType<typeof vi.fn>[] = [];
  const tlasDestroys: ReturnType<typeof vi.fn>[] = [];
  const nativeBuild = vi.fn();
  const createEncoder = raw.createCommandEncoder.bind(raw);
  Object.assign(raw, {
    createBlas: () => {
      const destroy = vi.fn();
      blasDestroys.push(destroy);
      return { destroy };
    },
    createTlas: () => {
      const destroy = vi.fn();
      tlasDestroys.push(destroy);
      return { destroy };
    },
    createCommandEncoder: (desc?: GPUCommandEncoderDescriptor) =>
      Object.assign(createEncoder(desc), {
        buildAccelerationStructures: nativeBuild,
      }),
  });
  return {
    device: raw as unknown as RayQueryGpuDevice,
    nativeBuild,
    blasDestroys,
    tlasDestroys,
  };
}

describe('attachGpuDeviceRecorder Ray Query (BLAS / TLAS) interception', () => {
  it('captures createBlas, createTlas, buildAccelerationStructures, TLAS bind groups, and destroy into .rhitape', async () => {
    const { device, nativeBuild, blasDestroys, tlasDestroys } = createMockRayQueryGpuDevice();
    const attached = await attachGpuDeviceRecorder(device);
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;
    const recorder = attached.value;

    const pending = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();

    const vertexBuffer = device.createBuffer({
      label: 'rq-vertices',
      size: 36,
      usage: BLAS_INPUT_BUFFER_USAGE,
    });
    const indexBuffer = device.createBuffer({
      label: 'rq-indices',
      size: 12,
      usage: BLAS_INPUT_BUFFER_USAGE,
    });
    const blas = device.createBlas({
      label: 'triangle-blas',
      geometries: [
        {
          vertexFormat: 'float32x3',
          vertexCount: 3,
          index: { format: 'uint32', count: 3 },
        },
      ],
    });
    const tlas = device.createTlas({ label: 'scene-tlas', maxInstances: 1 });

    const encoder = device.createCommandEncoder({ label: 'accel-build' }) as RayQueryCommandEncoder;
    encoder.buildAccelerationStructures(
      [
        {
          blas,
          geometries: [
            {
              vertexBuffer,
              firstVertex: 0,
              vertexStride: 12,
              index: { buffer: indexBuffer, firstIndex: 0 },
            },
          ],
        },
      ],
      [
        {
          tlas,
          instances: [
            {
              blas,
              transform: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]),
              customIndex: 3,
              mask: 0xff,
            },
          ],
        },
      ],
    );
    device.queue.submit([encoder.finish()]);

    const bgl = device.createBindGroupLayout({
      label: 'rq-bgl',
      entries: [
        {
          binding: 0,
          visibility: 4, // COMPUTE
          accelerationStructure: {},
        } as unknown as GPUBindGroupLayoutEntry,
      ],
    });
    device.createBindGroup({
      label: 'rq-bg',
      layout: bgl,
      entries: [{ binding: 0, resource: tlas as unknown as GPUBindingResource }],
    });

    tlas.destroy();
    blas.destroy();
    expect(tlasDestroys[0]).toHaveBeenCalledOnce();
    expect(blasDestroys[0]).toHaveBeenCalledOnce();
    expect(nativeBuild).toHaveBeenCalledOnce();

    (await recorder.frameBoundary()).unwrap();
    const captured = await pending;
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;

    const decoded = decodeTape(captured.value.bytes);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    expect(usesAccelerationStructures(decoded.value)).toBe(true);
    const bootKinds = decoded.value.bootstrap.map((b) => b.create.kind);
    expect(bootKinds).toContain('createBlas');
    expect(bootKinds).toContain('createTlas');
    const eventKinds = decoded.value.events.map((e) => e.kind);
    expect(eventKinds).toContain('buildAccelerationStructures');
    expect(eventKinds).toContain('createBindGroup');
    expect(eventKinds).toContain('destroyTlas');
    expect(eventKinds).toContain('destroyBlas');

    const model = buildFrameModel(decoded.value);
    const accelLabels = model.resources
      .filter((r) => r.kind === 'acceleration-structure')
      .map((r) => (r.descriptor as { desc?: { label?: string } } | null)?.desc?.label);
    expect(accelLabels).toEqual(['triangle-blas', 'scene-tlas']);
    await recorder.dispose();
  });

  it('seeds pre-capture idle BLAS/TLAS builds into bootstrap creates for mid-run captures', async () => {
    const { device } = createMockRayQueryGpuDevice();
    const attached = (await attachGpuDeviceRecorder(device)).unwrap();

    const vertexBuffer = device.createBuffer({ size: 36, usage: BLAS_INPUT_BUFFER_USAGE });
    const blas = device.createBlas({
      geometries: [{ vertexFormat: 'float32x3', vertexCount: 3 }],
    });
    const tlas = device.createTlas({ maxInstances: 1 });
    const setupEncoder = device.createCommandEncoder() as RayQueryCommandEncoder;
    setupEncoder.buildAccelerationStructures(
      [{ blas, geometries: [{ vertexBuffer, vertexStride: 12 }] }],
      [
        {
          tlas,
          instances: [
            {
              blas,
              transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
              customIndex: 0,
              mask: 0xff,
            },
          ],
        },
      ],
    );
    device.queue.submit([setupEncoder.finish()]);

    const bgl = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: 4,
          accelerationStructure: {},
        } as unknown as GPUBindGroupLayoutEntry,
      ],
    });
    const bg = device.createBindGroup({
      layout: bgl,
      entries: [{ binding: 0, resource: tlas as unknown as GPUBindingResource }],
    });
    const module = device.createShaderModule({ code: '@compute @workgroup_size(1) fn main() {}' });
    const pipeline = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
      compute: { module, entryPoint: 'main' },
    });

    // Now capture a later frame that dispatches against the pre-built TLAS without rebuilding it.
    const pending = attached.captureFrame();
    (await attached.frameBoundary()).unwrap();
    const frameEncoder = device.createCommandEncoder();
    const pass = frameEncoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(1);
    pass.end();
    device.queue.submit([frameEncoder.finish()]);
    (await attached.frameBoundary()).unwrap();

    const tape = decodeTape((await pending).unwrap().bytes).unwrap();
    expect(usesAccelerationStructures(tape)).toBe(true);
    const blasBoot = tape.bootstrap.find((entry) => entry.create.kind === 'createBlas');
    const tlasBoot = tape.bootstrap.find((entry) => entry.create.kind === 'createTlas');
    expect(blasBoot?.create).toMatchObject({
      kind: 'createBlas',
      build: { geometries: [{ vertexStride: 12 }] },
    });
    expect(tlasBoot?.create).toMatchObject({
      kind: 'createTlas',
      build: { instances: [{ customIndex: 0, mask: 0xff }] },
    });

    const replayDevice = createStubGpuDevice({
      features: ['wgpu-ray-query'],
      limits: {
        maxBlasGeometryCount: 4,
        maxBlasPrimitiveCount: 1024,
        maxTlasInstanceCount: 16,
        maxAccelerationStructuresPerShaderStage: 2,
      },
    });
    const session = (await openReplay(tape, replayDevice)).unwrap();
    const inspected = (await session.inspectWork(0, ['bindings'])).unwrap();
    expect(
      inspected.bindings?.find((entry) => entry.resourceKind === 'accelerationStructure'),
    ).toBeDefined();
    (await session.dispose()).unwrap();
    await attached.dispose();
  });

  it('does not synthesize createBlas or createTlas on standard WebGPU devices without Ray Query', async () => {
    const raw = createStubGpuDevice();
    const attached = (await attachGpuDeviceRecorder(raw)).unwrap();
    expect('createBlas' in raw).toBe(false);
    expect('createTlas' in raw).toBe(false);
    await attached.dispose();
  });
});
