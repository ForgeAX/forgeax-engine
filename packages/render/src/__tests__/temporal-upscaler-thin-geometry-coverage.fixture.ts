import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat, quat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  type RecorderAttachment,
  summarizePasses,
  traceSinglePixelOnGrid,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  TEMPORAL_UPSCALER_SEPARATE_OPAQUE_COLOR_EXTRA_KEY,
  TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY,
  TEMPORAL_UPSCALER_THIN_PARAMS_BYTES,
  TEMPORAL_UPSCALER_WEIGHT_RELAXATION_WGSL,
} from '@forgeax/engine-shader/feature-temporal-upscaler';
import {
  type BindingSetId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TemporalUpscalerThinGeometryInspection,
  type TemporalUpscalerThinGeometryShadingRange,
  type TextureId,
} from '@forgeax/engine-shader/kernel-frame';
import { type MaterialAsset, ok } from '@forgeax/engine-types';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { Camera, perspective, TONEMAP_NONE } from '../components/camera';
import { DirectionalLight, MeshFilter, MeshRenderer } from '../components/index';
import { Materials } from '../index';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import {
  captureHostGrid,
  createShaderAwareRegistry,
} from './temporal-upscaler-occlusion-reprojection.fixture';
import {
  createTemporalUpscalerProgram,
  TEMPORAL_UPSCALER_PARAMS_BYTES,
} from './temporal-upscaler-program.fixture';
import type { RhiDevice } from './test-rhi-types.fixture';

export type Rgba = readonly [number, number, number, number];
type RhiTexture = ReturnType<RhiDevice['createTexture']> extends { unwrap(): infer T } ? T : never;
type RhiBuffer = ReturnType<RhiDevice['createBuffer']> extends { unwrap(): infer B } ? B : never;

export const CUSTOM_ANIMATED_FOLIAGE_WGSL = `
#define_import_path stage235::animated_foliage
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import forgeax_material::parameters::{material}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let keep = material.hasPixelAnimation * 0.0;
  return SurfaceData(
    vec3<f32>(0.9, 0.9, 0.9 + keep),
    normalize(input.vertexNormalWS),
    0.0,
    0.8,
    vec3<f32>(0.0),
    1.0,
    1.0,
    0.5,
    0.0,
  );
}
`;

export const UNCLASSIFIED_FINISH_SURFACE_WGSL = `
#define_import_path stage235::unclassified_finish
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceLighting}
#import forgeax_material::parameters::{material}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let keep = material.gain * 0.0;
  return SurfaceData(
    vec3<f32>(0.9, 0.9, 0.9 + keep),
    normalize(input.vertexNormalWS),
    0.0,
    0.8,
    vec3<f32>(0.9, 0.9, 0.9),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}

fn finish_surface(input: SurfaceInput, surface: SurfaceData, lighting: SurfaceLighting) -> vec3<f32> {
  let _u = input.positionWS.x * 0.0 + lighting.color.x * 0.0;
  return surface.emissive + vec3<f32>(_u);
}
`;

export function writeHalfTexture(
  device: RhiDevice,
  tex: RhiTexture,
  w: number,
  h: number,
  fn: (x: number, y: number) => Rgba,
): void {
  const u16 = new Uint16Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = fn(x, y);
      const o = (y * w + x) * 4;
      u16[o] = halfFloat.f32ToF16(c[0]);
      u16[o + 1] = halfFloat.f32ToF16(c[1]);
      u16[o + 2] = halfFloat.f32ToF16(c[2]);
      u16[o + 3] = halfFloat.f32ToF16(c[3]);
    }
  }
  device.queue
    .writeTexture(
      { texture: tex },
      new Uint8Array(u16.buffer),
      { bytesPerRow: w * 8, rowsPerImage: h },
      { width: w, height: h },
    )
    .unwrap();
}

export function writeU8Texture(
  device: RhiDevice,
  tex: RhiTexture,
  w: number,
  h: number,
  fn: (x: number, y: number) => readonly [number, number, number, number],
): void {
  const u8 = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = fn(x, y);
      const o = (y * w + x) * 4;
      u8[o] = Math.max(0, Math.min(255, Math.round(c[0])));
      u8[o + 1] = Math.max(0, Math.min(255, Math.round(c[1])));
      u8[o + 2] = Math.max(0, Math.min(255, Math.round(c[2])));
      u8[o + 3] = Math.max(0, Math.min(255, Math.round(c[3])));
    }
  }
  device.queue
    .writeTexture(
      { texture: tex },
      u8,
      { bytesPerRow: w * 4, rowsPerImage: h },
      { width: w, height: h },
    )
    .unwrap();
}

export async function readBufferBytes(buf: RhiBuffer): Promise<Uint8Array> {
  const m = (await buf.mapAsync(1)).unwrap();
  const out = new Uint8Array(m.getMappedRange().unwrap().slice(0));
  m.unmap();
  return out;
}

