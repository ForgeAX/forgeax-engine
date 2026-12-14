import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  selectTranscodeTarget,
  type TranscodeCaps,
  transcodeTexturePacked,
} from '@forgeax/engine-codec';
import { basisEncode } from '@forgeax/engine-codec/encode';
import {
  deriveTextureLayout,
  ok,
  type TextureAsset,
  textureFormatBlock,
} from '@forgeax/engine-types';
import { beforeAll, describe, expect, it } from 'vitest';
import { createShaderModule, rhi } from '../../../../scripts/test/webgpu-test-harness';
import type {
  BasisEncoderModule,
  BasisModuleFactory,
} from '../../../codec/src/wasm/basis-types.js';
import { textureContribution } from '../../../image/src/runtime/asset-decoders';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { readbackTexture } from './ktx2-gpu-readback.fixture';
import type { RhiDevice, Texture } from './test-rhi-types.fixture';

function uploadTextureToGpu(device: RhiDevice, asset: TextureAsset) {
  const layout = deriveTextureLayout(asset);
  if (!layout.ok) return layout;
  const block = textureFormatBlock(asset.format);
  const mipLevelCount = asset.mips.kind === 'packed' ? asset.mips.levelCount : 1;
  const physicalW = Math.ceil(asset.shape.extent.width / block.blockWidth) * block.blockWidth;
  const physicalH = Math.ceil(asset.shape.extent.height / block.blockHeight) * block.blockHeight;
  const created = device.createTexture({
    size: { width: physicalW, height: physicalH, depthOrArrayLayers: 1 },
    mipLevelCount,
    format: asset.format as GPUTextureFormat,
    usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
  });
  if (!created.ok) return created;
  for (const level of layout.value.levels) {
    const levelW = Math.ceil(level.width / block.blockWidth) * block.blockWidth;
    const levelH = Math.ceil(level.height / block.blockHeight) * block.blockHeight;
    const slice = asset.data.subarray(level.byteOffset, level.byteOffset + level.byteLength);
    const written = device.queue.writeTexture(
      { texture: created.value, mipLevel: level.level, origin: { x: 0, y: 0, z: 0 } },
      slice,
      { offset: 0, bytesPerRow: level.bytesPerRow, rowsPerImage: level.rowsPerImage },
      { width: levelW, height: levelH, depthOrArrayLayers: 1 },
    );
    if (!written.ok) {
      device.destroyTexture(created.value);
      return written;
    }
  }
  return ok(created.value);
}

const ENCODER_GLUE = new URL('../../../codec/pkg/encode/basis_encoder.mjs', import.meta.url);
const ENCODER_WASM = new URL('../../../codec/pkg/encode/basis_encoder.wasm', import.meta.url);
const GPU_EVIDENCE_PATH = fileURLToPath(
  new URL('../../../../artifacts/format-tier1/ktx2-basis-gpu-evidence.json', import.meta.url),
);
const pkgBuilt = existsSync(fileURLToPath(ENCODER_GLUE)) && existsSync(fileURLToPath(ENCODER_WASM));
const FEATURE_ID = 'feat-20260812-format-classification-tier1';
const SOURCE_CODE_SHA = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const AUTHORED_LDR_REFERENCE = Uint8Array.from(
  Array.from({ length: 4 * 4 }, () => [64, 128, 192, 255]).flat(),
);
// A two-channel (normal XY) source: BC5 / EAC RG11 / RG8 sample (X, Y, 0, 1).
const AUTHORED_RG_REFERENCE = Uint8Array.from(
  Array.from({ length: 4 * 4 }, () => [64, 192, 0, 255]).flat(),
);
const AUTHORED_HDR_REFERENCE = new Uint8Array(4 * 4 * 8);
for (let pixel = 0; pixel < 4 * 4; pixel += 1) {
  const view = new DataView(AUTHORED_HDR_REFERENCE.buffer, pixel * 8, 8);
  view.setUint16(0, 0, true);
  view.setUint16(2, 0, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0x3c00, true);
}

