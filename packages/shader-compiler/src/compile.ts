import { fnv1aUtf16, stripWgslComments } from '@forgeax/engine-types';
import {
  projectShaderConditionals,
  scanDefineConflicts,
  shaderDirectiveLines,
} from './conditionals.js';

// @forgeax/engine-shader-compiler — compileShader implementation.
//
// Top-level surface (charter proposition 1 progressive disclosure / proposition 5 consistent abstraction):
// - compileShader / CompileOptions / CompileResult — main API (pure function + Result)
// - ShaderError / 4 factories + Result<T,E> — error model (re-exported from @forgeax/engine-shader-compiler/naga;
//   feat-20260511-naga-rhi-wgpu-merge moved the ShaderError class + factories down to the
//   @forgeax/engine-shader-compiler/naga thin shell, this package now re-exports for backward compat).
// - parseReflectionJson — internal module (re-exported for vite-plugin-shader to reuse)
//
// Form invariants (plan-strategy §S-5 + §S-7 + §S-9 + feat-20260511 D-P4):
// - wasm initialisation is delegated to @forgeax/engine-shader-compiler/naga (which itself awaits
//   @forgeax/engine-render-wasm.ensureReady()); this package does not own the wasm
//   boundary plumbing.
// - Pure function: same input always yields same output (research Finding 7 invariant);
//   no dependency on mutable globals or filesystem state (except wasm loading inside
//   @forgeax/engine-shader-compiler/naga, which is deterministic after a single ensureReady).
//
// feat-20260512-naga-oil-composition-hmr M3 T-07 extension:
// - CompileOptions gains `imports?: Record<string,string>` / `defines?: Record<string,boolean>`
//   (non-boolean values rejected at the TS layer via Record<string,boolean>, D-06).
// - CompileResult gains `deps: string[]` (AC-13; AI-F2 breadcrumb).
// - Pre-scan order (plan-strategy §1 architecture concept — before naga_oil call):
//   1. non-boolean `#define NAME VALUE` literal scan -> shader-compile-failed (D-05 OOS-1)
//   2. scanDefineConflicts (T-12) -> shader-define-conflict (D-07)
//   3. detectCycle (T-11) -> shader-circular-import (D-04)
//   4. composeShader (naga_oil) -> one portable WGSL canonicalization facade ->
//      shader-import-not-found / shader-compile-failed (via T-13 mapper)
//   5. naga parse/validate/emit_reflection (legacy path) on the canonical WGSL
// - options.id missing -> fromModuleId placeholder `<anonymous-entry-<hash8>>` (D-11).

import type {
  BindGroupLayoutDescriptor,
  ManifestEntry,
  MaterialSurfaceModel,
} from '@forgeax/engine-types';
import {
  compileFailed,
  err,
  manifestMalformed,
  ok,
  type Result,
  ShaderError,
  type ShaderError as ShaderErrorType,
} from './errors.js';
import { hoistWgslEnables, isImportedWgslSymbol, lowerSurfaceSource } from './material/compose.js';
import { buildMaterialSourceCatalog } from './material/source-catalog.js';
import { detectCycle } from './module-path.js';
import {
  composeShader,
  type PreparedNagaCompiler,
  parse,
  prepareNagaCompiler,
  type ShaderReflection,
  type ValidatedModule,
} from './naga/index.js';
import { parseReflection } from './reflection.js';
import { canonicalizePortableWgsl } from './wgsl-compat.js';

// === Public types ===================================================================

/** Options accepted by `compileShader`. */
export interface CompileOptions {
  /** Selected compute entry; the published WGSL is projected to this entry's reachable closure. */
  readonly computeEntry?: string;
  /** Graphics stages selected by the consumer; checked against the Naga IR. */
  readonly renderEntries?: {
    readonly vertex: string;
    readonly fragment?: string;
    readonly colorFormats?: readonly GPUTextureFormat[];
  };
  /**
   * Source module id (the id from the vite plugin transform hook; used for
   * error signal locating + as detail.fromModuleId on shader-import-not-found).
   * Omitted -> compileShader substitutes `<anonymous-entry-<hash8>>` (D-11).
   */
  readonly id?: string;
  /**
   * naga_oil composition imports: `moduleId -> wgslSource`. Each value's first
   * line must declare `#define_import_path <moduleId>` so the upstream composer
   * can register it (AC-14). Omitted defaults to empty map.
   */
  readonly imports?: Record<string, string>;
  /**
   * Compiler-owned MaterialParameters module used when lowering a Surface
   * slot. The material cooker/Vite producer supplies this from the root
   * ParamSchema; omitting it keeps a raw Surface entry fail-closed instead of
   * inventing an ABI.
   */
  readonly generatedParameters?: string;
  /** Surface template contract used when compiling a material-slot entry. */
  readonly surfaceModel?: MaterialSurfaceModel;
  /** Explicit imported Surface module for a non-Standard template. */
  readonly surfaceModule?: string;
  /**
   * `#ifdef` branch selector: `DEFINE_NAME -> boolean`. D-06: TS strictly
   * enforces boolean values; a numeric or string literal is a TS compile-time
   * error here. Omitted defaults to empty map.
   */
  readonly defines?: Record<string, boolean>;
  /**
   * Dynamic offset annotation list of (group, binding) pairs.
   *
   * Naga IR does not express the dynamic offset dimension (research Finding 2 footnote).
   * Callers annotate explicitly via this field so the reflection JSON output records
   * hasDynamicOffset:true.
   */
  readonly dynamicOffsets?: readonly { readonly group: number; readonly binding: number }[];
  /** Opt-in, versioned facts for typed values in each entry's reachable helper closure. */
  readonly valueMemberReads?: 'shader-value-member-reads/1';
}

