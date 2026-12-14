// KernelRenderGraph resource owner and pass projection for `@forgeax/engine-vfx/render`.
// Projects declarative VFX compute/copy/readback work plans directly onto `KernelRenderGraphBuilder`
// and adapts `gpuParticleRenderFeature` into a `KernelRenderFeature<KernelStandardPipelineFrame>`,
// eliminating any dependency on the legacy render graph package.

import type { RenderFeatureWorkPlan } from '@forgeax/engine-render';
import {
  type AdaptedRenderFeatureRuntime,
  adaptRenderFeatureToKernel,
} from '@forgeax/engine-render/kernel';
import {
  type BindingSetId,
  type BufferId,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphBufferHandle,
  type KernelRenderGraphBuilder,
  ok,
  type Result,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import type { RenderFeatureGpuProgramDescriptor } from '../../../../render/src/features/prepared-gpu-work';
import { gpuParticleRenderFeature } from '../feature/gpu-particle-feature.js';
import type { GpuParticleFeatureOptions } from '../feature/gpu-particle-publication.js';

const GPU_BUF_MAP_READ = 0x0001;
const GPU_BUF_COPY_SRC = 0x0004;
const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_INDEX = 0x0010;
const GPU_BUF_VERTEX = 0x0020;
const GPU_BUF_UNIFORM = 0x0040;
const GPU_BUF_STORAGE = 0x0080;
const GPU_BUF_INDIRECT = 0x0100;

const BUFFER_USAGE_FLAGS: Readonly<Record<string, number>> = {
  'map-read': GPU_BUF_MAP_READ,
  'copy-src': GPU_BUF_COPY_SRC,
  'copy-dst': GPU_BUF_COPY_DST,
  index: GPU_BUF_INDEX,
  vertex: GPU_BUF_VERTEX,
  uniform: GPU_BUF_UNIFORM,
  storage: GPU_BUF_STORAGE,
  indirect: GPU_BUF_INDIRECT,
};

type VfxBufferAccess =
  | 'uniform-read'
  | 'storage-read'
  | 'storage-write'
  | 'storage-read-write'
  | 'indirect-read';

const COMPUTE_ACCESS_BITS: Readonly<Record<VfxBufferAccess, number>> = {
  'uniform-read': 1,
  'storage-read': 2,
  'storage-write': 4,
  'storage-read-write': 8,
  'indirect-read': 16,
};

type BufferDecl = Extract<RenderFeatureWorkPlan['resources'][number], { readonly kind: 'buffer' }>;

export interface KernelVfxBufferHandle {
  readonly id: BufferId;
  readonly name: string;
  readonly size: number;
  readonly usage: number;
  readonly signature: string;
}

export interface KernelVfxProgramHandle {
  readonly name: string;
  readonly descriptor: RenderFeatureGpuProgramDescriptor;
  readonly entryShaders: ReadonlyMap<string, ShaderProgramId>;
  readonly entryUsedBindings: ReadonlyMap<string, ReadonlySet<number>>;
}

export interface KernelVfxBindingEntry {
  readonly binding: number;
  readonly buffer: KernelVfxBufferHandle;
  readonly offset: number;
  readonly access: VfxBufferAccess;
}

export interface KernelVfxBindingsHandle {
  readonly name: string;
  readonly program: KernelVfxProgramHandle;
  readonly entries: readonly KernelVfxBindingEntry[];
}

export type KernelVfxPreparedDispatch =
  | {
      readonly kind: 'direct';
      readonly entryPoint: string;
      readonly shaderId: ShaderProgramId;
      readonly workgroups: readonly [number, number, number];
      readonly bindings: KernelVfxBindingsHandle;
    }
  | {
      readonly kind: 'indirect';
      readonly entryPoint: string;
      readonly shaderId: ShaderProgramId;
      readonly indirectBuffer: KernelVfxBufferHandle;
      readonly indirectOffset: number;
      readonly bindings: KernelVfxBindingsHandle;
    };

export interface KernelVfxPreparedCopy {
  readonly source: KernelVfxBufferHandle;
  readonly destination: KernelVfxBufferHandle;
  readonly size: number;
  readonly sourceOffset: number;
  readonly destinationOffset: number;
  readonly enabled: boolean;
}

export type KernelVfxPreparedPass =
  | {
      readonly kind: 'copy';
      readonly name: string;
      readonly enabled: boolean;
      readonly copies: readonly KernelVfxPreparedCopy[];
    }
  | {
      readonly kind: 'compute';
      readonly name: string;
      readonly enabled: boolean;
      readonly program: KernelVfxProgramHandle;
      readonly bindings: KernelVfxBindingsHandle;
      readonly dispatches: readonly KernelVfxPreparedDispatch[];
    };

export interface KernelVfxPreparedWork {
  readonly programs: ReadonlyMap<string, KernelVfxProgramHandle>;
  readonly buffers: ReadonlyMap<string, KernelVfxBufferHandle>;
  readonly bindings: ReadonlyMap<string, KernelVfxBindingsHandle>;
  readonly passes: readonly KernelVfxPreparedPass[];
}

export interface KernelVfxResourceOwnerOptions {
  /** Additional GPU buffer usage flags OR'd onto non-map-read buffers (e.g. COPY_SRC for test observation). */
  readonly extraBufferUsage?: number;
}

export interface KernelVfxFrameSession {
  prepareProgram(
    name: string,
    descriptor: RenderFeatureGpuProgramDescriptor,
  ): Result<KernelVfxProgramHandle, KernelError>;
  prepareBuffer(
    name: string,
    decl: Omit<BufferDecl, 'kind' | 'name'>,
  ): Result<KernelVfxBufferHandle, KernelError>;
  prepareBindings(
    name: string,
    input: {
      readonly program: KernelVfxProgramHandle;
      readonly entries: readonly {
        readonly binding: number;
        readonly buffer: KernelVfxBufferHandle;
        readonly offset?: number;
      }[];
    },
  ): KernelVfxBindingsHandle;
  prepareWork(work: RenderFeatureWorkPlan): Result<KernelVfxPreparedWork, KernelError>;
  commitFrame(): void;
  abortFrame(): void;
}

export interface KernelVfxResourceOwner {
  beginFeature(featureIdentity: string, generation: number): KernelVfxFrameSession;
  dispose(): void;
}

function alignViewBytes4(view: ArrayBufferView): Uint8Array {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  if ((bytes.byteLength & 3) === 0) return bytes;
  const aligned = new Uint8Array((bytes.byteLength + 3) & ~3);
  aligned.set(bytes);
  return aligned;
}

function resolveWgslCode(wgsl: RenderFeatureGpuProgramDescriptor['wgsl']): string {
  return typeof wgsl === 'string' ? wgsl : wgsl.read();
}

function parseGroup0BindingVars(wgsl: string): Map<number, string> {
  const bindings = new Map<number, string>();
  const re =
    /(?:@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*(\d+)\s*\)|@binding\s*\(\s*(\d+)\s*\)\s*@group\s*\(\s*0\s*\))\s*var(?:<[^>]+>)?\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  let match = re.exec(wgsl);
  while (match !== null) {
    const numStr = match[1] ?? match[2];
    const name = match[3];
    if (numStr !== undefined && name !== undefined) {
      bindings.set(Number(numStr), name);
    }
    match = re.exec(wgsl);
  }
  return bindings;
}