export async function runMeasureLerpClampLab(
  dev: RhiDevice,
  opts: {
    readonly width: number;
    readonly height: number;
    readonly thinEnabled?: boolean;
    readonly clampedInputAt: (x: number, y: number) => Rgba;
    readonly clampedHistoryAt: (x: number, y: number) => Rgba;
    readonly relaxAt: (x: number, y: number) => number;
  },
): Promise<{
  readonly energyAt: (x: number, y: number) => Rgba;
  readonly deltaAt: (x: number, y: number) => Rgba;
}> {
  const { width: w, height: h } = opts;
  const prog = createTemporalUpscalerProgram(
    {
      runtime: {
        device: dev,
        immediateShaderModuleFactory: {
          createShaderModule: (d) => webgpu.createShaderModuleImmediate(dev, d),
        },
      },
    },
    'measure',
  );
  const mk = (label: string) => {
    const t = dev
      .createTexture({
        label,
        size: { width: w, height: h },
        format: 'rgba16float',
        usage: 1 | 2 | 4 | 8,
      })
      .unwrap();
    return { t, view: dev.createTextureView(t, {}).unwrap() };
  };
  const tIn = mk('m-in');
  const tCi = mk('m-ci');
  const tCh = mk('m-ch');
  const tMo = mk('m-mo');
  const tEn = mk('m-en');
  const tDe = mk('m-de');
  writeHalfTexture(dev, tIn.t, w, h, (x, y) => {
    const c = opts.clampedInputAt(x, y);
    return [
      Math.sqrt(Math.max(c[0], 0)),
      Math.sqrt(Math.max(c[1], 0)),
      Math.sqrt(Math.max(c[2], 0)),
      1,
    ];
  });
  writeHalfTexture(dev, tCi.t, w, h, opts.clampedInputAt);
  writeHalfTexture(dev, tCh.t, w, h, opts.clampedHistoryAt);
  writeHalfTexture(dev, tMo.t, w, h, (x, y) => [0, opts.relaxAt(x, y), 0, 0]);

  const pBuf = dev
    .createBuffer({ label: 'm-p', size: TEMPORAL_UPSCALER_PARAMS_BYTES, usage: 64 | 8 })
    .unwrap();
  const pb = new ArrayBuffer(TEMPORAL_UPSCALER_PARAMS_BYTES);
  const pf = new Float32Array(pb);
  const pu = new Uint32Array(pb);
  pf[4] = w;
  pf[5] = h;
  pf[6] = w;
  pf[7] = h;
  pu[8] = 1;
  pu[9] = 1;
  pu[78] = opts.thinEnabled === false ? 0 : 4;
  dev.queue.writeBuffer(pBuf, 0, new Uint8Array(pb)).unwrap();

  const rowBytes = Math.ceil((w * 8) / 256) * 256;
  const rbEn = dev.createBuffer({ label: 'rb-en', size: rowBytes * h, usage: 8 | 1 }).unwrap();
  const rbDe = dev.createBuffer({ label: 'rb-de', size: rowBytes * h, usage: 8 | 1 }).unwrap();
  const bg = dev
    .createBindGroup({
      layout: prog.layout,
      entries: [
        { binding: 0, resource: { kind: 'textureView', value: tIn.view } },
        { binding: 1, resource: { kind: 'textureView', value: tCi.view } },
        { binding: 2, resource: { kind: 'textureView', value: tCh.view } },
        { binding: 3, resource: { kind: 'textureView', value: tMo.view } },
        { binding: 4, resource: { kind: 'sampler', value: prog.sampler } },
        { binding: 5, resource: { kind: 'buffer', value: { buffer: pBuf } } },
        { binding: 6, resource: { kind: 'textureView', value: tEn.view } },
        { binding: 7, resource: { kind: 'textureView', value: tDe.view } },
      ],
    })
    .unwrap();
  const enc = dev.createCommandEncoder().unwrap();
  const cp = enc.beginComputePass({});
  cp.setPipeline(prog.pipeline);
  cp.setBindGroup(0, bg);
  cp.dispatchWorkgroups(Math.ceil(w / 16), Math.ceil(h / 16));
  cp.end();
  enc.copyTextureToBuffer(
    { texture: tEn.t },
    { buffer: rbEn, bytesPerRow: rowBytes, rowsPerImage: h },
    { width: w, height: h },
  );
  enc.copyTextureToBuffer(
    { texture: tDe.t },
    { buffer: rbDe, bytesPerRow: rowBytes, rowsPerImage: h },
    { width: w, height: h },
  );
  dev.queue.submit([enc.finish().unwrap()]).unwrap();

  const enBytes = await readBufferBytes(rbEn);
  const deBytes = await readBufferBytes(rbDe);
  dev.destroyBuffer(rbEn).unwrap();
  dev.destroyBuffer(rbDe).unwrap();
  dev.destroyBuffer(pBuf).unwrap();
  for (const x of [tIn, tCi, tCh, tMo, tEn, tDe]) dev.destroyTexture(x.t).unwrap();

  const decode = (bytes: Uint8Array, x: number, y: number): Rgba => {
    const row = new Uint16Array(bytes.buffer, bytes.byteOffset + y * rowBytes, w * 4);
    const o = x * 4;
    return [
      halfFloat.f16ToF32(row[o] ?? 0),
      halfFloat.f16ToF32(row[o + 1] ?? 0),
      halfFloat.f16ToF32(row[o + 2] ?? 0),
      halfFloat.f16ToF32(row[o + 3] ?? 0),
    ];
  };
  return {
    energyAt: (x, y) => decode(enBytes, x, y),
    deltaAt: (x, y) => decode(deBytes, x, y),
  };
}

