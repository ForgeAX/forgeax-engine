// Shared pure string helpers for standalone pure-ESM WGSL slices.
// Holds ZERO static `.wgsl` imports so importing one slice never pulls unrelated shaders.

export type WgslDefines = ReadonlySet<string> | Readonly<Record<string, boolean>>;

export interface ComposeWgslOptions {
  /** Compile-time boolean defines (`#ifdef`, `#ifndef`, `#if`, `#elif`, `#else`, `#endif`). */
  readonly defines?: WgslDefines | undefined;
  /** Optional typed WGSL `const` declarations prepended after any leading `enable` directives. */
  readonly constants?: Readonly<Record<string, string | number>> | undefined;
  /**
   * Optional syntax-level WGSL preprocessor macro bindings for positions where WGSL `const` is not
   * valid (e.g., `@binding(SLOT)`, uniform identifiers, or entry-point names). Replaces exact
   * whole-word macro identifiers only.
   */
  readonly macros?: Readonly<Record<string, string | number>> | undefined;
}

export function withoutImportPath(module: string): string {
  return module.replace(/^#define_import_path[^\n]*\n/, '');
}

/** Pure helper to concatenate WGSL segments so bundlers can tree-shake unused exports. */
export function joinWgsl(...parts: readonly string[]): string {
  return parts.join('\n');
}

export function shaderSection(source: string, first: string, next: string): string {
  const start = source.indexOf(first);
  const end = source.indexOf(next, start + first.length);
  if (start < 0 || end < 0) throw new Error(`Missing shared lighting shader section ${first}`);
  return source.slice(start, end);
}

function isDefineEnabled(defines: WgslDefines, key: string): boolean {
  return defines instanceof Set
    ? defines.has(key)
    : (defines as Readonly<Record<string, boolean>>)[key] === true;
}

function evalDirectiveExpr(expr: string, defines: WgslDefines): boolean {
  const trimmed = expr.trim();
  const eq = /^([A-Za-z_][A-Za-z0-9_]*)\s*(==|!=)\s*(true|false|1|0)$/.exec(trimmed);
  if (eq !== null) {
    const same = isDefineEnabled(defines, eq[1] ?? '') === (eq[3] === 'true' || eq[3] === '1');
    return eq[2] === '==' ? same : !same;
  }
  return trimmed.startsWith('!')
    ? !isDefineEnabled(defines, trimmed.slice(1).trim())
    : isDefineEnabled(defines, trimmed);
}

interface DirectiveFrame {
  parentActive: boolean;
  branchTaken: boolean;
  active: boolean;
}

function stepDirective(
  text: string,
  stack: DirectiveFrame[],
  parentActive: boolean,
  defines: WgslDefines,
): void {
  const [directive, ...rest] = text.split(/\s+/);
  const expr = rest.join(' ');
  if (directive === '#ifdef' || directive === '#ifndef' || directive === '#if') {
    const cond =
      directive === '#ifdef'
        ? isDefineEnabled(defines, rest[0] ?? '')
        : directive === '#ifndef'
          ? !isDefineEnabled(defines, rest[0] ?? '')
          : evalDirectiveExpr(expr, defines);
    const active = parentActive && cond;
    stack.push({ parentActive, branchTaken: active, active });
    return;
  }
  const top = stack[stack.length - 1];
  if (directive === '#elif' && top !== undefined) {
    const active = top.parentActive && !top.branchTaken && evalDirectiveExpr(expr, defines);
    top.active = active;
    if (active) top.branchTaken = true;
    return;
  }
  if (directive === '#else' && top !== undefined) {
    top.active = top.parentActive && !top.branchTaken;
    top.branchTaken = true;
    return;
  }
  if (directive === '#endif') stack.pop();
}

/**
 * Resolves `#ifdef` / `#ifndef` / `#if` / `#elif` / `#else` / `#endif` against `defines` and
 * drops every other directive line (`#define_import_path`, `#import`, `#pragma`), so an
 * import-composed module can be embedded in a self-contained WGSL program.
 */
export function stripShaderDirectives(source: string, defines: WgslDefines): string {
  const out: string[] = [];
  const stack: DirectiveFrame[] = [];
  for (const line of source.split('\n')) {
    const text = line.trimStart();
    const parentActive = stack.length === 0 ? true : (stack[stack.length - 1]?.active ?? true);
    if (!text.startsWith('#')) {
      if (parentActive) out.push(line);
      continue;
    }
    stepDirective(text, stack, parentActive, defines);
  }
  return out.join('\n');
}

export function preprocessWgslDefines(source: string, defines: WgslDefines): string {
  return stripShaderDirectives(source, defines);
}

function expandWgslMacros(
  source: string,
  macros: Readonly<Record<string, string | number>> | undefined,
): string {
  if (macros === undefined) return source;
  const entries = Object.entries(macros);
  if (entries.length === 0) return source;
  let out = source;
  for (const [name, value] of entries) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, 'g'), String(value));
  }
  return out;
}

function prependWgslConstants(
  source: string,
  constants: Readonly<Record<string, string | number>> | undefined,
): string {
  if (constants === undefined) return source;
  const entries = Object.entries(constants);
  if (entries.length === 0) return source;
  const constBlock = entries.map(([name, value]) => `const ${name} = ${value};`).join('\n');
  const lines = source.split('\n');
  const enables: string[] = [];
  const body: string[] = [];
  for (const line of lines) {
    if (/^\s*enable\s+/.test(line)) enables.push(line);
    else body.push(line);
  }
  return enables.length > 0
    ? `${enables.join('\n')}\n${constBlock}\n${body.join('\n')}`
    : `${constBlock}\n${body.join('\n')}`;
}

const EMPTY_DEFINES: ReadonlySet<string> = new Set();

/** Preprocesses a WGSL module using native `#ifdef` defines, `const` declarations, and semantic macros. */
export function preprocessWgsl(source: string, options?: ComposeWgslOptions): string {
  const afterDefines =
    options?.defines !== undefined
      ? stripShaderDirectives(source, options.defines)
      : source.includes('#')
        ? stripShaderDirectives(source, EMPTY_DEFINES)
        : source;
  const afterMacros = expandWgslMacros(afterDefines, options?.macros);
  return prependWgslConstants(afterMacros, options?.constants);
}

/**
 * Composes top-level WGSL modules via order-independent concatenation and applies `#ifdef`
 * conditional preprocessing, typed `const` declarations, and optional semantic macro expansion.
 */
export function composeWgslModules(
  modules: readonly (string | false | null | undefined)[],
  options?: ComposeWgslOptions,
): string {
  const joined = modules
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n\n');
  return options === undefined ? joined : preprocessWgsl(joined, options);
}
