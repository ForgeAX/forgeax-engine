import {
  type BindGroupLayoutDescriptor,
  isShaderEntryPointReads,
  isShaderReflection,
  type ShaderReflection as ReflectionContract,
  type ShaderReflectionMember as ReflectionMember,
  type ShaderReflectionArraySize,
  type ShaderReflectionBoundGlobal,
  type ShaderReflectionTypeDescriptor,
} from '@forgeax/engine-types';

// @forgeax/engine-shader-compiler/naga — TS-only thin shell over @forgeax/engine-render-wasm raw naga bindings.
//
// Form invariants (locked by plan-strategy D-P3 / D-P4 + research F-4):
//
// - snake_case three-phase functions byte-for-byte aligned with naga upstream
//   naming (this package replaces the legacy wasm-pack shim charter proposition 2 industry
//   analogy + proposition 5 consistent abstraction).
// - Each public function awaits ensureReady() from @forgeax/engine-render-wasm before
//   calling the raw wasm-bindgen export — one wasm boundary crossing per page
//   lifecycle, shared with @forgeax/engine-render-wasm (research F-4 ensureReady SSOT).
// - Throws are caught at the wrapper boundary and translated to
//   Result.err(ShaderError) — never throw for expected failures
//   (AGENTS.md "Errors are structured" + charter proposition 4 explicit failure).
// - The opaque handle types ParsedModule / ValidatedModule are re-exported
//   so downstream consumers (@forgeax/engine-shader-compiler) can hold the handle
//   between phases without inspecting the underlying naga IR
//   (plan-strategy §S-1 opaque handle invariant).

import {
  ensureReady,
  getCompilerFingerprint as verifiedCompilerFingerprint,
} from '@forgeax/engine-render-wasm/composer';
import { manifestMalformed } from '@forgeax/engine-shader';
import {
  err,
  initFailed,
  ok,
  type Result,
  type ShaderError,
  type ShaderError as ShaderErrorType,
  wrapShaderError,
} from './errors.js';

export {
  compileFailed,
  err,
  initFailed,
  ok,
  type Result,
  type ResultErr,
  type ResultOk,
  ShaderError,
  type ShaderErrorCode,
  type ShaderErrorDetail,
} from './errors.js';

/** The same verified native execution owner used by parse/validate/compose. */
export async function getCompilerFingerprint(): Promise<Result<string, ShaderErrorType>> {
  try {
    const callJson = (globalThis as unknown as NativeNagaHost).__forgeaxNative?.nagaCallJson;
    if (typeof callJson === 'function') return ok('native-cabi-naga-30.0.1');
    return ok(await verifiedCompilerFingerprint());
  } catch (cause) {
    return err(
      initFailed({
        message: 'Native compiler identity is unavailable',
        reason: cause instanceof Error ? cause.message : String(cause),
        hint: 'repair the verified render-wasm payload before reusing compiled products',
      }),
    );
  }
}

// === Opaque handle types ============================================================

interface ModuleHandle {
  /** Release the owned native IR; do not use a consumed or released handle. */
  free(): void;
}

/**
 * Handle for the `parse` output. The underlying type is a wasm-bindgen exported
 * struct: JS can only hold the handle — it cannot inspect naga IR fields
 * directly (charter proposition 4 + opaque handle invariant). Pass through to
 * `validate` to advance to phase 2.
 *
 * Only native release is exposed; IR fields remain private without a pkg ABI
 * dependency. Free the handle if stopping before validation; validate consumes it.
 */
export type ParsedModule = ModuleHandle;

/** Build-time Naga projection of the complete reachable closure of a compute entry. */
export async function specializeComputeEntries(
  source: string,
  entryPoints: readonly string[],
): Promise<
  Result<readonly { readonly entryPoint: string; readonly source: string }[], ShaderError>
> {
  try {
    const wasm = await ensureNagaReady();
    return ok(JSON.parse(wasm.specialize_compute_entries(source, JSON.stringify(entryPoints))));
  } catch (error) {
    return err(wrapShaderError(error));
  }
}

/**
 * Handle for the `validate` output (Module + ModuleInfo); pass through to
 * `emit_reflection` for the reflection JSON emit. Free it after the last borrowed
 * operation, including an operation that returns a failure.
 */
export type ValidatedModule = ModuleHandle;

