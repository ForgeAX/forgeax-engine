// DynamicGi HWRT scratch texture/buffer atlases and fallback dummy GPU resource lifecycle.

import { SP_OCT_MIP_TILE } from '../../kernel/features-wgsl/dynamic-gi.js';
import type { KernelAssetApi } from '../kernel-interfaces.js';
import {
  type BufferId,
  type KernelError,
  ok,
  type Result,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_R32_UINT,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
  type TextureId,
} from '../kernel-primitives.js';
import {
  computeReflTraceExtent,
  type DynamicGiReflectionDownsampleFactor,
} from './dynamic-gi-reflection-passes.js';
import { DYNAMIC_GI_HZB_PYRAMID_MIPS } from './dynamic-gi-uniforms.js';

const SCRATCH_STORAGE_USAGE = 0x04 | 0x08; // TEXTURE_BINDING | STORAGE_BINDING
const STORAGE_BUF_USAGE = 0x80 | 0x08 | 0x04; // STORAGE | COPY_DST | COPY_SRC
const INDIRECT_BUF_USAGE = 0x100 | STORAGE_BUF_USAGE;

const HZB_PYRAMID_MIPS = DYNAMIC_GI_HZB_PYRAMID_MIPS;
const SP_MAX_ADAPTIVE_SLOTS_PER_TILE = 16;
const SP_SH3_TEXELS_PER_PROBE = 7;
const SP_IRR_OCT_RES = 8;

export const SP_CORE_BUF_KEYS = [
  'spCtrl',
  'spIndirectArgs',
  'spProbeHdr0',
  'spProbeHdr1',
  'spProbeSpeed',
  'spAdaptiveMark',
  'spAdaptiveHeader',
  'spAdaptiveIndices',
  'spAdaptiveTile',
  'spRayMeta',
  'spTraceRad',
] as const;
export const SP_HWRT_BUF_KEYS = ['spHwrtRays'] as const;
export const SP_GI_BUF_KEYS = [...SP_CORE_BUF_KEYS, ...SP_HWRT_BUF_KEYS] as const;
export const SP_REFL_BUF_KEYS = ['reflCtrl', 'reflIndirectArgs', 'reflHwrtRays'] as const;
export const SP_BUF_KEYS = [...SP_GI_BUF_KEYS, ...SP_REFL_BUF_KEYS] as const;
export type SpBufferKey = (typeof SP_BUF_KEYS)[number];

export interface ProbeScratchAtlas {
  hzbW: number;
  hzbH: number;
  shortAoW: number;
  shortAoH: number;
  gridW: number;
  gridH: number;
  atlasH: number;
  octRes: number;
  irrFormat: number;
  maxAdaptive: number;
  maxHwrtRays: number;
  reflHzbW: number;
  reflHzbH: number;
  reflGridW: number;
  reflGridH: number;
  reflRaw: TextureId | 0;
  reflRay: TextureId | 0;
  hzb: TextureId | 0;
  shortAoRaw: TextureId | 0;
  spOct: TextureId | 0;
  spOctFilt: TextureId | 0;
  spHitDist: TextureId | 0;
  spIrr: TextureId | 0;
  spOctMip: TextureId | 0;
  bufs: Record<SpBufferKey, BufferId | 0>;
}

export function emptySpBufs(): Record<SpBufferKey, BufferId | 0> {
  return Object.fromEntries(SP_BUF_KEYS.map((k) => [k, 0])) as Record<SpBufferKey, BufferId | 0>;
}

export function createEmptyProbeScratchAtlas(): ProbeScratchAtlas {
  return {
    hzbW: 0,
    hzbH: 0,
    shortAoW: 0,
    shortAoH: 0,
    gridW: 0,
    gridH: 0,
    atlasH: 0,
    octRes: 0,
    irrFormat: -1,
    maxAdaptive: 0,
    maxHwrtRays: 0,
    reflHzbW: 0,
    reflHzbH: 0,
    reflGridW: 0,
    reflGridH: 0,
    reflRaw: 0,
    reflRay: 0,
    hzb: 0,
    shortAoRaw: 0,
    spOct: 0,
    spOctFilt: 0,
    spHitDist: 0,
    spIrr: 0,
    spOctMip: 0,
    bufs: emptySpBufs(),
  };
}

export function destroyReflHwrtBuffers(assets: KernelAssetApi, a: ProbeScratchAtlas): void {
  for (const k of SP_REFL_BUF_KEYS) {
    if (a.bufs[k] !== 0) {
      assets.destroyBuffer(a.bufs[k] as BufferId);
      a.bufs[k] = 0;
    }
  }
  if (a.reflRaw !== 0) {
    assets.destroyTexture(a.reflRaw);
    a.reflRaw = 0;
  }
  if (a.reflRay !== 0) {
    assets.destroyTexture(a.reflRay);
    a.reflRay = 0;
  }
  a.reflHzbW = 0;
  a.reflHzbH = 0;
}

