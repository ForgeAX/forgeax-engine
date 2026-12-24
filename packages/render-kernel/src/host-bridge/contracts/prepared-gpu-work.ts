import {
  type BindGroupLayoutDescriptor,
  isDeepFrozenJson,
  type Result,
  type ShaderEntryPointReads,
  ShaderSource,
} from '@forgeax/engine-types';
import { PipelineRecipeState } from '@forgeax/engine-types/internal/rhi';
import type {
  RenderFeatureGpuBufferInitialization,
  RenderFeaturePassDeclaration,
  RenderFeaturePlan,
  RenderFeatureResourceDeclaration,
  RenderFeatureWork,
  RenderFeatureWorkScope,
} from './feature-plan-types.js';
import type { RenderError } from './render-errors.js';

declare const RenderFeatureGpuBufferBrand: unique symbol;
export interface RenderFeatureGpuBufferRef {
  readonly [RenderFeatureGpuBufferBrand]: void;
  readonly name: string;
  readonly generation: number;
}
declare const RenderFeatureGpuBindingsBrand: unique symbol;
export interface RenderFeatureGpuBindingsRef {
  readonly [RenderFeatureGpuBindingsBrand]: void;
  readonly generation: number;
}
export type RenderFeatureGpuBufferUsage = keyof typeof BUFFER_USAGE;
export interface RenderFeatureGpuProgramDescriptor {
  readonly wgsl: string | ShaderSource;
  readonly entryPoints: readonly string[];
  readonly bindings?: readonly BindGroupLayoutDescriptor[];
  readonly entryPointReads?: readonly ShaderEntryPointReads[];
}
export interface RenderFeatureGpuBufferDescriptor {
  readonly allocationKey?: string;
  readonly size: number;
  readonly usage: readonly RenderFeatureGpuBufferUsage[];
  readonly data?: ArrayBufferView;
  readonly initialization?: RenderFeatureGpuBufferInitialization;
  readonly uploads?: readonly { readonly offset: number; readonly data: ArrayBufferView }[];
}
interface RenderFeatureGpuDispatchBase {
  readonly entryPoint: string;
  readonly bindings?: RenderFeatureGpuBindingsRef;
}
export type RenderFeatureGpuDispatch = RenderFeatureGpuDispatchBase &
  (
    | {
        readonly workgroups: readonly [number, number?, number?];
        readonly indirect?: never;
      }
    | {
        readonly workgroups?: never;
        readonly indirect: {
          readonly buffer: RenderFeatureGpuBufferRef;
          readonly offset: number;
        };
      }
  );