/** Initialized native phases. Calls are synchronous; each invocation owns its IR. */
export interface PreparedNagaCompiler {
  composeShader(
    entry: string,
    imports: Record<string, string>,
    defines: Record<string, boolean>,
  ): string;
  composeProgram(
    entry: string,
    imports: Record<string, string>,
    defines: Record<string, boolean>,
    normalizeSource?: (source: string) => string,
  ): { readonly source: string; readonly module: ValidatedModule };
  parse(source: string): Result<ParsedModule, ShaderError>;
  validate(module: ParsedModule): Result<ValidatedModule, ShaderError>;
  validateRenderEntries(
    module: ValidatedModule,
    vertex: string,
    fragment?: string,
    colorFormats?: readonly string[],
  ): Result<void, ShaderError>;
  specializeComputeEntries(
    source: string,
    entries: readonly string[],
  ): Result<
    readonly {
      readonly entryPoint: string;
      readonly source: string;
    }[],
    ShaderError
  >;
  emitReflection(module: ValidatedModule, options: string): Result<string, ShaderError>;
}

const NATIVE_LOAD_HINT =
  'rerun bash packages/render-wasm/build.sh and verify packages/render-wasm/pkg contains a fresh .wasm';

type NativeCompiler = Awaited<ReturnType<typeof ensureReady>>;

interface NativeNagaHost {
  readonly __forgeaxNative?: {
    readonly nagaCallJson?: (requestJson: string) => string;
  };
}

const NATIVE_MODULE_ID = Symbol('forgeax.native.naga.id');
let cachedNativeNaga: NativeCompiler | undefined;

function readModuleId(handle: unknown, label: string): number {
  const id = (handle as { readonly [NATIVE_MODULE_ID]?: number })?.[NATIVE_MODULE_ID];
  if (typeof id !== 'number') throw new Error(`Invalid native ${label} handle`);
  return id;
}

function makeNativeHandle(
  id: number,
  freeOp: 'free_parsed' | 'free_validated',
  callJson: (requestJson: string) => string,
) {
  let freed = false;
  return {
    [NATIVE_MODULE_ID]: id,
    free() {
      if (freed) return;
      freed = true;
      callJson(JSON.stringify({ op: freeOp, id }));
    },
  };
}

function createNativeCabiNaga(callJson: (requestJson: string) => string): NativeCompiler {
  return {
    compose_shader(
      entry: string,
      importsJson: string,
      definesJson: string,
      normalize?: (source: string) => string,
    ): string {
      const written = callJson(
        JSON.stringify({
          op: 'compose_shader',
          entry,
          imports_json: importsJson,
          defines_json: definesJson,
        }),
      );
      if (typeof normalize !== 'function') return written;
      const normalized = normalize(written);
      return callJson(JSON.stringify({ op: 'verify_normalized', original: written, normalized }));
    },
    parse(source: string): unknown {
      const id = Number(callJson(JSON.stringify({ op: 'parse', source })));
      return makeNativeHandle(id, 'free_parsed', callJson);
    },
    validate(parsed: unknown): unknown {
      const id = readModuleId(parsed, 'ParsedModule');
      const vid = Number(callJson(JSON.stringify({ op: 'validate', id })));
      return makeNativeHandle(vid, 'free_validated', callJson);
    },
    validate_render_entries(
      validated: unknown,
      vertex: string,
      fragment?: string,
      formatsJson?: string,
    ): void {
      const id = readModuleId(validated, 'ValidatedModule');
      callJson(
        JSON.stringify({
          op: 'validate_render_entries',
          id,
          vertex,
          fragment: fragment ?? null,
          formats_json: formatsJson ?? null,
        }),
      );
    },
    emit_reflection(validated: unknown, optionsJson: string): string {
      const id = readModuleId(validated, 'ValidatedModule');
      return callJson(JSON.stringify({ op: 'emit_reflection', id, options_json: optionsJson }));
    },
    specialize_compute_entries(source: string, entriesJson: string): string {
      return callJson(
        JSON.stringify({ op: 'specialize_compute_entries', source, entries_json: entriesJson }),
      );
    },
    translate_glsl_stage(source: string, optionsJson: string): string {
      return callJson(
        JSON.stringify({ op: 'translate_glsl_stage', source, options_json: optionsJson }),
      );
    },
    translate_glsl_program(vertex: string, fragment: string, optionsJson: string): string {
      return callJson(
        JSON.stringify({
          op: 'translate_glsl_program',
          vertex,
          fragment,
          options_json: optionsJson,
        }),
      );
    },
  } as unknown as NativeCompiler;
}

function ensureNagaReady(): Promise<NativeCompiler> {
  const callJson = (globalThis as unknown as NativeNagaHost).__forgeaxNative?.nagaCallJson;
  if (typeof callJson === 'function') {
    cachedNativeNaga ??= createNativeCabiNaga(callJson);
    return Promise.resolve(cachedNativeNaga);
  }
  return ensureReady();
}

function nativeResult<T>(request: () => T): Result<T, ShaderError> {
  try {
    return ok(request());
  } catch (cause) {
    return err(wrapShaderError(cause));
  }
}

