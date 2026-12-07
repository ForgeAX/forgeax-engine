// Native 5-mip separable HDR Bloom passes for Three.js r187 `BloomNode` inside Direct TSL Post DAGs.
// Implements the UE 5.8.1 PostProcessBloomSetup.usf / Bloom.cpp separable 5-mip Gaussian pyramid
// matching Three.js r187 `BloomNode.js` (luminance high-pass -> 5x H/V Gaussian blur -> tinted composite)
// with zero per-frame heap allocations across Metal, DX12, Vulkan, and WebGPU/Dawn.

import {
  type BindingSetId,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';

const BLOOM_MIP_COUNT = 5;
const BLOOM_KERNEL_SIZES = [6, 10, 14, 18, 22] as const;

const BLOOM_FULLSCREEN_VS = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}
`;

// UE 5.8.1 PostProcessBloomSetup.usf / Three.js BloomNode luminosityHighPass
const BLOOM_BRIGHT_WGSL = /* wgsl */ `
struct BloomBrightUbo {
  params: vec4<f32>, // x = threshold, y = smoothWidth
};
@group(0) @binding(0) var<uniform> u_bloom: BloomBrightUbo;
@group(0) @binding(1) var s_bloom: sampler;
@group(0) @binding(2) var t_src: texture_2d<f32>;
${BLOOM_FULLSCREEN_VS}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let raw = textureSampleLevel(t_src, s_bloom, in.uv, 0.0);
  let safe = select(vec4<f32>(0.0), min(raw, vec4<f32>(65000.0)), raw >= vec4<f32>(0.0));
  let luma = dot(safe.rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let thresh = u_bloom.params.x;
  let sw = max(u_bloom.params.y, 1e-5);
  let alpha = smoothstep(thresh, thresh + sw, luma);
  return mix(vec4<f32>(0.0), safe, alpha);
}
`;

function buildSeparableBlurWgsl(kernelRadius: number): string {
  const sigma = kernelRadius / 3;
  const coeffs: number[] = [];
  for (let i = 0; i < kernelRadius; i++) {
    coeffs.push((0.39894 * Math.exp((-0.5 * i * i) / (sigma * sigma))) / sigma);
  }
  const centerWeight = coeffs[0] ?? 1;
  const offsets: number[] = [];
  const weights: number[] = [];
  for (let i = 1; i < kernelRadius; i += 2) {
    const wa = coeffs[i] ?? 0;
    const wb = i + 1 < kernelRadius ? (coeffs[i + 1] ?? 0) : 0;
    const w = wa + wb;
    if (w > 0) {
      offsets.push((i * wa + (i + 1) * wb) / w);
      weights.push(w);
    }
  }
  const tapLines = offsets.map(
    (off, i) =>
      `  {
    let uv_off = step_uv * ${off.toFixed(6)};
    let s1 = textureSampleLevel(t_src, s_bloom, clamp(in.uv + uv_off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb;
    let s2 = textureSampleLevel(t_src, s_bloom, clamp(in.uv - uv_off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb;
    acc = acc + (s1 + s2) * ${(weights[i] ?? 0).toFixed(6)};
  }`,
  );
  return /* wgsl */ `
struct BloomBlurUbo {
  dir_inv: vec4<f32>, // xy = direction, zw = invSize
};
@group(0) @binding(0) var<uniform> u_blur: BloomBlurUbo;
@group(0) @binding(1) var s_bloom: sampler;
@group(0) @binding(2) var t_src: texture_2d<f32>;
${BLOOM_FULLSCREEN_VS}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let step_uv = u_blur.dir_inv.xy * u_blur.dir_inv.zw;
  var acc = textureSampleLevel(t_src, s_bloom, in.uv, 0.0).rgb * ${centerWeight.toFixed(6)};
${tapLines.join('\n')}
  return vec4<f32>(max(acc, vec3<f32>(0.0)), 1.0);
}
`;
}

const BLOOM_COMPOSITE_WGSL = /* wgsl */ `
struct BloomCompUbo {
  params: vec4<f32>, // x = strength, y = radius
  tint0: vec4<f32>,
  tint1: vec4<f32>,
  tint2: vec4<f32>,
  tint3: vec4<f32>,
  tint4: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_comp: BloomCompUbo;
@group(0) @binding(1) var s_bloom: sampler;
@group(0) @binding(2) var t_b0: texture_2d<f32>;
@group(0) @binding(3) var t_b1: texture_2d<f32>;
@group(0) @binding(4) var t_b2: texture_2d<f32>;
@group(0) @binding(5) var t_b3: texture_2d<f32>;
@group(0) @binding(6) var t_b4: texture_2d<f32>;
${BLOOM_FULLSCREEN_VS}
fn lerp_bloom_factor(factor: f32, radius: f32) -> f32 {
  return mix(factor, 1.2 - factor, radius);
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let r = u_comp.params.y;
  let c0 = lerp_bloom_factor(1.0, r) * vec4<f32>(u_comp.tint0.rgb, 1.0) * textureSampleLevel(t_b0, s_bloom, in.uv, 0.0);
  let c1 = lerp_bloom_factor(0.8, r) * vec4<f32>(u_comp.tint1.rgb, 1.0) * textureSampleLevel(t_b1, s_bloom, in.uv, 0.0);
  let c2 = lerp_bloom_factor(0.6, r) * vec4<f32>(u_comp.tint2.rgb, 1.0) * textureSampleLevel(t_b2, s_bloom, in.uv, 0.0);
  let c3 = lerp_bloom_factor(0.4, r) * vec4<f32>(u_comp.tint3.rgb, 1.0) * textureSampleLevel(t_b3, s_bloom, in.uv, 0.0);
  let c4 = lerp_bloom_factor(0.2, r) * vec4<f32>(u_comp.tint4.rgb, 1.0) * textureSampleLevel(t_b4, s_bloom, in.uv, 0.0);
  return max((c0 + c1 + c2 + c3 + c4) * u_comp.params.x, vec4<f32>(0.0));
}
`;

export interface TslBloomNodeLike {
  readonly strength?: { readonly value?: unknown } | number;
  readonly radius?: { readonly value?: unknown } | number;
  readonly threshold?: { readonly value?: unknown } | number;
  readonly smoothWidth?: { readonly value?: unknown } | number;
  readonly bloomTintColors?: readonly {
    readonly x?: number;
    readonly y?: number;
    readonly z?: number;
  }[];
}

export interface TslBloomGpuResources {
  readonly sampler: SamplerId;
  readonly brightShader: ShaderProgramId;
  readonly blurShaders: readonly ShaderProgramId[];
  readonly compositeShader: ShaderProgramId;
  readonly outputFormat: GPUTextureFormat;
  dispose(): void;
}

function readBloomScalar(
  prop: { readonly value?: unknown } | number | undefined,
  def: number,
): number {
  if (typeof prop === 'number' && Number.isFinite(prop)) return prop;
  if (
    prop !== null &&
    typeof prop === 'object' &&
    typeof prop.value === 'number' &&
    Number.isFinite(prop.value)
  ) {
    return prop.value;
  }
  return def;
}

export function createTslBloomGpuResources(
  assets: KernelAssetApi,
  outputFormat: GPUTextureFormat = 'rgba16float',
): Result<TslBloomGpuResources, KernelError> {
  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: 'three.direct.tsl-post.bloom.sampler',
  });
  if (!samplerRes.ok) return samplerRes;

  const brightRes = assets.registerShaderProgram({
    code: BLOOM_BRIGHT_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'three.direct.tsl-post.bloom.bright',
  });
  if (!brightRes.ok) {
    assets.destroySampler(samplerRes.value);
    return brightRes;
  }

  const blurShaders: ShaderProgramId[] = [];
  for (let i = 0; i < BLOOM_MIP_COUNT; i++) {
    const reg = assets.registerShaderProgram({
      code: buildSeparableBlurWgsl(BLOOM_KERNEL_SIZES[i] as number),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['rgba16float'],
      label: `three.direct.tsl-post.bloom.blur-${i}`,
    });
    if (!reg.ok) {
      assets.destroySampler(samplerRes.value);
      return reg;
    }
    blurShaders.push(reg.value);
  }

  const compRes = assets.registerShaderProgram({
    code: BLOOM_COMPOSITE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: 'three.direct.tsl-post.bloom.composite',
  });
  if (!compRes.ok) {
    assets.destroySampler(samplerRes.value);
    return compRes;
  }

  let disposed = false;
  return ok({
    sampler: samplerRes.value,
    brightShader: brightRes.value,
    blurShaders,
    compositeShader: compRes.value,
    outputFormat,
    dispose() {
      if (disposed) return;
      disposed = true;
      assets.destroySampler(samplerRes.value);
    },
  });
}

export interface InstallTslBloomPassesOptions {
  readonly prefix: string;
  readonly source: KernelGraphTextureHandle;
  readonly destination: KernelGraphTextureHandle;
  readonly resources: TslBloomGpuResources;
  readonly bloomNode: TslBloomNodeLike;
  readonly scale: number;
}

export function installTslBloomPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: InstallTslBloomPassesOptions,
): Result<void, KernelError> {
  const { prefix, source, destination, resources, bloomNode, scale } = options;
  const baseScale = Number.isFinite(scale) && scale > 0 ? scale : 0.5;

  const brightTexRes = builder.createTexture(`${prefix}.bright`, {
    format: 'rgba16float',
    scale: baseScale,
  });
  if (!brightTexRes.ok) return brightTexRes;
  const brightTex = brightTexRes.value;

  const brightUboF32 = new Float32Array(4);
  const brightUboBytes = new Uint8Array(brightUboF32.buffer);
  let brightBg = 0;
  const brightPass = builder.addRasterPass(`${prefix}.bright-pass`, {
    reads: [source],
    colorAttachments: [
      { target: brightTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare: (_frame, res) => {
      brightUboF32[0] = readBloomScalar(bloomNode.threshold, 0);
      brightUboF32[1] = readBloomScalar(bloomNode.smoothWidth, 0.01);
      brightUboF32[2] = 0;
      brightUboF32[3] = 0;
      const slice = res.writeUniform(brightUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      b.bindSampler(1, resources.sampler);
      res.bindTexture(b, 2, source);
      brightBg = b.finish();
    },
    encode: (pass) => {
      pass.drawFullscreen(resources.brightShader, brightBg as BindingSetId);
    },
  });
  if (!brightPass.ok) return brightPass;

  const blurVertTextures: KernelGraphTextureHandle[] = [];
  let prevTex: KernelGraphTextureHandle = brightTex;
  for (let m = 0; m < BLOOM_MIP_COUNT; m++) {
    const mipScale = baseScale / (1 << m);
    const hTexRes = builder.createTexture(`${prefix}.h-${m}`, {
      format: 'rgba16float',
      scale: mipScale,
    });
    if (!hTexRes.ok) return hTexRes;
    const hTex = hTexRes.value;

    const vTexRes = builder.createTexture(`${prefix}.v-${m}`, {
      format: 'rgba16float',
      scale: mipScale,
    });
    if (!vTexRes.ok) return vTexRes;
    const vTex = vTexRes.value;

    const shader = resources.blurShaders[m] as ShaderProgramId;
    const srcForH = prevTex;
    const hUboF32 = new Float32Array(4);
    const hUboBytes = new Uint8Array(hUboF32.buffer);
    let hBg = 0;
    const hPass = builder.addRasterPass(`${prefix}.blur-h-${m}`, {
      reads: [srcForH],
      colorAttachments: [
        { target: hTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare: (frame, res) => {
        const w = Math.max(1, Math.round(frame.width * mipScale));
        const h = Math.max(1, Math.round(frame.height * mipScale));
        hUboF32[0] = 1;
        hUboF32[1] = 0;
        hUboF32[2] = 1 / w;
        hUboF32[3] = 1 / h;
        const slice = res.writeUniform(hUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        b.bindSampler(1, resources.sampler);
        res.bindTexture(b, 2, srcForH);
        hBg = b.finish();
      },
      encode: (pass) => {
        pass.drawFullscreen(shader, hBg as BindingSetId);
      },
    });
    if (!hPass.ok) return hPass;

    const vUboF32 = new Float32Array(4);
    const vUboBytes = new Uint8Array(vUboF32.buffer);
    let vBg = 0;
    const vPass = builder.addRasterPass(`${prefix}.blur-v-${m}`, {
      reads: [hTex],
      colorAttachments: [
        { target: vTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare: (frame, res) => {
        const w = Math.max(1, Math.round(frame.width * mipScale));
        const h = Math.max(1, Math.round(frame.height * mipScale));
        vUboF32[0] = 0;
        vUboF32[1] = 1;
        vUboF32[2] = 1 / w;
        vUboF32[3] = 1 / h;
        const slice = res.writeUniform(vUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        b.bindSampler(1, resources.sampler);
        res.bindTexture(b, 2, hTex);
        vBg = b.finish();
      },
      encode: (pass) => {
        pass.drawFullscreen(shader, vBg as BindingSetId);
      },
    });
    if (!vPass.ok) return vPass;

    blurVertTextures.push(vTex);
    prevTex = vTex;
  }

  const compUboF32 = new Float32Array(24);
  const compUboBytes = new Uint8Array(compUboF32.buffer);
  let compBg = 0;
  const compPass = builder.addRasterPass(`${prefix}.composite`, {
    reads: blurVertTextures,
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare: (_frame, res) => {
      compUboF32[0] = readBloomScalar(bloomNode.strength, 1);
      compUboF32[1] = readBloomScalar(bloomNode.radius, 0);
      compUboF32[2] = 0;
      compUboF32[3] = 0;
      const tints = bloomNode.bloomTintColors;
      for (let m = 0; m < BLOOM_MIP_COUNT; m++) {
        const t = tints?.[m];
        const base = 4 + m * 4;
        compUboF32[base] = t?.x ?? 1;
        compUboF32[base + 1] = t?.y ?? 1;
        compUboF32[base + 2] = t?.z ?? 1;
        compUboF32[base + 3] = 1;
      }
      const slice = res.writeUniform(compUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      b.bindSampler(1, resources.sampler);
      for (let m = 0; m < BLOOM_MIP_COUNT; m++) {
        res.bindTexture(b, 2 + m, blurVertTextures[m] as KernelGraphTextureHandle);
      }
      compBg = b.finish();
    },
    encode: (pass) => {
      pass.drawFullscreen(resources.compositeShader, compBg as BindingSetId);
    },
  });
  return compPass;
}
