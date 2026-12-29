import {
  TSR_ANALYZE_FRAGMENT_WGSL,
  TSR_ANALYZE_WGSL,
  TSR_CLAMP_FRAGMENT_WGSL,
  TSR_CLAMP_WGSL,
  TSR_CLEAR_PREV_WGSL,
  TSR_DILATE_FRAGMENT_VELOCITY_WGSL,
  TSR_DILATE_FRAGMENT_WGSL,
  TSR_DILATE_VELOCITY_WGSL,
  TSR_DILATE_WGSL,
  TSR_FLICKER_LUMA_FRAGMENT_WGSL,
  TSR_FLICKER_LUMA_WGSL,
  TSR_MEASURE_FRAGMENT_WGSL,
  TSR_MEASURE_WGSL,
  TSR_MOIRE_CLAMP_FRAGMENT_WGSL,
  TSR_MOIRE_CLAMP_WGSL,
  TSR_MOIRE_HISTORY_FRAGMENT_WGSL,
  TSR_MOIRE_HISTORY_WGSL,
  TSR_MOIRE_MEASURE_FRAGMENT_WGSL,
  TSR_MOIRE_MEASURE_WGSL,
  TSR_MOIRE_UPDATE_FRAGMENT_WGSL,
  TSR_MOIRE_UPDATE_WGSL,
  TSR_MOIRE_WGSL,
  TSR_RECONSTRUCT_FRAGMENT_WGSL,
  TSR_RECONSTRUCT_HALF_WGSL,
  TSR_RECONSTRUCT_LEAN_HALF_WGSL,
  TSR_RECONSTRUCT_LEAN_WGSL,
  TSR_RECONSTRUCT_WGSL,
  TSR_REJECT_FRAGMENT_WGSL,
  TSR_REJECT_FUSED_WGSL,
  TSR_REJECT_WGSL,
  TSR_RESOLVE_FRAGMENT_WGSL,
  TSR_RESOLVE_WGSL,
  TSR_RESURRECT_CLAMP_FRAGMENT_WGSL,
  TSR_RESURRECT_CLAMP_WGSL,
  TSR_RESURRECT_GUIDE_FRAGMENT_WGSL,
  TSR_RESURRECT_GUIDE_WGSL,
  TSR_RESURRECT_MEASURE_FRAGMENT_WGSL,
  TSR_RESURRECT_MEASURE_WGSL,
  TSR_SPATIAL_FRAGMENT_WGSL,
  TSR_SPATIAL_WGSL,
} from '@forgeax/engine-shader/srp-tsr';
import type { Result, TextureFormat } from '@forgeax/engine-types';
import type { RhiError } from '@forgeax/engine-types/internal/rhi';
import type {
  BindGroupLayout,
  BindGroupLayoutEntry,
  ComputePipeline,
  RenderPipeline,
  RhiDevice,
  Sampler,
  ShaderModule,
  ShaderModuleDescriptor,
} from './test-rhi-types.fixture';

/** Validated CPU descriptors for the fixed 1x TSR analysis layout. */
export const TSR_ANALYSIS_FORMATS = Object.freeze({
  guide: 'rgba16float',
  moire: 'rgba16float',
  decision: 'rgba8unorm',
  opaque: 'rgba8unorm',
  dilated: 'rgba16float',
  dilateEdge: 'rgba8unorm',
  decimate: 'rgba8unorm',
  flickerLuma: 'rgba16float',
  spatial: 'rgba8unorm',
} as const);

/** TsrParams uniform byte size (336 B). */
export const TSR_PARAMS_BYTES = 336;

const TAA_FLICKER_PERIOD = 2;
const TAA_FLICKER_FRAME_RATE_CAP = 60;
const TAA_FLICKER_MAX_PARALLAX_VELOCITY = 10;
const TAA_FLICKER_MIN_BLEND = 0.05;

