import type {
  GraphAccess,
  GraphBuffer,
  GraphResourceResolver,
  GraphTextureView,
  RenderGraphFrame,
} from '@forgeax/engine-render-graph';
import type {
  BindGroup,
  BindGroupEntry,
  BindGroupLayout,
  BindGroupLayoutEntry,
  Buffer,
  ComputePipeline,
  RhiDevice,
  Sampler,
  ShaderModule,
  TextureView,
} from '@forgeax/engine-rhi';
import { type ComputePipelineDescriptor, err, type Result, RhiError } from '@forgeax/engine-rhi';
import { type ShaderSource, shaderSourceDescriptor } from '@forgeax/engine-types';
import { bgBuf, bglBuf, bglSamp, bglTex, bgSamp, bgView } from './assembly/bgl-helpers';
import { getOrCreateFromChain } from './record/mesh-ssbo';
import type { _InternalRenderPipelineContext } from './record/render-context';
import type { RenderPipelineFrame } from './render-pipeline';
import { markPipelinePreparationPending } from './render-system-presentation';

/** One lazily built renderer-owned compute program plus its bind-group cache. */
export interface ComputeState {
  readonly label: string;
  readonly pipeline: ComputePipeline;
  readonly layout: BindGroupLayout;
  readonly bindGroups: WeakMap<object, unknown>;
}

/** One actual graph stage prepares and records through the same program state. */
export function createComputeStatePreparation(
  source: (frame: RenderGraphFrame) => string | ShaderSource | undefined,
  label: string,
  entries: readonly unknown[],
  entryPoint: string,
  constants?: Readonly<Record<string, number>>,
) {
  let current:
    | {
        readonly device: RhiDevice;
        readonly source: string | ShaderSource;
        readonly layout: BindGroupLayout;
        result?: Result<ComputePipeline, RhiError>;
        state?: ComputeState;
      }
    | undefined;
  return (frame: RenderGraphFrame): ComputeState | undefined => {
    const selected = source(frame);
    if (selected === undefined) return undefined;
    const { runtime, frameState } = frame as _InternalRenderPipelineContext;
    if (current === undefined || current.device !== runtime.device || current.source !== selected) {
      const factory = runtime.shaderModuleFactory;
      if (factory === undefined) throw computePipelineError(`${label} shader module`);
      const module = factory.createShaderModule(shaderSourceDescriptor(selected, label));
      if (!module.ok) {
        if (factory.isPending?.(module.error) !== true) throw module.error;
        markPipelinePreparationPending(frameState, {
          code: 'scene-pipeline-preparation',
        });
        return undefined;
      }
      const prepared = computeStateDescriptor(
        runtime.device,
        module.value,
        label,
        entries,
        entryPoint,
        constants,
      );
      const flight = {
        device: runtime.device,
        source: selected,
        layout: prepared.layout,
      } as NonNullable<typeof current>;
      current = flight;
      const create = runtime.device.createComputePipelineAsync;
      const result =
        create === undefined
          ? runtime.device.createComputePipeline(prepared.descriptor)
          : create.call(runtime.device, prepared.descriptor);
      if (result instanceof Promise) {
        // The backend's existing pendingRuntimeCompilation owns the receipt signal.
        result.then(
          (result) => {
            flight.result = result;
          },
          (cause: unknown) => {
            flight.result = err(
              cause instanceof RhiError
                ? cause
                : new RhiError({
                    code: 'webgpu-runtime-error',
                    expected: `${label} native compilation completes`,
                    hint: String(cause),
                  }),
            );
          },
        );
      } else flight.result = result;
    }
    if (current.result === undefined) {
      markPipelinePreparationPending(frameState, {
        code: 'scene-pipeline-preparation',
      });
      return undefined;
    }
    if (!current.result.ok) {
      const error = current.result.error;
      current = undefined;
      throw error;
    }
    current.state ??= {
      label,
      pipeline: current.result.value,
      layout: current.layout,
      bindGroups: new WeakMap(),
    };
    return current.state;
  };
}

type ComputeBinding =
  | {
      readonly binding: number;
      readonly resource: { readonly kind: 'textureView'; readonly value: TextureView };
    }
  | {
      readonly binding: number;
      readonly resource: { readonly kind: 'sampler'; readonly value: Sampler };
    }
  | {
      readonly binding: number;
      readonly resource: {
        readonly kind: 'buffer';
        readonly value: { readonly buffer: Buffer; readonly size?: number };
      };
    };

export function computePipelineError(stage: string): RhiError {
  return new RhiError({
    code: 'rhi-not-available',
    expected: `${stage} compute pipeline to be available`,
    hint: 'construct the renderer through a backend pack with shader module support',
  });
}

/** Build against the exact module witness already admitted by its factory. */
export function createComputeStateForModule(
  device: RhiDevice,
  module: ShaderModule,
  label: string,
  entries: readonly unknown[],
  entryPoint: string,
  constants?: Readonly<Record<string, number>>,
): ComputeState {
  const prepared = computeStateDescriptor(device, module, label, entries, entryPoint, constants);
  return {
    label,
    pipeline: device.createComputePipeline(prepared.descriptor).unwrap(),
    layout: prepared.layout,
    bindGroups: new WeakMap(),
  };
}

function computeStateDescriptor(
  device: RhiDevice,
  module: ShaderModule,
  label: string,
  entries: readonly unknown[],
  entryPoint: string,
  constants?: Readonly<Record<string, number>>,
): { readonly layout: BindGroupLayout; readonly descriptor: ComputePipelineDescriptor } {
  const layout = device
    .createBindGroupLayout({ label: `${label}.bind-group-layout`, entries: entries as never })
    .unwrap();
  const pipelineLayout = device
    .createPipelineLayout({ label: `${label}.pipeline-layout`, bindGroupLayouts: [layout] })
    .unwrap();
  return {
    layout,
    descriptor: {
      label,
      layout: pipelineLayout,
      compute: { module, entryPoint, ...(constants === undefined ? {} : { constants }) },
    },
  };
}

