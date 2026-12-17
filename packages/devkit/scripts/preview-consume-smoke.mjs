import assert from 'node:assert/strict';

for (const kind of ['material', 'mesh', 'texture', 'vfx']) {
  const entry = await import(`@forgeax/engine-devkit/preview/${kind}`);
  const contribution = entry[`${kind}Preview`];
  assert.equal(entry.default.name, `forgeax-preview-${kind}`);
  assert.equal(typeof entry.default.apply, 'function');
  assert.equal(contribution.descriptor.id, `asset.${kind}.preview`);
  assert.equal(contribution.descriptor.realm, 'host');
}
console.log('[preview] native plugin tool consumer smoke: PASS');
