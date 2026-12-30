import { copyAssetData } from '@forgeax/engine-assets-runtime/internal';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import {
  type Asset,
  type AssetDecoder,
  type AssetDecoderContribution,
  AssetError,
  type AssetHandle,
  type AssetKind,
  type AssetLoadError,
  err,
  ok,
  type Result,
  type TerrainAsset,
  type TerrainMaterialEncoding,
  type TerrainSource,
  type TextureAsset,
} from '@forgeax/engine-types';
import { registerAssetDomainHandler } from '@forgeax/engine-types/internal/domain-hooks';
import { terrainDerivedClosureFailure } from './closure.js';
import { buildTerrainAssets } from './cook.js';
import { encodeTerrainHeight, terrainHeightAtlas, terrainHeightMipOffset } from './height-atlas.js';
import { terrainHeightBounds } from './height-bounds.js';
import { terrainHeightfield, terrainSampleHeight } from './query.js';
import { terrainDerivedLayoutValid, validateTerrain } from './validation.js';

/** Author data can create a Terrain directly; the runtime owns its derived closure. */
export type TerrainInput = TerrainSource & {
  readonly kind: 'terrain';
  readonly materialEncoding?: TerrainMaterialEncoding;
};

/** Optional synchronous terrain cooker supplied by `@forgeax/engine-terrain/assets`. */
export type TerrainOutputsBuilder = (
  source: TerrainSource,
  guid: (key: string) => string,
  assets: Readonly<Record<string, Asset>>,
  materialEncoding?: TerrainMaterialEncoding,
) => Result<Readonly<Record<string, Asset>>, { readonly expected: string }>;

/** A packed, X-fast rectangle in the existing Terrain author sample grid. */
export interface TerrainHeightRange {
  readonly origin: { readonly x: number; readonly z: number };
  readonly size: { readonly columns: number; readonly rows: number };
  readonly heights: Float32Array;
}

/** Internal hook attached by the selectable terrain runtime contribution. */
export const TERRAIN_RUNTIME_BUILDER = Symbol.for('forgeax.assetsRuntime.terrainBuilder');

export function getTerrainRuntimeBuilder(decoder: unknown): TerrainOutputsBuilder | undefined {
  if (decoder === null || typeof decoder !== 'object') return undefined;
  const builder = (decoder as Record<symbol, unknown>)[TERRAIN_RUNTIME_BUILDER];
  return typeof builder === 'function' ? (builder as TerrainOutputsBuilder) : undefined;
}

interface TerrainRecordsLike {
  validate(handle: number, kind?: string): Result<unknown, AssetError>;
  kind(handle: number): Result<string, AssetError>;
  borrow<T>(handle: number): Result<T, AssetError>;
  borrowClosure<T>(handles: readonly number[]): Result<readonly [number, T][], AssetError>;
}

interface TerrainLimitsLike {
  readonly maxBytes: number;
  readonly maxRanges: number;
}

const packageInvalid = (
  guid: string,
  expected: string,
  hint: string,
  reason: string,
): Result<never, AssetLoadError> =>
  err({ code: 'asset-package-invalid', expected, hint, detail: { guid, reason } });

function invalid(expected: string): AssetError {
  return new AssetError({
    code: 'asset-invalid-value',
    expected,
    hint: 'supply valid Terrain author values and resident layer dependencies; the runtime derives its complete closure',
  });
}

function rangeBudget(): AssetError {
  return new AssetError({
    code: 'asset-budget-exceeded',
    expected: 'bounded Terrain region preparation',
    hint: 'split the edit into smaller rectangles or raise the explicit asset range budget',
  });
}

const authorFields = new Set([
  'columns',
  'rows',
  'spacing',
  'subsectionVertices',
  'heights',
  'weights',
  'layers',
  'weightDetail',
  'materialEncoding',
  'surfaceWgsl',
  'surfaceParams',
]);

