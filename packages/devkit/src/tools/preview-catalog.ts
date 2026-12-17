import { materialPreview } from '@forgeax/engine-devkit/preview/material';
import { meshPreview } from '@forgeax/engine-devkit/preview/mesh';
import { texturePreview } from '@forgeax/engine-devkit/preview/texture';
import { vfxPreview } from '@forgeax/engine-devkit/preview/vfx';
import type { ToolContribution } from '@forgeax/engine-tool-runtime';

const previewEntries = [
  ['material', materialPreview],
  ['mesh', meshPreview],
  ['vfx', vfxPreview],
  ['texture', texturePreview],
] as const;

export const nativePreviewTools: readonly ToolContribution[] = previewEntries.map(
  ([, tool]) => tool as ToolContribution,
);

const previewByOperation = new Map(
  previewEntries.map(([kind, tool]) => [
    tool.descriptor.id,
    { kind, tool: tool as ToolContribution<unknown, unknown> } as const,
  ]),
);

export function nativePreviewOwner(operation: string) {
  return previewByOperation.get(operation);
}
