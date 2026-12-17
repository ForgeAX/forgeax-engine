import { expect, it } from 'vitest';
import { assertPlayerModule } from '../plugin-programs.js';

it('admits the portable program compiler while retaining Node and authoring rejection', () => {
  for (const id of [
    '/sdk/packages/shader-compiler/dist/program.mjs',
    '@forgeax/engine-shader-compiler/program',
    '/sdk/node_modules/@forgeax/engine-shader-compiler/dist/program.mjs',
    '/sdk/packages/shader-compiler/dist/naga/index.mjs',
    '@forgeax/engine-shader-compiler/naga',
  ])
    expect(() => assertPlayerModule(id, 'player.js')).not.toThrow();
  for (const id of [
    'node:fs/promises',
    '__vite-browser-external:node:crypto',
    '/sdk/packages/shader-compiler/dist/index.mjs',
    '@forgeax/engine-shader-compiler',
    '/sdk/packages/shader-compiler/src/compiler-fingerprint.ts',
    '/sdk/packages/vfx-compiler/dist/index.mjs',
    '/sdk/packages/devkit/dist/index.mjs',
    '/sdk/packages/devkit/dist/host/backend.mjs',
    '@forgeax/engine-devkit/host/backend',
    '/sdk/packages/devkit/dist/chunk-ABCDEFGH.mjs',
  ])
    expect(() => assertPlayerModule(id, 'player.js')).toThrow(/leaked into the player/);
});

it('admits only dedicated player Host entries and their own shared code', () => {
  for (const id of [
    '/sdk/packages/devkit/dist/host/frontend.mjs',
    '/sdk/packages/devkit/dist/host/protocol.mjs',
    '/sdk/node_modules/@forgeax/engine-devkit/dist/host/chunk-ABCDEFGH.mjs',
    '@forgeax/engine-devkit/host/transport',
  ])
    expect(() => assertPlayerModule(id, 'player.js')).not.toThrow();
  // Game time control belongs to the development page; a release player never loads it.
  for (const id of [
    '/sdk/packages/devkit/dist/host/game-time.mjs',
    '@forgeax/engine-devkit/host/game-time',
  ])
    expect(() => assertPlayerModule(id, 'player.js')).toThrow(/leaked into the player/);
});
