import {
  initBasisTranscoder,
  inspectKtx2Native,
  ktx2Bc5SourceMismatch,
  ktx2ColorSpace,
  ktx2IsNative,
  ktx2NativeTexture,
  parseKtx2,
  transcodeBasis,
  transcodeKtx2,
} from '@forgeax/engine-codec';
import {
  type ArtifactDescriptor,
  type AssetDecoderContribution,
  type AssetDecoderInput,
  type AssetDecoderResult,
  AssetError,
  type AssetKind,
  type AssetLoadError,
  type EquirectAsset,
  err,
  freezeJson,
  type ImageColorSpace,
  ok,
  type Result,
  type TextureAsset,
  type TextureMipPolicy,
  type TextureShape,
  validateTextureLayout,
} from '@forgeax/engine-types';
import { parseTextureMipPolicy, parseTextureShape } from '../texture/parse-layout';

const BASIS_MAGIC = [0x73, 0x42] as const;
const KTX2_MAGIC = [
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
] as const;

export type BasisModule = Awaited<ReturnType<typeof initBasisTranscoder>>;
type EncodedFile =
  | InstanceType<BasisModule['KTX2File']>
  | InstanceType<NonNullable<BasisModule['BasisFile']>>;
type Ktx2Source = Extract<ReturnType<typeof parseKtx2>, { ok: true }>['value'];
type AssetCodec = NonNullable<ArtifactDescriptor['assetCodec']>;
type EncodedContainer = NonNullable<AssetCodec['container']>;
export type BasisProfile = 'etc1s' | 'uastc-ldr' | 'uastc-hdr';

export function colorSpaceToFormat(colorSpace: ImageColorSpace): GPUTextureFormat {
  return colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm';
}

export function packedMips(levelCount: number): TextureMipPolicy {
  return levelCount > 1 ? { kind: 'packed', levelCount } : { kind: 'none' };
}

export function make2dTextureAsset(input: {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly data: Uint8Array;
  readonly colorSpace: ImageColorSpace;
  readonly mips: TextureMipPolicy;
  readonly encoding?: TextureAsset['encoding'];
}): TextureAsset {
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: input.width, height: input.height } },
    format: input.format,
    data: input.data,
    colorSpace: input.colorSpace,
    mips: input.mips,
    ...(input.encoding === undefined ? {} : { encoding: input.encoding }),
  };
}

export function encodedFileProfile(
  module: BasisModule,
  file: EncodedFile,
  allowHdr = true,
): BasisProfile | undefined {
  const actual = file.getBasisTexFormat();
  if (actual === module.basis_tex_format.cETC1S.value) return 'etc1s';
  if (actual === module.basis_tex_format.cUASTC_LDR_4x4.value) return 'uastc-ldr';
  return allowHdr && actual === module.basis_tex_format.cUASTC_HDR_4x4.value
    ? 'uastc-hdr'
    : undefined;
}

function invalid(guid: string, expected: string, reason: string) {
  return err<AssetLoadError>({
    code: 'asset-package-invalid',
    expected,
    hint: 'recook the image asset and publish its complete device-neutral payload',
    detail: { guid, reason },
  });
}

function packMips(mips: readonly { readonly data: Uint8Array }[]): Uint8Array {
  const data = new Uint8Array(mips.reduce((total, mip) => total + mip.data.byteLength, 0));
  let offset = 0;
  for (const mip of mips) {
    data.set(mip.data, offset);
    offset += mip.data.byteLength;
  }
  return data;
}

function imageBytes(value: unknown): Uint8Array | Uint8ClampedArray | undefined {
  if (value instanceof Uint8Array || value instanceof Uint8ClampedArray) return value;
  if (!Array.isArray(value)) return undefined;
  if (!value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) return undefined;
  return Uint8Array.from(value);
}

