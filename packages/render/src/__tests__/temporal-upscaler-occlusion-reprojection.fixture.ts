import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import {
  decodeTape,
  openReplayOnGpu,
  type RecorderAttachment,
  replayTemporalUpscalerDiagnosticGrid,
} from '@forgeax/engine-rhi-debug';
import { computeTemporalUpscalerPrevAtomicBufferWords } from '@forgeax/engine-shader/feature-temporal-upscaler';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';

function encodeSceneVelocityCpu(mx: number, my: number): number {
  const encodeAxis = (v: number, yFlip: number): number => {
    const scaled = v * yFlip * 4.0;
    const s = scaled >= 0 ? Math.sqrt(scaled) : -Math.sqrt(-scaled);
    const norm = s * 0.2495 + 32767.0 / 65535.0;
    return Math.max(1, Math.min(65535, Math.round(norm * 65535.0)));
  };
  const u16 = encodeAxis(mx, 1.0);
  const v16 = encodeAxis(my, -1.0);
  return ((u16 & 0xffff) | ((v16 & 0xffff) << 16)) >>> 0;
}

import type { AssetHandle, MaterialAsset, MeshAsset, TextureFormat } from '@forgeax/engine-types';
import {
  createTemporalUpscalerClearPrevProgram,
  createTemporalUpscalerProgram,
  flickerTerms,
  type RenderPipelineFrame,
  TEMPORAL_UPSCALER_PARAMS_BYTES,
  type TemporalUpscalerStage,
  temporalUpscalerStageStorageBindings,
} from './temporal-upscaler-program.fixture';
import type { BindGroup, RhiDevice } from './test-rhi-types.fixture';

export async function captureHostGrid(
  native: GPUDevice,
  recorder: RecorderAttachment,
  renderStep: () => void,
) {
  await native.queue.onSubmittedWorkDone();
  const pending = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  renderStep();
  await native.queue.onSubmittedWorkDone();
  (await recorder.frameBoundary()).unwrap();
  const tape = decodeTape((await pending).unwrap().bytes).unwrap();
  const gpuLike = (globalThis as unknown as { navigator: { gpu: GPU } }).navigator.gpu;
  const replay = (await openReplayOnGpu(tape, gpuLike)).unwrap();
  try {
    return await replayTemporalUpscalerDiagnosticGrid(tape, replay.replay);
  } finally {
    replay.dispose();
  }
}

export function createShaderAwareRegistry(templates: Readonly<Record<string, string>>) {
  const base = new AssetRegistry();
  const synthetic = new Map<number, MaterialAsset>();
  const revisions = new Map<number, number>();
  let nextId = 885000;
  const proxy = new Proxy(base, {
    get(target, prop) {
      if (prop === 'shaderRegistry') return { shaderTemplateSources: () => templates };
      if (prop === 'getMaterialProjectionForPayload') {
        return (payload: MaterialAsset) => {
          for (const s of synthetic.values()) if (s === payload) return undefined;
          return target.getMaterialProjectionForPayload(payload);
        };
      }
      if (prop === 'validate' || prop === 'retain' || prop === 'release') {
        return (handle: AssetHandle) =>
          synthetic.has(Number(handle))
            ? { ok: true as const, value: undefined, unwrap: () => undefined }
            : (target[prop] as (h: AssetHandle) => unknown)(handle);
      }
      if (prop === 'revision') {
        return (handle: AssetHandle) =>
          synthetic.has(Number(handle))
            ? { ok: true as const, value: revisions.get(Number(handle)) ?? 1 }
            : target.revision(handle);
      }
      if (prop === 'snapshot') {
        return (handle: AssetHandle) => {
          const mat = synthetic.get(Number(handle));
          if (mat !== undefined) {
            return {
              ok: true as const,
              value: { read: () => ({ ok: true as const, value: mat }), dispose: () => {} },
            };
          }
          return target.snapshot(handle);
        };
      }
      const val = Reflect.get(target, prop);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  return {
    base,
    proxy,
    registerCustomMaterial(root: unknown): AssetHandle {
      const id = ++nextId;
      synthetic.set(id, root as MaterialAsset);
      revisions.set(id, 1);
      return id as unknown as AssetHandle;
    },
    updateCustomMaterialValues(handle: AssetHandle, values: Record<string, number>): void {
      const id = Number(handle);
      const prev = synthetic.get(id);
      if (prev === undefined) return;
      synthetic.set(id, { ...prev, values: { ...prev.values, ...values } });
      revisions.set(id, (revisions.get(id) ?? 1) + 1);
    },
  };
}

export function createSkinnedOrRigidQuad(base: AssetRegistry, skinned: boolean): AssetHandle {
  const positions = new Float32Array([-1.2, -1.2, 0, 1.2, -1.2, 0, 1.2, 1.2, 0, -1.2, 1.2, 0]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 1, 1, 1, 1, 1, 0, 1]);
  const skinIndex = skinned ? new Uint16Array(4 * 4) : undefined;
  const skinWeight = skinned
    ? new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])
    : undefined;
  const attributes = skinned
    ? { position: positions, normal: normals, uv: uvs, skinIndex, skinWeight }
    : { position: positions, normal: normals, uv: uvs };
  const vertices = packInterleavedVertexAttributes(attributes, 4).unwrap().vertices;
  const asset: MeshAsset = {
    kind: 'mesh',
    vertices,
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    attributes,
    aabb: new Float32Array([-2, -2, -5, 2, 2, 5]),
    submeshes: [{ indexOffset: 0, indexCount: 6, topology: 'triangle-list', materialSlot: 0 }],
    materialSlots: [{ slotName: 'default' }],
  };
  return base.create(asset).unwrap();
}

