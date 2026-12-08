import type {
  GraphAccess,
  GraphBuffer,
  GraphResourceResolver,
  GraphTexture,
  GraphTextureView,
  RasterDepthStencilAttachment,
  RenderGraphBuilder,
  RenderGraphFrame,
  RenderGraphNativePass,
} from '@forgeax/engine-render-graph';
import { RenderGraphError } from '@forgeax/engine-render-graph';
import type {
  BindGroup,
  RenderPassDepthStencilAttachment,
  RhiRenderPassEncoder,
  TextureFormat,
} from '@forgeax/engine-rhi';
import { err, ok, type Result } from '@forgeax/engine-types';
import { type RenderError, RenderFeatureStageFailedError } from '../errors/render';
import type {
  PreparedGraphicsResolvedResource,
  PreparedGraphicsResolvedSnapshot,
} from '../prepare/prepared-graphics-resolver';
import { addBeforePassDepthSnapshot } from '../record/scene-depth-snapshot';
import type { SceneDataTarget } from '../temporal/scene-data';
import { throwFeatureRecordingFailure } from './error-reporting';
import { currentRenderFeaturePass } from './frame-execution';
import type { RenderFeatureResolvedGpuBuffer } from './prepared-gpu-work';
import type {
  RenderFeatureGraphicsPassDescriptor,
  RenderFeaturePreparedGraphicsState,
  RenderFeaturePreparedRef,
} from './prepared-graphics';
import { validateOwnedRenderFeatureGraphicsPass } from './prepared-graphics';
import {
  createRenderFeatureGraphBufferState,
  importRenderFeatureGraphBuffer,
  type RenderFeatureGraphBufferState,
} from './render-graph-resources';
import type { RenderFeatureTargetHandle } from './targets';
import type { RenderFeatureTextureReference } from './texture-source';

export interface RenderFeatureGraphTarget {
  /** Present on Standard's concrete feature ports, including string-authored depth aliases. */
  readonly kind?: import('./targets').RenderFeatureTargetKind;
  readonly texture: GraphTexture;
  readonly view: GraphTextureView;
  readonly resolveTarget?: GraphTextureView | undefined;
}

export type RenderFeatureGraphTargetResolver = (
  resource: string | RenderFeatureTargetHandle | SceneDataTarget | RenderFeatureTextureReference,
) => RenderFeatureGraphTarget | undefined;

export type RenderFeatureGraphBindingsResolution =
  | BindGroup
  | {
      readonly handle: BindGroup;
      readonly dynamicOffsets?: readonly number[];
    };

export type RenderFeatureGraphBindingsResolver<FrameCtx extends RenderGraphFrame> = (input: {
  readonly frame: FrameCtx;
  readonly binding: Extract<PreparedGraphicsResolvedResource, { readonly kind: 'bindings' }>;
  readonly resources: GraphResourceResolver;
  readonly resolveTarget: RenderFeatureGraphTargetResolver;
  readonly resolveGpuResource?: (name: string) => RenderFeatureResolvedGpuBuffer | undefined;
  readonly sampledDepthViews?: ReadonlyMap<GraphTexture, GraphTextureView> | undefined;
}) => RenderFeatureGraphBindingsResolution | undefined;

function resolveWithDepthSnapshot(
  resolve: RenderFeatureGraphTargetResolver,
  source: RenderFeatureGraphTarget | undefined,
  sampled: RenderFeatureGraphTarget | undefined,
): RenderFeatureGraphTargetResolver {
  if (source === undefined || sampled === undefined) return resolve;
  return (resource) => {
    const target = resolve(resource);
    return target?.texture === source.texture ? sampled : target;
  };
}

/** Prepared draws embedded by the owning pipeline into its light-view passes. */
export interface RenderFeatureShadowDraws<FrameCtx extends RenderGraphFrame> {
  readonly accesses: readonly GraphAccess[];
  encode(
    pass: RhiRenderPassEncoder,
    frame: FrameCtx,
    resources: GraphResourceResolver,
    view: BindGroup,
  ): void;
}

