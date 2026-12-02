import { defineResource, type EntityHandle, type World } from '@forgeax/engine-ecs';
import type { Mat4 } from '@forgeax/engine-math';
import type {
  BindGroup,
  BindGroupLayout,
  Buffer,
  PipelineLayout,
  RenderPipeline,
  RhiDevice,
  RhiRenderPassEncoder,
  ShaderModule,
  TextureFormat,
} from '@forgeax/engine-rhi';
import type { Result } from '@forgeax/engine-types';
import type { DeviceScope } from '../device/device-scope';
import { DebugOverlayFailedError } from '../errors/render';
import { GpuBuffer } from '../gpu-resource';
import type { RenderSystemInternals } from '../record/render-context';
import type {
  DebugOverlayBatch,
  DebugOverlayFailureCode,
  DebugOverlayInspection,
  DebugOverlayOutcome,
  DebugOverlayShader,
  RenderDebugOverlay,
} from '../render-contract';
import {
  RenderDebugOverlayDiscardOrder,
  RenderDebugOverlayPrepareOrder,
  RenderViewFrameOrder,
} from '../system-order';
import { ViewRecorder, ViewSubmission } from './render-views';
import { RenderCleanup, RenderPrepare, renderSubmission } from './render-world';
import {
  addSimpleSystem,
  attachViewStates,
  defineViewStateComponent,
  type PendingViewStates,
  readViewField,
  readViewState,
  requireViewField,
  requireViewState,
} from './view-field';
import { ViewFrame, type ViewFrameState } from './view-frame-systems';
import { recordContext } from './view-record-context';
import { requireViewOwner } from './view-settlement';

const VERTEX_BUFFER_USAGE = 8 | 32;
const UNIFORM_BUFFER_USAGE = 64 | 8;
const OVERLAY_UNIFORM_BYTES = 64;
const MIN_VERTEX_BUFFER_BYTES = 4096;

interface DebugOverlayHost {
  readonly device: RhiDevice;
  readonly scope: DeviceScope;
  readonly shaderModules:
    | {
        createShaderModule(input: {
          readonly code: string;
          readonly label?: string | undefined;
        }): Result<ShaderModule, unknown>;
      }
    | undefined;
}

type OverlayStep<T, C extends DebugOverlayFailureCode> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: C; readonly cause: unknown };

interface OverlayProgram {
  readonly bindGroupLayout: BindGroupLayout;
  readonly pipelineLayout: PipelineLayout;
  readonly vertex: ShaderModule;
  readonly fragment: ShaderModule;
  readonly pipelines: Map<TextureFormat, RenderPipeline>;
}

interface OverlayBound {
  readonly device: RhiDevice;
  readonly scope: DeviceScope;
  vertexBuffer: GpuBuffer | undefined;
  vertexCapacity: number;
  program: OverlayProgram | undefined;
}

const overlayFail = <C extends DebugOverlayFailureCode>(
  code: C,
  cause: unknown,
): OverlayStep<never, C> => ({ ok: false, code, cause });

class DebugOverlayResidency {
  private bound: OverlayBound | undefined;

  private bind(host: DebugOverlayHost): OverlayBound {
    if (this.bound?.device === host.device && this.bound.scope === host.scope) return this.bound;
    this.dispose();
    this.bound = {
      device: host.device,
      scope: host.scope,
      vertexBuffer: undefined,
      vertexCapacity: 0,
      program: undefined,
    };
    return this.bound;
  }