function validateEncodedKtx2(
  value: TextureAsset,
  shape: Extract<TextureShape, { viewDimension: '2d' }>,
  mips: TextureMipPolicy,
): string | undefined {
  const parsed = parseKtx2(value.data);
  if (!parsed.ok) return parsed.error.expected;
  const { header, dfd } = parsed.value;
  const levels = mips.kind === 'packed' ? mips.levelCount : 1;
  if (value.format === 'bc5-rg-unorm') {
    return ktx2Bc5SourceMismatch(value.data, {
      width: shape.extent.width,
      height: shape.extent.height,
      levelCount: levels,
    });
  }
  if (
    header.pixelWidth !== shape.extent.width ||
    header.pixelHeight !== shape.extent.height ||
    header.pixelDepth > 1 ||
    header.layerCount > 1 ||
    header.faceCount !== 1 ||
    Math.max(1, header.levelCount) !== levels ||
    ktx2ColorSpace(parsed.value) !== value.colorSpace ||
    ![163, 166, 167].includes(dfd?.colorModel ?? 0) ||
    (dfd?.colorModel === 167) !== (value.format === 'rgba16float')
  ) {
    return 'encoded KTX2 shape, complete mip count, transfer function and HDR model match its source metadata';
  }
  return undefined;
}

function validateEncodedTextureSource(
  value: TextureAsset,
  shape: TextureShape,
  mips: TextureMipPolicy,
): string | undefined {
  if (value.encoding !== 'basis' && value.encoding !== 'ktx2')
    return 'Basis or KTX2 source encoding';
  if (shape.viewDimension !== '2d' || mips.kind === 'generate')
    return 'encoded 2D images with an authored mip chain';
  const ktx2Special =
    (value.format === 'rgba16float' || value.format === 'bc5-rg-unorm') &&
    value.colorSpace === 'linear' &&
    value.encoding === 'ktx2';
  if (value.format !== colorSpaceToFormat(value.colorSpace) && !ktx2Special)
    return 'RGBA8 LDR, linear KTX2 RGBA16 HDR or linear KTX2 BC5 source texels';
  const magic = value.encoding === 'basis' ? BASIS_MAGIC : KTX2_MAGIC;
  const minBytes = value.encoding === 'basis' ? 77 : 80;
  if (value.data.length < minBytes || magic.some((byte, i) => value.data[i] !== byte))
    return 'a complete encoded source with the declared container signature';
  return value.encoding === 'ktx2' ? validateEncodedKtx2(value, shape, mips) : undefined;
}

/** Validates runtime source structure without copying pixels or initializing a codec. */
export function prepareRuntimeTexture(value: TextureAsset): Result<TextureAsset, AssetError> {
  const fail = (expected: string) =>
    err(
      new AssetError({
        code: 'asset-invalid-value',
        expected,
        hint: 'supply a complete native texture or replace its complete Basis/KTX2 source',
      }),
    );
  if (
    value === null ||
    typeof value !== 'object' ||
    value.kind !== 'texture' ||
    !(value.data instanceof Uint8Array) ||
    (value.colorSpace !== 'linear' && value.colorSpace !== 'srgb')
  )
    return fail('a TextureAsset with Uint8Array data and an explicit color space');
  const shape = parseTextureShape(value.shape);
  const mips = parseTextureMipPolicy(value.mips);
  if (shape === undefined || mips === undefined || typeof value.format !== 'string')
    return fail('a complete texture shape, format and mip policy');
  if (value.encoding !== undefined) {
    const encodedError = validateEncodedTextureSource(value, shape, mips);
    if (encodedError !== undefined) return fail(encodedError);
  }
  const layout = validateTextureLayout({
    shape,
    format: value.format,
    mips,
    ...(value.encoding === undefined ? { actualByteLength: value.data.byteLength } : {}),
  });
  if (!layout.ok) return fail(layout.error.expected);
  // Parsing created these records. Publish precisely the validated descriptor
  // alongside the source pixels for the lifetime of this accepted texture.
  return ok({ ...value, shape: freezeJson(shape), mips: Object.freeze(mips) });
}

