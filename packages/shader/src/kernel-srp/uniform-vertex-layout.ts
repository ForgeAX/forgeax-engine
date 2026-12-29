import {
  VERTEX_LAYOUT_ID_LEGACY_SKINNED_80,
  VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
  VERTEX_LAYOUT_ID_UNIFORM_SINGLE_WEIGHT_52,
} from './kernel-primitives.js';
import { KERNEL_VERTEX_LAYOUT_SKINNED, KERNEL_VERTEX_LAYOUT_STANDARD } from './shaders.js';
import type { KernelUniformFallbackDraw } from './types.js';

export const SINGLE_WEIGHT_VERTEX_BYTES = 52;

/** A physical layout, independent of the current palette, material and pass.
 * An external deformation stream always supplies the original skin layout. */
export function usesSingleWeightVertices(
  draw: Pick<KernelUniformFallbackDraw, 'skinMesh'> | undefined,
): boolean {
  const mesh = draw?.skinMesh;
  return mesh?.vertexStrideBytes === SINGLE_WEIGHT_VERTEX_BYTES && !mesh.hasExternalVb;
}

export function uniformVertexLayoutId(skinned: boolean, packed: boolean): number {
  if (!skinned) return VERTEX_LAYOUT_ID_LEGACY_STATIC_48;
  return packed ? VERTEX_LAYOUT_ID_UNIFORM_SINGLE_WEIGHT_52 : VERTEX_LAYOUT_ID_LEGACY_SKINNED_80;
}

export function fallbackVertexLayoutId(draw: KernelUniformFallbackDraw): number {
  return uniformVertexLayoutId(draw.skinned === true, usesSingleWeightVertices(draw));
}

const singleWeightLayout: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: SINGLE_WEIGHT_VERTEX_BYTES,
    attributes: [
      ...Array.from(KERNEL_VERTEX_LAYOUT_STANDARD[0]?.attributes ?? []),
      { shaderLocation: 4, offset: 48, format: 'uint8x4' },
    ],
  },
];

export function uniformVertexLayout(skinned: boolean, packed: boolean) {
  if (!skinned) return KERNEL_VERTEX_LAYOUT_STANDARD;
  return packed ? singleWeightLayout : KERNEL_VERTEX_LAYOUT_SKINNED;
}
