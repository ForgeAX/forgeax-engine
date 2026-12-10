// DBuffer Projected Decals KernelRenderFeature (UE5-aligned).
// Pass 1 (`decal-project`):
//   - Route B pre-opaque Forward (`fs_depth` from `decal-project.wgsl`): reconstructs world position
//     and geometric normal from prepass `sceneDepth` (no GBuffer normals) and writes 3 premultiplied
//     DBuffer channels (`decal-color: rgba8unorm`, `decal-normal: rgba16float`, `decal-roughness: rgba8unorm`).
//   - Deferred (`fs_main` from `decal-project.wgsl`): reads packed GBuffer normals (`r32uint` compact
//     `standard-gbuffer/4` or `rg32uint` full `standard-gbuffer/2`) at `@group(1) @binding(2)`.
// Pass 2 (`decal-apply`): composes the accumulated DBuffer into the Deferred GBuffer (or legacy HDR
//   color when Route B is inactive). Gated on `rgba16floatRenderable` (`CAP-P0-11`).

import {
  DECAL_APPLY_DEFERRED_COMPACT_WGSL,
  DECAL_APPLY_DEFERRED_WGSL,
  DECAL_APPLY_HDR_FORWARD_WGSL,
  DECAL_APPLY_HDR_GBUFFER_WGSL,
  DECAL_PROJECT_DEPTH_WGSL,
  DECAL_PROJECT_WGSL,
  STANDARD_GBUFFER_WGSL,
  TBN_NORMAL_BUMP_WGSL,
} from '@forgeax/engine-shader';
import type { KernelAssetApi, KernelBindGroupLayoutEntry } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../../graph/types.js';
import type {
  BindingSetId,
  BufferId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import { KERNEL_WGSL_IBL_ENERGY_COMP, KERNEL_WGSL_PBR_BRDF } from '../shared-shaders.js';
import type { KernelStandardPipelineFrame } from '../types.js';

export const PROJECTED_DECAL_MAX = 64;
export const PROJECTED_DECAL_PARAM_STRIDE = 512;
export const PROJECTED_DECAL_PARAM_WORDS = PROJECTED_DECAL_PARAM_STRIDE / 4;
const PROJECTED_DECAL_PROJECT_LABEL = 'decal-project';

export { PROJECTED_DECAL_PROJECT_LABEL as PROJECTED_DECAL_PROJECT_PASS };

const PROJECTED_DECAL_APPLY_LABEL = 'decal-apply';

export { PROJECTED_DECAL_APPLY_LABEL as PROJECTED_DECAL_APPLY_PASS };
export const PROJECTED_DECAL_COLOR_FORMAT: GPUTextureFormat = 'rgba8unorm';
export const PROJECTED_DECAL_NORMAL_FORMAT: GPUTextureFormat = 'rgba16float';
export const PROJECTED_DECAL_ROUGHNESS_FORMAT: GPUTextureFormat = 'rgba8unorm';

const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;

const DECAL_DEFERRED_VIEW_STRUCT_WGSL = /* wgsl */ `
struct View {
  worldViewProj : mat4x4<f32>,
  inverseViewProj : mat4x4<f32>,
  temporalProjection : vec4<f32>,
};
`;

function buildDeferredDecalProjectWgsl(normalLayout: 1 | 2): string {
  const gbufferBody = STANDARD_GBUFFER_WGSL.replace(/^#define_import_path[^\n]*\n/, '').replace(
    /@id\(64003\)\s+override\s+standardSceneNormalLayout\s*:\s*u32\s*=\s*0u;/,
    `const standardSceneNormalLayout : u32 = ${normalLayout}u;`,
  );
  const projectBody = DECAL_PROJECT_WGSL.replace(/^\s*#import[^\n]*\n/gm, '')
    .replace(
      'depth < 1.0 && loadStandardSceneSurfaceValid(sceneNormal, coord)',
      'depth > 0.0 && loadStandardSceneSurfaceValid(sceneNormal, coord)',
    )
    .replace(/@fragment\s+fn\s+fs_depth[\s\S]*$/m, '');
  return [DECAL_DEFERRED_VIEW_STRUCT_WGSL, TBN_NORMAL_BUMP_WGSL, gbufferBody, projectBody].join(
    '\n',
  );
}

/** Pre-opaque Forward Route B `decal-project` (`fs_depth`), reconstructing position + normal from `sceneDepth`. */
export const WGSL_DECAL_PROJECT_DEPTH = DECAL_PROJECT_DEPTH_WGSL;
/** Deferred full `standard-gbuffer/2` (`rg32uint`) `decal-project` (`fs_main`). */
export const WGSL_DECAL_PROJECT_DEFERRED_FULL = buildDeferredDecalProjectWgsl(1);
/** Deferred compact `standard-gbuffer/4` (`r32uint`) `decal-project` (`fs_main`). */
export const WGSL_DECAL_PROJECT_DEFERRED_COMPACT = buildDeferredDecalProjectWgsl(2);

export interface ProjectedDecalChannelHandles {
  readonly color: KernelGraphTextureHandle;
  readonly normal: KernelGraphTextureHandle;
  readonly roughness: KernelGraphTextureHandle;
}

export interface ProjectedDecalPreOpaqueOptions {
  readonly depth: KernelGraphTextureHandle;
  readonly scale?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly targets?: KernelPipelineTargets | undefined;
}

export interface ProjectedDecalUvTransform {
  readonly scale?: readonly [number, number] | undefined;
  readonly offset?: readonly [number, number] | undefined;
  readonly rotation?: number | undefined;
  readonly physicalUvScale?: readonly [number, number] | undefined;
}

export interface ProjectedDecalDrawInput {
  readonly transform: Float32Array;
  readonly inverse: Float32Array;
  readonly baseColor: readonly [number, number, number, number];
  readonly colorOpacity: number;
  readonly normalOpacity: number;
  readonly roughnessOpacity: number;
  readonly opacity: number;
  readonly roughness: number;
  readonly normalScale: readonly [number, number];
  readonly normalThreshold: number;
  readonly hasNormalTexture: boolean;
  readonly roughnessChannel: number;
  readonly alphaCutoff: number;
  readonly colorTextureId?: TextureId | undefined;
  readonly normalTextureId?: TextureId | undefined;
  readonly roughnessTextureId?: TextureId | undefined;
  readonly colorUv?: ProjectedDecalUvTransform | undefined;
  readonly normalUv?: ProjectedDecalUvTransform | undefined;
  readonly roughnessUv?: ProjectedDecalUvTransform | undefined;
}

export interface ProjectedDecalKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
  /** Capability gate (`CAP-P0-11`): when false, skips `rgba16float` DBuffer allocation/shader compilation cleanly. */
  readonly rgba16floatRenderable?: boolean | undefined;
  /** When true, Forward decals run pre-opaque via Route B `installPreOpaqueChannels` instead of post-opaque HDR apply. */
  readonly routeBPreOpaque?: boolean | undefined;
}

export interface ProjectedDecalKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /** False when `rgba16floatRenderable === false` (`CAP-P0-11`), gating off float16 DBuffer targets. */
  readonly supported: boolean;
  setDecals(decals: readonly ProjectedDecalDrawInput[]): void;
  setEnabled(enabled: boolean): void;
  setRouteBPreOpaque(active: boolean): void;
  isRouteBPreOpaque(): boolean;
  getActiveCount(): number;
  getDecalChannelFormats(): {
    readonly color: GPUTextureFormat;
    readonly normal: GPUTextureFormat;
    readonly roughness: GPUTextureFormat;
  };
  /** Installs pre-opaque Route B `decal-project` (`fs_depth`) writing 3 premultiplied DBuffer channels without GBuffer normals. */
  installPreOpaqueChannels(
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    options: ProjectedDecalPreOpaqueOptions,
  ): Result<ProjectedDecalChannelHandles | undefined, KernelError>;
  dispose(): void;
}