export function linkTerrainWeightDetail(
  texture: NonNullable<TerrainAsset['weightDetail']>['texture'],
  records: Pick<TerrainRecordsLike, 'kind'>,
  resolve: (guid: string) => AssetHandle | undefined,
  dependencies: Set<number>,
  makeError: (field: string, value: unknown, reason: string) => AssetError,
): AssetHandle<'texture' | 'gpu-texture'> {
  const handle =
    typeof texture === 'number'
      ? texture
      : typeof texture === 'string'
        ? resolve(texture.toLowerCase())
        : undefined;
  if (handle === undefined || handle === 0)
    throw makeError(
      'weightDetail.texture',
      texture,
      'dependency is absent from the admitted closure',
    );
  const kind = records.kind(handle);
  if (!kind.ok || (kind.value !== 'texture' && kind.value !== 'gpu-texture'))
    throw makeError('weightDetail.texture', texture, 'dependency is not a texture or gpu-texture');
  dependencies.add(handle);
  return handle as AssetHandle<'texture' | 'gpu-texture'>;
}

export function captureTerrainEdit(
  current: TerrainInput,
  patch: Readonly<Record<string, unknown>>,
): Result<TerrainInput, AssetError> {
  try {
    const captured = copyAssetData(patch);
    if (Object.keys(captured).some((field) => !authorFields.has(field)))
      return err(invalid('Terrain author fields; section bounds, textures and grids are derived'));
    return ok({ ...current, ...captured });
  } catch {
    return err(invalid('plain owned Terrain author data without accessors or shared buffers'));
  }
}

export function prepareTerrainOutputs(
  input: TerrainInput,
  records: TerrainRecordsLike,
  resolve: (guid: string) => AssetHandle | undefined,
  buildAssets?: TerrainOutputsBuilder,
): Result<Readonly<Record<string, Asset>>, AssetError> {
  if (buildAssets === undefined)
    return err(
      new AssetError({
        code: 'asset-invalid-value',
        expected:
          'an installed terrain runtime producer (terrainContribution from @forgeax/engine-terrain/assets)',
        hint: 'install terrainAssetPlugin() or terrainContribution from @forgeax/engine-terrain/assets before creating runtime Terrain assets',
      }),
    );
  let source: TerrainInput;
  try {
    source = copyAssetData(input);
  } catch {
    return err(invalid('plain owned Terrain author data'));
  }
  const pending = new Set<number>();
  const reference = <K extends 'material' | 'texture'>(
    value: string | AssetHandle<K>,
    kind: K,
  ): AssetHandle<K> => {
    const handle = typeof value === 'number' ? value : resolve(value.toLowerCase());
    if (handle === undefined || handle === 0 || !records.validate(handle, kind).ok)
      throw invalid(`a loaded ${kind} owned by this runtime`);
    pending.add(handle);
    return handle as AssetHandle<K>;
  };
  try {
    const detail = source.weightDetail;
    source = {
      ...source,
      ...(detail === undefined
        ? {}
        : {
            weightDetail: {
              ...detail,
              texture: linkTerrainWeightDetail(detail.texture, records, resolve, pending, () =>
                invalid('a loaded Terrain weight detail texture owned by this runtime'),
              ),
            },
          }),
      layers: source.layers.map((layer) =>
        layer.blend === 'height'
          ? {
              ...layer,
              material: reference(layer.material, 'material'),
              height: reference(layer.height, 'texture'),
            }
          : { ...layer, material: reference(layer.material, 'material') },
      ),
    };
    const borrowed = records.borrowClosure<Asset>([...pending]);
    if (!borrowed.ok) return borrowed;
    const assets = Object.fromEntries(borrowed.value);
    const outputs = buildAssets(source, (key) => key, assets, source.materialEncoding);
    return outputs.ok ? outputs : err(invalid(outputs.error.expected));
  } catch (cause) {
    if (cause instanceof AssetError) return err(cause);
    throw cause;
  }
}