export async function runWeightRelaxationLab(
  dev: RhiDevice,
  opts: {
    readonly opaqueRgb: readonly [number, number, number];
    readonly transRgba: Rgba;
    readonly initialWeight: number;
    readonly isClusterHole: boolean;
    readonly initialCoverageByte: number;
    readonly useIntensityLine?: boolean;
    readonly useTranslucencyBit?: boolean;
    readonly ignoreTranslucencyFault?: boolean;
  },
): Promise<{
  readonly relaxedByte: number;
  readonly relaxedWeight: number;
  readonly outClusterHole: boolean;
  readonly coverageByte: number;
}> {
  const mod = webgpu
    .createShaderModuleImmediate(dev, {
      label: 'wr-mod',
      code: TEMPORAL_UPSCALER_WEIGHT_RELAXATION_WGSL,
    })
    .unwrap();
  const bgl = dev
    .createBindGroupLayout({
      label: 'wr-bgl',
      entries: [
        {
          binding: 0,
          visibility: 4,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: 4,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 2,
          visibility: 4,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 3,
          visibility: 4,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        { binding: 4, visibility: 4, buffer: { type: 'uniform' } },
        {
          binding: 5,
          visibility: 4,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
        },
        {
          binding: 6,
          visibility: 4,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
        },
      ],
    })
    .unwrap();
  const layout = dev.createPipelineLayout({ label: 'wr-pl', bindGroupLayouts: [bgl] }).unwrap();
  const pipeline = dev
    .createComputePipeline({
      label: 'wr-pipe',
      layout,
      compute: { module: mod, entryPoint: 'temporal_upscaler_weight_relaxation' },
    })
    .unwrap();

  const mk16 = (l: string) => {
    const t = dev
      .createTexture({
        label: l,
        size: { width: 4, height: 4 },
        format: 'rgba16float',
        usage: 1 | 2 | 4,
      })
      .unwrap();
    return { t, view: dev.createTextureView(t, {}).unwrap() };
  };
  const mk8 = (l: string) => {
    const t = dev
      .createTexture({
        label: l,
        size: { width: 4, height: 4 },
        format: 'rgba8unorm',
        usage: 1 | 2 | 4 | 8,
      })
      .unwrap();
    return { t, view: dev.createTextureView(t, {}).unwrap() };
  };
  const op = mk16('wr-op');
  const tr = mk16('wr-tr');
  const thIn = mk8('wr-th-in');
  const cvIn = mk8('wr-cv-in');
  const thOut = mk8('wr-th-out');
  const cvOut = mk8('wr-cv-out');

  writeHalfTexture(dev, op.t, 4, 4, () => [
    opts.opaqueRgb[0],
    opts.opaqueRgb[1],
    opts.opaqueRgb[2],
    1,
  ]);
  writeHalfTexture(dev, tr.t, 4, 4, () => opts.transRgba);
  const encInit =
    ((Math.floor(Math.max(0, Math.min(1, opts.initialWeight)) * 127) << 1) |
      (opts.isClusterHole ? 1 : 0)) &
    255;
  writeU8Texture(dev, thIn.t, 4, 4, () => [encInit, 255, 3, 0]);
  writeU8Texture(dev, cvIn.t, 4, 4, () => [opts.initialCoverageByte, 128, 255, 0]);

  const pBuf = dev
    .createBuffer({ label: 'wr-p', size: TEMPORAL_UPSCALER_THIN_PARAMS_BYTES, usage: 64 | 8 })
    .unwrap();
  const pb = new ArrayBuffer(TEMPORAL_UPSCALER_THIN_PARAMS_BYTES);
  const pu = new Uint32Array(pb);
  const pi = new Int32Array(pb);
  const pf = new Float32Array(pb);
  pu[0] = 4;
  pu[1] = 4;
  pu[2] = 4;
  pu[3] = 4;
  let flags = 1 | 8 | 16 | 256; // historyValid | hasSepTrans | hasMatInput | hasSepOpaque
  if (opts.useIntensityLine !== false) flags |= 2;
  if (opts.useTranslucencyBit !== false) flags |= 4;
  if (opts.ignoreTranslucencyFault === true) flags |= 128;
  pu[6] = flags;
  pf[18] = 0.6;
  pf[19] = 1.0;
  pi[20] = 0;
  pi[21] = 0;
  pi[22] = 4;
  pi[23] = 4;
  dev.queue.writeBuffer(pBuf, 0, new Uint8Array(pb)).unwrap();

  const rbTh = dev.createBuffer({ label: 'rb-th', size: 256 * 4, usage: 8 | 1 }).unwrap();
  const rbCv = dev.createBuffer({ label: 'rb-cv', size: 256 * 4, usage: 8 | 1 }).unwrap();
  const bg = dev
    .createBindGroup({
      layout: bgl,
      entries: [
        { binding: 0, resource: { kind: 'textureView', value: op.view } },
        { binding: 1, resource: { kind: 'textureView', value: tr.view } },
        { binding: 2, resource: { kind: 'textureView', value: thIn.view } },
        { binding: 3, resource: { kind: 'textureView', value: cvIn.view } },
        { binding: 4, resource: { kind: 'buffer', value: { buffer: pBuf } } },
        { binding: 5, resource: { kind: 'textureView', value: thOut.view } },
        { binding: 6, resource: { kind: 'textureView', value: cvOut.view } },
      ],
    })
    .unwrap();
  const enc = dev.createCommandEncoder().unwrap();
  const cp = enc.beginComputePass({});
  cp.setPipeline(pipeline);
  cp.setBindGroup(0, bg);
  cp.dispatchWorkgroups(1, 1);
  cp.end();
  enc.copyTextureToBuffer(
    { texture: thOut.t },
    { buffer: rbTh, bytesPerRow: 256, rowsPerImage: 4 },
    { width: 4, height: 4 },
  );
  enc.copyTextureToBuffer(
    { texture: cvOut.t },
    { buffer: rbCv, bytesPerRow: 256, rowsPerImage: 4 },
    { width: 4, height: 4 },
  );
  dev.queue.submit([enc.finish().unwrap()]).unwrap();

  const thBytes = await readBufferBytes(rbTh);
  const cvBytes = await readBufferBytes(rbCv);
  dev.destroyBuffer(rbTh).unwrap();
  dev.destroyBuffer(rbCv).unwrap();
  dev.destroyBuffer(pBuf).unwrap();
  for (const x of [op, tr, thIn, cvIn, thOut, cvOut]) dev.destroyTexture(x.t).unwrap();

  const relaxedByte = thBytes[256 + 4] ?? 0;
  const coverageByte = cvBytes[256 + 4] ?? 0;
  return {
    relaxedByte,
    relaxedWeight: (relaxedByte >>> 1) / 127.0,
    outClusterHole: (relaxedByte & 1) !== 0,
    coverageByte,
  };
}

export type TestThinGeometryFaultMode =
  | 'none'
  | 'zero-coverage'
  | 'zero-coverage-keep-class'
  | 'permanent-relaxation'
  | 'ignore-translucency'
  | 'corrupt-tile-overscan';

export function patchWgslForTestThinFault(
  code: string,
  fault: TestThinGeometryFaultMode | undefined,
): string {
  if (!fault || fault === 'none') return code;
  if (fault === 'zero-coverage') {
    if (code.includes('fn temporal_upscaler_measure_coverage')) {
      return code.replace(
        'vec4<f32>(cov, f32(matClass) * (1.0 / 255.0), select(0.0, 1.0, isUnclassified), 1.0)',
        'vec4<f32>(0.0, 0.0, 0.0, 1.0)',
      );
    }
    return code;
  }
  if (fault === 'zero-coverage-keep-class') {
    if (code.includes('fn temporal_upscaler_measure_coverage')) {
      return code.replace(
        '  let cov = temporalUpscalerEncodeThinMaterialCoverage(flag);',
        '  let cov = 0.0;',
      );
    }
    return code;
  }
  if (fault === 'ignore-translucency') {
    let out = code;
    if (out.includes('fn temporal_upscaler_detect_thin_geometry')) {
      out = out.replace('  if (useTrans) {', '  if (false) {');
    }
    if (out.includes('fn temporal_upscaler_weight_relaxation')) {
      out = out.replace('  if (!hasSepTrans) {', '  if (true) {');
    }
    return out;
  }
  if (fault === 'permanent-relaxation') {
    if (code.includes('fn temporal_upscaler_detect_thin_geometry')) {
      return code.replace(
        '  let regularPass = workgroupUniformLoad(&wgRegularUniform) != 0u;',
        `  if (true) {
    if (all(id.xy < thinParams.inputSize)) {
      let ownMat = textureLoad(currentCoverageTex, clamp(pixel, vec2<i32>(0), maxIn), 0).g;
      let moving = textureLoad(dilateEdgeTex, clamp(pixel, vec2<i32>(0), maxIn), 0).a;
      let enc = temporalUpscalerEncodeThinGeometry(1.0, true);
      let dither = temporalUpscalerInterleavedGradientNoise(vec2<f32>(pixel), thinParams.frameRandom);
      let encCov = temporalUpscalerEncodeCoverageByte(1.0, false, dither, useLine, useTrans);
      textureStore(thinGeometryOut, pixel, vec4<f32>(f32(enc) * (1.0 / 255.0), 1.0, ownMat, moving));
      textureStore(historyCoverageOut, pixel, vec4<f32>(encCov, 1.0, 1.0, 0.0));
    }
    return;
  }
  let regularPass = workgroupUniformLoad(&wgRegularUniform) != 0u;`,
      );
    }
    return code;
  }
  if (fault === 'corrupt-tile-overscan') {
    const anchor = '  let p = clamp(tileOrigin + vec2<i32>(lx, ly), vec2<i32>(0), maxIn);';
    if (code.includes(anchor)) {
      return code.replace(
        anchor,
        `${anchor}
  if (lx < 8 || lx >= 24 || ly < 8 || ly >= 24) {
    dtCov[n] = 0u;
    dtAux[n] = 0u;
    dtScratch[n] = 0u;
    return;
  }`,
      );
    }
    return code;
  }
  return code;
}

export function installTestOnlyThinFaultShaderPatch(
  dev: GPUDevice,
  fault: TestThinGeometryFaultMode | undefined,
): void {
  if (!fault || fault === 'none') return;
  const orig = dev.createShaderModule.bind(dev);
  dev.createShaderModule = ((desc: GPUShaderModuleDescriptor) =>
    orig({
      ...desc,
      code: patchWgslForTestThinFault(desc.code, fault),
    })) as typeof dev.createShaderModule;
}

export type HostThinMaterialKind =
  | 'unlit'
  | 'default-lit'
  | 'two-sided-foliage'
  | 'hair'
  | 'unclassified-custom';

export interface HostThinScenarioOptions {
  readonly kind: HostThinMaterialKind;
  readonly shadingRange?: TemporalUpscalerThinGeometryShadingRange;
  readonly renderPath?: 'forward' | 'deferred';
  readonly compactGbuffer?: boolean;
  readonly thinGeometryDetection?: boolean;
  readonly faultInjection?: TestThinGeometryFaultMode;
  readonly hasPixelAnimation?: boolean;
  readonly glassOverlay?: {
    readonly transRgba: Rgba;
    readonly opaqueRgb?: readonly [number, number, number];
  };
  readonly warmupFrames?: number;
}

export interface HostThinScenarioResult {
  readonly inspect: TemporalUpscalerThinGeometryInspection;
  readonly passLabels: readonly string[];
  readonly centerMatCode: number | null;
  readonly centerMatCoverage: number | null;
  readonly borderRelaxWeight: number;
  readonly borderHistoryCoverage: number | null;
  readonly borderHadTranslucency: boolean | null;
  readonly borderClampMinFactor: number | null;
  readonly centerFinalRgb: readonly [number, number, number];
}

function createScenarioMaterial(
  kind: HostThinMaterialKind,
  hasPixelAnimation: boolean,
  assets: ReturnType<typeof createShaderAwareRegistry>['base'],
  registerCustomMaterial: ReturnType<typeof createShaderAwareRegistry>['registerCustomMaterial'],
) {
  if (hasPixelAnimation) {
    return registerCustomMaterial(
      Materials.surface({
        shadingModel: 'two-sided-foliage',
        surfaceModule: 'stage235::animated_foliage',
        parameters: [{ name: 'hasPixelAnimation', type: 'f32', default: 1.0 }],
        values: { hasPixelAnimation: 1.0 },
      }),
    );
  }
  if (kind === 'unclassified-custom') {
    return registerCustomMaterial(
      Materials.standard({
        surfaceModule: 'stage235::unclassified_finish',
        parameters: [{ name: 'gain', type: 'f32', default: 1.0 }],
        values: { gain: 1.0 },
      }),
    );
  }
  const mat: MaterialAsset =
    kind === 'unlit'
      ? Materials.unlit([0.9, 0.9, 0.9, 1])
      : kind === 'default-lit'
        ? Materials.standard({ baseColor: [0.9, 0.9, 0.9, 1], roughness: 0.8 })
        : kind === 'hair'
          ? Materials.surface({
              shadingModel: 'hair',
              baseColor: [0.9, 0.9, 0.9, 1],
              roughness: 0.8,
            })
          : Materials.surface({
              shadingModel: 'two-sided-foliage',
              baseColor: [0.9, 0.9, 0.9, 1],
              roughness: 0.8,
            });
  return assets.create(mat).unwrap();
}

function installScenarioGlassOverlay(
  host: KernelRenderHost,
  glassOverlay: NonNullable<HostThinScenarioOptions['glassOverlay']>,
): void {
  const hostAssets = (
    host as unknown as {
      readonly assets: {
        createTexture: (desc: Record<string, unknown>, data: Uint8Array) => { unwrap(): TextureId };
      };
    }
  ).assets;
  const px = 32 * 32;
  const opq = new Uint16Array(px * 4);
  const trn = new Uint16Array(px * 4);
  const opRgb = glassOverlay.opaqueRgb ?? [0.15, 0.15, 0.15];
  const trRgba = glassOverlay.transRgba;
  for (let i = 0; i < px; i++) {
    opq[i * 4] = halfFloat.f32ToF16(opRgb[0]);
    opq[i * 4 + 1] = halfFloat.f32ToF16(opRgb[1]);
    opq[i * 4 + 2] = halfFloat.f32ToF16(opRgb[2]);
    opq[i * 4 + 3] = halfFloat.f32ToF16(1.0);
    trn[i * 4] = halfFloat.f32ToF16(trRgba[0]);
    trn[i * 4 + 1] = halfFloat.f32ToF16(trRgba[1]);
    trn[i * 4 + 2] = halfFloat.f32ToF16(trRgba[2]);
    trn[i * 4 + 3] = halfFloat.f32ToF16(trRgba[3]);
  }
  const opTex = hostAssets
    .createTexture(
      { width: 32, height: 32, format: TEXTURE_FORMAT_RGBA16_FLOAT, usage: 6, label: 'g-op' },
      new Uint8Array(opq.buffer),
    )
    .unwrap();
  const trTex = hostAssets
    .createTexture(
      { width: 32, height: 32, format: TEXTURE_FORMAT_RGBA16_FLOAT, usage: 6, label: 'g-tr' },
      new Uint8Array(trn.buffer),
    )
    .unwrap();
  host
    .installKernelFeature({
      name: 'stage235.glass.overlay',
      stage: 'before-post',
      before: ['kernel.temporalUpscaler'],
      enabled: true,
      install(b, targets) {
        const t1 = b.importTexture('g-tr-i', { format: 'rgba16float' }, () => trTex);
        const t2 = b.importTexture('g-op-i', { format: 'rgba16float' }, () => opTex);
        if (!t1.ok) return t1;
        if (!t2.ok) return t2;
        targets.setExtra?.(TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY, t1.value);
        targets.setExtra?.(TEMPORAL_UPSCALER_SEPARATE_OPAQUE_COLOR_EXTRA_KEY, t2.value);
        return ok(undefined);
      },
    })
    .unwrap();
}

function spawnThinScenarioBackdropAndSlat(
  world: World,
  opts: HostThinScenarioOptions,
  assets: AssetRegistry,
  registerCustomMaterial: (mat: MaterialAsset) => AssetHandle,
): void {
  const bg = assets.create(createBoxGeometry(8, 8, 0.2).unwrap()).unwrap();
  const slat = assets.create(createBoxGeometry(0.14, 4.0, 0.1).unwrap()).unwrap();
  const bgMat =
    opts.renderPath === 'deferred' && opts.kind !== 'unlit'
      ? Materials.standard({ baseColor: [0.005, 0.005, 0.006, 1], roughness: 0.9 })
      : Materials.unlit([0.004, 0.004, 0.005, 1]);
  world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([0, 0, -2.0]) } },
      { component: MeshFilter, data: { assetHandle: bg } },
      { component: MeshRenderer, data: { materials: [assets.create(bgMat).unwrap()] } },
    )
    .unwrap();
  const matHandle = createScenarioMaterial(
    opts.kind,
    opts.hasPixelAnimation === true,
    assets,
    registerCustomMaterial,
  );
  world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([0.072, 0, 0]) } },
      { component: MeshFilter, data: { assetHandle: slat } },
      { component: MeshRenderer, data: { materials: [matHandle] } },
    )
    .unwrap();
}