interface ResolvedDrawBuffers {
  readonly vertex: ReadonlyMap<object, GraphBuffer>;
  readonly index: ReadonlyMap<object, GraphBuffer>;
  readonly indirect: ReadonlyMap<object, GraphBuffer>;
}

function missing(
  featureIdentity: string,
  order: number,
  cause?: Error,
): RenderFeatureStageFailedError {
  return new RenderFeatureStageFailedError(
    featureIdentity,
    order,
    'record',
    'renderer-recover',
    cause,
  );
}

function missingTarget(
  featureIdentity: string,
  order: number,
  pass: string,
  role: string,
  target: unknown,
): RenderFeatureStageFailedError {
  const label =
    typeof target === 'string'
      ? target
      : target !== null && typeof target === 'object' && 'name' in target
        ? String(target.name)
        : '<unnamed>';
  return missing(
    featureIdentity,
    order,
    new Error(`Raster pass "${pass}" could not resolve ${role} target "${label}".`),
  );
}

function hasStencilAspect(format: TextureFormat): boolean {
  return (
    format === 'stencil8' || format === 'depth24plus-stencil8' || format === 'depth32float-stencil8'
  );
}

function depthSnapshotError(
  resourceLabel: string,
  field: string,
  expected: string,
  hint: string,
  expectedValue: string,
  actual: string,
): RenderGraphError {
  return new RenderGraphError({
    code: 'resource-descriptor-invalid',
    expected,
    hint,
    detail: { resourceLabel, field, expected: expectedValue, actual },
  });
}

function depthSnapshotFailure(
  name: string,
  descriptor: RenderFeatureGraphicsPassDescriptor,
  sampledTarget: { readonly sampleCount: number },
): RenderGraphError | undefined {
  if (descriptor.sceneDepth !== 'before-pass')
    return depthSnapshotError(
      name,
      'sceneDepth',
      'an explicit before-pass depth snapshot for a sampled depth writer',
      'declare sceneDepth: before-pass or disable depth writes in the authored material',
      'before-pass',
      descriptor.sceneDepth ?? 'undeclared',
    );
  if (sampledTarget.sampleCount !== 1)
    return depthSnapshotError(
      name,
      'sampleCount',
      'a single-sample depth snapshot for sampled depth-writing materials',
      'use a single-sample scene target; multisampled depth needs an independent snapshot producer',
      '1',
      String(sampledTarget.sampleCount),
    );
  return undefined;
}

function depthStencilOperations(
  depth: NonNullable<RenderFeatureGraphicsPassDescriptor['attachments']['depthStencil']>,
  readOnly: boolean,
): Omit<RenderPassDepthStencilAttachment, 'view'> {
  const stencil = hasStencilAspect(depth.format);
  return readOnly
    ? { depthReadOnly: true, ...(stencil ? { stencilReadOnly: true } : {}) }
    : {
        ...(depth.depthClearValue === undefined ? {} : { depthClearValue: depth.depthClearValue }),
        depthLoadOp: depth.depthLoadOp,
        depthStoreOp: depth.depthStoreOp,
        ...(stencil
          ? {
              stencilLoadOp: depth.depthLoadOp,
              stencilStoreOp: depth.depthStoreOp,
            }
          : {}),
      };
}

function resolved(
  snapshot: PreparedGraphicsResolvedSnapshot,
  reference: RenderFeaturePreparedRef,
): PreparedGraphicsResolvedResource | undefined {
  return snapshot.resolve(reference);
}

type DrawGpuBuffer = RenderFeatureResolvedGpuBuffer & {
  readonly byteOffset?: number;
  readonly byteLength?: number;
};

const toDrawGpuBuffer = (
  resource: Extract<PreparedGraphicsResolvedResource, { kind: 'vertex-data' | 'index-data' }>,
): DrawGpuBuffer => ({
  buffer: resource.handle,
  size: resource.size,
  physicalUsage: resource.physicalUsage,
  ...(resource.byteOffset === undefined ? {} : { byteOffset: resource.byteOffset }),
  ...(resource.byteLength === undefined ? {} : { byteLength: resource.byteLength }),
});

