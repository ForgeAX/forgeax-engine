import { err, ok, type Result } from '@forgeax/engine-types';
import { type ModelingError, modelingError } from './errors';
import { add, type Tuple3 } from './geom';
import type { EditMesh } from './mesh';
import {
  type Attribution,
  edgeFlagsBetween,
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