/** Initialize once before a program consumer needs synchronous composition/reflection. */
export async function prepareNagaCompiler(): Promise<Result<PreparedNagaCompiler, ShaderError>> {
  try {
    const wasm = await ensureNagaReady();
    return ok({
      composeShader: (entry, imports, defines) =>
        wasm.compose_shader(entry, JSON.stringify(imports), JSON.stringify(defines)),
      composeProgram: (entry, imports, defines, normalizeSource) => {
        const source = wasm.compose_shader(
          entry,
          JSON.stringify(imports),
          JSON.stringify(defines),
          normalizeSource,
        );
        // The native parser consumes the checked writer's exact one-shot IR.
        // Validation transfers that same owner; no second compiler cache is needed.
        const parsed = wasm.parse(source);
        const module = (wasm.validate as unknown as (value: ParsedModule) => ValidatedModule)(
          parsed,
        );
        return { source, module };
      },
      parse: (source) => nativeResult(() => wasm.parse(source)),
      validate: (module) =>
        nativeResult(() =>
          (wasm.validate as unknown as (module: ParsedModule) => ValidatedModule)(module),
        ),
      validateRenderEntries: (module, vertex, fragment, formats) =>
        nativeResult(() => {
          (
            wasm.validate_render_entries as (
              module: ValidatedModule,
              vertex: string,
              fragment?: string,
              formats?: string,
            ) => void
          )(module, vertex, fragment, formats === undefined ? undefined : JSON.stringify(formats));
        }),
      specializeComputeEntries: (source, entries) =>
        nativeResult(() =>
          JSON.parse(wasm.specialize_compute_entries(source, JSON.stringify(entries))),
        ),
      emitReflection: (module, options) =>
        nativeResult(() =>
          (wasm.emit_reflection as (module: ValidatedModule, options: string) => string)(
            module,
            options,
          ),
        ),
    });
  } catch (cause) {
    return err(
      wrapShaderError(
        cause,
        'Repair the verified native compiler payload before preparing shader programs.',
      ),
    );
  }
}

export type ShaderReflectionMember = ReflectionMember;
export type {
  ShaderReflectionArraySize,
  ShaderReflectionBoundGlobal,
  ShaderReflectionTypeDescriptor,
};
export type ShaderReflection = ReflectionContract;

type ReflectionRecord = Record<string, unknown>;

function reflectionMalformed(reason: string): ShaderError {
  return manifestMalformed({
    message: `shader-reflection/3 is malformed: ${reason}`,
    hint: 'rebuild the shader with the current Naga/WASM producer and preserve every bound-global fact',
    reason,
  });
}

function isRecord(value: unknown): value is ReflectionRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredNonNegativeInteger(record: ReflectionRecord, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw reflectionMalformed(`boundGlobals entry requires non-negative integer '${key}'`);
  }
  return value;
}

function readMember(value: unknown, index: number): ShaderReflectionMember {
  if (!isRecord(value)) throw reflectionMalformed(`member ${index} is not an object`);
  const name = value.name;
  const type = value.type;
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    typeof type !== 'string' ||
    type.length === 0
  ) {
    throw reflectionMalformed(`member ${index} requires name and type`);
  }
  return {
    name,
    type,
    offset: requiredNonNegativeInteger(value, 'offset'),
    size: requiredNonNegativeInteger(value, 'size'),
    alignment: requiredNonNegativeInteger(value, 'alignment'),
    typeDescriptor: value.typeDescriptor as ShaderReflectionTypeDescriptor,
  };
}

const REFLECTION_RESOURCE_ACCESS = ['read-only', 'write-only', 'read-write'] as const;
const REFLECTION_TEXTURE_CLASS = ['sampled', 'storage', 'external'] as const;
const REFLECTION_SAMPLE_TYPE = ['float', 'unfilterable-float', 'depth', 'sint', 'uint'] as const;
const REFLECTION_VIEW_DIMENSION = ['1d', '2d', '2d-array', '3d', 'cube', 'cube-array'] as const;
const REFLECTION_SAMPLER_TYPE = ['filtering', 'non-filtering', 'comparison'] as const;

type BoundGlobalResourceFacts = Pick<
  ShaderReflectionBoundGlobal,
  | 'resourceAccess'
  | 'textureClass'
  | 'sampleType'
  | 'viewDimension'
  | 'multisampled'
  | 'storageFormat'
  | 'samplerType'
>;

function requiredNonEmptyString(record: ReflectionRecord, key: string, message: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) throw reflectionMalformed(message);
  return value;
}