const DECAL_PREMULTIPLIED_BLEND: GPUBlendState = {
  color: {
    srcFactor: 'src-alpha',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  },
  alpha: {
    srcFactor: 'one',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  },
};

function composeDecalApplyHdrWgsl(hasGBuffer: boolean): string {
  return [
    KERNEL_WGSL_IBL_ENERGY_COMP,
    KERNEL_WGSL_PBR_BRDF,
    hasGBuffer ? DECAL_APPLY_HDR_GBUFFER_WGSL : DECAL_APPLY_HDR_FORWARD_WGSL,
  ].join('\n');
}

function writeUvMatrix(
  out: Float32Array,
  offset: number,
  uv: ProjectedDecalUvTransform | undefined,
): void {
  const sx = uv?.scale?.[0] ?? 1;
  const sy = uv?.scale?.[1] ?? 1;
  const px = uv?.physicalUvScale?.[0] ?? 1;
  const py = uv?.physicalUvScale?.[1] ?? 1;
  const rot = uv?.rotation ?? 0;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  out[offset] = c * sx * px;
  out[offset + 1] = -s * sy * px;
  out[offset + 2] = (uv?.offset?.[0] ?? 0) * px;
  out[offset + 3] = 0;
  out[offset + 4] = s * sx * py;
  out[offset + 5] = c * sy * py;
  out[offset + 6] = (uv?.offset?.[1] ?? 0) * py;
  out[offset + 7] = 0;
}