export function prepareRuntimeTerrain(
  root: TerrainAsset,
  records: Pick<TerrainRecordsLike, 'validate' | 'borrowClosure' | 'kind'>,
  resolve: (guid: string) => AssetHandle | undefined,
): Result<{ value: TerrainAsset; dependencies: readonly number[] }, AssetError> {
  const makeError = (field: string, value: unknown, reason: string) =>
    new AssetError({
      code: 'asset-invalid-value',
      expected: 'a complete terrain closure derived from the same author samples and layer values',
      hint: 'prepare and adopt matching terrain dependencies together; partial height or surface rewrites cannot be committed',
      detail: { field, value, reason },
    });
  if (!terrainDerivedLayoutValid(root))
    return err(makeError('sections', root.sections.length, 'layout'));
  const direct = new Set<number>();
  const reference = <K extends 'mesh' | 'texture' | 'material'>(
    value: string | AssetHandle<K>,
    kind: K,
  ): AssetHandle<K> => {
    const handle = typeof value === 'number' ? value : resolve(value.toLowerCase());
    if (handle === undefined || handle === 0)
      throw makeError(kind, value, 'dependency is absent from the admitted closure');
    if (!records.validate(handle, kind).ok)
      throw makeError(kind, value, `dependency is not a ready ${kind}`);
    direct.add(handle);
    return handle as AssetHandle<K>;
  };
  try {
    const detail = root.weightDetail;
    const checked: TerrainAsset = {
      ...root,
      ...(detail === undefined
        ? {}
        : {
            weightDetail: {
              ...detail,
              texture: linkTerrainWeightDetail(detail.texture, records, resolve, direct, makeError),
            },
          }),
      grids: root.grids.map((value) => reference(value, 'mesh')),
      layers: root.layers.map((layer) =>
        layer.blend === 'height'
          ? {
              ...layer,
              material: reference(layer.material, 'material'),
              height: reference(layer.height, 'texture'),
            }
          : { ...layer, material: reference(layer.material, 'material') },
      ),
      sections: root.sections.map((section) => ({
        ...section,
        heightTexture: reference(section.heightTexture, 'texture'),
        weightTexture: reference(section.weightTexture, 'texture'),
        material: reference(section.material, 'material'),
      })),
    };
    const borrowed = records.borrowClosure<Asset>([...direct]);
    if (!borrowed.ok) return borrowed;
    const closure = new Map([...borrowed.value].map(([handle, asset]) => [String(handle), asset]));
    const failure = terrainDerivedClosureFailure(checked, closure);
    return failure === undefined
      ? ok({ value: checked, dependencies: [...direct] })
      : err(makeError('closure', direct.size, failure));
  } catch (cause) {
    if (cause instanceof AssetError) return err(cause);
    throw cause;
  }
}

function validateTerrainRangeInput(
  current: unknown,
  range: TerrainHeightRange,
): Result<
  {
    readonly terrain: TerrainAsset;
    readonly x: number;
    readonly z: number;
    readonly columns: number;
    readonly rows: number;
  },
  AssetError
> {
  const terrain = current as TerrainAsset;
  if (terrain.kind !== 'terrain' || !range || !range.origin || !range.size)
    return err(invalid('a Terrain height rectangle'));
  const { x, z } = range.origin;
  const { columns, rows } = range.size;
  const validBounds =
    [x, z, columns, rows].every(Number.isSafeInteger) &&
    x >= 0 &&
    z >= 0 &&
    columns > 0 &&
    rows > 0 &&
    x + columns <= terrain.columns &&
    z + rows <= terrain.rows &&
    range.heights instanceof Float32Array &&
    range.heights.length === columns * rows;
  if (!validBounds)
    return err(invalid('an in-bounds rectangle with one finite f32 height per sample'));
  return ok({ terrain, x, z, columns, rows });
}

function scanTerrainRangeExtremes(
  terrain: TerrainAsset,
  range: TerrainHeightRange,
  x: number,
  z: number,
  columns: number,
): Result<{ readonly low: number; readonly high: number; readonly changed: boolean }, AssetError> {
  let low = Infinity;
  let high = -Infinity;
  let changed = false;
  let sample = 0;
  for (const height of range.heights) {
    if (!Number.isFinite(height)) return err(invalid('finite f32 height samples'));
    low = Math.min(low, height);
    high = Math.max(high, height);
    const previous =
      terrain.heights[
        (z + Math.floor(sample / columns)) * terrain.columns + x + (sample % columns)
      ];
    if (!Object.is(previous, height)) changed = true;
    sample++;
  }
  return ok({ low, high, changed });
}