function findMatchingBrace(source: string, openIdx: number): number {
  let depth = 1;
  for (let i = openIdx + 1; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return source.length - 1;
}

function parseWgslFunctionBodies(wgsl: string): Map<string, string> {
  const bodies = new Map<string, string>();
  const fnRe = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let match = fnRe.exec(wgsl);
  while (match !== null) {
    const name = match[1];
    const openBrace = wgsl.indexOf('{', fnRe.lastIndex);
    if (name !== undefined && openBrace >= 0) {
      const closeBrace = findMatchingBrace(wgsl, openBrace);
      bodies.set(name, wgsl.slice(openBrace, closeBrace + 1));
      fnRe.lastIndex = closeBrace + 1;
    }
    match = fnRe.exec(wgsl);
  }
  return bodies;
}

function computeStaticEntryBindings(
  wgsl: string,
  entryPoints: readonly string[],
): Map<string, ReadonlySet<number>> {
  const group0Vars = parseGroup0BindingVars(wgsl);
  const fnBodies = parseWgslFunctionBodies(wgsl);
  const result = new Map<string, ReadonlySet<number>>();
  for (const entry of entryPoints) {
    const visited = new Set<string>();
    const usedIdents = new Set<string>();
    const queue: string[] = [entry];
    while (queue.length > 0) {
      const fnName = queue.pop();
      if (fnName === undefined || visited.has(fnName)) continue;
      visited.add(fnName);
      const body = fnBodies.get(fnName);
      if (body === undefined) continue;
      const tokens = body.match(/[A-Za-z_][A-Za-z0-9_]*/g);
      if (tokens === null) continue;
      for (const tok of tokens) {
        usedIdents.add(tok);
        if (fnBodies.has(tok) && !visited.has(tok)) queue.push(tok);
      }
    }
    const usedBindings = new Set<number>();
    for (const [binding, varName] of group0Vars) {
      if (usedIdents.has(varName)) usedBindings.add(binding);
    }
    result.set(entry, usedBindings);
  }
  return result;
}

function resolveBufferUsageBits(usages: readonly string[], extraBufferUsage: number): number {
  let bits = 0;
  for (const usage of usages) {
    bits |= BUFFER_USAGE_FLAGS[usage] ?? 0;
  }
  if ((bits & GPU_BUF_MAP_READ) !== 0) {
    return GPU_BUF_MAP_READ | GPU_BUF_COPY_DST;
  }
  return bits | GPU_BUF_COPY_DST | extraBufferUsage;
}

function resolveBindingAccess(
  descriptor: RenderFeatureGpuProgramDescriptor,
  binding: number,
): VfxBufferAccess {
  const entries = descriptor.bindings?.[0]?.entries;
  const found = entries?.find((e) => e.binding === binding);
  const type = found?.buffer?.type;
  if (type === 'uniform') return 'uniform-read';
  if (type === 'read-only-storage') return 'storage-read';
  return 'storage-read-write';
}

function sameBindingEntries(
  a: readonly KernelVfxBindingEntry[],
  b: readonly KernelVfxBindingEntry[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x === undefined ||
      y === undefined ||
      x.binding !== y.binding ||
      x.buffer.id !== y.buffer.id ||
      x.offset !== y.offset ||
      x.access !== y.access
    ) {
      return false;
    }
  }
  return true;
}