export interface PreparedGraphicsResourceLease {
  release(evict?: boolean): Result<void, RenderError>;
}
const BUFFER_USAGE = {
  storage: 0x0080,
  uniform: 0x0040,
  indirect: 0x0100,
  vertex: 0x0020,
  index: 0x0010,
  'copy-src': 0x0004,
  'map-read': 0x0001,
} as const;
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const source = ownedProgramSources.get(value);
    return `{${Object.keys(value as Record<string, unknown>)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      .map(
        (key) =>
          `${key}:${stable(key === 'wgsl' && source !== undefined ? source.identity : (value as Record<string, unknown>)[key])}`,
      )
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
const ownedProgramData = new WeakSet<object>();
const frozenProgramScans = new WeakMap<object, boolean>();
const ownedProgramKeys = new WeakMap<object, string>();
const ownedProgramSources = new WeakMap<object, ShaderSource>();
const ownedProgramStates = new WeakMap<object, ReadonlyMap<string, PipelineRecipeState>>();
const PROGRAM_SOURCE_LIMIT = 128,
  programSources = new Map<string, ShaderSource>();
function programSource(text: string): ShaderSource {
  const prior = programSources.get(text);
  if (prior !== undefined) return prior;
  if (programSources.size >= PROGRAM_SOURCE_LIMIT) {
    for (const oldest of programSources.keys()) {
      programSources.delete(oldest);
      break;
    }
  }
  const source = new ShaderSource([text]);
  programSources.set(text, source);
  return source;
}
export function ownRenderFeatureProgramData<T>(value: T): T {
  return ownRenderFeatureProgramDataWith(value);
}
/**
 * @internal Detach program data, substituting nodes for which `reuse` returns an
 * already owned, content-equal value. The caller proves that equality; every other
 * node is copied and frozen in one pass that also checks it is plain JSON data.
 */
export function ownRenderFeatureProgramDataWith<T>(
  value: T,
  reuse?: (node: object) => object | undefined,
): T {
  if (isOwnedRenderFeatureProgramData(value)) return value;
  const state = { plain: true },
    owned = ownProgramNode(value, state, reuse) as T;
  if (state.plain && owned !== null && typeof owned === 'object') ownedProgramData.add(owned);
  return owned;
}
function isRawProgramObject(node: object): boolean {
  const sourceField = Object.getOwnPropertyDescriptor(node, 'wgsl');
  const entriesField = Object.getOwnPropertyDescriptor(node, 'entryPoints');
  return (
    (typeof sourceField?.value === 'string' || ShaderSource.is(sourceField?.value)) &&
    Array.isArray(entriesField?.value)
  );
}
function finalizeOwnedProgram(out: Record<string, unknown>): void {
  const source = ShaderSource.is(out.wgsl) ? out.wgsl : programSource(out.wgsl as string);
  Object.defineProperty(out, 'wgsl', { enumerable: true, get: () => source.read() });
  ownedProgramSources.set(out, source);
  ownedProgramStates.set(
    out,
    new Map(
      (out.entryPoints as string[]).map((entryPoint) => [
        entryPoint,
        new PipelineRecipeState('compute', { compute: { entryPoint } }),
      ]),
    ),
  );
  ownedProgramKeys.set(out, stable(out));
  ownedProgramData.add(out);
}
function ownProgramNode(
  value: unknown,
  state: { plain: boolean },
  reuse: ((node: object) => object | undefined) | undefined,
): unknown {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type !== 'object') {
    if (type !== 'string' && type !== 'number' && type !== 'boolean') state.plain = false;
    return value;
  }
  const node = value as object;
  const programNode = isRawProgramObject(node);
  if (ownedProgramData.has(node)) return node;
  if (!containsProgram(node) && adoptsByIdentity(node)) return node;
  if (reuse !== undefined) {
    const substitute = reuse(node);
    if (substitute !== undefined && ownedProgramData.has(substitute)) return substitute;
  }
  if (ArrayBuffer.isView(node)) {
    state.plain = false;
    return new Uint8Array(new Uint8Array(node.buffer, node.byteOffset, node.byteLength));
  }
  const array = Array.isArray(node);
  if (!array) {
    const prototype = Object.getPrototypeOf(node);
    if (prototype !== Object.prototype && prototype !== null) state.plain = false;
  }
  const keys = Reflect.ownKeys(node);
  const out: Record<string, unknown> = array
    ? (new Array((node as unknown[]).length) as unknown as Record<string, unknown>)
    : {};
  copyProgramProperties(node, out, keys, state, reuse);
  if (programNode && state.plain) finalizeOwnedProgram(out);
  return Object.freeze(out);
}
function copyProgramProperties(
  node: object,
  out: Record<string, unknown>,
  keys: readonly PropertyKey[],
  state: { plain: boolean },
  reuse: ((node: object) => object | undefined) | undefined,
): void {
  const array = Array.isArray(node);
  for (const key of keys) {
    if (typeof key !== 'string') {
      state.plain = false;
      continue;
    }
    if (array && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(node, key);
    if (descriptor === undefined) continue;
    if (descriptor.enumerable !== true) {
      state.plain = false;
      continue;
    }
    let child: unknown;
    if ('value' in descriptor) child = descriptor.value;
    else {
      state.plain = false;
      child = (node as Record<string, unknown>)[key];
    }
    const copied =
      key === 'wgsl' && ShaderSource.is(child) ? child : ownProgramNode(child, state, reuse);
    if (key === '__proto__')
      Object.defineProperty(out, key, {
        value: copied,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    else out[key] = copied;
  }
}
/**
 * Owned data is shared as is. A deep-frozen plain JSON subtree can no longer
 * change either, so owning it needs no copy: it is adopted by identity, and
 * large cooked facts (material ABIs the asset owner retains frozen) stay one
 * shared instance.
 */
function containsProgram(node: object): boolean {
  const known = frozenProgramScans.get(node);
  if (known !== undefined) return known;
  const source = Object.getOwnPropertyDescriptor(node, 'wgsl');
  const entries = Object.getOwnPropertyDescriptor(node, 'entryPoints');
  if (
    (typeof source?.value === 'string' || ShaderSource.is(source?.value)) &&
    Array.isArray(entries?.value)
  )
    return true;
  if (!isDeepFrozenJson(node)) return true;
  const found = Object.values(node).some(
    (value) => value !== null && typeof value === 'object' && containsProgram(value),
  );
  // Only a deep-frozen JSON tree can never change, so only its answer is permanent.
  frozenProgramScans.set(node, found);
  return found;
}
function adoptsByIdentity(node: object): boolean {
  if (ownedProgramData.has(node)) return true;
  if (!isDeepFrozenJson(node)) return false;
  ownedProgramData.add(node);
  return true;
}
export function isOwnedRenderFeatureProgramData(value: unknown): boolean {
  return value !== null && typeof value === 'object' && ownedProgramData.has(value);
}
declare const RenderFeatureNativePlanBrand: unique symbol;
export interface RenderFeatureNativePlanToken {
  readonly [RenderFeatureNativePlanBrand]: void;
}
export interface RenderFeatureNativeScopeWork {
  scope: RenderFeatureWorkScope;
  resources: RenderFeatureResourceDeclaration[];
  passes: RenderFeaturePassDeclaration[];
}
declare const RenderFeatureNativeResourceDomainBrand: unique symbol;
export interface RenderFeatureNativeResourceDomain {
  readonly [RenderFeatureNativeResourceDomainBrand]: void;
}
export interface RenderFeatureNativeResourceAdmission {
  program(
    scope: RenderFeatureWorkScope,
    name: string,
    descriptor: RenderFeatureGpuProgramDescriptor,
    waitForCompletion?: boolean,
  ): void;
  retain(scope: RenderFeatureWorkScope, domain: RenderFeatureNativeResourceDomain): boolean;
  admit(
    scope: RenderFeatureWorkScope,
    resources: readonly RenderFeatureResourceDeclaration[],
  ): RenderFeatureNativeResourceDomain;
  upload(scope: RenderFeatureWorkScope, name: string, offset: number, data: ArrayBufferView): void;
}
export interface RenderFeatureNativePlanBuilder {
  scope(scope: RenderFeatureWorkScope): RenderFeatureNativeScopeWork;
  readonly resourceAdmission?: RenderFeatureNativeResourceAdmission | undefined;
  finish(
    finalWork: readonly RenderFeatureWork[],
    sourceFeedback?: unknown,
    // The producer permits adjacent view raster draws to share their usage
    // scope; no storage/provider ordering barrier depends on the pass boundary.
    // Host still proves current non-writing pipeline state and actual readiness.
    options?: {
      readonly batchReadOnlyDepthRaster?: true;
      /** Readback requests belong to this exact Host publication, not a copied plan. */
      readonly readbacks?: RenderFeaturePlan['readbacks'];
    },
  ): RenderFeaturePlan;
}