export async function runHostThinMaterialScenario(
  opts: HostThinScenarioOptions,
): Promise<HostThinScenarioResult> {
  let recorder: RecorderAttachment | undefined;
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
    async deviceCreated(dev) {
      recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      installTestOnlyThinFaultShaderPatch(dev, opts.faultInjection);
    },
  });
  if (!recorder) throw new Error('Expected Dawn recorder');
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba16float',
  }).unwrap();
  const {
    base: assets,
    proxy,
    registerCustomMaterial,
  } = createShaderAwareRegistry({
    'stage235::animated_foliage': CUSTOM_ANIMATED_FOLIAGE_WGSL,
    'stage235::unclassified_finish': UNCLASSIFIED_FINISH_SURFACE_WGSL,
  });
  const world = new World({ assets: proxy });
  try {
    const temporalUpscaler = host
      .enableTemporalUpscaler({
        renderScale: 1.0,
        thinGeometryDetection: opts.thinGeometryDetection ?? true,
        ...(opts.shadingRange === undefined ? {} : { thinGeometryShadingRange: opts.shadingRange }),
      })
      .unwrap();

    if (opts.glassOverlay !== undefined) {
      installScenarioGlassOverlay(host, opts.glassOverlay);
    }

    spawnThinScenarioBackdropAndSlat(world, opts, assets, registerCustomMaterial);
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0, 0, -1]),
          color: new Float32Array([1, 1, 1]),
          intensity: 6.28,
        },
      })
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([0, 0, 4]),
            quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
            tonemap: TONEMAP_NONE,
            exposure: 1.0,
          },
        },
      )
      .unwrap();
    propagateTransforms(world);

    const renderOpts = {
      width: 32,
      height: 32,
      ...(opts.renderPath === 'deferred'
        ? { renderPath: 'deferred' as const, compactGbuffer: opts.compactGbuffer === true }
        : {}),
    };
    const warm = opts.warmupFrames ?? 1;
    for (let f = 0; f < warm; f++) {
      host.renderWorld(world, renderOpts).unwrap();
    }
    await native.queue.onSubmittedWorkDone();
    const pendingTape = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();
    host.renderWorld(world, renderOpts).unwrap();
    await native.queue.onSubmittedWorkDone();
    (await recorder.frameBoundary()).unwrap();
    const tapeBytes = (await pendingTape).unwrap().bytes;
    const tape = decodeTape(tapeBytes).unwrap();
    const passLabels = summarizePasses(buildFrameModel(tape)).map((p) => p.label ?? '');

    const grid = await captureHostGrid(native, recorder, () => {
      host.renderWorld(world, renderOpts).unwrap();
    });
    const centerTrace = traceSinglePixelOnGrid(grid, undefined, warm + 1, 'primary', 16, 16);
    const leftTrace = traceSinglePixelOnGrid(grid, undefined, warm + 1, 'primary', 15, 16);
    const rightTrace = traceSinglePixelOnGrid(grid, undefined, warm + 1, 'primary', 17, 16);
    const borderTrace =
      (leftTrace.stage235?.historyRelaxationWeight ?? 0) >=
      (rightTrace.stage235?.historyRelaxationWeight ?? 0)
        ? leftTrace
        : rightTrace;

    const finalVal = centerTrace.finalBlend.finalOutputColor.value ?? [0, 0, 0];
    return {
      inspect: temporalUpscaler.inspectThinGeometry(),
      passLabels,
      centerMatCode: centerTrace.stage235?.materialClassCode ?? null,
      centerMatCoverage: centerTrace.stage235?.encodedMaterialCoverage ?? null,
      borderRelaxWeight: Math.max(
        centerTrace.stage235?.historyRelaxationWeight ?? 0,
        borderTrace.stage235?.historyRelaxationWeight ?? 0,
      ),
      borderHistoryCoverage: borderTrace.stage235?.updatedHistoryCoverage ?? null,
      borderHadTranslucency: borderTrace.stage235?.hadTranslucencyBit ?? null,
      borderClampMinFactor: borderTrace.stage235?.clampMinFactor ?? null,
      centerFinalRgb: finalVal,
    };
  } finally {
    recorder.dispose();
    host.dispose();
    kernel.dispose();
    native.destroy();
  }
}

