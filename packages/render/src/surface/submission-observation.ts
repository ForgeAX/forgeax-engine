import type { MaterialSurfacePassKind } from '@forgeax/engine-types';

/** The five words written by the GPU indirect finalizer, with its owner fence. */
export interface SurfaceGpuIndirectParameters {
  readonly sequence: number;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly resourceGeneration: number | undefined;
  readonly viewIdentity: 'main:0';
  readonly pass: MaterialSurfacePassKind;
  readonly kind: 'draw-indirect' | 'draw-indexed-indirect';
  readonly indirectBufferIdentity: number;
  readonly indirectOffset: number;
  readonly count: number;
  readonly first: number;
  readonly instanceCount: number;
  readonly baseVertex: number;
  readonly firstInstance: number;
}
