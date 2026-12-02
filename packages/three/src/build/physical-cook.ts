import {
  readMaterialTemplateSources,
  validateMaterialTemplatePublication,
} from '@forgeax/engine-pack/material-cook';
import { Materials } from '@forgeax/engine-render';
import { createMaterialPackCooker } from '@forgeax/engine-shader-compiler';
import { type MaterialAsset, withClipping } from '@forgeax/engine-types';
import { MeshPhysicalMaterial, MeshStandardMaterial } from 'three/src/Three.Core.js';
import { standardSurfaceAsset } from '../glsl-materials';
import { projectMaterial, TEXTURE_SLOTS } from '../material';

import type { PhysicalTextureSlot } from './materials';
import { cookMaterialRecord, packMaterialPrograms } from './program-publication';

export async function cookPhysicalRecords(
  textureSets: readonly (readonly PhysicalTextureSlot[])[],
) {
  const cooker = createMaterialPackCooker([], { profile: 'webgpu-storage' });
  const records = [];
  const seen = new Set<string>();
  for (const slots of textureSets) {
    const parameters = [
      ...new Set(
        slots.map((slot) => {
          const parameter = TEXTURE_SLOTS[slot];
          if (parameter === undefined || slot === ('matcap' as PhysicalTextureSlot))
            throw new Error(`Unknown Physical texture slot: ${slot}`);
          return parameter;
        }),
      ),
    ].sort();
    if (parameters.includes('normalTexture') && parameters.includes('bumpTexture'))
      parameters.splice(parameters.indexOf('bumpTexture'), 1);
    const key = parameters.join('-');
    if (seen.has(key)) continue;
    seen.add(key);
    records.push(
      await cookMaterialRecord(cooker, {
        guid: `forgeax-three-physical${key ? `-${key}` : ''}`,
        source: physicalSource(parameters),
      }),
    );
  }
  return records;
}

function physicalSource(
  parameters: readonly string[],
  placeholder = 'forgeax-three-build-placeholder',
) {
  return withClipping(
    projectMaterial(
      new MeshPhysicalMaterial(),
      Object.fromEntries(parameters.map((parameter) => [parameter, { texture: placeholder }])),
    ).unwrap(),
    { planes: [] },
  );
}

/** The built-in texture shapes share one verified WGSL closure. */
export async function publishPhysicalTemplates() {
  const cooker = createMaterialPackCooker([]);
  const publish = async (index: number, source: MaterialAsset) => {
    const draft = await cooker.cook({
      guid: `d870824b-928f-401a-8d77-a83a92ec0fe${index}`,
      source,
      publication: 'templates',
    });
    const publication = validateMaterialTemplatePublication(
      (draft.payload as { template: unknown }).template,
    ).unwrap();
    const artifact = publication.sourceArtifact;
    const bytes = draft.artifacts[artifact.path]?.bytes;
    if (bytes === undefined) throw new Error('Missing Physical template source');
    return { publication, bytes };
  };
  const placeholder = 'd870824b-928f-401a-8d77-a83a92ec0fef';
  const plain = await publish(0, physicalSource([], placeholder));
  const mapped = await publish(1, physicalSource(['baseColorTexture'], placeholder));
  if (
    plain.publication.sourceArtifact.digest !== mapped.publication.sourceArtifact.digest ||
    Buffer.compare(plain.bytes, mapped.bytes) !== 0
  )
    throw new Error('Built-in Physical shapes must share their source closure');
  const engine = (template: typeof plain) =>
    readMaterialTemplateSources(template.bytes, template.publication.sourceArtifact.digest).unwrap()
      .engine;
  const physicalSources = engine(plain);
  // Hooked Standard materials qualify different passes than Physical.
  const surface = await publish(
    2,
    standardSurfaceAsset(
      { module: 'forgeax_material::default_standard_surface', parameters: [] },
      new MeshStandardMaterial(),
      {},
    ),
  );
  return {
    sources: new TextDecoder().decode(plain.bytes),
    recipes: { '': plain.publication, baseColorTexture: mapped.publication },
    surfaceSources: Object.fromEntries(
      Object.entries(engine(surface)).filter(([id]) => !(id in physicalSources)),
    ),
  };
}

/** A skinned Unlit program uses the same cooked record and byte publication as authored materials. */
export async function cookUnlitPublication() {
  const record = await cookMaterialRecord(
    createMaterialPackCooker([], { profile: 'webgpu-storage' }),
    {
      guid: 'forgeax-three-skinned-unlit',
      source: withClipping(Materials.unlit([1, 1, 1, 1]), { planes: [] }),
    },
  );
  return packMaterialPrograms([record]);
}
