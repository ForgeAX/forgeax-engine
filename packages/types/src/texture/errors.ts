import { isPosInt } from '../_guards.js';
import type { ErrorFields } from '../domain-error.js';
import { err, ok, type Result } from '../result.js';
import type { CustomTextureMipPolicy, TextureMipPolicy, TextureShape } from './asset.js';
import { isCompressedFormat } from './block.js';
import { numMipLevels } from './mips.js';

export type TextureErrorCode = keyof TextureErrorDetailMap;

type TextureErrorDetailMap = {
  'texture-shape-invalid': {
    readonly viewDimension: TextureShape['viewDimension'];
    readonly extent: Readonly<Record<string, number>>;
    readonly field: string;
  };
  'texture-packing-invalid': {
    readonly expectedBytes: number;
    readonly actualBytes: number;
    readonly mip?: number;
    readonly image?: number;
    readonly order?: string;
  };
  'texture-mip-policy-invalid': {
    readonly viewDimension: TextureShape['viewDimension'];
    readonly policy: (TextureMipPolicy | CustomTextureMipPolicy)['kind'];
  };
  'texture-format-dimension-unsupported': {
    readonly format: GPUTextureFormat;
    readonly viewDimension: TextureShape['viewDimension'];
  };
};

export type TextureErrorDetail<C extends TextureErrorCode = TextureErrorCode> = {
  readonly code: C;
} & TextureErrorDetailMap[C];

export type TextureError = {
  [C in TextureErrorCode]: ErrorFields<C, TextureErrorDetail<C>>;
}[TextureErrorCode];

export const TEXTURE_ERROR_HINTS: Readonly<Record<TextureErrorCode, string>> = {
  'texture-shape-invalid': 'repair the source extent and re-import the same texture GUID',
  'texture-packing-invalid': 'rebuild the producer output with canonical mip-major packing',
  'texture-mip-policy-invalid': 'use none or packed for this texture shape',
  'texture-format-dimension-unsupported':
    'choose a format supported by the requested texture dimension',
};

export function textureError<C extends TextureErrorCode>(
  code: C,
  detail: TextureErrorDetail<C>,
  expected: string,
): TextureError {
  return {
    code,
    expected,
    hint: TEXTURE_ERROR_HINTS[code],
    detail,
  } as TextureError;
}

function mipPolicyError(
  viewDimension: TextureShape['viewDimension'],
  policy: (TextureMipPolicy | CustomTextureMipPolicy)['kind'],
  expected: string,
): Result<never, TextureError> {
  return err(
    textureError(
      'texture-mip-policy-invalid',
      { code: 'texture-mip-policy-invalid', viewDimension, policy },
      expected,
    ),
  );
}

/** Validate the sampled shape and source mip policy before layout derivation. */
export function validateTextureShape(
  shape: TextureShape,
  mips?: TextureMipPolicy | CustomTextureMipPolicy,
  format?: GPUTextureFormat,
): Result<void, TextureError> {
  if (mips?.kind === 'custom' && !customMipCountFits(shape, mips.levelCount))
    return mipPolicyError(
      shape.viewDimension,
      'custom',
      'custom GPU mip count must fit the 2D extent',
    );

  const extent = shape.extent;
  const fields: Readonly<Record<string, number>> = extent;
  let invalidField: string | undefined;
  let widthRead = false;
  let heightRead = false;
  let slicesRead = false;
  const dimension = shape.viewDimension;
  const slices =
    dimension === '3d'
      ? 'depth'
      : dimension === '2d-array' || dimension === 'cube'
        ? 'layers'
        : undefined;
  // Consume all authored values before reporting the first failure, including
  // getters after an invalid field. Avoid an entries array and a pair per axis.
  for (const field in fields) {
    if (!Object.hasOwn(fields, field)) continue;
    const value = fields[field];
    if (!isPosInt(value)) invalidField ??= field;
    if (field === 'width') widthRead = true;
    else if (field === 'height') heightRead = true;
    else if (field === slices) slicesRead = true;
  }
  // A descriptor may expose a required dimension as an inherited or non-enumerable property.
  if (!widthRead && !isPosInt(fields.width)) invalidField ??= 'width';
  if (!heightRead && !isPosInt(fields.height)) invalidField ??= 'height';
  if (slices !== undefined && !slicesRead && !isPosInt(fields[slices])) invalidField ??= slices;
  if (invalidField !== undefined) {
    return err(
      textureError(
        'texture-shape-invalid',
        {
          code: 'texture-shape-invalid',
          viewDimension: shape.viewDimension,
          extent,
          field: invalidField,
        },
        `${shape.viewDimension} ${invalidField} must be a positive integer`,
      ),
    );
  }
  if (shape.viewDimension === 'cube') {
    if (shape.extent.layers !== 6) {
      return err(
        textureError(
          'texture-shape-invalid',
          {
            code: 'texture-shape-invalid',
            viewDimension: 'cube',
            extent,
            field: 'layers',
          },
          'cube layers must equal 6 (+X, -X, +Y, -Y, +Z, -Z)',
        ),
      );
    }
    if (shape.extent.width !== shape.extent.height) {
      return err(
        textureError(
          'texture-shape-invalid',
          {
            code: 'texture-shape-invalid',
            viewDimension: 'cube',
            extent,
            field: 'height',
          },
          'cube faces must be square (width === height)',
        ),
      );
    }
  }

  return validateTextureLayoutOptions(shape, dimension, mips, format);
}

