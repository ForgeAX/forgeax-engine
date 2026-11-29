import { nowMs } from '@forgeax/engine-platform';
import {
  type ComputePipeline,
  checkPipelineLibraryAllocation,
  err,
  ok,
  ownPipelineLibrary,
  type PipelineLayout,
  type PipelineLibrary,
  type PipelineLibraryCompute,
  type PipelineLibraryExportOptions,
  type PipelineLibraryInspection,
  type PipelineLibraryLimits,
  type PipelineLibraryManifest,
  type PipelineLibraryPrepareOptions,
  type PipelineLibraryRender,
  PipelineRecipeState,
  pipelineDescriptorState,
  pipelineLibraryLimit,
  pipelineLibraryLimits,
  type RenderPipeline,
  type Result,
  RhiError,
  type ShaderModule,
} from '@forgeax/engine-rhi';
import {
  addLoadWork,
  beginLoadTimeline,
  pipelineDescriptorJson,
  snapshotPipelineDescriptor as pod,
  ShaderSource,
  sha256,
  shaderSourceForDescriptor,
} from '@forgeax/engine-types';
import { translateErrorEventToRhiError } from './internal/error-translation';
import { type CompilationRecord, PipelineCompilationRecords } from './pipeline-compilation-records';
import { compatiblePipelineRenderTargets } from './pipeline-library-render-targets';
import { PipelineResourceIndex, pipelineResource } from './pipeline-resource-index';

type Recipe = PipelineLibraryRender | PipelineLibraryCompute;
type PendingPipelineInspection = NonNullable<
  PipelineLibraryInspection['pending']
>['pipelines'][number];
interface ShaderRecord {
  descriptor: GPUShaderModuleDescriptor;
  source: ShaderSource;
  handle: GPUShaderModule;
  sourceDigest?: string;
  projections?: Map<string, { id: number; record: object }>;
}
/** Shader index group: candidates for cross-domain text equality share a length. */
const shaderTextGroup = (source: ShaderSource): string => `text:${source.length}`;
type NativePipeline = GPURenderPipeline | GPUComputePipeline;
interface Program {
  readonly dependencies: readonly object[];
  readonly localIdentity: number;
  readonly recipe: Recipe;
  readonly state: PipelineRecipeState;
  readonly kind: 'render' | 'compute';
  handle?: NativePipeline;
  ready: boolean;
  pending?: Promise<NativePipeline>;
  pendingSince?: number;
  startedAt?: number;
  origin?: 'runtime' | 'startup-warmup' | 'background-warmup';
  semanticIdentity?: string;
  /** Library membership on the existing recipe owner, independent of native readiness. */
  preload?: number;
  runtimeRequest?: CompilationRecord<Program>;
  /** A renderer asked for this recipe; kept after compilation settles, never set by preparation. */
  requested?: true;
}
/**
 * Native async compilation runs on the browser's GPU-process task pool. Four
 * outstanding requests left most cores idle (1,121 game recipes took ~32 s on a
 * 32-thread host); keep enough in flight to use half the logical processors.
 */
export function pipelineWarmupConcurrency(hardwareConcurrency: number | undefined): number {
  const cores = Number.isSafeInteger(hardwareConcurrency) ? (hardwareConcurrency as number) : 0;
  return Math.max(4, Math.min(16, Math.floor(cores / 2)));
}

/**
 * The background lane overlaps menu frames and Engine Worker CPU work;
 * native requests are capped independently of machine core count. Foreground
 * frames share the browser GPU process with this optional work.
 */
export function backgroundPipelineWarmupConcurrency(
  hardwareConcurrency: number | undefined,
): number {
  const cores = Number.isSafeInteger(hardwareConcurrency) ? (hardwareConcurrency as number) : 0;
  return Math.max(1, Math.min(4, Math.floor(cores / 8)));
}

// forgeax-async-whitelist: dom-native - one task for a native device.lost to settle.
const lossTurn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Blocking warmup admits shader modules in WGSL byte batches and waits for each
 * batch's native compilation before submitting more, so a large startup library
 * (hundreds of modules, tens of MB of WGSL) is not handed to the GPU process in
 * one task. Pipelines are still issued only after every module exists, and the
 * last partial batch is compiled by pipeline creation as before.
 */
export const FOREGROUND_SHADER_BATCH_BYTES = 2 * 1024 * 1024;

const BACKGROUND_REQUEST_GAP_MS = 8;
const backgroundTurn = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, BACKGROUND_REQUEST_GAP_MS));

function warmupConcurrency(options: PipelineLibraryPrepareOptions): number {
  const cores = globalThis.navigator?.hardwareConcurrency;
  const background = options.background === true;
  const concurrency =
    options.concurrency ??
    (background ? backgroundPipelineWarmupConcurrency(cores) : pipelineWarmupConcurrency(cores));
  const limit = background ? 4 : 16;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > limit)
    throw new Error(`Pipeline warmup concurrency must be an integer in 1..${limit}`);
  return concurrency;
}

function entry<T>(rows: readonly T[], index: number): T {
  const value = rows[index];
  if (value === undefined) throw new Error('Missing pipeline library dependency');
  return value;
}

function identity(value: object): string {
  const { label: _label, ...semantic } = value as Record<string, unknown>;
  return pipelineDescriptorJson(semantic);
}
/** One native preparation request and its load progress item. */
type WarmRequest = {
  readonly label: string;
  readonly run: () => NativePipeline | Promise<NativePipeline>;
};
/**
 * Warm order follows manifest position across both tables (render 0, compute 0,
 * render 1, ...), so recipes a producer places first are compiled first in
 * either table; a long render table no longer delays the first compute recipe.
 */
function interleaveManifestOrder<T>(render: readonly T[], compute: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.max(render.length, compute.length); i++) {
    if (i < render.length) out.push(render[i] as T);
    if (i < compute.length) out.push(compute[i] as T);
  }
  return out;
}
function failure(cause: unknown): RhiError {
  return cause instanceof RhiError
    ? cause
    : RhiError.invalidDescriptor(
        'a complete current WebGPU pipeline library',
        cause instanceof Error ? cause.message : String(cause),
      );
}

let realmPipelineCreations = 0;

/**
 * Realm-lifetime count of native pipelines created (synchronous plus
 * asynchronous) across every WebGPU pipeline library. Engine-owned frame
 * diagnostics read it before and after a draw; it is not a stable public API.
 * @internal
 */
export function webGpuPipelineCreationCount(): number {
  return realmPipelineCreations;
}

