import { meshAssetContribution } from '@forgeax/engine-geometry';
import { serializeCookedMaterialRecord } from '@forgeax/engine-pack';
import { createRuntimePackPublication } from '@forgeax/engine-pack/runtime';
import { ShaderRegistry } from '@forgeax/engine-shader';
import {
  type AssetPublicationExternalEvidence,
  type CatalogEntry,
  ok,
} from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import {
  createFixedRuntimePackSnapshot,
  prepareRuntimePackContent,
  RuntimePackProducer,
} from '../../../import/src/runtime-pack.js';
import { parseRuntimePackSnapshot } from '../../../import/src/runtime-pack-content.js';
import { scriptablePackFingerprint } from '../../../import/src/scriptable-pack-fingerprint.js';
import { materialContribution } from '../../../render/src/assets/asset-decoders';
import { AssetRegistry } from '../asset-registry.js';
import { captureAssetPublication } from '../capture-publication.js';
import { createCatalogSource } from '../catalog-source.js';
import { retainAssetPublications } from '../retain-publication.js';
import { validateAssetPublication } from '../validate-publication.js';
import { defined } from './assert-defined.js';
import { materialRecordFixture } from './fixtures/material-publication.js';
import { loadFixtureAsset, runtimePackDecoders } from './fixtures/runtime-pack-decoders';

const root = '01900000-0000-7000-8000-000000000961';
const middle = '01900000-0000-7000-8000-000000000962';
const leaf = '01900000-0000-7000-8000-000000000963';

async function material(
  guid: string,
  parent?: string | readonly string[],
  generation?: number,
  externalEvidence: readonly AssetPublicationExternalEvidence[] = [],
  packageUrl = `https://fixed.invalid/${guid}/pack.json`,
) {
  const original = materialRecordFixture({ guid });
  const refs = typeof parent === 'string' ? [parent] : (parent ?? []);
  const record = { ...original, refs: { ...original.refs, textures: refs } };
  const publication = createRuntimePackPublication({
    scopeId: 'restored',
    sourcePath: guid,
    sourceRevision: 'original',
    packageUrl,
    externalEvidence,
    ...(generation === undefined ? {} : { generation }),
    pack: {
      assets: [
        {
          guid,
          kind: 'material',
          payload: {
            kind: 'material',
            ...record.resolved,
            cooked: JSON.parse(serializeCookedMaterialRecord(record)),
          },
          refs,
          artifacts: Object.fromEntries(
            record.programs.map(({ artifact }) => [
              artifact.path,
              {
                path: artifact.path,
                mediaType: artifact.mediaType,
                contentEncoding: 'identity',
                byteLength: artifact.bytes.length,
                integrity: { algorithm: 'sha256', digest: artifact.digest },
              },
            ]),
          ),
        },
      ],
    },
  });
  // Ordinary shipped refs need not have historical content-read evidence.
  expect(publication.publication.externalEvidence).toEqual(externalEvidence);
  const row: CatalogEntry = {
    guid,
    kind: 'material',
    sourcePath: guid,
    packageUrl,
    publication: publication.publication,
  };
  const blobs = new Map(
    record.programs.map(({ artifact }) => [
      `${packageUrl.slice(0, packageUrl.lastIndexOf('/') + 1)}${artifact.path}`,
      artifact.bytes,
    ]),
  );
  const fetcher: typeof fetch = async (url) => {
    if (String(url) === packageUrl) return new Response(JSON.stringify(publication.pack));
    const bytes = blobs.get(String(url));
    return bytes ? new Response(new Uint8Array(bytes)) : new Response('', { status: 404 });
  };
  const fixed = (
    await captureAssetPublication(row, [row], createCatalogSource({ entries: [row] }), fetcher)
  ).unwrap();
  return { row, fixed, fetcher };
}

it('decodes retained artifacts from a relative locator after its Catalog view retires', async () => {
  vi.stubGlobal('location', { href: 'about:srcdoc' });
  const registry = new AssetRegistry({ scopeId: 'restored' });
  registry.installDecoder(materialContribution.kind, materialContribution.decoder);
  try {
    const original = await material(root, undefined, undefined, [], '/retained/pack.json');
    const { proxy: entries, revoke } = Proxy.revocable([original.row], {});
    const source = createCatalogSource({ entries });
    registry.setCatalogSource(source, original.fetcher);
    const output = defined(original.row.publication?.outputs[0]);
    const pins = await retainAssetPublications(
      registry,
      new Map([[root, output.digest]]),
      entries,
      source,
      original.fetcher,
    );
    revoke();
    const { asset } = defined(pins.get(root));
    expect(typeof asset).toBe('function');
    expect((typeof asset === 'function' ? await asset() : asset).kind).toBe('material');
  } finally {
    registry.dispose();
    vi.unstubAllGlobals();
  }
});

