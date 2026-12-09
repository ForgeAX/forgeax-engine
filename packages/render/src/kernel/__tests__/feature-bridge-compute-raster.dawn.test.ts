// Metal/Dawn GPU parity tests for the general Compute + Multi-Pass RenderFeature Bridge.
// Verifies declarative RenderFeature plans executing directly on KernelRenderGraph:
//   1. Compute pass (dispatchWorkgroups) writing storage buffer -> custom raster draw pass
//      reading that storage buffer -> real GPU pixel readback + zero steady-state recompile.
//   2. Multi-pass intermediate render target (graph-texture) -> second raster pass sampling it
//      -> texture readback pass on intermediate target.
//   3. Compute storage buffer -> copy pass -> buffer readback (plan.readbacks -> onBufferReadback).
//   4. Admission predicates (isKernelAdaptableRenderFeature / Plan / canAdaptRenderFeaturesToKernel).

import { World } from '@forgeax/engine-ecs';
import type { KernelAssetApi } from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { createFullscreenRenderFeature } from '../../features/fullscreen';
import type { RenderFeaturePlan } from '../../features/plan';
import type { RenderFeature } from '../../features/types';
import { adaptRenderFeatureToKernel } from '../feature-bridge';
import {
  canAdaptRenderFeaturesToKernel,
  isKernelAdaptableRenderFeature,
  isKernelAdaptableRenderFeaturePlan,
  KERNEL_ADAPTABLE_FEATURE_KEY,
} from '../feature-bridge-predicates';
import { createKernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

const COMPUTE_FILL_WGSL = /* wgsl */ `
struct FillParams {
  color: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_fill: FillParams;
@group(0) @binding(1) var<storage, read_write> out_buf: array<vec4<f32>>;

@compute @workgroup_size(1, 1, 1)
fn cs_fill(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x == 0u) {
    out_buf[0] = u_fill.color;
    out_buf[1] = vec4<f32>(u_fill.color.r * 0.5, u_fill.color.g * 0.5, u_fill.color.b * 0.5, 1.0);
  }
}
`;

const STORAGE_DRAW_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> palette: array<vec4<f32>>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
  var pts = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 3.0, -1.0),
    vec2<f32>(-1.0,  3.0),
  );
  var out: VsOut;
  out.pos = vec4<f32>(pts[vid], 0.0, 1.0);
  return out;
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return palette[0];
}
`;

const INTERMEDIATE_EMIT_WGSL = /* wgsl */ `
@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var pts = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 3.0, -1.0),
    vec2<f32>(-1.0,  3.0),
  );
  return vec4<f32>(pts[vid], 0.0, 1.0);
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.2, 0.8, 0.1, 1.0);
}
`;

const INTERMEDIATE_CONSUME_WGSL = /* wgsl */ `
@group(0) @binding(0) var mid_tex: texture_2d<f32>;
@group(0) @binding(1) var mid_smp: sampler;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
  var pts = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 3.0, -1.0),
    vec2<f32>(-1.0,  3.0),
  );
  var uvs = array<vec2<f32>, 3>(
    vec2<f32>(0.0, 1.0),
    vec2<f32>(2.0, 1.0),
    vec2<f32>(0.0, -1.0),
  );
  var out: VsOut;
  out.pos = vec4<f32>(pts[vid], 0.0, 1.0);
  out.uv = uvs[vid];
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c = textureSample(mid_tex, mid_smp, in.uv);
  // Swizzle G -> R and R -> B so pass-2 output is visibly distinct from pass-1 intermediate RT.
  return vec4<f32>(c.g, c.b, c.r, 1.0);
}
`;

function spawnBasicCameraWorld(): World {
  const world = new World();
  world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([0, 0, 4]) } },
      {
        component: Camera,
        data: {
          ...perspective({ fov: (55 * Math.PI) / 180, aspect: 1, near: 0.1, far: 100 }),
          clearColor: new Float32Array([0, 0, 0, 1]),
          tonemap: 0,
        },
      },
    )
    .unwrap();
  return world;
}

const createDawnKernel = () => createOwnedHeadlessKernelWithDevice({ validation: true });

describe('General Compute + Multi-Pass RenderFeature Bridge on Metal/Dawn GPU', () => {
  it('executes compute storage-buffer writes followed by custom raster draw and buffer copy/readback', async () => {
    const { kernel, native } = await createDawnKernel();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const world = spawnBasicCameraWorld();

    let activeColor: [number, number, number, number] = [0.9, 0.15, 0.25, 1.0];
    let submittedCount = 0;
    const readbackResults: { readonly tag: unknown; readonly bytes?: Uint8Array }[] = [];

    const feature: RenderFeature<{ readonly color: Float32Array }> = {
      identity: 'test.compute-storage-raster',
      placement: 'after-tonemap',
      extract() {
        return ok({ color: new Float32Array(activeColor) });
      },
      plan(data): ReturnType<RenderFeature<{ readonly color: Float32Array }>['plan']> {
        return ok({
          work: [
            {
              scope: 'frame',
              resources: [
                {
                  kind: 'compute-program',
                  name: 'fill-prog',
                  program: { wgsl: COMPUTE_FILL_WGSL, entryPoints: ['cs_fill'] },
                },
                {
                  kind: 'buffer',
                  name: 'fill-params',
                  size: 16,
                  usage: ['uniform', 'copy-dst'],
                  data: data.color,
                },
                {
                  kind: 'buffer',
                  name: 'palette-storage',
                  size: 32,
                  usage: ['storage', 'copy-src'],
                },
                {
                  kind: 'buffer',
                  name: 'palette-readback',
                  size: 32,
                  usage: ['map-read'],
                },
                {
                  kind: 'compute-bindings',
                  name: 'fill-bg',
                  program: 'fill-prog',
                  entries: [
                    { binding: 0, resource: 'fill-params' },
                    { binding: 1, resource: 'palette-storage' },
                  ],
                },
                {
                  kind: 'graphics-program',
                  name: 'draw-prog',
                  program: {
                    shader: STORAGE_DRAW_WGSL,
                    vertexLayout: 'none',
                    colorFormats: ['rgba8unorm'],
                  },
                },
                {
                  kind: 'graphics-bindings',
                  name: 'draw-bg',
                  program: 'draw-prog',
                  values: {
                    group: 0,
                    bufferBindings: [{ binding: 0, resource: 'palette-storage', access: 'read' }],
                  },
                },
              ],
              passes: [
                {
                  kind: 'compute',
                  name: 'fill-compute',
                  program: 'fill-prog',
                  bindings: 'fill-bg',
                  dispatches: [{ kind: 'direct', entryPoint: 'cs_fill', workgroups: [1, 1, 1] }],
                },
                {
                  kind: 'copy',
                  name: 'copy-to-readback',
                  copies: [
                    { source: 'palette-storage', destination: 'palette-readback', size: 32 },
                  ],
                },
                {
                  kind: 'raster',
                  name: 'draw-from-storage',
                  colorAttachments: [{ target: 'scene-color', loadOp: 'clear', storeOp: 'store' }],
                  draws: [
                    {
                      program: 'draw-prog',
                      bindings: ['draw-bg'],
                      vertexData: [],
                      vertexLayout: 'none',
                      draw: { kind: 'draw', vertexCount: 3, instanceCount: 1 },
                    },
                  ],
                },
              ],
            },
          ],
          readbacks: [{ resource: 'palette-readback', tag: 'palette-v1' }],
        });
      },
      onFrameSubmitted() {
        submittedCount += 1;
      },
      onBufferReadback(_data, result) {
        readbackResults.push(result);
      },
    };

    try {
      host.installRenderFeature(feature).unwrap();

      // Frame 1: compute writes red-dominant color -> raster draws it to scene-color
      host.renderWorld(world, { width: 32, height: 32, readbackTicketId: 8101 }).unwrap();
      expect(await native.popErrorScope()).toBeNull();
      const rb1 = (await host.readbackTicket(8101)).unwrap();
      const center = (16 * 32 + 16) * 4;
      expect(submittedCount).toBe(1);
      expect(rb1.pixels[center] ?? 0).toBeGreaterThan(200);
      expect(rb1.pixels[center + 1] ?? 0).toBeLessThan(60);
      expect(rb1.pixels[center + 2] ?? 0).toBeLessThan(90);

      // Frame 2: dynamic uniform change (green-dominant) updates GPU result without topology change
      activeColor = [0.1, 0.85, 0.2, 1.0];
      host.renderWorld(world, { width: 32, height: 32, readbackTicketId: 8102 }).unwrap();
      const rb2 = (await host.readbackTicket(8102)).unwrap();
      expect(submittedCount).toBe(2);
      expect(rb2.pixels[center] ?? 0).toBeLessThan(50);
      expect(rb2.pixels[center + 1] ?? 0).toBeGreaterThan(190);

      // Verify graph topology includes compute, copy-buffer, and custom raster passes
      const info = host.inspectGraph();
      const passNames = info?.passes.map((p) => p.name) ?? [];
      expect(passNames).toContain('test.compute-storage-raster.fill-compute');
      expect(passNames).toContain('test.compute-storage-raster.copy-to-readback.copy.0');
      expect(passNames).toContain('test.compute-storage-raster.draw-from-storage');

      // Direct bridge check: steady-state prepareForFrame returns false and resolves buffer readback.
      // Use a dedicated callback so host's async GPU readBuffer callbacks from frames 1-2 do not
      // mix with the direct bridge readback verification.
      const directReadbackResults: { readonly tag: unknown; readonly bytes?: Uint8Array }[] = [];
      const directFeature: RenderFeature<{ readonly color: Float32Array }> = {
        ...feature,
        onBufferReadback(_data, result) {
          directReadbackResults.push(result);
        },
      };
      const directAdapted = adaptRenderFeatureToKernel(
        directFeature,
        kernel.assets as KernelAssetApi,
        'rgba16float',
      );
      try {
        expect(directAdapted.prepareForFrame(world, 1, 32, 32)).toBe(true);
        expect(directAdapted.prepareForFrame(world, 2, 32, 32)).toBe(false);
        expect(directAdapted.getBufferId?.('palette-readback')).toBeDefined();
        await directAdapted.resolveBufferReadbacks?.(async (_bufId, size) => {
          const mockBytes = new Uint8Array(size);
          new Float32Array(mockBytes.buffer).set([0.1, 0.85, 0.2, 1.0, 0.05, 0.425, 0.1, 1.0]);
          return mockBytes;
        });
        expect(directReadbackResults).toHaveLength(1);
        expect(directReadbackResults[0]?.tag).toBe('palette-v1');
        expect(directReadbackResults[0]?.bytes?.byteLength).toBe(32);
      } finally {
        directAdapted.dispose();
      }
      // Host also resolves plan.readbacks asynchronously via kernel.assets.readBuffer.
      await expect.poll(() => readbackResults.length).toBeGreaterThanOrEqual(1);
      expect(readbackResults[0]?.tag).toBe('palette-v1');
      expect(readbackResults[0]?.bytes?.byteLength).toBe(32);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('executes multi-pass intermediate render targets (graph-texture) and intermediate texture readback', async () => {
    const { kernel, native } = await createDawnKernel();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const world = spawnBasicCameraWorld();

    const multiPassFeature: RenderFeature<undefined> = {
      identity: 'test.multipass-intermediate-rt',
      placement: 'after-tonemap',
      extract() {
        return ok(undefined);
      },
      plan() {
        return ok({
          work: [
            {
              scope: { view: 'main' },
              resources: [
                {
                  kind: 'graph-texture',
                  name: 'mid-color',
                  allocationKey: 'mid-color',
                  descriptor: {
                    format: 'rgba8unorm',
                    size: { width: 32, height: 32, depthOrArrayLayers: 1 },
                  },
                },
                {
                  kind: 'sampler',
                  name: 'mid-sampler',
                  descriptor: { magFilter: 'linear', minFilter: 'linear' },
                },
                {
                  kind: 'graphics-program',
                  name: 'emit-mid',
                  program: {
                    shader: INTERMEDIATE_EMIT_WGSL,
                    vertexLayout: 'none',
                    colorFormats: ['rgba8unorm'],
                  },
                },
                {
                  kind: 'graphics-program',
                  name: 'consume-mid',
                  program: {
                    shader: INTERMEDIATE_CONSUME_WGSL,
                    vertexLayout: 'none',
                    colorFormats: ['rgba8unorm'],
                  },
                },
                {
                  kind: 'graphics-bindings',
                  name: 'consume-bg',
                  program: 'consume-mid',
                  values: {
                    group: 0,
                    entries: [
                      { binding: 0, resource: 'mid-color' },
                      { binding: 1, resource: 'mid-sampler' },
                    ],
                  },
                },
              ],
              passes: [
                {
                  kind: 'raster',
                  name: 'pass-1-emit',
                  colorAttachments: [{ target: 'mid-color', loadOp: 'clear', storeOp: 'store' }],
                  draws: [
                    {
                      program: 'emit-mid',
                      bindings: [],
                      vertexData: [],
                      vertexLayout: 'none',
                      draw: { kind: 'draw', vertexCount: 3, instanceCount: 1 },
                    },
                  ],
                },
                {
                  kind: 'copy',
                  name: 'readback-mid',
                  copies: [],
                  textureReadbacks: [{ name: 'mid-snapshot', target: 'mid-color' }],
                },
                {
                  kind: 'raster',
                  name: 'pass-2-consume',
                  colorAttachments: [{ target: 'scene-color', loadOp: 'clear', storeOp: 'store' }],
                  sampledTargets: ['mid-color'],
                  draws: [
                    {
                      program: 'consume-mid',
                      bindings: ['consume-bg'],
                      vertexData: [],
                      vertexLayout: 'none',
                      draw: { kind: 'draw', vertexCount: 3, instanceCount: 1 },
                    },
                  ],
                },
              ],
            },
          ],
        });
      },
    };

    try {
      host.installRenderFeature(multiPassFeature).unwrap();
      host.renderWorld(world, { width: 32, height: 32, readbackTicketId: 8201 }).unwrap();

      // Pass 1 wrote (0.2, 0.8, 0.1, 1.0) to mid-color.
      // Pass 2 swizzled (G, B, R) -> (0.8, 0.1, 0.2, 1.0) into scene-color (~204, 25, 51).
      const rb = (await host.readbackTicket(8201)).unwrap();
      const center = (16 * 32 + 16) * 4;
      expect(rb.pixels[center] ?? 0).toBeGreaterThan(185);
      expect(rb.pixels[center + 1] ?? 0).toBeLessThan(45);
      expect(rb.pixels[center + 2] ?? 0).toBeGreaterThan(30);
      expect(rb.pixels[center + 2] ?? 0).toBeLessThan(75);

      const passNames = host.inspectGraph()?.passes.map((p) => p.name) ?? [];
      expect(passNames).toContain('test.multipass-intermediate-rt.main.pass-1-emit');
      expect(passNames).toContain(
        'test.multipass-intermediate-rt.main.readback-mid.readback.mid-snapshot',
      );
      expect(passNames).toContain('test.multipass-intermediate-rt.main.pass-2-consume');
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('classifies fullscreen, general compute/raster, and unsupported legacy features accurately', () => {
    const fsFeature = createFullscreenRenderFeature({
      identity: 'pred.fullscreen',
      source: INTERMEDIATE_EMIT_WGSL,
    });
    const computeFeature: RenderFeature<undefined> = {
      identity: 'pred.compute',
      extract: () => ok(undefined),
      plan: () => ok({ work: [] }),
    };
    const optedOut = {
      ...computeFeature,
      identity: 'pred.opted-out',
      [KERNEL_ADAPTABLE_FEATURE_KEY]: false,
    };
    const legacyMaterialFeature: RenderFeature<undefined> = {
      identity: 'pred.legacy-mat',
      requiredMaterialShaders: ['vfx/billboard'],
      extract: () => ok(undefined),
      plan: () => ok({ work: [] }),
    };

    expect(isKernelAdaptableRenderFeature(fsFeature)).toBe(true);
    expect(isKernelAdaptableRenderFeature(computeFeature)).toBe(true);
    expect(isKernelAdaptableRenderFeature(optedOut)).toBe(false);
    expect(isKernelAdaptableRenderFeature(legacyMaterialFeature)).toBe(false);
    expect(canAdaptRenderFeaturesToKernel([fsFeature, computeFeature])).toBe(true);
    expect(canAdaptRenderFeaturesToKernel([fsFeature, legacyMaterialFeature])).toBe(false);
    expect(canAdaptRenderFeaturesToKernel(undefined)).toBe(true);

    const validPlan: RenderFeaturePlan = {
      work: [
        {
          scope: 'frame',
          resources: [
            { kind: 'buffer', name: 'b', size: 16, usage: ['storage'] },
            {
              kind: 'compute-program',
              name: 'p',
              program: { wgsl: COMPUTE_FILL_WGSL, entryPoints: ['cs_fill'] },
            },
          ],
          passes: [],
        },
      ],
    };
    const pendingPlan: RenderFeaturePlan = {
      pendingSource: { resource: 'x', reason: 'loading' },
      work: [],
    };
    expect(isKernelAdaptableRenderFeaturePlan(validPlan)).toBe(true);
    expect(isKernelAdaptableRenderFeaturePlan(pendingPlan)).toBe(false);
    expect(adaptRenderFeatureToKernel.isAdaptable(computeFeature)).toBe(true);
    expect(adaptRenderFeatureToKernel.canAdaptAll([fsFeature, computeFeature])).toBe(true);
    expect(adaptRenderFeatureToKernel.isPlanAdaptable(validPlan)).toBe(true);
    expect(adaptRenderFeatureToKernel.ADAPTABLE_KEY).toBe(KERNEL_ADAPTABLE_FEATURE_KEY);
  });
});