/** All ordinary WebGPU RHI factories use this one physical-device owner. */
export class WebGpuPipelineLibrary implements PipelineLibrary {
  private closed = false;
  private shaderInfo = new WeakMap<GPUShaderModule, Promise<GPUCompilationInfo>>();
  private readonly shaderIds = new WeakMap<object, number>();
  private readonly shaders = new PipelineResourceIndex<ShaderRecord>();
  private readonly groupIds = new WeakMap<object, number>();
  private readonly groups = new PipelineResourceIndex<{
    descriptor: GPUBindGroupLayoutDescriptor;
    handle: GPUBindGroupLayout;
  }>();
  private readonly layoutIds = new WeakMap<object, number>();
  private readonly layouts = new PipelineResourceIndex<{
    groups: number[];
    dependencies: readonly object[];
    handle: GPUPipelineLayout;
  }>();
  private readonly programs = new PipelineResourceIndex<Program>();
  /** Identified native tasks between enqueue and settlement, including warmup adopted at runtime. */
  private readonly compiling = new Set<Program>();
  private nextProgram = 0;
  // Renderer generation/roster owners explicitly retain their preparation graph.
  private retained = new WeakMap<object, readonly object[]>();
  private readonly collectors = new Set<Set<object>>();
  private readonly counts = {
    shaderHits: 0,
    pipelineHits: 0,
    synchronousCreations: 0,
    asynchronousCreations: 0,
    compilationCompleted: 0,
    compilationPending: 0,
    failures: 0,
    unrecordable: 0,
    overflow: 0,
    sourceBytes: 0,
  };
  private readonly warmup = { requested: 0, completed: 0, failed: 0, elapsedMs: 0 };
  private skippedRenderTargetRecipes = 0;
  private readonly backgroundWarmup = {
    requested: 0,
    completed: 0,
    failed: 0,
    elapsedMs: 0,
    state: 'idle' as PipelineLibraryInspection['backgroundWarmup']['state'],
  };
  private backgroundRunning = 0;
  private backgroundFailed = false;
  private unidentifiedPending = 0;
  private indexingLibraries = 0;
  private preparingLibraries = 0;
  private readonly compilationRecords = new PipelineCompilationRecords<Program>();

  /** Set once when the owning device is lost while this library is still open. */
  private lost: RhiError | undefined;

  private emptyDepthFragment: GPUFragmentState | undefined;

  constructor(
    private readonly device: GPUDevice,
    private readonly vertexOnlyRenderBundles = true,
  ) {}

  private nativeRenderDescriptor(
    descriptor: GPURenderPipelineDescriptor,
  ): GPURenderPipelineDescriptor {
    if (
      this.vertexOnlyRenderBundles ||
      descriptor.fragment !== undefined ||
      descriptor.depthStencil === undefined
    )
      return descriptor;

    // Keep the portable recipe vertex-only. Only the device that rejected
    // vertex-only bundles needs a fragment with no outputs or side effects.
    this.emptyDepthFragment ??= {
      module: this.device.createShaderModule({
        label: 'forgeax-depth-only-fragment',
        code: '@fragment fn depth_only() {}',
      }),
      entryPoint: 'depth_only',
      targets: [],
    };
    return { ...descriptor, fragment: this.emptyDepthFragment };
  }

  /**
   * Native `device.lost` settles the library. Every later library failure is
   * that loss, so startup callers can select another backend instead of
   * reading the disposal as an invalid descriptor. A device its owner
   * destroyed (`destroyed`) is a disposal, not a loss.
   */
  deviceLost(info: GPUDeviceLostInfo): void {
    if (!this.closed && info.reason !== 'destroyed') {
      const translated = translateErrorEventToRhiError(info);
      if (!translated.ok) this.lost = translated.error;
    }
    this.dispose();
  }
  private failure(cause: unknown): RhiError {
    return this.lost ?? failure(cause);
  }
  /** A native rejection may arrive before `device.lost` settles; give the loss one task to land. */
  // forgeax-async-whitelist: dom-native - waits for the native device.lost settlement.
  private async settledFailure(cause: unknown): Promise<RhiError> {
    if (cause instanceof RhiError) return this.failure(cause);
    return (await this.lossAfterFailure()) ?? failure(cause);
  }
  /** Device loss behind a native failure, after one task for `device.lost` to settle. */
  // forgeax-async-whitelist: dom-native - waits for the native device.lost settlement.
  async lossAfterFailure(): Promise<RhiError | undefined> {
    if (this.lost === undefined && !this.closed) await lossTurn();
    return this.lost;
  }