const ALPHA_COVERAGE_RGBA_FORMATS = new Set<string>([
  'rgba8unorm',
  'rgba8unorm-srgb',
  'bgra8unorm',
  'bgra8unorm-srgb',
  'rgba16float',
]);

function validateTextureLayoutOptions(
  shape: TextureShape,
  dimension: TextureShape['viewDimension'],
  mips: TextureMipPolicy | CustomTextureMipPolicy | undefined,
  format: GPUTextureFormat | undefined,
): Result<void, TextureError> {
  if (
    mips?.kind === 'packed' &&
    (!isPosInt(mips.levelCount) ||
      mips.levelCount >
        numMipLevels(shape.extent, shape.viewDimension === '3d' ? shape.extent.depth : 1))
  )
    return mipPolicyError(
      shape.viewDimension,
      mips.kind,
      'packed mip policy requires a positive integer levelCount within the full mip chain',
    );
  if (shape.viewDimension === '3d' && mips?.kind === 'generate')
    return mipPolicyError(
      shape.viewDimension,
      mips.kind,
      '3d textures require none or packed mip policy',
    );
  if (mips?.kind === 'generate' && mips.alphaCoverageThreshold !== undefined) {
    const t = mips.alphaCoverageThreshold;
    if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t >= 1)
      return mipPolicyError(
        shape.viewDimension,
        mips.kind,
        'alphaCoverageThreshold must be a finite number strictly in (0, 1)',
      );
    if (shape.viewDimension !== '2d' && shape.viewDimension !== '2d-array')
      return mipPolicyError(
        shape.viewDimension,
        mips.kind,
        'alphaCoverageThreshold requires a 2d or 2d-array texture shape',
      );
    if (format !== undefined && !ALPHA_COVERAGE_RGBA_FORMATS.has(format))
      return mipPolicyError(
        shape.viewDimension,
        mips.kind,
        'alphaCoverageThreshold requires an uncompressed RGBA/BGRA color format',
      );
  }

  return validateTextureFormat(dimension, format);
}

function customMipCountFits(shape: TextureShape, count: number): boolean {
  return (
    shape.viewDimension !== '3d' &&
    Number.isSafeInteger(count) &&
    count >= 1 &&
    count <= numMipLevels(shape.extent)
  );
}

function validateTextureFormat(
  viewDimension: TextureShape['viewDimension'],
  format: GPUTextureFormat | undefined,
): Result<void, TextureError> {
  if (format === undefined) return ok(undefined);
  const expected =
    format.startsWith('depth') || format.startsWith('stencil')
      ? 'authored sampled textures cannot use depth or stencil formats'
      : viewDimension === '3d' &&
          isCompressedFormat(format) &&
          format !== 'bc3-rgba-unorm' &&
          format !== 'bc3-rgba-unorm-srgb'
        ? '3d block compression requires BC3 with sliced-device support or its RGBA8 decode'
        : undefined;
  return expected === undefined
    ? ok(undefined)
    : err(
        textureError(
          'texture-format-dimension-unsupported',
          { code: 'texture-format-dimension-unsupported', format, viewDimension },
          expected,
        ),
      );
}