/** Success-branch value of `compileShader`. */
export interface CompileResult {
  /** Composed + validated WGSL source (post naga_oil #import + #ifdef resolution). */
  readonly wgsl: string;
  /** GLSL placeholder (empty string in M1 scope; non-WebGL fallback path). */
  readonly glsl: string;
  /** Reflection-derived output, fully explicit with integer visibility bitmask (plan-strategy §S-9). */
  readonly bindings: readonly BindGroupLayoutDescriptor[];
  /** Single manifest entry (4 fields: hash / wgsl / glsl / bindings; AC-04). */
  readonly manifestEntry: ManifestEntry;
  /**
   * Resolved moduleIds consumed by the entry (from options.imports keys +
   * transitive resolution). Empty array when no imports were used (AC-13
   * AI-F2 breadcrumb; Vite plugin consumes this for HMR reverseDeps).
   */
  readonly deps: string[];
  /**
   * UV set count derived from vertex @location declarations (feat-20260629 M4
   * D-3: build-time naga reflection, AC-09). 0 = no vertex entry-point, 1 = uv0
   * only, N = uv0 + uv1..uv_{N-1}. The runtime uses this to drive
   * deriveVertexBufferLayout for clamp-to-last alias (M3).
   */
  readonly uvSetCount: number;
  /** Business-neutral raw Naga reflection facts, kept build-time only. */
  readonly reflection: ShaderReflection;
}

// === Main API =======================================================================

const PRAGMA_RE = /^\s*#pragma\s+\S.*$/gm;
const DEFINE_WITH_VALUE_RE = /^\s*#\s*define\s+\w+\s+(\S.*)$/;
const IMPORT_DIRECTIVE_RE = /^\s*#import\s+([A-Za-z0-9_.:-]+)/;
const MODULE_ID_PREFIX_RE = /^([A-Za-z0-9_.-]+(?:::[A-Za-z0-9_.-]+)*)/;
const DEFINE_IMPORT_PATH_RE = /^\s*#define_import_path\s+([A-Za-z0-9_.:-]+)/;

/**
 * Specialize every module in one shader composition closure before naga_oil
 * sees it. naga_oil receives one define map for an entry, but imported WGSL
 * modules are parsed as independent source strings; leaving their conditional
 * declarations intact can make the true and false branches collide after
 * linking. Keeping this small preprocessor in the compiler makes the entry
 * and every reachable import consume the same effective defines.
 */
