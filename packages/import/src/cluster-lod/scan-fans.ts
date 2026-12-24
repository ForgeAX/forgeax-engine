// Each oriented triangle (p,a,b) contributes a link a -> b around p.
// Directed edge uniqueness has already been checked. A partial group may
// contain multiple open paths, but no extra closed ring at the same position.
function traceFan(
  links: Map<number, number>,
  p: number,
  stride: number,
  ends: Map<number, number>,
): boolean {
  const incoming = new Set(links.values());
  let open = false;
  for (const start of links.keys()) {
    if (incoming.has(start)) continue;
    open = true;
    ends.set(p * stride + start, follow(links, start));
  }
  if (open) return links.size === 0;
  const start = links.keys().next().value as number;
  return follow(links, start) === start && links.size === 0;
}

function follow(links: Map<number, number>, start: number): number {
  let v = start;
  while (links.has(v)) {
    const next = links.get(v) as number;
    links.delete(v);
    v = next;
  }
  return v;
}

function describeFans(indices: Uint32Array, classes: readonly number[], stride: number) {
  const fans = new Map<number, Map<number, number>>();
  const at = (i: number) => classes[indices[i] as number] as number;
  for (let i = 0; i < indices.length; i++) {
    const p = at(i);
    let links = fans.get(p);
    if (!links) {
      links = new Map();
      fans.set(p, links);
    }
    links.set(at(i % 3 === 2 ? i - 2 : i + 1), at(i % 3 === 0 ? i + 2 : i - 1));
  }
  const ends = new Map<number, number>();
  for (const [p, links] of fans) {
    if (!traceFan(links, p, stride, ends)) return undefined;
  }
  // With the same boundary B, 2*chi = 2*V - F - B.
  return { ends, eulerTerm: 2 * fans.size - indices.length / 3 };
}

export function preservesScanFans(
  before: Uint32Array,
  after: Uint32Array,
  classes: readonly number[],
  stride: number,
): boolean {
  const a = describeFans(before, classes, stride);
  const b = describeFans(after, classes, stride);
  if (!a || !b || a.eulerTerm !== b.eulerTerm || a.ends.size !== b.ends.size) return false;
  for (const [start, end] of a.ends) if (b.ends.get(start) !== end) return false;
  return true;
}