function computeSectionBoundsWrites(
  section: TerrainAsset['sections'][number],
  index: number,
  sx: number,
  sz: number,
  quads: number,
  range: TerrainHeightRange,
  x: number,
  z: number,
  columns: number,
  rows: number,
  fieldWrites: { path: string[]; value: number }[],
): void {
  let sectionLow = section.minHeight;
  let sectionHigh = section.maxHeight;
  for (let iz = Math.max(z, sz * quads); iz <= Math.min(z + rows - 1, (sz + 1) * quads); iz++) {
    for (
      let ix = Math.max(x, sx * quads);
      ix <= Math.min(x + columns - 1, (sx + 1) * quads);
      ix++
    ) {
      const height = range.heights[(iz - z) * columns + ix - x] as number;
      sectionLow = Math.min(sectionLow, height);
      sectionHigh = Math.max(sectionHigh, height);
    }
  }
  if (sectionLow !== section.minHeight)
    fieldWrites.push({ path: ['sections', String(index), 'minHeight'], value: sectionLow });
  if (sectionHigh !== section.maxHeight)
    fieldWrites.push({ path: ['sections', String(index), 'maxHeight'], value: sectionHigh });
}

function mipRangeBounds(
  size: number,
  quads: number,
  origin: number,
  count: number,
  sectionOrigin: number,
): readonly [number, number] {
  if (size === 1) {
    return sectionOrigin + quads / 2 >= origin - 1 && sectionOrigin + quads / 2 <= origin + count
      ? [0, 0]
      : [1, 0];
  }
  const scale = (size - 1) / quads;
  return [
    Math.max(0, Math.ceil((origin - 1 - sectionOrigin) * scale)),
    Math.min(size - 1, Math.floor((origin + count - sectionOrigin) * scale)),
  ];
}

function encodeTerrainMipPatch(
  terrain: TerrainAsset,
  atlas: ReturnType<typeof terrainHeightAtlas>,
  textureData: Uint8Array,
  read: (index: number) => number,
  sx: number,
  sz: number,
  index: number,
  quads: number,
  size: number,
  mip: number,
  left: number,
  right: number,
  top: number,
  bottom: number,
): Result<
  {
    readonly byteOffset: number;
    readonly bytes: Uint8Array;
    readonly width: number;
    readonly changed: boolean;
  },
  AssetError
> {
  const width = right - left + 1;
  const height = bottom - top + 1;
  const bytes = new Uint8Array(width * height * 4);
  const byteOffset =
    terrainHeightMipOffset(atlas.width, atlas.height, mip) +
    ((Math.floor(index / atlas.tileColumns) * size + top) * atlas.tileColumns * size +
      (index % atlas.tileColumns) * size +
      left) *
      4;
  let mipChanged = false;
  for (let iz = top; iz <= bottom; iz++) {
    for (let ix = left; ix <= right; ix++) {
      const fx = sx * quads + (size === 1 ? quads / 2 : (ix * quads) / (size - 1));
      const fz = sz * quads + (size === 1 ? quads / 2 : (iz * quads) / (size - 1));
      const sampled = terrainSampleHeight(terrain, fx, fz, read);
      if (sampled === undefined || !Number.isFinite(sampled))
        return err(invalid('finite sampled heights'));
      const encoded = encodeTerrainHeight(sampled);
      bytes.set(encoded, ((iz - top) * width + ix - left) * 4);
      const destination = byteOffset + ((iz - top) * atlas.tileColumns * size + ix - left) * 4;
      for (let lane = 0; lane < 4; lane++) {
        if (encoded[lane] !== textureData[destination + lane]) mipChanged = true;
      }
    }
  }
  return ok({ byteOffset, bytes, width, changed: mipChanged });
}

interface TerrainRangeWrite {
  path: string[];
  byteOffset: number;
  bytes: Uint8Array;
  rowBytes: number;
  byteStride: number;
}

