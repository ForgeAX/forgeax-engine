/* tslint:disable */
/* eslint-disable */

/**
 * Handle for the `parse` output. JS holds an opaque struct it cannot inspect; the
 * only legal next move is to feed it into `validate` (plan-strategy §S-1 opaque handle).
 */
export class ParsedModule {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
}

/**
 * Handle for the `validate` output. Carries both Module and ModuleInfo; passed into
 * `emit_reflection`.
 */
export class ValidatedModule {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
}

/**
 * Compose a WGSL shader via naga_oil and serialise the composed naga module
 * back to WGSL text (plan-strategy D-01 Rust-side composer).
 */
export function compose_shader(entry_source: string, imports_json: string, defines_json: string, normalize?: Function | null): string;

/**
 * `ValidatedModule` + options JSON -> `BindGroupLayoutDescriptor[]` JSON string.
 *
 * `options_json` shape: `{ "dynamicOffsets": [{ "group": u32, "binding": u32 }, ...] }`.
 * The naga IR does not express the dynamic-offset dimension (see research Finding 2
 * footnote), so it is injected via JS-side options.
 */
export function emit_reflection(validated: ValidatedModule, options_json: string): string;

/**
 * WGSL source -> `naga::Module`. On failure throws a `JsError` whose payload carries
 * `message` / `line_num` / `line_pos`.
 */
export function parse(source: string): ParsedModule;

/**
 * Produce portable WGSL for each selected compute entry; never driver binaries.
 */
export function specialize_compute_entries(source: string, entries_json: string): string;

export function start(): void;

/**
 * A WebGL program's two stages -> one validated WGSL module, as JSON.
 *
 * The stages are linked as a WebGL program links them: uniforms are shared by
 * name in one block, and the fragment stage reads the vertex stage's outputs
 * by name. Failures throw as `translate_glsl_stage` does; a parse position
 * refers to the stage that failed.
 */
export function translate_glsl_program(vertex: string, fragment: string, options_json: string): string;

/**
 * One GLSL stage -> validated WGSL and its interface, as JSON.
 *
 * Vulkan GLSL must declare explicit locations and bindings. With `webgl` the
 * frontend resolves a WebGL program's loose interface itself: bare uniforms,
 * combined samplers, unlocated varyings and `gl_FragColor`. A parse failure
 * throws the `parse` payload shape for the first diagnostic with every
 * diagnostic in `summary`; a validation failure throws the validator's prose.
 */
export function translate_glsl_stage(source: string, options_json: string): string;

/**
 * `naga::Module` -> `ModuleInfo`. On failure throws a `JsError` whose message is the
 * validator's prose diagnostic (no source position is attached).
 */
export function validate(parsed: ParsedModule): ValidatedModule;

/**
 * Validate the selected graphics stages, rather than merely the whole module.
 */
export function validate_render_entries(validated: ValidatedModule, vertex: string, fragment?: string | null, color_formats?: string | null): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_parsedmodule_free: (a: number, b: number) => void;
    readonly __wbg_validatedmodule_free: (a: number, b: number) => void;
    readonly compose_shader: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly emit_reflection: (a: number, b: number, c: number) => [number, number, number, number];
    readonly parse: (a: number, b: number) => [number, number, number];
    readonly specialize_compute_entries: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly start: () => void;
    readonly translate_glsl_program: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly translate_glsl_stage: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly validate: (a: number) => [number, number, number];
    readonly validate_render_entries: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
