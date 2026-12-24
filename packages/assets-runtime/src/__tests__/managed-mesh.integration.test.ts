import {
  buildMeshCollision,
  copyMeshAttribute,
  createBoxGeometry,
  deriveVertexLayoutProjection,
  meshAttributeChannels,
  meshAttributeLayout,
  packMeshBin,
  packVertexAttributes,
  prepareMeshData,
} from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import type { AssetHandle, MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { AssetRegistry } from '../asset-registry';
import { adoptWithMeshRanges, runtimeAssets } from '../internal/runtime-assets';
import type { MeshRange } from '../runtime-mesh';
import { publishRuntimeAssets } from './fixtures/runtime-publication';

it('owns numeric Mesh defaults and LODs and retains the old closure only while fixed work holds it', () => {
  const assets = new AssetRegistry();
  const geometry = createBoxGeometry(2, 2, 2).unwrap();
  const material = assets
    .create({
      kind: 'material',
      passes: [{ name: 'main', program: { module: 'forgeax::standard' } }],
      values: { roughness: 0.2 },
    })
    .unwrap();
  const lower = assets.create(geometry).unwrap();
  const root = assets
    .create({
      ...geometry,
      materialSlots: [{ slotName: 'surface', defaultMaterial: material }],
      lods: [{ mesh: lower, screenSize: 0.5 }],
    })
    .unwrap();
  expect(runtimeAssets(assets).dependencies(root).unwrap()).toEqual([material, lower]);
  const snapshot = assets.snapshot(root).unwrap();
  assets.release(material).unwrap();
  assets.release(lower).unwrap();
  assets.update(material, { values: { roughness: 0.8 } }).unwrap();
  expect(snapshot.read<MaterialAsset>(material).unwrap().values?.roughness).toBe(0.2);
  assets.replace(root, geometry).unwrap();
  expect(runtimeAssets(assets).dependencies(root).unwrap()).toEqual([]);
  expect(snapshot.read<MeshAsset>(root).unwrap().lods?.[0]?.mesh).toBe(lower);
  snapshot.dispose();
  expect(assets.read(lower).ok).toBe(false);
  expect(assets.read(material).ok).toBe(false);
  assets.dispose();
});

it('rejects foreign, mistyped and cyclic Mesh dependencies before changing content or version', () => {
  const assets = new AssetRegistry();
  const other = new AssetRegistry();
  const geometry = createBoxGeometry(1, 1, 1).unwrap();
  const root = assets.create(geometry).unwrap();
  const lower = assets.create({ ...geometry, lods: [{ mesh: root, screenSize: 0.5 }] }).unwrap();
  const foreign = other.create(geometry).unwrap();
  const observer = assets.observe().unwrap();
  for (const mesh of [lower, root, foreign])
    expect(assets.update(root, { lods: [{ mesh, screenSize: 0.5 }] }).ok).toBe(false);
  expect(
    assets.update(root, {
      materialSlots: [
        { slotName: 'invalid', defaultMaterial: lower as unknown as AssetHandle<'material'> },
      ],
    }).ok,
  ).toBe(false);
  expect(assets.read(root).unwrap().lods).toBeUndefined();
  expect(observer.read().unwrap().changes).toHaveLength(0);
  observer.dispose();
  assets.dispose();
  other.dispose();
});

it('links a loaded source Mesh closure once and keeps runtime references out of Pack encoding', async () => {
  const assets = new AssetRegistry();
  const geometry = createBoxGeometry(1, 1, 1).unwrap();
  const materialGuid = AssetGuid.random();
  const lowerGuid = AssetGuid.random();
  const rootGuid = AssetGuid.random();
  const source = {
    ...geometry,
    materialSlots: [{ slotName: 'surface', defaultMaterial: materialGuid }],
    lods: [{ mesh: lowerGuid, screenSize: 0.5 }],
  };
  expect(prepareMeshData(source, 'source').ok).toBe(true);
  expect(packMeshBin(source, 'source').ok).toBe(false);
  expect(
    packMeshBin(source, 'source', [AssetGuid.format(materialGuid), AssetGuid.format(lowerGuid)]).ok,
  ).toBe(true);
  publishRuntimeAssets(assets, [
    {
      guid: AssetGuid.format(materialGuid),
      asset: {
        kind: 'material',
        passes: [{ name: 'main', program: { module: 'forgeax::standard' } }],
        values: {},
      },
    },
    { guid: AssetGuid.format(lowerGuid), asset: geometry },
    {
      guid: AssetGuid.format(rootGuid),
      asset: {
        ...source,
        materialSlots: [
          { slotName: 'surface', defaultMaterial: AssetGuid.format(materialGuid) as never },
        ],
        lods: [{ mesh: 1 as never, screenSize: 0.5 }],
      },
      refs: [AssetGuid.format(materialGuid), AssetGuid.format(lowerGuid)],
    },
  ]);
  const root = (await assets.load(rootGuid, 'mesh')).unwrap();
  const accepted = assets.read(root).unwrap();
  expect(typeof accepted.materialSlots[0]?.defaultMaterial).toBe('number');
  expect(typeof accepted.lods?.[0]?.mesh).toBe('number');
  expect(runtimeAssets(assets).dependencies(root).unwrap()).toHaveLength(2);
  expect(prepareMeshData(accepted, 'runtime').ok).toBe(true);
  expect(packMeshBin(accepted, 'runtime').ok).toBe(false);
  assets.dispose();
});

it.each([
  'uint16',
  'uint32',
] as const)('writes %s index ranges atomically and preserves fixed geometry', (format) => {
  const assets = new AssetRegistry();
  const mesh = createBoxGeometry(2, 2, 2).unwrap();
  const indices = format === 'uint16' ? new Uint16Array([0, 1, 2]) : new Uint32Array([0, 1, 2]);
  const handle = assets
    .create({
      ...mesh,
      indices,
      submeshes: [
        {
          ...mesh.submeshes[0],
          indexOffset: 0,
          indexCount: 3,
          vertexCount: 24,
          materialSlot: 0,
          topology: 'triangle-list',
        },
      ],
    })
    .unwrap();
  const snapshot = assets.snapshot(handle).unwrap();
  const observer = assets.observe().unwrap();
  const values = format === 'uint16' ? new Uint16Array([3]) : new Uint32Array([3]);
  assets.writeRange(handle, { first: 2, indices: values }).unwrap();
  values.fill(99);
  expect(assets.read(handle).unwrap().indices).toEqual(
    format === 'uint16' ? new Uint16Array([0, 1, 3]) : new Uint32Array([0, 1, 3]),
  );
  expect(snapshot.read<MeshAsset>(handle).unwrap().indices).toEqual(indices);
  const batch = observer.read().unwrap();
  expect(batch.changes[0]?.ranges).toEqual([
    {
      path: ['indices'],
      byteOffset: 2 * values.BYTES_PER_ELEMENT,
      byteLength: values.BYTES_PER_ELEMENT,
    },
  ]);
  batch.accept();
  expect(assets.writeRange(handle, { first: 1, indices: values }).ok).toBe(false);
  expect(assets.writeRange(handle, { first: 3, indices: values }).ok).toBe(false);
  expect(
    assets.writeRange(handle, {
      first: 0,
      indices: format === 'uint16' ? new Uint32Array([1]) : new Uint16Array([1]),
    }).ok,
  ).toBe(false);
  expect(observer.read().unwrap().changes).toHaveLength(0);
  observer.dispose();
  snapshot.dispose();
  assets.dispose();
});

it('publishes channel edits with matching interleaving, conservative bounds and fixed old content', () => {
  const assets = new AssetRegistry();
  const handle = assets.create(createBoxGeometry(2, 2, 2).unwrap()).unwrap();
  const snapshot = assets.snapshot(handle).unwrap();
  const mesh = assets.read(handle).unwrap();
  const attributes = meshAttributeChannels(mesh);
  const positions = attributes.position as Float32Array;
  for (let i = 0; i < positions.length; i += 3) positions[i] = (positions[i] ?? 0) + 10;
  assets.update(handle, { attributes }).unwrap();
  const current = assets.read(handle).unwrap();
  expect(prepareMeshData(current, 'test').ok).toBe(true);
  expect((copyMeshAttribute(current, 'position') as Float32Array)[0]).toBe(positions[0]);
  expect(current.aabb?.[3]).toBe(11);
  positions.fill(999);
  expect((copyMeshAttribute(assets.read(handle).unwrap(), 'position') as Float32Array)[0]).not.toBe(
    999,
  );
  expect(snapshot.read<MeshAsset>(handle).unwrap().aabb?.[3]).toBe(1);
  expect(snapshot.matchesCurrent()).toBe(false);
  snapshot.dispose();
  assets.dispose();
});

it('derives canonical channels from complete interleaved edits and rejects contradictory inputs atomically', () => {
  const assets = new AssetRegistry();
  const handle = assets.create(createBoxGeometry(2, 2, 2).unwrap()).unwrap();
  const mesh = assets.read(handle).unwrap();
  const layout = deriveVertexLayoutProjection(mesh.attributes);
  const position = layout.attributes.find((attribute) => attribute.key === 'position');
  if (position === undefined) throw new Error('missing position');
  mesh.vertices[position.offset / 4] = 5;
  assets.update(handle, { vertices: mesh.vertices }).unwrap();
  const current = assets.read(handle).unwrap();
  expect((copyMeshAttribute(current, 'position') as Float32Array)[0]).toBe(5);
  expect(prepareMeshData(current, 'test').ok).toBe(true);
  const observer = assets.observe().unwrap();
  expect(assets.update(handle, { vertices: mesh.vertices, attributes: mesh.attributes }).ok).toBe(
    false,
  );
  expect(observer.read().unwrap().changes).toHaveLength(0);
  expect((copyMeshAttribute(assets.read(handle).unwrap(), 'position') as Float32Array)[0]).toBe(5);
  current.vertices[position.offset / 4] = Infinity;
  expect(assets.replace(handle, current).ok).toBe(false);
  expect(assets.create(current).ok).toBe(false);
  expect(observer.read().unwrap().changes).toHaveLength(0);
  assets.dispose();
});

it('commits attribute and interleaved ranges at one revision without changing untouched buffer identities', () => {
  const assets = new AssetRegistry();
  const handle = assets.create(createBoxGeometry(2, 2, 2).unwrap()).unwrap();
  const records = runtimeAssets(assets);
  const original = records.borrow<MeshAsset>(handle).unwrap();
  const vertices = original.vertices;
  const attributes = original.attributes;
  const positions = attributes.position;
  const normals = attributes.normal;
  const before = records.version(handle).unwrap();
  const snapshot = assets.snapshot(handle).unwrap();
  const observer = assets.observe().unwrap();
  const values = Float32Array.of(4, 5, 6, 7, 8, 9);
  assets.writeRange(handle, { attribute: 'position', first: 1, values }).unwrap();
  values.fill(99);
  const current = records.borrow<MeshAsset>(handle).unwrap();
  expect(current.vertices).toBe(vertices);
  expect(current.attributes).toBe(attributes);
  expect(current.attributes.position).toBe(positions);
  expect(current.attributes.normal).toBe(normals);
  expect(copyMeshAttribute(current, 'position')?.slice(3, 9)).toEqual(
    Float32Array.of(4, 5, 6, 7, 8, 9),
  );
  expect(current.aabb).toEqual(Float32Array.of(-1, -1, -1, 7, 8, 9));
  expect(prepareMeshData(current, 'range').ok).toBe(true);
  expect(records.version(handle).unwrap()).toBe(before + 1);
  expect(snapshot.read<MeshAsset>(handle).unwrap().aabb).toEqual(
    Float32Array.of(-1, -1, -1, 1, 1, 1),
  );
  const changes = observer.read().unwrap().changes;
  expect(changes).toHaveLength(1);
  const layout = deriveVertexLayoutProjection(attributes);
  expect(changes[0]?.ranges).toEqual([
    {
      path: ['vertices'],
      byteOffset: layout.arrayStride,
      byteLength: layout.arrayStride + 12,
      rowBytes: 12,
      byteStride: layout.arrayStride,
    },
  ]);
  snapshot.dispose();
  observer.dispose();
  assets.dispose();
});

it('rejects invalid mesh ranges before either representation or its revision changes', () => {
  const assets = new AssetRegistry();
  const handle = assets.create(createBoxGeometry(2, 2, 2).unwrap()).unwrap();
  const before = assets.read(handle).unwrap();
  const observer = assets.observe().unwrap();
  for (const input of [
    { attribute: 'position', first: -1, values: Float32Array.of(1, 2, 3) },
    { attribute: 'position', first: 0.5, values: Float32Array.of(1, 2, 3) },
    { attribute: 'position', first: 999, values: Float32Array.of(1, 2, 3) },
    { attribute: 'position', first: 0, values: Float32Array.of(1, 2) },
    { attribute: 'position', first: 0, values: Float32Array.of(1, NaN, 3) },
    { attribute: 'position', first: 0, values: new Uint16Array([1, 2, 3]) },
    { attribute: 'uv7', first: 0, values: Float32Array.of(1, 2) },
  ]) {
    expect(assets.writeRange(handle, input as MeshRange)).toMatchObject({
      ok: false,
      error: { code: 'asset-invalid-value' },
    });
    expect(assets.read(handle).unwrap()).toEqual(before);
    expect(observer.read().unwrap().changes).toHaveLength(0);
  }
  assets
    .writeRange(handle, { attribute: 'position', first: 0, values: new Float32Array() })
    .unwrap();
  expect(observer.read().unwrap().changes).toHaveLength(0);
  observer.dispose();
  assets.dispose();
});

it('writes a small range in a large mesh within bounded candidate headroom', () => {
  const count = 100_000;
  const attributes = { position: new Float32Array(count * 3) };
  const assets = new AssetRegistry({ limits: { maxBytes: count * 24 + 4096 } });
  const handle = assets
    .create({
      kind: 'mesh',
      vertices: new Float32Array(count * 3),
      attributes,
      submeshes: [
        {
          indexOffset: 0,
          indexCount: 0,
          vertexCount: count,
          topology: 'point-list',
          materialSlot: 0,
        },
      ],
      materialSlots: [{ slotName: 'Default' }],
    })
    .unwrap();
  const before = runtimeAssets(assets).inspect().bytes;
  assets
    .writeRange(handle, {
      attribute: 'position',
      first: count - 1,
      values: Float32Array.of(10, 20, 30),
    })
    .unwrap();
  const current = runtimeAssets(assets).borrow<MeshAsset>(handle).unwrap();
  expect(current.vertices.slice(-3)).toEqual(Float32Array.of(10, 20, 30));
  expect(current.aabb?.[5]).toBe(30);
  expect(runtimeAssets(assets).inspect().bytes).toBe(before);
  assets.dispose();
});

it('preserves ArrayBuffer channel storage through validation and range writes', () => {
  const assets = new AssetRegistry();
  const source = createBoxGeometry(2, 2, 2).unwrap();
  const position = (source.attributes.position as Float32Array).slice().buffer;
  const handle = assets
    .create({ ...source, attributes: { ...source.attributes, position } })
    .unwrap();
  new Float32Array(position).fill(999);
  const snapshot = assets.snapshot(handle).unwrap();
  assets
    .writeRange(handle, { attribute: 'position', first: 0, values: Float32Array.of(5, 6, 7) })
    .unwrap();
  const current = assets.read(handle).unwrap();
  expect(current.attributeStorage).toBe('interleaved');
  expect(current.attributes.position?.byteLength).toBe(0);
  expect(copyMeshAttribute(current, 'position')?.slice(0, 3)).toEqual(Float32Array.of(5, 6, 7));
  expect(copyMeshAttribute(snapshot.read<MeshAsset>(handle).unwrap(), 'position')).toEqual(
    source.attributes.position,
  );
  snapshot.dispose();
  assets.dispose();
});

it('commits interleaved rows, indices and attribute ranges of one mesh at one revision', () => {
  const assets = new AssetRegistry();
  const handle = assets.create(createBoxGeometry(2, 2, 2).unwrap()).unwrap();
  const records = runtimeAssets(assets);
  const original = records.borrow<MeshAsset>(handle).unwrap();
  const layout = deriveVertexLayoutProjection(original.attributes);
  const floats = layout.arrayStride / 4;
  const before = records.version(handle).unwrap();
  const observer = assets.observe().unwrap();
  // Two complete rows copied from vertices 4 and 5, with the first moved outward.
  const rows = original.vertices.slice(4 * floats, 6 * floats);
  rows[0] = 3;
  const indices =
    original.indices instanceof Uint16Array ? Uint16Array.of(1, 1, 1) : Uint32Array.of(1, 1, 1);
  assets
    .writeRange(handle, [
      { first: 1, vertices: rows },
      { first: 0, indices },
      { attribute: 'normal', first: 0, values: Float32Array.of(0, 1, 0) },
    ])
    .unwrap();
  const current = records.borrow<MeshAsset>(handle).unwrap();
  expect(records.version(handle).unwrap()).toBe(before + 1);
  expect(current.vertices.slice(floats, 3 * floats)).toEqual(rows);
  expect((copyMeshAttribute(current, 'position') as Float32Array)[3]).toBe(3);
  expect(Array.from(current.indices?.slice(0, 3) ?? [])).toEqual([1, 1, 1]);
  expect(Array.from((copyMeshAttribute(current, 'normal') as Float32Array).slice(0, 3))).toEqual([
    0, 1, 0,
  ]);
  expect(current.aabb?.[3]).toBe(3);
  expect(prepareMeshData(current, 'range').ok).toBe(true);
  const changes = observer.read().unwrap().changes;
  expect(changes).toHaveLength(1);
  expect(changes[0]?.fields).toEqual(['aabb']);
  expect(changes[0]?.ranges.map((range) => range.path.join('.'))).toEqual(
    expect.arrayContaining(['vertices', 'indices']),
  );
  // One invalid member refuses the whole list without changing any byte.
  const refused = assets.writeRange(handle, [
    { first: 0, indices },
    { first: 23, vertices: rows },
  ]);
  expect(refused.ok).toBe(false);
  expect(records.version(handle).unwrap()).toBe(before + 1);
  expect(assets.writeRange(handle, []).ok).toBe(true);
  expect(records.version(handle).unwrap()).toBe(before + 1);
  observer.dispose();
  assets.dispose();
});

it('adopts mesh ranges at the same boundary as other prepared assets', () => {
  const assets = new AssetRegistry({ limits: { maxRanges: 2 } });
  const original = createBoxGeometry(2, 2, 2).unwrap();
  const first = assets.create(original).unwrap();
  const second = assets.create(original).unwrap();
  const observer = assets.observe().unwrap();
  const before = runtimeAssets(assets).currentRevision;
  const apply = (secondPosition: number) =>
    adoptWithMeshRanges(
      assets,
      () => assets.create(original),
      () => [
        {
          handle: first,
          input: [{ attribute: 'position', first: 0, values: Float32Array.of(3, 4, 5) }],
        },
        {
          handle: second,
          input: [
            { attribute: 'position', first: 0, values: Float32Array.of(secondPosition, 0, 0) },
          ],
        },
      ],
    );
  try {
    expect(apply(NaN).ok).toBe(false);
    expect(runtimeAssets(assets).currentRevision).toBe(before);
    expect(assets.read(first).unwrap().vertices).toEqual(original.vertices);
    expect(observer.read().unwrap().changes).toEqual([]);

    const third = apply(6).unwrap();
    const changes = observer.read().unwrap().changes;
    expect(changes.map((change) => change.handle)).toEqual(
      expect.arrayContaining([first, second, third]),
    );
    expect(new Set(changes.map((change) => change.revision)).size).toBe(1);
    expect(copyMeshAttribute(assets.read(first).unwrap(), 'position')?.[0]).toBe(3);
    expect(copyMeshAttribute(assets.read(second).unwrap(), 'position')?.[0]).toBe(6);
  } finally {
    observer.dispose();
    assets.dispose();
  }
});

it('edits split vertex storage in place while reporting the canonical ranges', () => {
  const assets = new AssetRegistry();
  const mesh = createBoxGeometry(2, 2, 2).unwrap();
  const position = mesh.attributes.position as Float32Array;
  const storage = packVertexAttributes(
    mesh.attributes,
    position.length / 3,
    'static-streams',
  ).unwrap();
  const handle = assets
    .create({
      ...mesh,
      attributeStorage: 'static-streams',
      attributes: meshAttributeLayout(mesh.attributes),
      vertices: storage.vertices,
    })
    .unwrap();
  const records = runtimeAssets(assets);
  const original = records.borrowMeshForPresentation(handle).unwrap();
  const observer = assets.observe().unwrap();
  const stride = deriveVertexLayoutProjection(mesh.attributes).arrayStride;
  const rows = mesh.vertices.slice(0, stride / 4);
  rows[0] = 31;
  const positions = Float32Array.of(41, 42, 43, 44, 45, 46);
  try {
    for (const first of [position.length, 1]) {
      const result = adoptWithMeshRanges(
        assets,
        () => assets.revision(handle),
        () => [
          {
            handle,
            input: [
              { first: 0, vertices: rows },
              { attribute: 'position', first, values: positions },
            ],
          },
        ],
      );
      expect(result.ok).toBe(first === 1);
      const live = records.borrowMeshForPresentation(handle).unwrap();
      expect(live.vertices).toBe(original.vertices);
      expect(live.attributeStorage).toBe('static-streams');
      if (!result.ok) expect(copyMeshAttribute(live, 'position')).toEqual(position);
    }
    const changes = observer.read().unwrap().changes;
    expect(changes).toHaveLength(1);
    expect(changes[0]?.ranges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: ['vertices'],
          byteOffset: stride,
          byteStride: stride,
          rowBytes: 12,
        }),
      ]),
    );
    const canonical = mesh.vertices.slice();
    canonical.set(rows);
    canonical.set(positions.subarray(0, 3), stride / 4);
    canonical.set(positions.subarray(3), stride / 2);
    assets.writeRange(handle, { first: 3, vertices: rows }).unwrap();
    canonical.set(rows, (3 * stride) / 4);
    expect(records.borrowMeshForPresentation(handle).unwrap().vertices).toBe(original.vertices);
    expect(assets.read(handle).unwrap().vertices).toEqual(canonical);
  } finally {
    observer.dispose();
    assets.dispose();
  }
});

