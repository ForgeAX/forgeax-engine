// GPU Terrain Layer Baking onto `render-kernel`:
// Consumes the authoritative restored `layer-bake-common.wgsl` + `layer-bake-compute.wgsl`
// (WebGPU/Dawn compute) and `layer-bake-fragment.wgsl` (WebGL2 4-MRT raster fallback) to bake
// arbitrary-count terrain layers (>4 layers, detail, height-blend, and material-ID surfaces)
// into 4 persistent `rgba16float` `2d-array` textures with dirty-only plane rebaking.

import { numMipLevels } from '@forgeax/engine-types';
import {
  type BindingSetId,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelResourceKey,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '../../core-index.js';

let TERRAIN_LAYER_BAKE_SHADER = '';
let TERRAIN_LAYER_BAKE_FRAGMENT_SHADER = '';
export function configureTerrainLayerBakeShaders(computeWgsl: string, fragmentWgsl: string): void {
  TERRAIN_LAYER_BAKE_SHADER = computeWgsl;
  TERRAIN_LAYER_BAKE_FRAGMENT_SHADER = fragmentWgsl;
}

export const FEATURE_TERRAIN_LAYER_BAKE = 'kernel.terrain-layer-bake';

// TEXTURE_BINDING (0x04) | COPY_DST (0x02) | COPY_SRC (0x01)
const TEX_USAGE_BASE = 0x04 | 0x02 | 0x01;
const TEX_USAGE_STORAGE = 0x08;
const TEX_USAGE_RENDER_ATTACHMENT = 0x10;

const BAKE_NAMES = ['color', 'normal-height', 'orm', 'emission'] as const;

// Default constant-channel encodings for `layer-bake-common.wgsl` (`image.x < 0 -> vec4(-2 - x, y, z, w)`):
//   0: baseColor -> (1, 1, 1, 1)
//   1: normal -> (0.5, 0.5, 1, 1)
//   2: metallicRoughness -> (1, 1, 1, 1)
//   3: occlusion -> (1, 1, 1, 1)
//   4: emissive -> (1, 1, 1, 1)
//   5: height -> (0, 0, 0, 0)
const DEFAULT_CHANNEL_CONSTANTS = [
  [-3.0, 1.0, 1.0, 1.0],
  [-2.5, 0.5, 1.0, 1.0],
  [-3.0, 1.0, 1.0, 1.0],
  [-3.0, 1.0, 1.0, 1.0],
  [-3.0, 1.0, 1.0, 1.0],
  [-2.0, 0.0, 0.0, 0.0],
] as const satisfies readonly (readonly [number, number, number, number])[];

const FALLBACK_CHANNEL_CONSTANT: readonly [number, number, number, number] =
  DEFAULT_CHANNEL_CONSTANTS[0];

const NEUTRAL_MATERIAL_VALUES = new Float32Array([
  1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0.5, 0, 1, 0, 0, 0, 0, 0, 0, 0,
]);

export interface TerrainBakeSourceImage {
  readonly key: string;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  readonly srgb: boolean;
}

export interface TerrainBakeLayerInput {
  /** Author layer index (0..N-1). Placed into array plane `index + 1` (plane 0 is neutral). */
  readonly index: number;
  /** 20 floats matching `Bake.material[0..4]` in `layer-bake-common.wgsl`. */
  readonly values: Float32Array;
  /** [baseColor, normal, metallicRoughness, occlusion, emissive] */
  readonly channels: readonly (TerrainBakeSourceImage | undefined)[];
  readonly height?: TerrainBakeSourceImage | undefined;
  readonly heightRange?: readonly [number, number] | undefined;
  /** Content signature for dirty-only rebaking of this layer plane. */
  readonly sig: string;
}

export interface TerrainLayerBakeHostAdapter {
  readonly assets: KernelAssetApi & KernelOwnedAssetApi;
  readonly supportsCompute?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly float16Filterable?: boolean | undefined;
  registerExternalTexture(key: KernelResourceKey, textureId: TextureId): void;
  unregisterExternalTexture(key: KernelResourceKey): boolean;
  installKernelFeature(
    feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  ): Result<void, KernelError>;
  uninstallKernelFeature(name: string): boolean;
}

export interface BakedTerrainLayerArrays {
  readonly colorTexKey: KernelResourceKey;
  readonly normalHeightTexKey: KernelResourceKey;
  readonly ormTexKey: KernelResourceKey;
  readonly emissionTexKey: KernelResourceKey;
  readonly samplerId: SamplerId;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly mipLevelCount: number;
  readonly version: number;
}

interface PendingPlaneBake {
  readonly plane: number;
  readonly uniformBytes: Uint8Array;
}

interface PendingBakeJob {
  readonly assetKey: number;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly mipLevelCount: number;
  readonly outputTexIds: readonly [TextureId, TextureId, TextureId, TextureId];
  readonly stagingTexId: TextureId;
  readonly stagingWidth: number;
  readonly stagingHeight: number;
  readonly stagingLayers: number;
  readonly planes: readonly PendingPlaneBake[];
}

interface TrackedBakedAsset {
  readonly assetKey: number;
  readonly colorTexKey: KernelResourceKey;
  readonly normalHeightTexKey: KernelResourceKey;
  readonly ormTexKey: KernelResourceKey;
  readonly emissionTexKey: KernelResourceKey;
  width: number;
  height: number;
  depth: number;
  mipLevelCount: number;
  version: number;
  outputTexIds: [TextureId, TextureId, TextureId, TextureId];
  readonly planeSigs: Map<number, string>;
}

function avoidGlesCubeTargetLayers(
  width: number,
  height: number,
  layers: number,
  avoidCubeTarget: boolean,
): number {
  const count = Math.max(2, layers);
  // `wgpu-hal/gles` classifies any square `D2` texture whose `arrayLayerCount` is a multiple of 6
  // (`6, 12, 18, ...`) as `TEXTURE_CUBE_MAP` / `TEXTURE_CUBE_MAP_ARRAY`, which breaks `2d-array`
  // views on WebGL2. Pad by one unused slice on the raster fallback path so GL allocates `2D_ARRAY`.
  return avoidCubeTarget && width === height && count >= 6 && count % 6 === 0 ? count + 1 : count;
}

/**
 * Packs unique source images into a transient RGBA8 `2d-array` staging texture with a 1-texel
 * periodic wrapped border on every plane so both hardware linear filtering and manual sRGB
 * bilinear filtering (`layer-bake-common.wgsl`) wrap cleanly across tile boundaries.
 */
function buildWrappedStagingArray(
  images: readonly TerrainBakeSourceImage[],
  avoidCubeTarget: boolean,
): {
  readonly width: number;
  readonly height: number;
  readonly layers: number;
  readonly bytes: Uint8Array;
} {
  let maxW = 1;
  let maxH = 1;
  for (const img of images) {
    maxW = Math.max(maxW, Math.max(1, img.width | 0));
    maxH = Math.max(maxH, Math.max(1, img.height | 0));
  }
  // 1px wrapped border on all 4 sides, clamped so origin (1, 1) fits `image.z = 1 + 2048`.
  const layers = Math.max(2, images.length);
  const height = maxH + 2;
  // Break squareness by +1 column when `layers` is a multiple of 6 on WebGL2 so `wgpu-hal/gles`
  // creates `TEXTURE_2D_ARRAY` instead of `TEXTURE_CUBE_MAP[_ARRAY]` (~0.4% overhead vs +1 slice).
  const rawWidth = maxW + 2;
  const width =
    avoidCubeTarget && rawWidth === height && layers >= 6 && layers % 6 === 0
      ? rawWidth + 1
      : rawWidth;
  const bytes = new Uint8Array(width * height * layers * 4);

  for (let p = 0; p < images.length; p++) {
    const img = images[p];
    if (img === undefined) continue;
    const iw = Math.max(1, img.width | 0);
    const ih = Math.max(1, img.height | 0);
    const src = img.data;
    const planeBase = p * width * height * 4;
    const copyPixel = (sx: number, sy: number, dx: number, dy: number): void => {
      const wx = ((sx % iw) + iw) % iw;
      const wy = ((sy % ih) + ih) % ih;
      const sOff = (wy * iw + wx) * 4;
      const dOff = planeBase + (dy * width + dx) * 4;
      if (sOff + 3 < src.length) {
        bytes[dOff] = src[sOff] ?? 255;
        bytes[dOff + 1] = src[sOff + 1] ?? 255;
        bytes[dOff + 2] = src[sOff + 2] ?? 255;
        bytes[dOff + 3] = src[sOff + 3] ?? 255;
      } else {
        bytes[dOff] = 255;
        bytes[dOff + 1] = 255;
        bytes[dOff + 2] = 255;
        bytes[dOff + 3] = 255;
      }
    };
    for (let y = -1; y <= ih; y++) {
      for (let x = -1; x <= iw; x++) {
        copyPixel(x, y, x + 1, y + 1);
      }
    }
  }

  return { width, height, layers, bytes };
}

function packLayerBakeUniform(
  plane: number,
  values: Float32Array,
  imageCoords: readonly (readonly [number, number, number, number])[],
  heightRange: readonly [number, number] | undefined,
  hasHeight: boolean,
  width: number,
  height: number,
): Uint8Array {
  const f32 = new Float32Array(52);
  f32.set(values.subarray(0, 20), 0);
  for (let ch = 0; ch < 6; ch++) {
    const coord = imageCoords[ch] ?? DEFAULT_CHANNEL_CONSTANTS[ch] ?? FALLBACK_CHANNEL_CONSTANT;
    f32[20 + ch * 4] = coord[0];
    f32[20 + ch * 4 + 1] = coord[1];
    f32[20 + ch * 4 + 2] = coord[2];
    f32[20 + ch * 4 + 3] = coord[3];
  }
  const hMin = heightRange?.[0] ?? 0;
  const hMax = heightRange?.[1] ?? 1;
  f32[44] = hMin;
  f32[45] = hMax === hMin ? hMin + 1 : hMax;
  f32[46] = hasHeight ? 1 : 0;
  f32[47] = 0;
  new Uint32Array(f32.buffer).set([plane, width, height, 0], 48);
  return new Uint8Array(f32.buffer);
}

/**
 * Owns GPU-baked `rgba16float` `2d-array` terrain layer textures (`color`, `normal-height`,
 * `orm`, `emission`) over `KernelRenderGraph` with dirty-only plane rebaking and transient
 * staging cleanup after submission.
 */
function computeTerrainBakeExtent(
  layers: readonly TerrainBakeLayerInput[],
  avoidCubeTarget: boolean,
) {
  let width = 1;
  let height = 1;
  let maxIndex = -1;
  for (const layer of layers) {
    maxIndex = Math.max(maxIndex, layer.index);
    for (const img of layer.channels) {
      if (img !== undefined) {
        width = Math.max(width, img.width | 0);
        height = Math.max(height, img.height | 0);
      }
    }
    if (layer.height !== undefined) {
      width = Math.max(width, layer.height.width | 0);
      height = Math.max(height, layer.height.height | 0);
    }
  }
  const depth = avoidGlesCubeTargetLayers(width, height, maxIndex + 2, avoidCubeTarget);
  return { width, height, depth, mipLevelCount: numMipLevels({ width, height }) };
}

function collectDirtyTerrainBakePlanes(
  layers: readonly TerrainBakeLayerInput[],
  planeSigs: ReadonlyMap<number, string>,
  fullRebuild: boolean,
): { readonly plane: number; readonly input?: TerrainBakeLayerInput }[] {
  const dirtyLayers: { readonly plane: number; readonly input?: TerrainBakeLayerInput }[] = [];
  if (fullRebuild || planeSigs.get(0) !== 'neutral') dirtyLayers.push({ plane: 0 });
  for (const layer of layers) {
    const plane = layer.index + 1;
    if (fullRebuild || planeSigs.get(plane) !== layer.sig)
      dirtyLayers.push({ plane, input: layer });
  }
  return dirtyLayers;
}

function buildLayerChannelBakeCoords(
  layer: TerrainBakeLayerInput,
  registerImage: (img: TerrainBakeSourceImage | undefined) => number,
): [number, number, number, number][] {
  const coords: [number, number, number, number][] = [];
  for (let ch = 0; ch < 5; ch++) {
    const img = layer.channels[ch];
    if (img === undefined) {
      const fallback = DEFAULT_CHANNEL_CONSTANTS[ch] ?? FALLBACK_CHANNEL_CONSTANT;
      coords.push([...fallback]);
    } else {
      const p = registerImage(img);
      coords.push([img.width, img.height, 2049, p + (img.srgb ? 0.5 : 0.0)]);
    }
  }
  if (layer.height !== undefined) {
    const p = registerImage(layer.height);
    coords.push([layer.height.width, layer.height.height, 2049, p]);
  } else {
    coords.push([...DEFAULT_CHANNEL_CONSTANTS[5]]);
  }
  return coords;
}

export class KernelTerrainLayerBaker {
  private readonly assetsByKey = new Map<number, TrackedBakedAsset>();
  private readonly pendingJobs = new Map<number, PendingBakeJob>();
  private readonly retiredStagingTextures: TextureId[] = [];
  private bakeProgram:
    | { readonly kind: 'compute'; readonly programId: ShaderProgramId }
    | { readonly kind: 'raster'; readonly programId: ShaderProgramId }
    | undefined;
  private stagingSamplerId: SamplerId | undefined;
  private layerSamplerId: SamplerId | undefined;
  private featureInstalled = false;
  private pendingDirty = false;

  constructor(private readonly host: TerrainLayerBakeHostAdapter) {}

  private ensureResources(): boolean {
    if (this.stagingSamplerId === undefined) {
      const s = this.host.assets.createSampler({
        minFilter: 'linear',
        magFilter: 'linear',
        mipmapFilter: 'nearest',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        label: 'terrain.layer-bake.staging-sampler',
      });
      if (!s.ok) return false;
      this.stagingSamplerId = s.value;
    }
    if (this.layerSamplerId === undefined) {
      const s = this.host.assets.createSampler({
        minFilter: 'linear',
        magFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        maxAnisotropy: 8,
        label: 'terrain.layer-bake.array-sampler',
      });
      if (!s.ok) return false;
      this.layerSamplerId = s.value;
    }
    if (this.bakeProgram === undefined) {
      if (this.host.supportsCompute !== false) {
        const comp = this.host.assets.registerShaderProgram({
          code: TERRAIN_LAYER_BAKE_SHADER,
          computeEntryPoint: 'bakeLayers',
          layoutFamilyId: 0,
          label: 'terrain.layer-bake.compute',
        });
        if (comp.ok) {
          this.bakeProgram = { kind: 'compute', programId: comp.value };
          return true;
        }
      }
      const raster = this.host.assets.registerShaderProgram({
        code: TERRAIN_LAYER_BAKE_FRAGMENT_SHADER,
        vertexEntryPoint: 'vs',
        fragmentEntryPoint: 'fs',
        layoutFamilyId: 0,
        bindGroupLayouts: [
          [
            { binding: 0, visibility: 2, buffer: { type: 'uniform' } },
            {
              binding: 1,
              visibility: 2,
              texture: { sampleType: 'float', viewDimension: '2d-array' },
            },
            { binding: 2, visibility: 2, sampler: { type: 'filtering' } },
            { binding: 7, visibility: 2, buffer: { type: 'uniform' } },
          ],
        ],
        colorFormats: ['rgba16float', 'rgba16float', 'rgba16float', 'rgba16float'],
        colorTargets: BAKE_NAMES.map(() => ({ format: 'rgba16float' as const })),
        label: 'terrain.layer-bake.raster',
      });
      if (!raster.ok) return false;
      this.bakeProgram = { kind: 'raster', programId: raster.value };
    }
    return true;
  }

  private allocateOutputArrays(
    assetKey: number,
    width: number,
    height: number,
    depth: number,
    mipLevelCount: number,
  ): [TextureId, TextureId, TextureId, TextureId] | undefined {
    const usage =
      TEX_USAGE_BASE |
      (this.bakeProgram?.kind === 'compute' ? TEX_USAGE_STORAGE : TEX_USAGE_RENDER_ATTACHMENT);
    const created: TextureId[] = [];
    for (const name of BAKE_NAMES) {
      const res = this.host.assets.createTexture({
        width,
        height,
        arrayLayerCount: depth,
        mipLevelCount,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage,
        label: `terrain.layers.${assetKey}.${name}`,
      });
      if (!res.ok) {
        for (const id of created) this.host.assets.destroyTexture(id);
        return undefined;
      }
      created.push(res.value);
    }
    return created as [TextureId, TextureId, TextureId, TextureId];
  }

  /**
   * Ensures baked `2d-array` textures exist for `assetKey` and queues dirty-only GPU bake work
   * for any added or modified layer planes.
   */
  ensureBaked(
    assetKey: number,
    layers: readonly TerrainBakeLayerInput[],
  ): BakedTerrainLayerArrays | undefined {
    if (!this.ensureResources() || this.layerSamplerId === undefined) return undefined;

    const avoidCubeTarget = this.bakeProgram?.kind === 'raster';
    const { width, height, depth, mipLevelCount } = computeTerrainBakeExtent(
      layers,
      avoidCubeTarget,
    );

    let tracked = this.assetsByKey.get(assetKey);
    let fullRebuild = false;

    if (
      tracked === undefined ||
      tracked.width !== width ||
      tracked.height !== height ||
      tracked.depth !== depth ||
      tracked.mipLevelCount !== mipLevelCount
    ) {
      const nextIds = this.allocateOutputArrays(assetKey, width, height, depth, mipLevelCount);
      if (nextIds === undefined) return undefined;
      if (tracked === undefined) {
        tracked = {
          assetKey,
          colorTexKey: `ecs.terrain:baked:${assetKey}:color`,
          normalHeightTexKey: `ecs.terrain:baked:${assetKey}:normal-height`,
          ormTexKey: `ecs.terrain:baked:${assetKey}:orm`,
          emissionTexKey: `ecs.terrain:baked:${assetKey}:emission`,
          width,
          height,
          depth,
          mipLevelCount,
          version: 1,
          outputTexIds: nextIds,
          planeSigs: new Map(),
        };
        this.assetsByKey.set(assetKey, tracked);
      } else {
        for (const oldId of tracked.outputTexIds) this.host.assets.destroyTexture(oldId);
        tracked.outputTexIds = nextIds;
        tracked.width = width;
        tracked.height = height;
        tracked.depth = depth;
        tracked.mipLevelCount = mipLevelCount;
        tracked.version += 1;
        tracked.planeSigs.clear();
      }
      this.host.registerExternalTexture(tracked.colorTexKey, tracked.outputTexIds[0]);
      this.host.registerExternalTexture(tracked.normalHeightTexKey, tracked.outputTexIds[1]);
      this.host.registerExternalTexture(tracked.ormTexKey, tracked.outputTexIds[2]);
      this.host.registerExternalTexture(tracked.emissionTexKey, tracked.outputTexIds[3]);
      fullRebuild = true;
    }

    const dirtyLayers = collectDirtyTerrainBakePlanes(layers, tracked.planeSigs, fullRebuild);

    if (dirtyLayers.length > 0) {
      const uniqueImages: TerrainBakeSourceImage[] = [];
      const imagePlaneByKey = new Map<string, number>();
      const registerImage = (img: TerrainBakeSourceImage | undefined): number => {
        if (img === undefined) return -1;
        let idx = imagePlaneByKey.get(img.key);
        if (idx === undefined) {
          idx = uniqueImages.length;
          uniqueImages.push(img);
          imagePlaneByKey.set(img.key, idx);
        }
        return idx;
      };

      const planes: PendingPlaneBake[] = [];
      for (const item of dirtyLayers) {
        if (item.input === undefined) {
          planes.push({
            plane: 0,
            uniformBytes: packLayerBakeUniform(
              0,
              NEUTRAL_MATERIAL_VALUES,
              DEFAULT_CHANNEL_CONSTANTS,
              undefined,
              false,
              width,
              height,
            ),
          });
          tracked.planeSigs.set(0, 'neutral');
          continue;
        }
        const layer = item.input;
        const coords = buildLayerChannelBakeCoords(layer, registerImage);
        planes.push({
          plane: item.plane,
          uniformBytes: packLayerBakeUniform(
            item.plane,
            layer.values,
            coords,
            layer.heightRange,
            layer.height !== undefined,
            width,
            height,
          ),
        });
        tracked.planeSigs.set(item.plane, layer.sig);
      }

      const staging = buildWrappedStagingArray(uniqueImages, avoidCubeTarget);
      const stagingRes = this.host.assets.createTexture(
        {
          width: staging.width,
          height: staging.height,
          arrayLayerCount: staging.layers,
          mipLevelCount: 1,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: TEX_USAGE_BASE,
          label: `terrain.layer-bake.staging.${assetKey}`,
        },
        staging.bytes,
      );
      if (!stagingRes.ok) return undefined;

      const prevJob = this.pendingJobs.get(assetKey);
      if (prevJob !== undefined) {
        this.retiredStagingTextures.push(prevJob.stagingTexId);
      }
      this.pendingJobs.set(assetKey, {
        assetKey,
        width,
        height,
        depth,
        mipLevelCount,
        outputTexIds: [...tracked.outputTexIds] as [TextureId, TextureId, TextureId, TextureId],
        stagingTexId: stagingRes.value,
        stagingWidth: staging.width,
        stagingHeight: staging.height,
        stagingLayers: staging.layers,
        planes,
      });
      this.pendingDirty = true;
    }

    return {
      colorTexKey: tracked.colorTexKey,
      normalHeightTexKey: tracked.normalHeightTexKey,
      ormTexKey: tracked.ormTexKey,
      emissionTexKey: tracked.emissionTexKey,
      samplerId: this.layerSamplerId,
      width: tracked.width,
      height: tracked.height,
      depth: tracked.depth,
      mipLevelCount: tracked.mipLevelCount,
      version: tracked.version,
    };
  }

  prepareFrame(): void {
    if (
      !this.pendingDirty ||
      this.bakeProgram === undefined ||
      this.stagingSamplerId === undefined
    ) {
      return;
    }
    this.removeFeature();
    const jobs = Array.from(this.pendingJobs.values());
    if (jobs.length === 0) {
      this.pendingDirty = false;
      return;
    }
    const program = this.bakeProgram;
    const stagingSampler = this.stagingSamplerId;
    const res = this.host.installKernelFeature({
      name: FEATURE_TERRAIN_LAYER_BAKE,
      stage: 'before-scene',
      install: (builder) => this.installBakePasses(builder, jobs, program, stagingSampler),
    });
    this.featureInstalled = res.ok;
    this.pendingDirty = !res.ok;
  }

  private installBakePasses(
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    jobs: readonly PendingBakeJob[],
    program:
      | { readonly kind: 'compute'; readonly programId: ShaderProgramId }
      | { readonly kind: 'raster'; readonly programId: ShaderProgramId },
    stagingSampler: SamplerId,
  ): Result<void, KernelError> {
    for (const job of jobs) {
      const prefix = `terrain-layer-bake-${job.assetKey}`;
      const stagingRes = builder.importTexture(
        `${prefix}/staging`,
        {
          format: 'rgba8unorm',
          width: job.stagingWidth,
          height: job.stagingHeight,
          arrayLayerCount: job.stagingLayers,
          mipLevelCount: 1,
        },
        () => job.stagingTexId,
      );
      if (!stagingRes.ok) return stagingRes;
      const stagingHandle = stagingRes.value;

      const outputs: KernelGraphTextureHandle[] = [];
      for (let i = 0; i < 4; i++) {
        const outTexId = job.outputTexIds[i];
        if (outTexId === undefined) continue;
        const outRes = builder.importTexture(
          `${prefix}/out-${BAKE_NAMES[i]}`,
          {
            format: 'rgba16float',
            width: job.width,
            height: job.height,
            arrayLayerCount: job.depth,
            mipLevelCount: job.mipLevelCount,
          },
          () => outTexId,
        );
        if (!outRes.ok) return outRes;
        outputs.push(outRes.value);
      }

      for (const planeJob of job.planes) {
        for (let mip = 0; mip < job.mipLevelCount; mip++) {
          const levelW = Math.max(1, job.width >> mip);
          const levelH = Math.max(1, job.height >> mip);
          const levelBytes = new Uint8Array(
            new Uint32Array([planeJob.plane, levelW, levelH, mip]).buffer,
          );
          const passName = `${prefix}/p${planeJob.plane}/m${mip}`;
          let bgId: BindingSetId | 0 = 0;

          if (program.kind === 'compute') {
            const added = builder.addComputePass(passName, {
              textureReads: [stagingHandle],
              textureWrites: outputs,
              prepare: (_frame, res) => {
                const bakeSlice = res.writeUniform(planeJob.uniformBytes);
                const levelSlice = res.writeUniform(levelBytes);
                const b = res.beginBindingSet();
                b.bindUniformSlice(0, bakeSlice.offset, bakeSlice.length);
                b.bindTextureView(1, res.texture(stagingHandle), { dimension: '2d-array' });
                b.bindSampler(2, stagingSampler);
                for (let i = 0; i < 4; i++) {
                  const outHandle = outputs[i];
                  if (outHandle === undefined) continue;
                  b.bindTextureView(3 + i, res.texture(outHandle), {
                    baseMipLevel: mip,
                    mipLevelCount: 1,
                    dimension: '2d-array',
                  });
                }
                b.bindUniformSlice(7, levelSlice.offset, levelSlice.length);
                bgId = b.finish();
              },
              encode: (pass) =>
                pass.dispatch(
                  program.programId,
                  bgId,
                  0,
                  0,
                  Math.ceil(levelW / 8),
                  Math.ceil(levelH / 8),
                  1,
                ),
            });
            if (!added.ok) return added;
          } else {
            const added = builder.addRasterPass(passName, {
              reads: [stagingHandle],
              colorAttachments: outputs.map((target) => ({
                target,
                mipLevel: mip,
                arrayLayer: planeJob.plane,
                loadOp: 'clear' as const,
                storeOp: 'store' as const,
                clearColor: [0, 0, 0, 0] as const,
              })),
              prepare: (_frame, res) => {
                const bakeSlice = res.writeUniform(planeJob.uniformBytes);
                const levelSlice = res.writeUniform(levelBytes);
                const b = res.beginBindingSet();
                b.bindUniformSlice(0, bakeSlice.offset, bakeSlice.length);
                b.bindTextureView(1, res.texture(stagingHandle), { dimension: '2d-array' });
                b.bindSampler(2, stagingSampler);
                b.bindUniformSlice(7, levelSlice.offset, levelSlice.length);
                bgId = b.finish();
              },
              encode: (pass) => pass.drawFullscreen(program.programId, bgId),
            });
            if (!added.ok) return added;
          }
        }
      }
    }
    return ok(undefined);
  }

  notifyFrameSubmitted(): void {
    for (const id of this.retiredStagingTextures) {
      this.host.assets.destroyTexture(id);
    }
    this.retiredStagingTextures.length = 0;
    if (this.featureInstalled) {
      // Defer destroying the just-submitted staging textures until the next submission or dispose
      // so GPU backends with asynchronous queue execution never read from a destroyed texture.
      for (const job of this.pendingJobs.values()) {
        this.retiredStagingTextures.push(job.stagingTexId);
      }
      this.pendingJobs.clear();
      this.removeFeature();
    }
  }

  private removeFeature(): void {
    if (!this.featureInstalled) return;
    this.host.uninstallKernelFeature(FEATURE_TERRAIN_LAYER_BAKE);
    this.featureInstalled = false;
  }

  dispose(): void {
    this.removeFeature();
    for (const job of this.pendingJobs.values()) {
      this.host.assets.destroyTexture(job.stagingTexId);
    }
    this.pendingJobs.clear();
    for (const id of this.retiredStagingTextures) {
      this.host.assets.destroyTexture(id);
    }
    this.retiredStagingTextures.length = 0;
    for (const tracked of this.assetsByKey.values()) {
      this.host.unregisterExternalTexture(tracked.colorTexKey);
      this.host.unregisterExternalTexture(tracked.normalHeightTexKey);
      this.host.unregisterExternalTexture(tracked.ormTexKey);
      this.host.unregisterExternalTexture(tracked.emissionTexKey);
      for (const id of tracked.outputTexIds) this.host.assets.destroyTexture(id);
    }
    this.assetsByKey.clear();
    if (this.bakeProgram !== undefined) {
      this.host.assets.destroyShaderProgram(this.bakeProgram.programId);
      this.bakeProgram = undefined;
    }
    if (this.stagingSamplerId !== undefined) {
      this.host.assets.destroySampler(this.stagingSamplerId);
      this.stagingSamplerId = undefined;
    }
    if (this.layerSamplerId !== undefined) {
      this.host.assets.destroySampler(this.layerSamplerId);
      this.layerSamplerId = undefined;
    }
  }
}
