// image-importer.ts - the build-time imageImporter (feat-20260603-asset-import-loader-injection M3 / w23).
//
// The `{ key: 'image', import }` Importer the @forgeax/engine-import runner
// dispatches a `*.meta.json` with `importer: 'image'` to. It absorbs the
// decode logic that previously lived inline in
// `@forgeax/engine-vite-plugin-pack`'s generateBundle (research Finding 4,
// vite-plugin-pack/src/index.ts:354-447): read the source bytes -> parseImage
// -> tight-packed RGBA `DecodedImage` -> a `TextureAsset` POD whose `data`
// column carries the imported RGBA bytes under the meta-declared GUID.
//
// Why image-importer lives in @forgeax/engine-image (D-9): the image domain
// logic stays co-located with the package that already owns parseImage (a
// node-only decoder). Splitting the import into a third package would fracture
// the SSOT. This module is a NODE-ONLY sub-export
// (`@forgeax/engine-image/image-importer`, `default: null` under browser
// conditions) because it statically imports `./parse-image.js` (jpeg-js +
// upng-js). The browser runtime never reaches it: the texture is decoded at
// build time and the runtime loader reads the imported `.bin` (M3 strips the
// runtime decoder edge, AC-15).
//
// importSettings folding (colorSpace / mipmap -> TextureAsset.format) mirrors
// `build-catalog.ts` buildImageMetadata (D-5: `'auto'` -> true / `'none'` ->
// false, `'srgb'` -> 'rgba8unorm-srgb' / `'linear'` -> 'rgba8unorm') so the
// importer and the catalog builder derive the same texture metadata. The
// imported RGBA bytes ride in `TextureAsset.data`; the generateBundle integration (w28)
// extracts that buffer into a hashed `.bin` and folds width/height/format into
// the pack-index row.
//
// GUID import-stable iron law: every produced `ImportedAsset.guid` comes from
// `ctx.subAssets[]`, never minted here. A sub-asset of `kind: 'equirect'`
// (HDR lat-long env map) IS folded by the .hdr arm into an EquirectAsset POD
// (a single 2D rgba16float image); the cube-to-cube IBL projection is a runtime
// GPU pass, not a build-time fold (feat-20260630).

import {
  initBasisTranscoder,
  inspectBasisSource,
  inspectKtx2Native,
  ktx2ColorSpace,
  ktx2IsNative,
  parseKtx2,
  type TranscodeModel,
} from '@forgeax/engine-codec';
import type {
  EquirectAsset,
  ImageColorSpace,
  ImportContext,
  ImportedAsset,
  Importer,
  ImportResult,
  TextureAsset,
  TextureMipPolicy,
} from '@forgeax/engine-types';
import { ImportError } from '@forgeax/engine-types';
import { imageError } from './errors.js';
import type { CompressionMode, EncodedTexture, ImageBasisEncoder } from './ktx2-encode.js';
import { basisEncodeParamsFor, encodeTextureToKtx2 } from './ktx2-encode.js';
import { importCubeSource } from './lut/cube-producer.js';
import { parseImage } from './parse-image.js';
import {
  colorSpaceToFormat,
  encodedFileProfile,
  make2dTextureAsset,
  packedMips,
} from './runtime/asset-decoders.js';
import { deriveImageSourceKey } from './source-key.js';
import { importTextureSource } from './texture/importer.js';

/** Map a source path / mime hint to the parseImage mime literal. */
function mimeFromSource(source: string): 'image/png' | 'image/jpeg' | undefined {
  const lower = source.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return undefined;
}

type RequiredImageOutputKind = 'texture' | 'equirect';

const TEXTURE_SOURCE_KEY = deriveImageSourceKey('texture');

const sourceFormats = [
  {
    extensions: ['.png', '.jpg', '.jpeg'],
    kind: 'texture',
    sourceKey: TEXTURE_SOURCE_KEY,
    importSettings: {
      colorSpace: 'srgb',
      mipmap: true,
      addressMode: 'repeat',
      filterMode: 'linear',
    },
  },
  {
    extensions: ['.hdr'],
    kind: 'equirect',
    sourceKey: deriveImageSourceKey('equirect'),
    importSettings: { colorSpace: 'linear' },
  },
  {
    extensions: ['.cube'],
    kind: 'texture',
    sourceKey: TEXTURE_SOURCE_KEY,
    importSettings: { colorSpace: 'linear', mipmap: false },
  },
  {
    extensions: ['.ktx2', '.texture.json'],
    kind: 'texture',
    sourceKey: TEXTURE_SOURCE_KEY,
    importSettings: {},
  },
  {
    extensions: ['.basis'],
    kind: 'texture',
    sourceKey: TEXTURE_SOURCE_KEY,
    importSettings: { colorSpace: 'srgb' },
  },
] as const satisfies NonNullable<NonNullable<Importer['capabilities']>['sourceFormats']>;