export interface AtomicLabOptions {
  readonly inW: number;
  readonly inH: number;
  readonly outW?: number;
  readonly outH?: number;
  readonly atomicExtW?: number;
  readonly atomicExtH?: number;
  readonly isOrtho?: boolean;
  readonly mask?: number;
  readonly analyzeMaskOverride?: number;
  readonly decision?: readonly [number, number, number, number];
  readonly spatial?: readonly [number, number, number, number];
  readonly deferDispose?: boolean;
  readonly jitterUv?: readonly [number, number];
  readonly prevTempFill?: (ox: number, oy: number) => readonly [number, number, number, number];
  readonly sceneFill?: (x: number, y: number) => readonly [number, number, number, number];
  readonly clipToPrevClip?: readonly number[];
  readonly prevVpMat?: readonly number[];
  readonly skipClear?: boolean;
  readonly initialAtomicsFill?: number;
  readonly dilateShaderMutator?: (wgsl: string) => string;
  readonly pixels: (
    x: number,
    y: number,
  ) => {
    readonly motionUv: readonly [number, number];
    readonly viewDepth: number;
    readonly prevDeviceZ?: number;
    readonly validDepth?: boolean;
    readonly motionValid?: boolean;
    readonly prevTemporalDepth?: number;
    readonly prevTemporalMotionUv?: readonly [number, number];
  };
}

export function encodeRg32VelocityPixel(
  motionUv: readonly [number, number],
  prevDeviceZ: number | null,
  motionValid = true,
  reactive = 0,
  hasPixelAnimation = false,
): readonly [number, number] {
  if (!motionValid) return [0xffffffff, 0xffffffff];
  const x = encodeSceneVelocityCpu(motionUv[0], motionUv[1]);
  if (prevDeviceZ === null) return [x >>> 0, 0xffffffff];
  const f32Bits =
    new Uint32Array(new Float32Array([Math.max(0, Math.min(1.99, prevDeviceZ))]).buffer)[0] ?? 0;
  const roundedDepthBits = (((f32Bits + 8) & 0x3ffffff0) + 0x10) >>> 0;
  const animBit = hasPixelAnimation ? 0x40000000 : 0;
  const qReactive = Math.max(0, Math.min(15, Math.round(reactive * 15)));
  const responsiveBits = (animBit | (reactive >= 0.99 ? 0x80000000 : qReactive)) >>> 0;
  return [x >>> 0, (roundedDepthBits | responsiveBits) >>> 0];
}

