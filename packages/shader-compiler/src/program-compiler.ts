import { createHash } from 'node:crypto';
import { serialize } from 'node:v8';
import { threadId } from 'node:worker_threads';
import { composeShader } from '@forgeax/engine-naga';
import { ok } from '@forgeax/engine-types';
import {
  type CompileOptions,
  type CompileResult,
  type compileShader,
  compileShaderProgram,
  compileShaderWithComposition,
} from './compile.js';
import { freezeCompilerValue } from './frozen.js';
import { canonicalizePortableWgsl } from './wgsl-compat.js';

let nextCompilerInstance = 0;

function createLengthHasher() {
  const hash = createHash('sha256');
  let bytes = 0;
  return {
    append(text: string): void {
      const length = Buffer.byteLength(text);
      bytes += length;
      hash.update(`${length}:`).update(text);
    },
    appendBuffer(buf: Uint8Array): void {
      bytes += buf.byteLength;
      hash.update(`${buf.byteLength}:`).update(buf);
    },
    appendImports(imports: Readonly<Record<string, string>>): void {
      const entries = Object.entries(imports);
      this.append(String(entries.length));
      for (const [name, text] of entries) {
        this.append(name);
        this.append(text);
      }
    },
    digest: () => hash.digest('hex'),
    bytes: () => bytes,
  };
}

const METADATA_BYTES_CACHE = new WeakMap<CompileResult, number>();

function resultMetadataBytes(value: CompileResult): number {
  const cached = METADATA_BYTES_CACHE.get(value);
  if (cached !== undefined) return cached;
  const bytes = Buffer.byteLength(
    JSON.stringify({
      ...value,
      wgsl: '',
      manifestEntry: { ...value.manifestEntry, wgsl: '' },
    }),
  );
  METADATA_BYTES_CACHE.set(value, bytes);
  return bytes;
}

function invocationIdentity(
  source: string,
  options: CompileOptions,
): { key: string; bytes: number; options: CompileOptions } | undefined {
  try {
    const captured = freezeCompilerValue(options);
    if (!captured) return undefined;
    const hasher = createLengthHasher();
    hasher.append(source);
    hasher.appendBuffer(serialize({ ...captured, imports: undefined }));
    hasher.appendImports(captured.imports ?? {});
    return { key: `request:${hasher.digest()}`, bytes: hasher.bytes(), options: captured };
  } catch {
    return undefined;
  }
}

type CachedProgram =
  | {
      readonly kind: 'composition';
      readonly value: Promise<string>;
      readonly bytes: number;
      readonly wgsl?: string;
      readonly wgslBytes?: number;
    }
  | {
      readonly kind: 'result';
      readonly value: ReturnType<typeof compileShaderProgram>;
      readonly bytes: number;
      readonly wgsl: string;
      readonly wgslBytes: number;
    };

const IMPORT_DEFINE_PRESENCE = new Map<string, Map<string, boolean>>();
const MAX_IMPORT_DEFINE_PRESENCE_SOURCES = 256;

function importTextContains(text: string, name: string): boolean {
  let table = IMPORT_DEFINE_PRESENCE.get(text);
  if (table === undefined) {
    if (IMPORT_DEFINE_PRESENCE.size >= MAX_IMPORT_DEFINE_PRESENCE_SOURCES) {
      const oldest = IMPORT_DEFINE_PRESENCE.keys().next().value;
      if (oldest !== undefined) IMPORT_DEFINE_PRESENCE.delete(oldest);
    }
    table = new Map();
    IMPORT_DEFINE_PRESENCE.set(text, table);
  }
  let present = table.get(name);
  if (present === undefined) {
    present = text.includes(name);
    table.set(name, present);
  }
  return present;
}

// Keep the source closure's selectors and the compiler-owned color projection.
// Malformed unused selectors still reach the real compiler's rejection path.
function referencedDefines(
  source: string,
  imports: Readonly<Record<string, string>>,
  defines: Readonly<Record<string, boolean>>,
): Record<string, boolean> {
  const importTexts = Object.values(imports);
  return Object.fromEntries(
    Object.entries(defines).filter(
      ([name, value]) =>
        typeof value !== 'boolean' ||
        name === 'VERTEX_COLOR_AVAILABLE' ||
        source.includes(name) ||
        importTexts.some((text) => importTextContains(text, name)),
    ),
  );
}