function requiredImageOutputKind(source: string): RequiredImageOutputKind | undefined {
  const lower = source.toLowerCase();
  return sourceFormats.find((format) =>
    format.extensions.some((extension) => lower.endsWith(extension)),
  )?.kind;
}

type ImageConversionStage = 'decode' | 'inspect' | 'encode';

function imageConversionFailure(
  ctx: Pick<ImportContext, 'source'>,
  stage: ImageConversionStage,
  ownerCode: string,
  expected: string,
  actual: string,
  hint: string,
  fragment?: string,
): ImportError {
  return ImportError.sourceDiagnostic({
    code: `image-conversion-${stage}-${ownerCode}`,
    sourcePath: fragment === undefined ? ctx.source : `${ctx.source}#${fragment}`,
    rule: `image-conversion-${stage}`,
    expected,
    actual,
    hint,
  });
}

function inspectFail(
  ctx: Pick<ImportContext, 'source'>,
  ownerCode: string,
  expected: string,
  actual: string,
  hint: string,
  fragment?: string,
): ImportError {
  return imageConversionFailure(ctx, 'inspect', ownerCode, expected, actual, hint, fragment);
}

function singleAssetResult(asset: ImportedAsset): ImportResult {
  return { ok: true, value: { assets: [asset], sourceDependencies: [] } };
}

function metaColorSpaceFor(
  ctx: ImportContext,
  sub: ImportContext['subAssets'][number],
  fallbackToSettings: boolean,
): unknown {
  const override =
    sub.sourceKey === undefined ? undefined : ctx.sourceOverrides?.[sub.sourceKey]?.colorSpace;
  return sub.sourceKey === undefined || fallbackToSettings
    ? (override ?? ctx.importSettings.colorSpace)
    : override;
}

function withTranscoderFile<TFile extends { close(): void; delete(): void }, TResult>(
  open: () => TFile,
  inspect: (file: TFile) => TResult,
  onOpenError: () => TResult,
  onInspectError: () => TResult,
): TResult {
  let file: TFile;
  try {
    file = open();
  } catch {
    return onOpenError();
  }
  try {
    try {
      return inspect(file);
    } catch {
      return onInspectError();
    }
  } finally {
    file.close();
    file.delete();
  }
}

function requireImageOutput(
  ctx: ImportContext,
  requiredKind: RequiredImageOutputKind,
): ImportContext['subAssets'][number] | ImportError {
  const sub = ctx.subAssets[0];
  if (ctx.subAssets.length === 1 && sub?.kind === requiredKind && sub?.sourceIndex === 0) {
    return sub;
  }
  const actual =
    ctx.subAssets.length === 0
      ? 'subAssets[] is empty'
      : ctx.subAssets
          .map((s, i) => `subAssets[${i}]=${s.kind}:${s.guid}:sourceIndex=${s.sourceIndex}`)
          .join(', ');
  return ImportError.sourceDiagnostic({
    code: 'image-subasset-topology',
    sourcePath: `${ctx.source}#subAssets`,
    rule: 'image-required-single-output',
    expected: `exactly one subAssets[] entry with kind "${requiredKind}" and sourceIndex 0`,
    actual,
    hint: `declare exactly one ${requiredKind} sub-asset with sourceIndex 0 and remove foreign, duplicate, or misplaced entries`,
  });
}

type Ktx2Inspection = {
  readonly colorSpace: ImageColorSpace;
  /** Absent for non-Basis RG8 / BC5 payloads, whose format is the vkFormat. */
  readonly profile?: TranscodeModel;
  readonly format: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  readonly levelCount: number;
};

