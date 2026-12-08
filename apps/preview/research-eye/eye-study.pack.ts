import { parseImage } from '@forgeax/engine-image/parse-image';
import { meshIrToMeshAsset, parseGlb } from '@forgeax/engine-gltf';
import { definePack } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok, type TextureAsset } from '@forgeax/engine/types';
import eye from './generated/eye.glb?bytes';
import lids from './generated/lids.glb?bytes';
import eyeColor from './generated/eye.png?bytes';
import skin from './generated/lids.png?bytes';
import { EYE_STUDY_PACKAGE_ID, eyeStudyGuid } from '../src/surface-standard-evidence-identity';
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
  packageId: EYE_STUDY_PACKAGE_ID,
  name: 'U2Eyes eye region',
  build: async () => {
    const optics = { baseColor: '#ffffff', baseColorTexture: eyeStudyGuid('texture/eye'), ior: 1.336, roughness: 0.16 } as const;
    return ok({
      'mesh/eye': await mesh(eye, 'eye.glb'), 'mesh/lids': await mesh(lids, 'lids.glb'),
      'texture/eye': texture(eyeColor), 'texture/lids': texture(skin),
      'material/lids': Materials.standard({ baseColor: '#ffffff', baseColorTexture: eyeStudyGuid('texture/lids'), roughness: 0.65 }),
      'material/eye-study': Materials.surface({ shadingModel: 'eye', ...optics, irisRegion: [0.5, 0.5, 0.1414] }),
      'material/eye-study-zero': { kind: 'material' as const, parent: eyeStudyGuid('material/eye-study'), values: { irisDepth: 0 } },
      'material/eye-study-base': Materials.surface({ shadingModel: 'default-lit', ...optics }),
    });
  },
});