function packDecalParams(out: Float32Array, index: number, decal: ProjectedDecalDrawInput): void {
  const off = index * PROJECTED_DECAL_PARAM_WORDS;
  out.fill(0, off, off + PROJECTED_DECAL_PARAM_WORDS);
  out.set(decal.inverse, off);
  out.set(decal.transform, off + 16);
  out[off + 32] = decal.baseColor[0];
  out[off + 33] = decal.baseColor[1];
  out[off + 34] = decal.baseColor[2];
  out[off + 35] = decal.baseColor[3];
  out[off + 36] = decal.colorOpacity;
  out[off + 37] = decal.normalOpacity;
  out[off + 38] = decal.roughnessOpacity;
  out[off + 39] = decal.opacity;
  out[off + 40] = decal.roughness;
  out[off + 41] = decal.normalScale[0];
  out[off + 42] = decal.normalScale[1];
  out[off + 43] = decal.normalThreshold;
  out[off + 44] = decal.hasNormalTexture ? 1 : 0;
  out[off + 45] = decal.roughnessChannel;
  out[off + 46] = decal.alphaCutoff;
  writeUvMatrix(out, off + 48, decal.colorUv);
  writeUvMatrix(out, off + 56, decal.normalUv);
  writeUvMatrix(out, off + 64, decal.roughnessUv);
}

function buildDecalProjectGroup1Layout(
  withSceneNormal: boolean,
): readonly KernelBindGroupLayoutEntry[] {
  return [
    {
      binding: 0,
      buffer: {
        type: 'uniform',
        hasDynamicOffset: true,
        size: PROJECTED_DECAL_PARAM_STRIDE,
      },
    },
    { binding: 1, texture: { sampleType: 'depth', viewDimension: '2d' } },
    ...(withSceneNormal
      ? [{ binding: 2, texture: { sampleType: 'uint' as const, viewDimension: '2d' as const } }]
      : []),
    { binding: 3, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 4, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 5, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 6, sampler: { type: 'filtering' } },
    { binding: 7, sampler: { type: 'filtering' } },
    { binding: 8, sampler: { type: 'filtering' } },
  ];
}

const DECAL_PROJECT_COLOR_TARGETS = [
  { format: PROJECTED_DECAL_COLOR_FORMAT, blendState: DECAL_PREMULTIPLIED_BLEND },
  { format: PROJECTED_DECAL_NORMAL_FORMAT, blendState: DECAL_PREMULTIPLIED_BLEND },
  { format: PROJECTED_DECAL_ROUGHNESS_FORMAT, blendState: DECAL_PREMULTIPLIED_BLEND },
] as const;

interface DecalShaderBundle {
  readonly projectDepthShader: ShaderProgramId;
  readonly projectDeferredFullShader: ShaderProgramId | undefined;
  readonly projectDeferredCompactShader: ShaderProgramId | undefined;
  readonly applyGbufShader: ShaderProgramId;
  readonly applyFwdShader: ShaderProgramId;
  readonly applyDeferredShader: ShaderProgramId;
  readonly applyDeferredCompactShader: ShaderProgramId | undefined;
}