function inspectNativeKtx2(
  ctx: Pick<ImportContext, 'source'>,
  parsed: Extract<ReturnType<typeof parseKtx2>, { ok: true }>['value'],
  metaColorSpace: ImageColorSpace | undefined,
): Ktx2Inspection | ImportError {
  const native = inspectKtx2Native(parsed);
  if (!native.ok) {
    const reason =
      native.error.code === 'ktx2-native-unsupported'
        ? native.error.detail.reason
        : native.error.code;
    return inspectFail(
      ctx,
      'ktx2-native-unsupported',
      native.error.expected,
      `vkFormat=${parsed.header.vkFormat},reason=${reason}`,
      native.error.hint,
      reason === 'srgb-transfer' || reason === 'transfer-function'
        ? 'DFD.transferFunction'
        : 'header',
    );
  }
  if (metaColorSpace === 'srgb') {
    return inspectFail(
      ctx,
      'ktx2-color-space-conflict',
      'Meta.colorSpace to match the linear two-channel KTX2 payload',
      'meta=srgb,dfd=linear',
      'set Meta.colorSpace to linear for RG8 / BC5 normal data',
      'importSettings.colorSpace',
    );
  }
  return { colorSpace: 'linear', ...native.value };
}

async function inspectKtx2Source(
  ctx: Pick<ImportContext, 'source'>,
  bytes: Uint8Array,
  metaColorSpace: ImageColorSpace | undefined,
): Promise<Ktx2Inspection | ImportError> {
  const parsed = await parseKtx2(bytes);
  if (!parsed.ok) {
    return inspectFail(
      ctx,
      'ktx2-parse',
      'a valid KTX2 container with a supported Basis profile',
      `codec:${parsed.error.code}`,
      'repair the KTX2 container and retry the image import',
    );
  }
  if (ktx2IsNative(parsed.value)) return inspectNativeKtx2(ctx, parsed.value, metaColorSpace);
  const dfdColorSpace = ktx2ColorSpace(parsed.value);
  if (dfdColorSpace === undefined) {
    return inspectFail(
      ctx,
      'ktx2-color-space-missing',
      'DFD transfer function to identify sRGB or linear color space',
      'missing-or-unsupported-transfer-function',
      'repair the KTX2 DFD color-space declaration before importing',
      'DFD.transferFunction',
    );
  }
  if (metaColorSpace !== undefined && metaColorSpace !== dfdColorSpace) {
    return inspectFail(
      ctx,
      'ktx2-color-space-conflict',
      'Meta.colorSpace to match the KTX2 DFD transfer function',
      `meta=${metaColorSpace},dfd=${dfdColorSpace}`,
      'repair Meta.colorSpace or re-encode the KTX2 source with matching color provenance',
      'importSettings.colorSpace',
    );
  }
  const { pixelDepth, layerCount, faceCount } = parsed.value.header;
  if (pixelDepth !== 0 || layerCount > 1 || faceCount !== 1) {
    return inspectFail(
      ctx,
      'ktx2-shape-unsupported',
      'a 2D, single-layer, single-face KTX2 texture',
      `pixelDepth=${pixelDepth},layerCount=${layerCount},faceCount=${faceCount}`,
      're-encode the source as one 2D Basis texture',
      'header',
    );
  }
  const module = await initBasisTranscoder();
  const ktx2Invalid = (expected: string, actual: string) =>
    inspectFail(
      ctx,
      'ktx2-invalid',
      expected,
      actual,
      'repair or re-encode the KTX2 source before importing',
    );
  return withTranscoderFile(
    () => new module.KTX2File(bytes),
    (file) => {
      if (!file.isValid()) {
        return ktx2Invalid(
          'Basis KTX2File bytes to pass transcoder validation',
          'basis-file-invalid',
        );
      }
      const profile = encodedFileProfile(module, file, true);
      if (profile === undefined) {
        return inspectFail(
          ctx,
          'ktx2-profile-unsupported',
          'ETC1S, UASTC-LDR, or UASTC-HDR Basis profile',
          'unsupported-basis-profile',
          're-encode the source with ETC1S, UASTC-LDR, or UASTC-HDR',
          'Basis.profile',
        );
      }
      if (profile === 'uastc-hdr' && dfdColorSpace !== 'linear') {
        return inspectFail(
          ctx,
          'ktx2-hdr-color-space-invalid',
          'UASTC-HDR source to use linear color space',
          `profile=${profile},dfd=${dfdColorSpace}`,
          're-encode HDR data with a linear KTX2 DFD transfer function',
          'DFD.transferFunction',
        );
      }
      return {
        colorSpace: dfdColorSpace,
        profile,
        format: colorSpaceToFormat(dfdColorSpace),
        width: file.getWidth(),
        height: file.getHeight(),
        levelCount: file.getLevels(),
      };
    },
    () =>
      ktx2Invalid(
        'Basis KTX2File bytes to pass transcoder validation',
        'basis-file-constructor-failed',
      ),
    () =>
      ktx2Invalid('Basis KTX2File bytes to pass transcoder inspection', 'basis-inspection-threw'),
  );
}