function readOptionalReflectionEnum<T extends string>(
  value: ReflectionRecord,
  index: number,
  key: string,
  values: readonly T[],
): T | undefined {
  const candidate = value[key];
  if (candidate === undefined) return undefined;
  if (typeof candidate !== 'string' || !values.includes(candidate as T)) {
    throw reflectionMalformed(`boundGlobals entry ${index} ${key} is invalid`);
  }
  return candidate as T;
}

function readBoundGlobalResourceFacts(
  value: ReflectionRecord,
  index: number,
): BoundGlobalResourceFacts {
  const resourceAccess = readOptionalReflectionEnum(
    value,
    index,
    'resourceAccess',
    REFLECTION_RESOURCE_ACCESS,
  );
  const textureClass = readOptionalReflectionEnum(
    value,
    index,
    'textureClass',
    REFLECTION_TEXTURE_CLASS,
  );
  const sampleType = readOptionalReflectionEnum(value, index, 'sampleType', REFLECTION_SAMPLE_TYPE);
  const viewDimension = readOptionalReflectionEnum(
    value,
    index,
    'viewDimension',
    REFLECTION_VIEW_DIMENSION,
  );
  const samplerType = readOptionalReflectionEnum(
    value,
    index,
    'samplerType',
    REFLECTION_SAMPLER_TYPE,
  );
  if (value.multisampled !== undefined && typeof value.multisampled !== 'boolean') {
    throw reflectionMalformed(`boundGlobals entry ${index} multisampled must be boolean`);
  }
  if (
    value.storageFormat !== undefined &&
    (typeof value.storageFormat !== 'string' || value.storageFormat.length === 0)
  ) {
    throw reflectionMalformed(
      `boundGlobals entry ${index} storageFormat must be a non-empty string`,
    );
  }
  return {
    ...(resourceAccess !== undefined ? { resourceAccess } : {}),
    ...(textureClass !== undefined ? { textureClass } : {}),
    ...(sampleType !== undefined ? { sampleType } : {}),
    ...(viewDimension !== undefined ? { viewDimension } : {}),
    ...(value.multisampled !== undefined ? { multisampled: value.multisampled } : {}),
    ...(value.storageFormat !== undefined ? { storageFormat: value.storageFormat } : {}),
    ...(samplerType !== undefined ? { samplerType } : {}),
  };
}

function validateBoundGlobalLayoutShape(
  value: ReflectionRecord,
  resourceKind: string,
  index: number,
): void {
  const hasMembers = value.members !== undefined;
  const hasSpan = value.span !== undefined;
  const hasTypeDescriptor = value.typeDescriptor !== undefined;
  if (hasMembers && !Array.isArray(value.members)) {
    throw reflectionMalformed(`boundGlobals entry ${index} members must be an array`);
  }
  if (resourceKind === 'buffer' || resourceKind === 'storage-buffer') {
    if (!hasMembers || !hasSpan || !hasTypeDescriptor) {
      throw reflectionMalformed(
        `buffer boundGlobals entry ${index} requires members, span, and typeDescriptor`,
      );
    }
  } else if (hasMembers !== hasSpan || hasTypeDescriptor) {
    throw reflectionMalformed(
      `non-buffer boundGlobals entry ${index} cannot declare buffer layout metadata`,
    );
  }
}

function validateBufferElement(
  value: ReflectionRecord,
  resourceKind: string,
  index: number,
  key: 'elementStride' | 'arrayLength' | 'elementType',
): void {
  const field = value[key];
  if (field === undefined) return;
  if (resourceKind !== 'storage-buffer' && resourceKind !== 'buffer') {
    throw reflectionMalformed(
      `boundGlobals entry ${index} ${key} is only valid for buffer resources`,
    );
  }
  if (key === 'elementType') {
    if (typeof field !== 'string' || field.length === 0)
      throw reflectionMalformed(
        `boundGlobals entry ${index} elementType must be a non-empty string`,
      );
    return;
  }
  if (typeof field !== 'number' || !Number.isSafeInteger(field) || field <= 0)
    throw reflectionMalformed(`boundGlobals entry ${index} ${key} must be a positive integer`);
  if (key === 'arrayLength' && value.elementStride === undefined)
    throw reflectionMalformed(`boundGlobals entry ${index} arrayLength requires an elementStride`);
}

function readBoundGlobalLayoutFacts(
  value: ReflectionRecord,
  resourceKind: string,
  index: number,
): Pick<
  ShaderReflectionBoundGlobal,
  'name' | 'members' | 'span' | 'elementStride' | 'elementType' | 'arrayLength' | 'typeDescriptor'
