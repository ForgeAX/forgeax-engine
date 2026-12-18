import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  entry: [
    'src/index.ts',
    'src/publication/index.ts', 'src/picking/index.ts',
    'src/asset-publication.ts',
    'src/internal-backend-selection.ts',
    'src/internal-renderer-host-shim.ts',
    'src/dev-import-transport.ts',
    'src/geometry/index.ts',
    'src/shader-publication.ts',
    'src/tasks.ts',
  ],
  external: [
    '@forgeax/engine-assets-runtime',
    '@forgeax/engine-ecs',
    '@forgeax/engine-math',
    '@forgeax/engine-pack',
    // Preserve the kernel package boundary. render-kernel owns the lazy wasm import and its
    // host-conditional loader, and engine-render-wasm resolves its sibling `pkg/` payload
    // relative to its own dist entry; inlining either here would break that path.
    '@forgeax/engine-render-kernel',
  ],
});
