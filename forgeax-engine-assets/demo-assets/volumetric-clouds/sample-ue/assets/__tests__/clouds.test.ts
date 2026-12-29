import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadScriptablePack } from '@forgeax/engine/pack/source-node';
import { deriveTextureLayout, type TextureAsset } from '@forgeax/engine/types';
import { test } from 'vitest';
import { ueCloudKeys } from '../identity.ts';
import { ueCloudParameters, ueCloudRefs, ueCloudBalanced, ueCloudCompressed, ueCloudWeather } from '../references.ts';

const role = {
  T_CloudPattern:'pattern',T_CloudMask:'mask',T_Profile_08:'profile',
  DefaultVolumeTexture:'defaultVolume',Black_1x1_EXR_Texture:'black',
  VT_PerlinWorley_Balanced:'noise',VT_PerlinWorley_Comp:'noiseCompressed',VT_Lightning:'lightning',
  FastBlueNoise_scalar_128x128x64:'blueNoise',FastBlueNoise_scalar_128x128x8:'blueNoiseMobile',
} as const;

test('cold-builds all platform mip chains and the original unquantized volume',async()=>{
  const loaded=await loadScriptablePack(fileURLToPath(new URL('../sample-ue-standard.pack.ts',import.meta.url)));
  if (!loaded.ok) throw loaded.error;
  const built=await loaded.value.build({packageId:loaded.value.packageId,values:{},
    readByGuid:async()=>{throw new Error('Unexpected outside dependency');}});
  if (!built.ok) throw built.error;
  const rows=built.value;
  assert.deepEqual(Object.keys(rows).sort(),Object.values(ueCloudKeys).sort());
  const provenance=JSON.parse(await readFile(new URL('../../provenance.json',import.meta.url),'utf8'));
  for (const [name,key] of Object.entries(role)) {
    const record=provenance.textures[name];
    const asset=rows[ueCloudKeys[key]] as TextureAsset;
    assert.equal(asset.kind,'texture');
    assert.equal(asset.colorSpace,record.colorSpace);
    assert.equal(createHash('sha256').update(asset.data).digest('hex'),record.packedSHA256);
    const layout=deriveTextureLayout({...asset,actualByteLength:asset.data.length}).unwrap();
    assert.equal(layout.levels.length,record.levels);
    const first=layout.levels[0];
    assert.deepEqual([first?.width,first?.height,first?.imagesPerMip],record.platformSize);
  }
  const source=rows[ueCloudKeys.noiseSource] as TextureAsset;
  assert.equal(source.format,'rgba16float');
  assert.equal(source.data.length,128**3*8);
  assert.equal(createHash('sha256').update(source.data).digest('hex'),
    provenance.textures.VT_PerlinWorley_Balanced.sourceSHA256);
  assert.equal((rows[ueCloudKeys.noise] as TextureAsset).format,'rgba8unorm-srgb');
  assert.equal((rows[ueCloudKeys.noiseCompressed] as TextureAsset).format,'bc3-rgba-unorm');
  assert.equal((rows[ueCloudKeys.lightning] as TextureAsset).format,'rgba8unorm-srgb');
});

test('keeps material defaults, instance selections and the controller weather keys distinct',()=>{
  assert.equal(ueCloudRefs.material.$asset,'2633e476-6b24-53de-bb5d-bde28fa24b96');
  assert.equal(Object.keys(ueCloudParameters).length,29);
  assert.equal(ueCloudParameters.Noise_Texture3D.default,ueCloudRefs.defaultVolume.$asset);
  assert.equal(ueCloudParameters.UseNoise3.default,false);
  assert.equal(ueCloudBalanced.Noise_Texture3D,ueCloudRefs.noise.$asset);
  assert.equal(ueCloudCompressed.Noise_Texture3D,ueCloudRefs.noiseCompressed.$asset);
  assert.deepEqual(ueCloudWeather.map(x=>x.hour),[7.4,12,15.6,18.35,22]);
  for (const {values} of ueCloudWeather) {
    assert.equal(Object.keys(values).length,13);
    assert.ok(Object.keys(values).every(name=>Object.hasOwn(ueCloudParameters,name)));
  }
  assert.deepEqual(ueCloudWeather[1].values.Noise2_Coordinates,[30,30,37.5,-6]);
  assert.equal(ueCloudWeather[1].values.Noise_Strength[1],0.055);
});