export function flickerTerms(
  deltaSeconds: number,
  width: number,
): { invThreshold: number; invMaxParallax: number } {
  const refreshToCap = deltaSeconds > 0 ? deltaSeconds * TAA_FLICKER_FRAME_RATE_CAP : 1;
  const period = TAA_FLICKER_PERIOD / Math.max(refreshToCap, 1);
  return {
    invThreshold: 1 - (1 - TAA_FLICKER_MIN_BLEND) ** period,
    invMaxParallax: 1 / (refreshToCap * TAA_FLICKER_MAX_PARALLAX_VELOCITY * (width / 1920)),
  };
}

export interface RenderPipelineFrame {
  readonly runtime: {
    readonly device: RhiDevice;
    readonly immediateShaderModuleFactory?: {
      readonly createShaderModule: (desc: ShaderModuleDescriptor) => Result<ShaderModule, RhiError>;
    };
    readonly shaderModuleFactory?: {
      readonly createShaderModule: (desc: ShaderModuleDescriptor) => Result<ShaderModule, RhiError>;
    };
  };
}

interface RasterState {
  readonly label: string;
  readonly layout: BindGroupLayout;
  readonly pipeline: RenderPipeline;
  readonly vertexEntryPoint: string;
  readonly fragmentEntryPoint: string;
  readonly layoutEntries: readonly BindGroupLayoutEntry[];
  readonly colorFormats: readonly TextureFormat[];
}

function createRasterState(
  frame: RenderPipelineFrame,
  code: string,
  label: string,
  entries: readonly BindGroupLayoutEntry[],
  vertex: string,
  fragment: string,
  formats: readonly TextureFormat[],
): RasterState {
  const runtime = frame.runtime;
  const factory = runtime.immediateShaderModuleFactory ?? runtime.shaderModuleFactory;
  if (factory === undefined) throw new Error(`${label} shader module factory missing`);
  const module = factory.createShaderModule({ label, code }).unwrap();
  const device = runtime.device;
  const layout = device.createBindGroupLayout({ label, entries }).unwrap();
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap();
  const pipeline = device
    .createRenderPipeline({
      label,
      layout: pipelineLayout,
      vertex: { module, entryPoint: vertex, buffers: [] },
      fragment: {
        module,
        entryPoint: fragment,
        targets: formats.map((format) => ({ format })),
      },
      primitive: { topology: 'triangle-list' },
    })
    .unwrap();
  return {
    label,
    layout,
    pipeline,
    vertexEntryPoint: vertex,
    fragmentEntryPoint: fragment,
    layoutEntries: entries,
    colorFormats: formats,
  };
}

/** Input-lattice stages (UE DilateVelocity, analysis, fused/multi-pass moire and shading rejection) and output-lattice reconstruction and history resolve. */
export type TsrStage = keyof typeof STAGES;

interface StageDescriptor {
  readonly entry: string;
  readonly sampled: number;
  readonly formats: readonly TextureFormat[];
  /** Dilation reads the temporal tuple as uint and binds the depth and view uniforms. */
  readonly velocity?: {
    readonly temporal: number;
    readonly compute: string;
    readonly raster: string;
  };
  /** Bindings sampled with linear filtering; every other texture is read by texel load. */
  readonly filtered?: readonly number[];
  /** Compute workgroup tile width/height (default 8; fused LDS passes use 16). */
  readonly workgroupSize?: 8 | 16;
  readonly storageBuffers?: readonly { readonly binding: 19 | 20; readonly readOnly: boolean }[];
  readonly compute: string;
  readonly raster: string;
}

