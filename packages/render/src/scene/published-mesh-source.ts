import type { AssetContentLease } from '@forgeax/engine-assets-runtime/internal';
import type { RenderableSnapshot } from '../render-system-extract';

export type MeshSourceContent = Pick<
  AssetContentLease,
  'handles' | 'read' | 'version' | 'matchesCurrent'
>;

export interface PublishedLevelMeshInput {
  readonly members: readonly number[];
  readonly chunks: readonly (readonly RenderableSnapshot[])[];
  readonly content: MeshSourceContent;
  /** Currency of the sealed row roster. The content lease owns asset currency. */
  isCurrent(): boolean;
}
