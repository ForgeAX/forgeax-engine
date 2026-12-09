// Cloud layer on the kernel render graph. The shell geometry, medium, lighting, Beer shadow map,
// trace, reconstruction and upsample math are the Shader package's cloud kernels; this module owns
// the passes, their resources and the frame uniform.
//
//   before-shadow: Beer shadow map and its 2x2 reductions, when the layer casts or uses one
//   after-opaque:  quarter-resolution checkerboard trace -> half-resolution reconstruction with
//                  reprojected history -> depth-aware upsample over the scene color

import {
  type BindingSetBuilder,
  type BindingSetId,
  type KernelAssetApi,
  type KernelError,
  type KernelRenderFeature,
  type KernelStandardCloudShadow,
  type KernelStandardCloudShadowSource,
  type KernelStandardPipelineFrame,
  kernelMat4Invert,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TemporalHistoryPool,
  type TemporalHistorySlot,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  CLOUD_FRAME,
  CLOUD_FRAME_MATERIAL_VEC4S,
  type CloudKernelMedium,
  cloudComposeWgsl,
  cloudProbeWgsl,
  cloudReconstructWgsl,
  cloudShadowFilterWgsl,
  cloudShadowWgsl,
  cloudTraceWgsl,
} from './kernel-wgsl';

export const CLOUD_KERNEL_FEATURE = 'kernel.cloud-layer';
export const CLOUD_KERNEL_SHADOW_FEATURE = 'kernel.cloud-layer.shadow';

/** Reference view budget; `viewSampleCountScale` multiplies it. */
export const CLOUD_BASE_VIEW_SAMPLES = 96;
const CLOUD_VIEW_SAMPLE_LIMIT = 768;
/** Scene surfaces nearer than this take part in history disocclusion tests. */
const CLOUD_DISOCCLUSION_LIMIT_METERS = 5000;
export const CLOUD_SHADOW_MAX_SPATIAL_PASSES = 4;
const CHECKER_PHASES = [0, 0, 1, 1, 1, 0, 0, 1] as const;
const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

export interface CloudKernelShadowMap {
  /** The cloud trace reads sun occlusion from the map instead of a secondary march. */
  readonly lighting: boolean;
  /** Other consumers may read the map for surface and atmosphere shadows. */
  readonly cast: boolean;
  /** Lateral full width in meters. */
  readonly extentMeters: number;
  /** Distance from the ground anchor to the light plane. */
  readonly lightDistanceMeters: number;
  /** Finite trace depth measured from the light plane. */
  readonly depthMeters: number;
  /** Raw side length in texels. */
  readonly resolution: number;
  readonly mapSamples: number;
  /** 2x2 reductions applied to the raw map, zero to four. */
  readonly spatialPasses: number;
  readonly biasMeters: number;
  readonly strength: number;
  readonly surfaceStrength: number;
  /** How much of the Beer factor the air below the layer receives; omitted means none. */
  readonly atmosphereStrength?: number | undefined;
}

export interface CloudKernelProgramTexture {
  readonly name: string;
  readonly dimension: '2d' | '3d';
  readonly textureId: TextureId;
}

/** Everything one frame of one layer needs; lengths are meters, extinction is inverse meters. */
export interface CloudKernelLayer {
  readonly medium: CloudKernelMedium;
  /**
   * The cooked medium module of a program material; required by the `program` medium.
   * `identity` names the shader: an edit of `parameters` alone compiles nothing.
   */
  readonly program?:
    | {
        readonly identity: string;
        readonly wgsl: string;
        /** Packed by `encodeCloudRendererParameters`; floats past the frame's slots are ignored. */
        readonly parameters: Float32Array;
        readonly textures?: readonly CloudKernelProgramTexture[] | undefined;
        readonly samplerName?: string | undefined;
      }
    | undefined;
  /** Cooked reference textures; required by the `sampled` medium. */
  readonly textures?:
    | {
        readonly pattern: TextureId;
        readonly mask: TextureId;
        readonly profile: TextureId;
        readonly body: TextureId;
      }
    | undefined;
  readonly bottomMeters: number;
  readonly thicknessMeters: number;
  readonly entryLimitMeters: number;
  readonly traceLimitMeters: number;
  readonly layoutScaleMeters: number;
  readonly coverageBias: number;
  readonly extinctionPerMeter: number;
  readonly albedo: readonly [number, number, number, number];
  /** layout, mask, profile, body, erosion */
  readonly weights: readonly [number, number, number, number, number];
  readonly emissivePerMeter: readonly [number, number, number];
  readonly windOffsetMeters: readonly [number, number, number];
  readonly useDetail: boolean;
  readonly skipEmpty: boolean;
  readonly viewSampleCountScale: number;
  readonly viewBlueNoise: boolean;
  readonly stopTransmittance: number;
  /** g, g2, blend */
  readonly phase: readonly [number, number, number];
  /** contribution, occlusion, eccentricity, extra octaves (0..2) */
  readonly multipleScattering: readonly [number, number, number, number];
  readonly selfShadow: boolean;
  readonly shadowSamples: number;
  readonly shadowDistanceMeters: number;
  readonly directionToLight: readonly [number, number, number];
  readonly sunIlluminance: readonly [number, number, number];
  readonly skyRadiance: readonly [number, number, number];
  readonly skyLight: boolean;
  readonly shadowMap?: CloudKernelShadowMap | undefined;
  /** 0 renders; 3 displays transmittance; 4 displays the silhouette contour. */
  readonly diagnosticMode: number;
  /** Output pixel inspected by diagnostic modes 1 and 2; origin top left. */
  readonly diagnosticPixel?: readonly [number, number] | undefined;
  /** A change discards reconstruction history. */
  readonly historyEpoch: number;
}