  private active(): void {
    if (this.closed) throw new Error('Pipeline library device is disposed');
  }
  collect(): { dispose(): void } {
    this.active();
    const records = new Set<object>([
      ...this.shaders.values(),
      ...this.groups.values(),
      ...this.layouts.values(),
      ...this.programs.values(),
    ]);
    this.collectors.add(records);
    return {
      dispose: () => {
        this.collectors.delete(records);
        records.clear();
      },
    };
  }
  private collectRecord(record: object): void {
    for (const collector of this.collectors) collector.add(record);
  }
  /**
   * Published digests and content hashes are separate key domains for the same
   * text: a portable library carries plain WGSL (content hash) while engine
   * runtime sources carry their build digest. A miss in one domain compares text
   * only with same-length modules of the other domain, then aliases the key, so
   * both reach one native module and therefore one program key.
   */
  private shaderRecord(source: ShaderSource): ShaderRecord | undefined {
    const identity = source.identity;
    const known = this.shaders.find(identity);
    if (known !== undefined) return known;
    for (const record of this.shaders.grouped(shaderTextGroup(source)))
      if (
        record.source.hasPublishedIdentity !== source.hasPublishedIdentity &&
        record.source.sameText(source)
      ) {
        this.shaders.alias(identity, this.shaderIds.get(record.handle) as number);
        return record;
      }
    return undefined;
  }
  findShaderModule(descriptor: object): GPUShaderModule | undefined {
    this.active();
    const source = shaderSourceForDescriptor(descriptor);
    const handle = source === undefined ? undefined : this.shaderRecord(source)?.handle;
    if (handle !== undefined) this.counts.shaderHits++;
    return handle;
  }
  createShaderModule(descriptor: GPUShaderModuleDescriptor): GPUShaderModule {
    this.active();
    const source = shaderSourceForDescriptor(descriptor) ?? new ShaderSource([descriptor.code]);
    const known = this.shaderRecord(source);
    if (known !== undefined) {
      this.counts.shaderHits++;
      return known.handle;
    }
    const endShader = beginLoadTimeline('shader', descriptor.label ?? 'shader');
    const handle = this.device.createShaderModule(descriptor);
    endShader(source.length);
    const record = { source, descriptor: source.descriptor(descriptor.label), handle };
    const id = this.shaders.add(source.identity, record, shaderTextGroup(source));
    this.shaderIds.set(handle, id);
    this.shaders.own(handle, record);
    this.collectRecord(record);
    return handle;
  }
  // forgeax-async-whitelist: dom-native - native shader diagnostic completion; adapter owns Result.
  getCompilationInfo(module: GPUShaderModule): Promise<GPUCompilationInfo> {
    this.active();
    const known = this.shaderInfo.get(module);
    if (known !== undefined) return known;
    // A repeated native getCompilationInfo can remain pending in Chromium/Dawn.
    // One source module owns both its handle and its completed diagnostics.
    const pending = Promise.resolve()
      .then(() => module.getCompilationInfo())
      .catch((cause) => {
        this.shaderInfo.delete(module);
        throw cause;
      });
    this.shaderInfo.set(module, pending);
    return pending;
  }
  createBindGroupLayout(descriptor: GPUBindGroupLayoutDescriptor): GPUBindGroupLayout {
    this.active();
    const snapshot = pod({
      ...descriptor,
      entries: Array.from(descriptor.entries).sort((a, b) => a.binding - b.binding),
    }) as GPUBindGroupLayoutDescriptor;
    const key = identity(snapshot),
      known = this.groups.find(key);
    if (known !== undefined) return known.handle;
    const handle = this.device.createBindGroupLayout(snapshot);
    const record = { descriptor: snapshot, handle };
    this.groupIds.set(handle, this.groups.add(key, record));
    this.groups.own(handle, record);
    this.collectRecord(record);
    return handle;
  }
  createPipelineLayout(descriptor: GPUPipelineLayoutDescriptor): GPUPipelineLayout {
    this.active();
    const nativeGroups = Array.from(descriptor.bindGroupLayouts);
    descriptor = { ...descriptor, bindGroupLayouts: nativeGroups };
    const groups = nativeGroups.map((group) =>
      group == null ? undefined : this.groupIds.get(group),
    );
    if (groups.some((id) => id === undefined)) {
      this.counts.unrecordable++;
      return this.device.createPipelineLayout(descriptor);
    }
    const key = JSON.stringify(groups),
      known = this.layouts.find(key);
    if (known !== undefined) return known.handle;
    this.validatePipelineStorageBudget(groups as number[]);
    const handle = this.device.createPipelineLayout(descriptor);
    const record = {
      groups: groups as number[],
      dependencies: (groups as number[]).map((id) => pipelineResource(this.groups, id)),
      handle,
    };
    this.layoutIds.set(handle, this.layouts.add(key, record));
    this.layouts.own(handle, record);
    this.collectRecord(record);
    return handle;
  }
  private validatePipelineStorageBudget(groups: readonly number[]): void {
    const limit = this.device.limits.maxStorageBuffersPerShaderStage;
    const counts = [0, 0, 0];
    for (const id of groups) {
      const { descriptor } = pipelineResource(this.groups, id);
      for (const entry of descriptor.entries) {
        if (entry.buffer?.type !== 'storage' && entry.buffer?.type !== 'read-only-storage')
          continue;
        for (let stage = 0; stage < counts.length; stage++) {
          if ((entry.visibility & (1 << stage)) !== 0) counts[stage] = (counts[stage] ?? 0) + 1;
        }
      }
    }
    for (const [stage, name] of ['vertex', 'fragment', 'compute'].entries()) {
      const required = counts[stage] ?? 0;
      if (required <= limit) continue;
      throw new RhiError({
        code: 'limit-exceeded',
        expected: `${name} pipeline layout storage bindings <= device.limits.maxStorageBuffersPerShaderStage`,
        hint: `${name} stage requires ${required} storage buffers across all bind groups; device limit is ${limit}`,
      });
    }
  }
  private program(
    kind: 'render' | 'compute',
    descriptor: GPURenderPipelineDescriptor | GPUComputePipelineDescriptor,
  ): Program | undefined {
    this.active();
    const layout = descriptor.layout === 'auto' ? 'auto' : this.layoutIds.get(descriptor.layout);
    const stage = (input: GPUProgrammableStage) => {
      const module = this.shaderIds.get(input.module);
      if (module === undefined) throw new Error('Unknown shader module');
      dependencies.push(pipelineResource(this.shaders, module));
      return { ...input, module };
    };
    const dependencies: object[] = [];
    let recipe: Recipe;
    try {
      if (layout === undefined) throw new Error('Unknown pipeline layout');
      if (layout !== 'auto') dependencies.push(pipelineResource(this.layouts, layout));
      recipe = pod(
        'vertex' in descriptor
          ? {
              ...descriptor,
              layout,
              vertex: stage(descriptor.vertex),
              ...(descriptor.fragment === undefined
                ? {}
                : { fragment: stage(descriptor.fragment) }),
            }
          : { ...descriptor, layout, compute: stage(descriptor.compute) },
      ) as Recipe;
    } catch {
      this.counts.unrecordable++;
      return undefined;
    }
    const state = pipelineDescriptorState(kind, recipe as unknown as Record<string, unknown>);
    const stages = this.stageKey(state.kind, layout as number | 'auto', recipe);
    const key = `${stages}:${state.key}`;
    let program = this.programs.find(key);
    if (program === undefined) {
      program = {
        dependencies,
        state,
        localIdentity: ++this.nextProgram,
        kind,
        recipe,
        ready: false,
      };
      this.programs.add(key, program, stages);
      this.collectRecord(program);
    }
    return program;
  }
  findRenderState(
    dependencies: {
      layout: PipelineLayout | 'auto';
      vertex: ShaderModule;
      fragment?: ShaderModule;
    },
    matches: (state: PipelineRecipeState) => boolean,
  ): PipelineRecipeState | undefined {
    this.active();
    const layout =
      dependencies.layout === 'auto' ? 'auto' : this.layoutIds.get(dependencies.layout);
    const vertex = this.shaderIds.get(dependencies.vertex);
    const fragment =
      dependencies.fragment === undefined ? undefined : this.shaderIds.get(dependencies.fragment);
    if (
      layout === undefined ||
      vertex === undefined ||
      (dependencies.fragment !== undefined && fragment === undefined)
    )
      return undefined;
    // Stage dependencies form the program key prefix: visit only that group.
    const group = this.stageKey('render', layout, {
      vertex: { module: vertex },
      ...(fragment === undefined ? {} : { fragment: { module: fragment } }),
    });
    for (const program of this.programs.grouped(group))
      if ('vertex' in program.recipe && matches(program.state)) return program.state;
    return undefined;
  }
  private programKey(
    state: PipelineRecipeState,
    layout: number | 'auto',
    stages: {
      vertex?: { module: number };
      fragment?: { module: number };
      compute?: { module: number };
    },
  ): string {
    return `${this.stageKey(state.kind, layout, stages)}:${state.key}`;
  }
  /** Kind, layout and stage modules: the dependency prefix of a program key. */
  private stageKey(
    kind: PipelineRecipeState['kind'],
    layout: number | 'auto',
    stages: {
      vertex?: { module: number };
      fragment?: { module: number };
      compute?: { module: number };
    },
  ): string {
    return `${kind}:${layout}:${stages.vertex?.module ?? '-'}:${stages.fragment?.module ?? '-'}:${stages.compute?.module ?? '-'}`;
  }
  private select(
    state: PipelineRecipeState,
    layout: PipelineLayout | 'auto',
    stages: { vertex?: ShaderModule; fragment?: ShaderModule; compute?: ShaderModule },
    completed: boolean,
  ): NativePipeline | Promise<NativePipeline> | undefined {
    this.active();
    if (!PipelineRecipeState.is(state)) throw new Error('Unadmitted pipeline state');
    const layoutId = layout === 'auto' ? 'auto' : this.layoutIds.get(layout);
    if (layoutId === undefined) return undefined;
    const ids: {
      vertex?: { module: number };
      fragment?: { module: number };
      compute?: { module: number };
    } = {};
    for (const stage of ['vertex', 'fragment', 'compute'] as const) {
      const handle = stages[stage];
      if (handle === undefined) continue;
      let id = this.shaderIds.get(handle);
      if (id === undefined) return undefined;
      if (stage === 'compute') {
        const entryPoint = (state.value.compute as { entryPoint?: string } | undefined)?.entryPoint;
        if (entryPoint !== undefined)
          id = pipelineResource(this.shaders, id).projections?.get(entryPoint)?.id ?? id;
      }
      ids[stage] = { module: id };
    }
    const program = this.programs.find(this.programKey(state, layoutId, ids));
    if (program === undefined) return undefined;
    if ((!completed || program.ready) && program.handle !== undefined) {
      program.requested = true;
      this.counts.pipelineHits++;
      return program.handle;
    }
    if (completed && program.pending !== undefined) {
      program.requested = true;
      if (program.runtimeRequest === undefined)
        program.runtimeRequest = this.recordRuntimeRequest(
          program,
          state.kind,
          program.recipe,
          'async',
        );
      this.counts.pipelineHits++;
      return program.pending;
    }
    return undefined;
  }
  // forgeax-async-whitelist: dom-native - shares the existing record's native completion.
  selectRender(
    state: PipelineRecipeState,
    dependencies: {
      layout: PipelineLayout | 'auto';
      vertex: ShaderModule;
      fragment?: ShaderModule;
    },
    completed: boolean,
  ):
    | Result<RenderPipeline | undefined, RhiError>
    | Promise<Result<RenderPipeline | undefined, RhiError>> {
    try {
      if (state.kind !== 'render') throw new Error('Expected render state');
      const result = this.select(state, dependencies.layout, dependencies, completed);
      return result instanceof Promise
        ? result.then(
            (value) => ok(value as unknown as RenderPipeline),
            async (cause) => err(await this.settledFailure(cause)),
          )
        : ok(result as unknown as RenderPipeline | undefined);
    } catch (cause) {
      return err(this.failure(cause));
    }
  }
  // forgeax-async-whitelist: dom-native - shares the existing record's native completion.
  selectCompute(
    state: PipelineRecipeState,
    dependencies: { layout: PipelineLayout | 'auto'; compute: ShaderModule },
    completed: boolean,
  ):
    | Result<ComputePipeline | undefined, RhiError>
    | Promise<Result<ComputePipeline | undefined, RhiError>> {
    try {
      if (state.kind !== 'compute') throw new Error('Expected compute state');
      const result = this.select(state, dependencies.layout, dependencies, completed);
      return result instanceof Promise
        ? result.then(
            (value) => ok(value as unknown as ComputePipeline),
            async (cause) => err(await this.settledFailure(cause)),
          )
        : ok(result as unknown as ComputePipeline | undefined);
    } catch (cause) {
      return err(this.failure(cause));
    }
  }
  createRenderPipeline(descriptor: GPURenderPipelineDescriptor): GPURenderPipeline {
    return this.createSync('render', descriptor) as GPURenderPipeline;
  }
  createComputePipeline(descriptor: GPUComputePipelineDescriptor): GPUComputePipeline {
    return this.createSync('compute', this.computeDescriptor(descriptor)) as GPUComputePipeline;
  }
  private computeDescriptor(
    descriptor: GPUComputePipelineDescriptor,
  ): GPUComputePipelineDescriptor {
    const id = this.shaderIds.get(descriptor.compute.module);
    const specialized =
      id === undefined || descriptor.compute.entryPoint === undefined
        ? undefined
        : pipelineResource(this.shaders, id).projections?.get(descriptor.compute.entryPoint)?.id;
    return specialized === undefined
      ? descriptor
      : {
          ...descriptor,
          compute: {
            ...descriptor.compute,
            module: pipelineResource(this.shaders, specialized).handle,
          },
        };
  }
  private createSync(
    kind: 'render' | 'compute',
    descriptor: GPURenderPipelineDescriptor | GPUComputePipelineDescriptor,
  ): NativePipeline {
    const program = this.program(kind, descriptor);
    if (program !== undefined) program.requested = true;
    if (program?.handle !== undefined) {
      this.counts.pipelineHits++;
      return program.handle;
    }
    const record = this.recordRuntimeRequest(program, kind, descriptor, 'sync');
    const endPipeline = beginLoadTimeline('pipeline', descriptor.label ?? kind, {
      mode: 'sync',
      kind,
    });
    try {
      this.counts.synchronousCreations++;
      realmPipelineCreations++;
      const handle =
        kind === 'render'
          ? this.device.createRenderPipeline(
              this.nativeRenderDescriptor(descriptor as GPURenderPipelineDescriptor),
            )
          : this.device.createComputePipeline(descriptor as GPUComputePipelineDescriptor);
      endPipeline();
      if (program !== undefined) {
        program.handle = handle;
        this.programs.own(handle, program);
      }
      this.compilationRecords.finish(record, 'returned');
      // A synchronous handle is usable, but it is never compilation-completion evidence.
      return handle;
    } catch (cause) {
      this.compilationRecords.finish(record, 'failed');
      endPipeline(undefined, { failed: true });
      this.counts.failures++;
      throw cause;
    }
  }
  // forgeax-async-whitelist: dom-native — exact native pipeline completion, adapter wraps failures in Result.
  createRenderPipelineAsync(
    descriptor: GPURenderPipelineDescriptor,
  ): GPURenderPipeline | Promise<GPURenderPipeline> {
    return this.createAsync('render', descriptor, true) as
      | GPURenderPipeline
      | Promise<GPURenderPipeline>;
  }
  // forgeax-async-whitelist: dom-native — exact native pipeline completion, adapter wraps failures in Result.
  createComputePipelineAsync(
    descriptor: GPUComputePipelineDescriptor,
  ): GPUComputePipeline | Promise<GPUComputePipeline> {
    return this.createAsync('compute', this.computeDescriptor(descriptor), true) as
      | GPUComputePipeline
      | Promise<GPUComputePipeline>;
  }
  // forgeax-async-whitelist: dom-native — exact native pipeline completion.
  private createAsync(
    kind: 'render' | 'compute',
    descriptor: GPURenderPipelineDescriptor | GPUComputePipelineDescriptor,
    /** Report this compilation as load work; preparation reports its whole batch upfront. */
    counted: boolean,
    origin: 'runtime' | 'startup-warmup' | 'background-warmup' = 'runtime',
  ): NativePipeline | Promise<NativePipeline> {
    const program = this.program(kind, descriptor);
    if (origin === 'runtime' && program !== undefined) program.requested = true;
    if (program?.ready && program.handle !== undefined) {
      this.counts.pipelineHits++;
      return program.handle;
    }
    if (program?.pending !== undefined) {
      if (origin === 'runtime' && program.runtimeRequest === undefined)
        program.runtimeRequest = this.recordRuntimeRequest(program, kind, descriptor, 'async');
      this.counts.pipelineHits++;
      return program.pending;
    }
    if (counted) addLoadWork('pipelines', { total: 1 });
    if (program === undefined) this.unidentifiedPending++;
    else {
      program.pendingSince = nowMs();
      program.origin = origin;
    }
    const record =
      origin === 'runtime'
        ? this.recordRuntimeRequest(program, kind, descriptor, 'async')
        : undefined;
    if (program !== undefined && record !== undefined) program.runtimeRequest = record;
    const create = async () => {
      let started = false;
      let endPipeline: ReturnType<typeof beginLoadTimeline> | undefined;
      try {
        this.active();
        if (program !== undefined) program.startedAt = nowMs();
        const requested = program?.runtimeRequest ?? record;
        if (requested !== undefined) requested.startedAtMs = nowMs();
        this.counts.asynchronousCreations++;
        realmPipelineCreations++;
        this.counts.compilationPending++;
        started = true;
        endPipeline = beginLoadTimeline('pipeline', descriptor.label ?? kind, {
          mode: 'async',
          kind,
        });
        const handle =
          kind === 'render'
            ? await this.device.createRenderPipelineAsync(
                this.nativeRenderDescriptor(descriptor as GPURenderPipelineDescriptor),
              )
            : await this.device.createComputePipelineAsync(
                descriptor as GPUComputePipelineDescriptor,
              );
        endPipeline();
        this.active();
        if (program !== undefined) {
          program.handle = handle;
          this.programs.own(handle, program);
          program.ready = true;
        }
        this.counts.compilationCompleted++;
        this.compilationRecords.finish(program?.runtimeRequest ?? record, 'completed');
        return handle;
      } catch (cause) {
        this.compilationRecords.finish(program?.runtimeRequest ?? record, 'failed');
        endPipeline?.(undefined, { failed: true });
        if (program !== undefined) {
          delete program.handle;
          program.ready = false;
        }
        this.counts.failures++;
        throw cause;
      } finally {
        if (started) this.counts.compilationPending--;
        if (program === undefined) this.unidentifiedPending--;
        else {
          this.compiling.delete(program);
          delete program.pending;
          delete program.pendingSince;
          delete program.startedAt;
          delete program.origin;
          delete program.runtimeRequest;
        }
        if (counted) addLoadWork('pipelines', { done: 1, item: descriptor.label ?? kind });
      }
    };
    const pending = Promise.resolve().then(create);
    if (program !== undefined) {
      program.pending = pending;
      this.compiling.add(program);
    }
    return pending;
  }
  // forgeax-async-whitelist: dom-native - await the existing native compilation records.
  pendingRuntimeCompilation(): Promise<Result<void, RhiError>> | undefined {
    let pending: Promise<NativePipeline>[] | undefined;
    for (const program of this.compiling) {
      if (program.runtimeRequest === undefined || program.pending === undefined) continue;
      pending ??= [];
      pending.push(program.pending);
    }
    if (pending === undefined) return undefined;
    return Promise.all(pending).then(
      () => {
        try {
          this.active();
          return ok(undefined);
        } catch (cause) {
          return err(this.failure(cause));
        }
      },
      async (cause: unknown) => err(await this.settledFailure(cause)),
    );
  }
  inspect(options?: { readonly runtimeRequests?: boolean }): PipelineLibraryInspection {
    let shaders = 0;
    let sourceBytes = 0;
    for (const row of this.shaders.values()) {
      shaders++;
      sourceBytes += row.source.length * 2;
    }
    let renderPipelines = 0;
    let computePipelines = 0;
    for (const program of this.programs.values()) {
      if (program.kind === 'render') renderPipelines++;
      else computePipelines++;
    }
    return {
      state: this.closed ? 'disposed' : 'active',
      shaders,
      renderPipelines,
      computePipelines,
      ...this.counts,
      ...(this.skippedRenderTargetRecipes === 0
        ? {}
        : { skippedRenderTargetRecipes: this.skippedRenderTargetRecipes }),
      sourceBytes,
      ...(options?.runtimeRequests === true
        ? {
            runtimeRequests: this.compilationRecords.inspect((program) =>
              this.inspectRuntimeRecipe(program),
            ),
          }
        : { pending: this.inspectPending() }),
      warmup: { ...this.warmup },
      backgroundWarmup: { ...this.backgroundWarmup },
    };
  }
  inspectRenderPipelineIdentity(pipeline: RenderPipeline) {
    for (const program of this.programs.values()) {
      if (
        program.kind === 'render' &&
        program.handle === (pipeline as unknown as GPURenderPipeline)
      )
        return { localIdentity: program.localIdentity, identity: program.semanticIdentity ?? null };
    }
    return undefined;
  }

