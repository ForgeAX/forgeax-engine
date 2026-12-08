import { halfFloat } from '@forgeax/engine-math';
import { AssetGuid, type PackageId } from '@forgeax/engine-pack/source';
import {
  err,
  ok,
  type Result,
  type TextureAsset,
  type WaterAdvancedSimulationSource,
} from '@forgeax/engine-types';
import type {
  WaterAdvancedError,
  WaterAdvancedSimulation,
  WaterAdvancedTextureReadback,
} from './advanced-simulation';
import type { WaterBakedQueryGrid } from './contracts';
import { validateWaterAsset } from './validate';
import { safeInt } from './validation-schema.js';

type BakedRecipe = WaterAdvancedSimulationSource & { readonly kind: 'water-simulation-recipe' };
type BakeMetadata = NonNullable<NonNullable<BakedRecipe['riverBakeConfig']>['bakedGrid']>;
type NormalFormat = 'rgba16float' | 'rgba32float';

/** One loaded Pack texture snapshot and its Runtime owner identity/revision. */
export type WaterRiverBakeLoadedTexture = Readonly<{
  readonly kind: 'loaded-texture-asset';
  readonly handle: number;
  readonly guid: string;
  readonly revision: number;
  readonly asset: TextureAsset;
}>;
export interface WaterRiverBakeCandidate {
  readonly sourceKey: string;
  readonly gridTextureSourceKey: string;
  readonly normalTextureSourceKey: string;
  readonly recipe: BakedRecipe;
  readonly gridTexture: TextureAsset;
  readonly normalTexture: TextureAsset;
}
export type WaterRiverBakeLoadedTextures =
  | Readonly<{
      readonly version: 'water-river-bake/1';
      readonly grid: WaterRiverBakeLoadedTexture;
    }>
  | Readonly<{
      readonly version: 'water-river-bake/2';
      readonly grid: WaterRiverBakeLoadedTexture;
      readonly normal: WaterRiverBakeLoadedTexture;
    }>;

function matchesLoadedTextureRevision(
  value: WaterRiverBakeLoadedTexture | undefined,
  textureGuid: string,
): value is WaterRiverBakeLoadedTexture {
  if (
    value?.kind !== 'loaded-texture-asset' ||
    !safeInt(1)(value.handle) ||
    typeof value.guid !== 'string' ||
    !safeInt()(value.revision)
  )
    return false;
  const loaded = AssetGuid.parse(value.guid),
    expected = AssetGuid.parse(textureGuid);
  return loaded.ok && expected.ok && AssetGuid.equals(loaded.value, expected.value);
}

function validBakeTextureHeader(
  texture: TextureAsset,
  metadata: BakeMetadata | undefined,
  format: NormalFormat,
): boolean {
  const bpp = format === 'rgba16float' ? 8 : 16;
  return Boolean(
    metadata &&
      texture.kind === 'texture' &&
      texture.shape.viewDimension === '2d' &&
      texture.format === format &&
      texture.encoding === undefined &&
      texture.mips.kind === 'none' &&
      texture.colorSpace === 'linear' &&
      texture.shape.extent.width === metadata.width &&
      texture.shape.extent.height === metadata.height &&
      texture.data.byteLength === metadata.width * metadata.height * bpp,
  );
}