export interface MatchedPhaseSeamResult {
  readonly maxWeightDiff: number;
  readonly maxCoverageDiff: number;
  readonly interiorPeakWeight: number;
  readonly seamPeakWeight: number;
}

export async function runMatchedPhaseWorkgroupSeamExperiment(
  faultMode: TestThinGeometryFaultMode = 'none',
): Promise<MatchedPhaseSeamResult> {
  let recorder: RecorderAttachment | undefined;
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
    async deviceCreated(dev) {
      recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      installTestOnlyThinFaultShaderPatch(dev, faultMode);
    },
  });
  if (!recorder) throw new Error('Expected Dawn recorder');
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba16float',
  }).unwrap();
  const { base: assets, proxy } = createShaderAwareRegistry({});
  const world = new World({ assets: proxy });
  try {
    host
      .enableTemporalUpscaler({
        renderScale: 1.0,
        thinGeometryDetection: true,
        thinGeometryShadingRange: 'foliage',
      })
      .unwrap();
    const bgMesh = assets.create(createBoxGeometry(8, 8, 0.2).unwrap()).unwrap();
    // On plane z=0 with camera at z=4 and fov=60 deg over 32x32, clip.w = 4 is constant so screenX is strictly linear in worldX:
    // pxSize = (2 * 4 * tan(30 deg)) / 32 = 0.1443375673. Shifting by -8 * pxSize places Bar A at identical subpixel phase inside Tile 0 (x=7|8) as Bar B across the 16x16 workgroup seam (x=15|16).
    const pxSize = (8 * Math.tan(Math.PI / 6)) / 32;
    const barMesh = assets.create(createBoxGeometry(0.14, 2.8, 0.001).unwrap()).unwrap();
    const bgMat = assets.create(Materials.unlit([0.004, 0.004, 0.005, 1])).unwrap();
    const folMat = assets
      .create(
        Materials.surface({
          shadingModel: 'two-sided-foliage',
          baseColor: [0.9, 0.9, 0.9, 1],
          roughness: 1.0,
          reflectance: 0.0,
        }),
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, -2.0]) } },
        { component: MeshFilter, data: { assetHandle: bgMesh } },
        { component: MeshRenderer, data: { materials: [bgMat] } },
      )
      .unwrap();
    for (const wx of [0.072 - 8 * pxSize, 0.072]) {
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([wx, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: barMesh } },
          { component: MeshRenderer, data: { materials: [folMat] } },
        )
        .unwrap();
    }
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0, 0, -1]),
          color: new Float32Array([1, 1, 1]),
          intensity: 6.28,
        },
      })
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([0, 0, 4]),
            quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
            tonemap: TONEMAP_NONE,
            exposure: 1.0,
          },
        },
      )
      .unwrap();
    propagateTransforms(world);

    for (let f = 0; f < 8; f++) {
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
    }
    const grid = await captureHostGrid(native, recorder, () => {
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
    });

    let maxWeightDiff = 0;
    let maxCoverageDiff = 0;
    let interiorPeakWeight = 0;
    let seamPeakWeight = 0;
    for (const y of [10, 12, 14, 15, 16, 18, 20]) {
      for (const dx of [-2, -1, 0, 1]) {
        const trInt = traceSinglePixelOnGrid(grid, undefined, 8, 'primary', 8 + dx, y).stage235;
        const trSeam = traceSinglePixelOnGrid(grid, undefined, 8, 'primary', 16 + dx, y).stage235;
        const wInt = trInt?.historyRelaxationWeight ?? 0;
        const wSeam = trSeam?.historyRelaxationWeight ?? 0;
        const cInt = trInt?.updatedHistoryCoverage ?? 0;
        const cSeam = trSeam?.updatedHistoryCoverage ?? 0;
        interiorPeakWeight = Math.max(interiorPeakWeight, wInt);
        seamPeakWeight = Math.max(seamPeakWeight, wSeam);
        maxWeightDiff = Math.max(maxWeightDiff, Math.abs(wInt - wSeam));
        maxCoverageDiff = Math.max(maxCoverageDiff, Math.abs(cInt - cSeam));
      }
    }
    return { maxWeightDiff, maxCoverageDiff, interiorPeakWeight, seamPeakWeight };
  } finally {
    recorder.dispose();
    host.dispose();
    kernel.dispose();
    native.destroy();
  }
}