function producer(current: readonly CatalogEntry[] = []) {
  return new RuntimePackProducer({
    scopeId: 'restored',
    assetSource: {
      currentRow: (guid) => current.find((row) => row.guid === guid),
      exportSource: async () => {
        throw new Error('saved fixed closure must not read live producer inputs');
      },
    },
    validate: (state, fetcher, dependencies) =>
      validateAssetPublication(state.rows, fetcher, undefined, {
        ...{ dependencies },
        decoders: runtimePackDecoders,
      }),
  });
}

it.each([
  'unavailable',
  'changed',
] as const)('retains historical content evidence without substituting live inputs (%s)', async (mode) => {
  const evidence: AssetPublicationExternalEvidence = {
    guid: leaf,
    usage: 'content',
    digest: `sha256:${'f'.repeat(64)}`,
    generation: 1,
  };
  const original = await material(root, undefined, undefined, [evidence]);
  const live = await material(leaf, undefined, 2);
  const entries = [original.row, ...(mode === 'changed' ? [live.row] : [])];
  const source = createCatalogSource({ entries });
  const reads: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    reads.push(String(url));
    return original.fetcher(url, init);
  };
  const registry = new AssetRegistry({ scopeId: 'restored' });
  const restored = producer(mode === 'changed' ? [live.row] : []);
  registry.setCatalogSource(source, fetcher);
  try {
    const output = defined(original.row.publication?.outputs[0]);
    const retained = await retainAssetPublications(
      registry,
      new Map([[root, output.digest]]),
      entries,
      source,
      fetcher,
    );
    const pin = defined(retained.get(root));
    expect(pin.recipe.dependencies.size).toBe(0);
    expect(pin.recipe.fixed.pack).toEqual(original.fixed.pack);
    expect(pin.recipe.fixed.blobs).toEqual(original.fixed.blobs);
    expect(pin.recipe.fixed.rows[0]?.publication?.externalEvidence).toEqual([evidence]);
    expect(reads.every((url) => !url.includes(leaf))).toBe(true);
    const saved = await createFixedRuntimePackSnapshot(pin.recipe.fixed);
    (await restored.restore(JSON.parse(JSON.stringify(saved)))).unwrap();
    const recovered = defined(restored.rows().find((row) => row.guid === root));
    expect(recovered.publication?.outputs).toEqual(original.row.publication?.outputs);
    expect(recovered.publication?.externalEvidence).toEqual([evidence]);
    expect(restored.rows().some((row) => row.guid === leaf)).toBe(false);
    expect(await (await restored.fetch(recovered.packageUrl)).json()).toEqual(original.fixed.pack);
    for (const [path, bytes] of Object.entries(original.fixed.blobs)) {
      const response = await restored.fetch(new URL(path, recovered.packageUrl).href);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    }
  } finally {
    registry.clearCatalogSource();
    restored.dispose();
  }
});

it.each([
  'reference',
  'both',
] as const)('rejects changed retained %s versions by digest and generation', async (usage) => {
  const child = await material(leaf, undefined, 2);
  const childOutput = defined(child.row.publication?.outputs[0]);
  for (const changed of ['digest', 'generation'] as const) {
    const evidence: AssetPublicationExternalEvidence = {
      guid: leaf,
      usage,
      digest: changed === 'digest' ? `sha256:${'f'.repeat(64)}` : childOutput.digest,
      generation: changed === 'generation' ? 1 : 2,
    };
    const original = await material(root, leaf, undefined, [evidence]);
    const entries = [original.row, child.row];
    const source = createCatalogSource({ entries });
    const fetcher: typeof fetch = (url, init) =>
      String(url).includes(leaf) ? child.fetcher(url, init) : original.fetcher(url, init);
    const registry = new AssetRegistry({ scopeId: 'restored' });
    registry.setCatalogSource(source, fetcher);
    try {
      await expect(
        retainAssetPublications(
          registry,
          new Map([[root, defined(original.row.publication?.outputs[0]).digest]]),
          entries,
          source,
          fetcher,
        ),
      ).rejects.toThrow(`dependency version changed ${leaf}`);
    } finally {
      registry.clearCatalogSource();
    }
  }
});

