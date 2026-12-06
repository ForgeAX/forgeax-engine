import { describe, expect, it } from 'vitest';
import { CUBE_TEXTURE_FACES, type TextureShape } from '../asset.js';
import { validateTextureShape } from '../errors.js';
import { validateTextureGenerator } from '../generator.js';
import { deriveTextureLayout, validateTextureLayout } from '../layout.js';

describe('native cube texture shape contract', () => {
  it('defines canonical 6-face order +X/-X/+Y/-Y/+Z/-Z', () => {
    expect(CUBE_TEXTURE_FACES).toEqual(['+X', '-X', '+Y', '-Y', '+Z', '-Z']);
  });

  it('accepts valid square 6-layer cube shapes and derives canonical mip-major layout', () => {
    const shape: TextureShape = {
      viewDimension: 'cube',
      extent: { width: 64, height: 64, layers: 6 },
    };
    expect(validateTextureShape(shape, { kind: 'none' }, 'rgba8unorm').ok).toBe(true);
    expect(validateTextureShape(shape, { kind: 'generate' }, 'rgba8unorm').ok).toBe(true);
    expect(validateTextureShape(shape, { kind: 'packed', levelCount: 7 }, 'rgba8unorm').ok).toBe(
      true,
    );

    const singleLevel = deriveTextureLayout({
      shape,
      format: 'rgba8unorm',
      mips: { kind: 'none' },
      actualByteLength: 64 * 64 * 4 * 6,
    });
    expect(singleLevel.ok).toBe(true);
    if (singleLevel.ok) {
      expect(singleLevel.value.levels).toHaveLength(1);
      expect(singleLevel.value.levels[0]).toMatchObject({
        level: 0,
        width: 64,
        height: 64,
        imagesPerMip: 6,
        bytesPerRow: 256,
        rowsPerImage: 64,
        byteOffset: 0,
        byteLength: 98304,
      });
      expect(singleLevel.value.byteLength).toBe(98304);
    }

    const packedChain = deriveTextureLayout({
      shape: { viewDimension: 'cube', extent: { width: 4, height: 4, layers: 6 } },
      format: 'rgba8unorm',
      mips: { kind: 'packed', levelCount: 3 },
      actualByteLength: (4 * 4 + 2 * 2 + 1 * 1) * 4 * 6,
    });
    expect(packedChain.ok).toBe(true);
    if (packedChain.ok) {
      expect(packedChain.value.levels.map((level) => level.imagesPerMip)).toEqual([6, 6, 6]);
      expect(packedChain.value.levels.map((level) => level.byteOffset)).toEqual([
        0,
        4 * 4 * 4 * 6,
        (4 * 4 + 2 * 2) * 4 * 6,
      ]);
      expect(packedChain.value.byteLength).toBe(504);
    }

    const generatedBaseOnly = validateTextureLayout({
      shape: { viewDimension: 'cube', extent: { width: 8, height: 8, layers: 6 } },
      format: 'rgba16float',
      mips: { kind: 'generate' },
      actualByteLength: 8 * 8 * 8 * 6,
    });
    expect(generatedBaseOnly.ok).toBe(true);
  });

  it.each([
    ['non-6 layers (4)', { width: 32, height: 32, layers: 4 }, 'layers'],
    ['non-6 layers (1)', { width: 32, height: 32, layers: 1 }, 'layers'],
    ['non-6 layers (12)', { width: 32, height: 32, layers: 12 }, 'layers'],
    ['zero layers', { width: 32, height: 32, layers: 0 }, 'layers'],
    ['missing layers', { width: 32, height: 32 }, 'layers'],
    ['non-square faces (width > height)', { width: 64, height: 32, layers: 6 }, 'height'],
    ['non-square faces (height > width)', { width: 32, height: 64, layers: 6 }, 'height'],
    ['zero width', { width: 0, height: 32, layers: 6 }, 'width'],
  ] as const)('rejects invalid cube shape: %s', (_label, extent, field) => {
    const shape = { viewDimension: 'cube', extent } as unknown as TextureShape;
    const result = validateTextureShape(shape, { kind: 'none' }, 'rgba8unorm');
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'texture-shape-invalid',
        detail: {
          code: 'texture-shape-invalid',
          viewDimension: 'cube',
          field,
        },
      },
    });
  });

  it('rejects wrong byte length and depth formats on cube textures', () => {
    const shape: TextureShape = {
      viewDimension: 'cube',
      extent: { width: 16, height: 16, layers: 6 },
    };
    const badPacking = validateTextureLayout({
      shape,
      format: 'rgba8unorm',
      mips: { kind: 'none' },
      actualByteLength: 16 * 16 * 4,
    });
    expect(badPacking).toMatchObject({
      ok: false,
      error: {
        code: 'texture-packing-invalid',
        detail: {
          code: 'texture-packing-invalid',
          expectedBytes: 16 * 16 * 4 * 6,
          actualBytes: 16 * 16 * 4,
        },
      },
    });

    const badFormat = validateTextureShape(shape, { kind: 'none' }, 'depth24plus');
    expect(badFormat).toMatchObject({
      ok: false,
      error: {
        code: 'texture-format-dimension-unsupported',
        detail: {
          code: 'texture-format-dimension-unsupported',
          format: 'depth24plus',
          viewDimension: 'cube',
        },
      },
    });
  });

  it('validates cube targets inside TextureGeneratorAsset descriptors', () => {
    const makeRecipe = (extent: Record<string, number>) => ({
      kind: 'texture-generator' as const,
      values: {},
      inputs: {},
      outputs: {
        env: {
          shape: { viewDimension: 'cube', extent },
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
        },
      },
      transient: {},
      passes: [
        {
          kind: 'raster' as const,
          program: { module: 'demo::paint_cube', fragmentEntry: 'fs_cube' },
          reads: {},
          writes: ['env'],
        },
      ],
    });

    expect(validateTextureGenerator(makeRecipe({ width: 16, height: 16, layers: 6 })).ok).toBe(
      true,
    );
    expect(validateTextureGenerator(makeRecipe({ width: 16, height: 8, layers: 6 })).ok).toBe(
      false,
    );
    expect(validateTextureGenerator(makeRecipe({ width: 16, height: 16, layers: 4 })).ok).toBe(
      false,
    );
  });
});