export interface LocalGlassSampleSnapshot {
  readonly frame: number;
  readonly phase: 'enter' | 'occlude' | 'exit' | 'post-exit';
  readonly targetMatCode: number | null;
  readonly targetCoverage: number | null;
  readonly targetHadTrans: boolean | null;
  readonly targetWeight: number | null;
  readonly targetClampMinFactor: number | null;
  readonly targetClampEnergyR: number | null;
  readonly targetFinalRgb: readonly [number, number, number];
  readonly controlMatCode: number | null;
  readonly controlCoverage: number | null;
  readonly controlHadTrans: boolean | null;
  readonly controlWeight: number | null;
  readonly controlFinalRgb: readonly [number, number, number];
}

function buildLocalRectTransTextureBytes(
  width: number,
  height: number,
  rect: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  },
  transRgba: Rgba,
): Uint8Array {
  const f16 = new Uint16Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inside = x >= rect.minX && x < rect.maxX && y >= rect.minY && y < rect.maxY;
      const rgba: Rgba = inside ? transRgba : [0, 0, 0, 1];
      const o = (y * width + x) * 4;
      f16[o] = halfFloat.f32ToF16(rgba[0]);
      f16[o + 1] = halfFloat.f32ToF16(rgba[1]);
      f16[o + 2] = halfFloat.f32ToF16(rgba[2]);
      f16[o + 3] = halfFloat.f32ToF16(rgba[3]);
    }
  }
  return new Uint8Array(f16.buffer);
}

const LOCAL_GLASS_COMPOSE_WGSL = `
@group(0) @binding(0) var opaqueTex: texture_2d<f32>;
@group(0) @binding(1) var transTex: texture_2d<f32>;
@group(0) @binding(2) var outTex: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn compose_local_glass(@builtin(global_invocation_id) id: vec3<u32>) {
  let dims = textureDimensions(opaqueTex);
  if (any(id.xy >= dims)) {
    return;
  }
  let p = vec2<i32>(id.xy);
  let op = textureLoad(opaqueTex, p, 0);
  let tr = textureLoad(transTex, p, 0);
  textureStore(outTex, p, vec4<f32>(op.rgb * tr.a + tr.rgb, op.a));
}
`;

function summarizePatchMaterialAndCoverage(
  grid: Awaited<ReturnType<typeof captureHostGrid>>,
  frame: number,
  xy: readonly [number, number],
): { readonly matCode: number | null; readonly maxCov: number } {
  let matCode =
    traceSinglePixelOnGrid(grid, undefined, frame, 'primary', xy[0], xy[1]).stage235
      ?.materialClassCode ?? null;
  let maxCov = 0;
  for (let dx = -1; dx <= 1; dx++) {
    const nb = traceSinglePixelOnGrid(grid, undefined, frame, 'primary', xy[0] + dx, xy[1]);
    if (nb.stage235?.materialClassCode === 3) matCode = 3;
    maxCov = Math.max(maxCov, nb.stage235?.updatedHistoryCoverage ?? 0);
  }
  return { matCode, maxCov };
}

function buildLocalGlassSampleSnapshot(
  grid: Awaited<ReturnType<typeof captureHostGrid>>,
  frame: number,
  phase: LocalGlassSampleSnapshot['phase'],
  targetXY: readonly [number, number],
  ctrlXY: readonly [number, number],
): LocalGlassSampleSnapshot {
  const targetTr = traceSinglePixelOnGrid(
    grid,
    undefined,
    frame,
    'primary',
    targetXY[0],
    targetXY[1],
  );
  const ctrlTr = traceSinglePixelOnGrid(grid, undefined, frame, 'primary', ctrlXY[0], ctrlXY[1]);
  const tPatch = summarizePatchMaterialAndCoverage(grid, frame, targetXY);
  const cPatch = summarizePatchMaterialAndCoverage(grid, frame, ctrlXY);
  return {
    frame,
    phase,
    targetMatCode: tPatch.matCode,
    targetCoverage: tPatch.maxCov,
    targetHadTrans: targetTr.stage235?.hadTranslucencyBit ?? null,
    targetWeight: targetTr.stage235?.historyRelaxationWeight ?? null,
    targetClampMinFactor: targetTr.stage235?.clampMinFactor ?? null,
    targetClampEnergyR: targetTr.stage235?.clampBoxEnergyRgb?.[0] ?? null,
    targetFinalRgb: targetTr.finalBlend.finalOutputColor.value ?? [0, 0, 0],
    controlMatCode: cPatch.matCode,
    controlCoverage: cPatch.maxCov,
    controlHadTrans: ctrlTr.stage235?.hadTranslucencyBit ?? null,
    controlWeight: ctrlTr.stage235?.historyRelaxationWeight ?? null,
    controlFinalRgb: ctrlTr.finalBlend.finalOutputColor.value ?? [0, 0, 0],
  };
}

