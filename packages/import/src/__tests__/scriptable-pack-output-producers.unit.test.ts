import { createBoxGeometry, decodeMeshBinary } from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  isScriptablePackAssetKind,
  SCRIPTABLE_PACK_ASSET_KINDS,
} from '@forgeax/engine-pack/source';
import type { AssetGuid as AssetGuidType, MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  createAssetOutputProducerRegistry,
  materialAssetOutputProducer,
  meshAssetOutputProducer,
} from '../scriptable-pack-output-producers.js';

function guid(value: string): AssetGuidType {
  const parsed = AssetGuid.parse(value);
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
}

const MATERIAL_GUID = guid('019ffa97-3000-7000-8000-000000000001');
const PARENT_GUID = guid('019ffa97-3000-7000-8000-000000000002');
const TEXTURE_GUID = guid('019ffa97-3000-7000-8000-000000000003');
const SAMPLER_GUID = guid('019ffa97-3000-7000-8000-000000000004');

describe('ScriptablePack standard output producers', () => {
  it('keeps built-in producers independent of edits to the public Pack manifest', () => {
    const kinds = SCRIPTABLE_PACK_ASSET_KINDS as unknown as string[];
    const index = kinds.indexOf('font');
    expect(index).toBeGreaterThanOrEqual(0);
    try {
      kinds[index] = 'project-kind';
      expect(isScriptablePackAssetKind('project-kind')).toBe(true);
      const registry = createAssetOutputProducerRegistry();
      expect(registry.get('font')?.version).toBe('ordinary-pod/1');
      expect(registry.get('project-kind')).toBeUndefined();
    } finally {
      kinds[index] = 'font';
    }
  });

  it.each([
    'target',
    'canvas',
    'external',
    'feature',
  ] as const)('rejects a runtime %s source at the Pack output boundary', async (source) => {
    const result = await materialAssetOutputProducer.produce({
      guid: AssetGuid.format(MATERIAL_GUID),
      sourceKey: 'material/runtime-source',
      asset: {
        kind: 'material',
        parameters: [{ name: 'map', type: 'texture' }],
        values: {
          map: { source: { kind: 'render-texture-source', source, owner: 'runtime-owner', id: 1 } },
        },
      },
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        detail: {
          reason:
            'Pack material textures require source GUIDs; runtime render sources cannot be persisted',
        },
      },
    });
  });

  it('rejects a runtime source in a parameter default before it enters the cook contract', async () => {
    const result = await materialAssetOutputProducer.produce({
      guid: AssetGuid.format(MATERIAL_GUID),
      sourceKey: 'material/runtime-default',
      asset: {
        kind: 'material',
        parameters: [
          {
            name: 'map',
            type: 'texture',
            default: {
              source: {
                kind: 'render-texture-source',
                source: 'canvas',
                owner: 'runtime-owner',
                id: 1,
              },
            },
          },
        ],
      },
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        detail: {
          reason:
            'Pack material textures require source GUIDs; runtime render sources cannot be persisted',
        },
      },
    });
  });

  it('packs generated mesh bytes and derives default-material references', async () => {
    const mesh: MeshAsset = {
      ...createBoxGeometry(1, 1, 1).unwrap(),
      materialSlots: [{ slotName: 'Shell', sourceKey: 'shell', defaultMaterial: MATERIAL_GUID }],
    };

    const result = await meshAssetOutputProducer.produce({
      guid: '019ffa97-3000-7000-8000-000000000010',
      sourceKey: 'geometry/shell',
      asset: mesh,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.payload).toEqual({ kind: 'mesh' });
    const body = result.value.artifacts.body;
    if (body === undefined) throw new Error('missing mesh binary');
    expect(decodeMeshBinary(body.bytes, [AssetGuid.format(MATERIAL_GUID)])).toEqual(mesh);
    expect(result.value.refs).toEqual([
      {
        guid: AssetGuid.format(MATERIAL_GUID),
        sourceField: { fieldName: 'materialSlots', arrayIndex: 0 },
      },
    ]);
    expect(result.value.artifacts.body).toMatchObject({
      mediaType: 'application/x-forgeax-mesh',
      assetCodec: { name: 'mesh-binary', version: '7' },
    });
    expect(result.value.artifacts.body?.bytes.byteLength).toBeGreaterThan(28);
  });

  it('persists clusterLodRootPack as a cluster-lod-root.bin artifact alongside coarse mesh bytes', async () => {
    const rootPackBytes = new Uint8Array([0x46, 0x58, 0x43, 0x52, 1, 0, 0, 0, 42, 99]);
    const coarse = createBoxGeometry(1, 1, 1).unwrap();
    const mesh: MeshAsset = {
      ...coarse,
      materialSlots: [{ slotName: 'Shell', sourceKey: 'shell', defaultMaterial: MATERIAL_GUID }],
      clusterLodRootPack: rootPackBytes,
    };

    const result = await meshAssetOutputProducer.produce({
      guid: '019ffa97-3000-7000-8000-000000000012',
      sourceKey: 'geometry/streaming-shell',
      asset: mesh,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.payload).toEqual({ kind: 'mesh' });
    const body = result.value.artifacts.body;
    const rootArtifact = result.value.artifacts['cluster-lod-root.bin'];
    if (body === undefined || rootArtifact === undefined) {
      throw new Error('missing mesh body or cluster-lod-root.bin artifact');
    }
    expect(decodeMeshBinary(body.bytes, [AssetGuid.format(MATERIAL_GUID)])).toEqual({
      ...coarse,
      materialSlots: mesh.materialSlots,
    });
    expect(rootArtifact).toEqual({
      mediaType: 'application/octet-stream',
      assetCodec: { name: 'forgeax-cluster-lod-root', version: '1' },
      bytes: rootPackBytes,
    });
  });

  it('names the stale vertices / attribute mismatch instead of [object Object]', async () => {
    const box = createBoxGeometry(1, 1, 1).unwrap();
    const count = (box.attributes.position as Float32Array).length / 3;
    // Colour set on attributes only: the interleaved vertices were never repacked.
    const mesh: MeshAsset = {
      ...box,
      attributes: { ...box.attributes, color: new Float32Array(count * 4).fill(1) },
    };
    const result = await meshAssetOutputProducer.produce({
      guid: '019ffa97-3000-7000-8000-000000000011',
      sourceKey: 'mesh/terrain',
      asset: mesh,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const message = JSON.stringify(result.error.detail);
    expect(message).not.toContain('[object Object]');
    expect(message).toContain('mesh/terrain');
    expect(message).toContain('withVertexColors');
  });

  it.each([
    'baseColorTexture',
    'metallicTexture',
    'roughnessTexture',
    'alphaTexture',
  ])('projects %s GUIDs and coordinates into one deterministic refs graph', async (slot) => {
    const material: MaterialAsset = {
      kind: 'material',
      values: {
        [slot]: {
          texture: TEXTURE_GUID,
          sampler: SAMPLER_GUID,
          coordinates: { set: 1, transform: { scale: [2, 2] } },
        },
      },
    };

    const result = await materialAssetOutputProducer.produce({
      guid: AssetGuid.format(MATERIAL_GUID),
      sourceKey: 'material/shell',
      asset: material,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.refs).toEqual([
      {
        guid: AssetGuid.format(TEXTURE_GUID),
        sourceField: { componentName: '<material>', fieldName: slot },
      },
      {
        guid: AssetGuid.format(SAMPLER_GUID),
        sourceField: { componentName: '<material>', fieldName: `${slot}.sampler` },
      },
    ]);
    expect(result.value.payload).toEqual({
      ...material,
      values: {
        [slot]: {
          texture: 0,
          sampler: 1,
          coordinates: { set: 1, transform: { scale: [2, 2] } },
        },
      },
    });
    expect(result.value.artifacts).toEqual({});
  });

  it('projects parent-bearing child materials with a parent ref edge', async () => {
    const result = await materialAssetOutputProducer.produce({
      guid: AssetGuid.format(MATERIAL_GUID),
      sourceKey: 'material/child',
      asset: {
        kind: 'material',
        parent: PARENT_GUID,
        staticSwitches: { clearcoat: true },
        values: { roughness: 0.25 },
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.refs).toEqual([
      { guid: AssetGuid.format(PARENT_GUID), sourceField: { fieldName: 'parent' } },
    ]);
    expect(result.value.payload).toEqual({
      kind: 'material',
      parent: 0,
      staticSwitches: { clearcoat: true },
      values: { roughness: 0.25 },
    });
  });

  it('projects refs while keeping string texture authoring compact', async () => {
    const material: MaterialAsset = {
      kind: 'material',
      parameters: [{ name: 'surface', type: 'texture' }],
      values: { surface: AssetGuid.format(TEXTURE_GUID) },
    };

    const result = await materialAssetOutputProducer.produce({
      guid: AssetGuid.format(MATERIAL_GUID),
      sourceKey: 'material/compact-surface',
      asset: material,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.refs).toEqual([
      {
        guid: AssetGuid.format(TEXTURE_GUID),
        sourceField: { componentName: '<material>', fieldName: 'surface' },
      },
    ]);
    const payload = result.value.payload as { values?: Record<string, unknown> };
    expect(payload.values).toEqual({ surface: { texture: 0 } });
    expect(payload.values?.surface).not.toEqual({
      texture: 0,
      coordinates: { set: 0, transform: { offset: [0, 0], scale: [1, 1], rotation: 0 } },
    });
  });

  it.each([
    'baseColorTexture',
    'metallicTexture',
    'roughnessTexture',
    'alphaTexture',
  ])('projects %s shorthand as a ref when parameters are omitted', async (slot) => {
    const material: MaterialAsset = {
      kind: 'material',
      values: { [slot]: AssetGuid.format(TEXTURE_GUID) },
    };

    const result = await materialAssetOutputProducer.produce({
      guid: AssetGuid.format(MATERIAL_GUID),
      sourceKey: 'material/compact-standard',
      asset: material,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.refs).toEqual([
      {
        guid: AssetGuid.format(TEXTURE_GUID),
        sourceField: { componentName: '<material>', fieldName: slot },
      },
    ]);
    expect((result.value.payload as { values?: Record<string, unknown> }).values).toEqual({
      [slot]: { texture: 0 },
    });
  });

  it('does not misclassify an ordinary string as a texture when parameters are omitted', async () => {
    const material: MaterialAsset = {
      kind: 'material',
      values: { label: 'authoring-note' },
    };

    const result = await materialAssetOutputProducer.produce({
      guid: AssetGuid.format(MATERIAL_GUID),
      sourceKey: 'material/compact-standard-string',
      asset: material,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.refs).toEqual([]);
    expect((result.value.payload as { values?: Record<string, unknown> }).values).toEqual({
      label: 'authoring-note',
    });
  });
});

it('omits retired Tileset producer from the asset output producer registry', () => {
  expect(createAssetOutputProducerRegistry().get('tileset')).toBeUndefined();
});