const capabilityArms = [
  [{ bc: false, etc2: false, astc: false }, 'rgba'],
  [{ bc: false, etc2: false, astc: true }, 'astc'],
  [{ bc: true, etc2: false, astc: false }, 'bc'],
  [{ bc: false, etc2: true, astc: false }, 'etc'],
  [{ bc: true, etc2: true, astc: true }, 'all'],
] as const;

type InputProfile = {
  readonly id: string;
  readonly container: 'ktx2' | 'basis';
  readonly model: 'etc1s' | 'uastc-ldr' | 'uastc-hdr';
  readonly colorSpace: 'srgb' | 'linear';
  readonly channels: 'rgba' | 'rg';
  readonly bytes: Uint8Array;
  readonly reference: Uint8Array;
  readonly referenceSource: string;
};

type GpuCell = {
  readonly source: string;
  readonly guid: string;
  readonly arm: string;
  readonly selected: string;
  readonly selection: 'selected' | 'fallback';
  readonly colorSpace: string;
  readonly status: 'pass' | 'unsupported' | 'error';
  readonly error?: { readonly code: string; readonly expected: string; readonly hint: string };
  readonly readbackBytes?: number;
  readonly normalized: {
    readonly status: 'pass' | 'unsupported' | 'error';
    readonly maxAbsError: number | null;
    readonly threshold: number;
    readonly verdict: 'pass' | 'unsupported' | 'error';
    readonly error?: { readonly code: string; readonly expected: string; readonly hint: string };
  };
  readonly reference: {
    readonly source: string;
    readonly sha256: string;
    readonly byteLength: number;
  };
};

let inputs: readonly InputProfile[] = [];

beforeAll(async () => {
  if (!pkgBuilt) return;
  mkdirSync(dirname(GPU_EVIDENCE_PATH), { recursive: true });
  const encode = async (
    mode: 'etc1s' | 'uastc-ldr' | 'uastc-hdr',
    channels: 'rgba' | 'rg' = 'rgba',
  ): Promise<Uint8Array> => {
    const result = await basisEncode(
      mode === 'uastc-hdr'
        ? AUTHORED_HDR_REFERENCE
        : channels === 'rg'
          ? AUTHORED_RG_REFERENCE
          : AUTHORED_LDR_REFERENCE,
      {
        mode,
        width: 4,
        height: 4,
        srgb: mode !== 'uastc-hdr' && channels === 'rgba',
        perceptual: mode !== 'uastc-hdr' && channels === 'rgba',
        uastcSupercompression: mode === 'uastc-ldr',
        mipGen: false,
        channels,
      },
    );
    if (!result.ok) throw new Error(result.error.code);
    return result.value;
  };
  const encoderFactory = (
    (await import(/* @vite-ignore */ ENCODER_GLUE.href)) as {
      default: BasisModuleFactory<BasisEncoderModule>;
    }
  ).default;
  const encoderModule = await encoderFactory({ locateFile: () => ENCODER_WASM.href });
  encoderModule.initializeBasis();
  const encoder = new encoderModule.BasisEncoder();
  let rawBasis: Uint8Array;
  try {
    encoder.setSliceSourceImage(0, AUTHORED_LDR_REFERENCE, 4, 4, 0);
    encoder.setCreateKTX2File(false);
    encoder.setFormatMode(encoderModule.basis_tex_format.cUASTC_LDR_4x4.value);
    encoder.setPerceptual(false);
    encoder.setMipGen(false);
    const output = new Uint8Array(1 << 20);
    const length = encoder.encode(output);
    if (length <= 0) throw new Error('raw Basis encode failed');
    rawBasis = output.slice(0, length);
  } finally {
    encoder.delete();
  }
  inputs = [
    {
      id: 'ktx2-etc1s',
      container: 'ktx2',
      model: 'etc1s',
      colorSpace: 'srgb',
      channels: 'rgba',
      bytes: await encode('etc1s'),
      reference: AUTHORED_LDR_REFERENCE,
      referenceSource: 'format-tier1-authored-4x4-rgba8-pattern-v1',
    },
    {
      id: 'ktx2-uastc-ldr',
      container: 'ktx2',
      model: 'uastc-ldr',
      colorSpace: 'srgb',
      channels: 'rgba',
      bytes: await encode('uastc-ldr'),
      reference: AUTHORED_LDR_REFERENCE,
      referenceSource: 'format-tier1-authored-4x4-rgba8-pattern-v1',
    },
    {
      id: 'ktx2-uastc-hdr',
      container: 'ktx2',
      model: 'uastc-hdr',
      colorSpace: 'linear',
      channels: 'rgba',
      bytes: await encode('uastc-hdr'),
      reference: AUTHORED_HDR_REFERENCE,
      referenceSource: 'format-tier1-authored-4x4-rgba16-pattern-v1',
    },
    {
      id: 'ktx2-uastc-rg',
      container: 'ktx2',
      model: 'uastc-ldr',
      colorSpace: 'linear',
      channels: 'rg',
      bytes: await encode('uastc-ldr', 'rg'),
      reference: AUTHORED_RG_REFERENCE,
      referenceSource: 'b20-bk-e1-authored-4x4-rg-normal-v1',
    },
    {
      id: 'basis-uastc-ldr',
      container: 'basis',
      model: 'uastc-ldr',
      colorSpace: 'srgb',
      channels: 'rgba',
      bytes: rawBasis,
      reference: AUTHORED_LDR_REFERENCE,
      referenceSource: 'format-tier1-authored-4x4-rgba8-pattern-v1',
    },
  ];
});