export async function runLocalGlassEnterOccludeExitTrajectory(
  faultMode: 'none' | 'ignore-translucency',
): Promise<readonly LocalGlassSampleSnapshot[]> {
  let recorder: RecorderAttachment | undefined;
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
    async deviceCreated(dev) {
      recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      installTestOnlyThinFaultShaderPatch(dev, faultMode);
    },
  });
  if (!recorder) throw new Error('Expected Dawn recorder');
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba16float',
  }).unwrap();
  const { base: assets, proxy } = createShaderAwareRegistry({});
  const world = new World({ assets: proxy });
  try {
    host
      .enableTemporalUpscaler({
        renderScale: 1.0,
        resurrection: false,
        thinGeometryDetection: true,
        thinGeometryShadingRange: 'foliage',
      })
      .unwrap();

    const hostAssets = (
      host as unknown as {
        readonly assets: {
          createTexture: (
            desc: Record<string, unknown>,
            data: Uint8Array,
          ) => { unwrap(): TextureId };
          registerShaderProgram: (desc: Record<string, unknown>) => { unwrap(): ShaderProgramId };
        };
      }
    ).assets;
    const glassRgba: Rgba = [0.85, 0.85, 0.85, 0.25];
    const texEnter = hostAssets
      .createTexture(
        {
          width: 32,
          height: 32,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: 6,
          label: 'glass-enter',
        },
        buildLocalRectTransTextureBytes(
          32,
          32,
          { minX: 1, minY: 16, maxX: 9, maxY: 27 },
          glassRgba,
        ),
      )
      .unwrap();
    const texOcclude = hostAssets
      .createTexture(
        {
          width: 32,
          height: 32,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: 6,
          label: 'glass-occlude',
        },
        buildLocalRectTransTextureBytes(
          32,
          32,
          { minX: 11, minY: 16, maxX: 22, maxY: 27 },
          glassRgba,
        ),
      )
      .unwrap();
    const texExit = hostAssets
      .createTexture(
        {
          width: 32,
          height: 32,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: 6,
          label: 'glass-exit',
        },
        buildLocalRectTransTextureBytes(
          32,
          32,
          { minX: 24, minY: 16, maxX: 31, maxY: 27 },
          glassRgba,
        ),
      )
      .unwrap();
    const composeProg = hostAssets
      .registerShaderProgram({
        code: LOCAL_GLASS_COMPOSE_WGSL,
        computeEntryPoint: 'compose_local_glass',
        layoutFamilyId: 0,
        label: 'stage235.compose-local-glass',
      })
      .unwrap();

    let activeTransTex: TextureId = texEnter;
    host
      .installKernelFeature({
        name: 'stage235.local-glass.overlay',
        stage: 'before-post',
        before: ['kernel.temporalUpscaler'],
        enabled: true,
        install(b, targets) {
          const preGlass = targets.currentColor ?? targets.sceneColor;
          const trRes = b.importTexture(
            'local-glass-tr',
            { format: 'rgba16float' },
            () => activeTransTex,
          );
          if (!trRes.ok) return trRes;
          const compRes = b.createTexture('local-glass-composited', { format: 'rgba16float' });
          if (!compRes.ok) return compRes;
          let bg: BindingSetId = 0 as BindingSetId;
          const passRes = b.addComputePass('stage235-compose-local-glass', {
            textureReads: [preGlass, trRes.value],
            textureWrites: [compRes.value],
            prepare(_f, res) {
              const set = res.beginBindingSet();
              res.bindTexture(set, 0, preGlass);
              res.bindTexture(set, 1, trRes.value);
              res.bindTexture(set, 2, compRes.value);
              bg = set.finish();
            },
            encode(pass) {
              pass.dispatch(composeProg, bg, 0, 0, 4, 4, 1);
            },
          });
          if (!passRes.ok) return passRes;
          targets.setExtra?.(TEMPORAL_UPSCALER_SEPARATE_OPAQUE_COLOR_EXTRA_KEY, preGlass);
          targets.setExtra?.(TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY, trRes.value);
          targets.setCurrentColor?.(compRes.value);
          return ok(undefined);
        },
      })
      .unwrap();

    const pxSize = (8 * Math.tan(Math.PI / 6)) / 32;
    const bgMesh = assets.create(createBoxGeometry(8, 8, 0.2).unwrap()).unwrap();
    // Foliage trellis with horizontal leaflets at y=7,11 (framing control (16,9)) and y=18,22 (framing target (16,20) inside glass [16,27)),
    // plus subpixel vertical filaments across x=15..17 that accumulate partial coverage (~0.35) and expose 3x3 missed-jitter holes on exit!
    const rungMesh = assets.create(createBoxGeometry(0.9, 0.13, 0.02).unwrap()).unwrap();
    const filamentMesh = assets.create(createBoxGeometry(0.052, 3.4, 0.02).unwrap()).unwrap();
    const bgMat = assets.create(Materials.unlit([0.004, 0.004, 0.005, 1])).unwrap();
    const folMat = assets
      .create(
        Materials.surface({
          shadingModel: 'two-sided-foliage',
          // two-sided foliage BTDF preserves 100% front DiffuseColor (no (1 - diffTrans) cut);
          // dark-green albedo keeps shaded foliage below the [0.85, 0.85, 0.85] glass overlay.
          baseColor: [0.25, 0.35, 0.2, 1],
          roughness: 0.85,
        }),
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, -2.0]) } },
        { component: MeshFilter, data: { assetHandle: bgMesh } },
        { component: MeshRenderer, data: { materials: [bgMat] } },
      )
      .unwrap();
    for (const row of [7, 11, 18, 22]) {
      const wy = (16 - (row + 0.5)) * pxSize;
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0.07, wy, 0]) } },
          { component: MeshFilter, data: { assetHandle: rungMesh } },
          { component: MeshRenderer, data: { materials: [folMat] } },
        )
        .unwrap();
    }
    for (const col of [15, 16, 17]) {
      const wx = (col + 0.62 - 16) * pxSize;
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([wx, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: filamentMesh } },
          { component: MeshRenderer, data: { materials: [folMat] } },
        )
        .unwrap();
    }
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0, 0, -1]),
          color: new Float32Array([1, 1, 1]),
          intensity: 6.28,
        },
      })
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([0, 0, 4]),
            quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
            tonemap: TONEMAP_NONE,
            exposure: 1.0,
          },
        },
      )
      .unwrap();
    propagateTransforms(world);

    const timeline: Array<{
      readonly frame: number;
      readonly phase: LocalGlassSampleSnapshot['phase'];
      readonly tex: TextureId;
      readonly capture: boolean;
    }> = [
      { frame: 0, phase: 'enter', tex: texEnter, capture: false },
      { frame: 1, phase: 'enter', tex: texEnter, capture: false },
      { frame: 2, phase: 'enter', tex: texEnter, capture: false },
      { frame: 3, phase: 'enter', tex: texEnter, capture: false },
      { frame: 4, phase: 'enter', tex: texEnter, capture: false },
      { frame: 5, phase: 'enter', tex: texEnter, capture: true },
      { frame: 6, phase: 'occlude', tex: texOcclude, capture: false },
      { frame: 7, phase: 'occlude', tex: texOcclude, capture: false },
      { frame: 8, phase: 'occlude', tex: texOcclude, capture: false },
      { frame: 9, phase: 'occlude', tex: texOcclude, capture: true },
      { frame: 10, phase: 'exit', tex: texExit, capture: true },
      { frame: 11, phase: 'post-exit', tex: texExit, capture: false },
      { frame: 12, phase: 'post-exit', tex: texExit, capture: false },
      { frame: 13, phase: 'post-exit', tex: texExit, capture: false },
      { frame: 14, phase: 'post-exit', tex: texExit, capture: false },
      { frame: 15, phase: 'post-exit', tex: texExit, capture: true },
    ];

    // Pick a deterministic cluster-hole sample inside [14..18] x [19..22] (and matched control in [8..11])
    // where current opaque scene on exit frame 10 is background (< 0.05) so glass ghosting is isolated cleanly!
    const targetXY: readonly [number, number] = [14, 20];
    const ctrlXY: readonly [number, number] = [14, 9];
    const capturedGrids: Array<{
      readonly step: (typeof timeline)[number];
      readonly grid: Awaited<ReturnType<typeof captureHostGrid>>;
    }> = [];
    for (const step of timeline) {
      activeTransTex = step.tex;
      if (!step.capture) {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        continue;
      }
      const grid = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      });
      // Fixed target (16,20) inside local glass band [16,27) vs control (16,9) outside on the exact same foliage stem.
      capturedGrids.push({ step, grid });
    }

    const snapshots = capturedGrids.map(({ step, grid }) =>
      buildLocalGlassSampleSnapshot(grid, step.frame, step.phase, targetXY, ctrlXY),
    );
    return snapshots;
  } finally {
    recorder.dispose();
    host.dispose();
    kernel.dispose();
    native.destroy();
  }
}

export interface SubpixelLineZeroCoverageResult {
  readonly hitFrameMatCode: number | null;
  readonly missedFrameIndex: number;
  readonly meanLineLuma: number;
  readonly minLineLuma: number;
  readonly brokenRowCount: number;
  readonly maxRelaxWeight: number;
  readonly maxClampMinFactor: number;
}

