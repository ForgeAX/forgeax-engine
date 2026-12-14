import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
import { hasPositiveLightRadiance } from './math.js';
// Route B Fused Forward Screen Pass (#5368): `forward-screen-data` 2x2 `rgba16float` tiled atlas.
// Pre-opaque pass chain (mutually exclusive with Route A `forward-directional-shadow`):
//   1. `forward-screen-neutral` (1x1 `rgba8unorm`, clear [0, 0, 0, 0]) for inactive slots
//   2. `forward-contact-shadow` (`r8unorm` 1 B/px at (W, H)) fusing `capsuleShadow * traceDirectionalContactShadow`
//      using `capsules` (`rgba32float`) + `capsuleTiles` (`rgba32uint` 16x16 tile table) and infinite Reverse-Z safe depth linearizer
//   3. `forward-screen-compose` (`rgba16float` 2x2 atlas at (2*W, 2*H)):
//      - Tile 0 (0, 0): (0, contact * capsule, 0, ao)
//      - Tile 1 (W, 0): decalColor (premultiplied rgb, coverage a)
//      - Tile 2 (0, H): decalNormal (premultiplied world normal xyz, coverage a)
//      - Tile 3 (W, H): decalRoughness (premultiplied roughness r, coverage a)
// Publishes `forwardScreenData` and `forwardScreenSurface` into `targets.extras` for BasePass `@group(0) @binding(29)`.

import { CAPSULE_SHADOW_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi, KernelBindGroupLayoutEntry } from '../contract.js';
import { TEXTURE_FORMAT_RGBA32_FLOAT, TEXTURE_FORMAT_RGBA32_UINT } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';
import type { BindingSetId, ShaderProgramId, TextureId } from '../handles.js';
import type { CapsuleShadowRouteBProducer } from './features/capsule-shadow-feature.js';
import type { ProjectedDecalChannelHandles } from './features/projected-decal-feature.js';
import { kernelMat4Invert } from './math.js';
import type { KernelStandardCameraInput, KernelStandardPipelineFrame } from './types.js';

const FORWARD_SCREEN_NEUTRAL_LABEL = 'forward-screen-neutral';

export { FORWARD_SCREEN_NEUTRAL_LABEL as FORWARD_SCREEN_NEUTRAL_PASS };

const FORWARD_CONTACT_SHADOW_LABEL = 'forward-contact-shadow';

export { FORWARD_CONTACT_SHADOW_LABEL as FORWARD_CONTACT_SHADOW_PASS };

const FORWARD_SCREEN_COMPOSE_LABEL = 'forward-screen-compose';

export { FORWARD_SCREEN_COMPOSE_LABEL as FORWARD_SCREEN_COMPOSE_PASS };
export const FORWARD_SCREEN_DATA_TARGET = 'forward-screen-data';

const FORWARD_SCREEN_DATA_EXTRA_SLOT = 'forwardScreenData';

export { FORWARD_SCREEN_DATA_EXTRA_SLOT as FORWARD_SCREEN_DATA_EXTRA_KEY };

const FORWARD_SCREEN_SURFACE_EXTRA_SLOT = 'forwardScreenSurface';

export { FORWARD_SCREEN_SURFACE_EXTRA_SLOT as FORWARD_SCREEN_SURFACE_EXTRA_KEY };

export const FORWARD_SCREEN_NEUTRAL_FORMAT: GPUTextureFormat = 'rgba8unorm';
export const FORWARD_CONTACT_SHADOW_FORMAT: GPUTextureFormat = 'r8unorm';
export const FORWARD_SCREEN_DATA_FORMAT: GPUTextureFormat = 'rgba16float';

/** Compact view uniform for `forward-contact-shadow`: 2 mat4 + 2 vec4 = 40 floats = 160 bytes. */
export const FORWARD_CONTACT_VIEW_UBO_FLOATS = 40;
export const FORWARD_CONTACT_VIEW_UBO_BYTES = FORWARD_CONTACT_VIEW_UBO_FLOATS * 4;
/** Per-frame control uniform for `forward-contact-shadow`: vec4<f32> = 16 bytes. */
export const FORWARD_CONTACT_FRAME_UBO_FLOATS = 4;
export const FORWARD_CONTACT_FRAME_UBO_BYTES = FORWARD_CONTACT_FRAME_UBO_FLOATS * 4;
/** `ScreenParameters` uniform for `forward-screen-compose`: 2 vec4<u32> = 32 bytes. */
export const FORWARD_SCREEN_COMPOSE_UBO_WORDS = 8;
export const FORWARD_SCREEN_COMPOSE_UBO_BYTES = FORWARD_SCREEN_COMPOSE_UBO_WORDS * 4;

