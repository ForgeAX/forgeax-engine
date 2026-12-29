import type {
  KernelBindGroupLayoutEntry,
  KernelPipelineTargets,
} from '@forgeax/engine-render-kernel';
import { CLOUD_WGSL as shader } from '@forgeax/engine-shader/embedded/cloud';
import type { ExtractedVolumeMaterial } from './authoring/extract';
import { cloudFogWgsl, cloudLightingWgsl } from './lighting/wgsl';

const view = [shader.frame, shader.coordinates].join('\n');
const depthInput = `
@group(0) @binding(1) var cloud_depth_input: texture_depth_2d;
fn cloud_read_depth(p: vec2i) -> vec2f { return vec2f(textureLoad(cloud_depth_input, p, 0)); }`;
const minMaxInput = `
@group(0) @binding(1) var cloud_depth_input: texture_2d<f32>;
fn cloud_read_depth(p: vec2i) -> vec2f { return textureLoad(cloud_depth_input, p, 0).xy; }`;

export function cloudDepthWgsl(kind: 'checker' | 'half' | 'quarter'): string {
  const entry =
    kind === 'checker'
      ? `
@fragment fn fs_main(v: CloudVertex) -> @builtin(frag_depth) f32 {
  let pixel = vec2i(v.position.xy);
  let range = cloud_depth_range(pixel);
  return select(range.x, range.y, ((pixel.x + pixel.y) & 1) != 0);
}`
      : `
@fragment fn fs_main(v: CloudVertex) -> @location(0) vec2f {
  return cloud_depth_range(vec2i(v.position.xy));
}`;
  return [shader.frame, kind === 'quarter' ? minMaxInput : depthInput, shader.depth, entry].join(
    '\n',
  );
}

const captureEntry = `
fn cloud_trace(origin: vec3f, direction: vec3f, depth_km: vec2f, jitter: f32) -> CloudTrace {
  let ray = CloudRay(origin, direction);
  return cloud_march(ray, ray, ray, depth_km, jitter, 0.0);
}`;

/** Only the selected volume module is linked. Captures and both main entries
 * share geometry, material evaluation, optical integration and lighting. */
export function cloudVolumeWgsl(
  material: ExtractedVolumeMaterial,
  pass: 'main' | 'capture' | 'shadow' | 'empty',
  minMax = false,
  targets?: KernelPipelineTargets,
): string {
  const modules = [view, material.wgsl, shader.geometry];
  if (pass === 'empty') modules.push(shader.emptySpace);
  if (pass === 'main' || pass === 'capture') {
    modules.push(
      `const CLOUD_MIN_MAX = ${minMax};`,
      cloudLightingWgsl(pass, targets),
      shader.lighting,
      shader.trace,
    );
    if (pass === 'capture') modules.push(captureEntry);
  }
  return modules.join('\n');
}

export interface CloudTraceVariant {
  readonly compute: boolean;
  readonly minMax: boolean;
  readonly emptySpace: boolean;
  readonly direct: boolean;
}

const skipInput = `
@group(0) @binding(3) var cloud_start: texture_2d<f32>;
fn cloud_skip_m(uv:vec2f) -> f32 {
  let size = textureDimensions(cloud_start);
  let p = min(vec2u(uv * vec2f(size)), size - 1u);
  return textureLoad(cloud_start, p, 0).x * 1000.0;
}`;

const traceFragment = `
struct CloudTargets { @location(0) color: vec4f, @location(1) depth: vec4f };
@fragment fn fs_main(v: CloudVertex) -> CloudTargets {
  let value = cloud_trace_view(v.position.xy);
  return CloudTargets(value.color, vec4f(value.depth.xy, 0.0, 0.0));
}`;
const directFragment = `
@fragment fn fs_main(v: CloudVertex) -> @location(0) vec4f {
  return cloud_trace_view(v.position.xy).color;
}`;
function traceCompute(minMax: boolean): string {
  return `
@group(0) @binding(5) var out_color: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var out_depth: texture_storage_2d<rgba16float, write>;
${minMax ? '@group(0) @binding(7) var out_closest: texture_storage_2d<rgba16float, write>;' : ''}
@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) id: vec3u) {
  if any(id.xy >= vec2u(cloud.trace.xy)) { return; }
  let value = cloud_trace_view(vec2f(id.xy) + 0.5);
  textureStore(out_color, id.xy, value.color);
  textureStore(out_depth, id.xy, value.depth);
  ${minMax ? 'textureStore(out_closest, id.xy, value.closest);' : ''}
}`;
}