/** World-space projection of the published Beer shadow map. */
export interface CloudKernelShadowProjection {
  readonly texture: TextureId;
  /** Side length of the published (reduced) map. */
  readonly resolution: number;
  readonly origin: readonly [number, number, number];
  readonly right: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  readonly directionToLight: readonly [number, number, number];
  readonly extentMeters: number;
  readonly depthMeters: number;
  readonly surfaceStrength: number;
}

export interface CloudKernelInspection {
  readonly active: boolean;
  readonly medium: CloudKernelMedium | undefined;
  /** Width and height of the traced lane in the last frame. */
  readonly traceSize: readonly [number, number];
  /** Whether the last reconstruction reused history. */
  readonly historyUsed: boolean;
  /** Times history was discarded since creation. */
  readonly historyResets: number;
  readonly frames: number;
  /** Checkerboard phase (0..3) traced on the last completed frame. */
  readonly phase?: number | undefined;
  /** Reset reasons recorded on the last completed frame (empty when history was reused). */
  readonly lastResetReasons?: readonly string[] | undefined;
  /** Present while the layer casts a map and one has been rendered. */
  readonly shadow: CloudKernelShadowProjection | undefined;
  /**
   * Present while diagnostic mode 1 or 2 is set: a 2x1 RGBA32F texture holding the trace facts of
   * the inspected pixel (layout in `cloudProbeWgsl`). Read it with an extra readback.
   */
  readonly probe: { readonly texture: TextureId; readonly mode: 1 | 2 } | undefined;
}

export interface CloudKernelFeatureOptions {
  readonly historyPool: TemporalHistoryPool;
  readonly hdrFormat?: GPUTextureFormat | undefined;
}

export interface CloudKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly shadowFeature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /** Sets or clears the layer. Programs for a new medium are registered here, not in a frame. */
  setLayer(layer: CloudKernelLayer | undefined): Result<void, KernelError>;
  resetHistory(): void;
  /**
   * The Beer shadow map as the surfaces of a view at `cameraPosition` read it this frame, when
   * the layer casts one with a surface strength above zero. Same placement the map pass uses.
   */
  readonly surfaceShadow: KernelStandardCloudShadowSource;
  /** The same map and placement at the layer's atmosphere strength, for the sky's ray march. */
  readonly atmosphereShadow: KernelStandardCloudShadowSource;
  inspect(): CloudKernelInspection;
  dispose(): void;
}

interface ShadowChain {
  readonly resolution: number;
  /** Raw map followed by each reduction. */
  readonly levels: TextureId[];
}

function normalize3(v: readonly [number, number, number]): [number, number, number] {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
}

