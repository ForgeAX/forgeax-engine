// parse-scene.ts — FBX JSON POD to ScenePod bridge (t29).

import type { ScenePod } from '@forgeax/engine-types';
import type { FbxLodGroupInput } from './lod/parse-lod-group.js';

export interface FbxRawNode {
  readonly name: string;
  readonly transform: {
    readonly translation: [number, number, number];
    readonly rotation: [number, number, number, number];
    readonly scale: [number, number, number];
  };
  readonly meshIndex: number;
  readonly children: readonly number[];
}

export interface FbxRawNodes {
  readonly nodes?: readonly FbxRawNode[];
  readonly lodGroups?: readonly FbxLodGroupInput[];
}

export type FbxNodePathResult =
  | { readonly ok: true; readonly value: readonly string[] }
  | {
      readonly ok: false;
      readonly reason: 'name-missing' | 'path-invalid' | 'hierarchy-cycle';
      readonly nodeIndex: number;
    };

export function buildFbxParentMap(
  nodes: readonly { readonly children?: readonly number[] }[],
): Map<number, number> {
  const parents = new Map<number, number>();
  for (let i = 0; i < nodes.length; i++) {
    for (const child of nodes[i]?.children ?? []) parents.set(child, i);
  }
  return parents;
}

export function buildFbxNodePaths(
  nodes: readonly { readonly name?: string; readonly children?: readonly number[] }[],
): readonly FbxNodePathResult[] {
  const parents = buildFbxParentMap(nodes);
  return nodes.map((_, index) => {
    const reversed: string[] = [];
    const visited = new Set<number>();
    let current: number | undefined = index;
    while (current !== undefined) {
      if (visited.has(current)) return { ok: false, reason: 'hierarchy-cycle', nodeIndex: current };
      visited.add(current);
      const name = nodes[current]?.name;
      if (!name) return { ok: false, reason: 'name-missing', nodeIndex: current };
      if (name.includes('/')) return { ok: false, reason: 'path-invalid', nodeIndex: current };
      reversed.push(name);
      current = parents.get(current);
    }
    return { ok: true, value: reversed.reverse() };
  });
}

export function parseScene(rawNodes: FbxRawNodes): ScenePod {
  return {
    entities: (rawNodes.nodes ?? []).map((n) => ({
      name: n.name,
      transform: { ...n.transform },
      meshIndex: n.meshIndex >= 0 ? n.meshIndex : null,
      children: n.children,
    })),
    rootEntityIndex: 0,
  };
}