const HDR = 'rgba16float';
const CLAMP: StageDescriptor = {
  entry: 'tsr_clamp',
  sampled: 2,
  formats: [HDR, HDR],
  workgroupSize: 16,
  compute: TSR_CLAMP_WGSL,
  raster: TSR_CLAMP_FRAGMENT_WGSL,
};
const STAGES = {
  dilate: {
    entry: 'tsr_dilate',
    sampled: 1,
    formats: [TSR_ANALYSIS_FORMATS.dilated, TSR_ANALYSIS_FORMATS.dilateEdge],
    storageBuffers: [
      { binding: 19, readOnly: false },
      { binding: 20, readOnly: false },
    ],
    compute: TSR_DILATE_WGSL,
    raster: TSR_DILATE_FRAGMENT_WGSL,
    velocity: {
      temporal: 0,
      compute: TSR_DILATE_VELOCITY_WGSL,
      raster: TSR_DILATE_FRAGMENT_VELOCITY_WGSL,
    },
  },
  analyze: {
    entry: 'tsr_analyze',
    sampled: 7,
    formats: [HDR, HDR, TSR_ANALYSIS_FORMATS.moire, TSR_ANALYSIS_FORMATS.decimate],
    filtered: [2],
    storageBuffers: [
      { binding: 19, readOnly: true },
      { binding: 20, readOnly: false },
    ],
    compute: TSR_ANALYZE_WGSL,
    raster: TSR_ANALYZE_FRAGMENT_WGSL,
  },
  // UE DecimateHistory resurrection reprojection of the persistent snapshot guide.
  resurrectGuide: {
    entry: 'tsr_resurrect_guide',
    sampled: 2,
    formats: [HDR],
    filtered: [1],
    compute: TSR_RESURRECT_GUIDE_WGSL,
    raster: TSR_RESURRECT_GUIDE_FRAGMENT_WGSL,
  },
  flickerLuma: {
    entry: 'tsr_flicker_luma',
    sampled: 1,
    formats: [TSR_ANALYSIS_FORMATS.flickerLuma],
    compute: TSR_FLICKER_LUMA_WGSL,
    raster: TSR_FLICKER_LUMA_FRAGMENT_WGSL,
  },
  // Fused single-pass compute UE ComputeMoireError (16x16 LDS tile).
  moire: {
    entry: 'tsr_moire',
    sampled: 5,
    formats: [TSR_ANALYSIS_FORMATS.moire, HDR],
    workgroupSize: 16,
    compute: TSR_MOIRE_WGSL,
    raster: TSR_MOIRE_HISTORY_FRAGMENT_WGSL,
  },
  // Multi-pass UE ComputeMoireError (20x20 LDS 16x16 compute tiles + raster fallback).
  moireClamp: {
    entry: 'tsr_moire_clamp',
    sampled: 3,
    formats: [HDR],
    workgroupSize: 16,
    compute: TSR_MOIRE_CLAMP_WGSL,
    raster: TSR_MOIRE_CLAMP_FRAGMENT_WGSL,
  },
  moireMeasure: {
    entry: 'tsr_moire_measure',
    sampled: 1,
    formats: [HDR],
    workgroupSize: 16,
    compute: TSR_MOIRE_MEASURE_WGSL,
    raster: TSR_MOIRE_MEASURE_FRAGMENT_WGSL,
  },
  moireUpdate: {
    entry: 'tsr_moire_update',
    sampled: 3,
    formats: [HDR],
    workgroupSize: 16,
    compute: TSR_MOIRE_UPDATE_WGSL,
    raster: TSR_MOIRE_UPDATE_FRAGMENT_WGSL,
  },
  moireHistory: {
    entry: 'tsr_moire_history',
    sampled: 5,
    formats: [TSR_ANALYSIS_FORMATS.moire, HDR],
    workgroupSize: 16,
    compute: TSR_MOIRE_HISTORY_WGSL,
    raster: TSR_MOIRE_HISTORY_FRAGMENT_WGSL,
  },
  clamp: CLAMP,
  // UE AnnihilateMutually3x3 of the input and the resurrected guide (usf:764-767) with clampEnergy ballot.
  resurrectClamp: {
    entry: 'tsr_clamp',
    sampled: 3,
    formats: [HDR, HDR],
    workgroupSize: 16,
    compute: TSR_RESURRECT_CLAMP_WGSL,
    raster: TSR_RESURRECT_CLAMP_FRAGMENT_WGSL,
  },
  resurrectMeasure: {
    entry: 'tsr_resurrect_measure',
    sampled: 4,
    formats: [HDR, HDR],
    workgroupSize: 16,
    compute: TSR_RESURRECT_MEASURE_WGSL,
    raster: TSR_RESURRECT_MEASURE_FRAGMENT_WGSL,
  },
  measure: {
    entry: 'tsr_measure',
    sampled: 4,
    formats: [HDR, HDR],
    workgroupSize: 16,
    compute: TSR_MEASURE_WGSL,
    raster: TSR_MEASURE_FRAGMENT_WGSL,
  },
  reject: {
    entry: 'tsr_reject',
    sampled: 8,
    formats: [TSR_ANALYSIS_FORMATS.guide, TSR_ANALYSIS_FORMATS.decision],
    workgroupSize: 16,
    storageBuffers: [{ binding: 20, readOnly: false }],
    compute: TSR_REJECT_WGSL,
    raster: TSR_REJECT_FRAGMENT_WGSL,
  },
  // Fused single-pass compute UE TSRRejectShading (16x16 LDS tile + workgroup-ballot resurrection).
  rejectFused: {
    entry: 'tsr_reject_fused',
    sampled: 5,
    formats: [TSR_ANALYSIS_FORMATS.guide, TSR_ANALYSIS_FORMATS.decision],
    workgroupSize: 16,
    storageBuffers: [{ binding: 20, readOnly: false }],
    compute: TSR_REJECT_FUSED_WGSL,
    raster: TSR_REJECT_FRAGMENT_WGSL,
  },
  spatial: {
    entry: 'tsr_spatial',
    sampled: 2,
    formats: [TSR_ANALYSIS_FORMATS.spatial],
    compute: TSR_SPATIAL_WGSL,
    raster: TSR_SPATIAL_FRAGMENT_WGSL,
  },
  resolve: {
    entry: 'tsr_resolve',
    sampled: 1,
    formats: [HDR],
    compute: TSR_RESOLVE_WGSL,
    raster: TSR_RESOLVE_FRAGMENT_WGSL,
  },
  reconstruct: {
    entry: 'tsr_reconstruct',
    sampled: 12,
    formats: [HDR, HDR, 'rgba8unorm'],
    filtered: [0, 2, 4, 9, 10],
    storageBuffers: [{ binding: 20, readOnly: true }],
    compute: TSR_RECONSTRUCT_WGSL,
    raster: TSR_RECONSTRUCT_FRAGMENT_WGSL,
  },
} satisfies Readonly<Record<string, StageDescriptor>>;