export function destroySpOctMip(assets: KernelAssetApi, a: ProbeScratchAtlas): void {
  if (a.spOctMip !== 0) {
    assets.destroyTexture(a.spOctMip);
    a.spOctMip = 0;
  }
  a.reflGridW = 0;
  a.reflGridH = 0;
}

export function destroyReflectionScratch(assets: KernelAssetApi, a: ProbeScratchAtlas): void {
  destroyReflHwrtBuffers(assets, a);
}

export function destroySpHwrtBuffers(assets: KernelAssetApi, a: ProbeScratchAtlas): void {
  for (const k of SP_HWRT_BUF_KEYS) {
    if (a.bufs[k] !== 0) {
      assets.destroyBuffer(a.bufs[k] as BufferId);
      a.bufs[k] = 0;
    }
  }
  a.maxHwrtRays = 0;
}

export function destroyScreenProbeScratch(assets: KernelAssetApi, a: ProbeScratchAtlas): void {
  destroySpOctMip(assets, a);
  destroySpHwrtBuffers(assets, a);
  for (const id of [a.spOct, a.spOctFilt, a.spHitDist, a.spIrr]) {
    if (id !== 0) assets.destroyTexture(id);
  }
  for (const k of SP_CORE_BUF_KEYS) {
    if (a.bufs[k] !== 0) assets.destroyBuffer(a.bufs[k] as BufferId);
    a.bufs[k] = 0;
  }
  a.spOct = 0;
  a.spOctFilt = 0;
  a.spHitDist = 0;
  a.spIrr = 0;
  a.gridW = 0;
  a.gridH = 0;
  a.atlasH = 0;
  a.octRes = 0;
  a.irrFormat = -1;
  a.maxAdaptive = 0;
}

export function destroyProbeScratch(assets: KernelAssetApi, a: ProbeScratchAtlas): void {
  destroyReflectionScratch(assets, a);
  destroyScreenProbeScratch(assets, a);
  if (a.hzb !== 0) assets.destroyTexture(a.hzb);
  a.hzb = 0;
  a.hzbW = 0;
  a.hzbH = 0;
  if (a.shortAoRaw !== 0) assets.destroyTexture(a.shortAoRaw);
  a.shortAoRaw = 0;
  a.shortAoW = 0;
  a.shortAoH = 0;
}

function createRgba16ScratchTex(
  assets: KernelAssetApi,
  name: string,
  w: number,
  h: number,
  tag: string,
  mipLevelCount = 1,
): TextureId | 0 {
  const r = assets.createTexture({
    width: Math.max(1, w),
    height: Math.max(1, h),
    format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
    usage: SCRATCH_STORAGE_USAGE,
    ...(mipLevelCount > 1 ? { mipLevelCount } : {}),
    label: `${name}.${tag}`,
  });
  return r.ok ? r.value : 0;
}

export function ensureHzbScratch(
  assets: KernelAssetApi,
  name: string,
  a: ProbeScratchAtlas,
  hzbW: number,
  hzbH: number,
): void {
  if (a.hzbW === hzbW && a.hzbH === hzbH && a.hzb !== 0) return;
  if (a.hzb !== 0) assets.destroyTexture(a.hzb);
  a.hzbW = hzbW;
  a.hzbH = hzbH;
  a.hzb = createRgba16ScratchTex(assets, name, hzbW, hzbH, 'hzb', HZB_PYRAMID_MIPS);
}

export function ensureShortAoScratch(
  assets: KernelAssetApi,
  name: string,
  a: ProbeScratchAtlas,
  aoW: number,
  aoH: number,
): void {
  if (a.shortAoW === aoW && a.shortAoH === aoH && a.shortAoRaw !== 0) return;
  if (a.shortAoRaw !== 0) assets.destroyTexture(a.shortAoRaw);
  a.shortAoW = aoW;
  a.shortAoH = aoH;
  a.shortAoRaw = createRgba16ScratchTex(assets, name, aoW, aoH, 'short-ao-raw');
}