function buildStage232DepthAndVelArrays(
  opts: AtomicLabOptions,
  toDeviceZ: (vd: number) => number,
): { zArr: Float32Array; velArr: Uint32Array } {
  const zArr = new Float32Array(opts.inW * opts.inH);
  const velArr = new Uint32Array(opts.inW * opts.inH * 2);
  for (let i = 0; i < opts.inW * opts.inH; i++) {
    const x = i % opts.inW;
    const y = Math.floor(i / opts.inW);
    const p = opts.pixels(x, y);
    const valid = p.validDepth !== false;
    const devZ = valid ? toDeviceZ(p.viewDepth) : 0.0;
    zArr[i] = devZ;
    const prevZ = p.prevDeviceZ !== undefined ? p.prevDeviceZ : valid ? devZ : null;
    const [vx, vy] = valid
      ? encodeRg32VelocityPixel(p.motionUv, prevZ, p.motionValid !== false)
      : [0, 0];
    velArr[i * 2] = vx;
    velArr[i * 2 + 1] = vy;
  }
  return { zArr, velArr };
}

function buildStage232ParamsBufferBytes(
  opts: AtomicLabOptions,
  outW: number,
  outH: number,
  extW: number,
  extH: number,
  near: number,
  far: number,
  isOrtho: boolean,
  m: number,
): Uint8Array {
  const b = new ArrayBuffer(TEMPORAL_UPSCALER_PARAMS_BYTES);
  const f = new Float32Array(b);
  const u = new Uint32Array(b);
  f.set([
    opts.jitterUv?.[0] ?? 0,
    opts.jitterUv?.[1] ?? 0,
    0,
    0,
    opts.inW,
    opts.inH,
    opts.inW,
    opts.inH,
  ]);
  u[8] = 1;
  u[9] = 1;
  u[10] = 2;
  u[11] = (m & 1) === 0 ? 1 : 0;
  u[12] = 0;
  f[13] = 1 / 60;
  f[14] = outW;
  f[15] = outH;
  f[16] = isOrtho ? 0 : 0.002;
  f[17] = isOrtho ? 2 / opts.inW : 0;
  f[18] = isOrtho ? far : 0;
  f[19] = 1;
  const ft = flickerTerms(1 / 60, opts.inW);
  f[20] = ft.invThreshold;
  f[21] = ft.invMaxParallax;
  f[22] = 1;
  f[23] = 1;
  for (const base of [24, 40, 60]) {
    for (let i = 0; i < 4; i++) f[base + i * 5] = 1;
  }
  if (opts.clipToPrevClip !== undefined) f.set(opts.clipToPrevClip, 24);
  f.set(isOrtho ? [1 / (far - near), far / (far - near), 0, 1] : [0, near, -1, 0], 56);
  u[78] = m >>> 0;
  f[80] = 1;
  f[81] = 1;
  f[82] = 1;
  u[83] = ((extW & 0xffff) | ((extH & 0xffff) << 16)) >>> 0;
  return new Uint8Array(b);
}

function buildStage232ViewBufferBytes(
  opts: AtomicLabOptions,
  near: number,
  far: number,
  isOrtho: boolean,
): Uint8Array {
  const viewF32 = new Float32Array(1408 / 4);
  const vpMat = isOrtho
    ? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1 / (far - near), 0, 0, 0, far / (far - near), 1]
    : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, -1, 0, 0, near, 0];
  const invVpMat = isOrtho
    ? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, far - near, 0, 0, 0, -far, 1]
    : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1 / near, 0, 0, -1, 0];
  viewF32.set(vpMat, 0);
  viewF32.set(invVpMat, 44);
  viewF32.set(opts.prevVpMat ?? vpMat, 196);
  viewF32.set(opts.prevVpMat ?? vpMat, 212);
  viewF32[228] = near;
  viewF32[229] = far;
  viewF32[230] = isOrtho ? 1 : 0;
  viewF32[231] = 1;
  return new Uint8Array(viewF32.buffer);
}

type LabRhiBuf = ReturnType<RhiDevice['createBuffer']> extends { unwrap(): infer B } ? B : never;

async function readDecimateMaskBuffer(
  device: RhiDevice,
  buf: LabRhiBuf,
  w: number,
  h: number,
  rowBytes: number,
): Promise<Uint8Array> {
  const m = (await buf.mapAsync(1)).unwrap();
  const raw = new Uint8Array(m.getMappedRange().unwrap().slice(0));
  m.unmap();
  device.destroyBuffer(buf).unwrap();
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const x = i % w;
    const y = Math.floor(i / w);
    out[i] = raw[y * rowBytes + x * 4 + 2] ?? 0;
  }
  return out;
}

