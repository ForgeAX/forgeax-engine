import { parseImage } from '@forgeax/engine-image/parse-image';
import { meshIrToMeshAsset, parseGlb } from '@forgeax/engine-gltf';
import { definePack } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok, type SubsurfaceProfileAsset, type TextureAsset } from '@forgeax/engine/types';
import albedo from '../../../forgeax-engine-assets/threejs/lee-perry-smith/albedo.png?bytes';
import normal from '../../../forgeax-engine-assets/threejs/lee-perry-smith/normal.png?bytes';
import scan from '../../../forgeax-engine-assets/threejs/lee-perry-smith/LeePerrySmith.glb?bytes';
import { HEAD_STUDY_PACKAGE_ID, headStudyGuid } from '../src/surface-standard-evidence-identity';

function scanTexture(bytes: Uint8Array, srgb: boolean): TextureAsset {
  const { width, height, bytes: data } = parseImage(bytes, 'image/png').unwrap();
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width, height } },
    format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
    colorSpace: srgb ? 'srgb' : 'linear',
    mips: { kind: 'none' },
    data,
  };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: HEAD_STUDY_PACKAGE_ID,
  name: 'Lee Perry-Smith skin study',
  build: async () => {
    const doc = (await parseGlb(Uint8Array.from(scan).buffer, 'LeePerrySmith.glb')).unwrap();
    const base = {
      baseColor: [1, 1, 1, 1] as const,
      baseColorTexture: headStudyGuid('texture/head-albedo'),
      normalTexture: headStudyGuid('texture/head-normal'),
      roughness: 0.43,
      metallic: 0,
    };
    const skin: SubsurfaceProfileAsset = {
      kind: 'subsurface-profile',
      surfaceAlbedo: [0.8, 0.41, 0.28],
      meanFreePathMm: [2.8, 0.85, 0.45],
    };
    return ok({
      'mesh/head': meshIrToMeshAsset(doc.meshes).unwrap(),
      'profile/skin': skin,
      'texture/head-albedo': scanTexture(albedo, true),
      'texture/head-normal': scanTexture(normal, false),
      'material/studio-head-off': Materials.surface({ ...base, shadingModel: 'default-lit' }),
      'material/studio-head-preintegrated': Materials.surface({
        ...base,
        shadingModel: 'preintegrated-skin',
        subsurfaceColor: [0.8, 0.32, 0.18],
        subsurfaceOpacity: 0.35,
      }),
      'material/studio-head-zero': Materials.surface({
        ...base,
        shadingModel: 'preintegrated-skin',
        subsurfaceColor: [0, 0, 0],
        subsurfaceOpacity: 0.35,
      }),
      'material/studio-head-profile': Materials.surface({
        ...base,
        shadingModel: 'subsurface-profile',
        profile: headStudyGuid('profile/skin'),
      }),
    });
  },
});