/** Physical draw inputs shared by readiness ordering and graph imports. */
export function resolveRenderFeatureDrawBuffers(
  featureIdentity: string,
  order: number,
  descriptor: RenderFeatureGraphicsPassDescriptor,
  snapshot: PreparedGraphicsResolvedSnapshot,
): Result<
  {
    vertex: Map<object, DrawGpuBuffer>;
    index: Map<object, DrawGpuBuffer>;
    indirect: Map<object, RenderFeatureResolvedGpuBuffer>;
  },
  RenderError
> {
  const vertex = new Map<object, DrawGpuBuffer>();
  const index = new Map<object, DrawGpuBuffer>();
  const indirect = new Map<object, RenderFeatureResolvedGpuBuffer>();
  for (const draw of descriptor.draws) {
    for (const binding of draw.vertexData) {
      const resource = resolved(snapshot, binding.resource);
      if (resource?.kind !== 'vertex-data') return err(missing(featureIdentity, order));
      vertex.set(binding.resource, toDrawGpuBuffer(resource));
    }
    if (draw.indexData !== undefined) {
      const resource = resolved(snapshot, draw.indexData.resource);
      if (resource?.kind !== 'index-data') return err(missing(featureIdentity, order));
      index.set(draw.indexData.resource, toDrawGpuBuffer(resource));
    }
    if (draw.kind === 'draw-indirect' || draw.kind === 'draw-indexed-indirect') {
      const resource = snapshot.resolveGpuBuffer?.(draw.command.buffer);
      if (resource === undefined) return err(missing(featureIdentity, order));
      indirect.set(draw.command.buffer, resource);
    }
  }
  return ok({ vertex, index, indirect });
}

function drawBufferAccesses(buffers: ResolvedDrawBuffers): GraphAccess[] {
  return [
    ...[...buffers.vertex.values()].map((resource) => ({
      resource,
      usage: 'vertex-read' as const,
    })),
    ...[...buffers.index.values()].map((resource) => ({ resource, usage: 'index-read' as const })),
    ...[...buffers.indirect.values()].map((resource) => ({
      resource,
      usage: 'indirect-read' as const,
    })),
  ];
}

export class RenderFeatureRasterGraphProjection<FrameCtx extends RenderGraphFrame> {
  private readonly buffers: RenderFeatureGraphBufferState;
  private sampledDepthViews?: Map<GraphTexture, GraphTextureView>;

  private sampledView(
    target: RenderFeatureGraphTarget,
    depthSnapshot: boolean,
  ): Result<GraphTextureView, RenderGraphError> {
    if (!depthSnapshot && target.kind !== 'scene-depth') return ok(target.view);
    const known = this.sampledDepthViews?.get(target.texture);
    if (known !== undefined) return ok(known);
    const view = depthSnapshot
      ? ok(target.view)
      : this.builder.view(target.texture, { aspect: 'depth-only', dimension: '2d' });
    if (!view.ok) {
      // An owner-sized imported image supplies its own view. Its physical depth
      // sample is resolved by the owner at execution, as with other imported slices.
      const { code, detail } = view.error;
      return code === 'resource-descriptor-invalid' &&
        detail &&
        'field' in detail &&
        detail.field === 'view'
        ? ok(target.view)
        : view;
    }
    this.sampledDepthViews ??= new Map();
    this.sampledDepthViews.set(target.texture, view.value);
    return view;
  }

  constructor(
    private readonly builder: RenderGraphBuilder<FrameCtx>,
    private readonly resolveTarget: RenderFeatureGraphTargetResolver,
    private readonly resolveBindings?: RenderFeatureGraphBindingsResolver<FrameCtx>,
    buffers?: RenderFeatureGraphBufferState,
    private readonly reportError?: (error: RenderError) => void,
    private readonly standardSurfaceAccesses: readonly GraphAccess[] = [],
    private readonly viewAccesses: readonly GraphAccess[] = [],
  ) {
    this.buffers = buffers ?? createRenderFeatureGraphBufferState();
  }

