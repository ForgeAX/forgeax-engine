import type {
  BindGroup,
  BindGroupLayout,
  RenderPipeline,
  Result,
  RhiDevice,
  RhiError,
  RhiRenderPassEncoder,
} from '@forgeax/engine-rhi';
import type { RenderSystemInternals } from '../record/render-context';
import type { RenderTargetPhysical } from './physical';

/**
 * A multisampled target's sampled depth: sample 0 of each pixel, written into a
 * single-sample depth after every scene write, as WebGL's framebuffer blit
 * resolves a depth attachment. Receivers read it as they read any target depth.
 */
const SOURCE = `
@group(0) @binding(0) var depth: texture_depth_multisampled_2d;
@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fragment(@builtin(position) position: vec4f) -> @builtin(frag_depth) f32 {
  return textureLoad(depth, vec2i(position.xy), 0);
}`;

/** The single-sample depth a resolve writes and receivers sample. */
export const RESOLVED_DEPTH_FORMAT = 'depth32float' as const;

interface DepthResolvePrograms {
  readonly layout: BindGroupLayout;
  readonly pipeline: RenderPipeline;
}

const programs = new WeakMap<RhiDevice, DepthResolvePrograms>();
const bindings = new WeakMap<RenderTargetPhysical, BindGroup>();

function value<T>(result: Result<T, RhiError>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

function depthResolvePrograms(
  internals: Pick<RenderSystemInternals, 'immediateShaderModuleFactory'>,
  device: RhiDevice,
): DepthResolvePrograms {
  const existing = programs.get(device);
  if (existing !== undefined) return existing;
  const factory = internals.immediateShaderModuleFactory;
  if (factory === undefined) throw new Error('A depth resolve needs the immediate shader factory');
  const module = value(factory.createShaderModule({ code: SOURCE, label: 'target-depth-resolve' }));
  const layout = value(
    device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: 2,
          texture: { sampleType: 'depth', viewDimension: '2d', multisampled: true },
        },
      ],
    }),
  );
  const pipeline = value(
    device.createRenderPipeline({
      label: 'target-depth-resolve',
      layout: value(device.createPipelineLayout({ bindGroupLayouts: [layout] })),
      vertex: { module, entryPoint: 'vertex', buffers: [] },
      fragment: { module, entryPoint: 'fragment', targets: [] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: {
        format: RESOLVED_DEPTH_FORMAT,
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
    }),
  );
  const created = { layout, pipeline };
  programs.set(device, created);
  return created;
}

/** Draw the resolve into a pass whose depth attachment is `physical.depthResolve.attachment`. */
export function encodeTargetDepthResolve(
  pass: RhiRenderPassEncoder,
  internals: Pick<RenderSystemInternals, 'immediateShaderModuleFactory'>,
  physical: RenderTargetPhysical,
): void {
  const resolve = physical.depthResolve;
  if (resolve === undefined) throw new Error('A depth resolve needs its resolved depth');
  const { layout, pipeline } = depthResolvePrograms(internals, physical.device);
  let group = bindings.get(physical);
  if (group === undefined) {
    group = value(
      physical.device.createBindGroup({
        layout,
        entries: [{ binding: 0, resource: { kind: 'textureView', value: resolve.source } }],
      }),
    );
    bindings.set(physical, group);
  }
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  pass.draw(3);
}
