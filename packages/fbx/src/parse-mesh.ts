// parse-mesh.ts — FBX JSON POD to MeshPod bridge (t28).

import type { MeshPod, MorphTarget } from '@forgeax/engine-types';

const MORPH_MAX_TARGETS = 8;
const MORPH_MAX_ATTRIBUTES = 8;
const MORPH_COMPONENTS = [
  ['position', 3],
  ['normal', 3],
  ['tangent', 4],
] as const;

export interface FbxRawMesh {
  readonly name?: string;
  readonly vertices: number[];
  readonly indices?: number[];
  readonly attributes: Record<string, number[]>;
  readonly polygonCount: number;
  readonly sourceIndex: number;
  readonly materialIndex: number;
  readonly morphTargets?: readonly {
    readonly position?: number[];
    readonly normal?: number[];
    readonly tangent?: number[];
  }[];
  readonly morphWeights?: number[];
}

export interface FbxRawDocument {
  readonly meshes?: readonly FbxRawMesh[];
}

const TEXCOORD_PREFIX = 'TEXCOORD_';

function isCornerMapped(
  attrLen: number,
  components: number,
  posCount: number,
  idxCount: number,
): boolean {
  const elems = attrLen / components;
  return idxCount > 0 && elems === idxCount && elems !== posCount;
}

/** Gather a control-point or corner attribute into the expanded vertex domain. */
function expandAttribute(
  values: ArrayLike<number>,
  indices: readonly number[],
  components: number,
  cornerMapped = false,
): Float32Array {
  const output = new Float32Array(indices.length * components);
  for (let corner = 0; corner < indices.length; corner++) {
    const source = cornerMapped ? corner : (indices[corner] ?? 0);
    for (let component = 0; component < components; component++) {
      output[corner * components + component] = values[source * components + component] ?? 0;
    }
  }
  return output;
}

type MorphLike = {
  readonly position?: ArrayLike<number>;
  readonly normal?: ArrayLike<number>;
  readonly tangent?: ArrayLike<number>;
};

function mapMorphTarget(
  target: MorphLike,
  transform: (
    key: 'position' | 'normal' | 'tangent',
    values: ArrayLike<number>,
    components: number,
  ) => Float32Array,
): MorphTarget {
  const out: { position?: Float32Array; normal?: Float32Array; tangent?: Float32Array } = {};
  for (const [key, components] of MORPH_COMPONENTS) {
    const values = target[key];
    if (values !== undefined) out[key] = transform(key, values, components);
  }
  return out;
}

function parseMorphTargets(raw: FbxRawMesh, posCount: number): MorphTarget[] {
  const rawTargets = raw.morphTargets ?? [];
  let attrCount = 0;
  for (const target of rawTargets) {
    const count = (target.position ? 1 : 0) + (target.normal ? 1 : 0) + (target.tangent ? 1 : 0);
    if (count === 0) {
      throw new Error('fbx-morph-invalid: every target must contain POSITION, NORMAL, or TANGENT');
    }
    attrCount += count;
  }
  if (rawTargets.length > MORPH_MAX_TARGETS || attrCount > MORPH_MAX_ATTRIBUTES) {
    throw new Error('fbx-morph-invalid: morph target or attribute limit exceeded');
  }
  if (raw.morphWeights !== undefined && raw.morphWeights.length !== rawTargets.length) {
    throw new Error('fbx-morph-invalid: default weight count does not match target count');
  }
  return rawTargets.map((target) =>
    mapMorphTarget(target, (key, values, components) => {
      if (values.length !== posCount * components) {
        throw new Error(`fbx-morph-invalid: ${key} length does not match vertex count`);
      }
      return new Float32Array(values);
    }),
  );
}

export function parseMesh(raw: FbxRawMesh, sourceIndex: number): MeshPod {
  const rawIndices = raw.indices && raw.indices.length > 0 ? raw.indices : undefined;
  const posCount = raw.vertices.length / 3;
  const idxCount = rawIndices?.length ?? 0;
  const normal = raw.attributes.NORMAL;
  let morphTargets = parseMorphTargets(raw, posCount);

  const normalCorner = normal !== undefined && isCornerMapped(normal.length, 3, posCount, idxCount);
  const uvEntries: [string, number[], boolean][] = [];
  let anyUvCorner = false;
  for (const [key, arr] of Object.entries(raw.attributes)) {
    if (!key.startsWith(TEXCOORD_PREFIX)) continue;
    const corner = isCornerMapped(arr.length, 2, posCount, idxCount);
    if (corner) anyUvCorner = true;
    uvEntries.push([key, arr, corner]);
  }

  let vertices: Float32Array;
  let indices: Uint16Array | Uint32Array | undefined;
  const attributes: Record<string, Float32Array> = {};
  if (rawIndices !== undefined && (normalCorner || anyUvCorner)) {
    vertices = expandAttribute(raw.vertices, rawIndices, 3);
    if (normal !== undefined) {
      attributes.NORMAL = expandAttribute(normal, rawIndices, 3, normalCorner);
    }
    for (const [key, arr, corner] of uvEntries) {
      attributes[key] = expandAttribute(arr, rawIndices, 2, corner);
    }
    morphTargets = morphTargets.map((target) =>
      mapMorphTarget(target, (_key, values, components) =>
        expandAttribute(values, rawIndices, components),
      ),
    );
    indices = new Uint32Array(idxCount);
    for (let index = 0; index < idxCount; index++) indices[index] = index;
  } else {
    vertices = new Float32Array(raw.vertices);
    indices = rawIndices ? new Uint16Array(rawIndices) : undefined;
    for (const [key, values] of Object.entries(raw.attributes)) {
      attributes[key] = new Float32Array(values);
    }
  }

  return {
    ...(raw.name !== undefined ? { name: raw.name } : {}),
    vertices,
    ...(indices ? { indices } : {}),
    attributes,
    submeshes: [
      {
        topology: 'triangle-list',
        indexOffset: 0,
        indexCount: indices?.length ?? 0,
        vertexCount: vertices.length / 3,
        materialIndex: raw.materialIndex >= 0 ? raw.materialIndex : null,
      },
    ],
    sourceIndex,
    ...(morphTargets.length === 0 ? {} : { morphTargets }),
    ...(raw.morphWeights === undefined ? {} : { morphWeights: new Float32Array(raw.morphWeights) }),
  };
}