async function readHalfRgbaBuffer(
  device: RhiDevice,
  buf: LabRhiBuf,
  w: number,
  h: number,
  rowBytes: number,
): Promise<Float32Array> {
  const m = (await buf.mapAsync(1)).unwrap();
  const raw = m.getMappedRange().unwrap().slice(0);
  m.unmap();
  device.destroyBuffer(buf).unwrap();
  const out = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const row = new Uint16Array(raw, y * rowBytes, w * 4);
    for (let i = 0; i < w * 4; i++) {
      out[y * w * 4 + i] = halfFloat.f16ToF32(row[i] ?? 0);
    }
  }
  return out;
}

function makeDefaultPrevTempFill(
  opts: AtomicLabOptions,
  outW: number,
  outH: number,
): (ox: number, oy: number) => readonly [number, number, number, number] {
  if (opts.prevTempFill !== undefined) return opts.prevTempFill;
  return (ox, oy) => {
    const ix = Math.min(opts.inW - 1, Math.floor((ox * opts.inW) / outW));
    const iy = Math.min(opts.inH - 1, Math.floor((oy * opts.inH) / outH));
    const p = opts.pixels(ix, iy);
    const pd = p.prevTemporalDepth ?? (p.validDepth === false ? -1 : p.viewDepth);
    const pm = p.prevTemporalMotionUv ?? p.motionUv;
    return [pm[0], pm[1], pd < 0 ? -1 : Math.log2(1 + pd), 0];
  };
}