function guidFor(inputIndex: number, armIndex: number): string {
  return `40000000-0000-4000-8000-${String(inputIndex * 5 + armIndex + 1).padStart(12, '0')}`;
}

function referenceFor(input: InputProfile): GpuCell['reference'] {
  return {
    source: input.referenceSource,
    sha256: createHash('sha256').update(input.reference).digest('hex'),
    byteLength: input.reference.byteLength,
  };
}

function normalizedComparison(
  input: InputProfile,
  actual: Uint8Array | undefined,
  _format: string,
): GpuCell['normalized'] {
  const threshold = 0.05;
  if (actual === undefined) {
    return {
      status: 'unsupported',
      maxAbsError: null,
      threshold,
      verdict: 'unsupported',
      error: structuredError(
        'normalized-readback-unavailable',
        'the selected or fallback cell provides normalized RGBA8 GPU readback',
        'preserve the cell as unsupported when the device cannot sample the selected texture format',
      ),
    };
  }
  if (actual.byteLength !== input.reference.byteLength) {
    return {
      status: 'error',
      maxAbsError: null,
      threshold,
      verdict: 'error',
      error: structuredError(
        'normalized-reference-size-mismatch',
        'normalized image and source reference have the same byte length',
        `normalized=${actual.byteLength},reference=${input.reference.byteLength}`,
      ),
    };
  }
  let maxAbsError = 0;
  let observed = '';
  if (input.model === 'uastc-hdr') {
    const actualView = new DataView(actual.buffer, actual.byteOffset, actual.byteLength);
    const referenceView = new DataView(
      input.reference.buffer,
      input.reference.byteOffset,
      input.reference.byteLength,
    );
    observed = `; actualFirst=${[0, 2, 4, 6].map((offset) => halfToNumber(actualView.getUint16(offset, true))).join(',')}`;
    // UASTC HDR transcodes through RGB-only BC6H semantics; alpha is not preserved.
    for (let pixelOffset = 0; pixelOffset < actual.byteLength; pixelOffset += 8) {
      for (const channelOffset of [0, 2, 4]) {
        const offset = pixelOffset + channelOffset;
        maxAbsError = Math.max(
          maxAbsError,
          Math.abs(
            halfToNumber(actualView.getUint16(offset, true)) -
              halfToNumber(referenceView.getUint16(offset, true)),
          ),
        );
      }
    }
  } else {
    for (let index = 0; index < actual.byteLength; index += 1) {
      maxAbsError = Math.max(
        maxAbsError,
        Math.abs((actual[index] ?? 0) - (input.reference[index] ?? 0)) / 255,
      );
    }
  }
  const status = maxAbsError <= threshold ? 'pass' : 'error';
  return {
    status,
    maxAbsError,
    threshold,
    verdict: status,
    ...(status === 'error'
      ? {
          error: structuredError(
            'normalized-image-max-error',
            `normalized image maxAbsError <= ${threshold}`,
            `observed maxAbsError=${maxAbsError}${observed}`,
          ),
        }
      : {}),
  };
}