  prepareShadowDraws(
    name: string,
    featureIdentity: string,
    order: number,
    descriptor: RenderFeatureGraphicsPassDescriptor,
    state: RenderFeaturePreparedGraphicsState,
    snapshot: PreparedGraphicsResolvedSnapshot,
    scope?: string,
  ): Result<RenderFeatureShadowDraws<FrameCtx>, RenderGraphError | RenderError> {
    const validated = validateOwnedRenderFeatureGraphicsPass(featureIdentity, descriptor, state);
    if (!validated.ok) return validated;
    const imported = this.importDrawBuffers(name, featureIdentity, order, descriptor, snapshot);
    if (!imported.ok) return imported;
    return ok({
      accesses: drawBufferAccesses(imported.value),
      encode: (pass, frame, resources, view) =>
        this.encode(
          name,
          featureIdentity,
          order,
          descriptor,
          snapshot,
          imported.value,
          pass,
          frame,
          resources,
          view,
          scope,
        ),
    });
  }

  private projectColorAttachments(
    name: string,
    featureIdentity: string,
    order: number,
    descriptor: RenderFeatureGraphicsPassDescriptor,
    accesses: GraphAccess[],
  ) {
    const colors = [];
    for (const attachment of descriptor.attachments.colors) {
      const target = this.resolveTarget(attachment.resource);
      if (target === undefined)
        return err(
          missingTarget(featureIdentity, order, name, 'color attachment', attachment.resource),
        );
      accesses.push({ resource: target.view, usage: 'color-attachment' } as const);
      if (target.resolveTarget !== undefined) {
        accesses.push({ resource: target.resolveTarget, usage: 'color-attachment' } as const);
      }
      colors.push({
        view: target.view,
        ...(target.resolveTarget === undefined ? {} : { resolveTarget: target.resolveTarget }),
        loadOp: attachment.loadOp,
        ...(attachment.clearValue === undefined ? {} : { clearValue: attachment.clearValue }),
        storeOp: attachment.storeOp,
      });
    }

    return ok(colors);
  }

  private importBindingAccesses(
    featureIdentity: string,
    order: number,
    descriptor: RenderFeatureGraphicsPassDescriptor,
    snapshot: PreparedGraphicsResolvedSnapshot,
    accesses: GraphAccess[],
  ): Result<never, RenderGraphError | RenderError> | undefined {
    // Import explicit and named storage/uniform buffers into the same graph so
    // compute producers order before raster consumers and leases follow retirement.
    for (const draw of descriptor.draws) {
      for (const reference of draw.bindings) {
        const binding = resolved(snapshot, reference);
        if (binding?.kind !== 'bindings') continue;
        for (const storage of binding.descriptor?.values.bufferBindings ?? []) {
          const buffer = snapshot.resolveGpuResource?.(storage.resource);
          if (buffer === undefined) return err(missing(featureIdentity, order));
          const imported = importRenderFeatureGraphBuffer(
            this.builder,
            this.buffers,
            storage.resource,
            buffer,
          );
          if (!imported.ok) return imported;
          accesses.push({
            resource: imported.value,
            usage: storage.access === 'read' ? 'storage-read' : 'storage-read-write',
          });
        }
        for (const [field, usage] of [
          ['storageBuffers', 'storage-read'],
          ['uniformBuffers', 'uniform-read'],
        ] as const) {
          const names = binding.descriptor?.values[field];
          if (!Array.isArray(names)) continue;
          for (const name of names) {
            if (typeof name !== 'string') continue;
            const physical = snapshot.resolveGpuResource?.(name);
            if (physical === undefined) continue;
            const imported = importRenderFeatureGraphBuffer(
              this.builder,
              this.buffers,
              `${name}.${featureIdentity}.${order}`,
              physical,
            );
            if (!imported.ok) return imported;
            accesses.push({ resource: imported.value, usage });
          }
        }
      }
    }
    return undefined;
  }