export async function runStage232AtomicLab(device: RhiDevice, opts: AtomicLabOptions) {
  const outW = opts.outW ?? opts.inW * 2;
  const outH = opts.outH ?? opts.inH * 2;
  const extW = opts.atomicExtW ?? opts.inW;
  const extH = opts.atomicExtH ?? opts.inH;
  const mask = opts.mask ?? 10;
  const frame: RenderPipelineFrame = {
    runtime: {
      device,
      immediateShaderModuleFactory: {
        createShaderModule: (d) =>
          webgpu.createShaderModuleImmediate(
            device,
            opts.dilateShaderMutator && d.label === 'temporal_upscaler_dilate'
              ? { ...d, code: opts.dilateShaderMutator(d.code) }
              : d,
          ),
      },
    },
  };

  const pClear = createTemporalUpscalerClearPrevProgram(frame);
  const pDilate = createTemporalUpscalerProgram(frame, 'dilate', true);
  const pAnalyze = createTemporalUpscalerProgram(frame, 'analyze');
  const pRecon = createTemporalUpscalerProgram(
    frame,
    'reconstruct',
    false,
    false,
    (mask & 1) !== 0,
  );

  const texs: ReturnType<RhiDevice['createTexture']> extends { unwrap(): infer T } ? T[] : never =
    [];
  const mkTex = (label: string, w: number, h: number, format: TextureFormat, extraUsage = 0) => {
    const t = device
      .createTexture({
        label,
        size: { width: w, height: h },
        format,
        usage: 1 | 2 | 4 | 8 | extraUsage,
      })
      .unwrap();
    texs.push(t);
    return { t, view: device.createTextureView(t, {}).unwrap(), w, h, format };
  };

  const mkDepthTex = (w: number, h: number) => {
    const t = device
      .createTexture({
        label: 'lab.depth',
        size: { width: w, height: h },
        format: 'depth32float',
        usage: 2 | 4 | 16,
      })
      .unwrap();
    texs.push(t);
    return { t, view: device.createTextureView(t, {}).unwrap(), w, h };
  };

  const velRg32 = device
    .createTexture({
      label: 'lab.velRg32',
      size: { width: opts.inW, height: opts.inH },
      format: 'rg32uint',
      usage: 2 | 4,
    })
    .unwrap();
  texs.push(velRg32);
  const velRg32View = device.createTextureView(velRg32, {}).unwrap();
  const depthTex = mkDepthTex(opts.inW, opts.inH);

  // Depth write helper pipeline so depth32float has exact per-pixel DeviceZ
  const depthWriteMod = webgpu
    .createShaderModuleImmediate(device, {
      label: 'lab.depthWrite',
      code: `
        @group(0) @binding(0) var srcZ: texture_2d<f32>;
        @vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
          let x = select(-1.0, 3.0, vi == 1u);
          let y = select(-1.0, 3.0, vi == 2u);
          return vec4<f32>(x, y, 0.0, 1.0);
        }
        @fragment fn fs(@builtin(position) pos: vec4<f32>) -> @builtin(frag_depth) f32 {
          return textureLoad(srcZ, vec2<i32>(pos.xy), 0).r;
        }
      `,
    })
    .unwrap();
  const depthWriteBgl = device
    .createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: 2,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
      ],
    })
    .unwrap();
  const depthWritePipe = device
    .createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [depthWriteBgl] }).unwrap(),
      vertex: { module: depthWriteMod, entryPoint: 'vs', buffers: [] },
      fragment: { module: depthWriteMod, entryPoint: 'fs', targets: [] },
      primitive: { topology: 'triangle-list' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
    })
    .unwrap();

  const depthSrcR32 = device
    .createTexture({
      label: 'lab.depthSrcR32',
      size: { width: opts.inW, height: opts.inH },
      format: 'r32float',
      usage: 2 | 4,
    })
    .unwrap();
  texs.push(depthSrcR32);

  const prevTexW = (mask & 1) !== 0 ? outW : outW;
  const prevTexH = (mask & 1) !== 0 ? outH : outH;
  const scene = mkTex('lab.scene', opts.inW, opts.inH, 'rgba16float');
  const dilated = mkTex('lab.dilated', opts.inW, opts.inH, 'rgba16float');
  const dilateEdge = mkTex('lab.dilateEdge', opts.inW, opts.inH, 'rgba8unorm');
  const prevGuide = mkTex('lab.prevGuide', outW, outH, 'rgba16float');
  const prevMoire = mkTex('lab.prevMoire', outW, outH, 'rgba16float');
  const prevTemp = mkTex('lab.prevTemp', prevTexW, prevTexH, 'rgba16float');
  const coverage = mkTex('lab.cov', outW, outH, 'rgba16float');
  const secondary = mkTex('lab.sec', outW, outH, 'rgba8unorm');
  const decision = mkTex('lab.dec', opts.inW, opts.inH, 'rgba8unorm');
  const spatial = mkTex('lab.spa', opts.inW, opts.inH, 'rgba8unorm');
  const prevColor = mkTex('lab.prevCol', outW, outH, 'rgba16float');
  const prevMeta = mkTex('lab.prevMeta', outW, outH, 'rgba8unorm');
  const resColor = mkTex('lab.resCol', outW, outH, 'rgba16float');
  const resMeta = mkTex('lab.resMeta', outW, outH, 'rgba8unorm');
  const inputGcs = mkTex('lab.inGcs', opts.inW, opts.inH, 'rgba16float');
  const historyGcs = mkTex('lab.histGcs', opts.inW, opts.inH, 'rgba16float');
  const moireOut = mkTex('lab.moireOut', opts.inW, opts.inH, 'rgba16float');
  const decimateOut = mkTex('lab.decOut', opts.inW, opts.inH, 'rgba8unorm');
  const colorOut = mkTex('lab.colOut', outW, outH, 'rgba16float');
  const tempOut = mkTex('lab.tempOut', outW, outH, 'rgba16float');
  const metaOut = mkTex('lab.metaOut', outW, outH, 'rgba8unorm');

  const atomicWords = computeTemporalUpscalerPrevAtomicBufferWords(extW, extH);
  const prevAtomicsBuf = device
    .createBuffer({ label: 'lab.prevAtomics', size: atomicWords * 4, usage: 128 | 8 | 4 })
    .unwrap();
  const reprojFieldBuf = device
    .createBuffer({
      label: 'lab.reprojField',
      size: Math.max(16, opts.inW * opts.inH * 16),
      usage: 128 | 8 | 4,
    })
    .unwrap();
  const paramsBuf = device
    .createBuffer({ label: 'lab.params', size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
    .unwrap();
  const analyzeParamsBuf = device
    .createBuffer({
      label: 'lab.analyzeParams',
      size: TEMPORAL_UPSCALER_PARAMS_BYTES,
      usage: 64 | 8,
    })
    .unwrap();
  const viewBuf = device.createBuffer({ label: 'lab.view', size: 1408, usage: 64 | 8 }).unwrap();

  try {
    if (opts.initialAtomicsFill !== undefined) {
      const init = new Uint32Array(atomicWords).fill(opts.initialAtomicsFill >>> 0);
      device.queue.writeBuffer(prevAtomicsBuf, 0, new Uint8Array(init.buffer)).unwrap();
    }

    const near = 0.5;
    const far = 25.0;
    const isOrtho = opts.isOrtho === true;
    const toDeviceZ = (vd: number) =>
      isOrtho
        ? Math.max(0, Math.min(1, (far - vd) / (far - near)))
        : Math.min(1, near / Math.max(vd, 1e-4));

    const { zArr, velArr } = buildStage232DepthAndVelArrays(opts, toDeviceZ);
    device.queue
      .writeTexture(
        { texture: depthSrcR32 },
        new Uint8Array(zArr.buffer),
        { bytesPerRow: opts.inW * 4, rowsPerImage: opts.inH },
        { width: opts.inW, height: opts.inH },
      )
      .unwrap();
    device.queue
      .writeTexture(
        { texture: velRg32 },
        new Uint8Array(velArr.buffer),
        { bytesPerRow: opts.inW * 8, rowsPerImage: opts.inH },
        { width: opts.inW, height: opts.inH },
      )
      .unwrap();

    const writeHalfTex = (
      target: { t: typeof velRg32; w: number; h: number },
      fn: (x: number, y: number) => readonly [number, number, number, number],
    ) => {
      const u16 = new Uint16Array(target.w * target.h * 4);
      for (let y = 0; y < target.h; y++) {
        for (let x = 0; x < target.w; x++) {
          const rgba = fn(x, y);
          const o = (y * target.w + x) * 4;
          u16[o] = halfFloat.f32ToF16(rgba[0]);
          u16[o + 1] = halfFloat.f32ToF16(rgba[1]);
          u16[o + 2] = halfFloat.f32ToF16(rgba[2]);
          u16[o + 3] = halfFloat.f32ToF16(rgba[3]);
        }
      }
      device.queue
        .writeTexture(
          { texture: target.t },
          new Uint8Array(u16.buffer),
          { bytesPerRow: target.w * 8, rowsPerImage: target.h },
          { width: target.w, height: target.h },
        )
        .unwrap();
    };

    const writeU8Tex = (
      target: { t: typeof velRg32; w: number; h: number },
      rgba: readonly [number, number, number, number],
    ) => {
      const u8 = new Uint8Array(target.w * target.h * 4);
      for (let i = 0; i < target.w * target.h; i++) {
        u8[i * 4] = Math.round(rgba[0] * 255);
        u8[i * 4 + 1] = Math.round(rgba[1] * 255);
        u8[i * 4 + 2] = Math.round(rgba[2] * 255);
        u8[i * 4 + 3] = Math.round(rgba[3] * 255);
      }
      device.queue
        .writeTexture(
          { texture: target.t },
          u8,
          { bytesPerRow: target.w * 4, rowsPerImage: target.h },
          { width: target.w, height: target.h },
        )
        .unwrap();
    };

    writeHalfTex(scene, opts.sceneFill ?? (() => [0.3, 0.3, 0.3, 1]));
    writeHalfTex(prevGuide, (x) => {
      const g = (x + 1) / (outW + 2);
      return [g, g, g, 0.5];
    });
    writeHalfTex(prevMoire, (x) => [(x + 1) / (outW + 2), 0.5, 0, 0]);
    writeHalfTex(prevColor, (x) => [(x + 1) / outW, 0.5, 0.25, 1]);
    writeHalfTex(coverage, () => [0, 0, -1, 0]);
    writeU8Tex(secondary, [0, 0, 0, 0]);
    writeU8Tex(decision, opts.decision ?? [0.5, 0, 0, 0]);
    writeU8Tex(spatial, opts.spatial ?? [0, 0, 0, 0]);
    writeU8Tex(prevMeta, [0.85, 0, 0, 1]);
    writeHalfTex(prevTemp, makeDefaultPrevTempFill(opts, outW, outH));

    const buildParams = (m: number) =>
      buildStage232ParamsBufferBytes(opts, outW, outH, extW, extH, near, far, isOrtho, m);
    device.queue.writeBuffer(paramsBuf, 0, buildParams(mask)).unwrap();
    device.queue
      .writeBuffer(analyzeParamsBuf, 0, buildParams(opts.analyzeMaskOverride ?? mask))
      .unwrap();
    device.queue
      .writeBuffer(viewBuf, 0, buildStage232ViewBufferBytes(opts, near, far, isOrtho))
      .unwrap();

    const enc = device.createCommandEncoder().unwrap();
    const dp = enc.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depthTex.view,
        depthClearValue: 0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
    dp.setViewport(0, 0, opts.inW, opts.inH, 0, 1);
    dp.setScissorRect(0, 0, opts.inW, opts.inH);
    dp.setPipeline(depthWritePipe);
    dp.setBindGroup(
      0,
      device
        .createBindGroup({
          layout: depthWriteBgl,
          entries: [
            {
              binding: 0,
              resource: {
                kind: 'textureView',
                value: device.createTextureView(depthSrcR32, {}).unwrap(),
              },
            },
          ],
        })
        .unwrap(),
    );
    dp.draw(3);
    dp.end();

    if (!opts.skipClear) {
      const cp = enc.beginComputePass({ label: 'temporal-upscaler-clear-prev-textures' });
      cp.setPipeline(pClear.pipeline);
      cp.setBindGroup(
        0,
        device
          .createBindGroup({
            layout: pClear.layout,
            entries: [
              { binding: 0, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
              { binding: 1, resource: { kind: 'buffer', value: { buffer: prevAtomicsBuf } } },
            ],
          })
          .unwrap(),
      );
      cp.dispatchWorkgroups(Math.ceil(opts.inW / 8), Math.ceil(opts.inH / 8));
      cp.end();
    }

    const mkBg = (
      stage: TemporalUpscalerStage,
      prog: ReturnType<typeof createTemporalUpscalerProgram>,
      reads: { view: typeof velRg32View }[],
      writes: { view: typeof velRg32View }[],
      pBuf: typeof paramsBuf,
      withVel = false,
    ): BindGroup =>
      device
        .createBindGroup({
          layout: prog.layout,
          entries: [
            ...reads.map((r, i) => ({
              binding: i,
              resource: { kind: 'textureView' as const, value: r.view },
            })),
            { binding: reads.length, resource: { kind: 'sampler', value: prog.sampler } },
            { binding: reads.length + 1, resource: { kind: 'buffer', value: { buffer: pBuf } } },
            ...writes.map((w, i) => ({
              binding: reads.length + 2 + i,
              resource: { kind: 'textureView' as const, value: w.view },
            })),
            ...(withVel
              ? [
                  { binding: 17, resource: { kind: 'textureView' as const, value: depthTex.view } },
                  {
                    binding: 18,
                    resource: { kind: 'buffer' as const, value: { buffer: viewBuf } },
                  },
                ]
              : []),
            ...temporalUpscalerStageStorageBindings(stage, prevAtomicsBuf, reprojFieldBuf),
          ],
        })
        .unwrap();

    const p1 = enc.beginComputePass({ label: 'temporal-upscaler-dilate' });
    p1.setPipeline(pDilate.pipeline);
    p1.setBindGroup(
      0,
      mkBg('dilate', pDilate, [{ view: velRg32View }], [dilated, dilateEdge], paramsBuf, true),
    );
    p1.dispatchWorkgroups(Math.ceil(opts.inW / 8), Math.ceil(opts.inH / 8));
    p1.end();

    const p2 = enc.beginComputePass({ label: 'temporal-upscaler-analyze' });
    p2.setPipeline(pAnalyze.pipeline);
    p2.setBindGroup(
      0,
      mkBg(
        'analyze',
        pAnalyze,
        [scene, dilated, prevGuide, prevMoire, prevTemp, coverage, dilateEdge],
        [inputGcs, historyGcs, moireOut, decimateOut],
        analyzeParamsBuf,
      ),
    );
    p2.dispatchWorkgroups(Math.ceil(opts.inW / 8), Math.ceil(opts.inH / 8));
    p2.end();

    const leanRecon = (mask & 1) !== 0;
    const p3 = enc.beginComputePass({ label: 'temporal-upscaler-reconstruct' });
    p3.setPipeline(pRecon.pipeline);
    p3.setBindGroup(
      0,
      mkBg(
        'reconstruct',
        pRecon,
        [
          scene,
          dilated,
          prevColor,
          prevTemp,
          prevMeta,
          decision,
          secondary,
          coverage,
          spatial,
          resColor,
          resMeta,
          dilateEdge,
        ],
        leanRecon ? [colorOut, metaOut] : [colorOut, tempOut, metaOut],
        paramsBuf,
      ),
    );
    p3.dispatchWorkgroups(Math.ceil(outW / (leanRecon ? 16 : 8)), Math.ceil(outH / 8));
    p3.end();

    const readAtomics = device
      .createBuffer({ label: 'lab.readAtomics', size: atomicWords * 4, usage: 1 | 8 })
      .unwrap();
    const readRf = device
      .createBuffer({
        label: 'lab.readRf',
        size: Math.max(16, opts.inW * opts.inH * 16),
        usage: 1 | 8,
      })
      .unwrap();
    const decRow = Math.ceil((opts.inW * 4) / 256) * 256;
    const readDec = device
      .createBuffer({ label: 'lab.readDec', size: decRow * opts.inH, usage: 1 | 8 })
      .unwrap();
    const gcsRow = Math.ceil((opts.inW * 8) / 256) * 256;
    const readGcs = device
      .createBuffer({ label: 'lab.readGcs', size: gcsRow * opts.inH, usage: 1 | 8 })
      .unwrap();
    const readMoire = device
      .createBuffer({ label: 'lab.readMoire', size: gcsRow * opts.inH, usage: 1 | 8 })
      .unwrap();
    const colRow = Math.ceil((outW * 8) / 256) * 256;
    const readCol = device
      .createBuffer({ label: 'lab.readCol', size: colRow * outH, usage: 1 | 8 })
      .unwrap();

    enc.copyBufferToBuffer(prevAtomicsBuf, 0, readAtomics, 0, atomicWords * 4);
    enc.copyBufferToBuffer(reprojFieldBuf, 0, readRf, 0, Math.max(16, opts.inW * opts.inH * 16));
    enc.copyTextureToBuffer(
      { texture: decimateOut.t },
      { buffer: readDec, bytesPerRow: decRow, rowsPerImage: opts.inH },
      { width: opts.inW, height: opts.inH },
    );
    enc.copyTextureToBuffer(
      { texture: historyGcs.t },
      { buffer: readGcs, bytesPerRow: gcsRow, rowsPerImage: opts.inH },
      { width: opts.inW, height: opts.inH },
    );
    enc.copyTextureToBuffer(
      { texture: moireOut.t },
      { buffer: readMoire, bytesPerRow: gcsRow, rowsPerImage: opts.inH },
      { width: opts.inW, height: opts.inH },
    );
    enc.copyTextureToBuffer(
      { texture: colorOut.t },
      { buffer: readCol, bytesPerRow: colRow, rowsPerImage: outH },
      { width: outW, height: outH },
    );
    device.queue.submit([enc.finish().unwrap()]).unwrap();

    const mapU32 = async (b: typeof readAtomics) => {
      const m = (await b.mapAsync(1)).unwrap();
      const out = new Uint32Array(m.getMappedRange().unwrap().slice(0));
      m.unmap();
      device.destroyBuffer(b).unwrap();
      return out;
    };
    const atomicsOut = await mapU32(readAtomics);
    const rfOut = await mapU32(readRf);

    const decMask = await readDecimateMaskBuffer(device, readDec, opts.inW, opts.inH, decRow);
    const gcsRgba = await readHalfRgbaBuffer(device, readGcs, opts.inW, opts.inH, gcsRow);
    const moireRgba = await readHalfRgbaBuffer(device, readMoire, opts.inW, opts.inH, gcsRow);
    const colorRgba = await readHalfRgbaBuffer(device, readCol, outW, outH, colRow);

    const dispose = () => {
      for (const t of texs) device.destroyTexture(t).unwrap();
      device.destroyBuffer(prevAtomicsBuf).unwrap();
      device.destroyBuffer(reprojFieldBuf).unwrap();
      device.destroyBuffer(paramsBuf).unwrap();
      device.destroyBuffer(analyzeParamsBuf).unwrap();
      device.destroyBuffer(viewBuf).unwrap();
    };
    if (!opts.deferDispose) dispose();
    return {
      atomicWords,
      atomicsOut,
      rfOut,
      decMask,
      gcsRgba,
      moireRgba,
      colorRgba,
      velWords: velArr,
      dispose,
    };
  } catch (err) {
    for (const t of texs) device.destroyTexture(t).unwrap();
    device.destroyBuffer(prevAtomicsBuf).unwrap();
    device.destroyBuffer(reprojFieldBuf).unwrap();
    device.destroyBuffer(paramsBuf).unwrap();
    device.destroyBuffer(analyzeParamsBuf).unwrap();
    device.destroyBuffer(viewBuf).unwrap();
    throw err;
  }
}
