import { createHash } from 'node:crypto';
import { AssetRegistry, createCatalogSource } from '@forgeax/engine-assets-runtime';
import { NativeCookerRegistry } from '@forgeax/engine-pack/native-cooker';
import { createRuntimePackPublication } from '@forgeax/engine-pack/runtime';
import {
  type CloudMaterialSource,
  type CloudParameter,
  cloudMaterialKind,
  createCloudCookers,
} from '@forgeax/engine-render/authoring';
import type { ArtifactDescriptor } from '@forgeax/engine-types';
import {
  compileShader,
  getShaderCompilerFingerprint,
} from '../../../../shader-compiler/src/index.js';
import { defaultAssetDecoderContributions } from '../../asset-contributions';

export const materialGuid = '019a50a5-0000-7000-8000-000000000011';
export const instanceGuid = '019a50a5-0000-7000-8000-000000000012';
export const textureGuid = '019a50a5-0000-7000-8000-000000000013';
export const overrideGuid = '019a50a5-0000-7000-8000-000000000014';

export async function programFixture(
  parameters: Readonly<Record<string, CloudParameter>>,
  overrides: Record<string, unknown> = {},
  wgsl = `fn evaluateVolume(ctx: VolumeContext, p: VolumeParameters, density: vec4f) -> VolumeSample {
    return VolumeSample(vec3f(0.002), vec3f(1.0, 0.9, 0.8), vec3f(0.0), 1.0);
  }`,
  resources: Readonly<Record<string, { kind: string; payload: unknown; refs: string[] }>> = {},
  settings?: CloudMaterialSource['settings'],
) {
  const assets = new AssetRegistry({});
  const registry = new NativeCookerRegistry();
  for (const cooker of createCloudCookers({
    loadSource: async () => ({ source: wgsl, path: 'fixture.wgsl' }),
    compilerIdentity: async () => (await getShaderCompilerFingerprint()).unwrap(),
    compile: (module, id, defines) => compileShader(module, { id, defines }),
  }))
    registry.register(cooker);
  const source: CloudMaterialSource = {
    version: 2,
    source: 'fixture.wgsl',
    parameters,
    ...(settings ? { settings } : {}),
  };
  const material = (
    await registry.runDraft('cloud-material', {
      guid: materialGuid,
      sourcePath: 'cloud.pack.ts',
      source,
    })
  ).unwrap();
  const instance = (
    await registry.runDraft('cloud-material-instance', {
      guid: instanceGuid,
      sourcePath: 'cloud.pack.ts',
      source: {
        version: 2,
        material: materialGuid,
        parameters,
        overrides,
      },
    })
  ).unwrap();
  const bytes = new Map<string, Uint8Array>();
  const artifacts = Object.fromEntries(
    Object.entries(material.artifacts).map(([name, artifact]) => {
      bytes.set(name, artifact.bytes);
      return [
        name,
        {
          path: name,
          mediaType: artifact.mediaType,
          contentEncoding: 'identity',
          byteLength: artifact.bytes.length,
          integrity: {
            algorithm: 'sha256',
            digest: `sha256:${createHash('sha256').update(artifact.bytes).digest('hex')}`,
          },
        } satisfies ArtifactDescriptor,
      ];
    }),
  );
  const textureIds = [
    ...new Set([...material.refs, ...instance.refs.filter((guid) => guid !== materialGuid)]),
  ];
  const entries = [
    {
      guid: materialGuid,
      kind: 'cloud-material',
      payload: material.payload,
      refs: material.refs,
      artifacts,
    },
    {
      guid: instanceGuid,
      kind: 'cloud-material-instance',
      payload: instance.payload,
      refs: instance.refs,
      artifacts: {},
    },
    ...Object.entries(resources).map(([guid, row]) => ({ guid, ...row, artifacts: {} })),
    ...textureIds
      .filter((guid) => !Object.hasOwn(resources, guid))
      .map((guid) => ({
        guid,
        kind: 'texture',
        payload: {
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
          data: [255, 255, 255, 255],
        },
        refs: [],
        artifacts: {},
      })),
  ];
  const packageUrl = 'https://workspace.invalid/cloud/fixture.pack.json';
  const { pack, publication } = createRuntimePackPublication({
    scopeId: 'asset-runtime',
    sourcePath: 'cloud.pack.ts',
    sourceRevision: 'fixture',
    packageUrl,
    pack: { assets: entries },
  });
  for (const contribution of defaultAssetDecoderContributions)
    assets.installDecoder(contribution.kind, contribution.decoder);
  assets.setCatalogSource(
    createCatalogSource({
      entries: entries.map(({ guid, kind }) => ({
        guid,
        kind,
        sourcePath: 'cloud.pack.ts',
        packageUrl,
        publication,
      })),
      fetch: async (input) => {
        const artifact = bytes.get(new URL(String(input)).pathname.split('/').at(-1) ?? '');
        return artifact ? new Response(artifact) : new Response(JSON.stringify(pack));
      },
    }),
  );
  return { assets, material, instance, publication };
}

/** A real alternate Volume material. Run the production compiler and decoder for each fixture. */
export async function constantVolume(
  extinction: number,
  emission: readonly [number, number, number] = [0, 0, 0],
) {
  const { assets } = await programFixture(
    {
      extinction: { kind: 'scalar', unit: 'm^-1', default: extinction },
      emission: { kind: 'vector', default: emission },
    },
    {},
    `fn evaluateVolume(ctx: VolumeContext, p: VolumeParameters, density: vec4f) -> VolumeSample {
    return VolumeSample(vec3f(p.extinction), vec3f(1.0), p.emission, 1.0);
  }`,
  );
  const material = (await assets.load(materialGuid, cloudMaterialKind)).unwrap();
  return { assets, material };
}
