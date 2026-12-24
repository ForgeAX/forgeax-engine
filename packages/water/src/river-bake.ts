// River baked flow and surface normal texture codecs aligned with UE 5.8 ShallowWaterRiverActor.
import { halfFloat } from '@forgeax/engine-math';
import { err, ok, type Result, type TextureAsset } from '@forgeax/engine-types';
import { requireWaterValue, type Vec2, type WaterBakedQueryGrid } from './contracts.js';
import { finite, finiteVec, positiveVec2, safeInt } from './validation-schema.js';

export type WaterRiverBakeFormat = 'rgba16float' | 'rgba32float';
export type WaterRiverBakeGridSpec = Readonly<{
  readonly width: number;
  readonly height: number;
  readonly originXZ: Vec2;
  readonly originY: number;
  readonly spacingXZ: Vec2;
}>;
export type WaterRiverBakeLoadedTexture = Readonly<{
  readonly kind: 'loaded-texture-asset';
  readonly guid: string;
  readonly asset: TextureAsset;
}>;
export type WaterRiverBakeLoadedTextures = Readonly<{
  readonly version: 'water-river-bake/2';
  readonly grid: WaterRiverBakeLoadedTexture;
  readonly normal?: WaterRiverBakeLoadedTexture | undefined;
}>;
export type WaterRiverBakeDecodeError = Readonly<{
  readonly code: 'water-river-bake-invalid';
  readonly expected: string;
  readonly hint: string;
}>;

const isAxisExtent = safeInt(2);
const INVALID_RIVER_BAKE: WaterRiverBakeDecodeError = Object.freeze({
  code: 'water-river-bake-invalid',
  expected: 'finite RGBA16Float or RGBA32Float river flow grid texture with nonnegative depth',
  hint: 'encode width * height * 4 finite samples (heightOffsetM, depthM, vx, vz) into linear 2D texture bytes',
});

const isValidRiverBakeSpec = (spec: WaterRiverBakeGridSpec): boolean =>
  isAxisExtent(spec.width) &&
  isAxisExtent(spec.height) &&
  finite(spec.originY) &&
  finiteVec(spec.originXZ, 2) &&
  positiveVec2(spec.spacingXZ);

function readRiverBakeSamples(
  texture: TextureAsset,
  width: number,
  height: number,
): { format: WaterRiverBakeFormat; samples: Float32Array } | undefined {
  const validShape =
    texture.kind === 'texture' &&
    texture.shape.viewDimension === '2d' &&
    texture.encoding === undefined &&
    texture.mips.kind === 'none' &&
    texture.colorSpace === 'linear' &&
    texture.shape.extent.width === width &&
    texture.shape.extent.height === height;
  if (!validShape || (texture.format !== 'rgba16float' && texture.format !== 'rgba32float')) {
    return undefined;
  }
  const isFloat16 = texture.format === 'rgba16float';
  if (texture.data.byteLength !== width * height * (isFloat16 ? 8 : 16)) return undefined;

  const view = new DataView(texture.data.buffer, texture.data.byteOffset, texture.data.byteLength);
  const samples = new Float32Array(width * height * 4);
  for (let index = 0; index < samples.length; index++) {
    const sample = isFloat16
      ? halfFloat.f16ToF32(view.getUint16(index * 2, true))
      : view.getFloat32(index * 4, true);
    if (!Number.isFinite(sample)) return undefined;
    samples[index] = sample;
  }
  return { format: texture.format, samples };
}

/** Encodes 4-channel river flow samples (heightOffsetM, depthM, vx, vz) into a TextureAsset. */
export function encodeWaterRiverBakeTexture(
  width: number,
  height: number,
  samples: Float32Array,
  format: WaterRiverBakeFormat = 'rgba16float',
): Result<TextureAsset, WaterRiverBakeDecodeError> {
  if (!isAxisExtent(width) || !isAxisExtent(height) || samples.length !== width * height * 4) {
    return err(INVALID_RIVER_BAKE);
  }
  const isFloat16 = format === 'rgba16float';
  const data = new Uint8Array(width * height * (isFloat16 ? 8 : 16));
  const view = new DataView(data.buffer);
  for (let index = 0; index < samples.length; index++) {
    const sample = requireWaterValue(samples[index]);
    if (!Number.isFinite(sample) || (index % 4 === 1 && sample < 0)) return err(INVALID_RIVER_BAKE);
    if (isFloat16) view.setUint16(index * 2, halfFloat.f32ToF16(sample), true);
    else view.setFloat32(index * 4, sample, true);
  }
  return ok({
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width, height } },
    format,
    data,
    colorSpace: 'linear',
    mips: { kind: 'none' },
  });
}

/** Decodes an RGBA16Float or RGBA32Float river flow TextureAsset into a WaterBakedQueryGrid. */
export function decodeWaterRiverBakeTexture(
  spec: WaterRiverBakeGridSpec,
  texture: TextureAsset,
): Result<WaterBakedQueryGrid, WaterRiverBakeDecodeError> {
  const decoded = isValidRiverBakeSpec(spec)
    ? readRiverBakeSamples(texture, spec.width, spec.height)
    : undefined;
  if (decoded === undefined) return err(INVALID_RIVER_BAKE);
  for (let offset = 1; offset < decoded.samples.length; offset += 4) {
    if (requireWaterValue(decoded.samples[offset]) < 0) return err(INVALID_RIVER_BAKE);
  }
  return ok({
    width: spec.width,
    height: spec.height,
    originXZ: [spec.originXZ[0], spec.originXZ[1]],
    originY: spec.originY,
    spacingXZ: [spec.spacingXZ[0], spec.spacingXZ[1]],
    samples: decoded.samples,
  });
}

/** Decodes a river-bake grid from loaded texture metadata and optional unit-normal texture. */
export function decodeWaterRiverBake(
  spec: WaterRiverBakeGridSpec,
  loaded: WaterRiverBakeLoadedTextures,
): Result<WaterBakedQueryGrid, WaterRiverBakeDecodeError> {
  if (
    loaded.version !== 'water-river-bake/2' ||
    loaded.grid.kind !== 'loaded-texture-asset' ||
    !isValidRiverBakeSpec(spec)
  ) {
    return err(INVALID_RIVER_BAKE);
  }
  if (loaded.normal !== undefined) {
    const decodedNormal = readRiverBakeSamples(loaded.normal.asset, spec.width, spec.height);
    if (decodedNormal === undefined) return err(INVALID_RIVER_BAKE);
    const tolerance = decodedNormal.format === 'rgba16float' ? 0.002 : 0.00001;
    const normals = decodedNormal.samples;
    for (let offset = 0; offset < normals.length; offset += 4) {
      const length = Math.hypot(
        requireWaterValue(normals[offset]),
        requireWaterValue(normals[offset + 1]),
        requireWaterValue(normals[offset + 2]),
      );
      if (Math.abs(length - 1) > tolerance) return err(INVALID_RIVER_BAKE);
    }
  }
  return decodeWaterRiverBakeTexture(spec, loaded.grid.asset);
}
