// Underwater View, Meniscus & Analytic Wave-Hessian Caustics KernelRenderFeature on KernelRenderGraph:
//   - Underwater Beer-Lambert depth absorption & deep-water in-scattering (Reverse-Z: sky <= 0.0)
//   - Waterline meniscus transition band when camera straddles the wave surface
//   - Analytic wave-Hessian caustic focusing (`det(I + depth * (1 - 1/1.33) * H)`) driven by
//     body Gerstner wave spectrum components
// Primary above-water surface optics & foam belong strictly to Single-Layer Water (`single-layer-water.wgsl`,
// `water-info-feature.ts`, `fluid-graph.ts`, `slw-graph.ts`) — never faked in post-process.

import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

/** Bodies one frame can resolve; further bodies are reported by the owner that publishes them. */
export const MAX_WATER_ADVANCED_BODIES = 8;
/** Waves of a body the pass evaluates: the largest of those its surface is drawn with. */
export const MAX_WATER_ADVANCED_WAVES = 4;
/** Numbers per wave in `WaterAdvancedBody.waves`. */
export const WATER_ADVANCED_WAVE_FLOATS = 5;
// bounds, surface, flow, then two vec4 a wave.
const BODY_FLOATS = 12 + MAX_WATER_ADVANCED_WAVES * 8;
const BODIES_OFFSET = 36;

function buildWaterUnderwaterWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
struct WaterAdvBody {
  // xy: boundsMinXZ, zw: boundsMaxXZ
  bounds_xz: vec4<f32>,
  // x: surface level y, y: wave amplitude, z: wave count
  surface: vec4<f32>,
  // xy: flow velocity in XZ, m/s
  flow: vec4<f32>,
  // Two rows a wave: (direction x, z, amplitude m, wavenumber 1/m), (angular speed 1/s, 0, 0, 0).
  waves: array<vec4<f32>, ${MAX_WATER_ADVANCED_WAVES * 2}>,
};

struct WaterAdvUniforms {
  inv_view_proj: mat4x4<f32>,
  // xyz: camera world pos, w: body count
  cam_water: vec4<f32>,
  // xyz: Beer-Lambert absorption rgb, w: elapsedTime
  abs_time: vec4<f32>,
  // xyz: underwater/deep scatter color, w: causticsIntensity
  scatter_caustics: vec4<f32>,
  // x: foamIntensity, y: unused, z: unused, w: meniscusBand
  wave_foam: vec4<f32>,
  // xyz: toward-sun dir, w: 0 = disabled, 1 = full, 2 = underwater/meniscus only (SLW handles above-water)
  sun_enabled: vec4<f32>,
  // Bodies in overlap order; a point belongs to the first body whose bounds contain it.
  bodies: array<WaterAdvBody, ${MAX_WATER_ADVANCED_BODIES}>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var<uniform> u_water: WaterAdvUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};

// Height of a body's surface above its level: the body's own waves, in the phase convention of
// the surface that is drawn. The Gerstner sideways shift is left out.
fn eval_wave_height(body: i32, xz: vec2<f32>, t: f32) -> f32 {
  let count = min(i32(u_water.bodies[body].surface.z), ${MAX_WATER_ADVANCED_WAVES});
  var height = 0.0;
  for (var i = 0; i < count; i += 1) {
    let a = u_water.bodies[body].waves[i * 2];
    let b = u_water.bodies[body].waves[i * 2 + 1];
    height += a.z * cos(dot(xz, a.xy) * a.w - b.x * t);
  }
  return height;
}

// Analytic wave-Hessian caustic focusing: inverse Jacobian determinant of the refracted ray map
// det(I + depth * (1 - 1/1.33) * H), where H is the height field Hessian.
fn eval_wave_focus(body: i32, xz: vec2<f32>, t: f32, depth: f32) -> f32 {
  let count = min(i32(u_water.bodies[body].surface.z), ${MAX_WATER_ADVANCED_WAVES});
  var hxx = 0.0;
  var hxz = 0.0;
  var hzz = 0.0;
  for (var i = 0; i < count; i += 1) {
    let a = u_water.bodies[body].waves[i * 2];
    let b = u_water.bodies[body].waves[i * 2 + 1];
    let curve = -a.z * a.w * a.w * cos(dot(xz, a.xy) * a.w - b.x * t);
    hxx += curve * a.x * a.x;
    hxz += curve * a.x * a.y;
    hzz += curve * a.y * a.y;
  }
  let e = depth * 0.2481203; // 1 - 1/1.33
  let area = (1.0 + e * hxx) * (1.0 + e * hzz) - e * e * hxz * hxz;
  return 1.0 / max(abs(area), 0.25);
}

