import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  noExternal: [/^ajv(?:\/|$)/],
  entry: {
      'ddc/index': 'src/ddc/index.ts',
      'ddc/key': 'src/ddc/key.ts',
      'ddc/entry-store': 'src/ddc/entry-store.ts',
      'ddc/errors': 'src/ddc/errors.ts',
    index: 'src/index.ts',
    build: 'src/build.ts',
    schema: 'src/schema-compiled.ts',
    guid: 'src/guid.ts',
    contract: 'src/contract.ts',
    errors: 'src/errors.ts',
    scanner: 'src/scanner.ts',
    'native-cooker': 'src/native-cooker.ts',
    'scriptable-pack': 'src/scriptable-pack.ts',
    'scriptable-pack-node': 'src/scriptable-pack-node.ts',
    'pack-authoring': 'src/pack-authoring.ts',
    'pack-authoring-node': 'src/pack-authoring-node.ts',
    'scriptable-pack-worker': 'src/scriptable-pack-worker.ts',
    'cli-asset': 'src/cli-asset.ts',
    runtime: 'src/runtime.ts',
    'program-browser': 'src/program-browser.ts',
    'artifact-path': 'src/artifact-path.ts',
    bundle: 'src/bundle.ts',
    'material-cook': 'src/material-cook.ts',
    'mesh-bin-contract': 'src/mesh-bin-contract.ts',
  },
  external: ['@forgeax/engine-types'],
});