it('uses the same reference closure to save and restore independent fixed publication evidence', async () => {
  const child = await material(leaf);
  const evidence = {
    guid: leaf,
    usage: 'reference' as const,
    digest: defined(child.row.publication?.outputs[0]).digest,
  };
  const source = await material(root, undefined, undefined, [evidence]);
  const childSource = await createFixedRuntimePackSnapshot(child.fixed);
  const saved = await createFixedRuntimePackSnapshot(source.fixed, new Map([[leaf, childSource]]));
  const target = producer();
  try {
    (await target.restore(saved)).unwrap();
    expect(target.rows().map((row) => row.guid)).toEqual([leaf, root]);
  } finally {
    target.dispose();
  }
});

it('shares fixed rebuilds and reuses owned dependencies only while their full closure stays current', async () => {
  const right = '01900000-0000-7000-8000-000000000964';
  let child = await material(leaf);
  const left = await material(middle, leaf);
  const other = await material(right, leaf);
  const savedChild = await createFixedRuntimePackSnapshot(child.fixed);
  const sources = new Map([
    [middle, await createFixedRuntimePackSnapshot(left.fixed, new Map([[leaf, savedChild]]))],
    [right, await createFixedRuntimePackSnapshot(other.fixed, new Map([[leaf, savedChild]]))],
  ]);
  const validations: string[] = [];
  const target = new RuntimePackProducer({
    scopeId: 'shared-fixed',
    assetSource: {
      currentRow: (guid) => [child.row, left.row, other.row].find((row) => row.guid === guid),
      exportSource: async (versions) => {
        const selected = [...versions.keys()].map((guid) => {
          const source = sources.get(guid);
          if (!source) throw new Error(`missing source ${guid}`);
          return parseRuntimePackSnapshot(source);
        });
        return {
          schemaVersion: 'runtime-pack-source/3',
          packs: [],
          instances: [],
          recipeRoots: [...new Set(selected.flatMap((source) => source.recipeRoots ?? []))],
          closure: {
            contents: {},
            bindings: {},
            recipes: Object.assign({}, ...selected.map((source) => source.closure?.recipes)),
          },
        };
      },
    },
    validate: (state, fetcher, dependencies) => {
      validations.push(...state.rows.map((row) => row.guid));
      return validateAssetPublication(state.rows, fetcher, undefined, {
        ...{ dependencies },
        decoders: runtimePackDecoders,
      });
    },
  });
  try {
    for (const packageId of [
      '01900000-0000-7000-8000-000000000965',
      '01900000-0000-7000-8000-000000000966',
      '01900000-0000-7000-8000-000000000967',
    ]) {
      if (packageId.endsWith('967')) {
        child = await material(leaf, undefined, child.fixed.pack.generation + 1);
        const saved = await createFixedRuntimePackSnapshot(child.fixed);
        sources.set(
          middle,
          await createFixedRuntimePackSnapshot(left.fixed, new Map([[leaf, saved]])),
        );
        sources.set(
          right,
          await createFixedRuntimePackSnapshot(other.fixed, new Map([[leaf, saved]])),
        );
      }
      validations.length = 0;
      const content = (
        await prepareRuntimePackContent(
          packageId,
          { sampler: { kind: 'sampler' } },
          {
            dependencies: Object.fromEntries(
              [left.row, other.row].map((row) => [
                row.guid,
                defined(defined(row.publication).outputs[0]).digest,
              ]),
            ),
          },
        )
      ).unwrap();
      (await target.admit(content)).unwrap();
      const rebuilds = packageId.endsWith('966') ? 0 : 1;
      expect(validations.filter((guid) => guid === leaf)).toHaveLength(rebuilds);
      expect(validations.filter((guid) => guid === middle)).toHaveLength(rebuilds);
      expect(validations.filter((guid) => guid === right)).toHaveLength(rebuilds);
    }
  } finally {
    target.dispose();
  }
});

it.each([
  false,
  true,
])('rejects conflicting shared source nodes regardless of root order (reverse=%s)', async (reverse) => {
  const right = '01900000-0000-7000-8000-000000000964';
  const child = await material(leaf);
  const left = await material(middle, leaf);
  const other = await material(right, leaf);
  const joined = await material(root, reverse ? [right, middle] : [middle, right]);
  const savedChild = await createFixedRuntimePackSnapshot(child.fixed);
  const savedLeft = await createFixedRuntimePackSnapshot(left.fixed, new Map([[leaf, savedChild]]));
  const savedRight = await createFixedRuntimePackSnapshot(
    other.fixed,
    new Map([[leaf, savedChild]]),
  );
  const id = defined(savedChild.recipeRoots?.[0]);
  const corrupt = defined(savedLeft.closure?.recipes[id]);
  if (!('fixed' in corrupt)) throw new Error('expected fixed child');
  Reflect.set(corrupt.fixed.pack, 'scopeId', 'corrupt-shared-source');
  await expect(
    createFixedRuntimePackSnapshot(
      joined.fixed,
      new Map([
        [middle, savedLeft],
        [right, savedRight],
      ]),
    ),
  ).rejects.toThrow('conflicting source node');
});