> {
  validateBoundGlobalLayoutShape(value, resourceKind, index);
  validateBufferElement(value, resourceKind, index, 'elementStride');
  validateBufferElement(value, resourceKind, index, 'arrayLength');
  validateBufferElement(value, resourceKind, index, 'elementType');
  if (value.name !== undefined && typeof value.name !== 'string') {
    throw reflectionMalformed(`boundGlobals entry ${index} diagnostic name must be a string`);
  }
  const memberRows = Array.isArray(value.members) ? value.members : undefined;
  return {
    ...(value.name !== undefined ? { name: value.name } : {}),
    ...(memberRows !== undefined
      ? {
          members: memberRows.map((member, memberIndex) => readMember(member, memberIndex)),
          span: requiredNonNegativeInteger(value, 'span'),
        }
      : {}),
    ...(value.elementStride !== undefined
      ? { elementStride: requiredNonNegativeInteger(value, 'elementStride') }
      : {}),
    ...(value.elementType !== undefined ? { elementType: value.elementType as string } : {}),
    ...(value.arrayLength !== undefined
      ? { arrayLength: requiredNonNegativeInteger(value, 'arrayLength') }
      : {}),
    ...(value.typeDescriptor !== undefined
      ? { typeDescriptor: value.typeDescriptor as ShaderReflectionTypeDescriptor }
      : {}),
  };
}

function readBoundGlobal(value: unknown, index: number): ShaderReflectionBoundGlobal {
  if (!isRecord(value)) throw reflectionMalformed(`boundGlobals entry ${index} is not an object`);
  const addressSpace = requiredNonEmptyString(
    value,
    'addressSpace',
    `boundGlobals entry ${index} requires addressSpace`,
  );
  const resourceKind = requiredNonEmptyString(
    value,
    'resourceKind',
    `boundGlobals entry ${index} requires resourceKind`,
  );
  const visibility = requiredNonNegativeInteger(value, 'visibility');
  const resourceFacts = readBoundGlobalResourceFacts(value, index);
  const layoutFacts = readBoundGlobalLayoutFacts(value, resourceKind, index);
  return {
    group: requiredNonNegativeInteger(value, 'group'),
    binding: requiredNonNegativeInteger(value, 'binding'),
    addressSpace,
    resourceKind,
    ...resourceFacts,
    visibility,
    ...layoutFacts,
  };
}

/** Parse and validate the business-neutral shader-reflection/3 wire. */
function parseReflectionJson(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch (cause) {
    throw reflectionMalformed(cause instanceof Error ? cause.message : 'JSON.parse failed');
  }
}

export function parseReflectionWire(json: string): ShaderReflection {
  return readReflection(parseReflectionJson(json));
}

/** Read both the wire and the optional native BGL projection from the same input. */
export function parseReflectionWithBindings(json: string): {
  wire: ShaderReflection;
  bindings: readonly BindGroupLayoutDescriptor[];
} {
  const parsed = parseReflectionJson(json);
  const wire = readReflection(parsed);
  const bindings = isRecord(parsed) ? parsed.bindings : undefined;
  if (bindings === undefined) return { wire, bindings: [] };
  if (!Array.isArray(bindings)) throw reflectionMalformed('bindings must be an array');
  for (let group = 0; group < bindings.length; group++) {
    const layout = bindings[group];
    if (!isRecord(layout) || !Array.isArray(layout.entries)) {
      throw reflectionMalformed(`bindings[${group}].entries must be an array`);
    }
    if (layout.label !== undefined && typeof layout.label !== 'string') {
      throw reflectionMalformed(`bindings[${group}].label must be a string`);
    }
    for (const entry of layout.entries) {
      if (
        !isRecord(entry) ||
        !Number.isSafeInteger(entry.binding) ||
        Number(entry.binding) < 0 ||
        !Number.isSafeInteger(entry.visibility) ||
        Number(entry.visibility) < 0
      ) {
        throw reflectionMalformed(
          `bindings[${group}] entries require non-negative binding and visibility`,
        );
      }
    }
  }
  return { wire, bindings };
}