const GPU_TEX_USAGE_COPY_DST = 0x02;
const GPU_TEX_USAGE_TEXTURE_BINDING = 0x04;
const GPU_TEX_USAGE_COPY_SRC = 0x01;

export interface ForwardScreenDataDemandInput {
  readonly forwardContactShadows?: boolean | undefined;
  readonly forwardCapsuleShadows?: boolean | undefined;
  readonly projectedDecalCount?: number | undefined;
  /** Route A and Route B are mutually exclusive; Route B is inactive when Route A is admitted. */
  readonly routeAAdmitted?: boolean | undefined;
}

/**
 * Authoritative Route B trigger (`forwardScreenDemand` in `9f09ae2490~1`):
 * active when contact shadows, capsule shadows, or projected decals are present
 * and Route A (`forward-directional-shadow`) is not selected.
 */
export function hasForwardScreenDataDemand(input: ForwardScreenDataDemandInput): boolean {
  if (input.routeAAdmitted === true) return false;
  return (
    input.forwardContactShadows === true ||
    input.forwardCapsuleShadows === true ||
    (input.projectedDecalCount ?? 0) > 0
  );
}

/** 2x2 tiled atlas extent for `forward-screen-data` (`(2 * W, 2 * H)`). */
export function computeForwardScreenDataAtlasExtent(
  width: number,
  height: number,
): { readonly width: number; readonly height: number } {
  return {
    width: Math.max(1, width | 0) * 2,
    height: Math.max(1, height | 0) * 2,
  };
}

/**
 * Infinite Reverse-Z safe depth linearizer (`DTL-P0-6`):
 * Perspective uses `near / max(d + (1 - d) * (near / far), 1e-7)` so `far = Infinity`
 * evaluates `near / far = 0` cleanly without `Infinity / Infinity = NaN`.
 */
export function linearizeReverseZDepth(
  deviceZ: number,
  near: number,
  far: number,
  orthographic: boolean,
): number {
  if (orthographic) {
    return far - deviceZ * (far - near);
  }
  const nearOverFar = Number.isFinite(far) && far > 0 ? near / far : 0;
  return near / Math.max(deviceZ + (1 - deviceZ) * nearOverFar, 1e-7);
}

export interface ForwardContactViewUniformInput {
  readonly worldViewProj: ArrayLike<number>;
  readonly inverseViewProj: ArrayLike<number>;
  readonly lightDir: readonly [number, number, number];
  readonly rayLength: number;
  readonly near: number;
  readonly far: number;
  readonly orthographic: boolean;
}

/** Packs the 160-byte `ForwardContactView` uniform (`@group(0) @binding(0)`). */
export function packForwardContactViewUniform(
  outF32: Float32Array,
  input: ForwardContactViewUniformInput,
): void {
  for (let i = 0; i < 16; i++) {
    outF32[i] = input.worldViewProj[i] ?? 0;
    outF32[16 + i] = input.inverseViewProj[i] ?? 0;
  }
  outF32[32] = input.lightDir[0];
  outF32[33] = input.lightDir[1];
  outF32[34] = input.lightDir[2];
  outF32[35] = Math.max(0, input.rayLength);
  outF32[36] = Math.max(1e-4, input.near);
  outF32[37] = Number.isFinite(input.far)
    ? Math.max(input.far, Math.max(1e-4, input.near) + 0.01)
    : 1e20;
  outF32[38] = input.orthographic ? 1 : 0;
  outF32[39] = 0;
}

/**
 * Packs the 16-byte `frame` uniform (`@group(1) @binding(1)`):
 * `[temporalFrameIndex % 64, Number(hasContact), coneHalfAngle, Math.ceil(width / 16)]`.
 */
export function packForwardContactFrameUniform(
  outF32: Float32Array,
  temporalFrameIndex: number,
  hasContact: boolean,
  coneHalfAngle: number,
  width: number,
): void {
  outF32[0] = (((temporalFrameIndex | 0) % 64) + 64) % 64;
  outF32[1] = hasContact ? 1 : 0;
  outF32[2] = Math.max(0, coneHalfAngle);
  outF32[3] = Math.max(1, Math.ceil(Math.max(1, width | 0) / 16));
}