function registerProjectedDecalShaders(
  assets: KernelAssetApi,
  name: string,
  hdrFormat: GPUTextureFormat,
): Result<DecalShaderBundle, KernelError> {
  const viewGroupLayout: readonly KernelBindGroupLayoutEntry[] = [
    { binding: 0, buffer: { type: 'uniform' } },
  ];
  const projectDepthRes = assets.registerShaderProgram({
    code: WGSL_DECAL_PROJECT_DEPTH,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_depth',
    layoutFamilyId: 0,
    bindGroupLayouts: [viewGroupLayout, buildDecalProjectGroup1Layout(false)],
    colorTargets: DECAL_PROJECT_COLOR_TARGETS,
    label: `${name}.project`,
  });
  if (!projectDepthRes.ok) return projectDepthRes;

  const projectDeferredFullRes = assets.registerShaderProgram({
    code: WGSL_DECAL_PROJECT_DEFERRED_FULL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    bindGroupLayouts: [viewGroupLayout, buildDecalProjectGroup1Layout(true)],
    colorTargets: DECAL_PROJECT_COLOR_TARGETS,
    label: `${name}.project-deferred`,
  });
  const projectDeferredCompactRes = assets.registerShaderProgram({
    code: WGSL_DECAL_PROJECT_DEFERRED_COMPACT,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    bindGroupLayouts: [viewGroupLayout, buildDecalProjectGroup1Layout(true)],
    colorTargets: DECAL_PROJECT_COLOR_TARGETS,
    label: `${name}.project-deferred-compact`,
  });

  const applyGbufRes = assets.registerShaderProgram({
    code: composeDecalApplyHdrWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${name}.apply-gbuf`,
  });
  if (!applyGbufRes.ok) return applyGbufRes;

  const applyFwdRes = assets.registerShaderProgram({
    code: composeDecalApplyHdrWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${name}.apply-fwd`,
  });
  if (!applyFwdRes.ok) return applyFwdRes;

  const applyDeferredRes = assets.registerShaderProgram({
    code: DECAL_APPLY_DEFERRED_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rg32uint', 'r32uint', 'r32uint'],
    label: `${name}.apply-deferred`,
  });
  if (!applyDeferredRes.ok) return applyDeferredRes;

  const applyDeferredCompactRes = assets.registerShaderProgram({
    code: DECAL_APPLY_DEFERRED_COMPACT_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_default_gbuffer',
    layoutFamilyId: 0,
    colorFormats: ['r32uint', 'r32uint', 'r32uint'],
    label: `${name}.apply-deferred-compact`,
  });

  return ok({
    projectDepthShader: projectDepthRes.value,
    projectDeferredFullShader: projectDeferredFullRes.ok ? projectDeferredFullRes.value : undefined,
    projectDeferredCompactShader: projectDeferredCompactRes.ok
      ? projectDeferredCompactRes.value
      : undefined,
    applyGbufShader: applyGbufRes.value,
    applyFwdShader: applyFwdRes.value,
    applyDeferredShader: applyDeferredRes.value,
    applyDeferredCompactShader: applyDeferredCompactRes.ok
      ? applyDeferredCompactRes.value
      : undefined,
  });
}

function createDisabledProjectedDecalHandle(
  name: string,
  stage: KernelRenderFeatureStage,
  initialEnabled: boolean,
  initialRouteB: boolean,
): ProjectedDecalKernelFeatureHandle {
  let enabled = initialEnabled;
  let routeBPreOpaque = initialRouteB;
  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    get enabled() {
      return false;
    },
    install() {
      return ok(undefined);
    },
  };
  return {
    feature,
    supported: false,
    setDecals() {},
    setEnabled(next) {
      enabled = next;
    },
    setRouteBPreOpaque(active) {
      routeBPreOpaque = active;
    },
    isRouteBPreOpaque() {
      return routeBPreOpaque;
    },
    getActiveCount() {
      return enabled ? 0 : 0;
    },
    getDecalChannelFormats() {
      return {
        color: PROJECTED_DECAL_COLOR_FORMAT,
        normal: PROJECTED_DECAL_NORMAL_FORMAT,
        roughness: PROJECTED_DECAL_ROUGHNESS_FORMAT,
      };
    },
    installPreOpaqueChannels() {
      return ok(undefined);
    },
    dispose() {},
  };
}