it('keeps the presentation streams owned across canonical reads, copies and fixed captures', () => {
  const assets = new AssetRegistry();
  const records = runtimeAssets(assets);
  const mesh = createBoxGeometry(2, 2, 2).unwrap();
  const storage = packVertexAttributes(
    mesh.attributes,
    (mesh.attributes.position as Float32Array).length / 3,
    'static-streams',
  ).unwrap();
  const handle = assets
    .create({
      ...mesh,
      attributes: meshAttributeLayout(mesh.attributes),
      attributeStorage: 'static-streams',
      vertices: storage.vertices,
    })
    .unwrap();
  const live = records.borrowMeshForPresentation(handle).unwrap();
  const checkOwner = () => expect(records.borrowMeshForPresentation(handle).unwrap()).toBe(live);
  try {
    const read = assets.read(handle).unwrap();
    expect(read.attributeStorage).toBe('interleaved');
    expect(read.vertices).toEqual(mesh.vertices);
    read.vertices.fill(9);
    read.indices?.fill(0);
    checkOwner();

    const copied = assets.copy(handle).unwrap();
    checkOwner();
    const copy = records.borrowMeshForPresentation(copied).unwrap();
    expect(copy.attributeStorage).toBe('static-streams');
    expect(copy.vertices.buffer).not.toBe(live.vertices.buffer);

    const snapshot = assets.snapshot(handle).unwrap();
    const pinned = records.pin<MeshAsset>(handle).unwrap();
    const capture = records.beginContentCapture(handle).unwrap();
    checkOwner();
    const reserved = capture.inspect().reservedBytes;
    const lease = capture.step(1).unwrap();
    expect(lease).toBeDefined();
    expect(capture.inspect().copiedBytes).toBe(reserved);
    checkOwner();

    assets
      .writeRange(handle, { attribute: 'position', first: 1, values: Float32Array.of(20, 30, 40) })
      .unwrap();
    expect(records.borrowMeshForPresentation(handle).unwrap().vertices).toBe(live.vertices);
    expect(copyMeshAttribute(live, 'position')?.slice(3, 6)).toEqual(Float32Array.of(20, 30, 40));
    for (const held of [
      snapshot.read<MeshAsset>(handle).unwrap(),
      lease?.read<MeshAsset>(handle).unwrap(),
      assets.read(copied).unwrap(),
    ]) {
      expect(held?.attributeStorage).toBe('interleaved');
      expect(held?.vertices).toEqual(mesh.vertices);
      expect(held?.indices).toEqual(mesh.indices);
    }
    expect(pinned.value.attributeStorage).toBe('static-streams');
    expect(pinned.value.vertices.buffer).not.toBe(live.vertices.buffer);
    expect(pinned.value.vertices).toEqual(storage.vertices);
    expect(copyMeshAttribute(pinned.value, 'position')).toEqual(mesh.attributes.position);
    snapshot.dispose();
    pinned.dispose();
    capture.retire().unwrap().step(4).unwrap();
    expect(records.inspect().snapshotBytes).toBe(0);
  } finally {
    assets.dispose();
  }
});

