import type { ToolContribution } from '@forgeax/engine-tool-runtime';
import type { PluginSourceInventory } from '../build/plugin-assets.js';
import { modelingContributions } from '../workspace-modeling-tools.js';
import { createCoreUnifiedCommandContributions } from './core-unified-contributions.js';
import { createModelReplayTool } from './model-image-commands.js';

export * from './core-unified-contributions.js';

export function createUnifiedCommandContributions(
  projectRoot = process.cwd(),
  takeInitialSources?: () => PluginSourceInventory | undefined,
): readonly ToolContribution[] {
  return [
    ...createCoreUnifiedCommandContributions(projectRoot, takeInitialSources),
    ...modelingContributions(projectRoot),
    createModelReplayTool(projectRoot),
  ];
}
