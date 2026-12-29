/** Pure helper to strip `#define_import_path` headers without blocking tree-shaking. */
export function withoutImportPath(module: string): string {
  return module.replace(/^#define_import_path[^\n]*\n/, '');
}

/** Pure helper to concatenate WGSL segments so Rollup/Rolldown/esbuild can tree-shake unused exports. */
export function joinWgsl(...parts: readonly string[]): string {
  return parts.join('\n');
}

/** Pure helper to extract a named section between two marker strings. */
export function shaderSection(source: string, first: string, next: string): string {
  const start = source.indexOf(first);
  const end = source.indexOf(next, start + first.length);
  if (start < 0 || end < 0) throw new Error(`Missing shared lighting shader section ${first}`);
  return source.slice(start, end);
}

/**
 * Resolves `#ifdef` / `#ifndef` / `#else` / `#endif` against `defines` and drops every other
 * directive line, so an import-composed module can be embedded in a self-contained program.
 */
export function stripShaderDirectives(source: string, defines: ReadonlySet<string>): string {
  const out: string[] = [];
  const active: boolean[] = [];
  for (const line of source.split('\n')) {
    const text = line.trimStart();
    if (!text.startsWith('#')) {
      if (active.every(Boolean)) out.push(line);
      continue;
    }
    const [directive, name = ''] = text.split(/\s+/);
    if (directive === '#if') {
      const negated = name.startsWith('!');
      const token = negated ? name.slice(1) : name;
      active.push(negated ? !defines.has(token) : defines.has(token));
    } else if (directive === '#ifdef') active.push(defines.has(name));
    else if (directive === '#ifndef') active.push(!defines.has(name));
    else if (directive === '#else') active.push(!active.pop());
    else if (directive === '#endif') active.pop();
  }
  return out.join('\n');
}

export function preprocessWgslDefines(source: string, defines: ReadonlySet<string>): string {
  return stripShaderDirectives(source, defines);
}

export const FULLSCREEN_TRIANGLE_HEADER_WGSL = /* wgsl */ `
struct FullscreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

fn fullscreen_triangle(vertex_index : u32) -> FullscreenOutput {
  var x : f32 = -1.0;
  var y : f32 = -1.0;
  if (vertex_index == 1u) { x = 3.0; }
  if (vertex_index == 2u) { y = 3.0; }
  let u : f32 = (x + 1.0) * 0.5;
  let v : f32 = 1.0 - (y + 1.0) * 0.5;
  var out : FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}
`;

export interface SurfaceV1PreambleSwitches {
  readonly diffuseTransmission?: boolean | undefined;
  readonly eye?: boolean | undefined;
  readonly hair?: boolean | undefined;
  readonly thinTranslucent?: boolean | undefined;
  readonly subsurface?: boolean | undefined;
  readonly instancePayload?: boolean | undefined;
  readonly fragmentDerivatives?: boolean | undefined;
}