  private inspectRuntimeRecipe(
    program: Program,
  ): NonNullable<PipelineLibraryInspection['runtimeRequests']>['requests'][number]['pipeline'] {
    const recipe = program.recipe;
    const modules =
      'vertex' in recipe
        ? [recipe.vertex.module, ...(recipe.fragment === undefined ? [] : [recipe.fragment.module])]
        : [recipe.compute.module];
    const shaders = [...new Set(modules)].map((module) => {
      const source = pipelineResource(this.shaders, module);
      return {
        module,
        label: source.descriptor.label ?? null,
        sourceDigest: source.sourceDigest ?? null,
      };
    });
    const bindGroupLayouts =
      recipe.layout === 'auto'
        ? 'auto'
        : pipelineResource(this.layouts, recipe.layout).groups.map(
            (id) => pipelineResource(this.groups, id).descriptor,
          );
    return {
      localIdentity: program.localIdentity,
      identity: program.semanticIdentity ?? null,
      kind: program.kind,
      preload:
        program.preload === 3
          ? 'both'
          : program.preload === 1
            ? 'startup'
            : program.preload === 2
              ? 'background'
              : this.indexingLibraries > 0
                ? 'indexing'
                : 'absent',
      recipe: pod(recipe) as Recipe,
      shaders,
      bindGroupLayouts: pod(bindGroupLayouts) as typeof bindGroupLayouts,
    };
  }
  private recordRuntimeRequest(
    program: Program | undefined,
    kind: 'render' | 'compute',
    descriptor: { readonly label?: string },
    mode: 'sync' | 'async',
  ): CompilationRecord<Program> {
    const now = nowMs();
    return this.compilationRecords.begin({
      program,
      kind,
      mode,
      label: descriptor.label ?? null,
      origin: mode === 'sync' ? 'runtime' : (program?.origin ?? 'runtime'),
      preloadAtDemand:
        program === undefined
          ? 'unavailable'
          : program.preload === 3
            ? 'both'
            : program?.preload === 1
              ? 'startup'
              : program?.preload === 2
                ? 'background'
                : this.indexingLibraries > 0
                  ? 'indexing'
                  : 'absent',
      requestedAtMs: mode === 'sync' ? now : (program?.pendingSince ?? now),
      startedAtMs: mode === 'sync' ? now : (program?.startedAt ?? null),
    });
  }
  private inspectPending(): NonNullable<PipelineLibraryInspection['pending']> {
    const pipelines: PendingPipelineInspection[] = [];
    for (const program of this.programs.values()) {
      if (program.pending !== undefined) pipelines.push(this.inspectCompilation(program));
    }
    return { unidentified: this.unidentifiedPending, pipelines };
  }
  private inspectCompilation(program: Program): PendingPipelineInspection {
    const recipe = program.recipe;
    const modules =
      'vertex' in recipe
        ? [recipe.vertex.module, ...(recipe.fragment === undefined ? [] : [recipe.fragment.module])]
        : [recipe.compute.module];
    const digest = (module: number): string => {
      const source = pipelineResource(this.shaders, module);
      source.sourceDigest ??= `sha256:${source.source.identity}`;
      return source.sourceDigest;
    };
    const shaders = [...new Set(modules)].map((module) => ({
      module,
      label: pipelineResource(this.shaders, module).descriptor.label ?? null,
      sourceDigest: digest(module),
    }));
    const bindGroupLayouts =
      recipe.layout === 'auto'
        ? ('auto' as const)
        : pipelineResource(this.layouts, recipe.layout).groups.map(
            (id) => pipelineResource(this.groups, id).descriptor,
          );
    const stage = <T extends { module: number }>(value: T) => ({
      ...value,
      module: digest(value.module),
    });
    const layout =
      bindGroupLayouts === 'auto'
        ? 'auto'
        : bindGroupLayouts.map(({ label: _label, ...value }) => value);
    const semantic =
      'vertex' in recipe
        ? {
            ...recipe,
            layout,
            vertex: stage(recipe.vertex),
            ...(recipe.fragment === undefined ? {} : { fragment: stage(recipe.fragment) }),
          }
        : { ...recipe, layout, compute: stage(recipe.compute) };
    program.semanticIdentity ??= `sha256:${sha256(`${program.kind}:${identity(semantic)}`)}`;
    return {
      identity: program.semanticIdentity,
      kind: program.kind,
      origin: program.origin ?? 'runtime',
      preload:
        program.preload === 3
          ? 'both'
          : program.preload === 1
            ? 'startup'
            : program.preload === 2
              ? 'background'
              : this.indexingLibraries > 0
                ? 'indexing'
                : 'absent',
      stage: program.startedAt === undefined ? 'queued' : 'compiling',
      elapsedMs: Math.max(0, nowMs() - (program.pendingSince ?? nowMs())),
      recipe: pod(recipe) as Recipe,
      shaders,
      bindGroupLayouts: pod(bindGroupLayouts) as typeof bindGroupLayouts,
    };
  }
  export(
    limits?: PipelineLibraryLimits,
    options?: PipelineLibraryExportOptions,
  ): Result<PipelineLibraryManifest, RhiError> {
    try {
      this.active();
      if (this.counts.unrecordable)
        throw new Error(
          'Incomplete pipeline library: inspect overflow and unrecordable counts before exporting',
        );
      if (this.preparingLibraries > 0 || this.compiling.size > 0)
        throw new Error('Pipeline compilation is pending; export after preparation settles');
      const requestedOnly = options?.requestedOnly === true;
      const used = [...this.programs.values()].filter(
        (p) => p.handle !== undefined && (!requestedOnly || p.requested === true),
      );
      const shaderIds = new Map<number, number>(),
        groupIds = new Map<number, number>(),
        layoutIds = new Map<number, number>();
      const intern = (ids: Map<number, number>, id: number) => {
        let known = ids.get(id);
        if (known === undefined) {
          known = ids.size;
          ids.set(id, known);
        }
        return known;
      };
      const stage = <T extends { module: number }>(s: T): T => ({
        ...s,
        module: intern(shaderIds, s.module),
      });
      const layout = (id: number | 'auto') => {
        if (id === 'auto') return id;
        for (const group of pipelineResource(this.layouts, id).groups) intern(groupIds, group);
        return intern(layoutIds, id);
      };
      const renderPipelines = used
        .filter((p) => p.kind === 'render')
        .map((p) => {
          const { fragment, ...d } = p.recipe as PipelineLibraryRender;
          return {
            ...d,
            layout: layout(d.layout),
            vertex: stage(d.vertex),
            ...(fragment === undefined ? {} : { fragment: stage(fragment) }),
          };
        });
      const computePipelines = used
        .filter((p) => p.kind === 'compute')
        .map((p) => {
          const d = p.recipe as PipelineLibraryCompute;
          return { ...d, layout: layout(d.layout), compute: stage(d.compute) };
        });
      // A requested-only export keeps a projection only when a listed recipe uses its module.
      const listed = requestedOnly ? new Set(shaderIds.keys()) : undefined;
      const computeEntryModules = [...this.shaders.values()].flatMap((source) =>
        [...(source.projections ?? [])]
          .filter(([, specialized]) => listed === undefined || listed.has(specialized.id))
          .map(([entryPoint, specialized]) => ({
            module: intern(shaderIds, this.shaderIds.get(source.handle) as number),
            entryPoint,
            specializedModule: intern(shaderIds, specialized.id),
          })),
      );
      const manifest: PipelineLibraryManifest = {
        version: 1,
        backend: 'webgpu',
        shaders: [...shaderIds.keys()].map((id) => pipelineResource(this.shaders, id).descriptor),
        bindGroupLayouts: [...groupIds.keys()].map(
          (id) => pipelineResource(this.groups, id).descriptor,
        ),
        pipelineLayouts: [...layoutIds.keys()].map((id) =>
          pipelineResource(this.layouts, id).groups.map((group) => intern(groupIds, group)),
        ),
        renderPipelines,
        computePipelines,
        ...(computeEntryModules.length === 0 ? {} : { computeEntryModules }),
      };
      checkPipelineLibraryAllocation(manifest, 'export', limits);
      // Matching declared input policy is checked without cloning the graph.
      validateManifest(manifest, limits, false);
      return ok(structuredClone(manifest));
    } catch (cause) {
      return err(this.failure(cause));
    }
  }
  async prepare(
    input: PipelineLibraryManifest,
    options: PipelineLibraryPrepareOptions = {},
  ): Promise<Result<PipelineLibraryInspection, RhiError>> {
    const started = nowMs();
    const background = options.background === true;
    this.indexingLibraries++;
    this.preparingLibraries++;
    let indexed = false;
    const lane = background ? this.backgroundWarmup : this.warmup;
    if (background) {
      this.backgroundRunning++;
      this.backgroundWarmup.state = 'running';
    }
    const settle = (failed: boolean) => {
      this.preparingLibraries--;
      lane.elapsedMs += nowMs() - started;
      if (!background) return;
      this.backgroundFailed ||= failed;
      if (--this.backgroundRunning === 0)
        this.backgroundWarmup.state = this.backgroundFailed ? 'failed' : 'done';
    };
    try {
      this.active();
      const concurrency = warmupConcurrency(options);
      if (background) await backgroundTurn();
      const manifest = ownPipelineLibrary(
        validateManifest(input, options.inputLimits),
        options.inputLimits,
      );
      const renderPipelines =
        options.renderTargetPolicy === 'device-compatible'
          ? manifest.renderPipelines.filter((recipe) =>
              compatiblePipelineRenderTargets(recipe, this.device.limits),
            )
          : manifest.renderPipelines;
      this.skippedRenderTargetRecipes += manifest.renderPipelines.length - renderPipelines.length;
      const descriptors = this.prepareShaderDescriptors(manifest, options.sources);
      if (
        typeof this.device.createRenderPipelineAsync !== 'function' ||
        typeof this.device.createComputePipelineAsync !== 'function'
      )
        throw new Error('Native asynchronous pipeline compilation is unavailable');
      const shaders = background
        ? await this.backgroundShaders(descriptors, concurrency)
        : await this.foregroundShaders(descriptors);
      this.installComputeEntryProjections(manifest, shaders);
      const groups: GPUBindGroupLayout[] = [];
      for (const descriptor of manifest.bindGroupLayouts) {
        if (background) await backgroundTurn();
        groups.push(this.createBindGroupLayout(descriptor));
      }
      const layouts: GPUPipelineLayout[] = [];
      for (const ids of manifest.pipelineLayouts) {
        if (background) await backgroundTurn();
        layouts.push(
          this.createPipelineLayout({ bindGroupLayouts: ids.map((id) => entry(groups, id)) }),
        );
      }
      const stage = <T extends { module: number }>(
        s: T,
      ): Omit<T, 'module'> & { module: GPUShaderModule } => ({
        ...s,
        module: entry(shaders, s.module),
      });
      const retained: object[] = [...shaders, ...groups, ...layouts];
      const requests = interleaveManifestOrder<WarmRequest>(
        renderPipelines.map(({ fragment, ...d }) => ({
          label: d.label ?? 'render',
          run: this.indexWarmRequest(
            'render',
            {
              ...d,
              layout: d.layout === 'auto' ? 'auto' : entry(layouts, d.layout),
              vertex: stage(d.vertex),
              ...(fragment === undefined ? {} : { fragment: stage(fragment) }),
            },
            background,
            retained,
          ),
        })),
        manifest.computePipelines.map((d) => ({
          label: d.label ?? 'compute',
          run: this.indexWarmRequest(
            'compute',
            this.computeDescriptor({
              ...d,
              layout: d.layout === 'auto' ? 'auto' : entry(layouts, d.layout),
              compute: stage(d.compute),
            }),
            background,
            retained,
          ),
        })),
      );
      if (options.owner !== undefined) this.retained.set(options.owner, retained);
      // Every library recipe has an owner before native requests are issued.
      // A runtime request can then distinguish an absent recipe from a later
      // entry of an in-progress background warmup without guessing from labels.
      this.indexingLibraries--;
      indexed = true;
      lane.requested += requests.length;
      addLoadWork('pipelines', { total: requests.length });
      await this.warmRequests(requests, concurrency, background, lane);
      this.active();
      const inspection = this.inspect();
      settle(false);
      return ok({
        ...inspection,
        warmup: { ...this.warmup },
        backgroundWarmup: { ...this.backgroundWarmup },
      });
    } catch (cause) {
      if (!indexed) this.indexingLibraries--;
      settle(true);
      return err(await this.settledFailure(cause));
    }
  }