/** Whether a stage reads raw scene geometry and so binds the optional velocity reconstruction. */
export function tsrStageUsesScene(stage: TsrStage): boolean {
  return 'velocity' in STAGES[stage];
}

/** Reconstruction and the history resolve evaluate the output lattice; every other stage the input lattice. */
export function tsrStageIsInputDomain(stage: TsrStage): boolean {
  return stage !== 'reconstruct' && stage !== 'resolve';
}

/** Compute workgroup tile dimension for a TSR stage (8x8 default, 16x16 for fused LDS stages). */
export function tsrStageWorkgroupSize(stage: TsrStage): 8 | 16 {
  const descriptor: StageDescriptor = STAGES[stage];
  return descriptor.workgroupSize ?? 8;
}

interface TsrProgram {
  readonly layout: BindGroupLayout;
  readonly pipeline: ComputePipeline;
  readonly sampler: Sampler;
  readonly entryPoint: string;
  readonly layoutEntries: readonly BindGroupLayoutEntry[];
}

/** Both lanes sample the same resources. Only compute binds the output storage textures. */
function inputLayout(
  descriptor: StageDescriptor,
  visibility: number,
  velocity: StageDescriptor['velocity'],
): BindGroupLayoutEntry[] {
  const entries: BindGroupLayoutEntry[] = Array.from(
    { length: descriptor.sampled },
    (_, binding) => ({
      binding,
      visibility,
      texture: {
        sampleType:
          velocity?.temporal === binding
            ? 'uint'
            : descriptor.filtered?.includes(binding)
              ? 'float'
              : 'unfilterable-float',
        viewDimension: '2d',
      },
    }),
  );
  entries.push(
    { binding: descriptor.sampled, visibility, sampler: { type: 'filtering' } },
    { binding: descriptor.sampled + 1, visibility, buffer: { type: 'uniform' } },
  );
  if (velocity !== undefined)
    entries.push(
      { binding: 17, visibility, texture: { sampleType: 'depth', viewDimension: '2d' } },
      { binding: 18, visibility, buffer: { type: 'uniform' } },
    );
  return entries;
}