/** Compressed KTX2 stays the texture payload; the renderer transcodes per device. */
function ktx2TexturePayload(inspection: Ktx2Inspection, bytes: Uint8Array): TextureAsset {
  return make2dTextureAsset({
    width: inspection.width,
    height: inspection.height,
    format: inspection.format,
    data: bytes,
    colorSpace: inspection.colorSpace,
    mips: packedMips(inspection.levelCount),
  });
}

/** Basis payloads carry codec facts; native RG8 / BC5 payloads carry none. */
function ktx2AssetCodec(inspection: Ktx2Inspection) {
  return inspection.profile === undefined
    ? undefined
    : ({ name: 'basis', container: 'ktx2', profile: inspection.profile, version: '1' } as const);
}

async function importKtx2Source(
  ctx: ImportContext,
  sub: ImportContext['subAssets'][number],
  bytes: Uint8Array,
): Promise<ImportResult> {
  const colorSpace = metaColorSpaceFor(ctx, sub, false);
  const inspection = await inspectKtx2Source(
    ctx,
    bytes,
    colorSpace === 'srgb' || colorSpace === 'linear' ? colorSpace : undefined,
  );
  if (inspection instanceof ImportError) return { ok: false, error: inspection };
  const assetCodec = ktx2AssetCodec(inspection);
  return singleAssetResult({
    guid: sub.guid,
    kind: 'texture',
    payload: ktx2TexturePayload(inspection, bytes),
    refs: [],
    artifacts: {
      body: { mediaType: 'image/ktx2', ...(assetCodec === undefined ? {} : { assetCodec }), bytes },
    },
  });
}

async function importBasisSource(
  ctx: ImportContext,
  sub: ImportContext['subAssets'][number],
  bytes: Uint8Array,
): Promise<ImportResult> {
  const colorSpace = metaColorSpaceFor(ctx, sub, true);
  if (colorSpace !== 'srgb' && colorSpace !== 'linear') {
    return {
      ok: false,
      error: inspectFail(
        ctx,
        'basis-color-space-invalid',
        'Meta.colorSpace to be srgb or linear for raw Basis',
        colorSpace === undefined ? 'missing' : `invalid:${String(colorSpace)}`,
        'set Meta.colorSpace to srgb or linear before importing raw Basis bytes',
        'Meta.colorSpace',
      ),
    };
  }
  const module = await initBasisTranscoder();
  const BasisFile = module.BasisFile;
  if (BasisFile === undefined) {
    throw new Error('basis-source-inspection-unavailable: transcoder lacks BasisFile');
  }
  const basisInvalid = (expected: string, actual: string) =>
    inspectFail(
      ctx,
      'basis-source-invalid',
      expected,
      actual,
      'repair or re-encode the raw Basis source before importing',
    );
  const inspected = withTranscoderFile(
    () => new BasisFile(bytes),
    (file) => {
      const profile = encodedFileProfile(module, file, false);
      if (profile === undefined || profile === 'uastc-hdr') {
        return inspectFail(
          ctx,
          'basis-profile-unsupported',
          'ETC1S or UASTC-LDR raw Basis profile',
          'unsupported-basis-profile',
          're-encode the source with ETC1S or UASTC-LDR',
          'Basis.profile',
        );
      }
      const result = inspectBasisSource(file, { colorSpace }, profile);
      if (!result.ok) {
        return inspectFail(
          ctx,
          'basis-inspection-failed',
          'raw Basis source metadata to pass codec inspection',
          `codec:${result.error.code}`,
          'repair the raw Basis source metadata and retry the import',
        );
      }
      return result.value;
    },
    () => basisInvalid('raw Basis bytes to pass transcoder validation', 'basis-file-invalid'),
    () => basisInvalid('raw Basis bytes to pass transcoder inspection', 'basis-inspection-threw'),
  );
  if (inspected instanceof ImportError) return { ok: false, error: inspected };
  if (inspected.imageCount !== 1) {
    return {
      ok: false,
      error: inspectFail(
        ctx,
        'basis-image-shape-unsupported',
        'one raw Basis image at sourceIndex 0',
        `imageCount=${inspected.imageCount},sourceIndex=${sub.sourceIndex}`,
        're-encode the source as one raw Basis image',
        'Basis.images',
      ),
    };
  }
  return singleAssetResult({
    guid: sub.guid,
    kind: 'texture',
    payload: make2dTextureAsset({
      width: inspected.width,
      height: inspected.height,
      format: colorSpaceToFormat(colorSpace),
      data: bytes,
      colorSpace,
      mips: packedMips(inspected.levelCount),
    }),
    refs: [],
    artifacts: {
      body: {
        mediaType: 'application/x-forgeax-basis',
        assetCodec: {
          name: 'basis',
          container: 'basis',
          profile: inspected.profile,
          version: '1',
        },
        bytes,
      },
    },
  });
}