it('invalidates stale cooked collision on accepted range edits while keeping failed edits atomic', () => {
  const assets = new AssetRegistry();
  const base = createBoxGeometry(2, 2, 2).unwrap();
  const collision = buildMeshCollision(base).unwrap();
  const handle = assets.createOwned({ ...base, collision }).unwrap();
  const observer = assets.observe().unwrap();
  try {
    expect(assets.read(handle).unwrap().collision).toEqual(collision);
    const revBefore = assets.revision(handle).unwrap();

    // Failed multi-range edit must keep collision, vertices, bounds and revision untouched.
    const rejected = assets.writeRange(handle, [
      { attribute: 'position', first: 0, values: Float32Array.of(3, 4, 5) },
      { attribute: 'normal', first: 0, values: Float32Array.of(0, Number.NaN, 1) },
    ]);
    expect(rejected.ok).toBe(false);
    expect(assets.revision(handle).unwrap()).toBe(revBefore);
    expect(assets.read(handle).unwrap().collision).toEqual(collision);
    expect(observer.read().unwrap().changes).toHaveLength(0);

    // Accepted range edit removes stale cooked collision atomically with the vertex write.
    assets
      .writeRange(handle, { attribute: 'position', first: 0, values: Float32Array.of(3, 4, 5) })
      .unwrap();
    const after = assets.read(handle).unwrap();
    expect(after.collision).toBeUndefined();
    expect(after.aabb?.[3]).toBe(3);
    expect(after.aabb?.[4]).toBe(4);
    expect(after.aabb?.[5]).toBe(5);
    const changes = observer.read().unwrap().changes;
    expect(changes).toHaveLength(1);
    expect(changes[0]?.fields).toEqual(expect.arrayContaining(['aabb', 'collision']));
    expect(changes[0]?.ranges).toHaveLength(1);
  } finally {
    observer.dispose();
    assets.dispose();
  }
});