function stageSampler(frame: RenderPipelineFrame, label: string) {
  return frame.runtime.device
    .createSampler({
      label: `${label}.sampler`,
      minFilter: 'linear',
      magFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    })
    .unwrap();
}

function resolveTsrStageComputeCode(
  descriptor: StageDescriptor,
  stage: TsrStage,
  scene: StageSceneInputs | undefined,
  emitHalf: boolean,
  leanReconstruct: boolean,
  entryPointOverride?: string,
): string {
  let rawCode = scene?.compute ?? descriptor.compute;
  if (stage === 'reconstruct') {
    if (leanReconstruct) {
      rawCode = emitHalf ? TSR_RECONSTRUCT_LEAN_HALF_WGSL : TSR_RECONSTRUCT_LEAN_WGSL;
    } else {
      rawCode = emitHalf ? TSR_RECONSTRUCT_HALF_WGSL : descriptor.compute;
    }
  }
  if (entryPointOverride !== undefined && entryPointOverride !== descriptor.entry) {
    return rawCode.replace(`fn ${descriptor.entry}(`, `fn ${entryPointOverride}(`);
  }
  return rawCode;
}

function buildTsrComputeLayoutEntries(
  descriptor: StageDescriptor,
  stage: TsrStage,
  scene: StageSceneInputs | undefined,
  emitHalf: boolean,
  leanReconstruct: boolean,
): BindGroupLayoutEntry[] {
  const storageStart = descriptor.sampled + 2;
  const baseFormats: readonly TextureFormat[] =
    stage === 'reconstruct' && leanReconstruct ? [HDR, 'rgba8unorm'] : descriptor.formats;
  const formats: readonly TextureFormat[] = emitHalf ? [...baseFormats, HDR] : baseFormats;
  return [
    ...inputLayout(descriptor, 4, scene),
    ...formats.map((format, i) => ({
      binding: storageStart + i,
      visibility: 4,
      storageTexture: { access: 'write-only' as const, format, viewDimension: '2d' as const },
    })),
    ...(descriptor.storageBuffers ?? []).map((sb) => ({
      binding: sb.binding,
      visibility: 4,
      buffer: {
        type: (sb.readOnly ? 'read-only-storage' : 'storage') as 'storage' | 'read-only-storage',
      },
    })),
  ];
}