/** An atmosphere-only pass. No material module, texture or cloud marching entry. */
export function cloudAerialWgsl(targets: KernelPipelineTargets, minMax: boolean): string {
  return [
    view,
    cloudLightingWgsl('aerial', targets),
    minMax
      ? `
@group(0) @binding(3) var air_closest: texture_2d<f32>;
struct CloudAerialOutput { @location(0) far: vec4f, @location(1) near: vec4f };`
      : '',
    `@fragment fn fs_main(v:CloudVertex) -> ${minMax ? 'CloudAerialOutput' : '@location(0) vec4f'} {
  let pixel = vec2i(v.position.xy);
  let value = textureLoad(air_cloud,pixel,0);
  ${minMax ? 'let closest = textureLoad(air_closest,pixel,0);' : ''}
  if value.a > 0.999 ${minMax ? '&& closest.a > 0.999' : ''} {
    return ${minMax ? 'CloudAerialOutput(CLOUD_CLEAR,CLOUD_CLEAR)' : 'CLOUD_CLEAR'};
  }
  let depth = textureLoad(air_depth,pixel,0).r;
  let ray = cloud_ray(cloud.inv_view_proj, v.position.xy * cloud.trace.zw + cloud.jitter.xy);
  let air = cloud_integrate_air(ray, depth,vec2u(pixel));
  let relative = ray.direction * (depth * 1000.0);
  let far = cloud_apply_air(value, air, relative);
  return ${minMax ? 'CloudAerialOutput(far,cloud_apply_air(closest, air, relative))' : 'far'};
}`,
  ].join('\n');
}

export function cloudTraceWgsl(
  material: ExtractedVolumeMaterial,
  variant: CloudTraceVariant,
  targets: KernelPipelineTargets,
): string {
  return [
    cloudVolumeWgsl(material, 'main', variant.minMax, targets),
    variant.minMax ? minMaxInput : depthInput,
    variant.emptySpace ? skipInput : 'fn cloud_skip_m(uv: vec2f) -> f32 { return 0.0; }',
    shader.traceEntry,
    variant.compute
      ? traceCompute(variant.minMax)
      : variant.direct
        ? directFragment
        : traceFragment,
  ].join('\n');
}

// Explicit layout avoids deriving a different binding set for each entry when
// a compiler removes a texture sampled only in one branch of the material.
export function cloudVolumeLayout(
  material: ExtractedVolumeMaterial,
  bindings: readonly KernelBindGroupLayoutEntry[],
  compute: boolean,
): readonly KernelBindGroupLayoutEntry[] {
  const visibility = compute ? 4 : 2;
  const layout: KernelBindGroupLayoutEntry[] = [
    { binding: 0, visibility, buffer: { type: 'uniform' } },
    ...bindings.map((binding) => ({ ...binding, visibility })),
    { binding: 32, visibility, buffer: { type: 'uniform' } },
  ];
  for (const [index, texture] of material.textures.entries()) {
    layout.push({ binding: 33 + index, visibility, texture: { viewDimension: texture.dimension } });
  }
  if (material.textures.length) {
    layout.push({
      binding: 33 + material.textures.length,
      visibility,
      sampler: { type: 'filtering' },
    });
  }
  return layout;
}

