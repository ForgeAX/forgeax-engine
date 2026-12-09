// Burley Normalized Screen-Space Subsurface Scattering (SSSS) KernelRenderFeature on KernelRenderGraph:
//   - Consumes `@forgeax/engine-shader` `SUBSURFACE_DIFFUSION_WGSL` directly (zero inline WGSL)
//   - Single-pass additive recombination over separated diffuse irradiance target (`deferredSubsurfaceDiffuse`)
//   - Packs 96-byte `DiffusionParams` UBO including 16-profile `compactProfiles` table and camera optics
//   - Leaves pure emission, metallic specular, sky, and non-SSS surfaces bit-exact untouched.

import { SUBSURFACE_DIFFUSION_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const DIFFUSION_PARAM_BYTES = 96;

export interface SubsurfaceScatterKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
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
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setParams(params: SubsurfaceScatterRuntimeParams): void;
  dispose(): void;
}

/**
 * Creates a Burley Normalized Screen-Space Subsurface Scattering `KernelRenderFeature` over
 * `KernelRenderGraph`, reading separated diffuse irradiance, G-Buffer profile/normal/albedo,
 * and scene depth, and additively blending diffused diffuse lighting onto `currentColor`.
 */
export function createSubsurfaceScatterKernelFeature(
  assets: KernelAssetApi,
  options: SubsurfaceScatterKernelFeatureOptions = {},
): Result<SubsurfaceScatterKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.subsurface-scatter';

  let diffusionShader: ShaderProgramId | undefined;
  const resolveShader = (): ShaderProgramId => {
    if (diffusionShader === undefined) {
      const res = assets.registerShaderProgram({
        code: SUBSURFACE_DIFFUSION_WGSL,
        vertexEntryPoint: 'vs_subsurface',
        fragmentEntryPoint: 'fs_subsurface',
        layoutFamilyId: 0,
        colorTargets: [
          {
            format: hdrFormat,
            blendState: {
              color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
              alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
            },
          },
        ],
        label: 'forgeax::engine-subsurface-diffusion',
      });
      diffusionShader = res.ok ? res.value : (0 as ShaderProgramId);
    }
    return diffusionShader;
  };

  const payload = new ArrayBuffer(DIFFUSION_PARAM_BYTES);
  const viewParams = new Float32Array(payload, 0, 8);
  const compactProfilesU32 = new Uint32Array(payload, 32, 16);
  const payloadBytes = new Uint8Array(payload);

  let params: SubsurfaceScatterRuntimeParams = { active: false };

  const packDiffusionParams = (frame: KernelStandardPipelineFrame): void => {
    const { camera } = frame;
    const orthographic = camera.projection === 'orthographic';
    const near = camera.near ?? 0.1;
    const far = camera.far ?? 1000;
    const focalY = orthographic
      ? camera.orthoHalfHeight !== undefined && camera.orthoHalfHeight > 0
        ? 0.5 / camera.orthoHalfHeight
        : camera.proj !== undefined
          ? Math.abs(camera.proj[5] ?? 1) * 0.5
          : 0.5
      : camera.fov !== undefined
        ? 0.5 / Math.tan(camera.fov / 2)
        : camera.proj !== undefined
          ? Math.abs(camera.proj[5] ?? 1) * 0.5
          : 0.5 / Math.tan(Math.PI / 6);
    const aspect = camera.aspect ?? Math.max(1e-4, frame.width / Math.max(1, frame.height));
    const focalX = orthographic
      ? camera.orthoHalfWidth !== undefined && camera.orthoHalfWidth > 0
        ? 0.5 / camera.orthoHalfWidth
        : camera.proj !== undefined
          ? Math.abs(camera.proj[0] ?? 1) * 0.5
          : focalY
      : focalY / aspect;

    viewParams[0] = near;
    viewParams[1] = far;
    viewParams[2] = orthographic ? 1 : 0;
    viewParams[3] = params.quality === 'low' ? 4 : 8;
    viewParams[4] = 0.001 * focalX * frame.width;
    viewParams[5] = 0.001 * focalY * frame.height;
    viewParams[6] = 0;
    viewParams[7] = 0;

    compactProfilesU32.fill(0);
    const table = params.compactProfiles;
    if (table !== undefined) {
      const count = Math.min(16, table.length);
      for (let i = 0; i < count; i++) {
        compactProfilesU32[i] = (table[i] ?? 0) >>> 0;
      }
    }
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-opaque',
    after: ['kernel.projected-decals', 'kernel.capsule-shadow', 'kernel.pcss-contact'],
    before: [
      'lumen-hwrt',
      'baked-field',
      'kernel.ssr',
      'kernel.planar-reflection',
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
      if (
        targets.sceneDepth === undefined ||
        deferredDiffuse === undefined ||
        deferredProfiles === undefined ||
        deferredNormal === undefined ||
        deferredAlbedo === undefined
      ) {
        return ok(undefined);
      }
      const dstColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      let bg = 0;
      const composePass = builder.addRasterPass(`${featureName}.compose`, {
        when: () => params.active,
        reads: [deferredDiffuse, deferredProfiles, deferredNormal, depthView, deferredAlbedo],
        colorAttachments: [
          { target: dstColor, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare(frame, res) {
          if (!params.active) {
            bg = 0;
            return;
          }
          packDiffusionParams(frame);
          const slice = res.writeUniform(payloadBytes);
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, deferredDiffuse);
          res.bindTexture(b, 1, deferredProfiles);
          res.bindTexture(b, 2, deferredNormal);
          res.bindTexture(b, 3, depthView);
          b.bindUniformSlice(4, slice.offset, slice.length);
          res.bindTexture(b, 5, deferredAlbedo);
          res.bindTexture(b, 16, deferredProfiles);
          bg = b.finish();
        },
        encode(pass) {
          if (!params.active || bg === 0) return;
          const sh = resolveShader();
          if (sh !== 0) pass.drawFullscreen(sh, bg as BindingSetId);
        },
      });
      if (!composePass.ok) return composePass;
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
      params = { active: false };
    },
  });
}
