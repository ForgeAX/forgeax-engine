import materialsPack from '../assets/materials/sea-materials.pack.ts';
import scenePack from '../assets/world/sea-scene.pack.ts';
import { assetGuid, guidText } from '../assets/shared/asset-refs.ts';
import { PACKAGE_IDS } from '../assets/shared/package-ids.ts';

const built = materialsPack.build();
if (!built.ok) {
  console.log('materials pack build FAILED', JSON.stringify(built.error));
  process.exit(1);
}
const keys = Object.keys(built.value);
const fpKeys = keys.filter((k) => k.includes('fp_'));
console.log('materials outputs total =', keys.length);
console.log('fp_* outputs =', JSON.stringify(fpKeys));

for (const key of ['material/fp_skin', 'material/fp_skin_palm', 'material/fp_skin_dorsal', 'material/fp_nail']) {
  const mat = built.value[key];
  console.log(
    key,
    'exists=' + (key in built.value),
    'values=' + JSON.stringify(mat?.values?.baseColor ?? mat?.values ?? null),
  );
}

const sceneBuilt = scenePack.build();
if (!sceneBuilt.ok) {
  console.log('scene pack build FAILED', JSON.stringify(sceneBuilt.error));
  process.exit(1);
}
const scene = sceneBuilt.value['scene/sea-fishing'];
const ents = Object.keys(scene.entities).filter((k) => k.startsWith('fp_'));
console.log('scene fp_* entities =', ents.length);
const sample = ents.slice(0, 4).map((k) => {
  const e = scene.entities[k];
  return { key: k, mats: e.components.MeshRenderer?.materials };
});
console.log('sample entities', JSON.stringify(sample, null, 1));

const expectedSkin = guidText(assetGuid(PACKAGE_IDS.materials, 'material/fp_skin'));
const expectedPalm = guidText(assetGuid(PACKAGE_IDS.materials, 'material/fp_skin_palm'));
console.log('expected fp_skin guid =', expectedSkin);
console.log('expected fp_skin_palm guid =', expectedPalm);