/**
 * Read the sidecar compressionMode token (D-12 / M3 w18).
 *
 * M3 SEQUENCING CONSTRAINT (plan R-9): the default is hard-wired to `'none'`.
 * An absent / unrecognised token stays `'none'` so existing textures keep the
 * uncompressed `.bin` path -- flipping the default to `'auto'` is M5 (w38).
 */
function compressionModeToken(token: unknown): CompressionMode {
  return token === 'auto' || token === 'etc1s' || token === 'uastc' || token === 'none'
    ? token
    : 'none';
}

/**
 * A KTX2 body carries its own chain (block-compressed formats cannot be
 * mip-generated on the GPU); only uncompressed pixels defer to runtime generation.
 */
function cookedMipPolicy(ktx2: EncodedTexture | null, mipmap: boolean): TextureMipPolicy {
  if (ktx2 !== null) return { kind: 'packed', levelCount: ktx2.levelCount };
  return mipmap ? { kind: 'generate' } : { kind: 'none' };
}

/** Decode, resize and cook an LDR image once for source and embedded imports. */
async function cookLdrImage(
  bytes: Uint8Array,
  mimeType: Parameters<ImportContext['decodeImage']>[1],
  settings: Readonly<Record<string, unknown>>,
  mipmap: boolean,
  encode?: ImageBasisEncoder,
) {
  const colorSpace: ImageColorSpace = settings.colorSpace === 'srgb' ? 'srgb' : 'linear';
  const downscaleMaxDimension =
    typeof settings.downscaleMaxDimension === 'number' &&
    Number.isInteger(settings.downscaleMaxDimension) &&
    settings.downscaleMaxDimension > 0
      ? settings.downscaleMaxDimension
      : undefined;
  const decoded = parseImage(bytes, mimeType, {
    colorSpace,
    mipmap,
    ...(downscaleMaxDimension === undefined ? {} : { downscaleMaxDimension }),
  });
  if (!decoded.ok) return decoded;
  const image = decoded.value;
  let encoded: EncodedTexture | null = null;
  const params = basisEncodeParamsFor(compressionModeToken(settings.compressionMode), {
    colorSpace,
    isHdr: false,
    mipmap,
  });
  if (params !== null) {
    const result = await encodeTextureToKtx2(
      image.bytes,
      image.width,
      image.height,
      params,
      encode,
    );
    if (!result.ok) return result;
    encoded = result.value;
  }
  return {
    ok: true as const,
    value: {
      texture: make2dTextureAsset({
        width: image.width,
        height: image.height,
        format: colorSpaceToFormat(colorSpace),
        data: encoded?.ktx2 ?? image.bytes,
        colorSpace,
        mips: cookedMipPolicy(encoded, mipmap),
      }),
      encoded,
    },
  };
}

