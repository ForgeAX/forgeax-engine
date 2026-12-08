import { err, ok, type Result } from '@forgeax/engine-types';
import { mergeFlags } from './crease';
import { type ModelingError, modelingError } from './errors';
import { add, dot, newell, normalize, sub, type Tuple3 } from './geom';
import { EDGE_SHARP, type EditMesh, NONE } from './mesh';
import {
  type Attribution,
  edgeFlagsBetween,
  markRole,
  type RepairSite,
  type RoleCounts,
  requireFinite,
  setEdgeFlags,
} from './ops';

function copyEdgeIntent(
  from: EditMesh,
  to: EditMesh,
  loops: readonly (readonly number[])[],
  map: (v: number) => number,
): void {
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i] as number;
      const b = loop[(i + 1) % loop.length] as number;
      const flags = edgeFlagsBetween(from, a, b);
      if (flags !== 0) setEdgeFlags(to, map(a), map(b), flags);
    }
  }
}

export interface AppendOptions {
  /** Offset applied to every appended vertex. */
  readonly translate?: Tuple3;
}

/**
 * Copy another mesh into this one. Tags, labels, roles and material slots merge
 * by name; an explicit label replaces the operand's origins with role `part`.
 */
export function append(
  mesh: EditMesh,
  source: EditMesh,
  options: AppendOptions = {},
  attribution: Attribution = { label: 0, material: 0, tag: -1 },
  addedFaces?: number[],
): Result<RoleCounts, ModelingError> {
  const t = options.translate ?? [0, 0, 0];
  for (const c of t) {
    const checked = requireFinite('translate', c);
    if (!checked.ok) return checked;
  }
  const faces = source.faces();
  if (faces.length === 0) {
    return err(modelingError('model-op-no-effect', 'the appended mesh has faces', {}));
  }
  const vertexOf = new Map<number, number>();
  for (const v of source.vertices()) vertexOf.set(v, mesh.addVertex(...add(source.position(v), t)));
  const tagOf = source.tagNames.map((name) => mesh.tagIndex(name, true));
  const part = attribution.label === 0 ? 0 : mesh.nameIndex(mesh.roleNames, 'part');
  const loops: number[][] = [];
  for (const f of faces) {
    const loop = source.faceVertices(f);
    const material = mesh.nameIndex(
      mesh.materialNames,
      source.materialNames[source.fMaterial[f] as number] ?? 'Default',
    );
    const added = mesh.addFace(
      loop.map((v) => vertexOf.get(v) as number),
      material,
    );
    if (!added.ok) return added;
    const g = added.value;
    addedFaces?.push(g);
    loops.push(loop);
    mesh.fFlags[g] = source.fFlags[f] as number;
    if (attribution.label !== 0) {
      mesh.fLabel[g] = attribution.label;
      mesh.fRole[g] = part;
    } else if ((source.fLabel[f] as number) !== 0) {
      mesh.fLabel[g] = mesh.nameIndex(
        mesh.labelNames,
        source.labelNames[source.fLabel[f] as number] as string,
      );
      mesh.fRole[g] = mesh.nameIndex(
        mesh.roleNames,
        source.roleNames[source.fRole[f] as number] as string,
      );
    }
    for (let i = 0; i < source.tagNames.length; i++) {
      if (source.hasTag(f, i)) mesh.addTag(g, tagOf[i] as number);
    }
    if (attribution.tag >= 0) mesh.addTag(g, attribution.tag);
    const from = source.faceHalves(f);
    const to = mesh.faceHalves(g);
    for (let i = 0; i < from.length; i++) {
      for (const name of source.channels.keys()) {
        const value = source.corner(name, from[i] as number);
        if (value !== undefined) mesh.setCorner(name, to[i] as number, value);
      }
    }
  }
  copyEdgeIntent(source, mesh, loops, (v) => vertexOf.get(v) as number);
  return ok({ part: faces.length });
}

