import { parseImage } from '@forgeax/engine-image/parse-image';
import { meshIrToMeshAsset, parseGlb } from '@forgeax/engine-gltf';
import { definePack } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok, type TextureAsset } from '@forgeax/engine/types';
import hair from './generated/hair.glb?bytes';
import head from './generated/head.glb?bytes';
import eyes from './generated/eyes.glb?bytes';
import lashes from './generated/lashes.glb?bytes';
import headColor from './generated/head.png?bytes';
import eyeColor from './generated/eye.png?bytes';
import { HAIR_STUDY_PACKAGE_ID, hairStudyGuid } from '../src/surface-standard-evidence-identity';

function texture(bytes: Uint8Array): TextureAsset {
  const image = parseImage(bytes, 'image/png').unwrap();
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: image.width, height: image.height } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'generate' },
    data: image.bytes,
  };
}

async function mesh(bytes: Uint8Array, name: string) {
  const gltf = (await parseGlb(Uint8Array.from(bytes).buffer, name)).unwrap();
  return meshIrToMeshAsset(gltf.meshes).unwrap();
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: HAIR_STUDY_PACKAGE_ID,
  name: 'Yuksel wWavy research study',
  build: async () => {
    const pigment = { baseColor: [0.2, 0.077, 0.036, 1] as const, roughness: 0.43 };
    return ok({
      'mesh/hair': await mesh(hair, 'hair.glb'),
      'mesh/head': await mesh(head, 'head.glb'),
      'mesh/eyes': await mesh(eyes, 'eyes.glb'),
      'mesh/lashes': await mesh(lashes, 'lashes.glb'),
      'texture/head': texture(headColor),
      'texture/eyes': texture(eyeColor),
      'material/head': Materials.standard({
        baseColor: '#ffffff',
        baseColorTexture: hairStudyGuid('texture/head'),
        roughness: 0.67,
      }),
      'material/eyes': Materials.standard({
        baseColor: '#ffffff',
        baseColorTexture: hairStudyGuid('texture/eyes'),
        roughness: 0.28,
      }),
      'material/lashes': Materials.standard({ baseColor: '#352827', roughness: 0.72 }),
      'material/hair-study': Materials.surface({ shadingModel: 'hair', ...pigment }),
      'material/hair-study-base': Materials.surface({
        shadingModel: 'default-lit',
        ...pigment,
        anisotropyStrength: 0.9,
        renderState: { cullMode: 'none' },
      }),
      'material/hair-study-no-backlit': {
        kind: 'material' as const,
        parent: hairStudyGuid('material/hair-study'),
        values: { backlit: 0 },
      },
    });
  },
});
