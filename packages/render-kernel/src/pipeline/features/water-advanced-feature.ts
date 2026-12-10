// Underwater View, Meniscus & Analytic Wave-Hessian Caustics KernelRenderFeature on KernelRenderGraph.
// Directly consumes single-authority `WATER_UNDERWATER_WGSL` and `WATER_UNDERWATER_MSAA_WGSL`
// from `@forgeax/engine-shader` (zero inline WGSL), aligned with `underwater-feature.ts`:
//   - Underwater Beer-Lambert depth absorption, fog & Schlick phase in-scattering (Reverse-Z sky <= 0.0)
//   - Waterline meniscus wet band (`waterlineBandCoverage`) when camera straddles the wave surface
//   - A12 analytic wave-Hessian caustic focusing (`det(I + depth * (1 - 1/1.33) * H)`)
// Primary above-water surface optics & foam belong strictly to Single-Layer Water (`single-layer-water.wgsl`).

import { WATER_UNDERWATER_MSAA_WGSL, WATER_UNDERWATER_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

/** Canonical WGSL module path in `@forgeax/engine-shader` serving as underwater post-process authority. */
export const WATER_UNDERWATER_SHADER_AUTHORITY = 'forgeax_material::water_underwater' as const;

/** Bodies one frame can resolve; further bodies are reported by the owner that publishes them. */
export const MAX_WATER_ADVANCED_BODIES = 8;
/** Waves of a body the pass evaluates: the largest of those its surface is drawn with. */
export const MAX_WATER_ADVANCED_WAVES = 4;
/** Numbers per wave in `WaterAdvancedBody.waves`. */
export const WATER_ADVANCED_WAVE_FLOATS = 5;
// bounds_xz (4) + surface (4) + flow (4) + two vec4 per wave (4 * 8 = 32) = 44 floats (176 B).
const BODY_FLOATS = 12 + MAX_WATER_ADVANCED_WAVES * 8;
// inv_view_proj (16) + 8 vec4 optical header rows (32) = 48 floats (192 B).
const BODIES_OFFSET = 48;

const DEFAULT_ABSORPTION_PER_M: readonly [number, number, number] = [1 / 3, 1 / 15, 2 / 75];
const DEFAULT_SCATTER_COLOR: readonly [number, number, number] = [0.045, 0.24, 0.36];
const DEFAULT_AMBIENT_COLOR: readonly [number, number, number] = [0.025, 0.1, 0.1875];
const DEFAULT_BAND_COLOR: readonly [number, number, number] = [0.298, 0.506, 0.634];

export interface WaterAdvancedKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly passName?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly supportsMsaaDepth?: boolean | undefined;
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
  /** Optional camera immersion depth in meters from `WaterViewState`. */
  readonly immersionDepthM?: number | undefined;
}

export interface WaterAdvancedRuntimeParams {
  readonly active: boolean;
  /** Overlap order: the first body whose bounds contain a point owns it. */
  readonly bodies: readonly WaterAdvancedBody[];
  readonly absorptionRgb?: readonly [number, number, number] | undefined;
  readonly scatterColor?: readonly [number, number, number] | undefined;
  readonly ambientColor?: readonly [number, number, number] | undefined;
  readonly fogPerM?: number | undefined;
  readonly bandColor?: readonly [number, number, number] | undefined;
  readonly blendWeight?: number | undefined;
  readonly wetRadiusM?: number | undefined;
  readonly wetHardness?: number | undefined;
  readonly nearPlaneM?: number | undefined;
  readonly wetAlphaM?: number | undefined;
  readonly causticsIntensity?: number | undefined;
  readonly foamIntensity?: number | undefined;
  readonly meniscusBand?: number | undefined;
  readonly phaseG?: number | undefined;
  readonly maximumDistanceM?: number | undefined;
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
    uboF32[at + 7] = body.immersionDepthM ?? 0;
    uboF32[at + 8] = body.flowXZ?.[0] ?? 0;
    uboF32[at + 9] = body.flowXZ?.[1] ?? 0;
    uboF32[at + 10] = 0;
    uboF32[at + 11] = 0;
    for (let w = 0; w < MAX_WATER_ADVANCED_WAVES * 8; w++) {
      uboF32[at + 12 + w] = 0;
    }
    if (body.waves !== undefined) {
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
  }
  return bodyCount;
}

