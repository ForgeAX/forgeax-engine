import type { NodeUserData } from 'three/src/nodes/accessors/UserDataNode.js';
import type Node from 'three/src/nodes/core/Node.js';
import type { Struct } from 'three/src/nodes/core/StructNode.js';
import type { BufferAttribute, Material } from 'three/src/Three.Core.js';
import * as upstream from 'three/src/Three.TSL.js';
import type { MaterialReferenceNode } from './node-code';
import type { ComputeNode, StorageArrayElementNode, StorageBufferNode } from './node-compute';
import type { ReferenceNode, UserDataNode } from './reference-nodes';
import type { StorageBufferAttribute, StorageInstancedBufferAttribute } from './storage-attributes';

export * from 'three/src/Three.TSL.js';

// Keep upstream function identities while exposing the facade's node result types.
export const compute = upstream.compute as unknown as (
  node: Node,
  count: number | number[],
  workgroupSize?: number[],
) => ComputeNode;
export const computeKernel = upstream.computeKernel as unknown as (
  node: Node,
  workgroupSize?: number[],
) => ComputeNode;
interface StorageFactory {
  <T extends string>(value: BufferAttribute, type: T, count: number): StorageBufferNode<T>;
  (value: BufferAttribute, type: Struct, count: number): StorageBufferNode<'struct'>;
  (
    value: StorageBufferAttribute | StorageInstancedBufferAttribute,
    type?: null,
    count?: number,
  ): StorageBufferNode;
}
export const storage = upstream.storage as unknown as StorageFactory;
export const storageElement = upstream.storageElement as unknown as <T = unknown>(
  node: StorageBufferNode<T>,
  index: Node | number,
) => StorageArrayElementNode<T>;

export const materialReference = upstream.materialReference as unknown as <T extends string>(
  property: string,
  type: T,
  material?: Material | null,
) => MaterialReferenceNode<T>;

export const reference = upstream.reference as unknown as <T extends string, O = object>(
  property: string,
  type: T,
  object?: O | null,
) => ReferenceNode<T, O>;
export const userData = upstream.userData as unknown as <T extends string>(
  property: string,
  type: T,
  data?: NodeUserData | null,
) => UserDataNode<T>;