  addPass(
    name: string,
    featureIdentity: string,
    order: number,
    descriptor: RenderFeatureGraphicsPassDescriptor,
    state: RenderFeaturePreparedGraphicsState,
    snapshot: PreparedGraphicsResolvedSnapshot,
    enabled = true,
    scope?: string,
    graphName = name,
  ): Result<void, RenderGraphError | RenderError> {
    const validated = validateOwnedRenderFeatureGraphicsPass(featureIdentity, descriptor, state);
    if (!validated.ok) return validated;

    const accesses = [...this.viewAccesses];
    if (
      descriptor.draws.some((draw) => {
        const pipeline = resolved(snapshot, draw.pipeline);
        return pipeline?.kind === 'pipeline' && pipeline.standardLighting === true;
      })
    )
      accesses.push(...this.standardSurfaceAccesses);
    const colors = this.projectColorAttachments(name, featureIdentity, order, descriptor, accesses);
    if (!colors.ok) return colors;

    let depthStencilAttachment: RasterDepthStencilAttachment | undefined;
    let sampledDepth: RenderFeatureGraphTarget | undefined;
    let originalDepth: RenderFeatureGraphTarget | undefined;
    const depth = descriptor.attachments.depthStencil;
    if (depth !== undefined) {
      const target = this.resolveTarget(depth.resource);
      if (target === undefined)
        return err(missingTarget(featureIdentity, order, name, 'depth attachment', depth.resource));
      const sampledTarget = (descriptor.sampledTargets ?? []).find(
        (candidate) => this.resolveTarget(candidate)?.texture === target.texture,
      );
      const sampled = sampledTarget !== undefined;
      const writesDepth = descriptor.draws.some((draw) => {
        const pipeline = resolved(snapshot, draw.pipeline);
        return pipeline?.kind === 'pipeline' && pipeline.writesDepth === true;
      });
      if (sampled && writesDepth) {
        const failure = depthSnapshotFailure(name, descriptor, sampledTarget);
        if (failure !== undefined) return err(failure);
        // A material may sample existing scene depth and still write its own
        // depth. Keep both author facts without a same-pass texture feedback loop.
        const copied = addBeforePassDepthSnapshot(
          this.builder,
          target,
          `${name}.sampled-depth`,
          `${name}.sampled-depth-copy`,
          (frame) => currentRenderFeaturePass(frame, featureIdentity, name)?.enabled ?? enabled,
        );
        if (!copied.ok) return copied;
        sampledDepth = copied.value;
        originalDepth = target;
      }
      const readOnly = sampled && !writesDepth;
      accesses.push({
        resource: target.view,
        usage: readOnly ? ('depth-stencil-read' as const) : ('depth-stencil-write' as const),
      });
      depthStencilAttachment = { view: target.view, ...depthStencilOperations(depth, readOnly) };
    }

    const resolveSampled = resolveWithDepthSnapshot(
      this.resolveTarget,
      originalDepth,
      sampledDepth,
    );
    for (const sampled of descriptor.sampledTargets ?? []) {
      const target = resolveSampled(sampled);
      if (target === undefined)
        return err(missingTarget(featureIdentity, order, name, 'sampled', sampled));
      const view = this.sampledView(target, target === sampledDepth);
      if (!view.ok) return view;
      accesses.push({ resource: view.value, usage: 'sampled-read' });
    }
    const drawBuffers = this.importDrawBuffers(name, featureIdentity, order, descriptor, snapshot);
    if (!drawBuffers.ok) return drawBuffers;
    accesses.push(...drawBufferAccesses(drawBuffers.value));

    const bindings = this.importBindingAccesses(
      featureIdentity,
      order,
      descriptor,
      snapshot,
      accesses,
    );
    if (bindings !== undefined) return bindings;
    return this.builder.addRasterPass(graphName, {
      accesses,
      executeIf: (frame) =>
        currentRenderFeaturePass(frame, featureIdentity, name, scope)?.enabled ?? enabled,
      colorAttachments: colors.value,
      ...(depthStencilAttachment === undefined ? {} : { depthStencilAttachment }),
      encodeDirect: (pass, frame, resources) => {
        try {
          this.encode(
            name,
            featureIdentity,
            order,
            descriptor,
            snapshot,
            drawBuffers.value,
            pass,
            frame,
            resources,
            undefined,
            scope,
            resolveSampled,
          );
        } catch (failure) {
          throwFeatureRecordingFailure(
            failure,
            featureIdentity,
            order,
            name,
            'pipeline',
            this.reportError,
          );
        }
      },
    });
  }