  upload(
    host: DebugOverlayHost,
    batch: DebugOverlayBatch,
  ): OverlayStep<void, 'overlay-upload-failed'> {
    const bound = this.bind(host);
    const bytes = batch.bytes.byteLength;
    try {
      if (bound.vertexBuffer === undefined || bound.vertexCapacity < bytes) {
        const size = Math.max(MIN_VERTEX_BUFFER_BYTES, bytes, bound.vertexCapacity * 2);
        const created = host.device.createBuffer({
          size,
          usage: VERTEX_BUFFER_USAGE,
          label: 'debug-overlay-vbo',
        });
        if (!created.ok) return overlayFail('overlay-upload-failed', created.error);
        bound.vertexBuffer?.destroy();
        bound.vertexBuffer = new GpuBuffer(host.device, created.value, host.scope);
        bound.vertexCapacity = size;
      }
      const written = host.device.queue.writeBuffer(
        bound.vertexBuffer.handle,
        0,
        batch.bytes,
        0,
        bytes,
      );
      return written.ok
        ? { ok: true, value: undefined }
        : overlayFail('overlay-upload-failed', written.error);
    } catch (cause) {
      return overlayFail('overlay-upload-failed', cause);
    }
  }

  get vertexBuffer(): Buffer | undefined {
    return this.bound?.vertexBuffer?.handle;
  }

  private program(
    host: DebugOverlayHost,
    shader: DebugOverlayShader,
  ): OverlayStep<OverlayProgram, 'overlay-pipeline-failed'> {
    const bound = this.bind(host);
    if (bound.program !== undefined) return { ok: true, value: bound.program };
    const factory = host.shaderModules;
    if (factory === undefined)
      return overlayFail(
        'overlay-pipeline-failed',
        new Error('the Renderer exposes no shader module factory'),
      );
    const vertex = factory.createShaderModule({
      code: shader.vertexWgsl,
      label: 'debug-overlay-vs',
    });
    if (!vertex.ok) return overlayFail('overlay-pipeline-failed', vertex.error);
    const fragment = factory.createShaderModule({
      code: shader.fragmentWgsl,
      label: 'debug-overlay-fs',
    });
    if (!fragment.ok) return overlayFail('overlay-pipeline-failed', fragment.error);
    const bgl = host.device.createBindGroupLayout({
      label: 'debug-overlay-bind-group-layout',
      entries: [
        {
          binding: 0,
          visibility: 1,
          buffer: { type: 'uniform', minBindingSize: OVERLAY_UNIFORM_BYTES },
        },
      ],
    });
    if (!bgl.ok) return overlayFail('overlay-pipeline-failed', bgl.error);
    const layout = host.device.createPipelineLayout({
      label: 'debug-overlay-pipeline-layout',
      bindGroupLayouts: [bgl.value],
    });
    if (!layout.ok) return overlayFail('overlay-pipeline-failed', layout.error);
    bound.program = {
      bindGroupLayout: bgl.value,
      pipelineLayout: layout.value,
      vertex: vertex.value,
      fragment: fragment.value,
      pipelines: new Map(),
    };
    return { ok: true, value: bound.program };
  }

  pipelineFor(
    host: DebugOverlayHost,
    shader: DebugOverlayShader,
    format: TextureFormat,
  ): OverlayStep<RenderPipeline, 'overlay-pipeline-failed'> {
    const program = this.program(host, shader);
    if (!program.ok) return program;
    const cached = program.value.pipelines.get(format);
    if (cached !== undefined) return { ok: true, value: cached };
    const created = host.device.createRenderPipeline({
      label: 'debug-overlay-pso',
      layout: program.value.pipelineLayout,
      vertex: {
        module: program.value.vertex,
        entryPoint: shader.vertexEntry,
        buffers: [
          {
            arrayStride: shader.vertexStrideBytes,
            stepMode: 'vertex',
            attributes: shader.attributes.map((attribute) => ({ ...attribute })),
          },
        ],
      },
      primitive: { topology: 'line-list' },
      fragment: {
        module: program.value.fragment,
        entryPoint: shader.fragmentEntry,
        targets: [{ format }],
      },
    });
    if (!created.ok) return overlayFail('overlay-pipeline-failed', created.error);
    program.value.pipelines.set(format, created.value);
    return { ok: true, value: created.value };
  }

