import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssetRegistry, createCatalogSource } from '@forgeax/engine-assets-runtime';
import { createRuntimePackPublication } from '@forgeax/engine-pack/build';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import { validateMaterialTemplatePublication } from '@forgeax/engine-pack/material-cook';
import { definePack, definePackageId } from '@forgeax/engine-pack/source';
import { Materials } from '@forgeax/engine-render';
import { ShaderRegistry } from '@forgeax/engine-shader';
import { createMaterialPackCooker } from '@forgeax/engine-shader-compiler';
import { prepareShaderProgramCompiler } from '@forgeax/engine-shader-compiler/program';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it, onTestFinished } from 'vitest';
import { produceScriptablePackProducts } from '../../../import/src/scriptable-pack-host';
import { materialContribution } from '../../../render/src/assets/asset-decoders';

async function sourceDigest(path: string, content: string): Promise<string> {
  await writeFile(path, content);
  return `sha256:${createHash('sha256')
    .update(await readFile(path))
    .digest('hex')}`;
}

describe('MaterialAsset parent inheritance across ScriptablePack and AssetRegistry', () => {
  it('cooks, decodes, and loads same-pack and cross-pack MaterialChildAssets with values and staticSwitches overrides', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-material-parent-pack-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));

    const basePackPath = join(root, 'base.pack.ts');
    const derivedPackPath = join(root, 'derived.pack.ts');
    const baseDigest = await sourceDigest(basePackPath, 'base material pack');
    const derivedDigest = await sourceDigest(derivedPackPath, 'derived material pack');

    const basePackageId = definePackageId('01900000-0000-7000-8000-000000000701');
    const derivedPackageId = definePackageId('01900000-0000-7000-8000-000000000702');
    const masterGuid = AssetGuid.format(AssetGuid.derive(basePackageId, 'material/master'));
    const samePackChildGuid = AssetGuid.format(
      AssetGuid.derive(basePackageId, 'material/child-values'),
    );
    const crossPackSwitchedGuid = AssetGuid.format(
      AssetGuid.derive(derivedPackageId, 'material/cross-switched'),
    );
    const grandChildGuid = AssetGuid.format(
      AssetGuid.derive(derivedPackageId, 'material/grandchild'),
    );

    const buildPacks = (masterRoughness: number, generation: number) => {
      const basePack = definePack({
        schemaVersion: '2.0.0',
        packageId: basePackageId,
        build: () =>
          ok({
            'material/master': Materials.surface({
              shadingModel: 'clear-coat',
              baseColor: [0.8, 0.2, 0.2, 1],
              roughness: masterRoughness,
              clearcoat: 0.9,
              clearcoatRoughness: 0.08,
            }),
            'material/child-values': Materials.instance({
              parent: masterGuid,
              values: { baseColor: [0.2, 0.8, 0.2, 1] },
            }),
          }),
      });
      const derivedPack = definePack({
        schemaVersion: '2.0.0',
        packageId: derivedPackageId,
        build: () =>
          ok({
            'material/cross-switched': Materials.instance({
              parent: masterGuid,
              staticSwitches: { clearcoat: false },
              values: { baseColor: [0.2, 0.3, 0.9, 1] },
            }),
            'material/grandchild': Materials.instance({
              parent: crossPackSwitchedGuid,
              values: { roughness: 0.72 },
            }),
          }),
      });
      return produceScriptablePackProducts({
        sources: [
          {
            definition: basePack,
            sourcePath: basePackPath,
            displaySourcePath: basePackPath,
            sourceClosure: [{ path: basePackPath, digest: baseDigest }],
            publicationGeneration: generation,
            policy: {
              base: '/',
              packagePath: 'base.pack.json',
              artifactPath: (guid, key) => `base/${guid}/${key}`,
            },
          },
          {
            definition: derivedPack,
            sourcePath: derivedPackPath,
            displaySourcePath: derivedPackPath,
            sourceClosure: [{ path: derivedPackPath, digest: derivedDigest }],
            publicationGeneration: generation,
            policy: {
              base: '/',
              packagePath: 'derived.pack.json',
              artifactPath: (guid, key) => `derived/${guid}/${key}`,
            },
          },
        ],
        cookers: [createMaterialPackCooker()],
      });
    };

    const produced = (await buildPacks(0.35, 1)).unwrap();
    const baseOut = produced.get(basePackPath);
    const derivedOut = produced.get(derivedPackPath);
    if (baseOut === undefined || derivedOut === undefined) {
      throw new Error('Expected both base and derived ScriptablePack products');
    }

    const masterAsset = baseOut.product.product.assets.find((a) => a.guid === masterGuid);
    const sameChildAsset = baseOut.product.product.assets.find((a) => a.guid === samePackChildGuid);
    const switchedAsset = derivedOut.product.product.assets.find(
      (a) => a.guid === crossPackSwitchedGuid,
    );
    const grandAsset = derivedOut.product.product.assets.find((a) => a.guid === grandChildGuid);
    if (!masterAsset || !sameChildAsset || !switchedAsset || !grandAsset) {
      throw new Error(
        'Expected master, same-pack child, cross-pack switched child, and grandchild',
      );
    }

    const masterTpl = validateMaterialTemplatePublication(
      (masterAsset.payload as { template: unknown }).template,
    ).unwrap();
    const sameChildTpl = validateMaterialTemplatePublication(
      (sameChildAsset.payload as { template: unknown }).template,
    ).unwrap();
    const switchedTpl = validateMaterialTemplatePublication(
      (switchedAsset.payload as { template: unknown }).template,
    ).unwrap();
    const grandTpl = validateMaterialTemplatePublication(
      (grandAsset.payload as { template: unknown }).template,
    ).unwrap();

    // Value-only child shares the exact same WGSL source artifact & static switches as master.
    expect(sameChildTpl.refs.parent).toEqual([masterGuid]);
    expect(sameChildTpl.sourceArtifact.digest).toBe(masterTpl.sourceArtifact.digest);
    expect(sameChildTpl.resolved.staticSwitches).toEqual(masterTpl.resolved.staticSwitches);

    // Cross-pack child overrides staticSwitches (clearcoat: false) and grandchild inherits it.
    expect(switchedTpl.refs.parent).toEqual([masterGuid]);
    expect(switchedTpl.resolved.staticSwitches).toMatchObject({ clearcoat: false });
    expect(grandTpl.refs.parent).toEqual([crossPackSwitchedGuid]);
    expect(grandTpl.resolved.staticSwitches).toMatchObject({ clearcoat: false });
    expect(grandTpl.resolved.values).toMatchObject({
      baseColor: [0.2, 0.3, 0.9, 1],
      roughness: 0.72,
    });

    const compiler = (await prepareShaderProgramCompiler()).unwrap();
    const shaderRegistry = new ShaderRegistry({
      manifestUrl: undefined,
      programCompiler: compiler,
    });
    const baseRuntime = createRuntimePackPublication({
      pack: { assets: baseOut.finalized.pack.assets },
      scopeId: 'asset-runtime',
      sourcePath: basePackPath,
      sourceRevision: baseOut.publication.sourceRevision,
      packageUrl: baseOut.finalized.packageUrl,
      inputFingerprint: baseOut.publication.receipt.inputFingerprint,
      digest: baseOut.finalized.digest,
      generation: baseOut.publication.generation,
      outputs: baseOut.publication.outputs,
      externalEvidence: baseOut.publication.externalEvidence,
    });
    const derivedRuntime = createRuntimePackPublication({
      pack: { assets: derivedOut.finalized.pack.assets },
      scopeId: 'asset-runtime',
      sourcePath: derivedPackPath,
      sourceRevision: derivedOut.publication.sourceRevision,
      packageUrl: derivedOut.finalized.packageUrl,
      inputFingerprint: derivedOut.publication.receipt.inputFingerprint,
      digest: derivedOut.finalized.digest,
      generation: derivedOut.publication.generation,
      outputs: derivedOut.publication.outputs,
      externalEvidence: derivedOut.publication.externalEvidence,
    });
    const allArtifacts = [...baseOut.finalized.artifacts, ...derivedOut.finalized.artifacts];
    const assets = new AssetRegistry({
      shaderRegistry,
      catalog: createCatalogSource({
        entries: [
          ...baseOut.product.product.assets.map((asset) => ({
            guid: asset.guid,
            kind: 'material' as const,
            packageUrl: baseOut.finalized.packageUrl,
            sourcePath: basePackPath,
            publication: baseRuntime.publication,
          })),
          ...derivedOut.product.product.assets.map((asset) => ({
            guid: asset.guid,
            kind: 'material' as const,
            packageUrl: derivedOut.finalized.packageUrl,
            sourcePath: derivedPackPath,
            publication: derivedRuntime.publication,
          })),
        ],
        fetch: async (input) => {
          const url = String(input);
          if (url === baseOut.finalized.packageUrl)
            return new Response(JSON.stringify(baseRuntime.pack));
          if (url === derivedOut.finalized.packageUrl)
            return new Response(JSON.stringify(derivedRuntime.pack));
          const artifact = allArtifacts.find(({ path }) => path === url.replace(/^\//, ''));
          return artifact
            ? new Response(new Uint8Array(artifact.bytes))
            : new Response('', { status: 404 });
        },
      }),
    });
    try {
      assets.installDecoder(materialContribution.kind, materialContribution.decoder);
      const childHandle = (await assets.load(samePackChildGuid, 'material')).unwrap();
      const switchedHandle = (await assets.load(crossPackSwitchedGuid, 'material')).unwrap();
      const grandHandle = (await assets.load(grandChildGuid, 'material')).unwrap();

      expect(assets.read(childHandle).unwrap().values).toMatchObject({
        baseColor: [0.2, 0.8, 0.2, 1],
        roughness: 0.35,
      });
      expect(assets.read(switchedHandle).unwrap().staticSwitches).toMatchObject({
        clearcoat: false,
      });
      expect(assets.read(switchedHandle).unwrap().values).toMatchObject({
        baseColor: [0.2, 0.3, 0.9, 1],
        roughness: 0.35,
      });
      expect(assets.read(grandHandle).unwrap().values).toMatchObject({
        baseColor: [0.2, 0.3, 0.9, 1],
        roughness: 0.72,
      });
      expect(assets.getMaterialProjection(childHandle).unwrap()).toBeDefined();
      expect(assets.getMaterialProjection(switchedHandle).unwrap()).toBeDefined();
      expect(assets.getMaterialProjection(grandHandle).unwrap()).toBeDefined();

      // Master update propagates to child & cross-pack child on rebuild while keeping overrides.
      const updated = (await buildPacks(0.62, 2)).unwrap();
      const updatedSwitched = updated
        .get(derivedPackPath)
        ?.product.product.assets.find((a) => a.guid === crossPackSwitchedGuid);
      const updatedTpl = validateMaterialTemplatePublication(
        (updatedSwitched?.payload as { template: unknown }).template,
      ).unwrap();
      expect(updatedTpl.resolved.values).toMatchObject({
        baseColor: [0.2, 0.3, 0.9, 1],
        roughness: 0.62,
      });
    } finally {
      assets.dispose();
    }
  }, 60_000);
});
