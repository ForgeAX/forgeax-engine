import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { engineShaderSourceImports } from '../src/engine-program.js';
import { collectMaterialSources } from '../src/material/pack-cooker.js';
import { buildMaterialSourceCatalog } from '../src/material/source-catalog.js';
import { shaderModuleId } from '../src/module-path.js';

const shaderRoot = join(import.meta.dirname, '../../shader/src');
const roots = [shaderRoot, join(import.meta.dirname, '../../water/src/shaders')];

// Use the material producer's module declarations and stock variants. WGSL fragments
// such as cloud/geometry.wgsl are concatenated by their owner and have no import ID.
const sources = await collectMaterialSources(roots, roots);
const catalog = buildMaterialSourceCatalog(sources).unwrap();
const modules = Object.fromEntries(
  catalog.entries().map(({ moduleId, source }) => [moduleId, source]),
);

export function readSrc(file: string): string {
  return readFileSync(join(shaderRoot, file), 'utf8');
}

export function entryImports(source: string) {
  const id = shaderModuleId(source);
  if (id === undefined) throw new Error('Standard shader entry is missing its module ID');
  return engineShaderSourceImports({ id, source }, modules);
}