  private prepareShaderDescriptors(
    manifest: PipelineLibraryManifest,
    sources: PipelineLibraryPrepareOptions['sources'],
  ): readonly GPUShaderModuleDescriptor[] {
    if (sources !== undefined) {
      if (sources.length !== manifest.shaders.length)
        throw new Error('Pipeline source count mismatch');
      for (let i = 0; i < manifest.shaders.length; i++) {
        const source = entry(sources, i),
          descriptor = entry(manifest.shaders, i);
        if (!ShaderSource.is(source)) throw new Error('Unadmitted pipeline source reference');
        if (source !== shaderSourceForDescriptor(descriptor) && source.read() !== descriptor.code)
          throw new Error('Pipeline source identity mismatch');
      }
    }
    return sources === undefined
      ? manifest.shaders
      : sources.map((source, i) => source.descriptor(entry(manifest.shaders, i).label));
  }

  private installComputeEntryProjections(
    manifest: PipelineLibraryManifest,
    shaders: readonly GPUShaderModule[],
  ): void {
    for (const projection of manifest.computeEntryModules ?? []) {
      const module = this.shaderIds.get(entry(shaders, projection.module));
      const specializedModule = this.shaderIds.get(entry(shaders, projection.specializedModule));
      if (module === undefined || specializedModule === undefined)
        throw new Error('Compute entry projection exceeds shader capacity');
      const original = pipelineResource(this.shaders, module);
      if (original.projections === undefined) original.projections = new Map();
      const entries = original.projections;
      const previous = entries.get(projection.entryPoint);
      if (previous !== undefined && previous.id !== specializedModule)
        throw new Error('Conflicting compute entry projection');
      entries.set(projection.entryPoint, {
        id: specializedModule,
        record: pipelineResource(this.shaders, specializedModule),
      });
    }
  }