function collectSectionMipWrites(ctx: {
  readonly terrain: TerrainAsset;
  readonly atlas: ReturnType<typeof terrainHeightAtlas>;
  readonly textureData: Uint8Array;
  readonly read: (index: number) => number;
  readonly sx: number;
  readonly sz: number;
  readonly index: number;
  readonly quads: number;
  readonly x: number;
  readonly z: number;
  readonly columns: number;
  readonly rows: number;
  readonly limits: TerrainLimitsLike;
  readonly fieldWrites: { path: string[]; value: number }[];
  readonly writes: TerrainRangeWrite[];
  candidateBytes: number;
}): Result<void, AssetError> {
  for (let mip = 0, size = ctx.terrain.subsectionVertices; size >= 1; mip++, size /= 2) {
    const [left, right] = mipRangeBounds(size, ctx.quads, ctx.x, ctx.columns, ctx.sx * ctx.quads);
    const [top, bottom] = mipRangeBounds(size, ctx.quads, ctx.z, ctx.rows, ctx.sz * ctx.quads);
    if (left > right || top > bottom) continue;
    ctx.candidateBytes += (right - left + 1) * (bottom - top + 1) * 4;
    if (ctx.candidateBytes > ctx.limits.maxBytes) return err(rangeBudget());
    const patch = encodeTerrainMipPatch(
      ctx.terrain,
      ctx.atlas,
      ctx.textureData,
      ctx.read,
      ctx.sx,
      ctx.sz,
      ctx.index,
      ctx.quads,
      size,
      mip,
      left,
      right,
      top,
      bottom,
    );
    if (!patch.ok) return patch;
    if (patch.value.changed) {
      ctx.writes.push({
        path: ['data'],
        byteOffset: patch.value.byteOffset,
        bytes: patch.value.bytes,
        rowBytes: patch.value.width * 4,
        byteStride: ctx.atlas.tileColumns * size * 4,
      });
    }
    if (ctx.writes.length + ctx.fieldWrites.length + 1 > ctx.limits.maxRanges)
      return err(rangeBudget());
  }
  return ok(undefined);
}

export function prepareTerrainHeightRange(
  current: unknown,
  range: TerrainHeightRange,
  records: TerrainRecordsLike,
  handle: number,
  limits: TerrainLimitsLike,
): Result<readonly unknown[], AssetError> {
  const validated = validateTerrainRangeInput(current, range);
  if (!validated.ok) return validated;
  const { terrain, x, z, columns, rows } = validated.value;
  const extremes = scanTerrainRangeExtremes(terrain, range, x, z, columns);
  if (!extremes.ok) return extremes;
  if (!extremes.value.changed) return ok([]);
  const heightRange = [
    Math.min(terrain.heightRange[0], extremes.value.low),
    Math.max(terrain.heightRange[1], extremes.value.high),
  ];
  if (
    terrainHeightBounds(heightRange[0] as number, heightRange[1] as number).some(
      (h) => !Number.isFinite(Math.fround(h)),
    )
  )
    return err(invalid('finite conservative GPU height bounds'));
  const textureHandle = terrain.sections[0]?.heightTexture;
  if (typeof textureHandle !== 'number') return err(invalid('an owned Terrain height atlas'));
  const texture = records.borrow<TextureAsset>(textureHandle);
  if (!texture.ok) return texture;
  const atlas = terrainHeightAtlas(terrain);
  const quads = terrain.subsectionVertices - 1;
  const fieldWrites: { path: string[]; value: number }[] = [];
  const writes: TerrainRangeWrite[] = [];
  const read = (index: number) => {
    const sx = (index % terrain.columns) - x;
    const sz = Math.floor(index / terrain.columns) - z;
    return sx >= 0 && sx < columns && sz >= 0 && sz < rows
      ? (range.heights[sz * columns + sx] as number)
      : (terrain.heights[index] as number);
  };
  const state = {
    terrain,
    atlas,
    textureData: texture.value.data,
    read,
    sx: 0,
    sz: 0,
    index: 0,
    quads,
    x,
    z,
    columns,
    rows,
    limits,
    fieldWrites,
    writes,
    candidateBytes: range.heights.byteLength,
  };
  for (
    let sz = Math.max(0, Math.floor((z - 1) / quads));
    sz <= Math.min(atlas.rows - 1, Math.floor((z + rows) / quads));
    sz++
  ) {
    for (
      let sx = Math.max(0, Math.floor((x - 1) / quads));
      sx <= Math.min(atlas.columns - 1, Math.floor((x + columns) / quads));
      sx++
    ) {
      const index = sz * atlas.columns + sx;
      const section = terrain.sections[index];
      if (section === undefined) return err(invalid('a complete Terrain section roster'));
      computeSectionBoundsWrites(
        section,
        index,
        sx,
        sz,
        quads,
        range,
        x,
        z,
        columns,
        rows,
        fieldWrites,
      );
      state.sx = sx;
      state.sz = sz;
      state.index = index;
      const mipResult = collectSectionMipWrites(state);
      if (!mipResult.ok) return mipResult;
    }
  }
  return ok([
    {
      handle,
      ranges: {
        writes: [
          {
            path: ['heights'],
            byteOffset: (z * terrain.columns + x) * 4,
            bytes: new Uint8Array(
              range.heights.buffer,
              range.heights.byteOffset,
              range.heights.byteLength,
            ),
            rowBytes: columns * 4,
            byteStride: terrain.columns * 4,
          },
        ],
        fields: { heightRange },
        fieldWrites,
      },
    },
    { handle: textureHandle, ranges: { writes } },
  ]);
}