export function ensureScreenProbeScratch(
  assets: KernelAssetApi,
  name: string,
  a: ProbeScratchAtlas,
  gridW: number,
  gridH: number,
  octRes: 8 | 16,
  irrFormat: 0 | 1,
): void {
  const adaptiveRows = Math.max(1, Math.ceil(gridH / 2));
  const atlasH = gridH + adaptiveRows;
  const uniformCount = gridW * gridH;
  const maxAdaptive = gridW * adaptiveRows;
  const totalProbes = gridW * atlasH;
  const raysPerProbe = octRes * octRes;
  const maxHwrtRays = totalProbes * raysPerProbe;
  if (
    a.gridW !== gridW ||
    a.gridH !== gridH ||
    a.octRes !== octRes ||
    a.irrFormat !== irrFormat ||
    a.spOct === 0
  ) {
    destroyScreenProbeScratch(assets, a);
    a.gridW = gridW;
    a.gridH = gridH;
    a.atlasH = atlasH;
    a.octRes = octRes;
    a.irrFormat = irrFormat;
    a.maxAdaptive = maxAdaptive;
    a.spOct = createRgba16ScratchTex(assets, name, gridW * octRes, atlasH * octRes, 'sp-oct');
    a.spOctFilt = createRgba16ScratchTex(
      assets,
      name,
      gridW * octRes,
      atlasH * octRes,
      'sp-oct-filt',
    );
    const hitDistRes = assets.createTexture({
      width: Math.max(1, gridW * octRes),
      height: Math.max(1, atlasH * octRes),
      format: TEXTURE_FORMAT_R8_UNORM as TextureFormatCode,
      usage: SCRATCH_STORAGE_USAGE,
      label: `${name}.sp-hit-dist`,
    });
    a.spHitDist = hitDistRes.ok ? hitDistRes.value : 0;
    const irrW = irrFormat === 0 ? gridW * SP_SH3_TEXELS_PER_PROBE : gridW * SP_IRR_OCT_RES;
    const irrH = irrFormat === 0 ? atlasH : atlasH * SP_IRR_OCT_RES;
    a.spIrr = createRgba16ScratchTex(assets, name, irrW, irrH, 'sp-irr');
    a.reflGridW = gridW;
    a.reflGridH = gridH;
    a.spOctMip = createRgba16ScratchTex(
      assets,
      name,
      gridW * SP_OCT_MIP_TILE,
      atlasH * SP_OCT_MIP_TILE,
      'sp-oct-mip',
      3,
    );
    const coreSpecs: readonly (readonly [SpBufferKey, number, number])[] = [
      ['spCtrl', 64, STORAGE_BUF_USAGE],
      ['spIndirectArgs', 128, INDIRECT_BUF_USAGE],
      ['spProbeHdr0', totalProbes * 16, STORAGE_BUF_USAGE],
      ['spProbeHdr1', totalProbes * 16, STORAGE_BUF_USAGE],
      ['spProbeSpeed', totalProbes * 4, STORAGE_BUF_USAGE],
      ['spAdaptiveMark', uniformCount * 4, STORAGE_BUF_USAGE],
      ['spAdaptiveHeader', uniformCount * 4, STORAGE_BUF_USAGE],
      ['spAdaptiveIndices', uniformCount * SP_MAX_ADAPTIVE_SLOTS_PER_TILE * 4, STORAGE_BUF_USAGE],
      ['spAdaptiveTile', maxAdaptive * 4, STORAGE_BUF_USAGE],
      ['spRayMeta', totalProbes * raysPerProbe * 4, STORAGE_BUF_USAGE],
      ['spTraceRad', totalProbes * raysPerProbe * 16, STORAGE_BUF_USAGE],
    ];
    for (const [k, size, usage] of coreSpecs) {
      const r = assets.createBuffer({ size: Math.max(64, size), usage, label: `${name}.${k}` });
      a.bufs[k] = r.ok ? r.value : 0;
    }
  }
  if (a.bufs.spHwrtRays === 0 || a.maxHwrtRays !== maxHwrtRays) {
    destroySpHwrtBuffers(assets, a);
    a.maxHwrtRays = maxHwrtRays;
    const r = assets.createBuffer({
      size: Math.max(64, maxHwrtRays * 48),
      usage: STORAGE_BUF_USAGE,
      label: `${name}.spHwrtRays`,
    });
    a.bufs.spHwrtRays = r.ok ? r.value : 0;
  }
}