function cross3(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function createCloudKernelFeature(
  assets: KernelAssetApi,
  options: CloudKernelFeatureOptions,
): Result<CloudKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const historyPool = options.historyPool;
  const lane: GPUTextureFormat = 'rgba16float';

  const programs = new Map<string, ShaderProgramId>();
  const failedPrograms = new Map<string, Result<ShaderProgramId, KernelError>>();
  const program = (
    key: string,
    code: () => string,
    colorFormats: readonly GPUTextureFormat[],
  ): Result<ShaderProgramId, KernelError> => {
    const existing = programs.get(key);
    if (existing !== undefined) return ok(existing);
    // A program that failed is not compiled again every frame the layer is set.
    const failed = failedPrograms.get(key);
    if (failed !== undefined) return failed;
    const registered = assets.registerShaderProgram({
      code: code(),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats,
      label: `${CLOUD_KERNEL_FEATURE}.${key}`,
    });
    if (registered.ok) programs.set(key, registered.value);
    else failedPrograms.set(key, registered);
    return registered;
  };
  const lanes = [lane, lane, lane] as const;
  /** Names a layer's medium shaders: the medium, and for a program material its identity. */
  const mediumKey = (value: CloudKernelLayer): string => {
    if (value.medium !== 'program') return value.medium;
    const base = `program.${value.program?.identity ?? ''}`;
    const textures = value.program?.textures;
    if (textures === undefined || textures.length === 0) return base;
    const sig = textures.map((t) => `${t.name}:${t.dimension}`).join(',');
    return `${base}.tex(${sig}).${value.program?.samplerName ?? 'cloudSampler'}`;
  };
  let programMediumKey: string | undefined;
  const retireProgramMedium = () => {
    if (programMediumKey === undefined) return;
    for (const name of ['trace', 'probe']) {
      for (const suffix of ['', '.msaa']) {
        const id = programs.get(`${name}.${programMediumKey}${suffix}`);
        if (id !== undefined) assets.destroyShaderProgram(id);
        programs.delete(`${name}.${programMediumKey}${suffix}`);
        failedPrograms.delete(`${name}.${programMediumKey}${suffix}`);
      }
    }
    const shadow = programs.get(`shadow.${programMediumKey}`);
    if (shadow !== undefined) assets.destroyShaderProgram(shadow);
    programs.delete(`shadow.${programMediumKey}`);
    failedPrograms.delete(`shadow.${programMediumKey}`);
    programMediumKey = undefined;
  };
  const fixed = [
    program('reconstruct', cloudReconstructWgsl, lanes),
    program('compose', () => cloudComposeWgsl(false), [hdrFormat]),
    program('compose.msaa', () => cloudComposeWgsl(true), [hdrFormat]),
    program('shadow-filter', cloudShadowFilterWgsl, [lane]),
  ];
  const wrapSampler = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    addressModeW: 'repeat',
    label: `${CLOUD_KERNEL_FEATURE}.wrap`,
  });
  let probeTexture: TextureId | undefined;
  const destroyProbe = () => {
    if (probeTexture !== undefined) assets.destroyTexture(probeTexture);
    probeTexture = undefined;
  };
  const release = () => {
    destroyProbe();
    for (const id of programs.values()) assets.destroyShaderProgram(id);
    programs.clear();
    if (wrapSampler.ok) assets.destroySampler(wrapSampler.value);
  };
  for (const result of fixed) {
    if (result.ok) continue;
    release();
    return result;
  }
  if (!wrapSampler.ok) {
    release();
    return wrapSampler;
  }
  const wrap: SamplerId = wrapSampler.value;
  const reconstructProgram = programs.get('reconstruct') as ShaderProgramId;
  const filterProgram = programs.get('shadow-filter') as ShaderProgramId;

  let layer: CloudKernelLayer | undefined;
  let chain: ShadowChain | undefined;
  let pendingReset = true;
  let pendingResetReasons: string[] = ['initialization'];
  let lastResetReasons: readonly string[] = [];
  let historyEpoch = Number.NaN;
  let historyResets = 0;
  let historyUsed = false;
  let frames = 0;
  let phaseCounter = 0;
  let lastPhase = 0;
  let traceWidth = 0;
  let traceHeight = 0;
  let shadowRendered = false;
  let hasPreviousViewProj = false;

  const frameData = new Float32Array(CLOUD_FRAME.floats);
  const frameBytes = new Uint8Array(frameData.buffer);
  const inverseViewProj = new Float32Array(16);
  const previousViewProj = new Float32Array(16);
  const shadowOrigin: [number, number, number] = [0, 0, 0];
  let shadowRight: [number, number, number] = [1, 0, 0];
  let shadowUp: [number, number, number] = [0, 0, 1];
  let shadowDirection: [number, number, number] = [0, 1, 0];

  const destroyChain = () => {
    if (chain === undefined) return;
    for (const id of chain.levels) assets.destroyTexture(id);
    chain = undefined;
    shadowRendered = false;
  };

  const ensureChain = (map: CloudKernelShadowMap): Result<void, KernelError> => {
    const resolution = Math.max(16, Math.min(2048, Math.round(map.resolution)));
    if (chain !== undefined && chain.resolution === resolution) return ok(undefined);
    destroyChain();
    const levels: TextureId[] = [];
    for (let level = 0; level <= CLOUD_SHADOW_MAX_SPATIAL_PASSES; level++) {
      const size = Math.max(1, Math.ceil(resolution / 2 ** level));
      const created = assets.createTexture({
        width: size,
        height: size,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
        label: `${CLOUD_KERNEL_SHADOW_FEATURE}.level${level}`,
      });
      if (!created.ok) {
        for (const id of levels) assets.destroyTexture(id);
        return created;
      }
      levels.push(created.value);
    }
    chain = { resolution, levels };
    return ok(undefined);
  };

  const shadowPasses = (map: CloudKernelShadowMap): number =>
    Math.max(0, Math.min(CLOUD_SHADOW_MAX_SPATIAL_PASSES, Math.round(map.spatialPasses)));

  const wantsShadowMap = (): CloudKernelShadowMap | undefined => {
    const map = layer?.shadowMap;
    return map !== undefined && chain !== undefined && (map.lighting || map.cast) ? map : undefined;
  };

  const writeVec = (offset: number, x: number, y: number, z: number, w: number) => {
    frameData[offset] = x;
    frameData[offset + 1] = y;
    frameData[offset + 2] = z;
    frameData[offset + 3] = w;
  };

  /**
   * Places the map for a camera: a light-plane basis that stays stable while the sun moves, and
   * an anchor snapped to the published map's texel grid so camera motion cannot slide the pattern.
   */
  const projectShadowMap = (
    map: CloudKernelShadowMap,
    cameraPosition: readonly [number, number, number],
    toLight: [number, number, number],
  ): void => {
    const reference: [number, number, number] = Math.abs(toLight[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0];
    shadowRight = normalize3(cross3(reference, toLight));
    shadowUp = cross3(toLight, shadowRight);
    shadowDirection = toLight;
    const published = Math.max(
      1,
      Math.ceil((chain as ShadowChain).resolution / 2 ** shadowPasses(map)),
    );
    const texel = map.extentMeters / published;
    const anchor: [number, number, number] = [cameraPosition[0], 0, cameraPosition[2]];
    const dot = (axis: readonly [number, number, number]) =>
      anchor[0] * axis[0] + anchor[1] * axis[1] + anchor[2] * axis[2];
    const alongRight = Math.round(dot(shadowRight) / texel) * texel;
    const alongUp = Math.round(dot(shadowUp) / texel) * texel;
    const alongLight = dot(toLight) + map.lightDistanceMeters;
    for (let axis = 0; axis < 3; axis++) {
      shadowOrigin[axis] =
        (shadowRight[axis] as number) * alongRight +
        (shadowUp[axis] as number) * alongUp +
        (toLight[axis] as number) * alongLight;
    }
  };

  /** Fills the frame uniform from the layer and this view. */
  const fillFrame = (frame: KernelStandardPipelineFrame, current: CloudKernelLayer): void => {
    const camera = frame.camera;
    kernelMat4Invert(camera.viewProj, inverseViewProj);
    frameData.set(inverseViewProj, CLOUD_FRAME.invViewProj);
    frameData.set(
      hasPreviousViewProj ? previousViewProj : camera.viewProj,
      CLOUD_FRAME.prevViewProj,
    );
    const phase = lastPhase * 2;
    writeVec(
      CLOUD_FRAME.camera,
      camera.position[0],
      camera.position[1],
      camera.position[2],
      frames,
    );
    writeVec(
      CLOUD_FRAME.layer,
      current.bottomMeters,
      current.thicknessMeters,
      current.entryLimitMeters,
      current.traceLimitMeters,
    );
    writeVec(
      CLOUD_FRAME.optical,
      current.layoutScaleMeters,
      current.coverageBias,
      current.extinctionPerMeter,
      current.skipEmpty ? 1 : 0,
    );
    frameData.set(current.albedo, CLOUD_FRAME.albedo);
    writeVec(
      CLOUD_FRAME.weights,
      current.weights[0],
      current.weights[1],
      current.weights[2],
      current.weights[3],
    );
    writeVec(
      CLOUD_FRAME.windErosion,
      current.windOffsetMeters[0],
      current.windOffsetMeters[1],
      current.windOffsetMeters[2],
      current.weights[4],
    );
    writeVec(
      CLOUD_FRAME.probe,
      current.diagnosticMode,
      current.diagnosticPixel?.[0] ?? 0,
      current.diagnosticPixel?.[1] ?? 0,
      current.useDetail ? 1 : 0,
    );
    const material = current.medium === 'program' ? current.program?.parameters : undefined;
    for (let index = 0; index < CLOUD_FRAME_MATERIAL_VEC4S * 4; index++)
      frameData[CLOUD_FRAME.material + index] = material?.[index] ?? 0;
    writeVec(
      CLOUD_FRAME.sampling,
      Math.max(
        2,
        Math.min(
          CLOUD_VIEW_SAMPLE_LIMIT,
          Math.round(CLOUD_BASE_VIEW_SAMPLES * current.viewSampleCountScale),
        ),
      ),
      CLOUD_VIEW_SAMPLE_LIMIT,
      current.stopTransmittance,
      current.viewBlueNoise ? 1 : 0,
    );
    writeVec(CLOUD_FRAME.phase, current.phase[0], current.phase[1], current.phase[2], 0);
    writeVec(
      CLOUD_FRAME.multipleScattering,
      current.multipleScattering[0],
      current.multipleScattering[1],
      current.multipleScattering[2],
      Math.max(0, Math.min(2, Math.round(current.multipleScattering[3]))),
    );
    writeVec(
      CLOUD_FRAME.shadow,
      current.selfShadow ? 1 : 0,
      current.shadowSamples,
      current.shadowDistanceMeters,
      0,
    );
    writeVec(
      CLOUD_FRAME.mode0,
      CHECKER_PHASES[phase] as number,
      CHECKER_PHASES[phase + 1] as number,
      traceWidth,
      traceHeight,
    );

    const toLight = normalize3(current.directionToLight);
    const map = wantsShadowMap();
    if (map !== undefined) {
      projectShadowMap(map, camera.position, toLight);
      writeVec(
        CLOUD_FRAME.mapOrigin,
        shadowOrigin[0],
        shadowOrigin[1],
        shadowOrigin[2],
        map.extentMeters,
      );
      writeVec(
        CLOUD_FRAME.mapRight,
        shadowRight[0],
        shadowRight[1],
        shadowRight[2],
        map.depthMeters,
      );
      writeVec(CLOUD_FRAME.mapUp, shadowUp[0], shadowUp[1], shadowUp[2], map.biasMeters);
      writeVec(CLOUD_FRAME.mapDirection, toLight[0], toLight[1], toLight[2], map.strength);
      writeVec(
        CLOUD_FRAME.mapSettings,
        map.lighting ? 1 : 0,
        map.cast ? 1 : 0,
        map.mapSamples,
        map.surfaceStrength,
      );
    } else {
      frameData.fill(0, CLOUD_FRAME.mapOrigin, CLOUD_FRAME.skyAmbient);
    }
    writeVec(
      CLOUD_FRAME.skyAmbient,
      current.skyRadiance[0],
      current.skyRadiance[1],
      current.skyRadiance[2],
      0,
    );
    writeVec(
      CLOUD_FRAME.environment,
      0,
      current.skyLight ? 1 : 0,
      historyUsed ? 1 : 0,
      CLOUD_DISOCCLUSION_LIMIT_METERS,
    );
    writeVec(CLOUD_FRAME.sunDirection, toLight[0], toLight[1], toLight[2], 0);
    writeVec(
      CLOUD_FRAME.sunIlluminance,
      current.sunIlluminance[0],
      current.sunIlluminance[1],
      current.sunIlluminance[2],
      0,
    );
    writeVec(
      CLOUD_FRAME.emissive,
      current.emissivePerMeter[0],
      current.emissivePerMeter[1],
      current.emissivePerMeter[2],
      0,
    );
  };

  const bindMedium = (
    builder: BindingSetBuilder,
    first: number,
    frame: KernelStandardPipelineFrame,
    current: CloudKernelLayer,
  ) => {
    const white = frame.defaultWhiteTexture;
    const textures = current.medium === 'sampled' ? current.textures : undefined;
    builder.bindTexture(first, textures?.pattern ?? white);
    builder.bindTexture(first + 1, textures?.mask ?? white);
    builder.bindTexture(first + 2, textures?.profile ?? white);
    builder.bindTexture(first + 3, textures?.body ?? white);
    builder.bindSampler(first + 4, wrap);
  };

  const bindProgramTextures = (
    builder: BindingSetBuilder,
    first: number,
    current: CloudKernelLayer,
  ) => {
    if (current.medium !== 'program') return;
    const textures = current.program?.textures;
    if (textures === undefined || textures.length === 0) return;
    for (let index = 0; index < textures.length; index++) {
      const entry = textures[index];
      if (entry !== undefined) builder.bindTexture(first + index, entry.textureId);
    }
    builder.bindSampler(first + textures.length, wrap);
  };

  const shadowFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: CLOUD_KERNEL_SHADOW_FEATURE,
    stage: 'before-shadow',
    enabled: false,
    install(builder) {
      const levels = [];
      for (let level = 0; level <= CLOUD_SHADOW_MAX_SPATIAL_PASSES; level++) {
        const imported = builder.importTexture(
          `${CLOUD_KERNEL_SHADOW_FEATURE}.level${level}`,
          { format: lane },
          (frame) => chain?.levels[level] ?? frame.defaultWhiteTexture,
        );
        if (!imported.ok) return imported;
        levels.push(imported.value);
      }
      let bindings = 0;
      const raw = builder.addRasterPass(`${CLOUD_KERNEL_SHADOW_FEATURE}.trace`, {
        colorAttachments: [
          { target: levels[0] as (typeof levels)[0], loadOp: 'clear', storeOp: 'store' },
        ],
        when: () => wantsShadowMap() !== undefined,
        prepare: (frame, resources) => {
          const current = layer as CloudKernelLayer;
          fillFrame(frame, current);
          const slice = resources.writeUniform(frameBytes);
          const set = resources.beginBindingSet();
          set.bindUniformSlice(0, slice.offset, slice.length);
          bindMedium(set, 1, frame, current);
          bindProgramTextures(set, 6, current);
          bindings = set.finish();
          shadowRendered = true;
        },
        encode: (pass) => {
          const shader = programs.get(`shadow.${mediumKey(layer as CloudKernelLayer)}`);
          if (shader !== undefined) pass.drawFullscreen(shader, bindings as BindingSetId);
        },
      });
      if (!raw.ok) return raw;
      for (let level = 1; level <= CLOUD_SHADOW_MAX_SPATIAL_PASSES; level++) {
        let filterBindings = 0;
        const source = levels[level - 1] as (typeof levels)[0];
        const filtered = builder.addRasterPass(`${CLOUD_KERNEL_SHADOW_FEATURE}.reduce${level}`, {
          reads: [source],
          colorAttachments: [
            { target: levels[level] as (typeof levels)[0], loadOp: 'clear', storeOp: 'store' },
          ],
          when: () => {
            const map = wantsShadowMap();
            return map !== undefined && level <= shadowPasses(map);
          },
          prepare: (_frame, resources) => {
            const set = resources.beginBindingSet();
            resources.bindTexture(set, 0, source);
            filterBindings = set.finish();
          },
          encode: (pass) => pass.drawFullscreen(filterProgram, filterBindings as BindingSetId),
        });
        if (!filtered.ok) return filtered;
      }
      return ok(undefined);
    },
  };

  const publishedShadowTexture = (): TextureId | undefined => {
    const map = wantsShadowMap();
    return map === undefined ? undefined : (chain as ShadowChain).levels[shadowPasses(map)];
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: CLOUD_KERNEL_FEATURE,
    stage: 'after-opaque',
    enabled: false,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const sceneScale = targets.sceneScale ?? 1;
      const traceScale = sceneScale * 0.25;
      const sourceColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });

      const transient = (name: string, format: GPUTextureFormat, scale: number) =>
        builder.createTexture(`${CLOUD_KERNEL_FEATURE}.${name}`, { format, scale });
      const traceFar = transient('trace-far', lane, traceScale);
      if (!traceFar.ok) return traceFar;
      const traceNear = transient('trace-near', lane, traceScale);
      if (!traceNear.ok) return traceNear;
      const traceDepth = transient('trace-depth', lane, traceScale);
      if (!traceDepth.ok) return traceDepth;
      const output = transient('output', hdrFormat, sceneScale);
      if (!output.ok) return output;

      const slots: (TemporalHistorySlot | undefined)[] = [undefined, undefined, undefined];
      const slotNames = ['far', 'near', 'depth'] as const;
      let slotFrame = -1;
      const ensureSlots = (frame: KernelStandardPipelineFrame) => {
        if (slotFrame === frames) return;
        slotFrame = frames;
        traceWidth = Math.max(1, Math.round(frame.width * traceScale));
        traceHeight = Math.max(1, Math.round(frame.height * traceScale));
        for (let index = 0; index < 3; index++) {
          const acquired = historyPool.acquire(
            `${CLOUD_KERNEL_FEATURE}.history-${slotNames[index]}`,
            { width: traceWidth * 2, height: traceHeight * 2, format: lane },
          );
          slots[index] = acquired.ok ? acquired.value : undefined;
        }
      };
      const history = (index: number, side: 'read' | 'write') =>
        builder.importTexture(
          `${CLOUD_KERNEL_FEATURE}.history-${slotNames[index]}-${side}`,
          { format: lane },
          (frame) => {
            ensureSlots(frame);
            return slots[index]?.[side] ?? frame.defaultWhiteTexture;
          },
        );
      const reads: (typeof traceFar.value)[] = [];
      const writes: (typeof traceFar.value)[] = [];
      for (let index = 0; index < 3; index++) {
        const read = history(index, 'read');
        if (!read.ok) return read;
        const write = history(index, 'write');
        if (!write.ok) return write;
        reads.push(read.value);
        writes.push(write.value);
      }
      const active = () => layer !== undefined;

      let traceBindings = 0;
      const traced = builder.addRasterPass(`${CLOUD_KERNEL_FEATURE}.trace`, {
        reads: [depthView],
        colorAttachments: [traceFar.value, traceNear.value, traceDepth.value].map((target) => ({
          target,
          loadOp: 'clear' as const,
          storeOp: 'store' as const,
          clearColor: [0, 0, 0, 1] as const,
        })),
        when: active,
        prepare: (frame, resources) => {
          const current = layer as CloudKernelLayer;
          ensureSlots(frame);
          const valid = slots.every((slot) => slot?.historyValid === true);
          const didReset = pendingReset || !valid;
          if (didReset) {
            historyResets++;
            phaseCounter = 0;
            const reasons = [...pendingResetReasons];
            if (!valid && !reasons.includes('allocation')) reasons.push('allocation');
            if (reasons.length === 0) reasons.push('initialization');
            lastResetReasons = reasons;
          } else {
            lastResetReasons = [];
          }
          lastPhase = phaseCounter & 3;
          historyUsed = valid && !pendingReset && hasPreviousViewProj;
          pendingReset = false;
          pendingResetReasons = [];
          fillFrame(frame, current);
          const slice = resources.writeUniform(frameBytes);
          const set = resources.beginBindingSet();
          set.bindUniformSlice(0, slice.offset, slice.length);
          resources.bindTexture(set, 1, depthView);
          bindMedium(set, 2, frame, current);
          set.bindTexture(
            7,
            current.shadowMap?.lighting === true
              ? (publishedShadowTexture() ?? frame.defaultWhiteTexture)
              : frame.defaultWhiteTexture,
          );
          bindProgramTextures(set, 8, current);
          traceBindings = set.finish();
        },
        encode: (pass, frame) => {
          const key = `trace.${mediumKey(layer as CloudKernelLayer)}${frame.sampleCount === 4 ? '.msaa' : ''}`;
          const shader = programs.get(key);
          if (shader !== undefined) pass.drawFullscreen(shader, traceBindings as BindingSetId);
        },
      });
      if (!traced.ok) return traced;

      // Diagnostic modes 1 and 2: one more ray, into its own texture; the picture is untouched.
      const probeTarget = builder.importTexture(
        `${CLOUD_KERNEL_FEATURE}.probe`,
        { format: 'rgba32float' },
        (frame) => probeTexture ?? frame.defaultWhiteTexture,
      );
      if (!probeTarget.ok) return probeTarget;
      let probeBindings = 0;
      const probed = builder.addRasterPass(`${CLOUD_KERNEL_FEATURE}.probe`, {
        reads: [depthView],
        colorAttachments: [
          {
            target: probeTarget.value,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 0],
          },
        ],
        when: () => active() && probeTexture !== undefined,
        prepare: (frame, resources) => {
          const current = layer as CloudKernelLayer;
          const slice = resources.writeUniform(frameBytes);
          const set = resources.beginBindingSet();
          set.bindUniformSlice(0, slice.offset, slice.length);
          resources.bindTexture(set, 1, depthView);
          bindMedium(set, 2, frame, current);
          set.bindTexture(
            7,
            current.shadowMap?.lighting === true
              ? (publishedShadowTexture() ?? frame.defaultWhiteTexture)
              : frame.defaultWhiteTexture,
          );
          bindProgramTextures(set, 8, current);
          probeBindings = set.finish();
        },
        encode: (pass, frame) => {
          const key = `probe.${mediumKey(layer as CloudKernelLayer)}${frame.sampleCount === 4 ? '.msaa' : ''}`;
          const shader = programs.get(key);
          if (shader !== undefined) pass.drawFullscreen(shader, probeBindings as BindingSetId);
        },
      });
      if (!probed.ok) return probed;

      let reconstructBindings = 0;
      const reconstructed = builder.addRasterPass(`${CLOUD_KERNEL_FEATURE}.reconstruct`, {
        reads: [traceFar.value, traceNear.value, traceDepth.value, ...reads],
        colorAttachments: writes.map((target) => ({
          target,
          loadOp: 'clear' as const,
          storeOp: 'store' as const,
          clearColor: [0, 0, 0, 1] as const,
        })),
        when: active,
        prepare: (frame, resources) => {
          const slice = resources.writeUniform(frameBytes);
          const set = resources.beginBindingSet();
          set.bindUniformSlice(0, slice.offset, slice.length);
          resources.bindTexture(set, 1, traceFar.value);
          resources.bindTexture(set, 2, traceNear.value);
          resources.bindTexture(set, 3, traceDepth.value);
          for (let index = 0; index < 3; index++) {
            resources.bindTexture(set, 4 + index, reads[index] as (typeof reads)[0]);
          }
          set.bindSampler(7, frame.postSampler);
          reconstructBindings = set.finish();
        },
        encode: (pass) =>
          pass.drawFullscreen(reconstructProgram, reconstructBindings as BindingSetId),
      });
      if (!reconstructed.ok) return reconstructed;

      let composeBindings = 0;
      const composed = builder.addRasterPass(`${CLOUD_KERNEL_FEATURE}.compose`, {
        reads: [sourceColor, depthView, ...writes],
        colorAttachments: [
          { target: output.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        when: active,
        prepare: (frame, resources) => {
          const slice = resources.writeUniform(frameBytes);
          const set = resources.beginBindingSet();
          set.bindUniformSlice(0, slice.offset, slice.length);
          resources.bindTexture(set, 1, depthView);
          resources.bindTexture(set, 2, sourceColor);
          for (let index = 0; index < 3; index++) {
            resources.bindTexture(set, 3 + index, writes[index] as (typeof writes)[0]);
          }
          composeBindings = set.finish();
          previousViewProj.set(frame.camera.viewProj);
          hasPreviousViewProj = true;
          frames++;
          phaseCounter = (lastPhase + 1) & 3;
        },
        encode: (pass, frame) =>
          pass.drawFullscreen(
            programs.get(frame.sampleCount === 4 ? 'compose.msaa' : 'compose') as ShaderProgramId,
            composeBindings as BindingSetId,
          ),
      });
      if (!composed.ok) return composed;

      targets.setCurrentColor?.(output.value);
      return ok(undefined);
    },
  };

  /** The published map as a view at `cameraPosition` reads it, at one consumer's strength. */
  const castShadow = (
    cameraPosition: readonly [number, number, number],
    strength: number,
  ): KernelStandardCloudShadow | undefined => {
    const map = wantsShadowMap();
    if (layer === undefined || map === undefined || !map.cast || !(strength > 0)) return undefined;
    projectShadowMap(map, cameraPosition, normalize3(layer.directionToLight));
    return {
      texture: (chain as ShadowChain).levels[shadowPasses(map)] as TextureId,
      origin: shadowOrigin,
      right: shadowRight,
      up: shadowUp,
      directionToLight: shadowDirection,
      extentMeters: map.extentMeters,
      depthMeters: map.depthMeters,
      strength,
    };
  };

  return ok({
    feature,
    shadowFeature,
    setLayer(next) {
      if (next === undefined) {
        layer = undefined;
        pendingReset = true;
        pendingResetReasons = ['initialization'];
        return ok(undefined);
      }
      const medium = next.medium;
      const key = mediumKey(next);
      // A program medium without its module fails here as a shader error, not in a frame.
      const wgsl = medium === 'program' ? next.program?.wgsl : undefined;
      const programTextures = medium === 'program' ? next.program?.textures : undefined;
      const programSamplerName = medium === 'program' ? next.program?.samplerName : undefined;
      // One program material's shaders are retained: a new identity retires the previous one.
      if (medium === 'program' && key !== programMediumKey) {
        retireProgramMedium();
        programMediumKey = key;
      }
      const registered = [
        program(
          `trace.${key}`,
          () => cloudTraceWgsl(medium, false, wgsl, programTextures, programSamplerName),
          lanes,
        ),
        program(
          `trace.${key}.msaa`,
          () => cloudTraceWgsl(medium, true, wgsl, programTextures, programSamplerName),
          lanes,
        ),
      ];
      const map = next.shadowMap;
      if (map !== undefined && (map.lighting || map.cast)) {
        registered.push(
          program(
            `shadow.${key}`,
            () => cloudShadowWgsl(medium, wgsl, programTextures, programSamplerName),
            [lane],
          ),
        );
        const ensured = ensureChain(map);
        if (!ensured.ok) return ensured;
      } else {
        destroyChain();
      }
      if (next.diagnosticMode === 1 || next.diagnosticMode === 2) {
        registered.push(
          program(
            `probe.${key}`,
            () => cloudProbeWgsl(medium, false, wgsl, programTextures, programSamplerName),
            ['rgba32float'],
          ),
          program(
            `probe.${key}.msaa`,
            () => cloudProbeWgsl(medium, true, wgsl, programTextures, programSamplerName),
            ['rgba32float'],
          ),
        );
        if (probeTexture === undefined) {
          const created = assets.createTexture({
            width: 2,
            height: 1,
            format: TEXTURE_FORMAT_RGBA32_FLOAT,
            usage: GPU_TEX_COPY_SRC | GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
            label: `${CLOUD_KERNEL_FEATURE}.probe`,
          });
          if (!created.ok) return created;
          probeTexture = created.value;
        }
      } else {
        destroyProbe();
      }
      for (const result of registered) if (!result.ok) return result;
      const resetReasons: string[] = [];
      if (layer === undefined || next.historyEpoch !== historyEpoch)
        resetReasons.push('initialization');
      if (layer !== undefined && key !== mediumKey(layer)) resetReasons.push('material');
      if (resetReasons.length > 0) {
        pendingReset = true;
        for (const reason of resetReasons) {
          if (!pendingResetReasons.includes(reason)) pendingResetReasons.push(reason);
        }
      }
      historyEpoch = next.historyEpoch;
      layer = next;
      return ok(undefined);
    },
    resetHistory() {
      pendingReset = true;
      if (!pendingResetReasons.includes('initialization'))
        pendingResetReasons.push('initialization');
    },
    surfaceShadow: (cameraPosition) =>
      castShadow(cameraPosition, wantsShadowMap()?.surfaceStrength ?? 0),
    atmosphereShadow: (cameraPosition) =>
      castShadow(cameraPosition, wantsShadowMap()?.atmosphereStrength ?? 0),
    inspect() {
      const map = wantsShadowMap();
      const texture = publishedShadowTexture();
      return {
        active: layer !== undefined,
        medium: layer?.medium,
        probe:
          probeTexture === undefined || layer === undefined
            ? undefined
            : { texture: probeTexture, mode: layer.diagnosticMode === 1 ? 1 : 2 },
        traceSize: [traceWidth, traceHeight],
        historyUsed,
        historyResets,
        frames,
        phase: lastPhase,
        lastResetReasons,
        shadow:
          map === undefined || texture === undefined || !map.cast || !shadowRendered
            ? undefined
            : {
                texture,
                resolution: Math.max(
                  1,
                  Math.ceil((chain as ShadowChain).resolution / 2 ** shadowPasses(map)),
                ),
                origin: [shadowOrigin[0], shadowOrigin[1], shadowOrigin[2]],
                right: shadowRight,
                up: shadowUp,
                directionToLight: shadowDirection,
                extentMeters: map.extentMeters,
                depthMeters: map.depthMeters,
                surfaceStrength: map.surfaceStrength,
              },
      };
    },
    dispose() {
      layer = undefined;
      destroyChain();
      release();
    },
  });
}
