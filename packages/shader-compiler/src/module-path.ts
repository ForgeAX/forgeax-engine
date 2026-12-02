/** Authored module paths include the Engine's dotted VFX identifiers. */
const SHADER_MODULE_PATH = '[A-Za-z0-9_.-]+(?:::[A-Za-z0-9_.-]+)*';

const HEADER = new RegExp(`^\\s*#define_import_path\\s+(${SHADER_MODULE_PATH})\\s*$`, 'm');

export function shaderModuleId(source: string): string | undefined {
  return HEADER.exec(source)?.[1];
}

/** Return the first closed import chain in declaration order, including disconnected modules. */
export function detectCycle(graph: Readonly<Record<string, readonly string[]>>): string[] | null {
  // Active modules store their path index. Finished modules store -1.
  const positions = new Map<string, number>();
  const path: string[] = [];
  const cursors: number[] = [];
  for (const root of Object.keys(graph)) {
    if (positions.has(root)) continue;
    positions.set(root, 0);
    path.push(root);
    cursors.push(0);
    let module: string | undefined = root;
    while (module !== undefined) {
      const depth = path.length - 1;
      const cursor = cursors[depth] ?? 0;
      const edges = graph[module];
      if (!edges || cursor >= edges.length) {
        positions.set(module, -1);
        path.pop();
        cursors.pop();
        module = path.at(-1);
        continue;
      }
      cursors[depth] = cursor + 1;
      const next: string | undefined = edges[cursor];
      if (next === undefined) continue;
      const position = positions.get(next);
      if (position !== undefined) {
        if (position >= 0) return [...path.slice(position), next];
        continue;
      }
      positions.set(next, path.length);
      path.push(next);
      cursors.push(0);
      module = next;
    }
  }
  return null;
}