it('coalesces touching strided mesh ranges, keeps disjoint regions separate, and clears superseded ranges on replace', () => {
  const assets = new AssetRegistry();
  const records = runtimeAssets(assets);
  const mesh = createBoxGeometry(2, 2, 2).unwrap();
  const originalVertices = mesh.vertices;
  const handle = assets.createOwned(mesh).unwrap();
  // createOwned adopts the caller's whole vertex buffer without copying its backing storage.
  expect(records.borrow<MeshAsset>(handle).unwrap().vertices.buffer).toBe(originalVertices.buffer);

  const observer = assets.observe().unwrap();
  const stride = deriveVertexLayoutProjection(mesh.attributes).arrayStride;
  try {
    // Two touching single-vertex position writes coalesce into one 2-vertex range,
    // while a third disjoint write stays separate.
    assets
      .writeRange(handle, { attribute: 'position', first: 1, values: Float32Array.of(2, 0, 0) })
      .unwrap();
    assets
      .writeRange(handle, { attribute: 'position', first: 2, values: Float32Array.of(3, 0, 0) })
      .unwrap();
    assets
      .writeRange(handle, { attribute: 'position', first: 10, values: Float32Array.of(4, 0, 0) })
      .unwrap();

    const batch = observer.read().unwrap();
    expect(batch.changes).toHaveLength(1);
    expect(batch.changes[0]?.ranges).toEqual([
      {
        path: ['vertices'],
        byteOffset: 1 * stride,
        byteLength: stride + 12,
        rowBytes: 12,
        byteStride: stride,
      },
      {
        path: ['vertices'],
        byteOffset: 10 * stride,
        byteLength: 12,
        rowBytes: 12,
        byteStride: stride,
      },
    ]);
    batch.accept();

    // A full replace supersedes prior pending vertex ranges and fences stale revisions.
    const staleRev = assets.revision(handle).unwrap();
    assets
      .writeRange(handle, { attribute: 'position', first: 0, values: Float32Array.of(5, 0, 0) })
      .unwrap();
    expect(assets.replaceAtRevision(handle, staleRev, createBoxGeometry(4, 4, 4).unwrap()).ok).toBe(
      false,
    );
    assets.replace(handle, createBoxGeometry(4, 4, 4).unwrap()).unwrap();
    const afterReplace = observer.read().unwrap();
    expect(afterReplace.changes).toHaveLength(1);
    expect(afterReplace.changes[0]?.fields).toContain('vertices');
    expect(afterReplace.changes[0]?.ranges).toEqual([]);
    afterReplace.accept();

    // Release frees CPU storage and rejects late edits without affecting a replacement handle.
    assets.release(handle).unwrap();
    expect(records.inspect().bytes).toBe(0);
    expect(
      assets.writeRange(handle, {
        attribute: 'position',
        first: 0,
        values: Float32Array.of(1, 2, 3),
      }).ok,
    ).toBe(false);
    const replacement = assets.createOwned(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    expect(replacement).not.toBe(handle);
    expect(assets.read(replacement).unwrap().aabb).toEqual(
      Float32Array.of(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5),
    );
  } finally {
    observer.dispose();
    assets.dispose();
  }
});

it('invalidates clusterLodRootPack on mesh geometry patch and range writes', () => {
  const assets = new AssetRegistry();
  try {
    const rootPack = new Uint8Array([0x46, 0x58, 0x43, 0x52, 1, 0, 0, 0]);
    const box = createBoxGeometry(1, 1, 1).unwrap();
    const handle = assets.create({ ...box, clusterLodRootPack: rootPack }).unwrap();
    expect(assets.read(handle).unwrap().clusterLodRootPack).toEqual(rootPack);

    const taller = createBoxGeometry(1, 2, 1).unwrap();
    assets.update(handle, { vertices: taller.vertices, attributes: taller.attributes }).unwrap();
    expect(assets.read(handle).unwrap().clusterLodRootPack).toBeUndefined();

    const rangeHandle = assets.createOwned({ ...box, clusterLodRootPack: rootPack }).unwrap();
    expect(assets.read(rangeHandle).unwrap().clusterLodRootPack).toEqual(rootPack);
    assets
      .writeRange(rangeHandle, {
        attribute: 'position',
        first: 0,
        values: Float32Array.of(2, 0, 0),
      })
      .unwrap();
    expect(assets.read(rangeHandle).unwrap().clusterLodRootPack).toBeUndefined();
  } finally {
    assets.dispose();
  }
});