/** Trace the free (faceless) halves of the selected boundary edges into closed loops. */
export function traceBoundaryLoops(
  mesh: EditMesh,
  edges: readonly number[],
): Result<number[][], ModelingError> {
  const startOf = new Map<number, number>();
  for (const e of edges) {
    const free = (mesh.hFace[e * 2] as number) === NONE ? e * 2 : e * 2 + 1;
    if ((mesh.hFace[free] as number) !== NONE) {
      return err(
        modelingError(
          'model-precondition',
          'bridge joins open boundary loops',
          { edge: e },
          'delete the faces to bridge first, then select their boundary with sel.edges.meshBoundary()',
        ),
      );
    }
    const a = mesh.hVert[free] as number;
    if (startOf.has(a)) {
      return err(
        modelingError('model-precondition', 'each boundary vertex starts one selected edge', {
          vertex: a,
        }),
      );
    }
    startOf.set(a, free);
  }
  const loops: number[][] = [];
  const used = new Set<number>();
  for (const first of [...startOf.values()].sort((x, y) => x - y)) {
    if (used.has(first)) continue;
    const loop: number[] = [];
    let h = first;
    while (!used.has(h)) {
      used.add(h);
      loop.push(mesh.hVert[h] as number);
      const next = startOf.get(mesh.hVert[h ^ 1] as number);
      if (next === undefined) {
        return err(
          modelingError(
            'model-precondition',
            'the selected boundary edges form closed loops',
            { vertex: mesh.hVert[h ^ 1] },
            'select whole boundary loops, for example sel.edges.meshBoundary()',
          ),
        );
      }
      h = next;
    }
    loops.push(loop);
  }
  return ok(loops);
}

/**
 * Close boundary loops (vertex lists in free-half order) with one n-gon cap each,
 * role `cap`, sharp rim. The cap takes `material` or the single slot its rim faces
 * use, and the tags they all share. Each cap reports its Newell deviation (`caps`, in
 * loop order): the largest corner distance from the plane through its centroid.
 */
export function fillBoundaryLoops(
  mesh: EditMesh,
  loops: readonly (readonly number[])[],
  attribution: Attribution,
  material: number | undefined,
): Result<{ readonly counts: RoleCounts; readonly caps: readonly RepairSite[] }, ModelingError> {
  const plans = [];
  for (const loop of loops) {
    const rim = loop.map((v, i) => {
      const w = loop[(i + 1) % loop.length] as number;
      return mesh.hFace[mesh.findHalf(w, v)] as number;
    });
    const slots = new Set(rim.map((f) => mesh.fMaterial[f] as number));
    if (material === undefined && slots.size > 1) {
      return err(
        modelingError(
          'model-invalid-argument',
          'the cap material is unambiguous',
          { slots: [...slots].map((m) => mesh.materialNames[m]) },
          'pass material: <slot> to fill openings whose rim uses several material slots',
        ),
      );
    }
    plans.push({ loop, rim, material: material ?? ([...slots][0] as number) });
  }
  const caps: number[] = [];
  const sites: RepairSite[] = [];
  for (const plan of plans) {
    const added = mesh.addFace(plan.loop, plan.material);
    if (!added.ok) return added;
    const f = added.value;
    for (let w = 0; w < mesh.tagWords; w++) {
      let shared = 0xffffffff;
      for (const r of plan.rim) shared &= mesh.fTags[r * mesh.tagWords + w] as number;
      mesh.fTags[f * mesh.tagWords + w] = shared >>> 0;
    }
    if (attribution.tag >= 0) mesh.addTag(f, attribution.tag);
    for (const h of mesh.faceHalves(f)) {
      mesh.eFlags[h >> 1] = mergeFlags(mesh.eFlags[h >> 1] as number, EDGE_SHARP);
    }
    sites.push(newellDeviation(plan.loop.map((v) => mesh.position(v))));
    caps.push(f);
  }
  const counts: RoleCounts = {};
  markRole(mesh, caps, attribution.label, 'cap', counts);
  return ok({ counts, caps: sites });
}

/** The centroid of a polygon and its largest corner distance from the Newell plane through it. */
function newellDeviation(points: readonly Tuple3[]): RepairSite {
  const at: Tuple3 = [0, 0, 0];
  for (const p of points) {
    for (let k = 0; k < 3; k++) at[k] = (at[k] as number) + (p[k] as number) / points.length;
  }
  const n = normalize(newell(points));
  let deviation = 0;
  for (const p of points) deviation = Math.max(deviation, Math.abs(dot(n, sub(p, at))));
  return { at, deviation };
}

/** How many caps lie farther than 10 x `tolerance` from their Newell plane. */
export function nonplanarCaps(caps: readonly RepairSite[], tolerance: number): number {
  return caps.filter((c) => c.deviation > tolerance * 10).length;
}