function decodeGridTextureSamples(
  texture: TextureAsset,
  metadata: BakeMetadata | undefined,
): Float32Array | undefined {
  if (!validBakeTextureHeader(texture, metadata, 'rgba16float')) return undefined;
  const bytes = new Uint8Array(texture.data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = Float32Array.from({ length: bytes.byteLength / 2 }, (_, i) =>
    halfFloat.f16ToF32(view.getUint16(i * 2, true)),
  );
  return samples.every(Number.isFinite) && !samples.some((v, i) => i % 4 === 1 && v < 0)
    ? samples
    : undefined;
}

function validNormalTextureAsset(
  texture: TextureAsset,
  metadata: BakeMetadata | undefined,
  format: NormalFormat,
): boolean {
  if (!validBakeTextureHeader(texture, metadata, format) || !metadata) return false;
  const bytes = new Uint8Array(texture.data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const f16 = format === 'rgba16float';
  const read = (i: number) =>
    f16 ? halfFloat.f16ToF32(view.getUint16(i * 2, true)) : view.getFloat32(i * 4, true);
  const tol = f16 ? 0.002 : 0.00001;
  for (let pixel = 0; pixel < metadata.width * metadata.height; pixel++) {
    const o = pixel * 4;
    const x = read(o),
      y = read(o + 1),
      z = read(o + 2),
      a = read(o + 3);
    if (![x, y, z, a].every(Number.isFinite) || Math.abs(Math.hypot(x, y, z) - 1) > tol)
      return false;
  }
  return true;
}

function decodeGrid(
  recipe: BakedRecipe,
  loadedTextures: WaterRiverBakeLoadedTextures,
): WaterBakedQueryGrid | undefined {
  const metadata = recipe.riverBakeConfig?.bakedGrid;
  const shallow = recipe.shallowStageConfig;
  const loadedGrid = loadedTextures.grid;
  if (!metadata || !shallow || !matchesLoadedTextureRevision(loadedGrid, metadata.textureGuid))
    return undefined;
  const samples = decodeGridTextureSamples(loadedGrid.asset, metadata);
  if (!samples) return undefined;
  const decoded = {
    width: metadata.width,
    height: metadata.height,
    originXZ: Object.freeze([...metadata.originXZ]) as WaterBakedQueryGrid['originXZ'],
    originY: metadata.originYM,
    spacingXZ: Object.freeze([...metadata.spacingXZ]) as WaterBakedQueryGrid['spacingXZ'],
    samples,
  };
  const commonLineage = {
    textureGuid: metadata.textureGuid,
    textureRevision: loadedGrid.revision,
    sourceRecipeGuid: metadata.sourceRecipeGuid,
    sourceRecipeVersion: metadata.sourceRecipeVersion,
    sourceBodyGuid: metadata.sourceBodyGuid,
    sourceBodyGeneration: metadata.sourceBodyGeneration,
    simulationGeneration: metadata.simulationGeneration,
    sequence: metadata.sequence,
    frameId: metadata.frameId,
    deviceGeneration: metadata.deviceGeneration,
    graphGeneration: metadata.graphGeneration,
  };
  if (metadata.version === 'water-river-bake/2') {
    if (
      loadedTextures.version !== 'water-river-bake/2' ||
      metadata.normalBasis !== 'lattice-axis0-axis1-up/1' ||
      !matchesLoadedTextureRevision(loadedTextures.normal, metadata.normalTextureGuid) ||
      !validNormalTextureAsset(loadedTextures.normal.asset, metadata, shallow.normalRtFormat)
    )
      return undefined;
    return {
      ...decoded,
      lineage: Object.freeze({
        ...commonLineage,
        version: metadata.version,
        normalTextureGuid: metadata.normalTextureGuid,
        normalTextureRevision: loadedTextures.normal.revision,
        normalTextureFormat: loadedTextures.normal.asset.format as NormalFormat,
        normalBasis: metadata.normalBasis,
        sourceWorldMatrixM: Object.freeze([...metadata.sourceWorldMatrixM]),
        sourceGeometryProjectionHash: metadata.sourceGeometryProjectionHash,
        sourceFrame: Object.freeze({ ...metadata.sourceFrame }),
      }),
    };
  }
  return loadedTextures.version === 'water-river-bake/1'
    ? { ...decoded, lineage: Object.freeze({ ...commonLineage, version: metadata.version }) }
    : undefined;
}

function validBakePixelLayout(
  pixels: WaterAdvancedTextureReadback,
  resolution: readonly [number, number],
  format: NormalFormat,
): boolean {
  const bpp = format === 'rgba16float' ? 8 : 16;
  return (
    pixels.width === resolution[0] &&
    pixels.height === resolution[1] &&
    pixels.format === format &&
    pixels.width >= 3 &&
    pixels.height >= 3 &&
    Number.isSafeInteger(pixels.bytesPerRow) &&
    pixels.bytesPerRow >= pixels.width * bpp &&
    pixels.bytes.length >= pixels.bytesPerRow * pixels.height
  );
}

const sameCompletion = (
  a: WaterAdvancedTextureReadback['completion'],
  b: WaterAdvancedTextureReadback['completion'],
) =>
  a.frameId === b.frameId &&
  a.deviceGeneration === b.deviceGeneration &&
  a.graphGeneration === b.graphGeneration;

const sameSourceFrame = (
  a: NonNullable<WaterAdvancedTextureReadback['sourceFrame']>,
  b: NonNullable<WaterAdvancedTextureReadback['sourceFrame']>,
) =>
  a.generation === b.generation &&
  a.sequence === b.sequence &&
  a.step === b.step &&
  a.timeSeconds === b.timeSeconds;

function packBakeTexture(pixels: WaterAdvancedTextureReadback, format: NormalFormat): TextureAsset {
  const bpp = format === 'rgba16float' ? 8 : 16;
  const data = new Uint8Array(pixels.width * pixels.height * bpp);
  for (let row = 0; row < pixels.height; row++)
    data.set(
      pixels.bytes.subarray(
        row * pixels.bytesPerRow,
        row * pixels.bytesPerRow + pixels.width * bpp,
      ),
      row * pixels.width * bpp,
    );
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: pixels.width, height: pixels.height } },
    format,
    data,
    colorSpace: 'linear',
    mips: { kind: 'none' },
  };
}

