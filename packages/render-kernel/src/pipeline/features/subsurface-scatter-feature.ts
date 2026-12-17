// Burley Normalized Screen-Space Subsurface Scattering (SSSS) KernelRenderFeature on KernelRenderGraph:
//   - Consumes `@forgeax/engine-shader` `SUBSURFACE_DIFFUSION_WGSL` (`@id(64003)=1`, standard-gbuffer/2)
//     and `SUBSURFACE_DIFFUSION_COMPACT_WGSL` (`@id(64003)=2`, compact standard-gbuffer/4) directly
//   - Single-pass additive recombination over separated diffuse irradiance target (`deferredSubsurfaceDiffuse`)
//   - Binds `gbuffer-b` (`deferredGbufSpecular`, r32uint) to `@binding(16)` (`materialModel`)
//   - Packs 96-byte `DiffusionParams` UBO using render-domain `sceneExtent` (`scale.xy`) and 16-profile table
//   - Leaves pure emission, metallic specular, sky, and non-SSS surfaces bit-exact untouched.

import {
  SUBSURFACE_DIFFUSION_COMPACT_WGSL,
  SUBSURFACE_DIFFUSION_WGSL,
} from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import { extractProjectionNearFar } from '../depth-pyramid.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const DIFFUSION_PARAM_BYTES = 96;
const SUBSURFACE_MAX_MM = 12;

export const SUBSURFACE_SCATTER_FEATURE_NAME = 'kernel.subsurface-scatter';
const SUBSURFACE_COMPOSE_STAGE_LABEL = 'subsurface-compose';

export { SUBSURFACE_COMPOSE_STAGE_LABEL as SUBSURFACE_COMPOSE_PASS_NAME };
/** WGSL pipeline overridable constant ID for `standardSceneNormalLayout` (`1 = full v2`, `2 = compact v4`). */
export const SUBSURFACE_GBUFFER_LAYOUT_OVERRIDE_ID = 64003;
export const SUBSURFACE_GBUFFER_V2_PIPELINE_CONSTANTS: Readonly<Record<number, number>> =
  Object.freeze({ [SUBSURFACE_GBUFFER_LAYOUT_OVERRIDE_ID]: 1 });
export const SUBSURFACE_GBUFFER_COMPACT_PIPELINE_CONSTANTS: Readonly<Record<number, number>> =
  Object.freeze({ [SUBSURFACE_GBUFFER_LAYOUT_OVERRIDE_ID]: 2 });

export interface SubsurfaceScatterExtent {
  readonly width: number;
  readonly height: number;
}

export interface SubsurfaceScatterKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  /**
   * Explicit GBuffer layout override: `true` forces compact `standard-gbuffer/4` (`@id(64003) = 2`),
   * `false` forces full `standard-gbuffer/2` (`@id(64003) = 1`), `undefined` auto-detects from
   * `deferredGbufNormalPacked.format` / `deferredGbufContext.format` (`'r32uint'` => compact).
   */
  readonly compactGbuffer?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export interface SubsurfaceScatterRuntimeParams {
  readonly active: boolean;
  readonly quality?: 'low' | 'high' | undefined;
  /** Up to 16 distinct packed RGB subsurface profiles (`r | (g << 8) | (b << 16)`). */
  readonly compactProfiles?: readonly number[] | undefined;
  readonly radiusPx?: number | undefined;
  readonly strength?: number | undefined;
  readonly profileRgb?: readonly [number, number, number] | undefined;
  readonly depthThreshold?: number | undefined;
}

export interface SubsurfaceScatterKernelFeatureHandle {
  readonly name: string;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setParams(params: SubsurfaceScatterRuntimeParams): void;
  dispose(): void;
}