export function createTsrProgram(
  frame: RenderPipelineFrame,
  stage: TsrStage,
  velocity = false,
  writeHalf = false,
  leanReconstruct = false,
  entryPointOverride?: string,
): TsrProgram {
  const factory = frame.runtime.immediateShaderModuleFactory ?? frame.runtime.shaderModuleFactory;
  if (factory === undefined) throw new Error('TSR requires the renderer shader module factory');
  const descriptor: StageDescriptor = STAGES[stage];
  const entry = entryPointOverride ?? descriptor.entry;
  const scene = velocity ? descriptor.velocity : undefined;
  const emitHalf = stage === 'reconstruct' && writeHalf;
  const shaderCode = resolveTsrStageComputeCode(
    descriptor,
    stage,
    scene,
    emitHalf,
    leanReconstruct,
    entryPointOverride,
  );
  const shader = factory.createShaderModule({
    label: entry,
    code: shaderCode,
  });
  if (!shader.ok) throw shader.error;
  const layoutEntries = buildTsrComputeLayoutEntries(
    descriptor,
    stage,
    scene,
    emitHalf,
    leanReconstruct,
  );
  const layout = frame.runtime.device.createBindGroupLayout({
    label: `${entry}.bindings`,
    entries: layoutEntries,
  });
  if (!layout.ok) throw layout.error;
  const pipelineLayout = frame.runtime.device.createPipelineLayout({
    label: `${entry}.layout`,
    bindGroupLayouts: [layout.value],
  });
  if (!pipelineLayout.ok) throw pipelineLayout.error;
  const pipeline = frame.runtime.device.createComputePipeline({
    label: entry,
    layout: pipelineLayout.value,
    compute: { module: shader.value, entryPoint: entry },
  });
  if (!pipeline.ok) throw pipeline.error;
  return {
    layout: layout.value,
    pipeline: pipeline.value,
    sampler: stageSampler(frame, entry),
    entryPoint: entry,
    layoutEntries,
  };
}

/** The raster lane retains the exact sampled bindings and attachment cohort of each stage. */
export function createTsrRasterProgram(
  frame: RenderPipelineFrame,
  stage: TsrStage,
  velocity = false,
) {
  const descriptor: StageDescriptor = STAGES[stage];
  const scene = velocity ? descriptor.velocity : undefined;
  const state = createRasterState(
    frame,
    scene?.raster ?? descriptor.raster,
    descriptor.entry.replace('_', '-'),
    inputLayout(descriptor, 2, scene),
    'tsr_fullscreen',
    `${descriptor.entry}_fragment`,
    descriptor.formats,
  );
  return { ...state, sampler: stageSampler(frame, state.label) };
}

export function createTsrClearPrevProgram(frame: RenderPipelineFrame) {
  const factory = frame.runtime.immediateShaderModuleFactory ?? frame.runtime.shaderModuleFactory;
  if (factory === undefined) throw new Error('TSR clearPrev requires shader module factory');
  const shader = factory
    .createShaderModule({ label: 'tsr_clear_prev', code: TSR_CLEAR_PREV_WGSL })
    .unwrap();
  const layoutEntries: BindGroupLayoutEntry[] = [
    { binding: 0, visibility: 4, buffer: { type: 'uniform' } },
    { binding: 1, visibility: 4, buffer: { type: 'storage' } },
  ];
  const layout = frame.runtime.device
    .createBindGroupLayout({
      label: 'tsr_clear_prev.bindings',
      entries: layoutEntries,
    })
    .unwrap();
  const pipelineLayout = frame.runtime.device
    .createPipelineLayout({ label: 'tsr_clear_prev.layout', bindGroupLayouts: [layout] })
    .unwrap();
  const pipeline = frame.runtime.device
    .createComputePipeline({
      label: 'tsr_clear_prev',
      layout: pipelineLayout,
      compute: { module: shader, entryPoint: 'tsr_clear_prev' },
    })
    .unwrap();
  return { layout, pipeline, entryPoint: 'tsr_clear_prev' as const, layoutEntries };
}

export function tsrStageStorageBindings<B>(
  stage: TsrStage,
  prevAtomicsBuf: B,
  reprojectionFieldBuf: B,
): readonly {
  readonly binding: 19 | 20;
  readonly resource: { readonly kind: 'buffer'; readonly value: { readonly buffer: B } };
}[] {
  const specs = (STAGES[stage] as StageDescriptor).storageBuffers ?? [];
  return specs.map((sb) => ({
    binding: sb.binding,
    resource: {
      kind: 'buffer' as const,
      value: { buffer: sb.binding === 19 ? prevAtomicsBuf : reprojectionFieldBuf },
    },
  }));
}