  /** Current admitted work needs no graph buffer imports inside a private command segment. */
  nativePass(
    work: import('./host').RenderFeaturePlanExecutionPass,
    frame: FrameCtx,
    resources: GraphResourceResolver,
    scope?: string,
  ): RenderGraphNativePass {
    const descriptor = work.graphics;
    const snapshot = work.resolvedGraphics;
    if (descriptor === undefined || snapshot === undefined)
      throw missing(work.featureIdentity, work.order);
    const colorAttachments = descriptor.attachments.colors.map((attachment) => {
      const target = this.resolveTarget(attachment.resource);
      if (target === undefined) throw missing(work.featureIdentity, work.order);
      return {
        view: resources.textureView(target.view).unwrap(),
        ...(target.resolveTarget === undefined
          ? {}
          : { resolveTarget: resources.textureView(target.resolveTarget).unwrap() }),
        loadOp: attachment.loadOp,
        ...(attachment.clearValue === undefined ? {} : { clearValue: attachment.clearValue }),
        storeOp: attachment.storeOp,
      };
    });
    const depth = descriptor.attachments.depthStencil;
    let depthStencilAttachment: RenderPassDepthStencilAttachment | undefined;
    if (depth !== undefined) {
      const target = this.resolveTarget(depth.resource);
      if (target === undefined) throw missing(work.featureIdentity, work.order);
      const sampled = (descriptor.sampledTargets ?? []).some(
        (sampled) => this.resolveTarget(sampled)?.texture === target.texture,
      );
      const writes = descriptor.draws.some((draw) => {
        const pipeline = snapshot.resolve(draw.pipeline);
        return pipeline?.kind === 'pipeline' && pipeline.writesDepth === true;
      });
      if (sampled && writes) throw missing(work.featureIdentity, work.order);
      depthStencilAttachment = {
        view: resources.textureView(target.view).unwrap(),
        ...depthStencilOperations(depth, sampled),
      };
    }
    return {
      name: work.name,
      kind: 'raster',
      descriptor: {
        label: work.name,
        colorAttachments,
        ...(depthStencilAttachment === undefined ? {} : { depthStencilAttachment }),
      },
      encode: (pass) => {
        try {
          this.encode(
            work.name,
            work.featureIdentity,
            work.order,
            descriptor,
            snapshot,
            undefined,
            pass,
            frame,
            resources,
            undefined,
            scope,
            this.resolveTarget,
            work,
          );
        } catch (failure) {
          throwFeatureRecordingFailure(
            failure,
            work.featureIdentity,
            work.order,
            work.name,
            'pipeline',
            this.reportError,
          );
        }
      },
    };
  }