export function ensureReflectionScratch(
  assets: KernelAssetApi,
  name: string,
  a: ProbeScratchAtlas,
  rw: number,
  rh: number,
  downsampleFactor: DynamicGiReflectionDownsampleFactor,
): void {
  const { traceW, traceH, maxReflRays } = computeReflTraceExtent(rw, rh, downsampleFactor);
  if (
    a.reflHzbW === traceW &&
    a.reflHzbH === traceH &&
    a.bufs.reflHwrtRays !== 0 &&
    a.reflRaw !== 0 &&
    a.reflRay !== 0
  ) {
    return;
  }
  destroyReflHwrtBuffers(assets, a);
  a.reflHzbW = traceW;
  a.reflHzbH = traceH;
  a.reflRaw = createRgba16ScratchTex(assets, name, traceW, traceH, 'refl-raw');
  a.reflRay = createRgba16ScratchTex(assets, name, traceW, traceH, 'refl-ray');
  const reflBufSpecs: readonly (readonly [SpBufferKey, number, number])[] = [
    ['reflCtrl', 64, STORAGE_BUF_USAGE],
    ['reflIndirectArgs', 64, INDIRECT_BUF_USAGE],
    ['reflHwrtRays', maxReflRays * 48, STORAGE_BUF_USAGE],
  ];
  for (const [k, size, usage] of reflBufSpecs) {
    const r = assets.createBuffer({ size: Math.max(64, size), usage, label: `${name}.${k}` });
    a.bufs[k] = r.ok ? r.value : 0;
  }
}

export interface DynamicGiDummyResources {
  readonly dummyVelocityTex: TextureId;
  readonly dummyReflReadTex: TextureId;
  readonly dummyReflWriteTex: TextureId;
  readonly dummyR8Tex: TextureId;
  readonly dummyReflBuf: BufferId;
  readonly dummyLightModArrayTex: TextureId;
  readonly dummyLightModBuf: BufferId;
  readonly destroy: () => void;
}

export function createDynamicGiDummyResources(
  assets: KernelAssetApi,
  name: string,
): Result<DynamicGiDummyResources, KernelError> {
  const texs: TextureId[] = [];
  const bufs: BufferId[] = [];
  const cleanup = () => {
    for (const b of bufs) assets.destroyBuffer(b);
    for (const t of texs) assets.destroyTexture(t);
  };
  const mkTex = (
    desc: Parameters<KernelAssetApi['createTexture']>[0],
    init?: Uint8Array,
  ): Result<TextureId, KernelError> => {
    const r = init !== undefined ? assets.createTexture(desc, init) : assets.createTexture(desc);
    if (r.ok) texs.push(r.value);
    return r;
  };
  const mkBuf = (
    desc: Parameters<KernelAssetApi['createBuffer']>[0],
  ): Result<BufferId, KernelError> => {
    const r = assets.createBuffer(desc);
    if (r.ok) bufs.push(r.value);
    return r;
  };
  const vel = mkTex(
    {
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_R32_UINT as TextureFormatCode,
      usage: 0x04 | 0x02,
      label: `${name}.dummy-velocity`,
    },
    new Uint8Array(4),
  );
  if (!vel.ok) {
    cleanup();
    return vel;
  }
  const rd = mkTex(
    {
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      usage: 0x04 | 0x02,
      label: `${name}.dummy-refl-read`,
    },
    new Uint8Array(8),
  );
  if (!rd.ok) {
    cleanup();
    return rd;
  }
  const wr = mkTex({
    width: 1,
    height: 1,
    format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
    usage: SCRATCH_STORAGE_USAGE,
    label: `${name}.dummy-refl-write`,
  });
  if (!wr.ok) {
    cleanup();
    return wr;
  }
  const r8 = mkTex({
    width: 1,
    height: 1,
    format: TEXTURE_FORMAT_R8_UNORM as TextureFormatCode,
    usage: SCRATCH_STORAGE_USAGE,
    label: `${name}.dummy-r8`,
  });
  if (!r8.ok) {
    cleanup();
    return r8;
  }
  const rb = mkBuf({
    size: 128,
    usage: INDIRECT_BUF_USAGE,
    label: `${name}.dummy-refl-buf`,
  });
  if (!rb.ok) {
    cleanup();
    return rb;
  }
  const lmArr = mkTex(
    {
      width: 1,
      height: 1,
      arrayLayerCount: 2,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      usage: 0x04 | 0x02,
      label: `${name}.dummy-light-mod-array`,
    },
    new Uint8Array(16),
  );
  if (!lmArr.ok) {
    cleanup();
    return lmArr;
  }
  const lmBuf = mkBuf({
    size: 80,
    usage: 0x80 | 0x08,
    label: `${name}.dummy-light-mod-buf`,
  });
  if (!lmBuf.ok) {
    cleanup();
    return lmBuf;
  }
  assets.writeBuffer(lmBuf.value, 0, new Uint8Array(80));
  return ok({
    dummyVelocityTex: vel.value,
    dummyReflReadTex: rd.value,
    dummyReflWriteTex: wr.value,
    dummyR8Tex: r8.value,
    dummyReflBuf: rb.value,
    dummyLightModArrayTex: lmArr.value,
    dummyLightModBuf: lmBuf.value,
    destroy: cleanup,
  });
}