/** Encodes a RGB millimetre mean-free-path triplet `[r, g, b]` into a 24-bit compact profile entry. */
export function encodeSubsurfaceCompactProfile(rgb: readonly [number, number, number]): number {
  const r = Math.round(Math.max(0, Math.min(1, (rgb[0] ?? 0) / SUBSURFACE_MAX_MM)) * 255) & 255;
  const g = Math.round(Math.max(0, Math.min(1, (rgb[1] ?? 0) / SUBSURFACE_MAX_MM)) * 255) & 255;
  const b = Math.round(Math.max(0, Math.min(1, (rgb[2] ?? 0) / SUBSURFACE_MAX_MM)) * 255) & 255;
  return (r | (g << 8) | (b << 16)) >>> 0;
}

function resolveDiffusionFocal(
  camera: KernelStandardPipelineFrame['camera'],
  width: number,
  height: number,
): readonly [number, number] {
  const orthographic = camera.projection === 'orthographic';
  if (orthographic) {
    const focalY =
      camera.orthoHalfHeight !== undefined && camera.orthoHalfHeight > 0
        ? 0.5 / camera.orthoHalfHeight
        : camera.proj !== undefined
          ? Math.abs(camera.proj[5] ?? 1) * 0.5
          : 0.5;
    const focalX =
      camera.orthoHalfWidth !== undefined && camera.orthoHalfWidth > 0
        ? 0.5 / camera.orthoHalfWidth
        : camera.proj !== undefined
          ? Math.abs(camera.proj[0] ?? 1) * 0.5
          : focalY;
    return [focalX, focalY];
  }
  const focalY =
    camera.fov !== undefined
      ? 0.5 / Math.tan(camera.fov / 2)
      : camera.proj !== undefined
        ? Math.abs(camera.proj[5] ?? 1) * 0.5
        : 0.5 / Math.tan(Math.PI / 6);
  const aspect = camera.aspect ?? Math.max(1e-4, width / Math.max(1, height));
  return [focalY / aspect, focalY];
}

function resolveDiffusionExtent(
  frame: KernelStandardPipelineFrame,
  sceneExtent?: SubsurfaceScatterExtent | undefined,
  sceneScale?: number | undefined,
): SubsurfaceScatterExtent {
  if (sceneExtent !== undefined && sceneExtent.width > 0 && sceneExtent.height > 0) {
    return sceneExtent;
  }
  const scale = sceneScale ?? frame.renderScale;
  if (scale !== undefined && Number.isFinite(scale) && scale > 0 && scale < 0.999) {
    return {
      width: Math.max(1, Math.round(frame.width * scale)),
      height: Math.max(1, Math.round(frame.height * scale)),
    };
  }
  return {
    width: Math.max(1, frame.width),
    height: Math.max(1, frame.height),
  };
}

/**
 * Packs the 96-byte `DiffusionParams` uniform buffer using render-domain `sceneExtent`
 * (so projected `scale.xy` stays invariant under DRS/TSR `renderScale < 1`).
 */
export function packSubsurfaceDiffusionParams(
  frame: KernelStandardPipelineFrame,
  params: SubsurfaceScatterRuntimeParams,
  viewParams: Float32Array,
  compactProfilesU32: Uint32Array,
  sceneExtent?: SubsurfaceScatterExtent | undefined,
  sceneScale?: number | undefined,
): void {
  const { camera } = frame;
  const extent = resolveDiffusionExtent(frame, sceneExtent, sceneScale);
  const projRange = extractProjectionNearFar(camera);
  const orthographic = camera.projection === 'orthographic' || projRange.isOrtho > 0.5;
  const near = projRange.near;
  const far = projRange.far;
  const [focalX, focalY] = resolveDiffusionFocal(camera, extent.width, extent.height);

  viewParams[0] = near;
  viewParams[1] = far;
  viewParams[2] = orthographic ? 1 : 0;
  viewParams[3] = params.quality === 'low' ? 4 : 8;
  viewParams[4] = 0.001 * focalX * extent.width;
  viewParams[5] = 0.001 * focalY * extent.height;
  viewParams[6] = 0;
  viewParams[7] = 0;

  compactProfilesU32.fill(0);
  const table = params.compactProfiles;
  if (table !== undefined && table.length > 0) {
    const count = Math.min(16, table.length);
    for (let i = 0; i < count; i++) {
      compactProfilesU32[i] = (table[i] ?? 0) >>> 0;
    }
  } else if (params.profileRgb !== undefined) {
    compactProfilesU32[0] = encodeSubsurfaceCompactProfile(params.profileRgb);
  }
}