export function createProjectedDecalKernelFeature(
  assets: KernelAssetApi,
  options: ProjectedDecalKernelFeatureOptions = {},
): Result<ProjectedDecalKernelFeatureHandle, KernelError> {
  const name = options.name ?? 'kernel.projected-decals';
  const stage: KernelRenderFeatureStage = options.stage ?? 'after-opaque';
  const hdrFormat: GPUTextureFormat = options.hdrFormat ?? 'rgba16float';
  const rgba16floatRenderable = options.rgba16floatRenderable !== false;
  let enabled = options.enabled ?? false;
  let routeBPreOpaque = options.routeBPreOpaque === true;

  if (!rgba16floatRenderable) {
    return ok(createDisabledProjectedDecalHandle(name, stage, enabled, routeBPreOpaque));
  }

  const shadersRes = registerProjectedDecalShaders(assets, name, hdrFormat);
  if (!shadersRes.ok) return shadersRes;
  const {
    projectDepthShader,
    projectDeferredFullShader,
    projectDeferredCompactShader,
    applyGbufShader,
    applyFwdShader,
    applyDeferredShader,
    applyDeferredCompactShader,
  } = shadersRes.value;

  const paramBufBytes = PROJECTED_DECAL_MAX * PROJECTED_DECAL_PARAM_STRIDE;
  const paramBufRes = assets.createBuffer(
    {
      size: paramBufBytes,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      label: `${name}.params`,
    },
    new Uint8Array(paramBufBytes),
  );
  if (!paramBufRes.ok) return paramBufRes;
  const paramBuffer: BufferId = paramBufRes.value;

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
  if (!samplerRes.ok) return samplerRes;
  const linearSampler: SamplerId = samplerRes.value;

  const whiteTexRes = assets.createTexture(
    { width: 1, height: 1, format: 1, usage: 0x04 | 0x02, label: `${name}.default-white` },
    new Uint8Array([255, 255, 255, 255]),
  );
  if (!whiteTexRes.ok) return whiteTexRes;
  const defaultWhiteTex: TextureId = whiteTexRes.value;

  const flatNormalRes = assets.createTexture(
    { width: 1, height: 1, format: 1, usage: 0x04 | 0x02, label: `${name}.default-normal` },
    new Uint8Array([128, 128, 255, 255]),
  );
  if (!flatNormalRes.ok) return flatNormalRes;
  const defaultNormalTex: TextureId = flatNormalRes.value;

  let decals: readonly ProjectedDecalDrawInput[] = [];
  const packedF32 = new Float32Array(PROJECTED_DECAL_MAX * PROJECTED_DECAL_PARAM_WORDS);
  const packedBytes = new Uint8Array(packedF32.buffer);
  const viewUboF32 = new Float32Array(36);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const applyUboF32 = new Float32Array(52);
  const applyUboBytes = new Uint8Array(applyUboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const invViewScratch = new Float32Array(16);
  const decalDynOffsets = Array.from(
    { length: PROJECTED_DECAL_MAX },
    (_, i) => new Uint32Array([i * PROJECTED_DECAL_PARAM_STRIDE]),
  );

  const writeVec3OrDefault = (
    out: Float32Array,
    offset: number,
    vec: ArrayLike<number> | undefined,
    dx: number,
    dy: number,
    dz: number,
  ): void => {
    if (vec === undefined) {
      out[offset] = dx;
      out[offset + 1] = dy;
      out[offset + 2] = dz;
      return;
    }
    out[offset] = vec[0] ?? dx;
    out[offset + 1] = vec[1] ?? dy;
    out[offset + 2] = vec[2] ?? dz;
  };

  const packDecalApplyLighting = (out: Float32Array, frame: KernelStandardPipelineFrame): void => {
    const sun = frame.lights?.find((l) => l.kind === 'directional');
    writeVec3OrDefault(out, 32, frame.camera.position, 0, 0, 0);
    out[35] = sun !== undefined ? 1 : 0;

    writeVec3OrDefault(out, 36, sun?.direction, 0, -1, 0);
    out[39] = 0;

    writeVec3OrDefault(out, 40, sun?.color, 1, 1, 1);
    out[43] = sun?.intensity ?? 0;

    const sky = frame.skylight;
    writeVec3OrDefault(out, 44, sky?.skyColor, 0, 0, 0);
    out[47] = sky?.intensity ?? 0;

    out[48] = frame.camera.projection === 'orthographic' ? 1 : 0;
    out[49] = 0;
    out[50] = 0;
    out[51] =
      frame.gbufferNormalMode === 'world' ? 2 : frame.gbufferNormalMode === 'view-packed' ? 1 : 0;
  };

  const installDeferredDecalApplyPass = (
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
    scaleDesc: { readonly scale?: number },
    deferredNormalPacked: KernelGraphTextureHandle,
    deferredAlbedo: KernelGraphTextureHandle,
    deferredSpecular: KernelGraphTextureHandle,
    dColor: KernelGraphTextureHandle,
    dNormal: KernelGraphTextureHandle,
    dRough: KernelGraphTextureHandle,
  ): Result<void, KernelError> => {
    const isCompactGbuf =
      deferredNormalPacked.format === 'r32uint' && applyDeferredCompactShader !== undefined;
    const normalOutRes = builder.createTexture('decal-gbuf-normal-packed', {
      format: isCompactGbuf ? 'r32uint' : 'rg32uint',
      ...scaleDesc,
    });
    if (!normalOutRes.ok) return normalOutRes;
    const albedoOutRes = builder.createTexture('decal-gbuf-albedo', {
      format: 'r32uint',
      ...scaleDesc,
    });
    if (!albedoOutRes.ok) return albedoOutRes;
    const specOutRes = builder.createTexture('decal-gbuf-specular', {
      format: 'r32uint',
      ...scaleDesc,
    });
    if (!specOutRes.ok) return specOutRes;
    let defApplyBgId = 0;
    const defApplyRes = builder.addRasterPass('decal-apply', {
      when: () => enabled,
      reads: [deferredNormalPacked, deferredAlbedo, deferredSpecular, dColor, dNormal, dRough],
      colorAttachments: [
        {
          target: normalOutRes.value,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 0],
        },
        {
          target: albedoOutRes.value,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 0],
        },
        {
          target: specOutRes.value,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 0],
        },
      ],
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, deferredNormalPacked);
        res.bindTexture(b, 1, deferredAlbedo);
        res.bindTexture(b, 2, deferredSpecular);
        res.bindTexture(b, 3, dColor);
        res.bindTexture(b, 4, dNormal);
        res.bindTexture(b, 5, dRough);
        defApplyBgId = b.finish();
      },
      encode(pass) {
        pass.drawFullscreen(
          isCompactGbuf ? applyDeferredCompactShader : applyDeferredShader,
          defApplyBgId as BindingSetId,
        );
      },
    });
    if (!defApplyRes.ok) return defApplyRes;
    targets.setExtra?.('deferredGbufNormalPacked', normalOutRes.value);
    targets.setExtra?.('deferredGbufAlbedo', albedoOutRes.value);
    targets.setExtra?.('deferredGbufSpecular', specOutRes.value);
    return ok(undefined);
  };

  const installForwardDecalApplyPass = (
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
    scaleDesc: { readonly scale?: number },
    srcColor: KernelGraphTextureHandle,
    depthView: ReturnType<
      Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0]['view']
    >,
    dColor: KernelGraphTextureHandle,
    dNormal: KernelGraphTextureHandle,
    dRough: KernelGraphTextureHandle,
    gbuffer:
      | {
          readonly normal: KernelGraphTextureHandle;
          readonly diffuse: KernelGraphTextureHandle;
          readonly metalRough: KernelGraphTextureHandle;
        }
      | undefined,
  ): Result<void, KernelError> => {
    const outRes = builder.createTexture(`${name}.output`, {
      format: hdrFormat,
      ...scaleDesc,
    });
    if (!outRes.ok) return outRes;

    let applyBgId = 0;
    const applyReads =
      gbuffer !== undefined
        ? [
            srcColor,
            depthView,
            dColor,
            dNormal,
            dRough,
            gbuffer.normal,
            gbuffer.diffuse,
            gbuffer.metalRough,
          ]
        : [srcColor, depthView, dColor, dNormal, dRough];

    const applyPassRes = builder.addRasterPass('decal-apply', {
      when: () => enabled,
      reads: applyReads,
      colorAttachments: [
        { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      prepare(frame, res) {
        kernelMat4Invert(frame.camera.viewProj, invVpScratch);
        if (frame.camera.view !== undefined) {
          kernelMat4Invert(frame.camera.view, invViewScratch);
        } else {
          invViewScratch.fill(0);
          invViewScratch[0] = 1;
          invViewScratch[5] = 1;
          invViewScratch[10] = 1;
          invViewScratch[15] = 1;
        }
        applyUboF32.set(invVpScratch, 0);
        applyUboF32.set(invViewScratch, 16);
        packDecalApplyLighting(applyUboF32, frame);

        const slice = res.writeUniform(applyUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        res.bindTexture(b, 1, srcColor);
        res.bindTexture(b, 2, depthView);
        res.bindTexture(b, 3, dColor);
        res.bindTexture(b, 4, dNormal);
        res.bindTexture(b, 5, dRough);
        if (gbuffer !== undefined) {
          res.bindTexture(b, 6, gbuffer.normal);
          res.bindTexture(b, 7, gbuffer.diffuse);
          res.bindTexture(b, 8, gbuffer.metalRough);
        }
        applyBgId = b.finish();
      },
      encode(pass) {
        pass.drawFullscreen(
          gbuffer !== undefined ? applyGbufShader : applyFwdShader,
          applyBgId as BindingSetId,
        );
      },
    });
    if (!applyPassRes.ok) return applyPassRes;
    targets.setCurrentColor?.(outRes.value);
    return ok(undefined);
  };

  const resolveProjectShader = (
    deferredNormalPacked: KernelGraphTextureHandle | undefined,
  ): { readonly shader: ShaderProgramId; readonly bindSceneNormal: boolean } => {
    if (deferredNormalPacked === undefined) {
      return { shader: projectDepthShader, bindSceneNormal: false };
    }
    if (deferredNormalPacked.format === 'r32uint' && projectDeferredCompactShader !== undefined) {
      return { shader: projectDeferredCompactShader, bindSceneNormal: true };
    }
    if (deferredNormalPacked.format === 'rg32uint' && projectDeferredFullShader !== undefined) {
      return { shader: projectDeferredFullShader, bindSceneNormal: true };
    }
    return { shader: projectDepthShader, bindSceneNormal: false };
  };

  const installDecalProjectPass = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    depthSource: KernelGraphTextureHandle,
    extentDesc: { readonly scale?: number; readonly width?: number; readonly height?: number },
    deferredNormalPacked: KernelGraphTextureHandle | undefined,
  ): Result<ProjectedDecalChannelHandles, KernelError> => {
    const depthView = builder.view(depthSource, { aspect: 'depth-only' });
    const dColorRes = builder.createTexture('decal-color', {
      format: PROJECTED_DECAL_COLOR_FORMAT,
      ...extentDesc,
    });
    if (!dColorRes.ok) return dColorRes;
    const dNormalRes = builder.createTexture('decal-normal', {
      format: PROJECTED_DECAL_NORMAL_FORMAT,
      ...extentDesc,
    });
    if (!dNormalRes.ok) return dNormalRes;
    const dRoughRes = builder.createTexture('decal-roughness', {
      format: PROJECTED_DECAL_ROUGHNESS_FORMAT,
      ...extentDesc,
    });
    if (!dRoughRes.ok) return dRoughRes;

    const { shader: activeProjectShader, bindSceneNormal } =
      resolveProjectShader(deferredNormalPacked);
    let viewBgId = 0;
    const decalBgIds: number[] = [];

    const projectPassRes = builder.addRasterPass(PROJECTED_DECAL_PROJECT_LABEL, {
      when: () => enabled,
      reads:
        bindSceneNormal && deferredNormalPacked !== undefined
          ? [depthView, deferredNormalPacked]
          : [depthView],
      colorAttachments: [
        { target: dColorRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        { target: dNormalRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        { target: dRoughRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      prepare(frame, res) {
        const count = Math.min(decals.length, PROJECTED_DECAL_MAX);
        decalBgIds.length = 0;
        if (count === 0) return;

        for (let i = 0; i < count; i++) {
          packDecalParams(packedF32, i, decals[i] as ProjectedDecalDrawInput);
        }
        assets.writeBuffer(
          paramBuffer,
          0,
          packedBytes.subarray(0, count * PROJECTED_DECAL_PARAM_STRIDE),
        );

        kernelMat4Invert(frame.camera.viewProj, invVpScratch);
        viewUboF32.set(frame.camera.viewProj, 0);
        viewUboF32.set(invVpScratch, 16);
        viewUboF32[32] = 0;
        viewUboF32[33] = 0;
        viewUboF32[34] = frame.camera.projection === 'orthographic' ? 1 : 0;
        viewUboF32[35] = 0;
        const viewSlice = res.writeUniform(viewUboBytes);
        const vb = res.beginBindingSet();
        vb.bindUniformSlice(0, viewSlice.offset, viewSlice.length);
        viewBgId = vb.finish();

        for (let i = 0; i < count; i++) {
          const d = decals[i] as ProjectedDecalDrawInput;
          const db = res.beginBindingSet();
          db.bindBuffer(0, paramBuffer, 0);
          res.bindTexture(db, 1, depthView);
          if (bindSceneNormal && deferredNormalPacked !== undefined) {
            res.bindTexture(db, 2, deferredNormalPacked);
          }
          db.bindTexture(3, d.colorTextureId ?? defaultWhiteTex);
          db.bindTexture(4, d.normalTextureId ?? defaultNormalTex);
          db.bindTexture(5, d.roughnessTextureId ?? defaultWhiteTex);
          db.bindSampler(6, linearSampler);
          db.bindSampler(7, linearSampler);
          db.bindSampler(8, linearSampler);
          decalBgIds.push(db.finish());
        }
      },
      encode(pass) {
        if (decalBgIds.length === 0) return;
        pass.setShaderPipeline(activeProjectShader);
        pass.setBindGroup(0, viewBgId as BindingSetId);
        for (let i = 0; i < decalBgIds.length; i++) {
          pass.setBindGroup(1, decalBgIds[i] as BindingSetId, decalDynOffsets[i]);
          pass.draw(6);
        }
      },
    });
    if (!projectPassRes.ok) return projectPassRes;
    return ok({
      color: dColorRes.value,
      normal: dNormalRes.value,
      roughness: dRoughRes.value,
    });
  };

  const installPreOpaqueChannels = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    preOpaque: ProjectedDecalPreOpaqueOptions,
  ): Result<ProjectedDecalChannelHandles | undefined, KernelError> => {
    const extentDesc =
      preOpaque.width !== undefined && preOpaque.height !== undefined
        ? { width: preOpaque.width, height: preOpaque.height }
        : preOpaque.scale !== undefined && preOpaque.scale < 0.999
          ? { scale: preOpaque.scale }
          : {};
    const projected = installDecalProjectPass(builder, preOpaque.depth, extentDesc, undefined);
    if (!projected.ok) return projected;
    preOpaque.targets?.setExtra?.('decalColor', projected.value.color);
    preOpaque.targets?.setExtra?.('decalNormal', projected.value.normal);
    preOpaque.targets?.setExtra?.('decalRoughness', projected.value.roughness);
    return projected;
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    before: [
      'kernel.capsule-shadow',
      'kernel.pcss-contact',
      'kernel.subsurface-scatter',
      'lumen-hwrt',
      'baked-field',
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.atmosphere-sky',
      'kernel.atmosphere-sky.aerial',
      'kernel.volumetric-cloud',
      'kernel.points-lines',
    ],
    get enabled() {
      return enabled;
    },
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const deferredNormalPacked = targets.extras?.deferredGbufNormalPacked;
      const deferredAlbedo = targets.extras?.deferredGbufAlbedo;
      const deferredSpecular = targets.extras?.deferredGbufSpecular;
      const isDeferred =
        deferredNormalPacked !== undefined &&
        deferredAlbedo !== undefined &&
        deferredSpecular !== undefined;

      // Suppress legacy post-opaque Forward HDR decal apply when Route B already projected pre-opaque.
      if (
        !isDeferred &&
        (routeBPreOpaque ||
          targets.extras?.forwardScreenData !== undefined ||
          targets.extras?.forwardScreenSurface !== undefined)
      ) {
        return ok(undefined);
      }

      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthSource =
        targets.resolvedDepth ?? targets.extras?.resolvedDepth ?? targets.sceneDepth;
      const depthView = builder.view(depthSource, { aspect: 'depth-only' });
      const scaleDesc =
        targets.sceneScale !== undefined && targets.sceneScale < 0.999
          ? { scale: targets.sceneScale }
          : {};

      const projectedRes = installDecalProjectPass(
        builder,
        depthSource,
        scaleDesc,
        isDeferred ? deferredNormalPacked : undefined,
      );
      if (!projectedRes.ok) return projectedRes;
      const { color: dColor, normal: dNormal, roughness: dRough } = projectedRes.value;

      if (isDeferred) {
        return installDeferredDecalApplyPass(
          builder,
          targets,
          scaleDesc,
          deferredNormalPacked,
          deferredAlbedo,
          deferredSpecular,
          dColor,
          dNormal,
          dRough,
        );
      }

      const gbufNormal = targets.extras?.gbufNormal as KernelGraphTextureHandle | undefined;
      const gbufDiffuse = targets.extras?.gbufDiffuse as KernelGraphTextureHandle | undefined;
      const gbufMr = targets.extras?.gbufMetalRough as KernelGraphTextureHandle | undefined;
      const gbuffer =
        gbufNormal !== undefined && gbufDiffuse !== undefined && gbufMr !== undefined
          ? { normal: gbufNormal, diffuse: gbufDiffuse, metalRough: gbufMr }
          : undefined;
      return installForwardDecalApplyPass(
        builder,
        targets,
        scaleDesc,
        srcColor,
        depthView,
        dColor,
        dNormal,
        dRough,
        gbuffer,
      );
    },
  };

  return ok({
    feature,
    supported: true,
    setDecals(next) {
      decals = next;
    },
    setEnabled(next) {
      enabled = next;
    },
    setRouteBPreOpaque(active) {
      routeBPreOpaque = active;
    },
    isRouteBPreOpaque() {
      return routeBPreOpaque;
    },
    getActiveCount() {
      return enabled ? decals.length : 0;
    },
    getDecalChannelFormats() {
      return {
        color: PROJECTED_DECAL_COLOR_FORMAT,
        normal: PROJECTED_DECAL_NORMAL_FORMAT,
        roughness: PROJECTED_DECAL_ROUGHNESS_FORMAT,
      };
    },
    installPreOpaqueChannels,
    dispose() {
      assets.destroyBuffer(paramBuffer);
      assets.destroySampler(linearSampler);
      assets.destroyTexture(defaultWhiteTex);
      assets.destroyTexture(defaultNormalTex);
      assets.destroyShaderProgram(projectDepthShader);
      if (projectDeferredFullShader !== undefined) {
        assets.destroyShaderProgram(projectDeferredFullShader);
      }
      if (projectDeferredCompactShader !== undefined) {
        assets.destroyShaderProgram(projectDeferredCompactShader);
      }
      assets.destroyShaderProgram(applyGbufShader);
      assets.destroyShaderProgram(applyFwdShader);
      assets.destroyShaderProgram(applyDeferredShader);
      if (applyDeferredCompactShader !== undefined) {
        assets.destroyShaderProgram(applyDeferredCompactShader);
      }
    },
  });
}
