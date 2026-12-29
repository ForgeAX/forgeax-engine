// @forgeax/engine-font - runtime-safe font asset contribution.
//
// Build-time baking lives behind the explicit Node-only `./cli-font` and
// `./font-importer` subpaths. Keeping the main entry free of the CLI's
// `node:buffer`/WASM graph prevents App bundles from pulling the producer
// toolchain into the browser runtime.

export * from './glyph-layout';
export { fontContribution } from './runtime/font-decoder.js';

import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';

/** Descriptor plugin for runtime font asset decoding. */
export function fontDecoderPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.font.decoder',
      displayName: 'Font Decoder',
      realm: 'shared',
      origin: 'engine',
      summary: 'Runtime-safe font atlas asset decoder contribution.',
    },
    {
      name: 'font-decoder',
      apply() {
        // Pure decoder contribution; zero startup work.
      },
    },
  );
}

/** Descriptor plugin for MSDF glyph layout and mesh generation. */
export function glyphLayoutPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.font.glyph-layout',
      displayName: 'Glyph Layout',
      realm: 'render',
      dependsOn: ['forgeax.font.decoder'],
      origin: 'engine',
      summary: 'MSDF text layout and glyph quad mesh geometry builder.',
    },
    {
      name: 'font-glyph-layout',
      apply() {
        // Pure layout utilities; zero startup work.
      },
    },
  );
}