function readReflection(parsed: unknown): ShaderReflection {
  if (!isRecord(parsed) || parsed.schemaVersion !== 'shader-reflection/3') {
    throw reflectionMalformed("schemaVersion must equal 'shader-reflection/3'");
  }
  if ('material' in parsed) throw reflectionMalformed('legacy material projection is not accepted');
  if (!Array.isArray(parsed.boundGlobals)) {
    throw reflectionMalformed('boundGlobals must be an array');
  }
  if (
    typeof parsed.uvSetCount !== 'number' ||
    !Number.isSafeInteger(parsed.uvSetCount) ||
    parsed.uvSetCount < 0
  ) {
    throw reflectionMalformed('uvSetCount must be a non-negative integer');
  }
  const boundGlobals = parsed.boundGlobals.map((global, index) => readBoundGlobal(global, index));
  const coordinates = new Set<string>();
  for (const global of boundGlobals) {
    const coordinate = `${global.group}:${global.binding}`;
    if (coordinates.has(coordinate))
      throw reflectionMalformed(`duplicate bound-global coordinate ${coordinate}`);
    coordinates.add(coordinate);
  }
  const entryPoints = parsed.entryPoints;
  if (entryPoints !== undefined && !isShaderEntryPointReads(entryPoints))
    throw reflectionMalformed('entryPoints must contain reflected stage and binding reads');
  const reflection: ReflectionContract = {
    schemaVersion: 'shader-reflection/3',
    boundGlobals,
    uvSetCount: parsed.uvSetCount,
    ...(entryPoints === undefined ? {} : { entryPoints }),
  };
  if (!isShaderReflection(reflection)) {
    throw reflectionMalformed('boundGlobals resource facts are inconsistent');
  }
  return reflection;
}

// === Phase 1: parse =================================================================

/**
 * WGSL source -> `ParsedModule`.
 *
 * On failure returns `Result.err(ShaderError code='shader-compile-failed')`
 * whose `lineNum` / `linePos` carry the source position (from the wasm-side
 * `ParseErrorPayload`). The hint defaults to actionable WGSL fix guidance.
 *
 * Wasm boundary: awaits ensureReady() on first call (shared singleton with
 * @forgeax/engine-render-wasm); subsequent calls take the cached path.
 */
export async function parse(source: string): Promise<Result<ParsedModule, ShaderError>> {
  let wasm: NativeCompiler | undefined;
  try {
    wasm = await ensureNagaReady();
    const parsed = wasm.parse(source);
    return ok(parsed as ParsedModule);
  } catch (e) {
    return err(wrapShaderError(e, wasm === undefined ? NATIVE_LOAD_HINT : undefined));
  }
}

// === GLSL stage translation =========================================================

/**
 * The WebGL dialect (GLSL ES 1.00 / 3.00). The compiler resolves the loose
 * interface a WebGL program leaves to its renderer: bare uniforms join one
 * std140 block at `group` / `uniformBinding`, a combined sampler becomes a
 * texture and a `<name>_sampler` at the next binding, and interface variables
 * take their locations by name.
 */
export interface WebGlDialectOptions {
  readonly group: number;
  readonly uniformBinding: number;
  /** First texture binding for samplers not named in `samplerBindings`. */
  readonly nextBinding: number;
  /** Texture binding of a sampler by name; its sampler takes the next binding. */
  readonly samplerBindings?: Readonly<Record<string, number>>;
  /** Locations of stage inputs by name; an input named nowhere is an error. */
  readonly inputLocations?: Readonly<Record<string, number>>;
  /** 2D samplers over top-left images; their normalized lookups flip vertically. */
  readonly flippedSamplers?: readonly string[];
  /**
   * 2D samplers over a depth attachment stored reversed and bound without
   * filtering: a lookup loads its texel and reads `(1 - depth, 0, 0, 1)`.
   */
  readonly reversedDepthSamplers?: readonly string[];
  /**
   * Uniforms a host computes per draw: a stage's `uniform` declaration of one
   * reads the input or plain global its prelude declared under that name.
   */
  readonly hostUniforms?: readonly string[];
  /** Makes `gl_FragCoord` rise from the bottom row, against this `float` block member. */
  readonly renderHeightUniform?: string;
  /** A sampler takes the binding before its texture instead of the one after. */
  readonly samplerFirst?: boolean;
  /**
   * Emit the vertex stage as an ordinary function of this name, returning a
   * struct named `<name>Output`, for a host that owns the vertex entry point.
   */
  readonly vertexFunction?: string;
  /**
   * The same for the fragment stage. An input the vertex stage does not write
   * is the host's own and needs an entry in `inputLocations`.
   */
  readonly fragmentFunction?: string;
  /**
   * Bind the uniform block as rows for a host whose uniform buffer is a list
   * of parameters: a `vec4<f32>` member `<prefix><row>v` per 16 bytes, or four
   * scalars `<prefix><row>a`..`d` where the row stores an integer, then the
   * `trailing` `vec4<f32>` members. The GLSL uniforms are loaded from them.
   */
  readonly uniformRows?: {
    readonly variable: string;
    readonly type: string;
    readonly prefix: string;
    readonly trailing?: readonly string[];
  };
}

export interface GlslStageOptions {
  readonly stage: 'vertex' | 'fragment';
  readonly defines?: Readonly<Record<string, string>>;
  /** Parse the WebGL dialect instead of Vulkan GLSL with explicit layouts. */
  readonly webgl?: WebGlDialectOptions;
  /** Name of the emitted entry point; `main` when omitted. */
  readonly entryPoint?: string;
}