async function importHdrSource(
  ctx: ImportContext,
  sub: ImportContext['subAssets'][number],
  bytes: Uint8Array,
): Promise<ImportResult> {
  const { decodeHdr } = await import('./hdr-decoder.js');
  const decoded = decodeHdr(bytes);
  if (!decoded.ok) {
    return {
      ok: false,
      error: imageConversionFailure(
        ctx,
        'decode',
        'hdr',
        'valid Radiance RGBE bytes to decode into an equirect asset',
        `image:${decoded.error.code}`,
        'repair the HDR header or pixel payload and retry the import',
      ),
    };
  }
  const dec = decoded.value;
  const { halfFloat } = await import('@forgeax/engine-math');
  // Radiance above the binary16 range (a bright sun disc easily exceeds
  // 65504) is clamped, as three.js HDRLoader does, instead of encoded as
  // +Inf: one infinite texel poisons the cube projection, irradiance and
  // prefilter passes and the whole IBL turns black or white.
  const f16Bytes = halfFloat.f32ToF16Bytes(
    new Uint8Array(dec.data.buffer, dec.data.byteOffset, dec.data.byteLength),
    { clampFinite: true },
  );
  // NO block-compression for equirect (feat-20260707 M5 fix): equirect drives
  // renderable IBL passes, so it stays uncompressed rgba16float.
  const payload: EquirectAsset = {
    kind: 'equirect',
    width: dec.width,
    height: dec.height,
    format: 'rgba16float',
    data: f16Bytes,
    colorSpace: 'linear',
  };
  return singleAssetResult({
    guid: sub.guid,
    kind: 'equirect',
    payload,
    refs: [],
    artifacts: {
      body: {
        mediaType: 'application/x-forgeax-rgba16f',
        assetCodec: { name: 'rgba16float' },
        bytes: f16Bytes,
      },
    },
  });
}

function ldrCookFailure(
  ctx: ImportContext,
  error: { readonly code: string; readonly mode?: string },
): ImportResult {
  const encodeFailed = 'mode' in error && error.mode !== undefined;
  const tooLarge = encodeFailed && error.code === 'ktx2-encode-source-too-large';
  return {
    ok: false,
    error: imageConversionFailure(
      ctx,
      encodeFailed ? 'encode' : 'decode',
      encodeFailed ? (tooLarge ? 'ktx2-source-too-large' : 'ktx2-encode-refused') : 'ldr',
      encodeFailed
        ? 'the requested compression mode to accept the decoded image'
        : 'valid PNG or JPEG bytes to decode into RGBA pixels',
      encodeFailed ? `codec:${error.code},mode:${error.mode}` : `image:${error.code}`,
      encodeFailed
        ? tooLarge
          ? 'reduce source dimensions or set compressionMode to none'
          : 'repair the source image or compression settings and retry the import'
        : 'repair the source image bytes and retry the import',
      encodeFailed ? 'compressionMode' : undefined,
    ),
  };
}

async function importImage(ctx: ImportContext, encode?: ImageBasisEncoder): Promise<ImportResult> {
  const lower = ctx.source.toLowerCase();
  if (lower.endsWith('.texture.json')) return importTextureSource(ctx);
  if (lower.endsWith('.cube')) return importCubeSource(ctx);
  const requiredKind = requiredImageOutputKind(ctx.source);
  if (requiredKind === undefined) {
    throw new Error(
      `imageImporter: unsupported source extension for "${ctx.source}" (expected .png / .jpg / .jpeg / .hdr / .ktx2 / .basis)`,
    );
  }
  const sub = requireImageOutput(ctx, requiredKind);
  if (sub instanceof ImportError) return { ok: false, error: sub };

  const read = await ctx.readSource();
  if (!read.ok) {
    return {
      ok: false,
      error: ImportError.readFailed(
        `readable source file at "${ctx.source}"`,
        ctx.source,
        read.error instanceof Error ? read.error.message : String(read.error),
      ),
    };
  }
  if (lower.endsWith('.basis')) return importBasisSource(ctx, sub, read.value);
  if (lower.endsWith('.ktx2')) return importKtx2Source(ctx, sub, read.value);
  const mime = mimeFromSource(ctx.source);
  if (mime === undefined && lower.endsWith('.hdr')) return importHdrSource(ctx, sub, read.value);
  if (mime === undefined) {
    throw new Error(
      `imageImporter: unsupported source extension for "${ctx.source}" (expected .png / .jpg / .jpeg / .hdr / .ktx2 / .basis)`,
    );
  }

  const cooked = await cookLdrImage(
    read.value,
    mime,
    ctx.importSettings,
    ctx.importSettings.mipmap === 'auto' || ctx.importSettings.mipmap === true,
    encode,
  );
  if (!cooked.ok) return ldrCookFailure(ctx, cooked.error);
  const { texture, encoded } = cooked.value;
  return singleAssetResult({
    guid: sub.guid,
    kind: 'texture',
    payload: texture,
    refs: [],
    artifacts: {
      body: {
        mediaType: encoded === null ? 'application/x-forgeax-rgba8' : 'image/ktx2',
        assetCodec:
          encoded === null
            ? { name: 'rgba8', version: '1' }
            : { name: 'basis', container: 'ktx2', profile: encoded.mode },
        bytes: texture.data,
      },
    },
  });
}

