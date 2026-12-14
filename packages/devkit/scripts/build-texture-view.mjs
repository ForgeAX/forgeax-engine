import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createTextureViewMaterial } from '@forgeax/engine-app/texture-view';
const root = new URL('../', import.meta.url);
const source = await readFile(new URL('src/preview/texture-view.wgsl', root), 'utf8');
const output = new URL('dist/texture-view/', root);
await mkdir(output, { recursive: true });
for (const [dimension, packageId] of Object.entries({
  '2d': '019e7600-0000-7000-8000-000000000001',
  '2d-array': '019e7600-0000-7000-8000-000000000002',
  '3d': '019e7600-0000-7000-8000-000000000003',
})) {
  const name = dimension.replaceAll('-', '_');
  const load = dimension === '2d' ? 'textureLoad(sourceTexture, p, mip)'
    : dimension === '2d-array' ? 'textureLoad(sourceTexture, p, layer, mip)'
    : 'textureLoad(sourceTexture, vec3<i32>(p, layer), mip)';
  const depth = dimension === '3d' ? 'f32(textureDimensions(sourceTexture, mip).z)' : dimension === '2d-array' ? 'f32(textureNumLayers(sourceTexture))' : '1.0';
  await writeFile(new URL(`${dimension}.wgsl`, output), source.replaceAll('__DIMENSION__', name).replace('__LOAD__', load).replace('__DEPTH__', depth));
  const pack = {
    schemaVersion: '3.0.0',
    packageId,
    assets: {
      [`${dimension}.wgsl`]: { kind: 'material', payload: createTextureViewMaterial(dimension), refs: [] },
    },
  };
  await writeFile(new URL(`${dimension}.pack.json`, output), JSON.stringify(pack, null, 2) + '\n');
}
