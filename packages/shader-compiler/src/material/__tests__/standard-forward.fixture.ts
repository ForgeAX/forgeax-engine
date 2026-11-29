import type { MaterialAsset } from '@forgeax/engine-types';
import { cookMaterialAsset } from '../cook.js';
import { collectMaterialSources, materialShaderSourceRoots } from '../pack-cooker.js';
import { buildMaterialSourceCatalog } from '../source-catalog.js';
import { DEFAULT_MATERIAL_VARIANT_CONTEXT } from '../variant-context.js';

const roots = materialShaderSourceRoots();
const sources = collectMaterialSources(roots, roots).then((rows) =>
  buildMaterialSourceCatalog(rows).unwrap(),
);

export async function cookForwardPass(source: MaterialAsset, geometry: 'mesh' | 'skinned') {
  const asset = await cookMaterialAsset({
    material: 'standard',
    table: { standard: source },
    sources: await sources,
    context: { ...DEFAULT_MATERIAL_VARIANT_CONTEXT, geometry },
  });
  const pass = asset.unwrap().passes.find((entry) => entry.pass === 'forward');
  if (!pass) throw new Error('Missing cooked Forward pass');
  return pass;
}