  viewBinding(
    host: DebugOverlayHost,
    shader: DebugOverlayShader,
    scope: DeviceScope,
  ): OverlayStep<
    { readonly uniform: GpuBuffer; readonly bindGroup: BindGroup },
    'overlay-upload-failed' | 'overlay-pipeline-failed'
  > {
    const program = this.program(host, shader);
    if (!program.ok) return program;
    const created = host.device.createBuffer({
      size: OVERLAY_UNIFORM_BYTES,
      usage: UNIFORM_BUFFER_USAGE,
      label: 'debug-overlay-uniform',
    });
    if (!created.ok) return overlayFail('overlay-upload-failed', created.error);
    const uniform = new GpuBuffer(host.device, created.value, scope);
    const group = host.device.createBindGroup({
      label: 'debug-overlay-bindgroup',
      layout: program.value.bindGroupLayout,
      entries: [
        {
          binding: 0,
          resource: {
            kind: 'buffer',
            value: { buffer: created.value, offset: 0, size: OVERLAY_UNIFORM_BYTES },
          },
        },
      ],
    });
    if (!group.ok) {
      uniform.destroy();
      return overlayFail('overlay-pipeline-failed', group.error);
    }
    return { ok: true, value: { uniform, bindGroup: group.value } };
  }

  dispose(): void {
    const bound = this.bound;
    this.bound = undefined;
    if (bound?.scope.isAlive()) bound.vertexBuffer?.destroy();
  }
}

export const RENDER_DEBUG_OVERLAY_PREPARE_SYSTEM = 'render-debug-overlay-prepare';
export const RENDER_DEBUG_OVERLAY_DISCARD_SYSTEM = 'render-debug-overlay-discard';

export const DebugOverlayHolder = defineResource<DebugOverlayHolderState>('DebugOverlayHolder');

export interface DebugOverlayHolderState {
  readonly residency: DebugOverlayResidency;
  outcome: DebugOverlayOutcome | undefined;
  readonly reported: Set<DebugOverlayFailureCode>;
  readonly failing: Set<DebugOverlayFailureCode>;
}

interface ViewDebugOverlayState {
  frame: number;
  outcome: DebugOverlayOutcome;
  binding:
    | { readonly scope: DeviceScope; readonly uniform: GpuBuffer; readonly bindGroup: BindGroup }
    | undefined;
}

export const ViewDebugOverlay = defineViewStateComponent('ViewDebugOverlay');

export function debugOverlayHolderOf(
  world: World | undefined,
): DebugOverlayHolderState | undefined {
  return world?.hasResource(DebugOverlayHolder) === true
    ? world.getResource<DebugOverlayHolderState>(DebugOverlayHolder)
    : undefined;
}

function hostOf(internals: RenderSystemInternals): DebugOverlayHost {
  return {
    device: internals.device,
    scope: internals.deviceScope,
    shaderModules: internals.immediateShaderModuleFactory ?? internals.shaderModuleFactory,
  };
}

function reportFailure(
  holder: DebugOverlayHolderState,
  internals: RenderSystemInternals,
  code: DebugOverlayFailureCode,
  cause: unknown,
): void {
  holder.failing.add(code);
  if (holder.reported.has(code)) return;
  holder.reported.add(code);
  internals.errorRegistry.fire(new DebugOverlayFailedError(code, cause));
}

function viewStateOf(world: World, entity: EntityHandle): ViewDebugOverlayState | undefined {
  return readViewState<ViewDebugOverlayState>(world, entity, ViewDebugOverlay);
}

export function viewDebugOverlayOf(
  world: World,
  entity: EntityHandle | undefined,
): DebugOverlayOutcome | undefined {
  if (entity === undefined) return undefined;
  const state = viewStateOf(world, entity);
  return state?.frame === renderSubmission(world).frame ? state.outcome : undefined;
}

export function inspectDebugOverlay(world: World | undefined): DebugOverlayInspection | undefined {
  const outcome = debugOverlayHolderOf(world)?.outcome;
  if (outcome === undefined) return undefined;
  if (outcome.kind === 'none') return { frame: outcome.frame, kind: 'none' };
  if (outcome.kind === 'staged')
    return {
      frame: outcome.frame,
      kind: 'staged',
      vertexCount: outcome.vertexCount,
      truncated: outcome.truncated,
    };
  return { frame: outcome.frame, kind: 'failed', code: outcome.code };
}