it('accepts shared source objects with different property order', async () => {
  const right = '01900000-0000-7000-8000-000000000964';
  const child = await material(leaf);
  const left = await material(middle, leaf);
  const other = await material(right, leaf);
  const joined = await material(root, [middle, right]);
  const savedChild = await createFixedRuntimePackSnapshot(child.fixed);
  const savedLeft = await createFixedRuntimePackSnapshot(left.fixed, new Map([[leaf, savedChild]]));
  const savedRight = await createFixedRuntimePackSnapshot(
    other.fixed,
    new Map([[leaf, savedChild]]),
  );
  const id = defined(savedChild.recipeRoots?.[0]);
  const recipe = defined(savedRight.closure?.recipes[id]);
  Reflect.set(
    defined(savedRight.closure).recipes,
    id,
    Object.fromEntries(Object.entries(recipe).reverse()),
  );
  const saved = await createFixedRuntimePackSnapshot(
    joined.fixed,
    new Map([
      [middle, savedLeft],
      [right, savedRight],
    ]),
  );
  const target = producer();
  try {
    expect((await target.restore(saved)).ok).toBe(true);
  } finally {
    target.dispose();
  }
});

it('uses native fingerprint hashing when capturing and restoring fixed dependencies', async () => {
  const source = await material(leaf);
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let fingerprints = 0;
  const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation((algorithm, input) => {
    const bytes = ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, Math.min(input.byteLength, 30))
      : new Uint8Array(input, 0, Math.min(input.byteLength, 30));
    if (new TextDecoder().decode(bytes).startsWith('scriptable-pack-fingerprint/3:'))
      fingerprints++;
    return digest(algorithm, input);
  });
  const target = producer();
  try {
    const pending = createFixedRuntimePackSnapshot(source.fixed);
    Reflect.set(source.fixed.pack, 'scopeId', 'mutated-after-capture');
    const snapshot = await pending;
    const saved = Object.values(snapshot.closure?.recipes ?? {})[0];
    expect(saved && 'fixed' in saved && saved.fixed.pack.scopeId).toBe('restored');
    expect(snapshot.schemaVersion).toBe('runtime-pack-source/3');
    expect(saved).not.toHaveProperty('outputs');
    expect(fingerprints).toBeGreaterThan(0);
    fingerprints = 0;
    expect((await target.restore(snapshot)).ok).toBe(true);
    expect(fingerprints).toBeGreaterThanOrEqual(2);
  } finally {
    spy.mockRestore();
    target.dispose();
  }
});

it('restores version 2 fixed recipes under their original fingerprint', async () => {
  const source = await material(root);
  const snapshot = parseRuntimePackSnapshot(await createFixedRuntimePackSnapshot(source.fixed));
  const [saved] = Object.values(snapshot.closure?.recipes ?? {});
  if (!snapshot.closure || !saved || !('fixed' in saved) || !source.row.publication)
    throw new Error('missing fixed recipe');
  const oldRecipe = { ...saved, outputs: source.row.publication.outputs };
  const oldId = scriptablePackFingerprint(oldRecipe);
  const target = producer();
  try {
    const restored = await target.restore({
      ...snapshot,
      schemaVersion: 'runtime-pack-source/2',
      recipeRoots: [oldId],
      closure: { ...snapshot.closure, recipes: { [oldId]: oldRecipe } },
    });
    expect(restored.ok).toBe(true);
    expect(target.catalogRow(root)?.publication?.digest).toBe(source.row.publication.digest);
  } finally {
    target.dispose();
  }
});

