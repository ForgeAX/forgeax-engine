import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const rhiDebugSourceRoot = fileURLToPath(new URL('../packages/rhi-debug/src/', import.meta.url));
const rhiDebugSourceEntry = fileURLToPath(
  new URL('../packages/rhi-debug/src/index.ts', import.meta.url),
);
const webGpuAdapterSourceEntry = fileURLToPath(
  new URL('../packages/rhi-debug/src/webgpu-adapter/index.ts', import.meta.url),
);
const rhiDebugSourceAlias = {
  find: /^@forgeax\/engine-rhi-debug$/,
  replacement: rhiDebugSourceEntry,
} as const;
// The package entry imports its WebGPU adapter by relative path. A test that takes the adapter
// from the subpath must get the same module, or a device made by one copy is unknown to the other.
const webGpuAdapterSourceAlias = {
  find: /^@forgeax\/engine-rhi-debug\/webgpu-adapter$/,
  replacement: webGpuAdapterSourceEntry,
} as const;

export function createRhiDebugSourceAliases(): readonly [
  typeof rhiDebugSourceAlias,
  typeof webGpuAdapterSourceAlias,
] {
  for (const entry of [rhiDebugSourceEntry, webGpuAdapterSourceEntry]) {
    if (!entry.startsWith(rhiDebugSourceRoot) || !existsSync(entry)) {
      throw new Error(
        `rhi-debug source alias must resolve inside packages/rhi-debug/src: ${entry}`,
      );
    }
  }
  return [rhiDebugSourceAlias, webGpuAdapterSourceAlias];
}
