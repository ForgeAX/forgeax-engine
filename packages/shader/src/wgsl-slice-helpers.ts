// Shared pure string helpers for standalone pure-ESM WGSL slices.
// Holds ZERO static `.wgsl` imports so importing one slice never pulls unrelated shaders.

export function withoutImportPath(module: string): string {
  return module.replace(/^#define_import_path[^\n]*\n/, '');
}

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
