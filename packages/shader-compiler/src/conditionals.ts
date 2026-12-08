import { type ShaderDefineConflictDetail, stripWgslComments } from '@forgeax/engine-types';

/**
 * Project the boolean conditional surface that naga_oil resolves too late for
 * imported modules. Known `#ifdef`/`#ifndef` branches and the engine's simple
 * `#if NAME == true|false` expressions are folded; unknown `#if` expressions
 * remain intact for naga_oil. Explicit author axes or `all` also remove active
 * boolean directives. The stack tracks every conditional kind so a
 * nested numeric `#if` cannot steal an outer `#ifdef`'s `#else`.
 */

/** Return real directive lines without allocating the rest of the WGSL body. */
export function shaderDirectiveLines(source: string): string[] {
  if (!source.includes('#')) return [];
  // Only block comments and a bare carriage return can move a directive past
  // a comment on the same LF-delimited line.
  const uncommented =
    source.includes('/*') || source.includes('\r') ? stripWgslComments(source) : source;
  return Array.from(uncommented.matchAll(/(?:^|\n)([^\S\n]*#[^\n]*)/g), (match) => {
    const raw = match[1] ?? '';
    const line = raw.includes('//') ? stripWgslComments(raw) : raw;
    // Match split(/\r?\n/): remove CR only before an actual LF.
    return line.endsWith('\r') && uncommented[match.index + match[0].length] === '\n'
      ? line.slice(0, -1)
      : line;
  });
}

interface ConditionalFrame {
  disabled: boolean;
  seenElse: boolean;
  removed: boolean;
  opaque: boolean;
}

type FlattenedAxes = readonly string[] | 'all';

interface ConditionalProjection {
  readonly defines: Readonly<Record<string, boolean>>;
  readonly flattenTrueAxes: FlattenedAxes;
  readonly onlyDefined: boolean;
  readonly stack: ConditionalFrame[];
  readonly output: string[];
}

function isFlattenedAxis(axis: string, axes: FlattenedAxes): boolean {
  return axes === 'all' || axes.includes(axis);
}

function hasDisabledParent(stack: readonly ConditionalFrame[]): boolean {
  return stack[stack.length - 1]?.disabled === true;
}

function knownIfCondition(
  line: string,
  defines: Readonly<Record<string, boolean>>,
  flattenTrueAxes: FlattenedAxes,
): { readonly name: string; readonly enabled: boolean } | undefined {
  const match = /^\s*#if\s+(!?)(\w+)(?:\s*==\s*(true|false))?\s*$/.exec(line);
  if (match === null || (match[1] === '!' && match[3] !== undefined)) return undefined;
  const name = match[2] ?? '';
  const actual = defines[name];
  // Bare/negated boolean axes belong to complete specialization or explicitly
  // flattened author axes. Other expressions remain naga_oil's responsibility.
  if (match[3] === undefined && !isFlattenedAxis(name, flattenTrueAxes)) return undefined;
  if (actual === undefined && flattenTrueAxes !== 'all' && !isFlattenedAxis(name, flattenTrueAxes))
    return undefined;
  const expected = match[3] === undefined ? match[1] !== '!' : match[3] === 'true';
  return { name, enabled: (actual ?? false) === expected };
}

function openKnownConditional(
  line: string,
  directiveLine: string,
  state: ConditionalProjection,
): boolean {
  const ifdefMatch = /^\s*#ifdef\s+(\w+)/.exec(directiveLine);
  const ifndefMatch = /^\s*#ifndef\s+(\w+)/.exec(directiveLine);
  const ifdefName = ifdefMatch?.[1] ?? ifndefMatch?.[1];
  if (state.onlyDefined && ifdefName !== undefined && !Object.hasOwn(state.defines, ifdefName)) {
    return false;
  }
  const condition = knownIfCondition(directiveLine, state.defines, state.flattenTrueAxes);
  if (ifdefName === undefined && condition === undefined) return false;
  const name = ifdefName ?? condition?.name;
  const enabled =
    condition?.enabled ??
    (name === undefined
      ? false
      : ifdefMatch !== null
        ? (state.defines[name] ?? false)
        : !(state.defines[name] ?? false));
  const disabled = hasDisabledParent(state.stack) || !enabled;
  const removed = disabled || (name !== undefined && isFlattenedAxis(name, state.flattenTrueAxes));
  state.stack.push({ disabled, seenElse: false, removed, opaque: false });
  if (!removed) state.output.push(line);
  return true;
}

function openOpaqueConditional(line: string, state: ConditionalProjection): void {
  const disabled = hasDisabledParent(state.stack);
  state.stack.push({ disabled, seenElse: false, removed: disabled, opaque: true });
  if (!disabled) state.output.push(line);
}

function processElse(line: string, state: ConditionalProjection): void {
  const top = state.stack[state.stack.length - 1];
  if (top === undefined) {
    state.output.push(line);
    return;
  }
  if (top.seenElse) return;
  top.seenElse = true;
  if (top.opaque) {
    if (!top.removed && !hasDisabledParent(state.stack)) state.output.push(line);
    return;
  }
  if (!state.stack[state.stack.length - 2]?.disabled) top.disabled = !top.disabled;
  // A removed known branch has no matching directive in the projected source;
  // its else-body is now the active body and must flow through.
  if (!top.removed) state.output.push(line);
}

function processEndif(line: string, state: ConditionalProjection): void {
  const top = state.stack.pop();
  if (top === undefined || !top.removed) state.output.push(line);
}

function preserveOrdinaryLine(
  line: string,
  directiveLine: string,
  state: ConditionalProjection,
): void {
  if (hasDisabledParent(state.stack)) {
    // Naga Oil extracts entry #define metadata without evaluating the enclosing
    // conditional scope. Preserve it so projected source keeps the effective map.
    if (/^\s*#\s*define\s+\w+\b/.test(directiveLine)) state.output.push(line);
    return;
  }
  state.output.push(line);
}

function projectConditionalLine(
  line: string,
  directiveLine: string,
  state: ConditionalProjection,
): void {
  // Ordinary WGSL dominates a module. Only directive lines enter the
  // conditional grammar; an inactive parent's body still disappears exactly.
  if (!/^\s*#/.test(directiveLine)) {
    if (!hasDisabledParent(state.stack)) state.output.push(line);
    return;
  }
  if (openKnownConditional(line, directiveLine, state)) return;
  if (/^\s*#if(?:n?def)?\s+/.test(directiveLine)) {
    openOpaqueConditional(line, state);
    return;
  }
  if (/^\s*#else\b/.test(directiveLine)) {
    processElse(line, state);
    return;
  }
  if (/^\s*#endif\b/.test(directiveLine)) {
    processEndif(line, state);
    return;
  }
  preserveOrdinaryLine(line, directiveLine, state);
}

export function projectShaderConditionals(
  source: string,
  defines: Readonly<Record<string, boolean>> = {},
  flattenTrueAxes: FlattenedAxes = [],
  onlyDefined = false,
): string {
  if (flattenTrueAxes !== 'all' && Object.keys(defines).length === 0) return source;
  // Import-path / define-only helpers have no conditional state to interpret.
  // Preserve the established line-ending normalization on this active route.
  if (!/^[^\S\r\n]*#(?:if(?:n?def)?|else|endif)\b/m.test(source))
    return source.replace(/\r\n/g, '\n');
  const state: ConditionalProjection = {
    defines,
    flattenTrueAxes,
    onlyDefined,
    stack: [],
    output: [],
  };
  const lines = source.split(/\r?\n/);
  const uncommented = stripWgslComments(source);
  const directiveLines = uncommented === source ? lines : uncommented.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    projectConditionalLine(line, directiveLines[index] ?? line, state);
  }
  return state.output.join('\n');
}

const DEFINE_RE = /^\s*#\s*define\s+(\w+)/;

export function scanDefineConflicts(
  modules: Readonly<Record<string, readonly string[]>>,
): ShaderDefineConflictDetail[] {
  // Per-define aggregate: set of moduleIds that declared it.
  const perDefine = new Map<string, Set<string>>();

  for (const [moduleId, directives] of Object.entries(modules)) {
    for (const line of directives) {
      const match = DEFINE_RE.exec(line);
      if (!match) continue;
      const name = match[1];
      if (name === undefined) continue;
      let sites = perDefine.get(name);
      if (!sites) {
        sites = new Set<string>();
        perDefine.set(name, sites);
      }
      sites.add(moduleId);
    }
  }

  const conflicts: ShaderDefineConflictDetail[] = [];
  for (const [defineName, sites] of perDefine) {
    if (sites.size < 2) continue;
    conflicts.push({
      code: 'shader-define-conflict',
      defineName,
      sites: [...sites].map((moduleId) => ({ moduleId })),
    });
  }
  return conflicts;
}
