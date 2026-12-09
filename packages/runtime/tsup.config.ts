import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  entry: [
    'src/index.ts',
    'src/asset-publication.ts',
    'src/internal-backend-selection.ts',
    'src/internal-renderer-host-shim.ts',
    'src/dev-import-transport.ts',
    'src/geometry/index.ts',
    'src/shader-publication.ts',
    'src/tasks.ts',
    'src/water-buoyancy-solver.ts',
    'src/water-render-world.ts',
  ],
  external: [
    '@forgeax/engine-graphics-extras',
    '@forgeax/engine-ecs',
    '@forgeax/engine-math',
    '@forgeax/engine-pack',
    // Preserve the kernel package boundary. render-kernel owns the lazy wasm import and its
    // host-conditional loader, and engine-wgpu-wasm resolves its sibling `pkg/` payload
    // relative to its own dist entry; inlining either here would break that path.
    '@forgeax/engine-render-kernel',
  ],
});