function sameEntryPoints(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function writeBufferInitialData(
  assets: KernelAssetApi,
  id: BufferId,
  decl: Omit<BufferDecl, 'kind' | 'name'>,
): Result<void, KernelError> {
  if (decl.data !== undefined && decl.data.byteLength > 0) {
    const res = assets.writeBuffer(id, 0, alignViewBytes4(decl.data));
    if (!res.ok) return res;
  }
  if (decl.uploads !== undefined) {
    for (const upload of decl.uploads) {
      if (upload.data.byteLength === 0) continue;
      const res = assets.writeBuffer(id, upload.offset, alignViewBytes4(upload.data));
      if (!res.ok) return res;
    }
  }
  return ok(undefined);
}

interface CommittedScope {
  readonly programs: Map<string, KernelVfxProgramHandle>;
  readonly buffers: Map<string, KernelVfxBufferHandle>;
  readonly bindings: Map<string, KernelVfxBindingsHandle>;
}

/**
 * Transactional GPU resource owner for VFX compute/copy/readback work backed directly
 * by `KernelAssetApi`. Reuses persistent storage across restarts and generations, and
 * rolls back newly allocated resources cleanly when a frame aborts before submission.
 */
export function createKernelVfxResourceOwner(
  assets: KernelAssetApi,
  options?: KernelVfxResourceOwnerOptions,
): KernelVfxResourceOwner {
  const extraUsage = options?.extraBufferUsage ?? 0;
  const scopes = new Map<string, CommittedScope>();

  const getScope = (key: string): CommittedScope => {
    let scope = scopes.get(key);
    if (scope === undefined) {
      scope = { programs: new Map(), buffers: new Map(), bindings: new Map() };
      scopes.set(key, scope);
    }
    return scope;
  };

  return {
    beginFeature(featureIdentity: string, generation: number): KernelVfxFrameSession {
      const scopeKey = `${featureIdentity}@${generation}`;
      const committed = getScope(scopeKey);
      const pendingPrograms = new Map<string, KernelVfxProgramHandle>();
      const pendingBuffers = new Map<string, KernelVfxBufferHandle>();
      const pendingBindings = new Map<string, KernelVfxBindingsHandle>();
      const newlyCreatedShaders: ShaderProgramId[] = [];
      const newlyCreatedBuffers: BufferId[] = [];
      const replacedBuffers: BufferId[] = [];
      const replacedShaders: ShaderProgramId[] = [];

      const prepareProgram = (
        name: string,
        descriptor: RenderFeatureGpuProgramDescriptor,
      ): Result<KernelVfxProgramHandle, KernelError> => {
        const wgslCode = resolveWgslCode(descriptor.wgsl);
        const existing = pendingPrograms.get(name) ?? committed.programs.get(name);
        if (
          existing !== undefined &&
          resolveWgslCode(existing.descriptor.wgsl) === wgslCode &&
          sameEntryPoints(existing.descriptor.entryPoints, descriptor.entryPoints)
        ) {
          pendingPrograms.set(name, existing);
          return ok(existing);
        }
        const entryShaders = new Map<string, ShaderProgramId>();
        for (const entryPoint of descriptor.entryPoints) {
          const reg = assets.registerShaderProgram({
            code: wgslCode,
            computeEntryPoint: entryPoint,
            layoutFamilyId: 0,
            label: `${featureIdentity}.${name}.${entryPoint}`,
          });
          if (!reg.ok) return reg;
          entryShaders.set(entryPoint, reg.value);
          newlyCreatedShaders.push(reg.value);
        }
        if (existing !== undefined) {
          for (const id of existing.entryShaders.values()) replacedShaders.push(id);
        }
        const entryUsedBindings = computeStaticEntryBindings(wgslCode, descriptor.entryPoints);
        const handle: KernelVfxProgramHandle = {
          name,
          descriptor,
          entryShaders,
          entryUsedBindings,
        };
        pendingPrograms.set(name, handle);
        return ok(handle);
      };

      const prepareBuffer = (
        name: string,
        decl: Omit<BufferDecl, 'kind' | 'name'>,
      ): Result<KernelVfxBufferHandle, KernelError> => {
        const usage = resolveBufferUsageBits(decl.usage, extraUsage);
        const signature = `${decl.size}:${usage}:${decl.allocationKey ?? ''}`;
        const existing = pendingBuffers.get(name) ?? committed.buffers.get(name);
        if (existing !== undefined && existing.signature === signature) {
          const w = writeBufferInitialData(assets, existing.id, decl);
          if (!w.ok) return w;
          pendingBuffers.set(name, existing);
          return ok(existing);
        }
        const created = assets.createBuffer({
          size: Math.max(4, (decl.size + 3) & ~3),
          usage,
          label: `${featureIdentity}.${name}`,
        });
        if (!created.ok) return created;
        newlyCreatedBuffers.push(created.value);
        const w = writeBufferInitialData(assets, created.value, decl);
        if (!w.ok) return w;
        if (existing !== undefined) replacedBuffers.push(existing.id);
        const handle: KernelVfxBufferHandle = {
          id: created.value,
          name,
          size: decl.size,
          usage,
          signature,
        };
        pendingBuffers.set(name, handle);
        return ok(handle);
      };

      const prepareBindings: KernelVfxFrameSession['prepareBindings'] = (name, input) => {
        const entries: KernelVfxBindingEntry[] = input.entries.map((entry) => ({
          binding: entry.binding,
          buffer: entry.buffer,
          offset: entry.offset ?? 0,
          access: resolveBindingAccess(input.program.descriptor, entry.binding),
        }));
        const existing = pendingBindings.get(name) ?? committed.bindings.get(name);
        if (
          existing !== undefined &&
          existing.program === input.program &&
          sameBindingEntries(existing.entries, entries)
        ) {
          pendingBindings.set(name, existing);
          return existing;
        }
        const handle: KernelVfxBindingsHandle = { name, program: input.program, entries };
        pendingBindings.set(name, handle);
        return handle;
      };

      const prepareWork = (
        work: RenderFeatureWorkPlan,
      ): Result<KernelVfxPreparedWork, KernelError> => {
        const programs = new Map<string, KernelVfxProgramHandle>();
        const buffers = new Map<string, KernelVfxBufferHandle>();
        const bindings = new Map<string, KernelVfxBindingsHandle>();
        for (const resource of work.resources) {
          if (resource.kind === 'compute-program') {
            const res = prepareProgram(resource.name, resource.program);
            if (!res.ok) return res;
            programs.set(resource.name, res.value);
          } else if (resource.kind === 'buffer') {
            const res = prepareBuffer(resource.name, resource);
            if (!res.ok) return res;
            buffers.set(resource.name, res.value);
          }
        }
        for (const resource of work.resources) {
          if (resource.kind !== 'compute-bindings') continue;
          const program = programs.get(resource.program);
          if (program === undefined) continue;
          const entries = resource.entries
            .map((entry) => {
              const buf = buffers.get(entry.resource);
              if (buf === undefined) return undefined;
              return { binding: entry.binding, buffer: buf, offset: entry.offset ?? 0 };
            })
            .filter((e): e is NonNullable<typeof e> => e !== undefined);
          bindings.set(resource.name, prepareBindings(resource.name, { program, entries }));
        }
        const passes = buildPreparedPasses(work, programs, buffers, bindings);
        return ok({ programs, buffers, bindings, passes });
      };

      return {
        prepareProgram,
        prepareBuffer,
        prepareBindings,
        prepareWork,
        commitFrame(): void {
          for (const [k, v] of pendingPrograms) committed.programs.set(k, v);
          for (const [k, v] of pendingBuffers) committed.buffers.set(k, v);
          for (const [k, v] of pendingBindings) committed.bindings.set(k, v);
          for (const id of replacedBuffers) assets.destroyBuffer(id);
          for (const id of replacedShaders) assets.destroyShaderProgram(id);
          newlyCreatedBuffers.length = 0;
          newlyCreatedShaders.length = 0;
          replacedBuffers.length = 0;
          replacedShaders.length = 0;
        },
        abortFrame(): void {
          for (const id of newlyCreatedBuffers) assets.destroyBuffer(id);
          for (const id of newlyCreatedShaders) assets.destroyShaderProgram(id);
          newlyCreatedBuffers.length = 0;
          newlyCreatedShaders.length = 0;
          replacedBuffers.length = 0;
          replacedShaders.length = 0;
        },
      };
    },
    dispose(): void {
      for (const scope of scopes.values()) {
        for (const buf of scope.buffers.values()) assets.destroyBuffer(buf.id);
        for (const prog of scope.programs.values()) {
          for (const id of prog.entryShaders.values()) assets.destroyShaderProgram(id);
        }
      }
      scopes.clear();
    },
  };
}

function buildPreparedPasses(
  work: RenderFeatureWorkPlan,
  programs: ReadonlyMap<string, KernelVfxProgramHandle>,
  buffers: ReadonlyMap<string, KernelVfxBufferHandle>,
  bindings: ReadonlyMap<string, KernelVfxBindingsHandle>,
): KernelVfxPreparedPass[] {
  const out: KernelVfxPreparedPass[] = [];
  for (const pass of work.passes) {
    if (pass.kind === 'copy') {
      const copies: KernelVfxPreparedCopy[] = [];
      for (const copy of pass.copies) {
        const src = buffers.get(copy.source);
        const dst = buffers.get(copy.destination);
        if (src === undefined || dst === undefined) continue;
        copies.push({
          source: src,
          destination: dst,
          size: copy.size,
          sourceOffset: copy.sourceOffset ?? 0,
          destinationOffset: copy.destinationOffset ?? 0,
          enabled: copy.enabled !== false,
        });
      }
      out.push({ kind: 'copy', name: pass.name, enabled: pass.enabled !== false, copies });
    } else if (pass.kind === 'compute') {
      const program = programs.get(pass.program);
      const defaultBindings = bindings.get(pass.bindings);
      if (program === undefined || defaultBindings === undefined) continue;
      const dispatches = buildPreparedDispatches(
        pass.dispatches,
        program,
        defaultBindings,
        buffers,
        bindings,
      );
      out.push({
        kind: 'compute',
        name: pass.name,
        enabled: pass.enabled !== false,
        program,
        bindings: defaultBindings,
        dispatches,
      });
    }
  }
  return out;
}

function buildPreparedDispatches(
  dispatches: Extract<
    RenderFeatureWorkPlan['passes'][number],
    { readonly kind: 'compute' }
  >['dispatches'],
  program: KernelVfxProgramHandle,
  defaultBindings: KernelVfxBindingsHandle,
  buffers: ReadonlyMap<string, KernelVfxBufferHandle>,
  bindings: ReadonlyMap<string, KernelVfxBindingsHandle>,
): KernelVfxPreparedDispatch[] {
  const out: KernelVfxPreparedDispatch[] = [];
  for (const dispatch of dispatches) {
    const shaderId = program.entryShaders.get(dispatch.entryPoint);
    if (shaderId === undefined) continue;
    const bound =
      dispatch.bindings === undefined
        ? defaultBindings
        : (bindings.get(dispatch.bindings) ?? defaultBindings);
    if (dispatch.kind === 'direct') {
      out.push({
        kind: 'direct',
        entryPoint: dispatch.entryPoint,
        shaderId,
        workgroups: [
          dispatch.workgroups[0],
          dispatch.workgroups[1] ?? 1,
          dispatch.workgroups[2] ?? 1,
        ],
        bindings: bound,
      });
    } else {
      const indirectBuffer = buffers.get(dispatch.resource);
      if (indirectBuffer === undefined) continue;
      out.push({
        kind: 'indirect',
        entryPoint: dispatch.entryPoint,
        shaderId,
        indirectBuffer,
        indirectOffset: dispatch.offset,
        bindings: bound,
      });
    }
  }
  return out;
}

function collectComputeBufferAccesses(
  pass: Extract<KernelVfxPreparedPass, { readonly kind: 'compute' }>,
): readonly { readonly buffer: KernelVfxBufferHandle; readonly access: VfxBufferAccess }[] {
  const out: { readonly buffer: KernelVfxBufferHandle; readonly access: VfxBufferAccess }[] = [];
  for (const dispatch of pass.dispatches) {
    for (const entry of dispatch.bindings.entries) {
      out.push({ buffer: entry.buffer, access: entry.access });
    }
    if (dispatch.kind === 'indirect') {
      out.push({ buffer: dispatch.indirectBuffer, access: 'indirect-read' });
    }
  }
  return out;
}

function rememberKernelBufferAccesses(
  uses: Map<BufferId, number>,
  pass: Extract<KernelVfxPreparedPass, { readonly kind: 'compute' }>,
): void {
  for (const item of collectComputeBufferAccesses(pass)) {
    uses.set(item.buffer.id, (uses.get(item.buffer.id) ?? 0) | COMPUTE_ACCESS_BITS[item.access]);
  }
}

function hasAccessConflict(
  uses: ReadonlyMap<BufferId, number>,
  pass: Extract<KernelVfxPreparedPass, { readonly kind: 'compute' }>,
): boolean {
  for (const item of collectComputeBufferAccesses(pass)) {
    const prior = uses.get(item.buffer.id);
    if (prior !== undefined && (prior & COMPUTE_ACCESS_BITS[item.access]) === 0) return true;
  }
  return false;
}

function copyTouchesUsedBuffers(
  uses: ReadonlyMap<BufferId, number>,
  pass: Extract<KernelVfxPreparedPass, { readonly kind: 'copy' }>,
): boolean {
  for (const copy of pass.copies) {
    if (uses.has(copy.source.id) || uses.has(copy.destination.id)) return true;
  }
  return false;
}

function findCoalescedComputeEnd(
  passes: readonly KernelVfxPreparedPass[],
  start: number,
  uses: Map<BufferId, number>,
): { readonly end: number; readonly hasCopies: boolean } {
  const first = passes[start];
  if (first === undefined || first.kind !== 'compute') return { end: start + 1, hasCopies: false };
  uses.clear();
  rememberKernelBufferAccesses(uses, first);
  let hasCopies = false;
  let end = start + 1;
  for (; end < passes.length; end += 1) {
    const next = passes[end];
    if (next === undefined) break;
    if (next.kind === 'copy') {
      if (copyTouchesUsedBuffers(uses, next)) break;
      hasCopies = true;
      continue;
    }
    if (hasAccessConflict(uses, next)) break;
    rememberKernelBufferAccesses(uses, next);
  }
  return { end, hasCopies };
}

function hasLiveComputeDispatches(
  passes: readonly KernelVfxPreparedPass[],
  indices: readonly number[],
): boolean {
  for (const idx of indices) {
    const pass = passes[idx];
    if (pass === undefined || pass.kind !== 'compute' || !pass.enabled) continue;
    for (const dispatch of pass.dispatches) {
      if (dispatch.kind === 'indirect') return true;
      if (dispatch.workgroups[0] > 0 && dispatch.workgroups[1] > 0 && dispatch.workgroups[2] > 0) {
        return true;
      }
    }
  }
  return false;
}

export interface ProjectVfxWorkToKernelGraphOptions<Frame> {
  /** Coalesce compatible contiguous compute passes into one KernelRenderGraph compute pass (default: true). */
  readonly coalesce?: boolean;
  /** Live per-frame pass array lookup so a compiled KernelRenderGraph executes across frames without recompilation. */
  readonly resolvePasses?: (frame: Frame) => readonly KernelVfxPreparedPass[];
}

/**
 * Projects prepared VFX compute and copy passes directly onto a `KernelRenderGraphBuilder`.
 * Preserves exact buffer-access hazard boundaries, independent copy hoisting, mid-batch reset
 * pass splitting, and zero-recompilation live dispatch updates across frames.
 */
export function projectVfxWorkToKernelGraph<Frame>(
  builder: KernelRenderGraphBuilder<Frame>,
  initialPasses: readonly KernelVfxPreparedPass[],
  options?: ProjectVfxWorkToKernelGraphOptions<Frame>,
): Result<void, KernelError> {
  const coalesce = options?.coalesce !== false;
  const resolvePasses = options?.resolvePasses ?? (() => initialPasses);
  const importedBuffers = new Map<BufferId, KernelGraphBufferHandle>();

  const ensureImportedBuffer = (
    buf: KernelVfxBufferHandle,
  ): Result<KernelGraphBufferHandle, KernelError> => {
    const existing = importedBuffers.get(buf.id);
    if (existing !== undefined) return ok(existing);
    const imp = builder.importBuffer(`vfx.buf.${buf.id}.${buf.name}`, () => buf.id);
    if (!imp.ok) return imp;
    importedBuffers.set(buf.id, imp.value);
    return imp;
  };

  const emitCopyPass = (
    passIndex: number,
    pass: Extract<KernelVfxPreparedPass, { readonly kind: 'copy' }>,
  ): Result<void, KernelError> => {
    for (let ci = 0; ci < pass.copies.length; ci += 1) {
      const copy = pass.copies[ci];
      if (copy === undefined || copy.size <= 0) continue;
      const srcH = ensureImportedBuffer(copy.source);
      if (!srcH.ok) return srcH;
      const dstH = ensureImportedBuffer(copy.destination);
      if (!dstH.ok) return dstH;
      const copyIdx = ci;
      const addRes = builder.addCopyBufferPass(`${pass.name}.copy.${ci}`, {
        source: srcH.value,
        destination: dstH.value,
        sourceOffset: copy.sourceOffset,
        destinationOffset: copy.destinationOffset,
        byteLength: copy.size,
        when(frame) {
          const live = resolvePasses(frame)[passIndex];
          if (live === undefined || live.kind !== 'copy' || !live.enabled) return false;
          const liveCopy = live.copies[copyIdx];
          return Boolean(liveCopy?.enabled && liveCopy.size > 0);
        },
      });
      if (!addRes.ok) return addRes;
    }
    return ok(undefined);
  };

  const emitComputeRange = (
    indices: readonly number[],
    name: string,
  ): Result<void, KernelError> => {
    const bufferReads: KernelGraphBufferHandle[] = [];
    const bufferWrites: KernelGraphBufferHandle[] = [];
    const seenRead = new Set<BufferId>();
    const seenWrite = new Set<BufferId>();
    for (const idx of indices) {
      const pass = initialPasses[idx];
      if (pass === undefined || pass.kind !== 'compute') continue;
      for (const item of collectComputeBufferAccesses(pass)) {
        const handleRes = ensureImportedBuffer(item.buffer);
        if (!handleRes.ok) return handleRes;
        if (item.access === 'storage-write' || item.access === 'storage-read-write') {
          if (!seenWrite.has(item.buffer.id)) {
            seenWrite.add(item.buffer.id);
            bufferWrites.push(handleRes.value);
          }
        } else if (!seenRead.has(item.buffer.id)) {
          seenRead.add(item.buffer.id);
          bufferReads.push(handleRes.value);
        }
      }
    }
    const bindingSetCache = new Map<string, BindingSetId>();
    const addRes = builder.addComputePass(name, {
      bufferReads,
      bufferWrites,
      when(frame) {
        return hasLiveComputeDispatches(resolvePasses(frame), indices);
      },
      prepare(frame, resources) {
        bindingSetCache.clear();
        const livePasses = resolvePasses(frame);
        for (const idx of indices) {
          const live = livePasses[idx];
          if (live === undefined || live.kind !== 'compute' || !live.enabled) continue;
          for (const dispatch of live.dispatches) {
            if (
              dispatch.kind === 'direct' &&
              (dispatch.workgroups[0] <= 0 ||
                dispatch.workgroups[1] <= 0 ||
                dispatch.workgroups[2] <= 0)
            ) {
              continue;
            }
            const cacheKey = `${dispatch.shaderId}:${dispatch.bindings.name}`;
            if (bindingSetCache.has(cacheKey)) continue;
            const usedBindings = live.program.entryUsedBindings.get(dispatch.entryPoint);
            const bs = resources.beginBindingSet();
            for (const entry of dispatch.bindings.entries) {
              if (usedBindings !== undefined && !usedBindings.has(entry.binding)) continue;
              bs.bindBuffer(entry.binding, entry.buffer.id, entry.offset);
            }
            bindingSetCache.set(cacheKey, bs.finish());
          }
        }
      },
      encode(enc, frame) {
        const livePasses = resolvePasses(frame);
        for (const idx of indices) {
          const live = livePasses[idx];
          if (live === undefined || live.kind !== 'compute' || !live.enabled) continue;
          for (const dispatch of live.dispatches) {
            if (
              dispatch.kind === 'direct' &&
              (dispatch.workgroups[0] <= 0 ||
                dispatch.workgroups[1] <= 0 ||
                dispatch.workgroups[2] <= 0)
            ) {
              continue;
            }
            const cacheKey = `${dispatch.shaderId}:${dispatch.bindings.name}`;
            const setId = bindingSetCache.get(cacheKey) ?? 0;
            if (dispatch.kind === 'direct') {
              enc.dispatch(
                dispatch.shaderId,
                setId,
                0,
                0,
                dispatch.workgroups[0],
                dispatch.workgroups[1],
                dispatch.workgroups[2],
              );
            } else {
              enc.dispatchIndirect(
                dispatch.shaderId,
                setId,
                dispatch.indirectBuffer.id,
                dispatch.indirectOffset,
              );
            }
          }
        }
      },
    });
    return addRes.ok ? ok(undefined) : addRes;
  };

  if (!coalesce) {
    for (let i = 0; i < initialPasses.length; i += 1) {
      const pass = initialPasses[i];
      if (pass === undefined) continue;
      const res = pass.kind === 'copy' ? emitCopyPass(i, pass) : emitComputeRange([i], pass.name);
      if (!res.ok) return res;
    }
    return ok(undefined);
  }

  const uses = new Map<BufferId, number>();
  let start = 0;
  while (start < initialPasses.length) {
    const first = initialPasses[start];
    if (first === undefined) {
      start += 1;
      continue;
    }
    if (first.kind === 'copy') {
      const res = emitCopyPass(start, first);
      if (!res.ok) return res;
      start += 1;
      continue;
    }
    const { end, hasCopies } = findCoalescedComputeEnd(initialPasses, start, uses);
    if (hasCopies) {
      for (let i = start + 1; i < end; i += 1) {
        const pass = initialPasses[i];
        if (pass?.kind !== 'copy') continue;
        const res = emitCopyPass(i, pass);
        if (!res.ok) return res;
      }
    }
    const computeIndices: number[] = [];
    for (let i = start; i < end; i += 1) {
      if (initialPasses[i]?.kind === 'compute') computeIndices.push(i);
    }
    const computeName = computeIndices.length === 1 ? first.name : `${first.name}.chain`;
    const res = emitComputeRange(computeIndices, computeName);
    if (!res.ok) return res;
    start = end;
  }
  return ok(undefined);
}

/**
 * Summarizes prepared Kernel VFX passes into the `RenderFeatureSubmission` pass shape
 * consumed by `gpuParticleRenderFeature().onFrameSubmitted(...)`.
 */
export function toVfxKernelSubmissionPasses(passes: readonly KernelVfxPreparedPass[]): readonly {
  readonly name: string;
  readonly enabled?: boolean;
  readonly resolvedGpuCompute?: { readonly dispatches: readonly unknown[] };
}[] {
  return passes
    .filter((pass) => pass.enabled)
    .map((pass) =>
      pass.kind === 'compute'
        ? {
            name: pass.name,
            enabled: true,
            resolvedGpuCompute: {
              dispatches: pass.dispatches.filter(
                (dispatch) =>
                  dispatch.kind === 'indirect' ||
                  (dispatch.workgroups[0] > 0 &&
                    dispatch.workgroups[1] > 0 &&
                    dispatch.workgroups[2] > 0),
              ),
            },
          }
        : { name: pass.name, enabled: true },
    );
}

/**
 * Adapts `gpuParticleRenderFeature(options)` directly into a `KernelRenderFeature` runtime
 * backed by `KernelRenderGraph` via `@forgeax/engine-render/kernel`.
 */
export function createVfxKernelRenderFeature(
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
  options: GpuParticleFeatureOptions,
): AdaptedRenderFeatureRuntime {
  return adaptRenderFeatureToKernel(gpuParticleRenderFeature(options), assets, hdrFormat);
}