/**
 * Packs the 32-byte `ScreenParameters` uniform (`@group(0) @binding(0)` of `forward-screen-compose`):
 * `size = vec4u(W, H, 0, 0)`, `enabled = vec4u(hasAo, hasContactOrCapsule, hasDecals, 0)`.
 */
export function packForwardScreenComposeParams(
  outU32: Uint32Array,
  width: number,
  height: number,
  hasAo: boolean,
  hasContactOrCapsule: boolean,
  hasDecals: boolean,
): void {
  outU32[0] = Math.max(1, width | 0) >>> 0;
  outU32[1] = Math.max(1, height | 0) >>> 0;
  outU32[2] = 0;
  outU32[3] = 0;
  outU32[4] = hasAo ? 1 : 0;
  outU32[5] = hasContactOrCapsule ? 1 : 0;
  outU32[6] = hasDecals ? 1 : 0;
  outU32[7] = 0;
}

const FULLSCREEN_TRIANGLE_WGSL = PIPELINE_WGSL_ASSETS['forward_screen_data/001'];

const DEPTH_SURFACE_RECONSTRUCT_WGSL = PIPELINE_WGSL_ASSETS['forward_screen_data/002'];

/**
 * Authoritative Route B `forward-contact-shadow` WGSL (`7122a08ab8~1:forward-contact-shadow.wgsl`
 * + `contact-shadow.wgsl` + `capsule-shadow.wgsl`).
 * Writes `r8unorm` (1 B/px) fusing `capsuleShadow * traceDirectionalContactShadow` with a single
 * depth-surface reconstruction and infinite Reverse-Z safe depth linearizer (`DTL-P0-6`).
 */
export const WGSL_FORWARD_CONTACT_SHADOW = PIPELINE_WGSL_ASSETS['forward_screen_data/003']
  .replaceAll('__FX_TPL_0__', String(FULLSCREEN_TRIANGLE_WGSL))
  .replaceAll('__FX_TPL_1__', String(DEPTH_SURFACE_RECONSTRUCT_WGSL))
  .replaceAll('__FX_TPL_2__', String(CAPSULE_SHADOW_WGSL));

/**
 * Authoritative Route B `forward-screen-compose` WGSL (`7122a08ab8~1:forward-screen-compose.wgsl`).
 * Packs AO, fused contact*capsule shadow, and premultiplied DBuffer decals into a 2x2 `rgba16float` atlas.
 */
export const WGSL_FORWARD_SCREEN_COMPOSE = PIPELINE_WGSL_ASSETS[
  'forward_screen_data/004'
].replaceAll('__FX_TPL_0__', String(FULLSCREEN_TRIANGLE_WGSL));

/**
 * Authoritative Route B BasePass sampling helpers (`7122a08ab8~1:standard-cluster.wgsl:76-115`)
 * exported for Phase 2 BCD-Core `shared-shaders.ts` integration (`fs_forward_screen`).
 */
export const WGSL_FORWARD_SCREEN_DATA_BASEPASS_HELPERS =
  PIPELINE_WGSL_ASSETS['forward_screen_data/005'];

export interface ForwardScreenDataShaders {
  readonly forwardContact: ShaderProgramId;
  readonly forwardScreenCompose: ShaderProgramId;
  readonly neutralCapsulesTexture: TextureId;
  readonly neutralCapsuleTilesTexture: TextureId;
  readonly atlasFormat: GPUTextureFormat;
  dispose(): void;
}

export interface CreateForwardScreenDataShadersOptions {
  readonly atlasFormat?: GPUTextureFormat | undefined;
}

const CONTACT_GROUP0_LAYOUT: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, buffer: { type: 'uniform' } },
];

const CONTACT_GROUP1_LAYOUT: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, texture: { sampleType: 'depth', viewDimension: '2d' } },
  { binding: 1, buffer: { type: 'uniform' } },
  { binding: 3, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  { binding: 4, texture: { sampleType: 'uint', viewDimension: '2d' } },
];

