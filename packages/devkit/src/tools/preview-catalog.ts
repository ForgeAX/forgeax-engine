import materialPreviewPlugin, { materialPreview } from '@forgeax/engine-preview/material';
import meshPreviewPlugin, { meshPreview } from '@forgeax/engine-preview/mesh';
import texturePreviewPlugin, { texturePreview } from '@forgeax/engine-preview/texture';
import vfxPreviewPlugin, { vfxPreview } from '@forgeax/engine-preview/vfx';
import type { ToolContribution } from '@forgeax/engine-tool-runtime';

const nativePreviewPlugins = [
  ['material', materialPreviewPlugin, materialPreview],
  ['mesh', meshPreviewPlugin, meshPreview],
  ['vfx', vfxPreviewPlugin, vfxPreview],
  ['texture', texturePreviewPlugin, texturePreview],
] as const;

export const nativePreviewTools = nativePreviewPlugins.map(
  ([, , tool]) => tool as ToolContribution,
);

const previewByOperation = new Map(
  nativePreviewPlugins.map((entry) => [entry[2].descriptor.id, entry]),
);

export function nativePreviewOwner(operation: string) {
  return previewByOperation.get(operation);
}