function readTerrain(
  payload: Record<string, unknown>,
  refs?: readonly string[],
): TerrainAsset | undefined {
  const floats = (value: unknown) =>
    value instanceof Float32Array
      ? value
      : Array.isArray(value) && value.every((v) => typeof v === 'number' && Number.isFinite(v))
        ? Float32Array.from(value)
        : undefined;
  const heights = floats(payload.heights);
  const weights = floats(payload.weights);
  if (!heights || !weights || payload.kind !== 'terrain') return undefined;
  const terrain = { ...payload, heights, weights } as unknown as TerrainAsset;
  if (!validateTerrain(terrain).ok || !terrainDerivedLayoutValid(terrain)) return undefined;
  const dependencies = [
    ...terrain.grids,
    ...(terrain.weightDetail === undefined ? [] : [terrain.weightDetail.texture]),
    ...terrain.layers.flatMap((l) =>
      l.blend === 'height' ? [l.material, l.height] : [l.material],
    ),
    ...terrain.sections.flatMap((s) => [s.heightTexture, s.weightTexture, s.material]),
  ];
  return dependencies.some(
    (guid) =>
      typeof guid !== 'string' ||
      !AssetGuid.parse(guid).ok ||
      (refs !== undefined && !refs.includes(guid)),
  )
    ? undefined
    : terrain;
}

const baseTerrainContribution: AssetDecoderContribution<TerrainAsset, 'terrain'> = {
  kind: { kind: 'terrain' } as AssetKind<TerrainAsset, 'terrain'>,
  consumer: 'Terrain',
  decoder: {
    async decode({ envelope, artifacts }) {
      let payload = envelope.payload;
      const body = envelope.artifacts.body;
      if (body !== undefined) {
        const bytes = await artifacts.read(body);
        if (!bytes.ok) return bytes;
        try {
          payload = JSON.parse(new TextDecoder().decode(bytes.value));
        } catch {
          return packageInvalid(
            envelope.guid,
            'terrain JSON',
            'recook the terrain body',
            'invalid terrain body',
          );
        }
      }
      const value = readTerrain(payload as unknown as Record<string, unknown>, envelope.refs);
      return value === undefined
        ? packageInvalid(
            envelope.guid,
            'complete terrain data and declared references',
            'recook the terrain closure',
            'invalid terrain',
          )
        : ok(value);
    },
  },
};

function validateTerrainPublicationClosure(
  prepared: ReadonlyMap<string, unknown>,
  dependencies?: ReadonlyMap<string, { readonly asset?: unknown }>,
): void {
  let closure: ReadonlyMap<string, Asset> = prepared as ReadonlyMap<string, Asset>;
  for (const asset of closure.values()) {
    if (asset.kind !== 'terrain') continue;
    if (closure === prepared && dependencies?.size) {
      const complete = new Map(closure);
      for (const [guid, dependency] of dependencies) complete.set(guid, dependency.asset as Asset);
      closure = complete;
    }
    const failure = terrainDerivedClosureFailure(asset, closure);
    if (failure !== undefined) {
      throw new TypeError(
        `terrain derived geometry/height/control/layer closure differs from its author samples: ${failure}`,
      );
    }
  }
}

