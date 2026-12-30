import {
  CMD_GENERATE_MIPS,
  FrameRecorder,
  type KernelAssetApi,
  type KernelSceneSource,
  KernelStandardRecoveryStore,
  type KernelStandardTextureInput,
  kernelErr,
  ok,
  resolveTextureUploadConfig,
  TEXTURE_FORMAT_BC7_RGBA_UNORM,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '@forgeax/engine-shader/kernel-frame';
import type { AssetHandle, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import type { TextureId } from '../../handles.js';
import {
  applyStandardTextureRegionUpdate,
  buildKernelTextureUploadMeta,
  type KernelTextureUploadMeta,
  PendingMipGenQueue,
} from '../../pipeline/standard-renderer-textures.js';
import { KernelAssetBridgeCore, type KernelAssetBridgeRegistryLike } from '../asset-bridge-core.js';
import {
  buildTextureRegionUpdatesFromRanges,
  extractTrackedTextureLayoutMeta,
} from '../texture-ranges.js';

function makeArrayTexture(
  width: number,
  height: number,
  layers: number,
  format: GPUTextureFormat = 'rgba8unorm',
  mips: TextureAsset['mips'] = { kind: 'none' },
): TextureAsset {
  const bytesPerPixel = 4;
  const data = new Uint8Array(width * height * layers * bytesPerPixel);
  return {
    kind: 'texture',
    shape: { viewDimension: '2d-array', extent: { width, height, layers } },
    format,
    colorSpace: format.endsWith('-srgb') ? 'srgb' : 'linear',
    mips,
    data,
  };
}

describe('Texture incremental region updates (E4)', () => {
  it('decodes single-layer, contiguous multi-layer, and sub-rect writeRange spans without copying full textures', () => {
    const tex = makeArrayTexture(256, 256, 25);
    const meta = extractTrackedTextureLayoutMeta(tex);
    expect(meta).toBeDefined();
    if (!meta) throw new Error('missing texture meta');

    const layerStride = 256 * 256 * 4;
    tex.data.fill(0x5a, 12 * layerStride, 13 * layerStride);
    const single = buildTextureRegionUpdatesFromRanges(
      tex,
      {
        stableKind: 'texture',
        handle: 1 as never,
        revision: 2,
        removed: false,
        fields: [],
        ranges: [
          {
            path: ['data'],
            byteOffset: 12 * layerStride,
            byteLength: layerStride,
            rowBytes: 256 * 4,
            byteStride: 256 * 4,
          },
        ],
      },
      meta,
    );
    expect(single).toHaveLength(1);
    expect(single?.[0]?.origin).toEqual([0, 0, 12]);
    expect(single?.[0]?.size).toEqual([256, 256, 1]);
    expect(single?.[0]?.data.byteLength).toBe(layerStride);
    expect(single?.[0]?.data.buffer).toBe(tex.data.buffer);
    expect(single?.[0]?.data[0]).toBe(0x5a);

    // Coalesce separate contiguous layers 4 and 5 into one depth=2 region upload.
    const coalesced = buildTextureRegionUpdatesFromRanges(
      tex,
      {
        stableKind: 'texture',
        handle: 1 as never,
        revision: 3,
        removed: false,
        fields: [],
        ranges: [
          {
            path: ['data'],
            byteOffset: 5 * layerStride,
            byteLength: layerStride,
            rowBytes: 256 * 4,
            byteStride: 256 * 4,
          },
          {
            path: ['data'],
            byteOffset: 4 * layerStride,
            byteLength: layerStride,
            rowBytes: 256 * 4,
            byteStride: 256 * 4,
          },
        ],
      },
      meta,
    );
    expect(coalesced).toHaveLength(1);
    expect(coalesced?.[0]?.origin).toEqual([0, 0, 4]);
    expect(coalesced?.[0]?.size).toEqual([256, 256, 2]);
    expect(coalesced?.[0]?.data.byteLength).toBe(layerStride * 2);

    // Sub-rect (x=16, y=32, w=64, h=48, z=3).
    const rowBytes = 64 * 4;
    const subOffset = 3 * layerStride + 32 * 256 * 4 + 16 * 4;
    const subSpan = (48 - 1) * (256 * 4) + rowBytes;
    const sub = buildTextureRegionUpdatesFromRanges(
      tex,
      {
        stableKind: 'texture',
        handle: 1 as never,
        revision: 4,
        removed: false,
        fields: [],
        ranges: [
          {
            path: ['data'],
            byteOffset: subOffset,
            byteLength: subSpan,
            rowBytes,
            byteStride: 256 * 4,
          },
        ],
      },
      meta,
    );
    expect(sub).toHaveLength(1);
    expect(sub?.[0]?.origin).toEqual([16, 32, 3]);
    expect(sub?.[0]?.size).toEqual([64, 48, 1]);
    expect(sub?.[0]?.bytesPerRow).toBe(256 * 4);
    expect(sub?.[0]?.data.byteLength).toBe(subSpan);
  });

  it('splits cross-layer ranges merged by AssetRecords.changed() cleanly at exact layer boundaries', () => {
    const tex = makeArrayTexture(256, 256, 25);
    const meta = extractTrackedTextureLayoutMeta(tex);
    if (!meta) throw new Error('missing texture meta');

    const bytesPerRow = 256 * 4;
    const layerStride = 256 * bytesPerRow;
    tex.data.fill(0x41, 4 * layerStride, 5 * layerStride);
    tex.data.fill(0x52, 5 * layerStride, 6 * layerStride);

    // Case 1: Adjacent full layers 4 & 5 merged into ONE contiguous byte range (blockRows=512 > rowsPerImage=256).
    const mergedFull = buildTextureRegionUpdatesFromRanges(
      tex,
      {
        stableKind: 'texture',
        handle: 10 as never,
        revision: 2,
        removed: false,
        fields: [],
        ranges: [
          {
            path: ['data'],
            byteOffset: 4 * layerStride,
            byteLength: 2 * layerStride,
            rowBytes: bytesPerRow,
            byteStride: bytesPerRow,
          },
        ],
      },
      meta,
    );
    expect(mergedFull).toHaveLength(1);
    expect(mergedFull?.[0]?.origin).toEqual([0, 0, 4]);
    expect(mergedFull?.[0]?.size).toEqual([256, 256, 2]);
    expect(mergedFull?.[0]?.data.byteLength).toBe(2 * layerStride);
    expect(mergedFull?.[0]?.data[0]).toBe(0x41);
    expect(mergedFull?.[0]?.data[layerStride]).toBe(0x52);

    // Case 2: Bottom sub-rect of layer 4 (y=240..256) + top sub-rect of layer 5 (y=0..32)
    // with the same x=16, width=64 merged into ONE cross-layer range by AssetRecords.changed().
    const subRowBytes = 64 * 4;
    const startRow = 4 * 256 + 240;
    const totalRows = 16 + 32;
    const colByte = 16 * 4;
    const mergedPartial = buildTextureRegionUpdatesFromRanges(
      tex,
      {
        stableKind: 'texture',
        handle: 10 as never,
        revision: 3,
        removed: false,
        fields: [],
        ranges: [
          {
            path: ['data'],
            byteOffset: startRow * bytesPerRow + colByte,
            byteLength: (totalRows - 1) * bytesPerRow + subRowBytes,
            rowBytes: subRowBytes,
            byteStride: bytesPerRow,
          },
        ],
      },
      meta,
    );
    expect(mergedPartial).toHaveLength(2);
    expect(mergedPartial?.[0]?.origin).toEqual([16, 240, 4]);
    expect(mergedPartial?.[0]?.size).toEqual([64, 16, 1]);
    expect(mergedPartial?.[0]?.data[0]).toBe(0x41);
    expect(mergedPartial?.[1]?.origin).toEqual([16, 0, 5]);
    expect(mergedPartial?.[1]?.size).toEqual([64, 32, 1]);
    expect(mergedPartial?.[1]?.data[0]).toBe(0x52);

    // Case 3: Full layer 4 + top half of layer 5 merged into ONE range splits into full L4 + partial L5.
    const mixed = buildTextureRegionUpdatesFromRanges(
      tex,
      {
        stableKind: 'texture',
        handle: 10 as never,
        revision: 4,
        removed: false,
        fields: [],
        ranges: [
          {
            path: ['data'],
            byteOffset: 4 * layerStride,
            byteLength: (256 + 128 - 1) * bytesPerRow + bytesPerRow,
            rowBytes: bytesPerRow,
            byteStride: bytesPerRow,
          },
        ],
      },
      meta,
    );
    expect(mixed).toHaveLength(2);
    expect(mixed?.[0]?.origin).toEqual([0, 0, 4]);
    expect(mixed?.[0]?.size).toEqual([256, 256, 1]);
    expect(mixed?.[1]?.origin).toEqual([0, 0, 5]);
    expect(mixed?.[1]?.size).toEqual([256, 128, 1]);

    // Case 4: Cube texture with omitted extent.layers defaults to 6 layers.
    const cubeTex = {
      kind: 'texture',
      shape: { viewDimension: 'cube', extent: { width: 4, height: 4 } },
      format: 'rgba8unorm',
      colorSpace: 'linear',
      mips: { kind: 'none' },
      data: new Uint8Array(4 * 4 * 6 * 4),
    } as unknown as TextureAsset;
    const cubeMeta = extractTrackedTextureLayoutMeta(cubeTex);
    expect(cubeMeta?.layers).toBe(6);
    expect(cubeMeta?.isCube).toBe(true);
  });

  it('swizzles only dirty bytes for bgra8unorm and falls back cleanly on field or layout changes', () => {
    const bgra = makeArrayTexture(8, 8, 4, 'bgra8unorm');
    const meta = extractTrackedTextureLayoutMeta(bgra);
    if (!meta) throw new Error('missing bgra meta');

    const layerStride = 8 * 8 * 4;
    bgra.data[2 * layerStride] = 10; // B
    bgra.data[2 * layerStride + 1] = 20; // G
    bgra.data[2 * layerStride + 2] = 30; // R
    bgra.data[2 * layerStride + 3] = 255; // A

    const regions = buildTextureRegionUpdatesFromRanges(
      bgra,
      {
        stableKind: 'texture',
        handle: 2 as never,
        revision: 2,
        removed: false,
        fields: [],
        ranges: [
          {
            path: ['data'],
            byteOffset: 2 * layerStride,
            byteLength: layerStride,
            rowBytes: 8 * 4,
            byteStride: 8 * 4,
          },
        ],
      },
      meta,
    );
    expect(regions).toHaveLength(1);
    expect(Array.from(regions?.[0]?.data.subarray(0, 4) ?? [])).toEqual([30, 20, 10, 255]);

    expect(
      buildTextureRegionUpdatesFromRanges(
        bgra,
        {
          stableKind: 'texture',
          handle: 2 as never,
          revision: 3,
          removed: false,
          fields: ['data'],
          ranges: [],
        },
        meta,
      ),
    ).toBeUndefined();
    const resized = makeArrayTexture(16, 8, 4, 'bgra8unorm');
    expect(
      buildTextureRegionUpdatesFromRanges(
        resized,
        {
          stableKind: 'texture',
          handle: 2 as never,
          revision: 4,
          removed: false,
          fields: [],
          ranges: [
            {
              path: ['data'],
              byteOffset: 0,
              byteLength: layerStride,
              rowBytes: 8 * 4,
              byteStride: 8 * 4,
            },
          ],
        },
        meta,
      ),
    ).toBeUndefined();

    // Changing alphaCoverageThreshold on generate mips invalidates in-place reuse.
    const alphaCovA = makeArrayTexture(8, 8, 2, 'rgba8unorm', {
      kind: 'generate',
      alphaCoverageThreshold: 0.5,
    });
    const alphaCovMeta = extractTrackedTextureLayoutMeta(alphaCovA);
    if (!alphaCovMeta) throw new Error('missing alphaCov meta');
    const alphaCovB = makeArrayTexture(8, 8, 2, 'rgba8unorm', {
      kind: 'generate',
      alphaCoverageThreshold: 0.75,
    });
    expect(
      buildTextureRegionUpdatesFromRanges(
        alphaCovB,
        {
          stableKind: 'texture',
          handle: 3 as never,
          revision: 2,
          removed: false,
          fields: [],
          ranges: [
            {
              path: ['data'],
              byteOffset: 0,
              byteLength: layerStride,
              rowBytes: 8 * 4,
              byteStride: 8 * 4,
            },
          ],
        },
        alphaCovMeta,
      ),
    ).toBeUndefined();
  });

  it('preserves numeric TextureFormatCode through textureUploadMeta and lossless device recovery', () => {
    // 1. Numeric TextureFormatCode values must round-trip exact block layouts (never fall back to rgba8unorm).
    const rgba16fInput: KernelStandardTextureInput = {
      key: 'hdr-array',
      width: 4,
      height: 4,
      arrayLayerCount: 3,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      generateMips: true,
      data: new Uint8Array(4 * 4 * 3 * 8),
    };
    const rgba16fMeta = buildKernelTextureUploadMeta(
      rgba16fInput,
      resolveTextureUploadConfig(rgba16fInput),
    );
    expect(rgba16fMeta.format).toBe(TEXTURE_FORMAT_RGBA16_FLOAT);
    expect(rgba16fMeta.gpuFormat).toBe('rgba16float');
    expect(rgba16fMeta.bytesPerBlock).toBe(8);
    expect(rgba16fMeta.bytesPerRow).toBe(32);
    expect(rgba16fMeta.rowsPerImage).toBe(4);

    const r8Input: KernelStandardTextureInput = {
      key: 'mask',
      width: 8,
      height: 4,
      format: TEXTURE_FORMAT_R8_UNORM,
      data: new Uint8Array(32),
    };
    const r8Meta = buildKernelTextureUploadMeta(r8Input, resolveTextureUploadConfig(r8Input));
    expect(r8Meta.format).toBe(TEXTURE_FORMAT_R8_UNORM);
    expect(r8Meta.bytesPerBlock).toBe(1);
    expect(r8Meta.bytesPerRow).toBe(8);

    const bc7Input: KernelStandardTextureInput = {
      key: 'bc7',
      width: 16,
      height: 8,
      format: TEXTURE_FORMAT_BC7_RGBA_UNORM,
      data: new Uint8Array(4 * 2 * 16),
    };
    const bc7Meta = buildKernelTextureUploadMeta(bc7Input, resolveTextureUploadConfig(bc7Input));
    expect(bc7Meta.format).toBe(TEXTURE_FORMAT_BC7_RGBA_UNORM);
    expect(bc7Meta.blockWidth).toBe(4);
    expect(bc7Meta.blockHeight).toBe(4);
    expect(bc7Meta.bytesPerBlock).toBe(16);
    expect(bc7Meta.bytesPerRow).toBe(64);
    expect(bc7Meta.rowsPerImage).toBe(2);

    const srgbInput: KernelStandardTextureInput = {
      key: 'srgb-num',
      width: 4,
      height: 4,
      format: TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
      data: new Uint8Array(64),
    };
    const srgbMeta = buildKernelTextureUploadMeta(srgbInput, resolveTextureUploadConfig(srgbInput));
    expect(srgbMeta.format).toBe(TEXTURE_FORMAT_RGBA8_UNORM_SRGB);
    expect(srgbMeta.gpuFormat).toBe('rgba8unorm-srgb');

    // 2. End-to-end recovery round-trip with numeric TEXTURE_FORMAT_RGBA16_FLOAT (8 Bpp).
    const recovery = new KernelStandardRecoveryStore(true);
    const initial = new Uint8Array(4 * 4 * 3 * 8);
    recovery.saveTexture({ ...rgba16fInput, data: initial });
    // Mutating caller input must not corrupt retained recovery bytes.
    initial.fill(0xff);
    expect((recovery.textures.get('hdr-array')?.data as Uint8Array)[0]).toBe(0);

    const textures = new Map([['hdr-array', 11 as TextureId]]);
    const uploadMeta = new Map<string, KernelTextureUploadMeta>([['hdr-array', rgba16fMeta]]);
    const mipQueue = new PendingMipGenQueue();
    const assets = {
      writeTextureRegion: vi.fn(() => ok(undefined)),
    } as unknown as KernelAssetApi;
    const vsm = { invalidateTexture: vi.fn() };

    const patchLayer1 = new Uint8Array(4 * 4 * 8).fill(0x77);
    const res = applyStandardTextureRegionUpdate(
      assets,
      textures,
      uploadMeta,
      recovery,
      mipQueue,
      vsm,
      'hdr-array',
      {
        data: patchLayer1,
        offset: 0,
        bytesPerRow: 32,
        rowsPerImage: 4,
        origin: [0, 0, 1],
        size: [4, 4, 1],
      },
    );
    expect(res.ok && res.value).toBe(true);
    expect(vsm.invalidateTexture).toHaveBeenCalledWith('hdr-array');
    expect(mipQueue.snapshot()).toEqual([{ texId: 11, baseLayer: 1, layerCount: 1 }]);

    const replayed: KernelStandardTextureInput[] = [];
    recovery.replay(
      {
        registerCustomShader: () => ok(undefined),
        ensureSampler: () => ok(undefined),
        ensureTexture: (input) => {
          replayed.push({
            ...input,
            data: input.data instanceof Uint8Array ? input.data.slice() : input.data,
          });
          return ok(undefined);
        },
        ensureMesh: () => ok(undefined),
        ensureMaterialWithParams: () => ok(undefined),
        setUiOverlayRgba: () => ok(true),
        setDebugLines: () => ok(undefined),
      },
      new Map(),
      false,
    );
    expect(replayed).toHaveLength(1);
    expect(replayed[0]?.format).toBe(TEXTURE_FORMAT_RGBA16_FLOAT);
    const restoredBytes = replayed[0]?.data as Uint8Array;
    // Layer 0 (0..127) untouched, layer 1 (128..255) patched at 8 Bpp stride, layer 2 (256..383) untouched.
    expect(restoredBytes[0]).toBe(0);
    expect(restoredBytes[127]).toBe(0);
    expect(restoredBytes[128]).toBe(0x77);
    expect(restoredBytes[255]).toBe(0x77);
    expect(restoredBytes[256]).toBe(0);
  });

  it('deduplicates and coalesces pending mipgen requests and encodes 2-word/4-word FrameRecorder commands', () => {
    const queue = new PendingMipGenQueue();
    const tFull = 7 as TextureId;
    const tSlices = 9 as TextureId;
    const tSubsumed = 11 as TextureId;
    const tPromote = 13 as TextureId;

    // Repeated full mipgen requests deduplicate to a single full command.
    queue.enqueueFull(tFull);
    queue.enqueueFull(tFull);
    queue.enqueueSlices(tFull, 2, 1, 8); // subsumed by full

    // Duplicate + adjacent/overlapping slice writes merge; disjoint slice stays separate.
    queue.enqueueSlices(tSlices, 3, 1, 16);
    queue.enqueueSlices(tSlices, 3, 1, 16); // duplicate
    queue.enqueueSlices(tSlices, 4, 1, 16); // adjacent -> [3, 2]
    queue.enqueueSlices(tSlices, 2, 2, 16); // overlaps -> [2, 3]
    queue.enqueueSlices(tSlices, 10, 1, 16); // disjoint -> [10, 1]

    // Partial followed by full upgrades cleanly to one full command.
    queue.enqueueSlices(tSubsumed, 1, 1, 4);
    queue.enqueueFull(tSubsumed);

    // Covering all layers [0..2) collapses to a single full command.
    queue.enqueueSlices(tPromote, 1, 1, 2);
    queue.enqueueSlices(tPromote, 0, 1, 2);

    const rec = new FrameRecorder();
    queue.flush(rec);
    expect(queue.size).toBe(0);

    const words = Array.from(rec.commandSlice);
    expect(words).toEqual([
      (2 << 16) | CMD_GENERATE_MIPS,
      7,
      (4 << 16) | CMD_GENERATE_MIPS,
      9,
      2,
      3,
      (4 << 16) | CMD_GENERATE_MIPS,
      9,
      10,
      1,
      (2 << 16) | CMD_GENERATE_MIPS,
      11,
      (2 << 16) | CMD_GENERATE_MIPS,
      13,
    ]);

    // Unified queue also deduplicates alpha-coverage full/slice jobs and cleanly removes targeted ids.
    const tAlphaCov = 17 as TextureId;
    const alphaCfg = {
      width: 16,
      height: 16,
      arrayLayerCount: 4,
      mipLevelCount: 5,
      format: TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
    };
    queue.enqueueUploadSlices(tAlphaCov, alphaCfg, 0.5, false, true, 1, 1);
    queue.enqueueUploadSlices(tAlphaCov, alphaCfg, 0.5, false, true, 1, 1); // duplicate
    queue.enqueueUploadSlices(tAlphaCov, alphaCfg, 0.5, false, true, 2, 1); // adjacent -> [1, 2]
    expect(queue.snapshot()).toEqual([
      { texId: tAlphaCov, baseLayer: 1, layerCount: 2, alphaCoverage: true },
    ]);
    // Full alpha-coverage upload supersedes earlier partial slices.
    queue.enqueueUpload(tAlphaCov, alphaCfg, 0.5, false, true);
    queue.enqueueUpload(tAlphaCov, alphaCfg, 0.5, false, true);
    expect(queue.snapshot()).toEqual([{ texId: tAlphaCov, alphaCoverage: true }]);
    // Flushing without GPU shader cache falls back cleanly to plain generateMips.
    const alphaRec = new FrameRecorder();
    queue.flush(alphaRec);
    expect(Array.from(alphaRec.commandSlice)).toEqual([(2 << 16) | CMD_GENERATE_MIPS, 17]);

    // delete() / remove() removes only the targeted texture.
    queue.enqueueFull(tFull);
    queue.enqueueSlices(tSlices, 1, 1, 4);
    queue.remove(tFull);
    expect(queue.snapshot()).toEqual([{ texId: tSlices, baseLayer: 1, layerCount: 1 }]);
  });

  it('clears trackedTextureMeta on failed update, kind change, or reallocation while preserving bind invalidation', () => {
    const texHandle = 5 as unknown as AssetHandle;
    let currentAsset: unknown = makeArrayTexture(8, 8, 4);
    let currentRev = 1;
    let queuedChanges: {
      stableKind: string;
      handle: AssetHandle;
      revision: number;
      removed: boolean;
      fields: string[];
      ranges: {
        path: string[];
        byteOffset: number;
        byteLength: number;
        rowBytes: number;
        byteStride: number;
      }[];
    }[] = [];

    const reg: KernelAssetBridgeRegistryLike = {
      revision: () => ok(currentRev),
      snapshot: () =>
        ok({
          read<T>() {
            return ok(currentAsset as T);
          },
          dispose() {},
        }),
      observe: () =>
        ok({
          read: () =>
            ok({
              changes: queuedChanges,
              accept: () => {
                queuedChanges = [];
              },
            }),
          dispose() {},
        }),
    };

    let allowRegionUpdate = true;
    let allowEnsureTexture = true;
    const ensureTexture = vi.fn(() =>
      allowEnsureTexture
        ? ok(1 as TextureId)
        : kernelErr('kernel-invalid-state', 'test', 'ok', 'forced ensureTexture failure'),
    );
    const updateTextureRegion = vi.fn(() =>
      allowRegionUpdate
        ? ok(true)
        : kernelErr('kernel-invalid-state', 'test', 'ok', 'forced updateTextureRegion failure'),
    );
    const removeTexture = vi.fn(() => true);
    const source = {
      ensureTexture,
      updateTextureRegion,
      removeTexture,
      ensureMaterial: vi.fn(() => ok(undefined)),
      removeMaterial: vi.fn(),
    } as unknown as KernelSceneSource;

    const bridge = new KernelAssetBridgeCore(source, {} as never, {} as never);
    try {
      // 1. Initial upload records trackedTextureMeta.
      expect(bridge.ensureCoreTexture(reg, texHandle)).toBe(5);
      expect(bridge.getTrackedTextureMeta(5)?.width).toBe(8);

      // 2. Forced updateTextureRegion failure + forced ensureTexture failure must clear trackedTextureMeta.
      const layerBytes = 8 * 8 * 4;
      allowRegionUpdate = false;
      allowEnsureTexture = false;
      currentRev = 2;
      queuedChanges.push({
        stableKind: 'texture',
        handle: texHandle,
        revision: currentRev,
        removed: false,
        fields: [],
        ranges: [
          {
            path: ['data'],
            byteOffset: layerBytes,
            byteLength: layerBytes,
            rowBytes: 8 * 4,
            byteStride: 8 * 4,
          },
        ],
      });
      expect(bridge.ensureCoreTexture(reg, texHandle)).toBeUndefined();
      expect(updateTextureRegion).toHaveBeenCalledTimes(1);
      expect(removeTexture).toHaveBeenCalledTimes(1);
      expect(bridge.getTrackedTextureMeta(5)).toBeUndefined();

      // 3. Re-upload succeeds with new dimensions -> fresh trackedTextureMeta is recorded.
      allowRegionUpdate = true;
      allowEnsureTexture = true;
      currentAsset = makeArrayTexture(16, 8, 4);
      currentRev = 3;
      expect(bridge.ensureCoreTexture(reg, texHandle)).toBe(5);
      expect(bridge.getTrackedTextureMeta(5)?.width).toBe(16);

      // 4. Asset kind change (texture -> unknown/non-texture) clears trackedTextureMeta.
      currentAsset = { kind: 'other' };
      currentRev = 4;
      expect(bridge.ensureCoreTexture(reg, texHandle)).toBeUndefined();
      expect(bridge.getTrackedTextureMeta(5)).toBeUndefined();
    } finally {
      bridge.clear();
      vi.restoreAllMocks();
    }
  });
});