export function cloudReconstructWgsl(minMax: boolean): string {
  const secondary = minMax
    ? `
@group(0) @binding(7) var current_closest: texture_2d<f32>;
@group(0) @binding(8) var previous_closest: texture_2d<f32>;
fn cloud_load_closest(p: vec2i) -> vec4f { return textureLoad(current_closest, p, 0); }
fn cloud_sample_closest(p: vec2f) -> vec4f { return textureSampleLevel(current_closest, vrt_linear, p, 0.0); }
fn cloud_sample_prior_closest(p: vec2f) -> vec4f { return textureSampleLevel(previous_closest, vrt_linear, p, 0.0); }
fn cloud_checker_depth(p: vec2i) -> f32 { return 0.0; }
struct CloudTargets { @location(0) color: vec4f, @location(1) depth: vec4f, @location(2) closest: vec4f };
@fragment fn fs_main(v: CloudVertex) -> CloudTargets {
  let value = cloud_reconstruct(v.position.xy);
  return CloudTargets(value.color, value.depth, value.closest);
}`
    : `
@group(0) @binding(1) var checker: texture_depth_2d;
fn cloud_checker_depth(p: vec2i) -> f32 { return textureLoad(checker, p, 0); }
fn cloud_load_closest(p: vec2i) -> vec4f { return CLOUD_CLEAR; }
fn cloud_sample_closest(p: vec2f) -> vec4f { return CLOUD_CLEAR; }
fn cloud_sample_prior_closest(p: vec2f) -> vec4f { return CLOUD_CLEAR; }
struct CloudTargets { @location(0) color: vec4f, @location(1) depth: vec4f };
@fragment fn fs_main(v: CloudVertex) -> CloudTargets {
  let value = cloud_reconstruct(v.position.xy);
  return CloudTargets(value.color, vec4f(value.depth.xy, 0.0, 0.0));
}`;
  return [view, `const CLOUD_MIN_MAX = ${minMax};`, shader.reconstruct, secondary].join('\n');
}

export interface CloudComposeVariant {
  readonly refraction?: boolean;
  readonly minMax: boolean;
  readonly water: boolean;
  readonly msaaDepth: boolean;
}

export function cloudComposeWgsl(
  { minMax, water, msaaDepth, refraction = false }: CloudComposeVariant,
  targets: KernelPipelineTargets,
): string {
  const scene = msaaDepth
    ? `
@group(0) @binding(1) var scene_depth: texture_depth_multisampled_2d;
fn cloud_scene_z(p: vec2i, index: u32) -> f32 { return textureLoad(scene_depth, p, i32(index)); }
@fragment fn fs_main(v: CloudVertex, @builtin(sample_index) index: u32) -> @location(0) vec4f {
  return cloud_compose(v.position.xy, index);
}`
    : `
@group(0) @binding(1) var scene_depth: texture_depth_2d;
fn cloud_scene_z(p: vec2i, index: u32) -> f32 { return textureLoad(scene_depth, p, 0); }
@fragment fn fs_main(v: CloudVertex) -> @location(0) vec4f {
  return cloud_compose(v.position.xy, 0u);
}`;
  const closest = minMax
    ? `
@group(0) @binding(5) var volume_closest: texture_2d<f32>;
fn cloud_near_color(p: vec2i) -> vec4f { return textureLoad(volume_closest, p, 0); }`
    : 'fn cloud_near_color(p: vec2i) -> vec4f { return textureLoad(volume_color, p, 0); }';
  const waterMask = water
    ? `
@group(0) @binding(6) var pre_water_depth: texture_depth_2d;
fn cloud_water_pixel(p: vec2i, z: f32) -> bool { return textureLoad(pre_water_depth, p, 0) < z; }`
    : 'fn cloud_water_pixel(p: vec2i, z: f32) -> bool { return false; }';
  return [
    view,
    `const CLOUD_MIN_MAX = ${minMax};`,
    `const CLOUD_REFRACTION = ${refraction};`,
    cloudFogWgsl(targets),
    scene,
    closest,
    waterMask,
    shader.compose,
  ].join('\n');
}
