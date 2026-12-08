import type {
  GraphBuffer,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import {
  type BindGroupLayout,
  type Buffer,
  type ComputePipeline,
  type RhiDevice,
  RhiError,
} from '@forgeax/engine-rhi';
import { AUTO_EXPOSURE_METER_WGSL } from '@forgeax/engine-shader';
import { err, ok, type Result } from '@forgeax/engine-types';
import { bgBuf, bglBuf, bglTex, bgView, STAGE_C, STAGE_F } from '../../../assembly/bgl-helpers';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_COPY_SRC,
  GPU_BUFFER_USAGE_STORAGE,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../../../gpu-usage';
import type { _InternalRenderPipelineContext } from '../../../record/render-context';
import type {
  RenderPipelineBuildContext,
  RenderPipelineFrame,
  RenderPipelineTarget,
} from '../../../render-pipeline';
import { addStandardColorStagePass } from '../color-transform';
import {
  AUTO_EXPOSURE_FUSED_GRAPH_PASS,
  AUTO_EXPOSURE_HISTOGRAM_DISPATCH,
  resolveAutoExposureShaderModuleFactory,
} from './graph';
import { autoExposureCapabilityFailure } from './inspection';
import { createWhiteBalanceMatrixWriter } from './oracle';
import { addAutoExposureFragmentPasses } from './raster';

export const AUTO_EXPOSURE_HISTOGRAM_BYTES = 1024;
const AUTO_EXPOSURE_STATE_BYTES = 32;
const AUTO_EXPOSURE_CANDIDATE_BYTES = 32;
/** Camera/time inputs consumed by adapt; this is not a CPU exposure estimate. */
export const AUTO_EXPOSURE_PARAMETERS_BYTES = 48;

interface AutoExposureGpuParameters {
  readonly compensationEv: number;
  readonly rangeMinEv: number;
  readonly rangeMaxEv: number;
  readonly upRate: number;
  readonly downRate: number;
  readonly deltaTime: number;
  readonly fallback: number;
  readonly generation: number;
  readonly historyIdentity?: string;
  readonly adaptation?: 'ue-eye-adaptation';
}

export interface AutoExposureGpuResources {
  readonly execution: 'compute' | 'fragment';
  readonly history: AutoExposureGpuHistory;
  readonly histogram: Buffer;
  state: Buffer;
  candidate: Buffer;
  readonly parameters: Buffer;
  readonly device: RhiDevice;
  readonly generation: number;
}

export interface AutoExposureGraphResources {
  readonly execution?: 'compute' | 'fragment';
  readonly histogram: GraphBuffer;
  readonly state: GraphBuffer;
  readonly candidate: GraphBuffer;
  readonly parameters: GraphBuffer;
}

export interface AutoExposureGraphProjection {
  readonly source: RenderPipelineTarget;
  readonly halfResolution?: boolean;
  readonly resources: AutoExposureGraphResources;
  readonly width: number;
  readonly height: number;
}

function createBuffer(
  device: RhiDevice,
  label: string,
  size: number,
  usage = GPU_BUFFER_USAGE_STORAGE,
): Result<Buffer, unknown> {
  return device.createBuffer({ label, size, usage, mappedAtCreation: false });
}

/** Allocate the one device-scoped auto-exposure resource set. */
export function createAutoExposureGpuResources(
  device: RhiDevice,
  generation: number,
  execution: 'compute' | 'fragment' = device.caps.compute && device.caps.storageBuffer
    ? 'compute'
    : 'fragment',
): Result<AutoExposureGpuResources, unknown> {
  const unavailable = autoExposureCapabilityFailure(device.caps, generation);
  if (unavailable !== undefined) return err(unavailable);
  const bufferUsage = execution === 'compute' ? GPU_BUFFER_USAGE_STORAGE : GPU_BUFFER_USAGE_UNIFORM;
  const copy = GPU_BUFFER_USAGE_COPY_SRC | GPU_BUFFER_USAGE_COPY_DST;
  const allocated: Buffer[] = [];
  const cleanup = () => {
    for (const buf of allocated) device.destroyBuffer(buf);
  };
  const alloc = (label: string, size: number, extra = 0) => {
    const res = createBuffer(device, label, size, bufferUsage | copy | extra);
    if (res.ok) allocated.push(res.value);
    else cleanup();
    return res;
  };
  const histogram = alloc('standard-auto-exposure-histogram', AUTO_EXPOSURE_HISTOGRAM_BYTES);
  if (!histogram.ok) return histogram;
  const state = alloc(
    'standard-auto-exposure-state',
    AUTO_EXPOSURE_STATE_BYTES,
    GPU_BUFFER_USAGE_UNIFORM,
  );
  if (!state.ok) return state;
  const initialized = device.queue.writeBuffer(
    state.value,
    0,
    new Uint8Array(AUTO_EXPOSURE_STATE_BYTES),
  );
  if (!initialized.ok) {
    cleanup();
    return initialized;
  }
  const candidate = alloc(
    'standard-auto-exposure-candidate',
    AUTO_EXPOSURE_CANDIDATE_BYTES,
    GPU_BUFFER_USAGE_UNIFORM,
  );
  if (!candidate.ok) return candidate;
  const parameters = alloc('standard-auto-exposure-parameters', AUTO_EXPOSURE_PARAMETERS_BYTES);
  if (!parameters.ok) return parameters;
  return ok({
    execution,
    history: { submittedSerial: 0, completedSerial: 0, retired: false },
    histogram: histogram.value,
    state: state.value,
    candidate: candidate.value,
    parameters: parameters.value,
    device,
    generation,
  });
}

interface AutoExposureHistoryKey {
  readonly generation: number;
  readonly view: string | undefined;
  readonly ue: boolean;
  readonly fallback: number;
  readonly revision: number;
}

interface AutoExposureGpuHistory {
  submitted?: AutoExposureHistoryKey;
  pending?: AutoExposureHistoryKey | undefined;
  submittedSerial: number;
  completedSerial: number;
  retired: boolean;
  retiring?: boolean;
}

/** Stage the history key and upload authored camera/time inputs to the meter. */
export function writeAutoExposureParameters(
  resources: AutoExposureGpuResources,
  parameters: AutoExposureGpuParameters,
): Result<void, RhiError> {
  const { history } = resources;
  if (history.retired)
    return err(
      RhiError.unavailable(
        'an active auto-exposure device generation',
        'recover the renderer before submitting another frame',
      ),
    );

  const previous = history.submitted;
  const generation = parameters.generation;
  const view = parameters.historyIdentity;
  const ue = parameters.adaptation === 'ue-eye-adaptation';
  const fallback = parameters.fallback;
  const key =
    previous?.generation === generation &&
    previous.view === view &&
    previous.fallback === fallback &&
    previous.ue === ue
      ? previous
      : {
          generation,
          view,
          ue,
          fallback,
          revision: previous ? previous.revision + 1 : resources.generation,
        };
  const values = new Float32Array([
    parameters.compensationEv,
    parameters.rangeMinEv,
    parameters.rangeMaxEv,
    parameters.upRate,
    parameters.downRate,
    parameters.deltaTime,
    fallback,
    key.revision,
    Number(ue),
    0,
    0,
    0,
  ]);
  const written = resources.device.queue.writeBuffer(resources.parameters, 0, values);
  if (written.ok) history.pending = key;
  return written;
}

export function abortAutoExposureGpuFrame(resources: AutoExposureGpuResources): void {
  resources.history.pending = undefined;
}

/** Whether `state.x` holds an adapted linear exposure for the current history revision. */
export function hasValidAutoExposureState(
  resources: AutoExposureGpuResources | undefined,
): boolean {
  if (resources === undefined || resources.history.retired) return false;
  const { submitted, pending } = resources.history;
  if (submitted === undefined) return false;
  return pending === undefined || pending.revision === submitted.revision;
}

/** Chain GPU history in queue submission order and publish the receipt on completion. */
export function submitAutoExposureGpuFrame(
  resources: AutoExposureGpuResources,
  completed: () => void,
): void {
  const { history } = resources;
  const key = history.pending;
  if (key === undefined) return;
  history.pending = undefined;
  history.submitted = key;
  const serial = ++history.submittedSerial;

  // Each submitted pass reads one slot and writes the other. Every frame uses
  // the same queue, so the next submission can read the candidate before the
  // CPU receives its completion notification.
  const previous = resources.state;
  resources.state = resources.candidate;
  resources.candidate = previous;

  void resources.device.queue.onSubmittedWorkDone().then(
    () => {
      if (
        !history.retired &&
        serial > history.completedSerial &&
        history.submitted?.revision === key.revision
      ) {
        history.completedSerial = serial;
        completed();
      }
    },
    () => {
      history.retired = true;
    },
  );
}

export function retireAutoExposureGpuResources(resources: AutoExposureGpuResources): void {
  const { history } = resources;
  if (history.retiring) return;
  history.retired = true;
  history.retiring = true;
  const release = () => {
    for (const buf of [
      resources.histogram,
      resources.state,
      resources.candidate,
      resources.parameters,
    ])
      resources.device.destroyBuffer(buf);
  };
  void resources.device.queue.onSubmittedWorkDone().then(release, release);
}

/** Import persistent buffers into the current typed graph without exposing handles in topology. */
export function importAutoExposureGraphResources(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  execution: 'compute' | 'fragment' = 'compute',
): Result<AutoExposureGraphResources, RenderGraphError> {
  const usage =
    (execution === 'compute' ? GPU_BUFFER_USAGE_STORAGE : GPU_BUFFER_USAGE_UNIFORM) |
    GPU_BUFFER_USAGE_COPY_SRC |
    GPU_BUFFER_USAGE_COPY_DST;
  const resolve = (frame: RenderPipelineFrame): AutoExposureGpuResources => {
    const state = (frame as _InternalRenderPipelineContext).frameState;
    const resources = state.pendingAutoExposureGpuResources ?? state.autoExposureGpuResources;
    if (resources === undefined) throw new Error('auto-exposure GPU resources were not prepared');
    return resources;
  };
  const imp = (
    suffix: 'histogram' | 'state' | 'candidate' | 'parameters',
    size: number,
    extra = 0,
  ) =>
    graph.importBuffer(
      `standard-auto-exposure-${suffix}`,
      { size, usage: usage | extra },
      (frame) => resolve(frame)[suffix],
    );
  const histogram = imp('histogram', AUTO_EXPOSURE_HISTOGRAM_BYTES);
  if (!histogram.ok) return histogram;
  const state = imp('state', AUTO_EXPOSURE_STATE_BYTES, GPU_BUFFER_USAGE_UNIFORM);
  if (!state.ok) return state;
  const candidate = imp('candidate', AUTO_EXPOSURE_CANDIDATE_BYTES, GPU_BUFFER_USAGE_UNIFORM);
  if (!candidate.ok) return candidate;
  const parameters = imp('parameters', AUTO_EXPOSURE_PARAMETERS_BYTES);
  if (!parameters.ok) return parameters;
  return ok({
    execution,
    histogram: histogram.value,
    state: state.value,
    candidate: candidate.value,
    parameters: parameters.value,
  });
}

interface AutoExposureMeterState {
  readonly layout: BindGroupLayout;
  readonly clearPipeline: ComputePipeline;
  readonly histogramPipeline: ComputePipeline;
  readonly adaptPipeline: ComputePipeline;
}

function createAutoExposureMeterState(
  frame: RenderPipelineFrame,
  halfResolution: boolean,
): AutoExposureMeterState {
  const factory = resolveAutoExposureShaderModuleFactory(frame.runtime);
  if (factory === undefined) throw new Error('auto-exposure meter shader factory unavailable');
  const module = factory
    .createShaderModule({ code: AUTO_EXPOSURE_METER_WGSL, label: 'auto_exposure_meter' })
    .unwrap();
  const layout = frame.runtime.device
    .createBindGroupLayout({
      entries: [
        bglTex(0, STAGE_C, 'unfilterable-float'),
        bglBuf(1, STAGE_C, 'storage'),
        bglBuf(2, STAGE_C, 'storage'),
        bglBuf(3, STAGE_C, 'storage'),
        bglBuf(4, STAGE_C, 'read-only-storage'),
      ],
    })
    .unwrap();
  const pipelineLayout = frame.runtime.device
    .createPipelineLayout({ label: 'auto_exposure_meter.layout', bindGroupLayouts: [layout] })
    .unwrap();
  const createPipeline = (label: string, entryPoint: string): ComputePipeline =>
    frame.runtime.device
      .createComputePipeline({ label, layout: pipelineLayout, compute: { module, entryPoint } })
      .unwrap();
  const histogram = halfResolution ? 'auto_exposure_histogram_half' : 'auto_exposure_histogram';
  return {
    layout,
    clearPipeline: createPipeline('auto_exposure_clear', 'auto_exposure_clear'),
    histogramPipeline: createPipeline(histogram, histogram),
    adaptPipeline: createPipeline('auto_exposure_adapt', 'auto_exposure_adapt'),
  };
}

/** Add the same-frame clear -> histogram -> adapt compute pass chain. */
export function addAutoExposureGraphPasses(
  context: RenderPipelineBuildContext<RenderPipelineFrame>,
  projection: AutoExposureGraphProjection,
): Result<void, RenderGraphError> {
  if (projection.resources.execution === 'fragment')
    return addAutoExposureFragmentPasses(context, projection);
  let meterState: AutoExposureMeterState | undefined;
  const meter = context.graph.addComputePass(AUTO_EXPOSURE_FUSED_GRAPH_PASS, {
    accesses: [
      { resource: projection.source.view, usage: 'sampled-read' },
      { resource: projection.resources.histogram, usage: 'storage-write' },
      { resource: projection.resources.state, usage: 'storage-read' },
      { resource: projection.resources.candidate, usage: 'storage-write' },
      { resource: projection.resources.parameters, usage: 'storage-read' },
    ],
    encodeDirect: (pass, frame, resources) => {
      meterState ??= createAutoExposureMeterState(frame, projection.halfResolution === true);
      const bindings = frame.runtime.device
        .createBindGroup({
          layout: meterState.layout,
          entries: [
            bgView(0, resources.textureView(projection.source.view).unwrap()),
            bgBuf(1, resources.buffer(projection.resources.histogram).unwrap()),
            bgBuf(2, resources.buffer(projection.resources.state).unwrap()),
            bgBuf(3, resources.buffer(projection.resources.candidate).unwrap()),
            bgBuf(4, resources.buffer(projection.resources.parameters).unwrap()),
          ],
        })
        .unwrap();
      pass.setBindGroup(0, bindings);
      pass.setPipeline(meterState.clearPipeline);
      pass.dispatchWorkgroups(1, 1, 1);
      pass.setPipeline(meterState.histogramPipeline);
      pass.dispatchWorkgroups(
        AUTO_EXPOSURE_HISTOGRAM_DISPATCH.x,
        AUTO_EXPOSURE_HISTOGRAM_DISPATCH.y,
        AUTO_EXPOSURE_HISTOGRAM_DISPATCH.z,
      );
      pass.setPipeline(meterState.adaptPipeline);
      pass.dispatchWorkgroups(1, 1, 1);
    },
  });
  return meter.ok ? ok(undefined) : meter;
}

interface AutoExposureWhiteBalance {
  readonly temperature: number;
  readonly tint: number;
}

/** Both execution paths consume the current view's linear HDR color matrix. */
export function createAutoExposureApplyWgsl(
  hasCandidate = true,
  execution: 'compute' | 'fragment' = 'compute',
  hasGlare = false,
): string {
  const candidateBinding = hasCandidate
    ? execution === 'fragment'
      ? '@group(1) @binding(0) var<uniform> candidate: vec4<f32>;'
      : '@group(1) @binding(0) var<storage, read> candidate: array<vec4<f32>>;'
    : '';
  const candidateValue = hasCandidate
    ? execution === 'fragment'
      ? 'max(candidate.x, 0.0)'
      : 'max(candidate[0].x, 0.0)'
    : '1.0';
  return /* wgsl */ `
${candidateBinding}
${hasGlare ? '@group(0) @binding(3) var glare: texture_2d<f32>;' : ''}

@group(0) @binding(2) var<uniform> whiteBalance: array<vec4<f32>, 3>;

@fragment fn color_stage_fs(input: VertexOutput) -> @location(0) vec4<f32> {
  let color = textureSampleLevel(source, sourceSampler, input.uv, 0.0);
  let radiance = ${
    hasGlare
      ? 'min(color.rgb + textureSampleLevel(glare, sourceSampler, input.uv, 0.0).rgb, vec3<f32>(65504.0))'
      : 'color.rgb'
  };
  let exposed = radiance * ${candidateValue};
  return vec4<f32>(vec3<f32>(dot(whiteBalance[0].xyz, exposed), dot(whiteBalance[1].xyz, exposed), dot(whiteBalance[2].xyz, exposed)), color.a);
}`;
}

/** Consume the same-frame adaptation candidate in the linear HDR domain. */
export function addAutoExposureExposurePass(
  context: RenderPipelineBuildContext<RenderPipelineFrame>,
  input: RenderPipelineTarget,
  output: RenderPipelineTarget,
  resources: AutoExposureGraphResources | undefined,
  whiteBalance: AutoExposureWhiteBalance = { temperature: 6504, tint: 0 },
  glare?: RenderPipelineTarget,
): Result<void, RenderGraphError> {
  const writeMatrix = createWhiteBalanceMatrixWriter();
  let candidateLayout: BindGroupLayout | undefined;
  return addStandardColorStagePass(
    context.graph,
    'standard-exposure-white-balance',
    input,
    output,
    createAutoExposureApplyWgsl(resources !== undefined, resources?.execution, glare !== undefined),
    12,
    (values, frame) => {
      const output = frame.camera?.output ?? whiteBalance;
      writeMatrix(values, 0, output.temperature, output.tint);
    },
    resources === undefined
      ? undefined
      : {
          accesses: [
            {
              resource: resources.candidate,
              usage: resources.execution === 'fragment' ? 'uniform-read' : 'storage-read',
            },
          ],
          bind: (device, graphResources) => {
            candidateLayout ??= device
              .createBindGroupLayout({
                label: 'standard-exposure-white-balance.candidate.bgl',
                entries: [
                  bglBuf(
                    0,
                    STAGE_F,
                    resources.execution === 'fragment' ? 'uniform' : 'read-only-storage',
                  ),
                ],
              })
              .unwrap();
            const bindGroup = device
              .createBindGroup({
                layout: candidateLayout,
                entries: [bgBuf(0, graphResources.buffer(resources.candidate).unwrap())],
              })
              .unwrap();
            return { layout: candidateLayout, bindGroup };
          },
        },
    glare,
  );
}