  private importDrawBuffers(
    name: string,
    featureIdentity: string,
    order: number,
    descriptor: RenderFeatureGraphicsPassDescriptor,
    snapshot: PreparedGraphicsResolvedSnapshot,
  ): Result<ResolvedDrawBuffers, RenderGraphError | RenderError> {
    const vertex = new Map<object, GraphBuffer>();
    const index = new Map<object, GraphBuffer>();
    const indirect = new Map<object, GraphBuffer>();
    const add = (
      destination: Map<object, GraphBuffer>,
      key: object,
      resource: RenderFeatureResolvedGpuBuffer,
    ): Result<void, RenderGraphError> => {
      if (destination.has(key)) return ok(undefined);
      const imported = importRenderFeatureGraphBuffer(this.builder, this.buffers, name, resource);
      if (!imported.ok) return imported;
      destination.set(key, imported.value);
      return ok(undefined);
    };

    const inputs = resolveRenderFeatureDrawBuffers(featureIdentity, order, descriptor, snapshot);
    if (!inputs.ok) return inputs;
    for (const [source, destination] of [
      [inputs.value.vertex, vertex],
      [inputs.value.index, index],
      [inputs.value.indirect, indirect],
    ] as const) {
      for (const [key, resource] of source) {
        const added = add(destination, key, resource);
        if (!added.ok) return added;
      }
    }
    return ok({ vertex, index, indirect });
  }