/**
 * Embedded KTX2 (glTF KHR_texture_basisu) follows the standalone `.ktx2`
 * source path: validate the container and keep it compressed. The caller's
 * `colorSpace` (derived from the material slot) must agree with the DFD
 * transfer function, the same Meta-vs-DFD rule standalone sources obey.
 * Resize / re-encode settings do not apply to already-compressed bytes.
 */
async function decodeEmbeddedKtx2(
  bytes: Uint8Array,
  importSettings: Readonly<Record<string, unknown>>,
): ReturnType<ImportContext['decodeImage']> {
  const colorSpace = importSettings.colorSpace;
  const inspection = await inspectKtx2Source(
    { source: 'embedded.ktx2' },
    bytes,
    colorSpace === 'srgb' || colorSpace === 'linear' ? colorSpace : undefined,
  );
  if (inspection instanceof ImportError) {
    const diagnostic =
      'diagnostics' in inspection.detail ? inspection.detail.diagnostics[0] : undefined;
    return {
      ok: false,
      error: imageError({
        code: 'image-decode-failed',
        reason: `${diagnostic?.code ?? inspection.code}: expected ${inspection.expected}; actual ${inspection.actual ?? 'unknown'}`,
      }),
    };
  }
  const assetCodec = ktx2AssetCodec(inspection);
  return {
    ok: true,
    value: {
      texture: ktx2TexturePayload(inspection, bytes),
      bytes,
      mediaType: 'image/ktx2',
      ...(assetCodec === undefined ? {} : { assetCodec }),
    },
  };
}

/** Bind the image producer to the generic importer runner's decode seam. */
function imageDecoder(encode?: ImageBasisEncoder): ImportContext['decodeImage'] {
  return async (bytes, mimeType, importSettings) => {
    if (mimeType === 'image/ktx2') return decodeEmbeddedKtx2(bytes, importSettings);
    const cooked = await cookLdrImage(
      bytes,
      mimeType,
      importSettings,
      importSettings.mipmap === true,
      encode,
    );
    if (!cooked.ok) {
      if ('mode' in cooked.error) {
        throw new Error(
          `embedded texture compression failed (${cooked.error.code} / ${cooked.error.mode}): ${cooked.error.reason}`,
        );
      }
      return { ok: false as const, error: cooked.error };
    }
    const { texture, encoded } = cooked.value;
    return {
      ok: true as const,
      value: {
        texture,
        bytes: texture.data,
        mediaType: encoded === null ? mimeType : 'image/ktx2',
        assetCodec:
          encoded === null
            ? { name: 'rgba8', version: '1' }
            : { name: 'basis', profile: encoded.mode },
      },
    };
  };
}
export const decodeImageForImport = imageDecoder();

/**
 * The image {@link Importer}. Register it into an `ImporterRegistry` so the
 * import runner dispatches `meta.importer === 'image'` sidecars here and can
 * offer the same producer's decoder to importers with embedded images.
 */
export const imageImporter: Importer = {
  key: 'image',
  import: (ctx) => importImage(ctx),
  capabilities: { sourceFormats, decodeImage: decodeImageForImport },
};

export { cubeLutBytes, parseCubeLut } from './lut/cube-parser.js';
export { importCubeSource, produceCubeTexture } from './lut/cube-producer.js';

/** Isolate producer encoding without changing default serial image semantics. */
export function createImageImporter(options: {
  readonly encode: ImageBasisEncoder;
  readonly maxInFlight: number;
}): Importer {
  if (
    !Number.isSafeInteger(options.maxInFlight) ||
    options.maxInFlight < 1 ||
    options.maxInFlight > 4
  )
    throw new RangeError('Image importer concurrency must be in 1..4');
  return {
    key: 'image',
    import: (ctx) => importImage(ctx, options.encode),
    capabilities: {
      sourceFormats,
      decodeImage: imageDecoder(options.encode),
      ...(options.maxInFlight > 1 ? { parallelPreparation: true as const } : {}),
    },
  };
}