function resolveUnderwaterBandColor(
  params: WaterAdvancedRuntimeParams,
): readonly [number, number, number] {
  if (params.bandColor !== undefined) return params.bandColor;
  if (params.scatterColor === undefined) return DEFAULT_BAND_COLOR;
  return [
    params.scatterColor[0] * 1.6 + 0.25,
    params.scatterColor[1] * 1.6 + 0.25,
    params.scatterColor[2] * 1.6 + 0.25,
  ];
}

function writeWaterUnderwaterMediumColors(
  uboF32: Float32Array,
  elapsedSeconds: number,
  params: WaterAdvancedRuntimeParams,
): void {
  const absRgb = params.absorptionRgb ?? DEFAULT_ABSORPTION_PER_M;
  uboF32[20] = absRgb[0];
  uboF32[21] = absRgb[1];
  uboF32[22] = absRgb[2];
  uboF32[23] = elapsedSeconds;

  const scat = params.scatterColor ?? DEFAULT_SCATTER_COLOR;
  uboF32[24] = scat[0];
  uboF32[25] = scat[1];
  uboF32[26] = scat[2];
  uboF32[27] = params.causticsIntensity ?? 0.65;

  const amb = params.ambientColor ?? params.scatterColor ?? DEFAULT_AMBIENT_COLOR;
  uboF32[28] = amb[0];
  uboF32[29] = amb[1];
  uboF32[30] = amb[2];
  uboF32[31] = params.fogPerM ?? 0.0;

  const band = resolveUnderwaterBandColor(params);
  uboF32[32] = band[0];
  uboF32[33] = band[1];
  uboF32[34] = band[2];
  uboF32[35] = params.blendWeight ?? 1.0;
}

function writeWaterUnderwaterOpticsAndSun(
  uboF32: Float32Array,
  bodyCount: number,
  params: WaterAdvancedRuntimeParams,
): void {
  uboF32[36] = params.foamIntensity ?? 0.55;
  uboF32[37] = params.phaseG ?? 0.2;
  uboF32[38] = params.maximumDistanceM ?? 80.0;
  uboF32[39] = params.meniscusBand ?? 0.12;

  uboF32[40] = params.wetRadiusM ?? 0.022;
  uboF32[41] = params.wetHardness ?? 0.35;
  uboF32[42] = params.nearPlaneM ?? 0.1;
  uboF32[43] = params.wetAlphaM ?? 0.002;

  const sun = params.sunDirection ?? [0.35, 0.8, 0.45];
  const sLen = Math.hypot(sun[0], sun[1], sun[2]) || 1;
  uboF32[44] = sun[0] / sLen;
  uboF32[45] = sun[1] / sLen;
  uboF32[46] = sun[2] / sLen;
  const activeMode = params.aboveWaterSurfaceHandled === true ? 2.0 : 1.0;
  uboF32[47] = !params.active || bodyCount === 0 ? 0.0 : activeMode;
}

function writeWaterUnderwaterUniforms(
  uboF32: Float32Array,
  invVpScratch: Float32Array,
  frame: KernelStandardPipelineFrame,
  params: WaterAdvancedRuntimeParams,
): void {
  kernelMat4Invert(frame.camera.viewProj, invVpScratch);
  uboF32.set(invVpScratch, 0);
  uboF32[16] = frame.camera.position[0];
  uboF32[17] = frame.camera.position[1];
  uboF32[18] = frame.camera.position[2];
  const bodyCount = writeWaterAdvancedBodies(uboF32, params.bodies);
  uboF32[19] = bodyCount;
  writeWaterUnderwaterMediumColors(uboF32, frame.elapsedSeconds ?? 0, params);
  writeWaterUnderwaterOpticsAndSun(uboF32, bodyCount, params);
}

/**
 * Creates the Underwater View, Meniscus & Analytic Wave-Hessian Caustics `KernelRenderFeature`
 * on `KernelRenderGraph`, compiling `WATER_UNDERWATER_WGSL` directly from `@forgeax/engine-shader`.
 * Lazily compiles `WATER_UNDERWATER_MSAA_WGSL` so WebGL2/GLES init never compiles `texture_depth_multisampled_2d`.
 */