function halfToNumber(bits: number): number {
  const sign = (bits & 0x8000) === 0 ? 1 : -1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x03ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 0x1f) return fraction === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

function structuredError(code: string, expected: string, hint: string) {
  return { code, expected, hint };
}

function requiredCompressionFeature(format: string): GPUFeatureName | undefined {
  if (format.startsWith('bc')) return 'texture-compression-bc';
  if (format.startsWith('etc2') || format.startsWith('eac')) return 'texture-compression-etc2';
  if (format.startsWith('astc')) return 'texture-compression-astc';
  return undefined;
}

async function textureFor(
  input: InputProfile,
  caps: TranscodeCaps,
): Promise<
  | { readonly ok: true; readonly texture: TextureAsset; readonly selected: GPUTextureFormat }
  | {
      readonly ok: false;
      readonly error: { readonly code: string; readonly expected: string; readonly hint: string };
    }
> {
  const selected = selectTranscodeTarget(
    { model: input.model, srgb: input.colorSpace === 'srgb', channels: input.channels },
    caps,
  );
  const decoded = await textureContribution.decoder.decode({
    envelope: {
      guid: input.id,
      kind: 'texture',
      payload: { kind: 'texture', colorSpace: input.colorSpace } as TextureAsset,
      refs: [],
      artifacts: {
        body: {
          path: `image.${input.container}`,
          mediaType: `image/${input.container}`,
          contentEncoding: 'identity',
          byteLength: input.bytes.byteLength,
          integrity: {
            algorithm: 'sha256',
            digest: `sha256:${createHash('sha256').update(input.bytes).digest('hex')}`,
          },
          assetCodec: { name: 'basis', container: input.container, profile: input.model },
        },
      },
    },
    artifacts: { read: async () => ok(input.bytes) },
    signal: new AbortController().signal,
  });
  return decoded.ok ? { ok: true, selected, texture: decoded.value } : decoded;
}

