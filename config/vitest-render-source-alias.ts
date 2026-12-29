import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const renderSourceRoot = fileURLToPath(new URL('../packages/render/src/', import.meta.url));

const renderSourceAliases = [
  {
    find: /^@forgeax\/engine-render$/,
    replacement: fileURLToPath(new URL('../packages/render/src/index.ts', import.meta.url)),
  },
  {
    find: '@forgeax/engine-render/authoring',
    replacement: fileURLToPath(new URL('../packages/render/src/authoring.ts', import.meta.url)),
  },
  {
    find: /^@forgeax\/engine-render\/internal$/,
    replacement: fileURLToPath(new URL('../packages/render/src/internal.ts', import.meta.url)),
  },
  {
    find: /^@forgeax\/engine-render\/tasks$/,
    replacement: fileURLToPath(new URL('../packages/render/src/tasks.ts', import.meta.url)),
  },
  {
    find: '@forgeax/engine-render/internal/backend-contract',
    replacement: fileURLToPath(
      new URL('../packages/render/src/assembly/backend-contract.ts', import.meta.url),
    ),
  },
  {
    find: '@forgeax/engine-render/internal/host-contract',
    replacement: fileURLToPath(new URL('../packages/render/src/host-contract.ts', import.meta.url)),
  },
  {
    find: '@forgeax/engine-render/internal/host-data',
    replacement: fileURLToPath(new URL('../packages/render/src/host-data.ts', import.meta.url)),
  },
  {
    find: /^@forgeax\/engine-render\/kernel$/,
    replacement: fileURLToPath(new URL('../packages/render/src/kernel/index.ts', import.meta.url)),
  },
  {
    find: /^@forgeax\/engine-render\/cloud$/,
    replacement: fileURLToPath(new URL('../packages/render/src/cloud/plugin.ts', import.meta.url)),
  },
  {
    find: /^@forgeax\/engine-render\/glyph$/,
    replacement: fileURLToPath(new URL('../packages/render/src/glyph/index.ts', import.meta.url)),
  },
] as const;

export function createRenderSourceAliases(): readonly (typeof renderSourceAliases)[number][] {
  for (const alias of renderSourceAliases) {
    if (!alias.replacement.startsWith(renderSourceRoot) || !existsSync(alias.replacement)) {
      throw new Error(
        `render source alias must resolve inside packages/render/src: ${alias.replacement}`,
      );
    }
  }
  return renderSourceAliases;
}