function prepareFrame(
  holder: DebugOverlayHolderState,
  internals: RenderSystemInternals | undefined,
  frame: number,
): DebugOverlayOutcome {
  const source = internals?.debugOverlay;
  if (internals === undefined || source === undefined) return { kind: 'none', frame };
  let batch: ReturnType<RenderDebugOverlay['take']>;
  try {
    batch = source.take();
  } catch (cause) {
    return { kind: 'failed', frame, code: 'overlay-source-failed', cause };
  }
  if (batch === null || batch.vertexCount === 0) return { kind: 'none', frame };
  const uploaded = holder.residency.upload(hostOf(internals), batch);
  if (!uploaded.ok) return { kind: 'failed', frame, code: uploaded.code, cause: uploaded.cause };
  return { kind: 'staged', frame, vertexCount: batch.vertexCount, truncated: batch.truncated };
}

function resolveViewBinding(
  holder: DebugOverlayHolderState,
  internals: RenderSystemInternals,
  state: ViewDebugOverlayState,
  outcome: DebugOverlayOutcome,
  frame: number,
): { outcome: DebugOverlayOutcome; binding: ViewDebugOverlayState['binding'] } {
  const scope = recordContext(internals).deviceScope;
  let binding = state.binding;
  if (binding?.scope !== scope || !scope.isAlive() || binding.uniform.device !== internals.device)
    binding = undefined;
  if (outcome.kind !== 'staged' || binding !== undefined) return { outcome, binding };
  const created = holder.residency.viewBinding(
    hostOf(internals),
    internals.debugOverlay?.shader as NonNullable<typeof internals.debugOverlay>['shader'],
    scope,
  );
  if (!created.ok)
    return {
      outcome: { kind: 'failed', frame, code: created.code, cause: created.cause },
      binding: undefined,
    };
  binding = { ...created.value, scope };
  scope._adopt('listener', binding, (owned) => {
    if (state.binding === owned) state.binding = undefined;
  });
  return { outcome, binding };
}

export function registerDebugOverlaySystems(world: World): void {
  if (world.hasResource(DebugOverlayHolder)) return;
  const holder: DebugOverlayHolderState = {
    residency: new DebugOverlayResidency(),
    outcome: undefined,
    reported: new Set(),
    failing: new Set(),
  };
  world.insertResource(DebugOverlayHolder, holder);
  addSimpleSystem(world, RenderPrepare, {
    set: RenderDebugOverlayPrepareOrder,
    name: RENDER_DEBUG_OVERLAY_PREPARE_SYSTEM,
    after: [RenderViewFrameOrder],
    queries: [{ read: [ViewRecorder, ViewFrame], optional: [ViewDebugOverlay] }],
    fn: (world, [rows]) => {
      const frame = renderSubmission(world).frame;
      holder.failing.clear();
      const staged: {
        entity: EntityHandle;
        internals: RenderSystemInternals;
        existing: ViewDebugOverlayState | undefined;
      }[] = [];
      rows.forEach((row) => {
        const entity = row.entity;
        const view = requireViewState<ViewFrameState>(world, entity, ViewFrame);
        if (view.frame !== frame || view.result?.ok !== true || view.mode !== true) return;
        staged.push({
          entity,
          internals: requireViewOwner(world, entity).internals,
          existing: viewStateOf(world, entity),
        });
      });
      const outcome = prepareFrame(holder, staged[0]?.internals, frame);
      if (
        staged.length > 0 &&
        (staged[0]?.internals.debugOverlay !== undefined || holder.outcome !== undefined)
      )
        holder.outcome = outcome;
      let first: PendingViewStates<ViewDebugOverlayState> | undefined;
      for (const { entity, internals, existing } of staged) {
        const state: ViewDebugOverlayState = existing ?? { frame, outcome, binding: undefined };
        const resolved = resolveViewBinding(holder, internals, state, outcome, frame);
        if (resolved.outcome.kind === 'failed')
          reportFailure(holder, internals, resolved.outcome.code, resolved.outcome.cause);
        state.frame = frame;
        state.outcome = resolved.outcome;
        state.binding = resolved.binding;
        if (existing === undefined) {
          first ??= [];
          first.push({ entity, state });
        }
      }
      attachViewStates(world, ViewDebugOverlay, first);
      for (const code of [...holder.reported])
        if (!holder.failing.has(code)) holder.reported.delete(code);
    },
  });
  addSimpleSystem(world, RenderCleanup, {
    set: RenderDebugOverlayDiscardOrder,
    name: RENDER_DEBUG_OVERLAY_DISCARD_SYSTEM,
    queries: [{ read: [ViewDebugOverlay], optional: [ViewSubmission] }],
    fn: (world, [views]) => {
      const frame = renderSubmission(world).frame;
      views.forEach((row) => {
        const entity = row.entity;
        if (
          readViewField(world, entity, ViewSubmission, 'accepted') === true &&
          requireViewField(world, entity, ViewSubmission, 'attempt') === frame
        )
          return;
        const state = requireViewState<ViewDebugOverlayState>(world, entity, ViewDebugOverlay);
        if (state.outcome.kind === 'staged') state.outcome = { kind: 'none', frame };
      });
      if (!renderSubmission(world).accepted && holder.outcome?.kind === 'staged')
        holder.outcome = { kind: 'none', frame };
    },
  });
}