describe.skipIf(!pkgBuilt)('KTX2/Basis real GPU texture consumer matrix', () => {
  it('executes every real input and capability arm through GPU residency and readback', async () => {
    const adapter = await rhi.requestAdapter();
    if (!adapter.ok) {
      await writeFile(
        GPU_EVIDENCE_PATH,
        `${JSON.stringify({ schemaVersion: 'format-tier1-ktx2-gpu/1', featureId: FEATURE_ID, sourceCodeSha: SOURCE_CODE_SHA, status: 'blocked', rows: [], reason: structuredError(adapter.error.code, adapter.error.expected, adapter.error.hint) }, null, 2)}\n`,
        'utf8',
      );
      // biome-ignore lint/suspicious/noConsole: the real-device refusal is the matrix evidence
      console.log(
        JSON.stringify({
          status: 'blocked',
          reason: structuredError(adapter.error.code, adapter.error.expected, adapter.error.hint),
        }),
      );
      return;
    }
    const supportedCompressionFeatures = [
      'texture-compression-bc',
      'texture-compression-etc2',
      'texture-compression-astc',
    ].filter((feature): feature is GPUFeatureName =>
      adapter.value.features.has(feature as GPUFeatureName),
    );
    const deviceResult = await adapter.value.requestDevice({
      requiredFeatures: supportedCompressionFeatures,
    });
    if (!deviceResult.ok) {
      await writeFile(
        GPU_EVIDENCE_PATH,
        `${JSON.stringify({ schemaVersion: 'format-tier1-ktx2-gpu/1', featureId: FEATURE_ID, sourceCodeSha: SOURCE_CODE_SHA, status: 'blocked', rows: [], reason: structuredError(deviceResult.error.code, deviceResult.error.expected, deviceResult.error.hint) }, null, 2)}\n`,
        'utf8',
      );
      // biome-ignore lint/suspicious/noConsole: the real-device refusal is the matrix evidence
      console.log(
        JSON.stringify({
          status: 'blocked',
          reason: structuredError(
            deviceResult.error.code,
            deviceResult.error.expected,
            deviceResult.error.hint,
          ),
        }),
      );
      return;
    }
    const device = deviceResult.value;
    const rows: GpuCell[] = [];
    const ownedTextures: Texture[] = [];
    for (const [inputIndex, input] of inputs.entries()) {
      for (const [armIndex, [caps, arm]] of capabilityArms.entries()) {
        const guid = guidFor(inputIndex, armIndex);
        const selected = selectTranscodeTarget(
          { model: input.model, srgb: input.colorSpace === 'srgb', channels: input.channels },
          caps,
        );
        const selection = /^(rgba|rg8|r8)/.test(selected) ? 'fallback' : 'selected';
        const reference = referenceFor(input);
        const result = await textureFor(input, caps);
        if (!result.ok) {
          rows.push({
            source: input.id,
            guid,
            arm,
            selected,
            selection,
            colorSpace: input.colorSpace,
            status: 'error',
            error: result.error,
            normalized: normalizedComparison(input, undefined, selected),
            reference,
          });
          continue;
        }
        let derived: TextureAsset = result.texture;
        if (result.texture.encoding === 'ktx2' || result.texture.encoding === 'basis') {
          const packed = await transcodeTexturePacked({
            encoding: result.texture.encoding,
            data: result.texture.data,
            target: selected,
          });
          if (!packed.ok) {
            rows.push({
              source: input.id,
              guid,
              arm,
              selected,
              selection,
              colorSpace: input.colorSpace,
              status: 'error',
              error: structuredError(
                'transcode-failed',
                'encoded KTX2/Basis source transcodes to selected target format',
                JSON.stringify(packed.error),
              ),
              normalized: normalizedComparison(input, undefined, selected),
              reference,
            });
            continue;
          }
          derived = {
            kind: 'texture',
            data: packed.value.data,
            shape: {
              viewDimension: '2d',
              extent: { width: packed.value.width, height: packed.value.height },
            },
            format: packed.value.format,
            colorSpace: result.texture.colorSpace,
            mips:
              packed.value.levels.length > 1
                ? { kind: 'packed', levelCount: packed.value.levels.length }
                : { kind: 'none' },
          };
        }
        expect(derived.format).toBe(result.selected);
        const requiredFeature = requiredCompressionFeature(result.selected);
        if (requiredFeature !== undefined && !device.features.has(requiredFeature)) {
          const error = structuredError(
            'gpu-texture-format-feature-unavailable',
            `the physical GPU device exposes ${requiredFeature}`,
            `the ${arm} capability arm remains transcode-proven but cannot be sampled on this device`,
          );
          rows.push({
            source: input.id,
            guid,
            arm,
            selected,
            selection,
            colorSpace: input.colorSpace,
            status: 'unsupported',
            error,
            normalized: normalizedComparison(input, undefined, selected),
            reference,
          });
          continue;
        }
        const uploaded = uploadTextureToGpu(device, derived);
        if (!uploaded.ok) {
          const uploadErr = uploaded.error as {
            readonly code: string;
            readonly expected?: string;
            readonly hint?: string;
          };
          rows.push({
            source: input.id,
            guid,
            arm,
            selected,
            selection,
            colorSpace: input.colorSpace,
            status: 'unsupported',
            error: structuredError(
              uploadErr.code,
              uploadErr.expected ?? 'valid GPU texture layout and format',
              uploadErr.hint ?? uploadErr.code,
            ),
            normalized: normalizedComparison(input, undefined, selected),
            reference,
          });
          continue;
        }
        const gpuTexture = { handle: uploaded.value };
        ownedTextures.push(uploaded.value);
        try {
          const readback = await readbackTexture(device, derived, gpuTexture, createShaderModule);
          const readbackBytes = readback.some((value) => value !== 0) ? readback.length : 0;
          const normalized = normalizedComparison(input, readback, result.texture.format);
          const status =
            readbackBytes > 0 && normalized.status === 'pass'
              ? 'pass'
              : normalized.status === 'unsupported'
                ? 'unsupported'
                : 'error';
          rows.push({
            source: input.id,
            guid,
            arm,
            selected,
            selection,
            colorSpace: input.colorSpace,
            status,
            readbackBytes,
            normalized,
            reference,
            ...(readbackBytes > 0 && normalized.status === 'pass'
              ? {}
              : {
                  error: structuredError(
                    readbackBytes === 0
                      ? 'readback-empty'
                      : (normalized.error?.code ?? 'normalized-image-not-proven'),
                    readbackBytes === 0
                      ? 'GPU texture readback contains uploaded source data'
                      : 'source/reference normalized image maxAbsError is within AC-06 threshold',
                    readbackBytes === 0
                      ? 'inspect the texture upload and copy path'
                      : (normalized.error?.hint ?? 'inspect the normalized image comparison'),
                  ),
                }),
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          rows.push({
            source: input.id,
            guid,
            arm,
            selected,
            selection,
            colorSpace: input.colorSpace,
            status: 'unsupported',
            error: structuredError(
              'gpu-texture-consumer-refused',
              'the actual device accepts the selected texture format and copy path',
              detail,
            ),
            normalized: normalizedComparison(input, undefined, selected),
            reference,
          });
        }
      }
    }
    for (const tex of ownedTextures) device.destroyTexture(tex);
    await writeFile(
      GPU_EVIDENCE_PATH,
      `${JSON.stringify({ schemaVersion: 'format-tier1-ktx2-gpu/1', featureId: FEATURE_ID, generatedAt: new Date().toISOString(), sourceCodeSha: SOURCE_CODE_SHA, status: 'complete', rows }, null, 2)}\n`,
      'utf8',
    );
    // biome-ignore lint/suspicious/noConsole: the 25-cell matrix is the GPU evidence
    console.log(JSON.stringify({ status: 'complete', rows }));
    expect(rows).toHaveLength(25);
    expect(rows.filter((row) => row.status === 'error')).toEqual([]);
    expect(
      rows
        .filter((row) => row.status === 'unsupported')
        .every((row) => row.error?.code === 'gpu-texture-format-feature-unavailable'),
    ).toBe(true);
    expect(
      rows.every(
        (row) =>
          row.source.length > 0 &&
          row.guid.length > 0 &&
          row.selected.length > 0 &&
          row.colorSpace.length > 0,
      ),
    ).toBe(true);
    expect(rows.every((row) => ['pass', 'unsupported', 'error'].includes(row.status))).toBe(true);
    expect(rows.every((row) => row.normalized?.status !== undefined)).toBe(true);
    expect(
      rows
        .filter((row) => row.normalized?.status !== 'pass')
        .every((row) => row.error?.code !== undefined && row.normalized?.error?.hint !== undefined),
    ).toBe(true);
  });
});