  private indexWarmRequest(
    kind: 'render' | 'compute',
    descriptor: GPURenderPipelineDescriptor | GPUComputePipelineDescriptor,
    background: boolean,
    retained: object[],
  ): WarmRequest['run'] {
    const program = this.program(kind, descriptor);
    if (program !== undefined) {
      program.preload = (program.preload ?? 0) | (background ? 2 : 1);
      retained.push(program);
    }
    return () => {
      void program;
      return this.createAsync(
        kind,
        descriptor,
        false,
        background ? 'background-warmup' : 'startup-warmup',
      );
    };
  }

  // forgeax-async-whitelist: dom-native - native shader compilation completion bounds the next batch.
  private async foregroundShaders(
    descriptors: readonly GPUShaderModuleDescriptor[],
  ): Promise<GPUShaderModule[]> {
    const shaders: GPUShaderModule[] = [];
    let batch: GPUShaderModule[] = [],
      bytes = 0;
    for (const descriptor of descriptors) {
      const module = this.createShaderModule(descriptor);
      shaders.push(module);
      batch.push(module);
      bytes += descriptor.code.length;
      if (bytes < FOREGROUND_SHADER_BATCH_BYTES) continue;
      await Promise.all(batch.map((m) => this.getCompilationInfo(m)));
      this.active();
      batch = [];
      bytes = 0;
    }
    return shaders;
  }