export function consumeDebugOverlay(runtime: {
  readonly renderWorld?: World | undefined;
  readonly viewEntity?: EntityHandle | undefined;
}): DebugOverlayOutcome {
  const outcome =
    runtime.renderWorld === undefined
      ? undefined
      : viewDebugOverlayOf(runtime.renderWorld, runtime.viewEntity);
  if (outcome === undefined)
    throw new Error(`${RENDER_DEBUG_OVERLAY_PREPARE_SYSTEM} did not prepare this view's overlay`);
  return outcome;
}

export function encodeDebugOverlay(
  runtime: RenderSystemInternals,
  pass: RhiRenderPassEncoder,
  viewProj: Mat4,
  format: TextureFormat,
): void {
  const world = runtime.renderWorld;
  const holder = debugOverlayHolderOf(world);
  const source = runtime.debugOverlay;
  const entity = runtime.viewEntity;
  if (world === undefined || holder === undefined || source === undefined || entity === undefined)
    throw new Error(`${RENDER_DEBUG_OVERLAY_PREPARE_SYSTEM} did not prepare this view's overlay`);
  const state = viewStateOf(world, entity);
  const outcome = consumeDebugOverlay(runtime);
  if (outcome.kind !== 'staged' || state?.binding === undefined) return;
  const skip = (code: DebugOverlayFailureCode, cause: unknown): void => {
    state.outcome = { kind: 'failed', frame: outcome.frame, code, cause };
    holder.outcome = state.outcome;
    reportFailure(holder, runtime, code, cause);
  };
  const pipeline = holder.residency.pipelineFor(hostOf(runtime), source.shader, format);
  if (!pipeline.ok) {
    skip(pipeline.code, pipeline.cause);
    return;
  }
  const vertexBuffer = holder.residency.vertexBuffer;
  if (vertexBuffer === undefined) {
    skip('overlay-upload-failed', new Error('no vertex buffer'));
    return;
  }
  const written = runtime.device.queue.writeBuffer(
    state.binding.uniform.handle,
    0,
    new Float32Array(viewProj),
  );
  if (!written.ok) {
    skip('overlay-upload-failed', written.error);
    return;
  }
  pass.setPipeline(pipeline.value);
  pass.setBindGroup(0, state.binding.bindGroup);
  pass.setVertexBuffer(0, vertexBuffer);
  pass.draw(outcome.vertexCount);
}

export function debugOverlayInspectionField(world: World | undefined): {
  readonly debugOverlay?: DebugOverlayInspection;
} {
  const debugOverlay = inspectDebugOverlay(world);
  return { ...(debugOverlay === undefined ? {} : { debugOverlay }) };
}