/** The image owner shares complete equirect admission across decode and runtime edits. */
export function prepareRuntimeEquirect(value: EquirectAsset): Result<EquirectAsset, AssetError> {
  const valid =
    value !== null &&
    typeof value === 'object' &&
    value.kind === 'equirect' &&
    Number.isSafeInteger(value.width) &&
    value.width > 0 &&
    Number.isSafeInteger(value.height) &&
    value.height > 0 &&
    typeof value.format === 'string' &&
    (value.data instanceof Uint8Array || value.data instanceof Uint8ClampedArray) &&
    (value.colorSpace === 'srgb' || value.colorSpace === 'linear') &&
    validateTextureLayout({
      shape: { viewDimension: '2d', extent: { width: value.width, height: value.height } },
      format: value.format,
      mips: { kind: 'none' },
      actualByteLength: value.data.byteLength,
    }).ok;
  return valid
    ? ok(value)
    : err(
        new AssetError({
          code: 'asset-invalid-value',
          expected: 'complete equirect dimensions, format, color space and matching pixel bytes',
          hint: 'replace the equirect with a complete image surface',
        }),
      );
}

async function readImageSurface<P extends TextureAsset | EquirectAsset>(
  input: AssetDecoderInput<P>,
  kind: P['kind'],
  expected: string,
): Promise<AssetDecoderResult<P>> {
  const { envelope, artifacts } = input;
  const payload = envelope.payload as unknown;
  if (
    payload === null ||
    typeof payload !== 'object' ||
    (payload as { kind?: unknown }).kind !== kind
  ) {
    return invalid(envelope.guid, expected, `${kind} owner validation failed`);
  }
  const body = envelope.artifacts.body ?? envelope.artifacts.atlas;
  if (body !== undefined) {
    const read = await artifacts.read(body);
    if (!read.ok) return err(read.error);
    return readArtifactSurface(envelope.guid, expected, kind, payload, body, read.value);
  }
  const data = imageBytes((payload as { data?: unknown }).data);
  return readDecodedSurface(envelope.guid, expected, kind, {
    ...payload,
    ...(data === undefined ? {} : { data }),
  });
}

function encodedContainer(body: ArtifactDescriptor): EncodedContainer | undefined {
  const codec = body.assetCodec?.name === 'basis' ? body.assetCodec : undefined;
  if (codec?.container !== undefined) return codec.container;
  if (body.mediaType === 'image/ktx2') return 'ktx2';
  return body.mediaType === 'image/basis' ? 'basis' : undefined;
}

function hdrProfileRejected(
  profile: string | undefined,
  container: EncodedContainer,
  colorSpace: ImageColorSpace,
): boolean {
  return profile === 'uastc-hdr' && (container !== 'ktx2' || colorSpace !== 'linear');
}

function declaredProfileRejected(
  codec: AssetCodec | undefined,
  container: EncodedContainer,
  colorSpace: ImageColorSpace,
): boolean {
  const profile = codec?.profile;
  return (
    (container !== 'basis' && container !== 'ktx2') ||
    (codec !== undefined &&
      profile !== 'etc1s' &&
      profile !== 'uastc' &&
      profile !== 'uastc-ldr' &&
      profile !== 'uastc-hdr') ||
    hdrProfileRejected(profile, container, colorSpace)
  );
}

function codecDecodeFailure(
  guid: string,
  kind: string,
  container: EncodedContainer,
  profile: string | undefined,
  cause: { code: string; expected: string; hint: string; detail?: unknown },
) {
  return err<AssetLoadError>({
    code: 'asset-decode-failed',
    expected: cause.expected,
    hint: cause.hint,
    detail: {
      guid,
      kind,
      cause: {
        ...cause,
        detail: {
          container,
          profile,
          ...(typeof cause.detail === 'object' && cause.detail !== null ? cause.detail : {}),
        },
      },
    },
  });
}