function specializeConditionalDefines(
  source: string,
  defines: Readonly<Record<string, boolean>>,
): string {
  // Without a conditional or group import, projection only normalizes lines.
  // Search conservatively anywhere so comments before directives cannot hide work.
  if (!source.includes('/*') && !/#(?:if|else|endif)|#[ \t]*import[^\r\n]*::\{/.test(source))
    return source.replace(/\r\n/g, '\n');
  const projected = projectShaderConditionals(source, defines, 'all');
  if (!projected.includes('::{')) return projected;
  const output = projected.split('\n');
  const uncommented = stripWgslComments(projected);
  const directiveOutput = uncommented === projected ? output : uncommented.split('\n');
  let merged = false;
  // An inlined Surface and its template may import different symbols from
  // the same module. naga_oil treats repeated symbol lists as replacements.
  // Merge only active group imports after conditional projection; otherwise a
  // disabled branch could accidentally make its symbols mandatory.
  const groups = new Map<string, { index: number; symbols: Set<string> }>();
  for (const [index] of output.entries()) {
    const directive = directiveOutput[index] ?? '';
    const match = /^\s*#import\s+([A-Za-z0-9_.:-]+)::\{([^}]+)\}\s*$/.exec(directive);
    if (match === null) continue;
    const moduleId = match[1] ?? '';
    const symbols = (match[2] ?? '')
      .split(',')
      .map((symbol) => symbol.trim())
      .filter(Boolean);
    const previous = groups.get(moduleId);
    if (previous === undefined) groups.set(moduleId, { index, symbols: new Set(symbols) });
    else {
      merged = true;
      for (const symbol of symbols) previous.symbols.add(symbol);
      output[previous.index] = `#import ${moduleId}::{${[...previous.symbols].join(', ')}}`;
      output[index] = '';
    }
  }
  return merged ? output.join('\n') : projected;
}

export function reachableShaderImportIds(
  source: string,
  imports: Readonly<Record<string, string>>,
  defines: Readonly<Record<string, boolean>> = {},
): Set<string> {
  return collectReachableImports(shaderDirectiveLines(source), imports, (_moduleId, body) =>
    shaderDirectiveLines(specializeConditionalDefines(body, defines)),
  );
}

function collectReachableImports(
  entryDirectives: readonly string[],
  imports: Readonly<Record<string, string>>,
  readDirectives: (moduleId: string, source: string) => readonly string[],
): Set<string> {
  const known = new Set(Object.keys(imports));
  const reachable = new Set(extractImports(entryDirectives, known));
  // Set iteration admits newly found neighbors in breadth-first declaration order.
  for (const moduleId of reachable) {
    const body = imports[moduleId];
    if (body === undefined) continue;
    for (const dependency of extractImports(readDirectives(moduleId, body), known)) {
      reachable.add(dependency);
    }
  }
  return reachable;
}
/** Complete raw import closure, retaining every conditional branch for later selection. */
export function shaderImportClosure(
  source: string,
  imports: Readonly<Record<string, string>>,
): Record<string, string> {
  const selected: Record<string, string> = Object.create(null);
  const modules = collectReachableImports(shaderDirectiveLines(source), imports, (_, body) =>
    shaderDirectiveLines(body),
  );
  for (const module of modules) {
    const body = imports[module];
    if (body !== undefined) selected[module] = body;
  }
  return selected;
}

function resolveOmittedVertexColorBranch(source: string, available: boolean): string {
  if (!source.includes('VERTEX_COLOR_AVAILABLE')) return source.replace(/\r\n/g, '\n');
  const lines = source.split(/\r?\n/);
  const resolveRange = (range: readonly string[]): string[] => {
    const result: string[] = [];
    for (let index = 0; index < range.length; index++) {
      const line = range[index] ?? '';
      if (
        !line.includes('VERTEX_COLOR_AVAILABLE') ||
        line.trim() !== '#ifdef VERTEX_COLOR_AVAILABLE'
      ) {
        result.push(line);
        continue;
      }
      let depth = 1;
      let elseIndex = -1;
      let endIndex = index + 1;
      for (; endIndex < range.length; endIndex++) {
        const candidate = range[endIndex] ?? '';
        if (!candidate.includes('#')) continue;
        const directive = candidate.trim();
        if (/^#if(n?def)?\b/.test(directive)) depth++;
        else if (directive === '#else' && depth === 1) elseIndex = endIndex;
        else if (directive === '#endif') {
          depth--;
          if (depth === 0) break;
        }
      }
      const branchStart = index + 1;
      const branch = available
        ? range.slice(branchStart, elseIndex < 0 ? endIndex : elseIndex)
        : elseIndex < 0
          ? []
          : range.slice(elseIndex + 1, endIndex);
      result.push(...resolveRange(branch));
      index = endIndex;
    }
    return result;
  };
  return resolveRange(lines).join('\n');
}

function stripPragmas(source: string): string {
  return source.replace(PRAGMA_RE, '');
}

function stripComposerDirectives(source: string): string {
  return source.replace(/^\s*#.*$/gm, (line) => line.replace(/[^\r\n]/g, ' '));
}

async function locateSourceSyntaxError(
  source: string,
  imports: Readonly<Record<string, string>>,
): Promise<ShaderErrorType | undefined> {
  for (const candidate of [source, ...Object.values(imports)]) {
    const parsed = await parse(stripComposerDirectives(candidate));
    if (parsed.ok) {
      parsed.value.free();
      continue;
    }
    if (parsed.error.lineNum !== undefined && parsed.error.linePos !== undefined) {
      const line = candidate.split(/\r?\n/)[parsed.error.lineNum - 1] ?? '';
      const symbol = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(parsed.error.linePos - 1))?.[0];
      if (symbol !== undefined && isImportedWgslSymbol(candidate, symbol)) continue;
      return parsed.error;
    }
  }
  return undefined;
}

/**
 * Build-time pure function: WGSL -> triplet artefacts + reflection derivation.
 *
 * Flow (feat-20260512 M3 T-07):
 * 1. Resolve fromModuleId (options.id or <anonymous-entry-hash8>).
 * 2. Pre-scan non-boolean `#define NAME VALUE` in entry + imports sources
 *    -> shader-compile-failed (OOS-1, D-05).
 * 3. scanDefineConflicts -> shader-define-conflict (D-07).
 * 4. detectCycle on the import graph -> shader-circular-import (D-04).
 * 5. composeShader (naga_oil) -> canonicalizePortableWgsl -> post-link WGSL +
 *    resolved deps. Errors from the wasm layer flow through mapWasmError (T-13)
 *    as structured ShaderError.
 * 6. naga parse / validate / emit_reflection on the canonical WGSL.
 * 7. Assemble triplet + Result.ok.
 *
 * All error paths return Result.err — never throw (AGENTS.md "Errors are structured").
 */
export async function compileShader(
  rawSource: string,
  options: CompileOptions = {},
): Promise<Result<CompileResult, ShaderErrorType>> {
  return compileShaderWithComposition(rawSource, options, composeShader);
}

/** Internal Pack seam: source admission precedes bounded composition/program reuse. */
interface ShaderCompositionInputs {
  readonly source: string;
  readonly compositionImports: Record<string, string>;
  readonly defines: Record<string, boolean>;
  readonly imports: Readonly<Record<string, string>>;
  readonly specializedImports: Record<string, string>;
  readonly fromModuleId: string;
}

/** Entry-local defines and vertex coverage determine the shared import projection. */
function projectCompositionEntry(
  entrySource: string,
  defines: Readonly<Record<string, boolean>>,
  requestedVertexColor: boolean,
) {
  const entrySourceWithoutPragmas = stripPragmas(entrySource);
  const originalDirectives = shaderDirectiveLines(entrySourceWithoutPragmas);
  const entrySourceDefines = extractEntryBooleanDefines(originalDirectives);
  const vertexProjection = resolveOmittedVertexColorBranch(
    entrySourceWithoutPragmas,
    requestedVertexColor,
  );
  const sourceForProjection =
    vertexProjection === entrySourceWithoutPragmas
      ? vertexProjection
      : preserveEntryDefineMetadata(originalDirectives, vertexProjection);
  const effectiveDefines = { ...defines, ...entrySourceDefines };
  const source = hoistWgslEnables(
    specializeConditionalDefines(sourceForProjection, effectiveDefines),
  );
  return {
    source,
    directives:
      source === entrySourceWithoutPragmas ? originalDirectives : shaderDirectiveLines(source),
    effectiveDefines,
  };
}

interface CachedImportSpecialization {
  readonly conditionalNames: readonly string[];
  readonly variants: Map<string, { readonly body: string; readonly directives: readonly string[] }>;
}

const IMPORT_SPECIALIZATION_CACHE = new Map<string, CachedImportSpecialization>();
const MAX_IMPORT_SPECIALIZATION_SOURCES = 256;
const MAX_IMPORT_SPECIALIZATION_VARIANTS = 64;
const MAX_IMPORT_SPECIALIZATION_BYTES = 256 * 1024;

function extractConditionalDefineNames(source: string): readonly string[] {
  if (!/#(?:if|else|endif)/.test(source) && !source.includes('/*')) return [];
  const names = new Set<string>();
  for (const directive of shaderDirectiveLines(source)) {
    const match = /^\s*#if(?:n?def)?\s+(.*)$/.exec(directive);
    if (match === null) continue;
    for (const ident of (match[1] ?? '').matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
      const word = ident[0];
      if (word !== 'true' && word !== 'false') names.add(word);
    }
  }
  return [...names];
}

function specializeImportModule(
  moduleSource: string,
  effectiveDefines: Readonly<Record<string, boolean>>,
  allBooleanDefines: boolean,
): { readonly body: string; readonly directives: readonly string[] } {
  if (!allBooleanDefines || moduleSource.length > MAX_IMPORT_SPECIALIZATION_BYTES) {
    const body = stripPragmas(specializeConditionalDefines(moduleSource, effectiveDefines));
    return { body, directives: shaderDirectiveLines(body) };
  }
  let entry = IMPORT_SPECIALIZATION_CACHE.get(moduleSource);
  if (entry === undefined) {
    if (IMPORT_SPECIALIZATION_CACHE.size >= MAX_IMPORT_SPECIALIZATION_SOURCES) {
      const oldest = IMPORT_SPECIALIZATION_CACHE.keys().next().value;
      if (oldest !== undefined) IMPORT_SPECIALIZATION_CACHE.delete(oldest);
    }
    entry = {
      conditionalNames: extractConditionalDefineNames(moduleSource),
      variants: new Map(),
    };
    IMPORT_SPECIALIZATION_CACHE.set(moduleSource, entry);
  }
  let key = '';
  for (const name of entry.conditionalNames) {
    key += effectiveDefines[name] === true ? '1' : '0';
  }
  let variant = entry.variants.get(key);
  if (variant === undefined) {
    if (entry.variants.size >= MAX_IMPORT_SPECIALIZATION_VARIANTS) {
      const oldest = entry.variants.keys().next().value;
      if (oldest !== undefined) entry.variants.delete(oldest);
    }
    const body = stripPragmas(specializeConditionalDefines(moduleSource, effectiveDefines));
    variant = { body, directives: shaderDirectiveLines(body) };
    entry.variants.set(key, variant);
  }
  return variant;
}

function prepareShaderComposition(
  rawSource: string,
  options: CompileOptions,
): Result<ShaderCompositionInputs, ShaderErrorType> {
  const requestedVertexColor = options.defines?.VERTEX_COLOR_AVAILABLE === true;
  let entrySource = rawSource;
  let entryImports: Readonly<Record<string, string>> = options.imports ?? {};
  if (rawSource.includes('#pragma material_slot surface')) {
    const templateModule = /^\s*#define_import_path\s+([A-Za-z0-9_.:-]+)/m.exec(rawSource)?.[1];
    if (templateModule === undefined) {
      return err(
        compileFailed({
          message: 'Surface material entry is missing #define_import_path',
          hint: 'Declare one stable module identity before using material_slot surface.',
        }),
      );
    }
    const catalog = buildMaterialSourceCatalog({
      engine: [
        { path: options.id ?? templateModule, source: rawSource },
        ...Object.entries(entryImports)
          .filter(([path]) => path !== templateModule && path !== options.id)
          .map(([path, source]) => ({ path, source })),
      ],
      project: [],
    });
    if (!catalog.ok) {
      return err(
        compileFailed({
          message: catalog.error.message,
          hint: catalog.error.hint,
        }),
      );
    }
    const lowered = lowerSurfaceSource({
      material: options.id ?? templateModule,
      pass: 'Forward',
      templateModule,
      surfaceModule:
        options.surfaceModule ??
        (options.surfaceModel === 'single-layer-medium'
          ? 'forgeax_material::default_single_layer_medium_surface'
          : 'forgeax_material::default_standard_surface'),
      ...(options.surfaceModel === undefined ? {} : { surfaceModel: options.surfaceModel }),
      sources: catalog.value,
      ...(options.generatedParameters === undefined
        ? {}
        : { generatedParameters: options.generatedParameters }),
    });
    if (!lowered.ok) {
      return err(
        compileFailed({
          message: lowered.error.message,
          hint: lowered.error.hint,
        }),
      );
    }
    entrySource = lowered.value.source;
    entryImports = lowered.value.imports;
  }
  const defines = { ...(options.defines ?? {}) };
  const {
    source,
    directives: entryDirectives,
    effectiveDefines,
  } = projectCompositionEntry(entrySource, defines, requestedVertexColor);
  const imports = entryImports;
  delete defines.VERTEX_COLOR_AVAILABLE;
  if (requestedVertexColor) defines.VERTEX_COLOR_AVAILABLE = true;
  const allBooleanDefines = Object.values(effectiveDefines).every(
    (value) => typeof value === 'boolean',
  );
  const specializedImports: Record<string, string> = {};
  const importDirectives: Record<string, readonly string[]> = {};
  for (const [moduleId, moduleSource] of Object.entries(imports)) {
    const specialized = specializeImportModule(moduleSource, effectiveDefines, allBooleanDefines);
    specializedImports[moduleId] = specialized.body;
    importDirectives[moduleId] = specialized.directives;
  }
  const reachable = collectReachableImports(
    entryDirectives,
    specializedImports,
    (moduleId) => importDirectives[moduleId] ?? [],
  );
  const compositionImports = Object.fromEntries(
    [...reachable].flatMap((moduleId) => {
      const moduleSource = specializedImports[moduleId];
      return moduleSource === undefined ? [] : [[moduleId, moduleSource] as const];
    }),
  );
  const reachableImportDirectives = Object.fromEntries(
    [...reachable].flatMap((moduleId) => {
      const moduleDirectives = importDirectives[moduleId];
      return moduleDirectives === undefined ? [] : [[moduleId, moduleDirectives] as const];
    }),
  );
  const fromModuleId = options.id ?? `<anonymous-entry-${computeHash(source)}>`;

  const directives = { [fromModuleId]: entryDirectives, ...importDirectives };
  const reachableDirectives = { [fromModuleId]: entryDirectives, ...reachableImportDirectives };

  // Stage 0a: non-boolean #define value pre-scan (D-05 OOS-1).
  const nonBooleanErr = findNonBooleanDefine(directives);
  if (nonBooleanErr !== null) {
    return err(
      compileFailed({
        message: `#define with value is not supported (OOS-1); offending declaration in module '${nonBooleanErr.moduleId}': ${nonBooleanErr.line}`,
        hint: 'v1 supports only boolean defines via options.defines; remove the value (e.g. `#define TILE_SIZE` becomes a boolean), or hoist the numeric literal into the WGSL source directly. See OOS-1 in packages/shader-compiler/README.md.',
      }),
    );
  }

  // Stage 0b: #define conflict pre-scan (D-07).
  const conflicts = scanDefineConflicts(reachableDirectives);
  if (conflicts.length > 0) {
    const first = conflicts[0];
    if (first !== undefined) {
      const siteList = first.sites.map((s) => s.moduleId).join(', ');
      return err(
        new ShaderError({
          code: 'shader-define-conflict',
          expected: `each #define NAME declared in at most one module`,
          message: `#define '${first.defineName}' conflicts across modules: ${siteList}`,
          hint: `rename the duplicate define in one of: ${siteList}; or move the declaration to a single common module`,
          detail: first,
        }),
      );
    }
  }

  // Stage 0c: cycle detection (D-04).
  const graph = buildImportGraph(entryDirectives, reachableImportDirectives, fromModuleId);
  const cycle = detectCycle(graph);
  if (cycle !== null) {
    return err(
      new ShaderError({
        code: 'shader-circular-import',
        expected: 'the import graph is acyclic',
        message: `circular #import chain detected: ${cycle.join(' -> ')}`,
        hint: `break the cycle by extracting the shared symbols into a third module imported by both sides of: ${cycle.join(' -> ')}`,
        detail: {
          code: 'shader-circular-import',
          cycle,
        },
      }),
    );
  }

  // Stage 0d: import-resolvability pre-check. naga_oil composes successfully
  // when an #import target is unused by the entry body (it silently drops the
  // directive), which hides AC-02 errors AI users need to see at build time.
  // Scan entry + imports for every #import <moduleId>::<symbol> directive and
  // require the <moduleId> prefix to appear in options.imports. When the
  // target module source exists but lacks a `#define_import_path <moduleId>`
  // header, surface the same shader-import-not-found code (the module cannot
  // bind under its declared id).
  const importResolveErr = checkImportsResolvable(
    entryDirectives,
    reachableImportDirectives,
    fromModuleId,
  );
  if (importResolveErr !== null) return err(importResolveErr);

  return ok({ source, compositionImports, defines, imports, specializedImports, fromModuleId });
}

/** Build consumers can still share asynchronous composition and program work. */
export async function compileShaderWithComposition(
  rawSource: string,
  options: CompileOptions,
  compose: typeof composeShader,
  compileProgram: typeof compileShaderProgram = compileShaderProgram,
): Promise<Result<CompileResult, ShaderErrorType>> {
  const prepared = prepareShaderComposition(rawSource, options);
  if (!prepared.ok) return prepared;
  const { source, compositionImports, defines, imports, specializedImports, fromModuleId } =
    prepared.value;
  // Stage 1: compose via naga_oil, then canonicalize portable WGSL. Errors from
  // the wasm boundary flow through mapWasmError as structured ShaderError data.
  let composed: string;
  try {
    composed = canonicalizePortableWgsl(await compose(source, compositionImports, defines));
  } catch (e) {
    const mapped = mapWasmError(e, { fromModuleId });
    if (mapped.code === 'shader-compile-failed' && mapped.lineNum === undefined) {
      const located = await locateSourceSyntaxError(source, specializedImports);
      if (located !== undefined) return err(located);
    }
    return err(mapped);
  }
  // Collect deps: keys of options.imports that are referenced from the entry
  // (AC-13 AI-F2 breadcrumb). naga_oil drops unused imports during composition,
  // but the TS layer reports the declared set so the Vite plugin HMR graph
  // tracks every possible edge (plan-strategy D-10 reverseDeps Map).
  const deps = Object.keys(imports);

  const compiled = await compileProgram(composed, options, () =>
    locateSourceSyntaxError(source, specializedImports),
  );
  return compiled.ok ? ok({ ...compiled.value, deps }) : compiled;
}

type ProgramOptions = Pick<
  CompileOptions,
  'computeEntry' | 'renderEntries' | 'dynamicOffsets' | 'valueMemberReads'
>;
interface NativeProgram {
  readonly source: string;
  readonly module: ValidatedModule;
}
type ProgramPreparationFailure = {
  readonly stage: 'parse' | 'program';
  readonly error: ShaderErrorType;
};

function programFailure(error: ShaderErrorType, stage: 'parse' | 'program' = 'program') {
  return err({ stage, error });
}

/** The same selected-entry and native IR admission serves build and runtime. */
function prepareNativeProgram(
  composed: string,
  options: ProgramOptions,
  native: PreparedNagaCompiler,
): Result<NativeProgram, ProgramPreparationFailure> {
  if (options.computeEntry !== undefined && options.renderEntries !== undefined) {
    return programFailure(
      compileFailed({
        message: 'A shader program cannot select compute and graphics entries together',
        hint: 'Compile one compute entry or one selected graphics interface per shader publication.',
      }),
    );
  }
  let selectedSource = composed;
  if (options.computeEntry !== undefined) {
    const projection = native.specializeComputeEntries(composed, [options.computeEntry]);
    if (!projection.ok) return programFailure(projection.error);
    const selected = projection.value[0];
    if (selected === undefined || selected.entryPoint !== options.computeEntry) {
      return programFailure(
        compileFailed({
          message: `Naga did not publish selected compute entry '${options.computeEntry}'`,
          hint: 'Select an existing WGSL compute entry point and rebuild the shader publication.',
        }),
      );
    }
    selectedSource = canonicalizePortableWgsl(selected.source);
  }
  const parsed = native.parse(selectedSource);
  if (!parsed.ok) return programFailure(parsed.error, 'parse');
  const validated = native.validate(parsed.value);
  if (!validated.ok) return programFailure(validated.error);
  if (options.renderEntries !== undefined) {
    const entries = native.validateRenderEntries(
      validated.value,
      options.renderEntries.vertex,
      options.renderEntries.fragment,
      options.renderEntries.colorFormats,
    );
    if (!entries.ok) {
      validated.value.free();
      return programFailure(entries.error);
    }
  }
  return ok({ source: selectedSource, module: validated.value });
}

function finishPreparedProgram(
  selectedSource: string,
  module: ValidatedModule,
  options: ProgramOptions,
  native: PreparedNagaCompiler,
): Result<CompileResult, ShaderErrorType> {
  // Stage 4: emit_reflection.
  const optionsJson = JSON.stringify({
    dynamicOffsets: options.dynamicOffsets ?? [],
    ...(options.valueMemberReads === undefined
      ? {}
      : { valueMemberReads: options.valueMemberReads }),
  });
  const reflectionResult = native.emitReflection(module, optionsJson);
  if (!reflectionResult.ok) {
    return err(
      compileFailed({
        message: `reflection emit failed: ${reflectionResult.error.message}`,
        hint: 'verify naga IR consistency; emit_reflection should not fail after validate succeeded',
      }),
    );
  }
  const reflectionJson = reflectionResult.value;

  // Stage 5: JSON.parse + triplet assembly.
  let reflectionParsed: ReturnType<typeof parseReflection>;
  try {
    reflectionParsed = parseReflection(reflectionJson);
  } catch (e) {
    return err(
      manifestMalformed({
        message: 'reflection JSON parse failed',
        hint: 'naga emit_reflection output is malformed; report as @forgeax/engine-shader-compiler/naga bug',
        reason: e instanceof Error ? e.message : String(e),
      }),
    );
  }
  const bindings = reflectionParsed.bindings;
  const uvSetCount = reflectionParsed.uvSetCount;

  // ManifestEntry.bindings is the BGL-array JSON (every consumer parses it as
  // `BindGroupLayoutDescriptor[]`: vite-plugin-shader's superset gate, the
  // emitted `.bindings.json` sidecar, ShaderRegistry). Since feat-20260629 m4-w2
  // naga emit_reflection wraps the array in `{ bindings, uvSetCount }`, so the
  // raw `reflectionJson` is an object, not an array. Serialize the unwrapped
  // array here; uvSetCount travels separately via CompileResult.uvSetCount, so
  // storing the wrapper string would also duplicate it (Derive violation).
  const bindingsJson = JSON.stringify(bindings);

  const hash = computeHash(selectedSource);
  const result: CompileResult = {
    wgsl: selectedSource,
    glsl: '',
    bindings,
    manifestEntry: {
      hash,
      wgsl: selectedSource,
      glsl: undefined,
      bindings: bindingsJson,
      reflection: reflectionParsed.wire,
      ...(reflectionParsed.wire.entryPoints === undefined
        ? {}
        : { entryPoints: reflectionParsed.wire.entryPoints }),
    },
    deps: [],
    uvSetCount,
    reflection: reflectionParsed.wire,
  };
  return ok(result);
}

function compilePreparedProgram(
  source: string,
  options: ProgramOptions,
  native: PreparedNagaCompiler,
  locateSyntaxError?: () => ShaderErrorType | undefined,
): Result<CompileResult, ShaderErrorType> {
  const prepared = prepareNativeProgram(source, options, native);
  if (!prepared.ok)
    return err(
      prepared.error.stage === 'parse'
        ? (locateSyntaxError?.() ?? prepared.error.error)
        : prepared.error.error,
    );
  try {
    return finishPreparedProgram(prepared.value.source, prepared.value.module, options, native);
  } finally {
    prepared.value.module.free();
  }
}

/** Validate one actual WGSL program and its selected entry/reflection contract. */
export async function compileShaderProgram(
  composed: string,
  options: ProgramOptions,
  locateSyntaxError?: () => Promise<ShaderErrorType | undefined>,
): Promise<Result<CompileResult, ShaderErrorType>> {
  const native = await prepareNagaCompiler();
  if (!native.ok) return native;
  const prepared = prepareNativeProgram(composed, options, native.value);
  if (!prepared.ok) {
    const located = prepared.error.stage === 'parse' ? await locateSyntaxError?.() : undefined;
    return err(located ?? prepared.error.error);
  }
  try {
    return finishPreparedProgram(
      prepared.value.source,
      prepared.value.module,
      options,
      native.value,
    );
  } finally {
    prepared.value.module.free();
  }
}

/** One initialized compiler; program caching remains with the program consumer. */
export interface PreparedShaderCompiler {
  compile(source: string, options?: CompileOptions): Result<CompileResult, ShaderErrorType>;
  program(source: string, options?: ProgramOptions): Result<CompileResult, ShaderErrorType>;
}

function locatePreparedSyntaxError(
  source: string,
  imports: Readonly<Record<string, string>>,
  native: PreparedNagaCompiler,
): ShaderErrorType | undefined {
  for (const candidate of [source, ...Object.values(imports)]) {
    const parsed = native.parse(stripComposerDirectives(candidate));
    if (parsed.ok) {
      parsed.value.free();
      continue;
    }
    const error = parsed.error;
    if (error.lineNum === undefined || error.linePos === undefined) continue;
    const line = candidate.split(/\r?\n/)[error.lineNum - 1] ?? '';
    const symbol = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(error.linePos - 1))?.[0];
    if (symbol !== undefined && isImportedWgslSymbol(candidate, symbol)) continue;
    return error;
  }
  return undefined;
}

/** Browser-safe initialized composition, validation and reflection using the build semantics. */
export async function prepareShaderCompiler(): Promise<
  Result<PreparedShaderCompiler, ShaderErrorType>
> {
  const native = await prepareNagaCompiler();
  if (!native.ok) return native;
  const compiler = native.value;
  // Direct and scene-index programs can share their composed WGSL between
  // Forward and Deferred. Keep just those two recent compositions and admit
  // each requested render entry against the real module.
  const recentRenderCompositions = new Map<string, string>();
  return ok({
    program: (source, options = {}) => compilePreparedProgram(source, options, compiler),
    compile: (source, options = {}) => {
      const prepared = prepareShaderComposition(source, options);
      if (!prepared.ok) return prepared;
      const input = prepared.value;
      const locate = () =>
        locatePreparedSyntaxError(input.source, input.specializedImports, compiler);
      const compositionKey =
        options.renderEntries === undefined || options.computeEntry !== undefined
          ? undefined
          : JSON.stringify([input.source, input.compositionImports, input.defines]);
      if (compositionKey !== undefined) {
        const reused = recentRenderCompositions.get(compositionKey);
        if (reused !== undefined) {
          const result = compilePreparedProgram(reused, options, compiler, locate);
          return result.ok ? ok({ ...result.value, deps: Object.keys(input.imports) }) : result;
        }
      }
      let composedProgram: ReturnType<PreparedNagaCompiler['composeProgram']>;
      try {
        composedProgram = compiler.composeProgram(
          input.source,
          input.compositionImports,
          input.defines,
          canonicalizePortableWgsl,
        );
      } catch (cause) {
        const mapped = mapWasmError(cause, { fromModuleId: input.fromModuleId });
        return err(
          mapped.code === 'shader-compile-failed' && mapped.lineNum === undefined
            ? (locate() ?? mapped)
            : mapped,
        );
      }
      const composed = composedProgram.source;
      let result: Result<CompileResult, ShaderErrorType>;
      if (options.computeEntry === undefined) {
        try {
          if (options.renderEntries !== undefined) {
            const selected = options.renderEntries;
            const admitted = compiler.validateRenderEntries(
              composedProgram.module,
              selected.vertex,
              selected.fragment,
              selected.colorFormats,
            );
            if (!admitted.ok) return admitted;
          }
          result = finishPreparedProgram(composed, composedProgram.module, options, compiler);
        } finally {
          composedProgram.module.free();
        }
      } else {
        // Compute projection changes the actual program.
        // Admit its exact final source through the existing selected-program path.
        composedProgram.module.free();
        result = compilePreparedProgram(composed, options, compiler, locate);
      }
      if (result.ok && compositionKey !== undefined) {
        recentRenderCompositions.set(compositionKey, composed);
        if (recentRenderCompositions.size > 2) {
          const oldest = recentRenderCompositions.keys().next().value;
          if (oldest !== undefined) recentRenderCompositions.delete(oldest);
        }
      }
      return result.ok ? ok({ ...result.value, deps: Object.keys(input.imports) }) : result;
    },
  });
}

// === helpers ========================================================================

function extractEntryBooleanDefines(directives: readonly string[]): Record<string, boolean> {
  const defines: Record<string, boolean> = {};
  for (const line of directives) {
    const match = /^\s*#\s*define\s+([A-Za-z_]\w*)\s*$/.exec(line);
    if (match?.[1] !== undefined) defines[match[1]] = true;
  }
  return defines;
}

function preserveEntryDefineMetadata(original: readonly string[], projected: string): string {
  const originalDefines = original.filter((line) => /^\s*#\s*define\s+\w+\b/.test(line));
  if (originalDefines.length === 0) return projected;
  const projectedDefines = new Set(
    shaderDirectiveLines(projected)
      .filter((line) => /^\s*#\s*define\s+\w+\b/.test(line))
      .map((line) => line.trim()),
  );
  const missing = originalDefines.filter((line) => !projectedDefines.has(line.trim()));
  return missing.length === 0 ? projected : `${missing.join('\n')}\n${projected}`;
}

/**
 * Find the first `#define NAME VALUE` line where VALUE is present and
 * non-empty. The naga_oil + TS-layer contract is that `#define NAME` (no
 * value) is a boolean directive; `#define NAME VALUE` is out of scope (OOS-1).
 *
 * Returns { moduleId, line } of the first offender, or null.
 */
function findNonBooleanDefine(
  modules: Readonly<Record<string, readonly string[]>>,
): { moduleId: string; line: string } | null {
  for (const [moduleId, directives] of Object.entries(modules)) {
    for (const line of directives) {
      const match = DEFINE_WITH_VALUE_RE.exec(line);
      if (match) {
        return { moduleId, line: line.trim() };
      }
    }
  }
  return null;
}

/**
 * Build a moduleId -> [importedModuleId...] adjacency map from the entry +
 * imports sources by regex-scanning `#import <path>` lines. Each import path
 * resolves to its longest `::`-segment prefix that names a known module, so
 * `#import lab::cyc_b::fb` binds to `lab::cyc_b` and `#import cyc_b::fb` to
 * `cyc_b`. Paths that name no known module add no edge; the resolvability
 * pre-check reports them.
 *
 * The entry appears under `fromModuleId`; each options.imports value is
 * scanned under its own moduleId so nested dependencies are traced.
 */
function buildImportGraph(
  entry: readonly string[],
  imports: Readonly<Record<string, readonly string[]>>,
  fromModuleId: string,
): Record<string, string[]> {
  const modules = new Set([fromModuleId, ...Object.keys(imports)]);
  const graph: Record<string, string[]> = {};
  graph[fromModuleId] = extractImports(entry, modules);
  for (const [moduleId, directives] of Object.entries(imports)) {
    graph[moduleId] = extractImports(directives, modules);
  }
  return graph;
}

function extractImports(directives: readonly string[], modules: ReadonlySet<string>): string[] {
  const deps: string[] = [];
  for (const line of directives) {
    const full = IMPORT_DIRECTIVE_RE.exec(line)?.[1];
    if (full === undefined) continue;
    const segments = full.split('::').filter((segment) => segment.length > 0);
    const dep = longestKnownModulePrefix(segments, modules);
    if (dep !== undefined) deps.push(dep);
  }
  return deps;
}

/**
 * naga_oil import paths are `::` segmented: an import binds to the longest
 * segment prefix that names a known module path.
 */
function longestKnownModulePrefix(
  segments: readonly string[],
  known: ReadonlySet<string>,
): string | undefined {
  for (let length = segments.length; length > 0; length--) {
    const candidate = segments.slice(0, length).join('::');
    if (known.has(candidate)) return candidate;
  }
  return undefined;
}

/**
 * TS-layer import resolvability pre-check (AC-02).
 *
 * naga_oil's #import dispatch is lazy: unused directives do not error, so an
 * entry with `#import forgeax_missing::mod` + empty `options.imports` still
 * composes successfully. AI users consuming err.code expect the structured
 * `shader-import-not-found` signal in this case — so we scan the entry + every
 * companion module for `#import` directives and require:
 *
 *   (a) the leading moduleId prefix to appear as an `options.imports` key OR
 *       as the tail of an existing `#define_import_path` header in some
 *       companion module source (AC-02 two-step resolution)
 *   (b) each options.imports value declares `#define_import_path <moduleId>`
 *       at or near the top (otherwise naga_oil cannot bind it and the same
 *       error code applies)
 *
 * `entry` is already define-specialized by the caller, so an `#import` inside
 * an inactive conditional branch is no longer present here.
 *
 * Returns the first unresolved import as a ShaderError, or null when every
 * #import chain resolves.
 */
function checkImportsResolvable(
  entry: readonly string[],
  imports: Readonly<Record<string, readonly string[]>>,
  fromModuleId: string,
): ShaderError | null {
  // (b) every options.imports entry must declare its moduleId via
  //     #define_import_path; naga_oil throws on add otherwise. The same scan
  //     collects every path some companion module declares for (a).
  const declaredPaths = new Set<string>();
  for (const [moduleId, directives] of Object.entries(imports)) {
    declaredPaths.add(moduleId);
    let hasHeader = false;
    for (const line of directives) {
      const declared = DEFINE_IMPORT_PATH_RE.exec(line)?.[1];
      if (declared === undefined) continue;
      declaredPaths.add(declared);
      if (declared === moduleId) hasHeader = true;
    }
    if (!hasHeader) {
      return makeImportNotFound({
        importPath: moduleId,
        fromModuleId,
        message: `module '${moduleId}' is registered in options.imports but its source does not declare '#define_import_path ${moduleId}' at the top`,
      });
    }
  }

  // (a) walk every #import directive in entry + imports and verify the
  //     leading module segment resolves against declaredPaths.
  const sources: [callerId: string, directives: readonly string[]][] = [
    [fromModuleId, entry],
    ...Object.entries(imports),
  ];
  for (const [callerId, directives] of sources) {
    for (const line of directives) {
      const full = IMPORT_DIRECTIVE_RE.exec(line)?.[1];
      if (full === undefined) continue;
      const prefix = MODULE_ID_PREFIX_RE.exec(full)?.[1] ?? full;
      if (longestKnownModulePrefix(prefix.split('::'), declaredPaths) === undefined) {
        return makeImportNotFound({
          importPath: prefix,
          fromModuleId: callerId,
          message: `#import '${prefix}' cannot be resolved from module '${callerId}': no matching '#define_import_path' found across options.imports`,
        });
      }
    }
  }
  return null;
}

function makeImportNotFound(args: {
  importPath: string;
  fromModuleId: string;
  message: string;
  offset?: number;
}): ShaderError {
  return new ShaderError({
    code: 'shader-import-not-found',
    expected: `options.imports contains a module that declares #define_import_path ${args.importPath.split('::')[0] ?? args.importPath}`,
    message: args.message,
    hint: `check options.imports; ensure '${args.importPath}' is provided and its source declares #define_import_path at the top`,
    detail: {
      code: 'shader-import-not-found',
      importPath: args.importPath,
      fromModuleId: args.fromModuleId,
      ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
    },
  });
}

export function mapWasmError(
  e: unknown,
  ctx: { readonly fromModuleId: string; readonly offset?: number },
): ShaderError {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.startsWith('shader-import-not-found:')) {
    const rest = msg.slice('shader-import-not-found:'.length).trim();
    const importPath = /'([^']+)'/.exec(rest)?.[1] ?? rest;
    return makeImportNotFound({
      importPath,
      fromModuleId: ctx.fromModuleId,
      message: `#import '${importPath}' not found from module '${ctx.fromModuleId}'`,
      ...(ctx.offset === undefined ? {} : { offset: ctx.offset }),
    });
  }
  if (msg.startsWith('shader-compile-failed:')) {
    return new ShaderError({
      code: 'shader-compile-failed',
      message: msg.slice('shader-compile-failed:'.length).trim(),
      expected: 'WGSL source parses + validates against naga IR after naga_oil composition',
      hint: 'check WGSL syntax, #define values are boolean (not numeric), and each companion module declares #define_import_path',
    });
  }
  return new ShaderError({
    code: 'shader-compile-failed',
    message: msg,
    expected: 'naga_oil composition returns a composed WGSL string',
    hint: 'ensure bash packages/render-wasm/build.sh produced a fresh .wasm; rerun compileShader',
  });
}

// === helper: content-addressable hash ==============================================

/** Stable legacy manifest identity; this 32-bit hash is not an integrity proof. */
function computeHash(source: string): string {
  const hash = fnv1aUtf16(source);
  return (hash >>> 0).toString(16).padStart(8, '0');
}