export type GraphPassBinding =
  | {
      readonly binding: number;
      readonly view: GraphTextureView;
      readonly sampleType: GPUTextureSampleType;
      readonly dimension?: GPUTextureViewDimension;
    }
  | {
      readonly binding: number;
      readonly view: GraphTextureView;
      readonly storageFormat: GPUTextureFormat;
      readonly dimension?: '2d' | '3d';
    }
  | {
      readonly binding: number;
      readonly buffer: GraphBuffer | undefined;
      /** The graph tracks this phase's use of the shader's read_write storage binding. */
      readonly storageAccess?: 'storage-write' | 'storage-read';
      readonly readOnlyStorage?: true;
      readonly size?: number;
      readonly minBindingSize?: number;
    }
  | { readonly binding: number; readonly sampler: true };

function resolveSlot(
  slot: GraphPassBinding,
  resources: GraphResourceResolver,
  sampler: Sampler | undefined,
  label: string,
): TextureView | Buffer | Sampler {
  if ('view' in slot) return resolvedGraphView(resources, slot.view);
  if ('buffer' in slot && slot.buffer !== undefined)
    return resolvedGraphBuffer(resources, slot.buffer);
  if ('sampler' in slot && sampler !== undefined) return sampler;
  throw computePipelineError(`${label} binding ${slot.binding}`);
}

function physicalEntry(slot: GraphPassBinding, handle: object): BindGroupEntry {
  if ('view' in slot) return bgView(slot.binding, handle as TextureView);
  if ('buffer' in slot) return bgBuf(slot.binding, handle as Buffer, undefined, slot.size);
  return bgSamp(slot.binding, handle as Sampler);
}

/** Fixed binding slots own the dependency, layout and physical range used by a graph pass. */
export class GraphPassBindings {
  constructor(readonly slots: readonly GraphPassBinding[]) {}

  accesses(): GraphAccess[] {
    const accesses: GraphAccess[] = [];
    for (const slot of this.slots) {
      if ('view' in slot)
        accesses.push({
          resource: slot.view,
          usage: 'storageFormat' in slot ? 'storage-write' : 'sampled-read',
        });
      else if ('buffer' in slot && slot.buffer !== undefined)
        accesses.push({ resource: slot.buffer, usage: slot.storageAccess ?? 'uniform-read' });
    }
    return accesses;
  }

  layout(visibility: number): BindGroupLayoutEntry[] {
    return this.slots.map((slot) => {
      const { binding } = slot;
      if ('sampleType' in slot) return bglTex(binding, visibility, slot.sampleType, slot.dimension);
      if ('storageFormat' in slot)
        return {
          binding,
          visibility,
          storageTexture: {
            access: 'write-only',
            format: slot.storageFormat,
            viewDimension: slot.dimension ?? '2d',
          },
        };
      if ('buffer' in slot)
        return bglBuf(
          binding,
          visibility,
          slot.readOnlyStorage === true
            ? 'read-only-storage'
            : slot.storageAccess === undefined
              ? 'uniform'
              : 'storage',
          undefined,
          slot.minBindingSize,
        );
      return bglSamp(binding, visibility);
    });
  }

  /** Direct writers bind the current physical resources without retaining them between frames. */
  entries(resources: GraphResourceResolver, label: string, sampler?: Sampler): BindGroupEntry[] {
    return this.slots.map((slot) =>
      physicalEntry(slot, resolveSlot(slot, resources, sampler, label)),
    );
  }

  bind(
    frame: RenderGraphFrame,
    resources: GraphResourceResolver,
    state: Pick<ComputeState, 'label' | 'layout' | 'bindGroups'>,
    sampler?: Sampler,
    groupLabel?: string,
  ): BindGroup {
    const handles = this.slots.map((slot) => resolveSlot(slot, resources, sampler, state.label));
    return getOrCreateFromChain(
      state.bindGroups,
      handles,
      state.label,
      () => {
        const entries = this.slots.map((slot, i) => physicalEntry(slot, handles[i] as object));
        return (frame as RenderPipelineFrame).runtime.device
          .createBindGroup({
            layout: state.layout,
            entries,
            ...(groupLabel === undefined ? {} : { label: groupLabel }),
          })
          .unwrap();
      },
      (frame as _InternalRenderPipelineContext).bindGroupCounts,
    );
  }
}

export function computeBindGroup(
  frame: RenderGraphFrame,
  state: Pick<ComputeState, 'label' | 'layout' | 'bindGroups'>,
  entries: readonly ComputeBinding[],
): BindGroup {
  const device = (frame as RenderPipelineFrame).runtime.device;
  return getOrCreateFromChain(
    state.bindGroups,
    entries.map(({ resource }) =>
      resource.kind === 'buffer' ? resource.value.buffer : resource.value,
    ),
    state.label,
    () => device.createBindGroup({ layout: state.layout, entries }).unwrap(),
    (frame as _InternalRenderPipelineContext).bindGroupCounts,
  );
}

function unwrapResult<T>(result: Result<T, unknown>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

export function resolvedGraphView(
  resources: GraphResourceResolver,
  view: GraphTextureView,
): TextureView {
  return unwrapResult(resources.textureView(view));
}

export function resolvedGraphBuffer(resources: GraphResourceResolver, buffer: GraphBuffer): Buffer {
  return unwrapResult(resources.buffer(buffer));
}