export function createWaterAdvancedKernelFeature(
  assets: KernelAssetApi,
  options: WaterAdvancedKernelFeatureOptions = {},
): Result<WaterAdvancedKernelFeatureHandle, KernelError> {
  const defaultHdrFormat = options.hdrFormat ?? 'rgba16float';
  const allowMsaaDepth = options.supportsMsaaDepth !== false;
  const featureName = options.name ?? 'kernel.water-advanced';
  const passName = options.passName ?? `${featureName}.optics`;

  const shaders = new Map<string, ShaderProgramId>();
  const msaaAttempted = new Set<string>();

  const registerVariant = (
    colorFormat: GPUTextureFormat,
    msaaDepth: boolean,
  ): Result<ShaderProgramId, KernelError> => {
    const key = `${colorFormat}:${msaaDepth ? '4x' : '1x'}`;
    const cached = shaders.get(key);
    if (cached !== undefined) return ok(cached);
    const reg = assets.registerShaderProgram({
      code: msaaDepth ? WATER_UNDERWATER_MSAA_WGSL : WATER_UNDERWATER_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [colorFormat],
      label: msaaDepth
        ? `${featureName}.pass.msaa.${colorFormat}`
        : `${featureName}.pass.${colorFormat}`,
    });
    if (!reg.ok) return reg;
    shaders.set(key, reg.value);
    return reg;
  };

  const baseShaderRes = registerVariant(defaultHdrFormat, false);
  if (!baseShaderRes.ok) return baseShaderRes;
  const fallbackShader: ShaderProgramId = baseShaderRes.value;

  const resolvePassShader = (
    colorFormat: GPUTextureFormat,
    depthIsMsaa: boolean,
    supportsScene4Bgl: boolean,
  ): ShaderProgramId => {
    const singleKey = `${colorFormat}:1x`;
    const singleShader = shaders.get(singleKey) ?? fallbackShader;
    if (!depthIsMsaa || !allowMsaaDepth || !supportsScene4Bgl) return singleShader;
    const msaaKey = `${colorFormat}:4x`;
    const cachedMsaa = shaders.get(msaaKey);
    if (cachedMsaa !== undefined) return cachedMsaa;
    if (!msaaAttempted.has(msaaKey)) {
      msaaAttempted.add(msaaKey);
      const reg = registerVariant(colorFormat, true);
      if (reg.ok) return reg.value;
    }
    return singleShader;
  };

  const uboF32 = new Float32Array(BODIES_OFFSET + MAX_WATER_ADVANCED_BODIES * BODY_FLOATS);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);

  let params: WaterAdvancedRuntimeParams = { active: false, bodies: [] };

  const effectiveStage = options.stage ?? 'after-transparent';
  const isPostStage = effectiveStage === 'post' || effectiveStage === 'after-tonemap';
  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: effectiveStage,
    ...(isPostStage
      ? {}
      : {
          after: ['kernel.oit', 'kernel.vfx'],
          before: [
            'kernel.volumetric-fog',
            'kernel.depth-of-field',
            'standard-light-shafts',
            'kernel.debug-draw',
          ],
        }),
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const resolved1x = targets.resolvedDepth ?? targets.extras?.resolvedDepth;
      const depthSource = resolved1x ?? targets.sceneDepth;
      if (depthSource === undefined) return ok(undefined);
      const depthIsResolved1x = resolved1x !== undefined;
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const targetHdrFormat: GPUTextureFormat = isPostStage
        ? (srcColor.format ?? options.hdrFormat ?? 'rgba8unorm')
        : ((targets as { readonly hdrFormat?: GPUTextureFormat | undefined }).hdrFormat ??
          srcColor.format ??
          options.hdrFormat ??
          'rgba16float');
      const ensure1x = registerVariant(targetHdrFormat, false);
      if (!ensure1x.ok) return ensure1x;

      const depthView = builder.view(depthSource, { aspect: 'depth-only' });
      const outRes = builder.createTexture(`${featureName}.output`, { format: targetHdrFormat });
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
          writeWaterUnderwaterUniforms(uboF32, invVpScratch, frame, params);
          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, depthView);
          bgId = b.finish();
        },
        encode: (pass, frame) => {
          const depthIsMsaa = !depthIsResolved1x && frame.sampleCount === 4;
          const shaderId = resolvePassShader(targetHdrFormat, depthIsMsaa, frame.supportsScene4Bgl);
          pass.drawFullscreen(shaderId, bgId as BindingSetId);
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
      for (const shaderId of shaders.values()) {
        assets.destroyShaderProgram(shaderId);
      }
      shaders.clear();
      msaaAttempted.clear();
    },
  });
}