  private async backgroundShaders(
    descriptors: readonly GPUShaderModuleDescriptor[],
    concurrency: number,
  ): Promise<GPUShaderModule[]> {
    const shaders = new Array<GPUShaderModule>(descriptors.length);
    let cursor = 0,
      firstError: unknown;
    // Validation shares the pipeline lane's bound. Retain manifest order even
    // when native modules finish out of order, and settle every started request.
    await Promise.all(
      Array.from({ length: Math.min(concurrency, descriptors.length) }, async () => {
        while (cursor < descriptors.length && !this.closed) {
          await backgroundTurn();
          if (this.closed || cursor >= descriptors.length) break;
          const index = cursor++;
          try {
            const module = this.createShaderModule(entry(descriptors, index));
            shaders[index] = module;
            await this.getCompilationInfo(module);
          } catch (cause) {
            firstError ??= cause;
          }
        }
      }),
    );
    this.active();
    if (firstError !== undefined) throw firstError;
    return shaders;
  }

  private async warmRequests(
    requests: readonly WarmRequest[],
    concurrency: number,
    background: boolean,
    lane: { completed: number; failed: number },
  ): Promise<void> {
    let cursor = 0,
      firstError: unknown;
    // Every started request settles; each completed program is immediately a hit.
    await Promise.all(
      Array.from({ length: Math.min(concurrency, requests.length) }, async () => {
        while (cursor < requests.length && !this.closed) {
          // Cache hits also yield. Native work already submitted cannot be reprioritized.
          if (background) await backgroundTurn();
          if (this.closed || cursor >= requests.length) break;
          const index = cursor++;
          const request = entry(requests, index);
          try {
            await request.run();
            lane.completed++;
          } catch (cause) {
            lane.failed++;
            firstError ??= cause;
          }
          addLoadWork('pipelines', { done: 1, item: request.label });
        }
      }),
    );
    if (cursor < requests.length) addLoadWork('pipelines', { done: requests.length - cursor });
    if (firstError !== undefined) throw firstError;
  }
  dispose(): void {
    this.closed = true;
    this.compilationRecords.clear();
    this.compiling.clear();
    this.programs.clear();
    this.retained = new WeakMap();
    for (const records of this.collectors) records.clear();
    this.collectors.clear();
    this.shaderInfo = new WeakMap();
    this.shaders.clear();
    this.groups.clear();
    this.layouts.clear();
    this.counts.sourceBytes = 0;
  }
}