  private encode(
    name: string,
    featureIdentity: string,
    order: number,
    descriptor: RenderFeatureGraphicsPassDescriptor,
    snapshot: PreparedGraphicsResolvedSnapshot,
    buffers: ResolvedDrawBuffers | undefined,
    pass: RhiRenderPassEncoder,
    frame: FrameCtx,
    resources: GraphResourceResolver,
    shadowView?: BindGroup,
    scope?: string,
    resolveTarget: RenderFeatureGraphTargetResolver = this.resolveTarget,
    current = currentRenderFeaturePass(frame, featureIdentity, name, scope),
  ): void {
    if (current?.enabled === false) return;
    const activeSnapshot = current?.resolvedGraphics ?? snapshot;
    let nextDrawIndex = 0;
    for (const draw of descriptor.draws) {
      const drawIndex = nextDrawIndex++;
      const activeDraw = current?.graphics?.draws[drawIndex] ?? draw;
      if (activeDraw.enabled === false) continue;
      const pipeline = resolved(activeSnapshot, activeDraw.pipeline);
      if (pipeline?.kind !== 'pipeline')
        throw missing(
          featureIdentity,
          order,
          new Error(`Raster pass "${name}" has no prepared pipeline for draw ${drawIndex}.`),
        );
      pass.setPipeline(pipeline.handle);
      let nextGroup = 0;
      for (const reference of activeDraw.bindings) {
        const group = nextGroup++;
        const binding = resolved(activeSnapshot, reference);
        if (binding?.kind !== 'bindings')
          throw missing(
            featureIdentity,
            order,
            new Error(
              `Raster pass "${name}" has no prepared binding for draw ${drawIndex}, group ${group}.`,
            ),
          );
        const targetGroup = binding.descriptor?.values.group ?? group;
        if (shadowView !== undefined && targetGroup === 0) {
          pass.setBindGroup(0, shadowView, [0]);
          continue;
        }
        // Fullscreen feature bindings contain graph-owned texture views and a
        // per-frame params UBO. Resolve them at execution time so a retained
        // graph still follows the current post-process input and authored
        // parameters; material/view bindings remain safely cached.
        const resolvedBindings = (() => {
          const resolve = () =>
            this.resolveBindings?.({
              frame,
              binding,
              resources,
              resolveTarget,
              sampledDepthViews: this.sampledDepthViews,
              ...(activeSnapshot.resolveGpuResource === undefined
                ? {}
                : { resolveGpuResource: activeSnapshot.resolveGpuResource }),
            });
          if (
            binding.descriptor?.values.fullscreen === true ||
            binding.descriptor?.values.postProcess === true ||
            binding.descriptor?.values.waterMaterial !== undefined ||
            binding.descriptor?.values.bufferBindings !== undefined ||
            (resolveTarget !== this.resolveTarget &&
              binding.descriptor?.values.sceneDepth !== undefined)
          )
            return resolve();
          return binding.handle ?? resolve();
        })();
        const handle =
          resolvedBindings !== undefined &&
          typeof resolvedBindings === 'object' &&
          'handle' in resolvedBindings
            ? resolvedBindings.handle
            : resolvedBindings;
        if (handle === undefined)
          throw missing(
            featureIdentity,
            order,
            new Error(
              `Raster pass "${name}" could not resolve draw ${drawIndex}, group ${targetGroup} bindings.`,
            ),
          );
        const dynamicOffsets =
          resolvedBindings !== undefined &&
          typeof resolvedBindings === 'object' &&
          'handle' in resolvedBindings
            ? resolvedBindings.dynamicOffsets
            : binding.dynamicOffsets;
        pass.setBindGroup(targetGroup, handle, dynamicOffsets);
      }
      const resolveDrawBuffer = (
        handle: GraphBuffer | undefined,
        fallback: import('@forgeax/engine-rhi').Buffer | undefined,
        mustMatch?: import('@forgeax/engine-rhi').Buffer,
      ) => {
        const physical =
          buffers === undefined
            ? fallback === undefined
              ? undefined
              : ok(fallback)
            : handle === undefined
              ? undefined
              : resources.buffer(handle);
        if (physical === undefined) throw missing(featureIdentity, order);
        if (!physical.ok) throw physical.error;
        if (mustMatch !== undefined && mustMatch !== physical.value)
          throw missing(featureIdentity, order);
        return physical.value;
      };
      for (const vertex of activeDraw.vertexData) {
        const original = draw.vertexData.find((binding) => binding.slot === vertex.slot);
        const currentVertex = resolved(activeSnapshot, vertex.resource);
        if (currentVertex?.kind !== 'vertex-data') throw missing(featureIdentity, order);
        const buf = resolveDrawBuffer(
          original === undefined ? undefined : buffers?.vertex.get(original.resource),
          currentVertex.handle,
          currentVertex.handle,
        );
        if (currentVertex.byteOffset === undefined && currentVertex.byteLength === undefined)
          pass.setVertexBuffer(vertex.slot, buf);
        else
          pass.setVertexBuffer(
            vertex.slot,
            buf,
            currentVertex.byteOffset ?? 0,
            currentVertex.byteLength,
          );
      }
      if (activeDraw.indexData !== undefined) {
        const currentIndex = resolved(activeSnapshot, activeDraw.indexData.resource);
        if (currentIndex?.kind !== 'index-data') throw missing(featureIdentity, order);
        const buf = resolveDrawBuffer(
          draw.indexData === undefined ? undefined : buffers?.index.get(draw.indexData.resource),
          currentIndex.handle,
          currentIndex.handle,
        );
        if (currentIndex.byteOffset === undefined && currentIndex.byteLength === undefined)
          pass.setIndexBuffer(buf, activeDraw.indexData.format);
        else
          pass.setIndexBuffer(
            buf,
            activeDraw.indexData.format,
            currentIndex.byteOffset ?? 0,
            currentIndex.byteLength,
          );
      }
      switch (activeDraw.kind) {
        case 'draw':
          pass.draw(
            activeDraw.command.vertexCount,
            activeDraw.command.instanceCount,
            activeDraw.command.firstVertex,
            activeDraw.command.firstInstance,
          );
          break;
        case 'draw-indexed':
          pass.drawIndexed(
            activeDraw.command.indexCount,
            activeDraw.command.instanceCount,
            activeDraw.command.firstIndex,
            activeDraw.command.baseVertex,
            activeDraw.command.firstInstance,
          );
          break;
        case 'draw-indirect':
        case 'draw-indexed-indirect': {
          const buf = resolveDrawBuffer(
            buffers?.indirect.get(activeDraw.command.buffer as object),
            activeSnapshot.resolveGpuBuffer?.(activeDraw.command.buffer)?.buffer,
          );
          if (activeDraw.kind === 'draw-indirect')
            pass.drawIndirect(buf, activeDraw.command.offset ?? 0);
          else pass.drawIndexedIndirect(buf, activeDraw.command.offset ?? 0);
          break;
        }
      }
    }
  }
}
