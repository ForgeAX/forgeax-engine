import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  loader: { '.svg': 'text' },
  // Root workspace tools and browser construction share private frame state
  // and error classes. Separate entry bundles would duplicate those owners.
  splitting: true,
  entry: {
    'texture-view': 'src/texture-view.ts',
    'workspace-entry': 'src/workspace-entry.ts',
    'levels-entry': 'src/levels-entry.ts',
    'streaming-entry': 'src/streaming-entry.ts',
    'saves-entry': 'src/saves-entry.ts',
    'tool-preview-entry': 'src/tool-preview-entry.ts',
    index: 'src/index.ts',
    configuration: 'src/configuration.ts',
    internal: 'src/internal.ts',
    browser: 'src/browser.ts',
    'host-adapter': 'src/host-adapter.ts',
    'world-cook': 'src/world-cook.ts',
    'engine-worker-runtime': 'src/execution/engine-worker-entry.ts',
    'render-worker-runtime': 'src/execution/render-worker-entry.ts',
    'task-worker-runtime': 'src/execution/task-worker-runtime.ts',
    'video-frame-bridge-plugin': 'src/execution/video-frame-bridge-plugin.ts',
  },
  external: [
    '@forgeax/engine-assets-runtime',
    // Keep the renderer package boundary intact. The app shell must not inline
    // runtime -> render-kernel -> engine-render-wasm, because the wasm owner resolves
    // its sibling `pkg/` asset relative to its own dist entry.
    '@forgeax/engine-runtime',
    // @forgeax/engine-rhi-debug is isolated behind the optional host-adapter
    // entry. Its barrel carries Node.js built-in imports (fs, path, crypto)
    // that are unavailable in browser/neutral platform builds. Marking it as
    // external keeps that capability lazy and avoids resolving its Node deps.
    '@forgeax/engine-rhi-debug',
    // @forgeax/engine-remote/server is imported via dynamic import() only
    // (createApp dev-mode serve path, feat-20260629 M4). It depends on `ws`,
    // which pulls Node built-ins (stream / zlib / events). Mark external so the
    // dynamic import stays intact and ws never enters the app bundle (physical
    // isolation: the runtime/app bundle must not carry the remote WS payload).
    '@forgeax/engine-remote',
    '@forgeax/engine-remote/server',
  ],
});