function encodedFileShapeSupported(file: EncodedFile): boolean {
  return 'getWidth' in file
    ? file.isValid() && file.getFaces() === 1 && file.getLayers() <= 1
    : file.getNumImages() === 1;
}

function encodedTextureLayout(file: EncodedFile) {
  return 'getWidth' in file
    ? { width: file.getWidth(), height: file.getHeight(), levelCount: file.getLevels() }
    : {
        width: file.getImageWidth(0, 0),
        height: file.getImageHeight(0, 0),
        levelCount: file.getNumLevels(0),
      };
}

// Source admission validates the container but retains its single immutable
// encoded byte source. Device capabilities belong to Renderer derivation.
async function readNativeKtx2Surface<P extends TextureAsset | EquirectAsset>(
  guid: string,
  expected: string,
  kind: P['kind'],
  payload: object,
  bytes: Uint8Array,
  parsed: Ktx2Source,
): Promise<AssetDecoderResult<P>> {
  const native = inspectKtx2Native(parsed);
  if (!native.ok) return codecDecodeFailure(guid, kind, 'ktx2', undefined, native.error);
  if (kind !== 'texture') return invalid(guid, expected, 'ktx2-native-equirect-unsupported');
  const { format, width, height, levelCount } = native.value;
  if (format === 'bc5-rg-unorm') {
    return readDecodedSurface(guid, expected, kind, {
      ...payload,
      ...make2dTextureAsset({
        width,
        height,
        format,
        colorSpace: 'linear',
        data: bytes,
        mips: packedMips(levelCount),
        encoding: 'ktx2',
      }),
    });
  }
  const unwrapped = await ktx2NativeTexture(parsed);
  if (!unwrapped.ok) return codecDecodeFailure(guid, kind, 'ktx2', undefined, unwrapped.error);
  const { encoding: _encoding, ...surface } = payload as Partial<TextureAsset>;
  return readDecodedSurface(guid, expected, kind, {
    ...surface,
    ...make2dTextureAsset({
      width,
      height,
      format,
      colorSpace: 'linear',
      data: packMips(unwrapped.value.mips),
      mips: packedMips(levelCount),
    }),
  });
}

async function decodeEncodedSurface<P extends TextureAsset | EquirectAsset>(
  guid: string,
  expected: string,
  kind: P['kind'],
  payload: object,
  bytes: Uint8Array,
  container: 'ktx2' | 'basis',
  colorSpace: 'srgb' | 'linear',
  profile: string | undefined,
  parsed: Awaited<ReturnType<typeof parseKtx2>> | undefined,
): Promise<AssetDecoderResult<P>> {
  const module = await initBasisTranscoder();
  const file =
    container === 'ktx2'
      ? new module.KTX2File(bytes)
      : module.BasisFile === undefined
        ? undefined
        : new module.BasisFile(bytes);
  if (file === undefined) return invalid(guid, expected, 'basis-file-unavailable');
  try {
    if (!encodedFileShapeSupported(file))
      return invalid(guid, expected, 'basis-image-shape-unsupported');
    const actualProfile = encodedFileProfile(module, file);
    if (actualProfile === undefined || hdrProfileRejected(actualProfile, container, colorSpace))
      return invalid(guid, expected, 'basis-profile-unsupported');
    if (profile !== undefined && actualProfile !== (profile === 'uastc' ? 'uastc-ldr' : profile))
      return invalid(guid, expected, 'basis-profile-mismatch');
    const target = actualProfile === 'uastc-hdr' ? 'rgba16float' : colorSpaceToFormat(colorSpace);
    // Equirect drives renderable IBL products and intentionally uses decoded
    // pixels. Ordinary sampled textures keep the compressed source.
    if (kind === 'equirect') {
      const transcoded = await (parsed === undefined || !parsed.ok
        ? transcodeBasis(bytes, target)
        : transcodeKtx2(parsed.value, target));
      if (!transcoded.ok)
        return codecDecodeFailure(guid, kind, container, profile, transcoded.error);
      const mip = transcoded.value.mips[0];
      if (mip === undefined) return invalid(guid, expected, 'codec:base-mip-missing');
      return readDecodedSurface(guid, expected, kind, {
        ...payload,
        width: mip.width,
        height: mip.height,
        format: target,
        data: mip.data,
      });
    }
    const { width, height, levelCount } = encodedTextureLayout(file);
    return readDecodedSurface(guid, expected, kind, {
      ...payload,
      ...make2dTextureAsset({
        width,
        height,
        format: target,
        colorSpace,
        data: bytes,
        mips: { kind: 'packed', levelCount },
        encoding: container,
      }),
    });
  } finally {
    file.close();
    file.delete();
  }
}