// Index of the body covering a world XZ position, or -1.
fn water_body_at(xz: vec2<f32>) -> i32 {
  let count = min(i32(u_water.cam_water.w), ${MAX_WATER_ADVANCED_BODIES});
  for (var i = 0; i < count; i += 1) {
    let b = u_water.bodies[i].bounds_xz;
    if (xz.x >= b.x && xz.x <= b.z && xz.y >= b.y && xz.y <= b.w) { return i; }
  }
  return -1;
}

// Caustics at a submerged point of a body: a ripple pattern below the scale of the body's waves,
// carried by its flow, brightened where the waves focus the sun.
fn eval_caustics(body: i32, wp: vec3<f32>, depth: f32, sun_dir: vec3<f32>, t: f32) -> f32 {
  let surface_xz = wp.xz + sun_dir.xz * (depth / max(abs(sun_dir.y), 0.25));
  let proj = surface_xz - u_water.bodies[body].flow.xy * t;
  let a = sin(proj.x * 2.7 + t * 1.9 + sin(proj.y * 2.1 - t * 1.3));
  let b = cos(proj.y * 2.9 - t * 1.7 + cos(proj.x * 2.3 + t * 1.5));
  let detail = pow(clamp(0.5 + 0.5 * a * b, 0.0, 1.0), 4.0);
  return detail * eval_wave_focus(body, surface_xz, t, depth);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  if (u_water.sun_enabled.w < 0.5) {
    return base_col;
  }

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  // Reverse-Z depth contract: sky/far plane is depth <= 0.0.
  let is_sky = depth <= 0.0;

  let ndc = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, select(depth, 0.0001, is_sky), 1.0);
  let wp_h = u_water.inv_view_proj * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);

  let cam_pos = u_water.cam_water.xyz;
  let t = u_water.abs_time.w;
  // The camera and the shaded point each resolve their own body, so a lake, a river and an
  // ocean at different elevations keep their own levels in one view.
  let cam_body = water_body_at(cam_pos.xz);
  let cam_in_bounds = cam_body >= 0;
  let cam_surface = u_water.bodies[max(cam_body, 0)].surface;
  let cam_surface_y = cam_surface.x + eval_wave_height(max(cam_body, 0), cam_pos.xz, t);
  let point_body = water_body_at(wp.xz);
  let inside_bounds = point_body >= 0;
  // Under water the medium is the camera body; a point outside every body is lit through it.
  let medium_body = max(select(point_body, cam_body, point_body < 0), 0);
  let surface = u_water.bodies[medium_body].surface;
  let wave_amp = surface.y;
  let local_surface_y = surface.x + eval_wave_height(medium_body, wp.xz, t);

  var col = base_col.rgb;
  let cam_underwater = cam_in_bounds && (cam_pos.y < cam_surface_y);

  let meniscus_half = max(u_water.wave_foam.w, 0.001);
  let meniscus_dist = abs(cam_pos.y - cam_surface_y);
  let meniscus_uv_y = clamp(0.5 + (cam_pos.y - cam_surface_y) / max(meniscus_half * 2.0, 0.02), 0.0, 1.0);
  if (cam_in_bounds && meniscus_dist < meniscus_half) {
    let band = exp(-pow((in.uv.y - meniscus_uv_y) * 28.0, 2.0));
    col = mix(col, u_water.scatter_caustics.rgb * 1.6 + vec3<f32>(0.25), band * 0.45);
  }

  if (cam_underwater) {
    let ray_dist = select(length(wp - cam_pos), 45.0, is_sky);
    let absorption = max(u_water.abs_time.xyz, vec3<f32>(0.01));
    let trans = exp(-absorption * min(ray_dist, 80.0));
    if (!is_sky && wp.y < local_surface_y && u_water.scatter_caustics.w > 0.001) {
      let depth_below = max(local_surface_y - wp.y, 0.0);
      let caustics = eval_caustics(medium_body, wp, depth_below, u_water.sun_enabled.xyz, t);
      let c_atten = exp(-depth_below * 0.14) * u_water.scatter_caustics.w;
      col = col + vec3<f32>(0.65, 0.92, 1.0) * caustics * c_atten;
    }
    col = col * trans + u_water.scatter_caustics.rgb * (vec3<f32>(1.0) - trans);
    return vec4<f32>(max(col, vec3<f32>(0.0)), base_col.a);
  }

  if (!is_sky && inside_bounds && u_water.sun_enabled.w < 1.5) {
    let sub_depth = local_surface_y - wp.y;
    if (sub_depth > 0.0 && sub_depth < 18.0) {
      let trans = exp(-max(u_water.abs_time.xyz, vec3<f32>(0.01)) * sub_depth * 0.65);
      if (u_water.scatter_caustics.w > 0.001) {
        let caustics = eval_caustics(medium_body, wp, sub_depth, u_water.sun_enabled.xyz, t);
        let c_atten = exp(-sub_depth * 0.25) * u_water.scatter_caustics.w * 0.55;
        col = col + vec3<f32>(0.6, 0.9, 1.0) * caustics * c_atten;
      }
      col = mix(u_water.scatter_caustics.rgb, col, trans);
    }
    if (u_water.wave_foam.x > 0.001) {
      let shore = 1.0 - smoothstep(0.0, 0.35 + wave_amp * 0.8, abs(sub_depth));
      let foam_noise = 0.5 + 0.5 * sin(wp.x * 6.5 + t * 2.2) * cos(wp.z * 6.1 - t * 1.8);
      let foam_w = clamp(shore * (0.45 + 0.55 * foam_noise) * u_water.wave_foam.x, 0.0, 0.85);
      col = mix(col, vec3<f32>(0.92, 0.96, 0.98), foam_w);
    }
  }

  return vec4<f32>(max(col, vec3<f32>(0.0)), base_col.a);
}
`;
}

export interface WaterAdvancedKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly passName?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface WaterAdvancedBody {
  /** Surface level in world meters. */
  readonly level: number;
  /** Sets the width of the shore foam band. */
  readonly waveAmplitude: number;
  readonly boundsMinXZ: readonly [number, number];
  readonly boundsMaxXZ: readonly [number, number];
  /**
   * The largest waves the body's surface is drawn with, `WATER_ADVANCED_WAVE_FLOATS` numbers
   * each: direction x, z, amplitude m, wavenumber 1/m, angular speed 1/s. They place the
   * waterline and focus the caustics. Absent: a flat surface.
   */
  readonly waves?: ArrayLike<number> | undefined;
  /** Waves held in `waves`, at most `MAX_WATER_ADVANCED_WAVES`. */
  readonly waveCount?: number | undefined;
  /** Mean flow velocity in XZ, m/s; it carries the caustic ripple pattern. */
  readonly flowXZ?: readonly [number, number] | undefined;
}

export interface WaterAdvancedRuntimeParams {
  readonly active: boolean;
  /** Overlap order: the first body whose bounds contain a point owns it. */
  readonly bodies: readonly WaterAdvancedBody[];
  readonly absorptionRgb?: readonly [number, number, number] | undefined;
  readonly scatterColor?: readonly [number, number, number] | undefined;
  readonly causticsIntensity?: number | undefined;
  readonly foamIntensity?: number | undefined;
  readonly meniscusBand?: number | undefined;
  readonly sunDirection?: readonly [number, number, number] | undefined;
  readonly aboveWaterSurfaceHandled?: boolean | undefined;
}

export interface WaterAdvancedKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setParams(params: WaterAdvancedRuntimeParams): void;
  dispose(): void;
}

/** Packs the bodies and their wave trains into the uniform block; returns the body count. */
function writeWaterAdvancedBodies(
  uboF32: Float32Array,
  bodies: readonly WaterAdvancedBody[],
): number {
  const bodyCount = Math.min(bodies.length, MAX_WATER_ADVANCED_BODIES);
  for (let index = 0; index < bodyCount; index++) {
    const body = bodies[index] as WaterAdvancedBody;
    const at = BODIES_OFFSET + index * BODY_FLOATS;
    uboF32[at] = body.boundsMinXZ[0];
    uboF32[at + 1] = body.boundsMinXZ[1];
    uboF32[at + 2] = body.boundsMaxXZ[0];
    uboF32[at + 3] = body.boundsMaxXZ[1];
    uboF32[at + 4] = body.level;
    uboF32[at + 5] = body.waveAmplitude;
    const waveCount = Math.max(
      0,
      Math.min(MAX_WATER_ADVANCED_WAVES, Math.trunc(body.waveCount ?? 0)),
    );
    uboF32[at + 6] = body.waves === undefined ? 0 : waveCount;
    uboF32[at + 8] = body.flowXZ?.[0] ?? 0;
    uboF32[at + 9] = body.flowXZ?.[1] ?? 0;
    if (body.waves !== undefined)
      for (let wave = 0; wave < waveCount; wave++) {
        const from = wave * WATER_ADVANCED_WAVE_FLOATS;
        const to = at + 12 + wave * 8;
        uboF32[to] = body.waves[from] ?? 0;
        uboF32[to + 1] = body.waves[from + 1] ?? 0;
        uboF32[to + 2] = body.waves[from + 2] ?? 0;
        uboF32[to + 3] = body.waves[from + 3] ?? 0;
        uboF32[to + 4] = body.waves[from + 4] ?? 0;
      }
  }
  return bodyCount;
}

/**
 * Creates the Underwater View, Meniscus & Analytic Wave-Hessian Caustics `KernelRenderFeature`
 * on `KernelRenderGraph`. Above-water surface optics belong strictly to Single-Layer Water.
 */
export function createWaterAdvancedKernelFeature(
  assets: KernelAssetApi,
  options: WaterAdvancedKernelFeatureOptions = {},
): Result<WaterAdvancedKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.water-advanced';
  const passName = options.passName ?? `${featureName}.optics`;

  const shaderRes = assets.registerShaderProgram({
    code: buildWaterUnderwaterWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.pass`,
  });
  if (!shaderRes.ok) return shaderRes;
  const msaaRes = assets.registerShaderProgram({
    code: buildWaterUnderwaterWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.pass.msaa`,
  });

  const passShader: ShaderProgramId = shaderRes.value;
  const passMsaaShader: ShaderProgramId = msaaRes.ok ? msaaRes.value : passShader;
  const hasSeparateMsaa = msaaRes.ok;

  const uboF32 = new Float32Array(BODIES_OFFSET + MAX_WATER_ADVANCED_BODIES * BODY_FLOATS);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);

  let params: WaterAdvancedRuntimeParams = { active: false, bodies: [] };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-transparent',
    after: ['kernel.oit', 'kernel.vfx'],
    before: [
      'kernel.volumetric-fog',
      'kernel.depth-of-field',
      'standard-light-shafts',
      'kernel.debug-draw',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const outRes = builder.createTexture(`${featureName}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      const effectivePassName =
        options.passName ??
        (targets.extras?.['water-underwater'] !== undefined
          ? 'underwater-cooked-post-process'
          : passName);

      let bgId = 0;
      const passRes = builder.addRasterPass(effectivePassName, {
        reads: [srcColor, depthView],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          kernelMat4Invert(frame.camera.viewProj, invVpScratch);
          uboF32.set(invVpScratch, 0);
          uboF32[16] = frame.camera.position[0];
          uboF32[17] = frame.camera.position[1];
          uboF32[18] = frame.camera.position[2];
          const bodyCount = writeWaterAdvancedBodies(uboF32, params.bodies);
          uboF32[19] = bodyCount;
          const absRgb = params.absorptionRgb ?? [0.42, 0.14, 0.08];
          uboF32[20] = absRgb[0];
          uboF32[21] = absRgb[1];
          uboF32[22] = absRgb[2];
          uboF32[23] = frame.elapsedSeconds ?? 0;
          const scat = params.scatterColor ?? [0.03, 0.16, 0.24];
          uboF32[24] = scat[0];
          uboF32[25] = scat[1];
          uboF32[26] = scat[2];
          uboF32[27] = params.causticsIntensity ?? 0.65;
          uboF32[28] = params.foamIntensity ?? 0.55;
          uboF32[29] = 0;
          uboF32[30] = 0;
          uboF32[31] = params.meniscusBand ?? 0.12;
          const sun = params.sunDirection ?? [0.35, 0.8, 0.45];
          const sLen = Math.hypot(sun[0], sun[1], sun[2]) || 1;
          uboF32[32] = sun[0] / sLen;
          uboF32[33] = sun[1] / sLen;
          uboF32[34] = sun[2] / sLen;
          uboF32[35] =
            !params.active || bodyCount === 0
              ? 0.0
              : params.aboveWaterSurfaceHandled === true
                ? 2.0
                : 1.0;

          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, depthView);
          bgId = b.finish();
        },
        encode: (pass, frame) => {
          pass.drawFullscreen(
            frame.sampleCount === 4 ? passMsaaShader : passShader,
            bgId as BindingSetId,
          );
        },
      });
      if (!passRes.ok) return passRes;

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setParams(next) {
      params = next;
    },
    dispose() {
      params = { active: false, bodies: [] };
      assets.destroyShaderProgram(passShader);
      if (hasSeparateMsaa) assets.destroyShaderProgram(passMsaaShader);
    },
  });
}