export interface TranslatedGlslStage {
  /** Validated WGSL with one entry point. */
  readonly wgsl: string;
  /** Located stage inputs and outputs by their GLSL names, with WGSL types. */
  readonly interface: readonly {
    readonly name: string;
    readonly type: string;
    readonly location: number;
    readonly input: boolean;
  }[];
  /** Bindings and uniform layout of the emitted module. */
  readonly reflection: ShaderReflection;
}

/**
 * One GLSL stage -> validated WGSL, its located interface and its reflection.
 *
 * A parse failure returns `shader-compile-failed` with the first diagnostic's
 * `lineNum` / `linePos`; a validation failure carries the validator's prose.
 */
export async function translateGlslStage(
  source: string,
  options: GlslStageOptions,
): Promise<Result<TranslatedGlslStage, ShaderError>> {
  let wasm: NativeCompiler | undefined;
  try {
    wasm = await ensureNagaReady();
    const output = JSON.parse(wasm.translate_glsl_stage(source, JSON.stringify(options))) as {
      readonly wgsl: string;
      readonly interface: TranslatedGlslStage['interface'];
      readonly reflection: unknown;
    };
    return ok({
      wgsl: output.wgsl,
      interface: output.interface,
      reflection: readReflection(output.reflection),
    });
  } catch (e) {
    return err(
      wrapShaderError(
        e,
        wasm === undefined ? NATIVE_LOAD_HINT : 'repair the GLSL source the diagnostic points at',
      ),
    );
  }
}

// === Phase 2: validate ==============================================================

/**
 * `ParsedModule` -> `ValidatedModule` (Module + ModuleInfo).
 *
 * **Ownership transfer** — wasm-bindgen consumes the `parsed` handle. Do not
 * reuse the handle after this call; passing a consumed handle is undefined
 * behaviour on the wasm side (research Finding 6 ownership semantics).
 *
 * On failure returns `Result.err(ShaderError code='shader-compile-failed')`.
 * Validator errors have no source position attached on the wasm side, so
 * `lineNum` / `linePos` remain undefined.
 */
export async function validate(
  parsed: ParsedModule,
): Promise<Result<ValidatedModule, ShaderError>> {
  let wasm: NativeCompiler | undefined;
  try {
    wasm = await ensureNagaReady();
    const validated = (wasm.validate as (p: unknown) => unknown)(parsed);
    return ok(validated as ValidatedModule);
  } catch (e) {
    return err(wrapShaderError(e, wasm === undefined ? NATIVE_LOAD_HINT : undefined));
  }
}

/** Validate a selected vertex/fragment pair against the validated Naga module. */
export async function validateRenderEntries(
  module: ValidatedModule,
  vertex: string,
  fragment?: string,
  colorFormats?: readonly string[],
): Promise<Result<void, ShaderError>> {
  try {
    const wasm = await ensureNagaReady();
    (
      wasm.validate_render_entries as (
        module: unknown,
        vertex: string,
        fragment?: string,
        colorFormats?: string,
      ) => void
    )(
      module,
      vertex,
      fragment,
      colorFormats === undefined ? undefined : JSON.stringify(colorFormats),
    );
    return ok(undefined);
  } catch (error) {
    return err(wrapShaderError(error));
  }
}

// === Composer passthrough ===========================================================

/**
 * naga_oil Composer passthrough — `#import` + `#ifdef` composition over WGSL.
 *
 * Thin TS wrap over `@forgeax/engine-render-wasm`'s raw `compose_shader` export
 *. Three-argument surface:
 *
 * - `entry` — the entry-point WGSL source (may contain `#import` directives
 *   and `#ifdef` guards).
 * - `imports` — `moduleId -> wgslSource` map; each value is a companion
 *   module whose header declares `#define_import_path <moduleId>` so the
 *   upstream composer can register it. The map is JSON.stringified at the
 *   wasm boundary.
 * - `defines` — `name -> boolean` map driving `#ifdef` branch elimination
 *   (plan-strategy D-06: non-boolean values are rejected at the TS layer by
 *   the shader-compiler wrapper; this wrap takes booleans verbatim). Also
 *   JSON.stringified at the boundary.
 *
 * Return: the composed WGSL string (entry + inlined imports, `#ifdef` branches
 * resolved).
 *
 * Errors: the raw wasm export throws `JsError` whose message carries a
 * `shader-import-not-found: ...` or `shader-compile-failed: ...` prefix
 *. This wrap does **not** translate
 * the prefix into a structured `ShaderError`; that splitting happens one layer
 * up at `@forgeax/engine-shader-compiler`, which is where
 * the three-argument `compileShader(src, { imports, defines, id })` entry lives.
 * Callers of this raw passthrough should `try / catch` the thrown error.
 *
 * An optional synchronous normalizer runs before checked writeback admission.
 * Its result is reparsed, validated and checked for complete buffer-ABI equality.
 * The next exact parse/validate may consume that owned IR once.
 *
 * Wasm boundary: awaits `ensureReady()` on first call (shared singleton with
 * `@forgeax/engine-render-wasm` + other naga phases); subsequent calls take the
 * cached path.
 */
