import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '@forgeax/engine-types';
import { findEngineWorkspaceRoot } from '../asset-libraries.js';
import { findEngineAuthoringContext } from '../engine-authoring.js';
import { desktopRenderAddonFile } from './native-layout.js';

export async function desktopAddon(platform: NodeJS.Platform, arch: string) {
  const fileName = desktopRenderAddonFile(platform, arch);
  const root = findEngineWorkspaceRoot();
  if (root !== undefined) {
    const owner = resolve(root, 'packages/rhi-wgpu-native');
    const addon = resolve(owner, 'native', fileName);
    if (existsSync(addon))
      return { fileName, module: resolve(owner, 'src/index.ts'), read: () => readFile(addon) };
  }
  const authoring = await findEngineAuthoringContext();
  const relative = `native-player/${platform}-${arch}/${fileName}`;
  const artifact = authoring?.manifest.artifacts.find((row) => row.path === relative);
  if (authoring === undefined || artifact === undefined)
    throw new Error(
      `Missing desktop addon ${fileName}. Build it in an Engine checkout or use a packaged Engine with the matching native player artifact.`,
    );
  return {
    fileName,
    module: fileURLToPath(import.meta.resolve('@forgeax/engine-rhi-wgpu-native')),
    async read() {
      const binary = await readFile(resolve(authoring.root, relative));
      const digest = sha256(binary);
      if (binary.length !== artifact.bytes || digest !== artifact.sha256)
        throw new Error(`Engine native player artifact failed integrity verification: ${relative}`);
      return binary;
    },
  };
}