// WGSL strings are immutable; copy only the independently mutable facts.
function copyResult(result: CompileResult): CompileResult {
  const copy = structuredClone({
    ...result,
    wgsl: '',
    manifestEntry: { ...result.manifestEntry, wgsl: '' },
  });
  return {
    ...copy,
    wgsl: result.wgsl,
    manifestEntry: { ...copy.manifestEntry, wgsl: result.manifestEntry.wgsl },
  };
}

// A cached result is keyed by its inputs and never changes: keep one frozen copy
// and hand it to every hit. Results that cannot be frozen are copied per hit.
function freezeResult(result: CompileResult): CompileResult {
  return freezeCompilerValue(result) ?? copyResult(result);
}

function shareResult(result: CompileResult): CompileResult {
  return Object.isFrozen(result) ? result : copyResult(result);
}

/** Scoped reuse, accounting for each immutable WGSL body only once. */
export function createShaderProgramCompiler(): typeof compileShader {
  const instance = ++nextCompilerInstance;
  const statistics = process.env.FORGEAX_SHADER_CACHE_STATS === '1';
  const counters = {
    requests: 0,
    completed: 0,
    admissionHits: 0,
    admissions: 0,
    compositions: 0,
    validations: 0,
  };
  type Stage = CachedProgram['kind'];
  const MiB = 1024 * 1024;
  const budgets: Record<Stage, number> = { composition: 32 * MiB, result: 64 * MiB };
  const retainedBytes: Record<Stage, number> = { composition: 0, result: 0 };
  const programs = new Map<string, CachedProgram>();
  let admittedBy = compileShaderWithComposition;
  const bodies = new Map<string, { counts: Record<Stage, number>; bytes: number }>();
  const report = (): void => {
    counters.completed++;
    if (statistics && counters.completed % 256 === 0)
      console.error(
        '[forgeax.shader-reuse]',
        JSON.stringify({
          pid: process.pid,
          threadId,
          instance,
          ...counters,
          retainedPayloadBytes: retainedBytes,
        }),
      );
  };
  const touch = (key: string, entry: CachedProgram): void => {
    programs.delete(key);
    programs.set(key, entry);
  };
  const remove = (key: string): void => {
    const entry = programs.get(key);
    if (entry === undefined) return;
    programs.delete(key);
    retainedBytes[entry.kind] -= entry.bytes;
    if (entry.wgsl === undefined) return;
    const body = bodies.get(entry.wgsl);
    if (body === undefined) return;
    if (--body.counts[entry.kind] === 0) retainedBytes[entry.kind] -= body.bytes;
    if (body.counts.composition === 0 && body.counts.result === 0) bodies.delete(entry.wgsl);
  };
  const retain = (key: string, entry: CachedProgram) => {
    // Result selections can share one program body. Count their metadata and
    // each distinct WGSL body, rather than charging the body for every result.
    remove(key);
    // A single oversized source/result is never retained, even when a stage
    // has more aggregate room. Both stages keep independent bounded recency.
    if (entry.bytes + (entry.wgslBytes ?? 0) > 16 * MiB) return;
    programs.set(key, entry);
    retainedBytes[entry.kind] += entry.bytes;
    if (entry.wgsl !== undefined) {
      const body = bodies.get(entry.wgsl);
      if (body === undefined) {
        const bytes = entry.wgslBytes ?? 0;
        bodies.set(entry.wgsl, { counts: { composition: 0, result: 0, [entry.kind]: 1 }, bytes });
        retainedBytes[entry.kind] += bytes;
      } else {
        if (body.counts[entry.kind]++ === 0) retainedBytes[entry.kind] += body.bytes;
      }
    }
    while (retainedBytes[entry.kind] > budgets[entry.kind]) {
      let oldest: string | undefined;
      for (const [key, candidate] of programs) {
        if (candidate.kind === entry.kind) {
          oldest = key;
          break;
        }
      }
      if (oldest === undefined) break;
      remove(oldest);
    }
  };
  const compose: typeof composeShader = async (source, imports = {}, defines = {}) => {
    // Preserve the Wasm boundary's boolean check for untyped JavaScript callers.
    if (Object.values(defines).some((value) => typeof value !== 'boolean'))
      return composeShader(source, imports, defines, canonicalizePortableWgsl);
    // Absent names cannot affect composition. Literal matching conservatively keeps
    // names occurring in comments or longer identifiers; prepared branches stay in the key.
    const relevantDefines = referencedDefines(source, imports, defines);
    const hasher = createLengthHasher();
    hasher.append(source);
    hasher.appendImports(imports);
    hasher.append(JSON.stringify(relevantDefines));
    const key = `composition:${hasher.digest()}`;
    const inputBytes = hasher.bytes();
    const previous = programs.get(key);
    if (previous?.kind === 'composition') {
      touch(key, previous);
      return previous.value;
    }
    // Admit the in-flight work before awaiting it. Pending source bytes share
    // the existing entry/payload budget; success accounts for the resulting WGSL.
    counters.compositions++;
    const entry: CachedProgram = {
      kind: 'composition',
      value: composeShader(source, imports, defines, canonicalizePortableWgsl),
      bytes: inputBytes,
    };
    retain(key, entry);
    try {
      const wgsl = await entry.value;
      // An evicted pending input must not re-enter the cache on completion.
      if (programs.get(key) === entry)
        retain(key, { ...entry, bytes: 0, wgsl, wgslBytes: Buffer.byteLength(wgsl) });
      return wgsl;
    } catch (error) {
      if (programs.get(key) === entry) remove(key);
      throw error;
    }
  };
  const compileProgram: typeof compileShaderProgram = async (wgsl, options, locateSyntaxError) => {
    const selection = {
      ...(options.computeEntry === undefined ? {} : { computeEntry: options.computeEntry }),
      ...(options.renderEntries === undefined ? {} : { renderEntries: options.renderEntries }),
      dynamicOffsets: options.dynamicOffsets ?? [],
      ...(options.valueMemberReads === undefined
        ? {}
        : { valueMemberReads: options.valueMemberReads }),
    };
    const key = `result:${createHash('sha256')
      .update(`${Buffer.byteLength(wgsl)}:`)
      .update(wgsl)
      .update(JSON.stringify(selection))
      .digest('hex')}`;
    const previous = programs.get(key);
    if (previous?.kind === 'result') {
      touch(key, previous);
      const shared = await previous.value;
      if (shared.ok) return ok(shareResult(shared.value));
      // Failed validation can carry the first caller's source location. Each
      // source retains its own diagnostic path; only successful results share.
      counters.validations++;
      return compileShaderProgram(wgsl, selection, locateSyntaxError);
    }
    // Entry, attachment format and dynamic-offset changes still validate fresh IR.
    counters.validations++;
    const entry: CachedProgram = {
      kind: 'result',
      value: compileShaderProgram(wgsl, selection, locateSyntaxError).then((compiled) =>
        compiled.ok ? ok(freezeResult(compiled.value)) : compiled,
      ),
      bytes: Buffer.byteLength(JSON.stringify(selection)),
      wgsl,
      wgslBytes: Buffer.byteLength(wgsl),
    };
    retain(key, entry);
    try {
      const compiled = await entry.value;
      if (!compiled.ok) {
        if (programs.get(key) === entry) remove(key);
        return compiled;
      }
      const value = compiled.value;
      if (programs.get(key) === entry)
        retain(key, {
          ...entry,
          bytes: resultMetadataBytes(value),
          wgsl: value.wgsl,
          wgslBytes: Buffer.byteLength(value.wgsl),
        });
      return ok(shareResult(value));
    } catch (error) {
      if (programs.get(key) === entry) remove(key);
      throw error;
    }
  };
  return async (source, options = {}) => {
    counters.requests++;
    const pipeline = compileShaderWithComposition;
    if (admittedBy !== pipeline) {
      for (const key of programs.keys()) if (key.startsWith('request:')) remove(key);
      admittedBy = pipeline;
    }
    const identity = invocationIdentity(source, options);
    const previous = identity === undefined ? undefined : programs.get(identity.key);
    if (identity !== undefined && previous?.kind === 'result') {
      touch(identity.key, previous);
      const cached = await previous.value;
      if (cached.ok) {
        counters.admissionHits++;
        report();
        return ok(shareResult(cached.value));
      }
    }
    let reusable = true;
    counters.admissions++;
    const result = await pipeline(
      source,
      identity?.options ?? options,
      async (...args) => {
        const wgsl = await compose(...args);
        if (Buffer.byteLength(wgsl) > 16 * MiB) reusable = false;
        return wgsl;
      },
      compileProgram,
    );
    // Only completed successful admissions are reused. Mutated inputs, failures
    // and source-location-bearing diagnostics never enter this projection.
    if (
      result.ok &&
      reusable &&
      identity !== undefined &&
      identity.bytes <= 16 * MiB &&
      admittedBy === pipeline
    ) {
      const value = freezeResult(result.value);
      retain(identity.key, {
        kind: 'result',
        value: Promise.resolve(ok(value)),
        bytes: resultMetadataBytes(value),
        wgsl: value.wgsl,
        wgslBytes: Buffer.byteLength(value.wgsl),
      });
    }
    report();
    return result;
  };
}