/** Validate the entire dependency graph before the first native creation. */
function validateManifest(
  input: PipelineLibraryManifest,
  policy?: PipelineLibraryLimits,
  snapshot = true,
): PipelineLibraryManifest {
  const limits = pipelineLibraryLimits(policy);
  checkPipelineLibraryAllocation(input, 'input', policy);
  const m = (
    snapshot
      ? {
          ...(pod({ ...input, shaders: [] }) as PipelineLibraryManifest),
          shaders: input.shaders.map(
            (descriptor) =>
              shaderSourceForDescriptor(descriptor)?.descriptor(descriptor.label) ??
              (pod(descriptor) as GPUShaderModuleDescriptor),
          ),
        }
      : input
  ) as PipelineLibraryManifest;
  if (m?.version !== 1 || m.backend !== 'webgpu')
    throw new Error('Unsupported pipeline library version/backend');
  for (const rows of [
    m.shaders,
    m.bindGroupLayouts,
    m.pipelineLayouts,
    m.renderPipelines,
    m.computePipelines,
  ])
    if (!Array.isArray(rows) || rows.length > limits.entries)
      throw new Error('Invalid pipeline library population');
  if (m.renderPipelines.length + m.computePipelines.length > limits.entries)
    throw new Error('Pipeline library population exceeds device capacity');
  const ref = (id: unknown, rows: readonly unknown[]) => {
    if (!Number.isInteger(id) || (id as number) < 0 || (id as number) >= rows.length)
      throw new Error('Invalid pipeline library dependency');
  };
  let bytes = 0;
  for (const s of m.shaders) {
    if (typeof s.code !== 'string') throw new Error('Missing shader source');
    bytes += s.code.length * 2;
  }
  pipelineLibraryLimit('input', 'outputBytes', bytes, limits.outputBytes);
  for (const g of m.bindGroupLayouts)
    if (!Array.isArray(g.entries)) throw new Error('Missing bind group layout entries');
  for (const ids of m.pipelineLayouts) {
    if (!Array.isArray(ids)) throw new Error('Invalid pipeline layout');
    for (const id of ids) ref(id, m.bindGroupLayouts);
  }
  for (const p of m.renderPipelines) {
    if (p.layout !== 'auto') ref(p.layout, m.pipelineLayouts);
    if ('compute' in p) throw new Error('Compute stage in render pipeline');
    ref(p.vertex?.module, m.shaders);
    if (p.fragment !== undefined) {
      ref(p.fragment.module, m.shaders);
      if (!Array.isArray(p.fragment.targets)) throw new Error('Missing color targets');
    }
  }
  for (const p of m.computePipelines) {
    if (p.layout !== 'auto') ref(p.layout, m.pipelineLayouts);
    if ('vertex' in p || 'fragment' in p) throw new Error('Render stage in compute pipeline');
    ref(p.compute?.module, m.shaders);
  }
  if (m.computeEntryModules !== undefined) {
    if (!Array.isArray(m.computeEntryModules) || m.computeEntryModules.length > limits.entries)
      throw new Error('Invalid compute entry projection population');
    const seen = new Set<string>();
    for (const p of m.computeEntryModules) {
      ref(p.module, m.shaders);
      ref(p.specializedModule, m.shaders);
      if (typeof p.entryPoint !== 'string' || p.entryPoint.length === 0)
        throw new Error('Missing projected compute entry');
      const key = JSON.stringify([p.module, p.entryPoint]);
      if (seen.has(key)) throw new Error('Duplicate compute entry projection');
      seen.add(key);
    }
  }
  return m;
}