function isCompactGBufferTargets(
  options: SubsurfaceScatterKernelFeatureOptions,
  normalFormat: GPUTextureFormat,
  profilesFormat: GPUTextureFormat,
): boolean {
  if (options.compactGbuffer !== undefined) return options.compactGbuffer;
  return normalFormat === 'r32uint' || profilesFormat === 'r32uint';
}

/**
 * Finds the active subsurface-scatter feature in a pipeline feature list so Deferred
 * lane builders can install it immediately after Deferred Lighting + GI and before
 * `tsr-measure-opaque` / Deferred SSR without double-installing in generic `after-opaque`.
 */
export function findSubsurfaceScatterFeature<Frame>(
  features: readonly KernelRenderFeature<Frame>[],
  name = SUBSURFACE_SCATTER_FEATURE_NAME,
): KernelRenderFeature<Frame> | undefined {
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f !== undefined && f.enabled !== false && f.name === name) {
      return f;
    }
  }
  return undefined;
}

/**
 * Installs the Deferred subsurface scattering feature immediately after Deferred Lighting + GI
 * and before `tsr-measure-opaque` and Deferred SSR. Returns `true` when installed so the caller
 * can exclude it from the subsequent generic `after-opaque` stage pass list.
 */
export function installDeferredSubsurfaceScatterFeature<Frame>(
  builder: KernelRenderGraphBuilderLike<Frame>,
  features: readonly KernelRenderFeature<Frame>[],
  targets: KernelPipelineTargets,
  name = SUBSURFACE_SCATTER_FEATURE_NAME,
): Result<boolean, KernelError> {
  const feature = findSubsurfaceScatterFeature(features, name);
  if (feature === undefined) return ok(false);
  const res = feature.install(builder, targets);
  if (!res.ok) return res;
  return ok(true);
}

/**
 * Creates a Burley Normalized Screen-Space Subsurface Scattering `KernelRenderFeature` over
 * `KernelRenderGraph`, reading separated diffuse irradiance, G-Buffer profile/normal/albedo/material,
 * and scene depth, and additively blending diffused diffuse lighting onto `currentColor`.
 */
