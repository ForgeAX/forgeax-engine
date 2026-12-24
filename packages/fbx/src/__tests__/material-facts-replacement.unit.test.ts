import { AssetGuid } from '@forgeax/engine-pack/guid';
import type { MaterialAsset, MeshPod, ScenePod, SkeletonPod, SkinPod } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { importedMesh } from '../../../import/src/__tests__/fixtures/runtime-import';
import {
  FBX_MATERIAL_FACTS_ARTIFACT,
  type FbxMaterialFacts,
  parseMaterial,
} from '../parse-material.js';
import { toAssetPack } from '../to-asset-pack.js';

const guid = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const TEXTURES = [
  { name: 'albedo', filePath: 'textures/body_albedo.png', sourceIndex: 0 },
  { name: 'normal', filePath: 'textures/body_normal.png', sourceIndex: 1 },
  { name: 'specMask', filePath: 'textures/body_spec.png', sourceIndex: 2 },
] as const;

const MESH: MeshPod = {
  name: 'BodyMesh',
  vertices: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
  indices: new Uint16Array([0, 1, 2]),
  attributes: {
    NORMAL: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    TEXCOORD_0: new Float32Array([0, 0, 1, 0, 0, 1]),
    TEXCOORD_1: new Float32Array([0, 0, 0.5, 0, 0, 0.5]),
  },
  sourceIndex: 0,
  submeshes: [
    { indexOffset: 0, indexCount: 3, vertexCount: 3, topology: 'triangle-list', materialIndex: 0 },
    { indexOffset: 0, indexCount: 3, vertexCount: 3, topology: 'triangle-list', materialIndex: 1 },
  ],
};

const SCENE: ScenePod = {
  rootEntityIndex: 0,
  entities: [
    {
      name: 'Root',
      transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [-1, 1, 1] },
      meshIndex: 0,
      children: [],
    },
  ],
};

const EMPTY_SKELETON: SkeletonPod = {
  jointCount: 0,
  inverseBindMatrices: new Float32Array(0),
  jointPaths: [],
};

const EMPTY_SKIN: SkinPod = {
  jointPaths: [],
  vertexCount: 0,
  influences: [],
};