it.each([
  1, 3,
])('cancels a fixed dependency restore at native fingerprint %s before publication', async (cancelAt) => {
  const child = await material(leaf);
  const source = await material(root, leaf);
  const savedChild = await createFixedRuntimePackSnapshot(child.fixed);
  const snapshot = await createFixedRuntimePackSnapshot(
    source.fixed,
    new Map([[leaf, savedChild]]),
  );
  const controller = new AbortController();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let fingerprints = 0;
  const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation((algorithm, input) => {
    const bytes = ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, Math.min(input.byteLength, 30))
      : new Uint8Array(input, 0, Math.min(input.byteLength, 30));
    if (
      new TextDecoder().decode(bytes).startsWith('scriptable-pack-fingerprint/3:') &&
      ++fingerprints === cancelAt
    )
      controller.abort();
    return digest(algorithm, input);
  });
  const target = producer();
  try {
    const result = await target.restore(snapshot, controller.signal);
    expect(fingerprints).toBe(cancelAt);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('runtime-pack-cancelled');
    expect(target.rows()).toEqual([]);
  } finally {
    spy.mockRestore();
    target.dispose();
  }
});

it.each([
  'digest',
  'generation',
])('rejects a transitive fixed reference with a different %s even when the direct reference matches', async (difference) => {
  const c = await material(leaf);
  const b = await material(middle, leaf);
  const a = await material(root, middle);
  const savedC = await createFixedRuntimePackSnapshot(c.fixed);
  const savedB = await createFixedRuntimePackSnapshot(b.fixed, new Map([[leaf, savedC]]));
  const saved = await createFixedRuntimePackSnapshot(a.fixed, new Map([[middle, savedB]]));
  const publication = c.row.publication;
  if (!publication) throw new Error('missing publication');
  const changed = {
    ...c.row,
    publication:
      difference === 'generation'
        ? { ...publication, generation: publication.generation + 1 }
        : {
            ...publication,
            outputs: publication.outputs.map((output) => ({
              ...output,
              digest: `sha256:${'e'.repeat(64)}`,
            })),
          },
  };
  const target = producer([b.row, changed]);
  try {
    expect((await target.restore(saved)).ok).toBe(false);
    expect(target.rows()).toEqual([]);
  } finally {
    target.dispose();
  }
});

it('restores a missing transitive reference while reusing the matching middle publication', async () => {
  const c = await material(leaf);
  const b = await material(middle, leaf);
  const a = await material(root, middle);
  const saved = await createFixedRuntimePackSnapshot(
    a.fixed,
    new Map([
      [
        middle,
        await createFixedRuntimePackSnapshot(
          b.fixed,
          new Map([[leaf, await createFixedRuntimePackSnapshot(c.fixed)]]),
        ),
      ],
    ]),
  );
  const target = producer([b.row]);
  const registry = new AssetRegistry({
    scopeId: 'restored',
    shaderRegistry: new ShaderRegistry({ manifestUrl: undefined }),
  });
  registry.installDecoder(meshAssetContribution.kind, meshAssetContribution.decoder);
  registry.installDecoder(materialContribution.kind, materialContribution.decoder);
  try {
    const result = await target.restore(JSON.parse(JSON.stringify(saved)));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(
      target
        .rows()
        .map((row) => row.guid)
        .sort(),
    ).toEqual([root, leaf].sort());
    registry.setCatalogSource(
      { enumerate: async () => ok([b.row, ...target.rows()]), subscribe: () => () => {} },
      async (url, init) => {
        const response = await target.fetch(url, init);
        return response.status === 404 ? b.fetcher(url, init) : response;
      },
    );
    const loaded = await loadFixtureAsset(registry, root, 'material');
    expect(loaded.ok, JSON.stringify(loaded)).toBe(true);
  } finally {
    registry.clearCatalogSource();
    target.dispose();
  }
});

it('rejects two reference paths retaining different generations of the same content', async () => {
  const right = '01900000-0000-7000-8000-000000000964';
  const old = await material(leaf);
  const newer = await material(leaf, undefined, old.fixed.pack.generation + 1);
  expect(old.fixed.pack.digest).toBe(newer.fixed.pack.digest);
  const leftParent = await material(middle, leaf);
  const rightParent = await material(right, leaf);
  const joined = await material(root, [middle, right]);
  const saved = await createFixedRuntimePackSnapshot(
    joined.fixed,
    new Map([
      [
        middle,
        await createFixedRuntimePackSnapshot(
          leftParent.fixed,
          new Map([[leaf, await createFixedRuntimePackSnapshot(old.fixed)]]),
        ),
      ],
      [
        right,
        await createFixedRuntimePackSnapshot(
          rightParent.fixed,
          new Map([[leaf, await createFixedRuntimePackSnapshot(newer.fixed)]]),
        ),
      ],
    ]),
  );
  const target = producer();
  try {
    const result = await target.restore(saved);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain('reference closure has conflicting versions');
    expect(target.rows()).toEqual([]);
  } finally {
    target.dispose();
  }
});