export function createSubsurfaceScatterKernelFeature(
  assets: KernelAssetApi,
  options: SubsurfaceScatterKernelFeatureOptions = {},
): Result<SubsurfaceScatterKernelFeatureHandle, KernelError> {
  const defaultHdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? SUBSURFACE_SCATTER_FEATURE_NAME;
  const passName =
    options.name === undefined ? SUBSURFACE_COMPOSE_STAGE_LABEL : `${featureName}.compose`;

  const shaderCache = new Map<string, ShaderProgramId>();
  const resolveShader = (compact: boolean, targetFormat: GPUTextureFormat): ShaderProgramId => {
    const key = `${compact ? 'c2' : 'f1'}:${targetFormat}`;
    const existing = shaderCache.get(key);
    if (existing !== undefined) return existing;
    const registerFn =
      assets.registerShaderProgram ??
      (assets as { readonly createShaderProgram?: KernelAssetApi['registerShaderProgram'] })
        .createShaderProgram;
    const res = registerFn({
      code: compact ? SUBSURFACE_DIFFUSION_COMPACT_WGSL : SUBSURFACE_DIFFUSION_WGSL,
      vertexEntryPoint: 'vs_subsurface',
      fragmentEntryPoint: 'fs_subsurface',
      layoutFamilyId: 0,
      colorTargets: [
        {
          format: targetFormat,
          blendState: {
            color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
            alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
          },
        },
      ],
      label: compact
        ? 'forgeax::engine-subsurface-diffusion-compact'
        : 'forgeax::engine-subsurface-diffusion',
    });
    const id = res.ok ? res.value : (0 as ShaderProgramId);
    if (res.ok) shaderCache.set(key, id);
    return id;
  };

  const payload = new ArrayBuffer(DIFFUSION_PARAM_BYTES);
  const viewParams = new Float32Array(payload, 0, 8);
  const compactProfilesU32 = new Uint32Array(payload, 32, 16);
  const payloadBytes = new Uint8Array(payload);

  let params: SubsurfaceScatterRuntimeParams = { active: false };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-opaque',
    after: [
      'kernel.projected-decals',
      'kernel.capsule-shadow',
      'kernel.pcss-contact',
      'baked-field',
      'kernel.baked-field',
    ],
    before: [
      'kernel.tsr.opaque',
      'lumen-hwrt',
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.opaque-fog',
      'kernel.atmosphere-sky',
      'kernel.atmosphere-sky.aerial',
      'kernel.volumetric-cloud',
      'kernel.points-lines',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const deferredDiffuse = targets.extras?.deferredSubsurfaceDiffuse;
      const deferredProfiles = targets.extras?.deferredGbufContext;
      const deferredNormal = targets.extras?.deferredGbufNormalPacked;
      const deferredAlbedo = targets.extras?.deferredGbufAlbedo;
      const deferredMaterial = targets.extras?.deferredGbufSpecular;
      if (
        targets.sceneDepth === undefined ||
        deferredDiffuse === undefined ||
        deferredProfiles === undefined ||
        deferredNormal === undefined ||
        deferredAlbedo === undefined ||
        deferredMaterial === undefined
      ) {
        return ok(undefined);
      }
      const compact = isCompactGBufferTargets(
        options,
        deferredNormal.format,
        deferredProfiles.format,
      );
      const dstColor = targets.currentColor ?? targets.sceneColor;
      const targetFormat = dstColor.format ?? defaultHdrFormat;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const sceneExtent = targets.sceneExtent;
      const sceneScale = targets.sceneScale;
      let bg = 0;
      const composePass = builder.addRasterPass(passName, {
        when: () => params.active,
        reads: [
          deferredDiffuse,
          deferredProfiles,
          deferredNormal,
          depthView,
          deferredAlbedo,
          deferredMaterial,
        ],
        colorAttachments: [
          { target: dstColor, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare(frame, res) {
          if (!params.active) {
            bg = 0;
            return;
          }
          packSubsurfaceDiffusionParams(
            frame,
            params,
            viewParams,
            compactProfilesU32,
            sceneExtent,
            sceneScale,
          );
          const slice = res.writeUniform(payloadBytes);
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, deferredDiffuse);
          res.bindTexture(b, 1, deferredProfiles);
          res.bindTexture(b, 2, deferredNormal);
          res.bindTexture(b, 3, depthView);
          b.bindUniformSlice(4, slice.offset, slice.length);
          res.bindTexture(b, 5, deferredAlbedo);
          res.bindTexture(b, 16, deferredMaterial);
          bg = b.finish();
        },
        encode(pass) {
          if (!params.active || bg === 0) return;
          const sh = resolveShader(compact, targetFormat);
          if (sh !== 0) pass.drawFullscreen(sh, bg as BindingSetId);
        },
      });
      if (!composePass.ok) return composePass;
      return ok(undefined);
    },
  };

  return ok({
    name: featureName,
    feature,
    featureName,
    setParams(next) {
      params = next;
    },
    dispose() {
      params = { active: false };
      for (const sh of shaderCache.values()) {
        if (sh !== 0) assets.destroyShaderProgram(sh);
      }
      shaderCache.clear();
    },
  });
}