/** Register terrain asset validation, runtime derivation, range editing, and closure hooks. */
export function installTerrainAssetHooks(): void {
  registerAssetDomainHandler('terrain', {
    validate: (asset) => validateTerrain(asset as TerrainAsset),
    captureEdit: (current, patch) => captureTerrainEdit(current as TerrainInput, patch),
    prepareOutputs: (input, records, resolve, builder) =>
      prepareTerrainOutputs(
        input as TerrainInput,
        records as TerrainRecordsLike,
        resolve as (guid: string) => AssetHandle | undefined,
        builder as TerrainOutputsBuilder | undefined,
      ),
    prepareRuntime: (root, records, resolve) =>
      prepareRuntimeTerrain(
        root as TerrainAsset,
        records as TerrainRecordsLike,
        resolve as (guid: string) => AssetHandle | undefined,
      ),
    prepareHeightRange: (current, range, records, handle, limits) =>
      prepareTerrainHeightRange(
        current,
        range as TerrainHeightRange,
        records as TerrainRecordsLike,
        handle,
        limits as TerrainLimitsLike,
      ),
    getRuntimeBuilder: (decoder) => getTerrainRuntimeBuilder(decoder),
    validatePublicationClosure: validateTerrainPublicationClosure,
    buildHeightfield: (asset) => terrainHeightfield(asset as TerrainAsset),
  });
}

/**
 * Create a Terrain decoder contribution that enables synchronous runtime
 * `AssetRegistry.create({ kind: 'terrain', ... })` derivation via the selected cooker.
 */
export function createTerrainContribution(
  builder: TerrainOutputsBuilder = buildTerrainAssets,
): AssetDecoderContribution<TerrainAsset, 'terrain'> {
  installTerrainAssetHooks();
  if (builder === buildTerrainAssets) return terrainContribution;
  const decoder: AssetDecoder<TerrainAsset> & {
    readonly [TERRAIN_RUNTIME_BUILDER]: TerrainOutputsBuilder;
  } = {
    ...baseTerrainContribution.decoder,
    onInstall: installTerrainAssetHooks,
    [TERRAIN_RUNTIME_BUILDER]: builder,
  };
  return {
    kind: baseTerrainContribution.kind,
    consumer: baseTerrainContribution.consumer,
    decoder,
  };
}

export const terrainContribution: AssetDecoderContribution<TerrainAsset, 'terrain'> = {
  kind: baseTerrainContribution.kind,
  consumer: baseTerrainContribution.consumer,
  decoder: {
    ...baseTerrainContribution.decoder,
    onInstall: installTerrainAssetHooks,
    async decode(input) {
      installTerrainAssetHooks();
      return baseTerrainContribution.decoder.decode(input);
    },
    [TERRAIN_RUNTIME_BUILDER]: buildTerrainAssets,
  } as AssetDecoder<TerrainAsset>,
};

/** Register terrain runtime asset hooks and install its decoder on AssetRegistry. */
export function terrainAssetPlugin(builder: TerrainOutputsBuilder = buildTerrainAssets): Plugin {
  return definePlugin(
    {
      id: 'forgeax:terrain-asset',
      displayName: 'Terrain Asset',
      realm: 'shared',
      origin: 'engine',
      summary: 'Installs Terrain asset decoding, runtime derivation, and closure validation.',
    },
    {
      name: 'terrain-asset',
      inject: ['assets'],
      apply(ctx) {
        installTerrainAssetHooks();
        const contribution = createTerrainContribution(builder);
        const assets = ctx.get('assets', false) as
          | {
              installDecoder(kind: unknown, decoder: unknown): { dispose(): void } | void;
            }
          | undefined;
        if (assets) {
          const lease = assets.installDecoder(contribution.kind, contribution.decoder);
          if (lease && typeof lease.dispose === 'function') {
            ctx.effect(() => () => lease.dispose(), 'terrain/decoder');
          }
        }
      },
    },
  );
}