type BakeReadback = NonNullable<ReturnType<WaterAdvancedSimulation['bakeReadback']>>;

function validBakeLattice(
  capture: BakeReadback,
  config: NonNullable<BakeReadback['frame']['recipe']['asset']['riverBakeConfig']>,
  shallow: NonNullable<BakeReadback['frame']['recipe']['asset']['shallowStageConfig']>,
  bc: NonNullable<BakeReadback['frame']['bakeCapture']>,
  sf: NonNullable<BakeReadback['gridPixels']['sourceFrame']>,
  nsf: NonNullable<BakeReadback['normalPixels']['sourceFrame']>,
): boolean {
  const { frame, gridPixels, normalPixels, completion: bakeCompletion } = capture;
  const res: readonly [number, number] = [bc.lattice.width, bc.lattice.height];
  return (
    sameCompletion(gridPixels.completion, bakeCompletion) &&
    sameCompletion(normalPixels.completion, bakeCompletion) &&
    sameSourceFrame(bc.sourceFrame, {
      generation: frame.generation,
      sequence: frame.sequence,
      step: frame.step,
      timeSeconds: frame.timeSeconds,
    }) &&
    sameSourceFrame(sf, bc.sourceFrame) &&
    sameSourceFrame(sf, nsf) &&
    validBakePixelLayout(gridPixels, res, 'rgba16float') &&
    validBakePixelLayout(normalPixels, res, shallow.normalRtFormat) &&
    frame.transform.yawRadians === 0 &&
    config.bakeExtentM.every((v, i) => v === frame.transform.extentM[i]) &&
    shallow.gridResolution[0] === bc.lattice.width &&
    shallow.gridResolution[1] === bc.lattice.height &&
    bc.lattice.spacingXZ[0] === config.bakeExtentM[0] / bc.lattice.width &&
    bc.lattice.spacingXZ[1] === config.bakeExtentM[1] / bc.lattice.height
  );
}

function resolveValidBakeCapture(simulation: WaterAdvancedSimulation, capture: BakeReadback) {
  const { frame, gridPixels, normalPixels } = capture;
  const state = simulation.inspect();
  const config = frame.recipe.asset.riverBakeConfig;
  const shallow = frame.recipe.asset.shallowStageConfig;
  const bc = frame.bakeCapture;
  const sf = gridPixels.sourceFrame;
  const nsf = normalPixels.sourceFrame;
  if (!config || !shallow || !state.completion || !bc || !sf || !nsf) return undefined;
  const matches =
    config.sourceBodyGuid === frame.body.sourceAssetGuid &&
    state.generation === frame.generation &&
    frame.body.guid === simulation.body.guid &&
    frame.body.generation === simulation.body.generation &&
    state.completedSequence >= frame.sequence &&
    state.bake.status === 'captured' &&
    state.bake.request === frame.bakeRequest &&
    bc.sourceBodyGuid.toLowerCase() === frame.body.sourceAssetGuid.toLowerCase() &&
    bc.sourceBodyGeneration === frame.body.generation;
  return matches && validBakeLattice(capture, config, shallow, bc, sf, nsf)
    ? { config, shallow, bakeCapture: bc }
    : undefined;
}