async function readArtifactSurface<P extends TextureAsset | EquirectAsset>(
  guid: string,
  expected: string,
  kind: P['kind'],
  payload: object,
  body: ArtifactDescriptor,
  bytes: Uint8Array,
): Promise<AssetDecoderResult<P>> {
  const container = encodedContainer(body);
  if (container === undefined)
    return readDecodedSurface(guid, expected, kind, { ...payload, data: bytes });
  const colorSpace = (payload as Partial<TextureAsset>).colorSpace;
  if (colorSpace !== 'srgb' && colorSpace !== 'linear')
    return invalid(guid, expected, `${kind} color space is invalid`);
  const codec = body.assetCodec?.name === 'basis' ? body.assetCodec : undefined;
  if (declaredProfileRejected(codec, container, colorSpace))
    return invalid(guid, expected, 'basis-profile-unsupported');
  const profile = codec?.profile;
  const parsed = container === 'ktx2' ? await parseKtx2(bytes) : undefined;
  if (parsed !== undefined && !parsed.ok)
    return codecDecodeFailure(guid, kind, container, profile, parsed.error);
  if (parsed?.ok && codec === undefined && ktx2IsNative(parsed.value))
    return readNativeKtx2Surface(guid, expected, kind, payload, bytes, parsed.value);
  if (parsed !== undefined && ktx2ColorSpace(parsed.value) !== colorSpace)
    return invalid(guid, expected, 'ktx2-color-space-mismatch');
  try {
    return await decodeEncodedSurface(
      guid,
      expected,
      kind,
      payload,
      bytes,
      container,
      colorSpace,
      profile,
      parsed,
    );
  } catch (cause) {
    return invalid(
      guid,
      expected,
      cause instanceof Error ? cause.message : 'basis-inspection-failed',
    );
  }
}

function readDecodedSurface<P extends TextureAsset | EquirectAsset>(
  guid: string,
  expected: string,
  kind: P['kind'],
  candidate: unknown,
): ReturnType<typeof ok<P>> | ReturnType<typeof err<AssetLoadError>> {
  const prepared =
    kind === 'texture'
      ? prepareRuntimeTexture(candidate as TextureAsset)
      : prepareRuntimeEquirect(candidate as EquirectAsset);
  return prepared.ok
    ? ok(prepared.value as P)
    : invalid(guid, expected, 'image owner validation failed');
}

export const textureContribution: AssetDecoderContribution<TextureAsset, 'texture'> = {
  kind: { kind: 'texture' } as AssetKind<TextureAsset, 'texture'>,
  consumer: 'Image/Render DeviceScope',
  decoder: {
    decode: (input) =>
      readImageSurface(
        input,
        'texture',
        'a texture payload with dimensions, format, color space, and bytes',
      ),
  },
};

export const equirectContribution: AssetDecoderContribution<EquirectAsset, 'equirect'> = {
  kind: { kind: 'equirect' } as AssetKind<EquirectAsset, 'equirect'>,
  consumer: 'Image/Render DeviceScope',
  decoder: {
    prepare: prepareRuntimeEquirect,
    decode: (input) =>
      readImageSurface(
        input,
        'equirect',
        'an equirect payload with dimensions, format, color space, and bytes',
      ),
  },
};
