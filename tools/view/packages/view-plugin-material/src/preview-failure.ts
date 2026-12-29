import {
  extractPreviewFailure,
  formatPreviewFailureCopyText,
  normalizePreviewFailure,
  type PreviewFailure,
} from '@forgeax/view-workspace-core/preview-facts';
import type { WorkspaceAsset, WorkspacePreview, WorkspaceState } from '@forgeax/view-workspace-core/contract';

export type MaterialPreviewFailure = PreviewFailure;

export function normalizeMaterialPreviewError(
  error: unknown,
  compileHint = false,
): MaterialPreviewFailure | undefined {
  return normalizePreviewFailure(error, compileHint);
}

/** Detect shader/material/render-backend or binding errors published alongside a material preview. */
export function extractMaterialPreviewFailure(
  workspace: WorkspaceState | null | undefined,
  preview: WorkspacePreview | null | undefined,
  subject: Pick<WorkspaceAsset, 'guid'> | null | undefined,
): MaterialPreviewFailure | undefined {
  return extractPreviewFailure(workspace, preview, subject);
}

export { formatPreviewFailureCopyText };
