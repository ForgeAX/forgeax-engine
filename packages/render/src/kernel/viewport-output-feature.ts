// Fullscreen G-Buffer & scene visualizer KernelRenderFeature supporting all 12
// `ViewportOutputMode`s directly on `KernelRenderHost` without modifying `packages/render-kernel/`.

import {
  type BindingSetId,
  type KernelAssetApi,
  type KernelError,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  kernelMat4Invert,
  ok,
  type Result,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import {
  defaultViewportOutputInspection,
  type ViewportOutputCaveat,
  type ViewportOutputInspection,
  type ViewportOutputMode,
} from '../viewport-output-contract';

export const FEATURE_VIEWPORT_OUTPUT = 'kernel.viewport-output';

export interface ViewportOutputHostAdapter {
  installKernelFeature(
    feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  ): Result<void, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
}

export interface ViewportOutputFrameParams {
  readonly width: number;
  readonly height: number;
  readonly near: number;
  readonly far: number;
  readonly isOrtho: boolean;
  readonly exposure: number;
}

const MODE_CODE: Readonly<Record<ViewportOutputMode, number>> = {
  lit: 0,
  'base-color': 1,
  'world-normal': 2,
  'geometric-normal': 3,
  metallic: 4,
  roughness: 5,
  'material-ao': 6,
  'screen-ao': 7,
  emissive: 8,
  depth: 9,
  'lighting-only': 10,
  overview: 11,
};

function buildViewportOutputWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
struct VisUniforms {
  inv_vp: mat4x4<f32>,
  // x=mode, y=width, z=height, w=isOrtho
  mode_dims: vec4<f32>,
  // x=near, y=far, z=depthContrast, w=exposure
  depth_tuning: vec4<f32>,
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

@group(0) @binding(0) var<uniform> u_vis: VisUniforms;
@group(0) @binding(1) var t_scene: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};
@group(0) @binding(3) var t_gbuf_normal: texture_2d<f32>;
@group(0) @binding(4) var t_gbuf_diffuse: texture_2d<f32>;
@group(0) @binding(5) var t_gbuf_mr: texture_2d<f32>;

fn srgb_ch_to_linear(c: f32) -> f32 {
  let x = clamp(c, 0.0, 1.0);
  return select(pow((x + 0.055) / 1.055, 2.4), x / 12.92, x <= 0.04045);
}

fn data_to_linear(v: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(srgb_ch_to_linear(v.r), srgb_ch_to_linear(v.g), srgb_ch_to_linear(v.b));
}

fn background_checker(screen_px: vec2<i32>) -> vec3<f32> {
  let cell = (screen_px >> vec2<u32>(4u, 4u)) & vec2<i32>(1, 1);
  let odd = (cell.x ^ cell.y) == 1;
  let srgb = select(vec3<f32>(0.09, 0.10, 0.12), vec3<f32>(0.13, 0.145, 0.175), odd);
  return data_to_linear(srgb);
}

fn aces_preview(x: vec3<f32>) -> vec3<f32> {
  let v = max(x, vec3<f32>(0.0));
  return clamp((v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn reconstruct_world_pos(uv: vec2<f32>, depth: f32) -> vec3<f32> {
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp = u_vis.inv_vp * ndc;
  return wp.xyz / max(abs(wp.w), 1e-6);
}

fn glyph_pixel(ch: u32, gx: i32, gy: i32) -> bool {
  if (gx < 0 || gx >= 3 || gy < 0 || gy >= 5) { return false; }
  var bits: u32 = 0u;
  switch (ch) {
    case 65u: { bits = (2u << 12u) | (5u << 9u) | (7u << 6u) | (5u << 3u) | 5u; }
    case 66u: { bits = (6u << 12u) | (5u << 9u) | (6u << 6u) | (5u << 3u) | 6u; }
    case 68u: { bits = (6u << 12u) | (5u << 9u) | (5u << 6u) | (5u << 3u) | 6u; }
    case 69u: { bits = (7u << 12u) | (4u << 9u) | (6u << 6u) | (4u << 3u) | 7u; }
    case 71u: { bits = (3u << 12u) | (4u << 9u) | (5u << 6u) | (5u << 3u) | 3u; }
    case 72u: { bits = (5u << 12u) | (5u << 9u) | (7u << 6u) | (5u << 3u) | 5u; }
    case 73u: { bits = (7u << 12u) | (2u << 9u) | (2u << 6u) | (2u << 3u) | 7u; }
    case 76u: { bits = (4u << 12u) | (4u << 9u) | (4u << 6u) | (4u << 3u) | 7u; }
    case 77u: { bits = (5u << 12u) | (7u << 9u) | (5u << 6u) | (5u << 3u) | 5u; }
    case 78u: { bits = (5u << 12u) | (7u << 9u) | (7u << 6u) | (5u << 3u) | 5u; }
    case 79u: { bits = (2u << 12u) | (5u << 9u) | (5u << 6u) | (5u << 3u) | 2u; }
    case 80u: { bits = (6u << 12u) | (5u << 9u) | (6u << 6u) | (4u << 3u) | 4u; }
    case 82u: { bits = (6u << 12u) | (5u << 9u) | (6u << 6u) | (5u << 3u) | 5u; }
    case 83u: { bits = (3u << 12u) | (4u << 9u) | (2u << 6u) | (1u << 3u) | 6u; }
    case 84u: { bits = (7u << 12u) | (2u << 9u) | (2u << 6u) | (2u << 3u) | 2u; }
    default: { bits = 0u; }
  }
  let shift = u32((4 - gy) * 3 + (2 - gx));
  return ((bits >> shift) & 1u) != 0u;
}

fn tile_label_char(tile_idx: u32, char_idx: i32) -> u32 {
  switch (tile_idx) {
    case 0u: {
      if (char_idx == 0) { return 76u; }
      if (char_idx == 1) { return 73u; }
      if (char_idx == 2) { return 84u; }
      return 0u;
    }
    case 1u: {
      if (char_idx == 0) { return 66u; }
      if (char_idx == 1) { return 65u; }
      if (char_idx == 2) { return 83u; }
      if (char_idx == 3) { return 69u; }
      return 0u;
    }
    case 2u: {
      if (char_idx == 0) { return 78u; }
      if (char_idx == 1) { return 79u; }
      if (char_idx == 2) { return 82u; }
      if (char_idx == 3) { return 77u; }
      return 0u;
    }
    case 3u: {
      if (char_idx == 0) { return 77u; }
      if (char_idx == 1) { return 69u; }
      if (char_idx == 2) { return 84u; }
      return 0u;
    }
    case 4u: {
      if (char_idx == 0) { return 82u; }
      if (char_idx == 1) { return 71u; }
      if (char_idx == 2) { return 72u; }
      return 0u;
    }
    case 5u: {
      if (char_idx == 0) { return 77u; }
      if (char_idx == 1) { return 65u; }
      if (char_idx == 2) { return 79u; }
      return 0u;
    }
    case 6u: {
      if (char_idx == 0) { return 83u; }
      if (char_idx == 1) { return 65u; }
      if (char_idx == 2) { return 79u; }
      return 0u;
    }
    case 7u: {
      if (char_idx == 0) { return 69u; }
      if (char_idx == 1) { return 77u; }
      if (char_idx == 2) { return 73u; }
      if (char_idx == 3) { return 83u; }
      return 0u;
    }
    default: {
      if (char_idx == 0) { return 68u; }
      if (char_idx == 1) { return 80u; }
      if (char_idx == 2) { return 84u; }
      if (char_idx == 3) { return 72u; }
      return 0u;
    }
  }
}

fn evaluate_channel(mode: u32, sample_uv: vec2<f32>, screen_px: vec2<i32>) -> vec3<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_scene, 0));
  let c_px = clamp(vec2<i32>(floor(sample_uv * vec2<f32>(c_dims))), vec2<i32>(0), c_dims - vec2<i32>(1));
  let lit_col = textureLoad(t_scene, c_px, 0).rgb;

  if (mode == 0u) {
    return aces_preview(lit_col * u_vis.depth_tuning.w);
  }

  let d_dims = ${depthDims};
  let d_px = clamp(vec2<i32>(floor(sample_uv * vec2<f32>(d_dims))), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, d_px, 0);

  let g_dims = vec2<i32>(textureDimensions(t_gbuf_normal, 0));
  let g_px = clamp(vec2<i32>(floor(sample_uv * vec2<f32>(g_dims))), vec2<i32>(0), g_dims - vec2<i32>(1));
  let g_norm = textureLoad(t_gbuf_normal, g_px, 0);
  let g_diff = textureLoad(t_gbuf_diffuse, g_px, 0);
  let g_mr = textureLoad(t_gbuf_mr, g_px, 0);

  let valid = depth < 0.9999 && g_norm.w > 0.5;
  if (!valid) {
    if (mode == 10u) {
      return aces_preview(lit_col * u_vis.depth_tuning.w);
    }
    return background_checker(screen_px);
  }

  let base_linear = clamp(g_diff.rgb, vec3<f32>(0.0), vec3<f32>(1.0));
  let wn_len = length(g_norm.xyz);
  let world_n = select(vec3<f32>(0.0, 1.0, 0.0), g_norm.xyz / wn_len, wn_len > 1e-5);
  let metallic = clamp(g_mr.r, 0.0, 1.0);
  let roughness = clamp(g_mr.g, 0.0, 1.0);
  let mat_ao = clamp(g_mr.b, 0.0, 1.0);

  switch (mode) {
    case 1u: {
      return base_linear;
    }
    case 2u: {
      return data_to_linear(clamp(world_n * 0.5 + 0.5, vec3<f32>(0.0), vec3<f32>(1.0)));
    }
    case 3u: {
      let inv_d = 1.0 / max(vec2<f32>(d_dims), vec2<f32>(1.0));
      let d_rx = textureLoad(t_depth, clamp(d_px + vec2<i32>(1, 0), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
      let d_ry = textureLoad(t_depth, clamp(d_px + vec2<i32>(0, 1), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
      var gn = world_n;
      if (d_rx < 0.9999 && d_ry < 0.9999) {
        let p0 = reconstruct_world_pos(sample_uv, depth);
        let px = reconstruct_world_pos(sample_uv + vec2<f32>(inv_d.x, 0.0), d_rx);
        let py = reconstruct_world_pos(sample_uv + vec2<f32>(0.0, inv_d.y), d_ry);
        let cr = cross(py - p0, px - p0);
        let cl = length(cr);
        if (cl > 1e-6) {
          let cand = cr / cl;
          gn = select(-cand, cand, dot(cand, world_n) >= 0.0);
        }
      }
      return data_to_linear(clamp(gn * 0.5 + 0.5, vec3<f32>(0.0), vec3<f32>(1.0)));
    }
    case 4u: {
      return data_to_linear(vec3<f32>(metallic));
    }
    case 5u: {
      return data_to_linear(vec3<f32>(roughness));
    }
    case 6u: {
      return data_to_linear(vec3<f32>(mat_ao));
    }
    case 7u: {
      return data_to_linear(vec3<f32>(mat_ao));
    }
    case 8u: {
      let max_diff = max(base_linear, vec3<f32>(0.02)) * 1.15;
      let est_emissive = max(lit_col - max_diff, vec3<f32>(0.0));
      return clamp(est_emissive, vec3<f32>(0.0), vec3<f32>(1.0));
    }
    case 9u: {
      let near_p = max(u_vis.depth_tuning.x, 1e-4);
      let far_p = max(u_vis.depth_tuning.y, near_p + 1e-3);
      var dist = (near_p * far_p) / max(far_p - depth * (far_p - near_p), 1e-6);
      if (u_vis.mode_dims.w > 0.5) {
        dist = near_p + depth * (far_p - near_p);
      }
      let vis = clamp(1.0 / (1.0 + max(dist, 0.0) * u_vis.depth_tuning.z), 0.0, 1.0);
      return data_to_linear(vec3<f32>(vis));
    }
    case 10u: {
      let albedo_safe = max(base_linear, vec3<f32>(0.06));
      let irradiance = lit_col / albedo_safe;
      let clay = irradiance * 0.18 * mat_ao;
      return aces_preview(clay * u_vis.depth_tuning.w);
    }
    default: {
      return base_linear;
    }
  }
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let mode = u32(u_vis.mode_dims.x + 0.5);
  let screen_px = vec2<i32>(floor(in.pos.xy));

  if (mode != 11u) {
    return vec4<f32>(evaluate_channel(mode, in.uv, screen_px), 1.0);
  }

  let grid = vec2<f32>(3.0, 3.0);
  let scaled = in.uv * grid;
  let tile_coord = clamp(vec2<u32>(floor(scaled)), vec2<u32>(0u), vec2<u32>(2u));
  let local_uv = fract(scaled);
  let tile_idx = tile_coord.y * 3u + tile_coord.x;

  var tile_mode: u32 = 0u;
  switch (tile_idx) {
    case 0u: { tile_mode = 0u; }
    case 1u: { tile_mode = 1u; }
    case 2u: { tile_mode = 2u; }
    case 3u: { tile_mode = 4u; }
    case 4u: { tile_mode = 5u; }
    case 5u: { tile_mode = 6u; }
    case 6u: { tile_mode = 7u; }
    case 7u: { tile_mode = 8u; }
    default: { tile_mode = 9u; }
  }

  let out_size = vec2<f32>(max(u_vis.mode_dims.y, 1.0), max(u_vis.mode_dims.z, 1.0));
  let tile_size = out_size / grid;
  let tile_px = vec2<i32>(floor(local_uv * tile_size));
  let tile_max = vec2<i32>(floor(tile_size));

  if (tile_px.x <= 0 || tile_px.y <= 0 || tile_px.x >= tile_max.x - 1 || tile_px.y >= tile_max.y - 1) {
    return vec4<f32>(data_to_linear(vec3<f32>(0.22, 0.25, 0.30)), 1.0);
  }

  var color = evaluate_channel(tile_mode, local_uv, screen_px);
  let pill_x = tile_px.x - 6;
  let pill_y = tile_px.y - 6;
  if (pill_x >= 0 && pill_x < 36 && pill_y >= 0 && pill_y < 14) {
    color = color * 0.22;
    let tx = (pill_x - 3) / 2;
    let ty = (pill_y - 2) / 2;
    if (tx >= 0 && ty >= 0 && ty < 5) {
      let char_idx = tx / 4;
      let gx = tx % 4;
      if (char_idx >= 0 && char_idx < 4 && gx < 3) {
        let ch = tile_label_char(tile_idx, char_idx);
        if (ch != 0u && glyph_pixel(ch, gx, ty)) {
          color = data_to_linear(vec3<f32>(0.96, 0.92, 0.55));
        }
      }
    }
  }
  return vec4<f32>(color, 1.0);
}
`;
}

export class KernelViewportOutputController {
  private readonly hdrFormat: GPUTextureFormat;
  private mode: ViewportOutputMode = 'lit';
  private installed = false;
  private enabled = false;
  private readonly uboF32 = new Float32Array(24);
  private readonly uboBytes: Uint8Array;
  private readonly invVpScratch = new Float32Array(16);
  private frameParams: ViewportOutputFrameParams = {
    width: 1,
    height: 1,
    near: 0.1,
    far: 1000,
    isOrtho: false,
    exposure: 1,
  };

  constructor(hdrFormat: GPUTextureFormat) {
    this.hdrFormat = hdrFormat;
    this.uboBytes = new Uint8Array(this.uboF32.buffer);
  }

  getMode(): ViewportOutputMode {
    return this.mode;
  }

  isActive(): boolean {
    return this.mode !== 'lit';
  }

  getInspection(): ViewportOutputInspection {
    if (this.mode === 'lit') {
      return defaultViewportOutputInspection(true);
    }
    const caveats: ViewportOutputCaveat[] = [];
    if (this.mode === 'screen-ao') {
      caveats.push('screen-ao-disabled');
    }
    return Object.freeze({
      enabled: true,
      requestedMode: this.mode,
      effectiveMode: this.mode,
      activePath: 'gbuffer-visualizer' as const,
      caveats: Object.freeze(caveats),
    });
  }

  setMode(
    mode: ViewportOutputMode,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ViewportOutputHostAdapter,
  ): ViewportOutputInspection {
    this.mode = mode;
    const want = mode !== 'lit';
    if (want && !this.installed) {
      if (this.installFeature(assets, host)) {
        this.installed = true;
        this.enabled = true;
      }
    } else if (this.installed && this.enabled !== want) {
      host.setFeatureEnabled(FEATURE_VIEWPORT_OUTPUT, want);
      this.enabled = want;
    }
    return this.getInspection();
  }

  setFrameParams(params: ViewportOutputFrameParams): void {
    this.frameParams = params;
  }

  private installFeature(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: ViewportOutputHostAdapter,
  ): boolean {
    const shaderRes = assets.registerShaderProgram({
      code: buildViewportOutputWgsl(false),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [this.hdrFormat],
      label: `${FEATURE_VIEWPORT_OUTPUT}.vis`,
    });
    if (!shaderRes.ok) return false;
    const msaaRes = assets.registerShaderProgram({
      code: buildViewportOutputWgsl(true),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [this.hdrFormat],
      label: `${FEATURE_VIEWPORT_OUTPUT}.vis.msaa`,
    });
    const visShader: ShaderProgramId = shaderRes.value;
    const visMsaaShader: ShaderProgramId = msaaRes.ok ? msaaRes.value : visShader;

    const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: FEATURE_VIEWPORT_OUTPUT,
      stage: 'after-opaque',
      enabled: true,
      install: (builder, targets) => {
        const gbufNormal = targets.extras?.gbufNormal;
        const gbufDiffuse = targets.extras?.gbufDiffuse;
        const gbufMr = targets.extras?.gbufMetalRough;
        if (
          targets.sceneDepth === undefined ||
          gbufNormal === undefined ||
          gbufDiffuse === undefined ||
          gbufMr === undefined
        ) {
          return ok(undefined);
        }
        const srcColor = targets.currentColor ?? targets.sceneColor;
        const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
        const outRes = builder.createTexture(`${FEATURE_VIEWPORT_OUTPUT}.output`, {
          format: this.hdrFormat,
        });
        if (!outRes.ok) return outRes;

        let bgId = 0;
        const passRes = builder.addRasterPass('viewport-output-visualizer', {
          reads: [srcColor, depthView, gbufNormal, gbufDiffuse, gbufMr],
          colorAttachments: [
            { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare: (frame, res) => {
            kernelMat4Invert(frame.camera.viewProj, this.invVpScratch);
            this.uboF32.set(this.invVpScratch, 0);
            this.uboF32[16] = MODE_CODE[this.mode] ?? 0;
            this.uboF32[17] = Math.max(1, this.frameParams.width);
            this.uboF32[18] = Math.max(1, this.frameParams.height);
            this.uboF32[19] = this.frameParams.isOrtho ? 1 : 0;
            this.uboF32[20] = this.frameParams.near;
            this.uboF32[21] = this.frameParams.far;
            this.uboF32[22] = 0.08;
            this.uboF32[23] = this.frameParams.exposure;
            const slice = res.writeUniform(this.uboBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, slice.offset, slice.length);
            res.bindTexture(b, 1, srcColor);
            res.bindTexture(b, 2, depthView);
            res.bindTexture(b, 3, gbufNormal);
            res.bindTexture(b, 4, gbufDiffuse);
            res.bindTexture(b, 5, gbufMr);
            bgId = b.finish();
          },
          encode: (pass, frame) => {
            if (bgId === 0) return;
            pass.drawFullscreen(
              frame.sampleCount === 4 ? visMsaaShader : visShader,
              bgId as BindingSetId,
            );
          },
        });
        if (!passRes.ok) return passRes;

        targets.setCurrentColor?.(outRes.value);
        return ok(undefined);
      },
    };
    const reg = host.installKernelFeature(feature);
    return reg.ok;
  }

  dispose(): void {
    this.mode = 'lit';
    this.installed = false;
    this.enabled = false;
  }
}