export async function composeShader(
  entry: string,
  imports: Record<string, string>,
  defines: Record<string, boolean>,
  normalize?: (source: string) => string,
): Promise<string> {
  const wasm = await ensureNagaReady();
  return wasm.compose_shader(entry, JSON.stringify(imports), JSON.stringify(defines), normalize);
}

// === Phase 3: emit_reflection =======================================================

/**
 * `ValidatedModule` + options JSON -> `BindGroupLayoutDescriptor[]` JSON string.
 *
 * `options_json` shape: `{ "dynamicOffsets": [{ "group": u32, "binding": u32 }, ...] }`.
 * The naga IR does not express the dynamic-offset dimension (research Finding 2
 * footnote), so it is injected via this JS-side options string. Pass an empty
 * `{}` (or a JSON-encoded object without `dynamicOffsets`) for the no-dynamic-
 * offset path.
 *
 * The validator's borrowed reference is **not** consumed — the same
 * `ValidatedModule` handle can be reused for repeated emits with different
 * options (e.g. for variant generation).
 */
export async function emit_reflection(
  validated: ValidatedModule,
  options_json: string,
): Promise<Result<string, ShaderError>> {
  let wasm: NativeCompiler | undefined;
  try {
    wasm = await ensureNagaReady();
    const reflectionJson = (wasm.emit_reflection as (v: unknown, o: string) => string)(
      validated,
      options_json,
    );
    return ok(reflectionJson);
  } catch (e) {
    return err(wrapShaderError(e, wasm === undefined ? NATIVE_LOAD_HINT : undefined));
  }
}

export interface GlslProgramOptions {
  readonly defines?: Readonly<Record<string, string>>;
  readonly webgl: WebGlDialectOptions;
  /** Name of the emitted fragment entry point; `main` when omitted. */
  readonly fragmentEntry?: string;
  /**
   * Struct types and global variables the host declares itself, by name: the
   * WGSL uses them and declares none of them.
   */
  readonly external?: readonly string[];
}

/** One input of a hosted stage function; a built-in has no location and is named by `name`. */
export interface GlslStageArgument {
  readonly name: string;
  readonly type: string;
  readonly location: number | null;
}

export interface TranslatedGlslProgram {
  /** Validated WGSL holding both stages. */
  readonly wgsl: string;
  /**
   * The vertex stage's located inputs and outputs. With `vertexFunction`, its
   * inputs are that function's arguments in order.
   */
  readonly vertexInterface: TranslatedGlslStage['interface'];
  readonly fragmentInterface: TranslatedGlslStage['interface'];
  /** Every input of each stage, in the order its hosted function takes them. */
  readonly vertexArguments: readonly GlslStageArgument[];
  readonly fragmentArguments: readonly GlslStageArgument[];
  /** The GLSL uniforms as the std140 block lays them out, bound as itself or as rows. */
  readonly uniforms: readonly ShaderReflectionMember[];
  readonly reflection: ShaderReflection;
}

/**
 * Link a WebGL program's two stages into one WGSL module: uniforms are shared
 * by name in one block, and the fragment stage reads the vertex stage's
 * outputs by name.
 */
export async function translateGlslProgram(
  vertex: string,
  fragment: string,
  options: GlslProgramOptions,
): Promise<Result<TranslatedGlslProgram, ShaderError>> {
  let wasm: NativeCompiler | undefined;
  try {
    wasm = await ensureNagaReady();
    const output = JSON.parse(
      wasm.translate_glsl_program(vertex, fragment, JSON.stringify(options)),
    ) as Omit<TranslatedGlslProgram, 'reflection'> & { readonly reflection: unknown };
    return ok({
      wgsl: output.wgsl,
      vertexInterface: output.vertexInterface,
      fragmentInterface: output.fragmentInterface,
      vertexArguments: output.vertexArguments,
      fragmentArguments: output.fragmentArguments,
      uniforms: (output.uniforms as readonly unknown[]).map((member, index) =>
        readMember(member, index),
      ),
      reflection: readReflection(output.reflection),
    });
  } catch (e) {
    return err(
      wrapShaderError(
        e,
        wasm === undefined ? NATIVE_LOAD_HINT : 'repair the GLSL source the diagnostic points at',
      ),
    );
  }
}
