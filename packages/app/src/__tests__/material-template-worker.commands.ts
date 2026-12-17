import { fileURLToPath } from 'node:url';
import { createRuntimePackPublication } from '@forgeax/engine-pack/build';
import { definePack, definePackageId } from '@forgeax/engine-pack/source';
import { Materials } from '@forgeax/engine-render';
import { createBuiltinMaterialAsset } from '@forgeax/engine-shader';
import { ok } from '@forgeax/engine-types';
import { produceScriptablePackProducts } from '../../../import/src/scriptable-pack-host.js';
import { createMaterialPackCooker } from '../../../shader-compiler/src/index.js';

export function produceWorkerMaterialTemplate() {
  return produceWorkerMaterial(
    { ...createBuiltinMaterialAsset('unlit'), values: { baseColor: [1, 0, 0, 1] } },
    true,
  );
}

/** A material whose static switch selects a cooked program: only its publication can draw it. */
export function produceWorkerStaticSwitchMaterial() {
  return produceWorkerMaterial(
    Materials.standard({
      baseColor: [0, 0, 0, 1],
      emissive: [1, 0, 0],
      emissiveIntensity: 1,
      roughness: 1,
      clearcoat: 0,
      staticSwitches: { clearcoat: true },
    }),
    false,
  );
}

async function produceWorkerMaterial(asset: object, sourceOnly: boolean) {
  const sourcePath = fileURLToPath(
    new URL('./material-template-worker.bootstrap.ts', import.meta.url),
  );
  const packageId = definePackageId('01900000-0000-7000-8000-000000000082');
  const product = (
    await produceScriptablePackProducts({
      sources: [
        {
          definition: definePack({
            schemaVersion: '2.0.0',
            packageId,
            build: () =>
              ok({
                'material/red': asset,
              }),
          }),
          sourcePath,
          displaySourcePath: sourcePath,
          sourceClosure: [],
          policy: {
            base: '/',
            packagePath: 'worker-material-template.runtime-pack.json',
            artifactPath: (guid, key) => `worker-material-template/${guid}/${key}`,
          },
        },
      ],
      cookers: [createMaterialPackCooker()],
    })
  )
    .unwrap()
    .get(sourcePath);
  if (product === undefined) throw new Error('Missing Worker material Pack');
  const { finalized, publication } = product;
  const material = finalized.pack.assets[0];
  if (material === undefined || (sourceOnly && finalized.artifacts.length !== 1))
    throw new Error('Expected one source artifact in the Worker material Pack');
  const runtime = createRuntimePackPublication({
    pack: { assets: finalized.pack.assets },
    scopeId: 'asset-runtime',
    sourcePath,
    sourceRevision: publication.sourceRevision,
    packageUrl: finalized.packageUrl,
    inputFingerprint: publication.receipt.inputFingerprint,
    digest: finalized.digest,
    outputs: publication.outputs,
    externalEvidence: publication.externalEvidence,
  });
  return {
    sourceOnly,
    row: {
      guid: material.guid,
      kind: 'material',
      packageUrl: finalized.packageUrl,
      sourcePath,
      publication: runtime.publication,
    },
    pack: JSON.stringify(runtime.pack),
    artifacts: Object.fromEntries(
      finalized.artifacts.map(({ path, bytes }) => [`/${path}`, new TextDecoder().decode(bytes)]),
    ),
  };
}

export const materialTemplateWorkerCommands = {
  produceWorkerMaterialTemplate,
  produceWorkerStaticSwitchMaterial,
};

declare module 'vitest/browser' {
  interface BrowserCommands {
    produceWorkerMaterialTemplate(): Promise<
      Awaited<ReturnType<typeof produceWorkerMaterialTemplate>>
    >;
    produceWorkerStaticSwitchMaterial(): Promise<
      Awaited<ReturnType<typeof produceWorkerStaticSwitchMaterial>>
    >;
  }
}
