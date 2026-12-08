import { readFileSync } from 'node:fs';
import { shaderLibraryImports } from './shader-library.fixture';

const directory = new URL('../', import.meta.url);
export const deferredShaderSource = readFileSync(
  new URL('standard-deferred-lighting.wgsl', directory),
  'utf8',
);
export const deferredShaderImports = shaderLibraryImports(
  'forgeax_standard::deferred_lighting',
  'forgeax_pbr::gbuffer_output',
);