export async function runSubpixelLineZeroCoverageKeepClassComparison(
  faultMode: 'none' | 'zero-coverage-keep-class',
): Promise<SubpixelLineZeroCoverageResult> {
  let recorder: RecorderAttachment | undefined;
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
    async deviceCreated(dev) {
      recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      installTestOnlyThinFaultShaderPatch(dev, faultMode);
    },
  });
  if (!recorder) throw new Error('Expected Dawn recorder');
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba16float',
  }).unwrap();
  const { base: assets, proxy } = createShaderAwareRegistry({});
  const world = new World({ assets: proxy });
  try {
    host
      .enableTemporalUpscaler({
        renderScale: 1.0,
        resurrection: false,
        thinGeometryDetection: true,
        thinGeometryShadingRange: 'foliage',
      })
      .unwrap();
    const pxSize = (8 * Math.tan(Math.PI / 6)) / 32;
    const bgMesh = assets.create(createBoxGeometry(16, 16, 0.2).unwrap()).unwrap();
    // Moving branch assembly (dark co-moving bark card at z=-0.6m + subpixel foliage needles & leaf nodes at z=0.0m translating together at ~1.0 px/frame):
    // object motion sets IsMovingMask=1 (disabling static moire anti-flicker), while co-moving bark carries accurate reprojection velocity across missed-jitter holes!
    const barkCardMesh = assets.create(createBoxGeometry(2.4, 3.8, 0.04).unwrap()).unwrap();
    const nodeMesh = assets.create(createBoxGeometry(0.55, 0.13, 0.02).unwrap()).unwrap();
    const stemMesh = assets.create(createBoxGeometry(0.052, 3.4, 0.02).unwrap()).unwrap();
    const bgMat = assets.create(Materials.unlit([0.004, 0.004, 0.005, 1])).unwrap();
    const folMat = assets
      .create(
        Materials.surface({
          shadingModel: 'two-sided-foliage',
          baseColor: [0.92, 0.95, 0.88, 1],
          roughness: 0.8,
          // two-sided foliage BTDF uses d_ggx(..., 0.6) (a2=0.36); modest transmission keeps
          // grazing side edges (N.L=0) dark (< 0.02) on missed-jitter rows.
          diffuseTransmission: 0.2,
        }),
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, -2.5]) } },
        { component: MeshFilter, data: { assetHandle: bgMesh } },
        { component: MeshRenderer, data: { materials: [bgMat] } },
      )
      .unwrap();
    const movingParts: Array<{
      readonly ent: ReturnType<typeof world.spawn> extends { unwrap(): infer T } ? T : never;
      readonly baseX: number;
      readonly wy: number;
      readonly wz: number;
      readonly speedScale: number;
    }> = [];
    // At z=-0.6 (dist=4.6 vs z=0.0 dist=4.0), speedScale = 4.6/4.0 = 1.15 gives IDENTICAL 1.0 px/frame screen-space velocity for both bark and foliage!
    const barkEnt = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([-5 * pxSize * 1.15, 0, -0.6]) } },
        { component: MeshFilter, data: { assetHandle: barkCardMesh } },
        { component: MeshRenderer, data: { materials: [bgMat] } },
      )
      .unwrap();
    movingParts.push({ ent: barkEnt, baseX: 0, wy: 0, wz: -0.6, speedScale: 1.15 });
    for (const row of [4.5, 7.5, 10.5, 13.5, 16.5, 22.5]) {
      const wy = (16 - (row + 0.5)) * pxSize;
      const ent = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0.07, wy, 0]) } },
          { component: MeshFilter, data: { assetHandle: nodeMesh } },
          { component: MeshRenderer, data: { materials: [folMat] } },
        )
        .unwrap();
      movingParts.push({ ent, baseX: 0.07, wy, wz: 0, speedScale: 1.0 });
    }
    for (const col of [15, 16, 17]) {
      const baseX = (col + 0.62 - 16) * pxSize;
      const ent = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([baseX, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: stemMesh } },
          { component: MeshRenderer, data: { materials: [folMat] } },
        )
        .unwrap();
      movingParts.push({ ent, baseX, wy: 0, wz: 0, speedScale: 1.0 });
    }
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0, 0, -1]),
          color: new Float32Array([1, 1, 1]),
          intensity: 6.28,
        },
      })
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([0, 0, 4]),
            quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
            tonemap: TONEMAP_NONE,
            exposure: 1.0,
          },
        },
      )
      .unwrap();

    const setBranchPose = (f: number) => {
      const relFrame = f - 5;
      for (const part of movingParts) {
        const wx = part.baseX + relFrame * pxSize * part.speedScale;
        world.set(part.ent, Transform, { pos: new Float32Array([wx, part.wy, part.wz]) }).unwrap();
      }
      propagateTransforms(world);
    };

    for (let f = 0; f < 5; f++) {
      setBranchPose(f);
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
    }
    const chosenFrame = 5;
    setBranchPose(chosenFrame);
    const g = await captureHostGrid(native, recorder, () => {
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
    });

    let hitFrameMatCode: number | null = null;
    for (let row = 3; row <= 30; row++) {
      for (let x = 13; x <= 19; x++) {
        const tr = traceSinglePixelOnGrid(g, undefined, chosenFrame, 'primary', x, row);
        if (tr.stage235?.materialClassCode === 3) {
          hitFrameMatCode = 3;
        }
      }
    }
    let sumLuma = 0;
    let sampleCount = 0;
    let minLuma = Number.POSITIVE_INFINITY;
    let brokenRowCount = 0;
    let maxRelaxWeight = 0;
    let maxClampMinFactor = 0;
    // Evaluate missed-jitter horizontal subpixel rung segments on frame 5 (rows [5, 7, 8, 10, 11, 13, 14] where current-frame scene missed < 0.02):
    for (const y of [5, 7, 8, 10, 11, 13, 14]) {
      let rowCurrMax = 0;
      for (let x = 15; x <= 17; x++) {
        rowCurrMax = Math.max(rowCurrMax, g.scene?.rgba[(y * 32 + x) * 4] ?? 0);
      }
      if (rowCurrMax > 0.02) continue;
      for (let x = 14; x <= 18; x++) {
        const tr = traceSinglePixelOnGrid(g, undefined, chosenFrame, 'primary', x, y);
        maxRelaxWeight = Math.max(maxRelaxWeight, tr.stage235?.historyRelaxationWeight ?? 0);
        maxClampMinFactor = Math.max(maxClampMinFactor, tr.stage235?.clampMinFactor ?? 0);
      }
      let rowPeakLuma = 0;
      for (let x = 15; x <= 17; x++) {
        const tr = traceSinglePixelOnGrid(g, undefined, chosenFrame, 'primary', x, y);
        const luma = tr.finalBlend.finalOutputColor.value?.[0] ?? 0;
        rowPeakLuma = Math.max(rowPeakLuma, luma);
        sumLuma += luma;
        sampleCount += 1;
      }
      minLuma = Math.min(minLuma, rowPeakLuma);
      if (rowPeakLuma < 0.04) {
        brokenRowCount += 1;
      }
    }
    return {
      hitFrameMatCode,
      missedFrameIndex: chosenFrame,
      meanLineLuma: sampleCount > 0 ? sumLuma / sampleCount : 0,
      minLineLuma: Number.isFinite(minLuma) ? minLuma : 0,
      brokenRowCount,
      maxRelaxWeight,
      maxClampMinFactor,
    };
  } finally {
    recorder.dispose();
    host.dispose();
    kernel.dispose();
    native.destroy();
  }
}
