import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateCookedMaterialRecord } from '@forgeax/engine-pack';
import {
  readMaterialTemplateSources,
  validateMaterialTemplatePublication,
} from '@forgeax/engine-pack/material-cook';
import { createMaterialPackCooker } from '@forgeax/engine-shader-compiler';
import { withClipping } from '@forgeax/engine-types';
import { MeshPhysicalMaterial, MeshStandardMaterial } from 'three/src/Three.Core.js';
import { standardSurfaceAsset } from '../glsl-materials';
import { projectMaterial, TEXTURE_SLOTS } from '../material';

import type { PhysicalTextureSlot } from './materials';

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
    const cooked = await cooker.cook({
      guid: `forgeax-three-physical${key ? `-${key}` : ''}`,
      source: physicalSource(parameters),
    });
    if (
      cooked.payload === null ||
      typeof cooked.payload !== 'object' ||
      !('cooked' in cooked.payload)
    )
      throw new Error('Native Cook did not publish a material record');
    records.push(validateCookedMaterialRecord(cooked.payload.cooked).unwrap());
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
  const templates = await Promise.all(
    [[], ['baseColorTexture']].map(async (slots, index) => {
      const draft = await cooker.cook({
        guid: `d870824b-928f-401a-8d77-a83a92ec0fe${index}`,
        source: physicalSource(slots, 'd870824b-928f-401a-8d77-a83a92ec0fef'),
        publication: 'templates',
      });
      const publication = validateMaterialTemplatePublication(
        (draft.payload as { template: unknown }).template,
      ).unwrap();
      const artifact = publication.sourceArtifact;
      const bytes = draft.artifacts[artifact.path]?.bytes;
      if (bytes === undefined) throw new Error('Missing Physical template source');
      readMaterialTemplateSources(bytes, artifact.digest).unwrap();
      return { key: slots.join('-'), publication, bytes };
    }),
  );
  const [first] = templates;
  if (first === undefined) throw new Error('Missing stock Physical template');
  if (
    templates.some(
      ({ publication }) =>
        publication.sourceArtifact.digest !== first.publication.sourceArtifact.digest,
    )
  )
    throw new Error('Built-in Physical shapes must share their source closure');
  const sources = new TextDecoder().decode(first.bytes);
  return {
    sources,
    recipes: Object.fromEntries(templates.map(({ key, publication }) => [key, publication])),
    surfaceSources: await surfaceSourceClosure(JSON.parse(sources).engine),
  };
}

/**
 * The engine modules a Standard material with an authored Surface composes
 * beyond the stock closure. A hooked standard material's program is such a
 * Surface, compiled in the browser, and declares all three Surface functions.
 */
async function surfaceSourceClosure(stock: Readonly<Record<string, string>>) {
  const module = 'three_glsl::closure';
  const root = await mkdtemp(join(tmpdir(), 'forgeax-three-surface-closure-'));
  try {
    await writeFile(
      join(root, 'surface.wgsl'),
      `#define_import_path ${module}
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceLighting, SurfaceVertexInput, SurfaceVertex, surfaceVertex}
fn deform_vertex(input : SurfaceVertexInput) -> SurfaceVertex { return surfaceVertex(input); }
fn evaluate_surface(input : SurfaceInput) -> SurfaceData {
  return SurfaceData(vec3<f32>(0.5), input.vertexNormalWS, 0.0, 1.0, vec3<f32>(0.0), 1.0, 1.0, 0.0, 0.0);
}
fn finish_surface(input : SurfaceInput, surface : SurfaceData, lighting : SurfaceLighting) -> vec3<f32> {
  return lighting.color;
}
`,
    );
    const draft = await createMaterialPackCooker([root]).cook({
      guid: 'd870824b-928f-401a-8d77-a83a92ec0fe2',
      source: standardSurfaceAsset({ module, parameters: [] }, new MeshStandardMaterial(), {}),
      publication: 'templates',
    });
    const publication = validateMaterialTemplatePublication(
      (draft.payload as { template: unknown }).template,
    ).unwrap();
    const bytes = draft.artifacts[publication.sourceArtifact.path]?.bytes;
    if (bytes === undefined) throw new Error('Missing Surface template source');
    const { engine } = readMaterialTemplateSources(
      bytes,
      publication.sourceArtifact.digest,
    ).unwrap();
    return Object.fromEntries(Object.entries(engine).filter(([path]) => !(path in stock)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