/** Create ordinary Pack outputs only from a current, completed GPU capture. */
export function prepareWaterRiverBake(
  simulation: WaterAdvancedSimulation,
  packageId: PackageId,
): Result<WaterRiverBakeCandidate, WaterAdvancedError> {
  const invalid = () =>
    err<WaterAdvancedError>(
      simulation.failure(
        'water-advanced-bake-unavailable',
        'the current completed River Bake grid and paired finite solver-normal capture on the original world-aligned lattice',
      ),
    );
  const capture = simulation.bakeReadback();
  const valid = capture ? resolveValidBakeCapture(simulation, capture) : undefined;
  if (!capture || !valid) return invalid();
  const { frame, gridPixels, normalPixels, completion: bakeCompletion } = capture;
  const { config, shallow, bakeCapture } = valid;
  const gridTextureSourceKey = `${config.outputSourceKey}/grid`;
  const normalTextureSourceKey = `${config.outputSourceKey}/normal`;
  const textureGuid = AssetGuid.format(AssetGuid.derive(packageId, gridTextureSourceKey));
  const normalTextureGuid = AssetGuid.format(AssetGuid.derive(packageId, normalTextureSourceKey));
  const textureGuids = [...frame.recipe.asset.textureGuids];
  for (const g of [textureGuid, normalTextureGuid])
    if (!textureGuids.some((v) => v.toLowerCase() === g.toLowerCase())) textureGuids.push(g);
  const recipe: BakedRecipe = {
    ...structuredClone(frame.recipe.asset),
    textureGuids,
    riverBakeConfig: {
      ...config,
      bakedGrid: {
        version: 'water-river-bake/2',
        textureGuid,
        normalTextureGuid,
        normalBasis: 'lattice-axis0-axis1-up/1',
        sourceRecipeGuid: frame.recipe.guid,
        sourceRecipeVersion: frame.recipe.contentVersion,
        sourceBodyGuid: bakeCapture.sourceBodyGuid,
        sourceBodyGeneration: bakeCapture.sourceBodyGeneration,
        simulationGeneration: frame.generation,
        sequence: frame.sequence,
        ...bakeCompletion,
        width: bakeCapture.lattice.width,
        height: bakeCapture.lattice.height,
        originXZ: Object.freeze([...bakeCapture.lattice.originXZ]) as readonly [number, number],
        originYM: bakeCapture.lattice.originYM,
        spacingXZ: Object.freeze([...bakeCapture.lattice.spacingXZ]) as readonly [number, number],
        sourceWorldMatrixM: bakeCapture.sourceWorldMatrixM,
        sourceGeometryProjectionHash: bakeCapture.sourceGeometryProjectionHash,
        sourceFrame: bakeCapture.sourceFrame,
      },
    },
  };
  const gridTexture = packBakeTexture(gridPixels, 'rgba16float');
  const normalTexture = packBakeTexture(normalPixels, shallow.normalRtFormat);
  const metadata = recipe.riverBakeConfig?.bakedGrid;
  if (
    !validateWaterAsset(recipe).ok ||
    !decodeGridTextureSamples(gridTexture, metadata) ||
    !validNormalTextureAsset(normalTexture, metadata, shallow.normalRtFormat)
  )
    return invalid();
  return ok({
    sourceKey: config.outputSourceKey,
    gridTextureSourceKey,
    normalTextureSourceKey,
    recipe,
    gridTexture,
    normalTexture,
  });
}

/** Cold reload uses the exact same admitted recipe/texture bytes as first publication. */
export function decodeWaterRiverBake(
  recipe: BakedRecipe,
  loadedTextures: WaterRiverBakeLoadedTextures,
): Result<
  WaterBakedQueryGrid,
  { readonly code: 'water-river-bake-invalid'; readonly expected: string; readonly hint: string }
> {
  const metadata = recipe.riverBakeConfig?.bakedGrid;
  const grid =
    validateWaterAsset(recipe).ok && metadata ? decodeGrid(recipe, loadedTextures) : undefined;
  return grid
    ? ok(grid)
    : err({
        code: 'water-river-bake-invalid',
        expected:
          'a versioned River Bake recipe and its exact loaded grid texture, plus the required same-lattice solver-normal texture for /2',
        hint: 'load every referenced Bake texture from the accepted Runtime Pack/Catalog and pass each owning handle, GUID, revision and loaded value together before publishing the current Body query grid',
      });
}
