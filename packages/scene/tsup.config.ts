import { defineConfig } from 'tsup';
export default defineConfig({
  entry: {
    index: 'src/index.ts',
    internal: 'src/internal.ts',
    hierarchy: 'src/hierarchy.ts',
    'path/index': 'src/path/index.ts',
  },
  splitting: true,
  format: ['esm'],
  dts: false,
  clean: false,
  outDir: 'dist',
  sourcemap: false,
  outExtension: () => ({ js: '.mjs' }),
});
