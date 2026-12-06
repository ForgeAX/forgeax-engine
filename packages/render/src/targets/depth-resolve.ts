import type {
  BindGroup,
  BindGroupLayout,
  RenderPipeline,
  RhiDevice,
  RhiRenderPassEncoder,
} from '@forgeax/engine-rhi';
import { bglTex, bgView, createFullscreenRenderPipeline, STAGE_F } from '../assembly/bgl-helpers';
import type { RenderTargetPhysical } from './physical';

type RenderSystemInternals = Readonly<{
  readonly shaderModuleFactory?: (
    device: RhiDevice,
    desc: { readonly label?: string; readonly code: string },
  ) => Promise<
    import('@forgeax/engine-rhi').Result<
      import('@forgeax/engine-rhi').ShaderModule,
      import('@forgeax/engine-rhi').RhiError
    >
  >;
  readonly immediateShaderModuleFactory?: {
    createShaderModule(desc: {
      readonly label?: string;
      readonly code: string;
    }): import('@forgeax/engine-rhi').Result<
      import('@forgeax/engine-rhi').ShaderModule,
      import('@forgeax/engine-rhi').RhiError
    >;
  };
}>;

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

function depthResolvePrograms(
  internals: Pick<RenderSystemInternals, 'immediateShaderModuleFactory'>,
  device: RhiDevice,
): DepthResolvePrograms {
  const existing = programs.get(device);
  if (existing !== undefined) return existing;
  const factory = internals.immediateShaderModuleFactory;
  if (factory === undefined) throw new Error('A depth resolve needs the immediate shader factory');
  const module = factory
    .createShaderModule({ code: SOURCE, label: 'target-depth-resolve' })
    .unwrap();
  const layout = device
    .createBindGroupLayout({ entries: [bglTex(0, STAGE_F, 'depth', '2d', true)] })
    .unwrap();
  const pipeline = createFullscreenRenderPipeline(device, {
    label: 'target-depth-resolve',
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap(),
    module,
    vertexEntry: 'vertex',
    fragmentEntry: 'fragment',
    targets: [],
    depthStencil: {
      format: RESOLVED_DEPTH_FORMAT,
      depthWriteEnabled: true,
      depthCompare: 'always',
    },
  }).unwrap();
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
    group = physical.device
      .createBindGroup({ layout, entries: [bgView(0, resolve.source)] })
      .unwrap();
    bindings.set(physical, group);
  }
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  pass.draw(3);
}