describe('FBX material source facts, UV/texture references, and explicit replacement (D20)', () => {
  it('preserves slot order, texture references, UV sets, custom properties, and unmapped diagnostics', () => {
    const body = parseMaterial(
      {
        name: 'Body',
        kind: 'phong',
        shadingModel: 'MayaBlinn',
        diffuse: [0.6, 0.4, 0.2],
        shininess: 48,
        specular: [0.3, 0.3, 0.3],
        textures: [
          { channel: 'diffuse', textureIndex: 0, uvSet: 0, uvSetName: 'map1' },
          { channel: 'normal', textureIndex: 1, uvSet: 1, uvSetName: 'detailUV' },
          { channel: 'reflectionFactor', textureIndex: 2, uvSet: 1 },
        ],
        properties: { ReflectionFactor: 0.42 },
      },
      { slotIndex: 0, textures: TEXTURES },
    );

    expect(body.facts.slotIndex).toBe(0);
    expect(body.facts.shadingModel).toBe('MayaBlinn');
    expect(body.facts.uvSets).toEqual([0, 1]);
    expect(body.facts.textures).toEqual([
      {
        channel: 'diffuse',
        textureIndex: 0,
        filePath: 'textures/body_albedo.png',
        uvSet: 0,
        uvSetName: 'map1',
      },
      {
        channel: 'normal',
        textureIndex: 1,
        filePath: 'textures/body_normal.png',
        uvSet: 1,
        uvSetName: 'detailUV',
      },
      {
        channel: 'reflectionFactor',
        textureIndex: 2,
        filePath: 'textures/body_spec.png',
        uvSet: 1,
      },
    ]);
    expect(body.textureBindings).toEqual([
      { slot: 'baseColorTexture', textureIndex: 0 },
      { slot: 'normalTexture', textureIndex: 1, texCoord: 1 },
    ]);
    expect(body.facts.properties.extra).toEqual({ ReflectionFactor: 0.42 });
    expect(body.diagnostics.map((d) => [d.code, d.property])).toEqual([
      ['fbx-material-texture-unmapped', 'reflectionFactor'],
      ['fbx-material-shading-model-unmapped', 'shadingModel'],
      ['fbx-material-pbr-channel-missing', 'metallic'],
      ['fbx-material-pbr-channel-missing', 'roughness'],
      ['fbx-material-property-unmapped', 'shininess'],
      ['fbx-material-property-unmapped', 'specular'],
      ['fbx-material-property-unmapped', 'ReflectionFactor'],
    ]);
  });

  it('publishes serialized material facts artifact, direct texture refs, and explicit slot/asset replacement', () => {
    const projectMaterialGuid = guid(900);
    const customPayload: MaterialAsset = {
      kind: 'material',
      colorSpace: 'linear',
      passes: [
        {
          name: 'Forward',
          program: { module: 'project::custom-coat' },
          renderState: { tags: { LightMode: 'Forward' }, queue: 2000 },
        },
      ],
      values: { baseColor: [0.1, 0.2, 0.3, 1] },
    };

    const mat0 = parseMaterial(
      {
        name: 'Body',
        kind: 'phong',
        diffuse: [0.6, 0.4, 0.2],
        shininess: 32,
        textures: [{ channel: 'diffuse', textureIndex: 0, uvSet: 1 }],
      },
      { slotIndex: 0, textures: TEXTURES },
    );
    const mat1 = parseMaterial(
      {
        name: 'Trim',
        kind: 'lambert',
        diffuse: [0.9, 0.9, 0.9],
      },
      {
        slotIndex: 1,
        textures: TEXTURES,
        materialReplacements: {
          'fbx:material:Trim': {
            materialGuid: projectMaterialGuid,
            materialAsset: customPayload,
          },
        },
      },
    );

    const assets = toAssetPack({
      meshes: [MESH],
      scene: SCENE,
      materials: [mat0, mat1],
      textures: [...TEXTURES],
      skeleton: EMPTY_SKELETON,
      skin: EMPTY_SKIN,
      animationClips: [],
      subAssets: [
        { guid: guid(1), kind: 'mesh', sourceIndex: 0, sourceKey: 'fbx:mesh:BodyMesh' },
        { guid: guid(2), kind: 'material', sourceIndex: 0, sourceKey: 'fbx:material:Body' },
        { guid: guid(3), kind: 'material', sourceIndex: 1, sourceKey: 'fbx:material:Trim' },
        { guid: guid(10), kind: 'texture', sourceIndex: 0 },
        { guid: guid(11), kind: 'texture', sourceIndex: 1 },
        { guid: guid(12), kind: 'texture', sourceIndex: 2 },
        { guid: guid(20), kind: 'scene', sourceIndex: 0 },
      ],
    });

    const meshAsset = assets.find((a) => a.kind === 'mesh');
    expect(meshAsset).toBeDefined();
    const mesh = importedMesh(meshAsset as never);
    expect(mesh.materialSlots.map((s) => s.slotName)).toEqual(['Body', 'Trim']);
    expect(AssetGuid.format(mesh.materialSlots[0]?.defaultMaterial as never)).toBe(guid(2));
    expect(AssetGuid.format(mesh.materialSlots[1]?.defaultMaterial as never)).toBe(
      projectMaterialGuid,
    );

    const bodyMat = assets.find((a) => a.guid === guid(2));
    expect(bodyMat?.refs).toEqual([
      { guid: guid(10), sourceField: { fieldName: 'baseColorTexture' } },
    ]);
    expect((bodyMat?.payload as MaterialAsset).values?.baseColorTexture).toEqual({
      texture: 0,
      coordinates: { set: 1 },
    });
    const bodyFactsArtifact = bodyMat?.artifacts[FBX_MATERIAL_FACTS_ARTIFACT];
    expect(bodyFactsArtifact?.mediaType).toBe('application/json');
    const decodedBodyFacts = JSON.parse(
      new TextDecoder().decode(bodyFactsArtifact?.bytes),
    ) as FbxMaterialFacts;
    expect(decodedBodyFacts.slotIndex).toBe(0);
    expect(decodedBodyFacts.replaced).toBe(false);
    expect(decodedBodyFacts.uvSets).toEqual([1]);
    expect(decodedBodyFacts.properties.shininess).toBe(32);

    const trimMat = assets.find((a) => a.guid === guid(3));
    expect(trimMat?.payload).toEqual(customPayload);
    const decodedTrimFacts = JSON.parse(
      new TextDecoder().decode(trimMat?.artifacts[FBX_MATERIAL_FACTS_ARTIFACT]?.bytes),
    ) as FbxMaterialFacts;
    expect(decodedTrimFacts.replaced).toBe(true);
    expect(decodedTrimFacts.diagnostics).toEqual([]);

    // Scene negative scale is preserved untouched.
    const sceneAsset = assets.find((a) => a.kind === 'scene');
    const rootNode = (
      sceneAsset?.payload as {
        entities: Record<string, { components: { Transform: { scale: number[] } } }>;
      }
    ).entities['node-0'];
    expect(rootNode?.components.Transform.scale).toEqual([-1, 1, 1]);
  });
});