const COMPOSE_GROUP0_LAYOUT: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, buffer: { type: 'uniform' } },
  { binding: 1, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  { binding: 2, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  { binding: 3, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  { binding: 4, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  { binding: 5, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
];

/** Registers Route B `forward-contact-shadow` (`r8unorm`) & `forward-screen-compose` (`rgba16float`) shaders and neutral capsule textures. */
export function createForwardScreenDataShaders(
  assets: KernelAssetApi,
  options: CreateForwardScreenDataShadersOptions = {},
): Result<ForwardScreenDataShaders, KernelError> {
  const atlasFormat: GPUTextureFormat = options.atlasFormat ?? FORWARD_SCREEN_DATA_FORMAT;

  const contactRes = assets.registerShaderProgram({
    code: WGSL_FORWARD_CONTACT_SHADOW,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    bindGroupLayouts: [CONTACT_GROUP0_LAYOUT, CONTACT_GROUP1_LAYOUT],
    colorFormats: [FORWARD_CONTACT_SHADOW_FORMAT],
    label: FORWARD_CONTACT_SHADOW_LABEL,
  });
  if (!contactRes.ok) return contactRes;

  const composeRes = assets.registerShaderProgram({
    code: WGSL_FORWARD_SCREEN_COMPOSE,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    bindGroupLayouts: [COMPOSE_GROUP0_LAYOUT],
    colorFormats: [atlasFormat],
    label: FORWARD_SCREEN_COMPOSE_LABEL,
  });
  if (!composeRes.ok) {
    assets.destroyShaderProgram(contactRes.value);
    return composeRes;
  }

  const neutralCapsRes = assets.createTexture(
    {
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_RGBA32_FLOAT,
      usage: GPU_TEX_USAGE_COPY_DST | GPU_TEX_USAGE_TEXTURE_BINDING,
      label: 'forward-screen-data.neutral-capsules',
    },
    new Uint8Array(16),
  );
  if (!neutralCapsRes.ok) {
    assets.destroyShaderProgram(contactRes.value);
    assets.destroyShaderProgram(composeRes.value);
    return neutralCapsRes;
  }

  const neutralTilesRes = assets.createTexture(
    {
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_RGBA32_UINT,
      usage: GPU_TEX_USAGE_COPY_DST | GPU_TEX_USAGE_TEXTURE_BINDING,
      label: 'forward-screen-data.neutral-capsule-tiles',
    },
    new Uint8Array(16),
  );
  if (!neutralTilesRes.ok) {
    assets.destroyShaderProgram(contactRes.value);
    assets.destroyShaderProgram(composeRes.value);
    assets.destroyTexture(neutralCapsRes.value);
    return neutralTilesRes;
  }

  return ok({
    forwardContact: contactRes.value,
    forwardScreenCompose: composeRes.value,
    neutralCapsulesTexture: neutralCapsRes.value,
    neutralCapsuleTilesTexture: neutralTilesRes.value,
    atlasFormat,
    dispose() {
      assets.destroyShaderProgram(contactRes.value);
      assets.destroyShaderProgram(composeRes.value);
      assets.destroyTexture(neutralCapsRes.value);
      assets.destroyTexture(neutralTilesRes.value);
    },
  });
}

export interface ForwardScreenDataInput {
  readonly size: { readonly width: number; readonly height: number };
  readonly depth: KernelGraphTextureHandle;
  readonly depthSampleCount?: 1 | 4 | undefined;
  readonly contact: boolean;
  readonly capsules?: boolean | undefined;
  readonly decals: ProjectedDecalChannelHandles | undefined;
  readonly ao: KernelGraphTextureHandle | undefined;
  readonly shaders: ForwardScreenDataShaders;
  readonly capsuleProducer?: CapsuleShadowRouteBProducer | undefined;
  readonly targets?: KernelPipelineTargets | undefined;
  readonly atlasFormat?: GPUTextureFormat | undefined;
  readonly getTemporalFrameIndex?: ((frame: KernelStandardPipelineFrame) => number) | undefined;
}

export interface ForwardScreenDataResult {
  readonly atlas: KernelGraphTextureHandle;
  readonly neutral: KernelGraphTextureHandle;
  readonly contact: KernelGraphTextureHandle | undefined;
}

function resolveContactLight(frame: KernelStandardPipelineFrame): {
  readonly direction: readonly [number, number, number];
  readonly rayLength: number;
} {
  const lights = frame.lights;
  if (lights !== undefined) {
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i];
      if (l !== undefined && l.kind === 'directional' && hasPositiveLightRadiance(l)) {
        return {
          direction: l.direction ?? [0, -1, 0],
          rayLength: l.contactShadowLength ?? 0,
        };
      }
    }
  }
  return {
    direction: frame.fallbackLightDir ?? [0, -1, 0],
    rayLength: 0,
  };
}

function isCameraOrthographic(camera: KernelStandardCameraInput): boolean {
  if (camera.projection === 'orthographic') return true;
  const proj = camera.proj;
  return proj !== undefined && Math.abs(proj[3] ?? 0) < 1e-6 && Math.abs(proj[11] ?? 0) < 1e-6;
}

function addForwardContactShadowPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: ForwardScreenDataInput,
): Result<KernelGraphTextureHandle, KernelError> {
  const { size, shaders } = input;
  const contactRes = builder.createTexture(FORWARD_CONTACT_SHADOW_LABEL, {
    width: size.width,
    height: size.height,
    format: FORWARD_CONTACT_SHADOW_FORMAT,
    usage: GPU_TEX_USAGE_COPY_SRC,
  });
  if (!contactRes.ok) return contactRes;

  const resolvedDepth = input.targets?.resolvedDepth ?? input.targets?.extras?.resolvedDepth;
  const sourceDepth = resolvedDepth ?? input.depth;
  const has1xDepth =
    resolvedDepth !== undefined ||
    input.depthSampleCount === 1 ||
    (input.targets?.sceneDepth !== undefined && sourceDepth !== input.targets.sceneDepth);
  const depthView = builder.view(sourceDepth, { aspect: 'depth-only' });
  const invVpScratch = new Float32Array(16);
  const viewUboF32 = new Float32Array(FORWARD_CONTACT_VIEW_UBO_FLOATS);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const frameUboF32 = new Float32Array(FORWARD_CONTACT_FRAME_UBO_FLOATS);
  const frameUboBytes = new Uint8Array(frameUboF32.buffer);
  let viewBgId = 0;
  let dataBgId = 0;

  const passRes = builder.addRasterPass(FORWARD_CONTACT_SHADOW_LABEL, {
    reads: [depthView],
    colorAttachments: [
      {
        target: contactRes.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [1, 1, 1, 1],
      },
    ],
    prepare(frame, res) {
      if (frame.sampleCount === 4 && !has1xDepth) {
        viewBgId = 0;
        dataBgId = 0;
        return;
      }
      if (!kernelMat4Invert(frame.camera.viewProj, invVpScratch)) {
        invVpScratch.fill(0);
        invVpScratch[0] = 1;
        invVpScratch[5] = 1;
        invVpScratch[10] = 1;
        invVpScratch[15] = 1;
      }
      const light = resolveContactLight(frame);
      packForwardContactViewUniform(viewUboF32, {
        worldViewProj: frame.camera.viewProj,
        inverseViewProj: invVpScratch,
        lightDir: light.direction,
        rayLength: input.contact ? light.rayLength : 0,
        near: frame.camera.near ?? 0.1,
        far: frame.camera.far ?? Number.POSITIVE_INFINITY,
        orthographic: isCameraOrthographic(frame.camera),
      });

      let capsulesTex = shaders.neutralCapsulesTexture;
      let tilesTex = shaders.neutralCapsuleTilesTexture;
      let coneHalfAngle = 0;
      if (input.capsules === true && input.capsuleProducer !== undefined) {
        const prepared = input.capsuleProducer.prepareRouteBTextures(
          frame,
          size.width,
          size.height,
        );
        if (prepared.ok) {
          capsulesTex = prepared.value.capsulesTextureId;
          tilesTex = prepared.value.capsuleTilesTextureId;
          coneHalfAngle = prepared.value.coneHalfAngle;
        }
      }
      const temporalFrame = input.getTemporalFrameIndex?.(frame) ?? frame.temporalFrameIndex ?? 0;
      packForwardContactFrameUniform(
        frameUboF32,
        temporalFrame,
        input.contact,
        coneHalfAngle,
        size.width,
      );

      const viewSlice = res.writeUniform(viewUboBytes);
      const b0 = res.beginBindingSet();
      b0.bindUniformSlice(0, viewSlice.offset, viewSlice.length);
      viewBgId = b0.finish();

      const frameSlice = res.writeUniform(frameUboBytes);
      const b1 = res.beginBindingSet();
      res.bindTexture(b1, 0, depthView);
      b1.bindUniformSlice(1, frameSlice.offset, frameSlice.length);
      b1.bindTexture(3, capsulesTex);
      b1.bindTexture(4, tilesTex);
      dataBgId = b1.finish();
    },
    encode(pass) {
      if (viewBgId === 0 || dataBgId === 0) return;
      pass.setShaderPipeline(shaders.forwardContact);
      pass.setBindGroup(0, viewBgId as BindingSetId);
      pass.setBindGroup(1, dataBgId as BindingSetId);
      pass.draw(3);
    },
  });
  return passRes.ok ? ok(contactRes.value) : passRes;
}

/**
 * Installs the authoritative Route B pre-opaque `forward-screen-data` pass chain into `builder`
 * (`forward-screen-neutral` -> optional `forward-contact-shadow` `r8unorm` -> `forward-screen-compose`
 * 2x2 `rgba16float` atlas) and publishes `forwardScreenData` / `forwardScreenSurface` into `targets.extras`.
 */
export function addForwardScreenData(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: ForwardScreenDataInput,
): Result<ForwardScreenDataResult, KernelError> {
  const { size, shaders } = input;
  const neutralRes = builder.createTexture(FORWARD_SCREEN_NEUTRAL_LABEL, {
    width: 1,
    height: 1,
    format: FORWARD_SCREEN_NEUTRAL_FORMAT,
  });
  if (!neutralRes.ok) return neutralRes;

  const clearedRes = builder.addRasterPass(FORWARD_SCREEN_NEUTRAL_LABEL, {
    colorAttachments: [
      {
        target: neutralRes.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
    ],
    encode() {},
  });
  if (!clearedRes.ok) return clearedRes;

  let contactTarget: KernelGraphTextureHandle | undefined;
  if (input.contact || input.capsules) {
    const contactRes = addForwardContactShadowPass(builder, input);
    if (!contactRes.ok) return contactRes;
    contactTarget = contactRes.value;
  }

  const atlasExtent = computeForwardScreenDataAtlasExtent(size.width, size.height);
  const atlasRes = builder.createTexture(FORWARD_SCREEN_DATA_TARGET, {
    width: atlasExtent.width,
    height: atlasExtent.height,
    format: input.atlasFormat ?? shaders.atlasFormat,
    usage: GPU_TEX_USAGE_COPY_SRC,
  });
  if (!atlasRes.ok) return atlasRes;

  const aoTex = input.ao ?? neutralRes.value;
  const contactTex = contactTarget ?? neutralRes.value;
  const decalColorTex = input.decals?.color ?? neutralRes.value;
  const decalNormalTex = input.decals?.normal ?? neutralRes.value;
  const decalRoughTex = input.decals?.roughness ?? neutralRes.value;

  const composeParamsU32 = new Uint32Array(FORWARD_SCREEN_COMPOSE_UBO_WORDS);
  const composeParamsBytes = new Uint8Array(composeParamsU32.buffer);
  packForwardScreenComposeParams(
    composeParamsU32,
    size.width,
    size.height,
    input.ao !== undefined,
    input.contact || input.capsules === true,
    input.decals !== undefined,
  );

  let composeBgId = 0;
  const composeRes = builder.addRasterPass(FORWARD_SCREEN_COMPOSE_LABEL, {
    reads: [aoTex, contactTex, decalColorTex, decalNormalTex, decalRoughTex],
    colorAttachments: [
      {
        target: atlasRes.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      },
    ],
    prepare(_frame, res) {
      const slice = res.writeUniform(composeParamsBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      res.bindTexture(b, 1, aoTex);
      res.bindTexture(b, 2, contactTex);
      res.bindTexture(b, 3, decalColorTex);
      res.bindTexture(b, 4, decalNormalTex);
      res.bindTexture(b, 5, decalRoughTex);
      composeBgId = b.finish();
    },
    encode(pass) {
      pass.drawFullscreen(shaders.forwardScreenCompose, composeBgId as BindingSetId);
    },
  });
  if (!composeRes.ok) return composeRes;

  input.targets?.setExtra?.(FORWARD_SCREEN_DATA_EXTRA_SLOT, atlasRes.value);
  input.targets?.setExtra?.(FORWARD_SCREEN_SURFACE_EXTRA_SLOT, atlasRes.value);

  return ok({
    atlas: atlasRes.value,
    neutral: neutralRes.value,
    contact: contactTarget,
  });
}
