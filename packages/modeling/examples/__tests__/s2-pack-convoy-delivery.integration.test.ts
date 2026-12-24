import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { validateMeshPayload } from '@forgeax/engine-geometry';
import { NativeCookerRegistry } from '@forgeax/engine-pack/native-cooker';
import { AssetGuid, type PackageId } from '@forgeax/engine-pack/source';
import type {
  AnimationClip,
  Asset,
  AssetHandle,
  MaterialAsset,
  MeshAsset,
  SkinAsset,
  TextureAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import cratePack from '../crate/crate.pack.ts';
import wheelRimPack from '../wheel-rim/wheel-rim.pack.ts';
import { type AssetsJob, assetsJobSources, createMeshJobCooker } from '../../src/tools/index';

const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../..');

function meshBufferSha256(mesh: MeshAsset): string {
  const h = createHash('sha256');
  h.update(Buffer.from(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength));
  if (mesh.indices !== undefined) {
    h.update(Buffer.from(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength));
  }
  return h.digest('hex');
}

function collectTextureGuidsFromValue(value: unknown, out: Set<string>): void {
  if (typeof value !== 'object' || value === null) return;
  const rec = value as Record<string, unknown>;
  if (typeof rec.texture === 'string') {
    out.add(rec.texture);
  }
  for (const child of Object.values(rec)) {
    if (typeof child === 'object' && child !== null) collectTextureGuidsFromValue(child, out);
  }
}

interface ConvoyJobModule {
  readonly CONVOY_OUTPUT_KEYS: readonly string[];
  readonly CONVOY_JOB: AssetsJob<{ readonly resolution: number }>;
  readonly buildConvoyWithDiagnostics: (
    params: { readonly resolution: number },
    context: { readonly packageId: PackageId },
  ) => Promise<
    | {
        readonly ok: true;
        readonly value: {
          readonly outputs: Readonly<Record<string, Asset>>;
          readonly bakeSummary: {
            readonly resolution: number;
            readonly errorCodes: readonly string[];
            readonly warnCodes: readonly string[];
            readonly covered: number;
            readonly rayHits: number;
            readonly groups: readonly {
              readonly id: string;
              readonly samples: number;
              readonly rayHits: number;
              readonly nearest: number;
              readonly clipped: number;
              readonly steepArea: number;
              readonly strayParts: number;
            }[];
          };
        };
      }
    | { readonly ok: false; readonly error: { readonly code: string; readonly expected: string } }
  >;
}

interface CharacterPackModule {
  readonly default: {
    readonly packageId: PackageId;
    readonly parameters: readonly { readonly name: string; readonly default: number }[];
    readonly build: (ctx: {
      readonly packageId: PackageId;
      readonly values: Readonly<Record<string, unknown>>;
    }) => Promise<
      | { readonly ok: true; readonly value: Readonly<Record<string, unknown>> }
      | { readonly ok: false; readonly error: unknown }
    >;
  };
}

describe('S2 real Pack producers, game-3d Convoy 19-output integrity, and hot-reload recook', () => {
  it('verifies real modeling Packs (crate & wheel-rim) through live AssetRegistry same-handle replacement and failure rollback', () => {
    const registry = new AssetRegistry();

    const buildCrateAt = (width: number) => {
      const built = cratePack.build({
        packageId: cratePack.packageId,
        values: { width, height: 0.5, depth: 0.5 },
      } as never);
      if (built instanceof Promise) throw new Error('expected sync cratePack.build');
      if (!built.ok) throw built.error;
      return built.value['mesh/crate'] as MeshAsset;
    };

    const readLiveSummary = (handle: AssetHandle<'mesh'>) => {
      const live = registry.read(handle).unwrap();
      const sha = createHash('sha256')
        .update(Buffer.from(live.vertices.buffer, live.vertices.byteOffset, live.vertices.byteLength))
        .update(
          live.indices === undefined
            ? Buffer.alloc(0)
            : Buffer.from(live.indices.buffer, live.indices.byteOffset, live.indices.byteLength),
        )
        .update(JSON.stringify(live.submeshes))
        .update(JSON.stringify(live.materialSlots))
        .digest('hex');
      return {
        sha,
        rawBufferSha: meshBufferSha256(live),
        byteLength: live.vertices.byteLength + (live.indices?.byteLength ?? 0),
        bounds: Array.from(live.aabb ?? []),
      };
    };

    const crateInitial = buildCrateAt(0.8);
    expect(validateMeshPayload(crateInitial, crateInitial.vertices)).toBeNull();
    expect((crateInitial.indices?.length ?? 0) / 3).toBeGreaterThan(100);
    expect(crateInitial.attributes.normal).toBeDefined();
    expect(crateInitial.attributes.uv).toBeDefined();
    expect(crateInitial.attributes.tangent).toBeDefined();
    const handle = registry.create(crateInitial).unwrap();
    const p0 = readLiveSummary(handle);

    // Parameter rebuild to width = 1.1 updates geometry via same-handle AssetRegistry.replace
    const crateWide = buildCrateAt(1.1);
    expect(validateMeshPayload(crateWide, crateWide.vertices)).toBeNull();
    expect(registry.replace(handle, crateWide).ok).toBe(true);
    const p1 = readLiveSummary(handle);
    expect(p1.sha).not.toBe(p0.sha);

    // Fault 1: duplicate material slots rejected directly by AssetRegistry.replace; live handle retains p1
    const duplicateSlotMesh: MeshAsset = {
      ...crateInitial,
      materialSlots: crateInitial.materialSlots.map((s) => ({ ...s, slotName: 'duplicate' })),
    };
    const replaceDup = registry.replace(handle, duplicateSlotMesh);
    expect(replaceDup.ok).toBe(false);
    expect(readLiveSummary(handle)).toEqual(p1);

    // Fault 2: truncated packed vertices rejected directly by AssetRegistry.replace; live handle retains p1
    const truncatedPacked: MeshAsset = {
      ...crateInitial,
      vertices: crateInitial.vertices.slice(1),
    };
    const replaceTrunc = registry.replace(handle, truncatedPacked);
    expect(replaceTrunc.ok).toBe(false);
    if (!replaceTrunc.ok) {
      expect(replaceTrunc.error.code).toBe('mesh-vertex-stride-mismatch');
    }
    expect(readLiveSummary(handle)).toEqual(p1);

    // Reverting parameter back to width = 0.8 restores exact initial bytes on same handle
    const crateRestored = buildCrateAt(0.8);
    expect(registry.replace(handle, crateRestored).ok).toBe(true);
    const p4 = readLiveSummary(handle);
    expect(p4).toEqual(p0);
    registry.release(handle);

    // Wheel-rim Pack parameter rebuild (5 -> 7 -> 5 spokes)
    const rimAt = (spokes: number) => {
      const built = wheelRimPack.build({
        packageId: wheelRimPack.packageId,
        values: { diameter: 0.508, width: 0.2413, spokes, offset: 0.04 },
      } as never);
      if (built instanceof Promise) throw new Error('expected sync wheelRimPack.build');
      if (!built.ok) throw built.error;
      return built.value['mesh/wheel-rim'] as MeshAsset;
    };
    const rim5 = rimAt(5);
    const rim7 = rimAt(7);
    const rim5Again = rimAt(5);
    expect(validateMeshPayload(rim5, rim5.vertices)).toBeNull();
    expect(validateMeshPayload(rim7, rim7.vertices)).toBeNull();
    expect(rim7.indices?.length).toBeGreaterThan(rim5.indices?.length ?? 0);
    expect(meshBufferSha256(rim5Again)).toBe(meshBufferSha256(rim5));

    const evidenceDir = process.env.FORGEAX_S2_EVIDENCE_DIR;
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(
        join(evidenceDir, 'pack-reload-delivery.json'),
        JSON.stringify(
          {
            cratePackLiveRegistryReplace: {
              initialTriangles: (crateInitial.indices?.length ?? 0) / 3,
              initialVertices: (crateInitial.attributes.position as Float32Array).length / 3,
              initialRawBytes: p0.byteLength,
              initialRawBufferSha256: p0.rawBufferSha,
              initialCombinedSha256: p0.sha,
              wideRawBufferSha256: p1.rawBufferSha,
              wideCombinedSha256: p1.sha,
              duplicateSlotRejectedByAssetRegistry: !replaceDup.ok,
              truncatedPackedRejectedByAssetRegistry: !replaceTrunc.ok,
              preservedWideShaAcrossFailures: true,
              restoredMatchesInitial: p4.sha === p0.sha,
            },
            wheelRimPackParameterRebuild: {
              spokes5Indices: rim5.indices?.length ?? 0,
              spokes7Indices: rim7.indices?.length ?? 0,
              spokes5RestoredIndices: rim5Again.indices?.length ?? 0,
              restoredMatchesInitial: meshBufferSha256(rim5Again) === meshBufferSha256(rim5),
            },
          },
          null,
          2,
        ),
      );
    }
  });

  it('verifies templates/game-3d Convoy 19 outputs, cross-GUID bindings, bake diagnostics, stale manifest refusal, and 512<->1024 cooker hot-reload', {
    timeout: 240_000,
  }, async () => {
    const convoyMod = (await import(
      pathToFileURL(resolve(REPO_ROOT, 'templates/game-3d/assets/player/convoy-job.ts')).href
    )) as ConvoyJobModule;
    const charPackMod = (await import(
      pathToFileURL(resolve(REPO_ROOT, 'templates/game-3d/assets/player/character.pack.ts')).href
    )) as CharacterPackModule;

    const characterPack = charPackMod.default;
    const packageId = characterPack.packageId;
    expect(convoyMod.CONVOY_OUTPUT_KEYS.length).toBe(19);

    // 1. character.pack.ts emits all 19 deferred cook sources
    const packSources512 = await characterPack.build({ packageId, values: { resolution: 512 } });
    expect(packSources512.ok).toBe(true);
    if (!packSources512.ok) throw new Error('character.pack.ts failed');
    expect(Object.keys(packSources512.value).sort()).toEqual(
      [...convoyMod.CONVOY_OUTPUT_KEYS].sort(),
    );

    // 2. Full diagnostics build at 512: verify all 19 outputs, GUID cross-references, and retained bake diagnostics
    const diag512 = await convoyMod.buildConvoyWithDiagnostics({ resolution: 512 }, { packageId });
    expect(diag512.ok).toBe(true);
    if (!diag512.ok) throw new Error(diag512.error.expected);

    const { outputs, bakeSummary } = diag512.value;
    expect(Object.keys(outputs).sort()).toEqual([...convoyMod.CONVOY_OUTPUT_KEYS].sort());

    // Verify retained same-call bake diagnostics (zero re-bake)
    expect(bakeSummary.resolution).toBe(512);
    expect(bakeSummary.covered).toBeGreaterThan(0);
    expect(bakeSummary.rayHits).toBeGreaterThan(0);
    expect(bakeSummary.groups.length).toBeGreaterThan(0);
    expect(bakeSummary.groups.every((g) => g.samples === 0 || g.rayHits > 0)).toBe(true);

    // Verify exported player mesh facts & GUID bindings across mesh -> materials -> textures and skin -> skeleton
    const derivedGuids = new Map<string, string>(
      convoyMod.CONVOY_OUTPUT_KEYS.map((key) => [
        key,
        AssetGuid.format(AssetGuid.derive(packageId, key)),
      ]),
    );
    const guidToKey = new Map<string, string>([...derivedGuids.entries()].map(([k, g]) => [g, k]));

    const playerMesh = outputs['mesh/player'] as MeshAsset;
    expect(validateMeshPayload(playerMesh, playerMesh.vertices)).toBeNull();
    expect((playerMesh.indices?.length ?? 0) / 3).toBe(21756);
    expect((playerMesh.attributes.position as Float32Array).length / 3).toBe(24491);
    expect(playerMesh.attributes.normal).toBeDefined();
    expect(playerMesh.attributes.uv).toBeDefined();
    expect(playerMesh.attributes.tangent).toBeDefined();
    expect(playerMesh.attributes.skinIndex).toBeDefined();
    expect(playerMesh.attributes.skinWeight).toBeDefined();
    expect(playerMesh.collision).toBeUndefined();
    expect(playerMesh.submeshes.length).toBe(5);
    expect(playerMesh.materialSlots.length).toBe(5);
    for (const slot of playerMesh.materialSlots) {
      expect(slot.defaultMaterial).toBeDefined();
      const matGuid = AssetGuid.format(slot.defaultMaterial as never);
      const matKey = `material/${slot.slotName}`;
      expect(matGuid).toBe(derivedGuids.get(matKey));
      expect(outputs[matKey]?.kind).toBe('material');
    }

    const skinIndices = playerMesh.attributes.skinIndex as Uint16Array;
    const skin = outputs['rig/player-skin'] as SkinAsset;
    expect(skin.skeletonGuid).toBe(derivedGuids.get('rig/player-skeleton'));
    expect(skin.jointPaths.length).toBe(35);
    for (let i = 0; i < skinIndices.length; i++) {
      expect(skinIndices[i]).toBeLessThan(skin.jointPaths.length);
    }
    expect(outputs['rig/player-skeleton']?.kind).toBe('skeleton');

    const referencedTextureKeys = new Set<string>();
    for (const key of convoyMod.CONVOY_OUTPUT_KEYS.filter((k) => k.startsWith('material/'))) {
      const mat = outputs[key] as MaterialAsset;
      const texGuids = new Set<string>();
      collectTextureGuidsFromValue(mat, texGuids);
      expect(texGuids.size).toBeGreaterThan(0);
      for (const tg of texGuids) {
        const texKey = guidToKey.get(tg);
        expect(texKey).toBeDefined();
        if (texKey !== undefined) {
          referencedTextureKeys.add(texKey);
          const tex = outputs[texKey] as TextureAsset;
          expect(tex.kind).toBe('texture');
          expect(tex.data.byteLength).toBeGreaterThan(0);
        }
      }
    }
    expect(referencedTextureKeys.size).toBe(8);

    for (const clipKey of [
      'animation/player-transform',
      'animation/player-wheels',
      'animation/player-walk',
    ]) {
      const clip = outputs[clipKey] as AnimationClip;
      expect(clip.kind).toBe('animation-clip');
      expect(clip.channels.length).toBeGreaterThan(0);
    }

    // 3. NativeCookerRegistry: stale manifest (1 missing output key) is rejected at assetsJobOutputs
    const registry = new NativeCookerRegistry();
    registry.register(createMeshJobCooker([convoyMod.CONVOY_JOB], { timeoutMs: 180_000 }));

    const staleSources = await assetsJobSources(convoyMod.CONVOY_JOB, {
      key: 'convoy',
      packageId,
      params: { resolution: 512 },
      outputs: convoyMod.CONVOY_OUTPUT_KEYS.slice(0, -1),
    });
    if (!staleSources.ok) throw staleSources.error;
    const staleMeshEntry = staleSources.value['mesh/player'] as { readonly source: unknown };
    const staleDraft = await registry.runDraft('modeling-mesh-job', {
      guid: derivedGuids.get('mesh/player') as string,
      source: JSON.parse(JSON.stringify(staleMeshEntry.source)),
    });
    expect(staleDraft.ok).toBe(false);
    if (!staleDraft.ok) {
      expect(JSON.stringify(staleDraft.error)).toMatch(/assetsJobOutputs/);
    }

    // 4. Cooker hot-reload / recook across resolution 512 -> 1024 -> 512
    const cookNormalAt = async (resolution: number) => {
      const packRes = await characterPack.build({ packageId, values: { resolution } });
      if (!packRes.ok) throw new Error('pack build failed');
      const entry = packRes.value['texture/convoy-normal'] as { readonly source: unknown };
      const draft = await registry.runDraft('modeling-mesh-job', {
        guid: derivedGuids.get('texture/convoy-normal') as string,
        source: JSON.parse(JSON.stringify(entry.source)),
      });
      if (!draft.ok) throw new Error(JSON.stringify(draft.error));
      return draft.value;
    };

    const cooked512 = await cookNormalAt(512);
    const tex512 = cooked512.payload as TextureAsset;
    expect(tex512.shape.extent).toMatchObject({ width: 512, height: 512 });

    const cooked1024 = await cookNormalAt(1024);
    const tex1024 = cooked1024.payload as TextureAsset;
    expect(tex1024.shape.extent).toMatchObject({ width: 1024, height: 1024 });
    expect(cooked1024.inputFingerprint).not.toBe(cooked512.inputFingerprint);
    expect(tex1024.data.byteLength).toBeGreaterThan(tex512.data.byteLength);

    const cooked512Reloaded = await cookNormalAt(512);
    expect(cooked512Reloaded.inputFingerprint).toBe(cooked512.inputFingerprint);

    const evidenceDir = process.env.FORGEAX_S2_EVIDENCE_DIR;
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(
        join(evidenceDir, 'convoy-template-delivery.json'),
        JSON.stringify(
          {
            convoyTemplate: {
              outputCount: convoyMod.CONVOY_OUTPUT_KEYS.length,
              outputKeys: convoyMod.CONVOY_OUTPUT_KEYS,
              meshPlayer: {
                triangles: (playerMesh.indices?.length ?? 0) / 3,
                vertices: (playerMesh.attributes.position as Float32Array).length / 3,
                rawBytes: playerMesh.vertices.byteLength + (playerMesh.indices?.byteLength ?? 0),
                submeshes: playerMesh.submeshes.length,
                materialSlots: playerMesh.materialSlots.map((slot) => slot.slotName),
                skinJoints: skin.jointPaths.length,
              },
              referencedTexturesVerified: [...referencedTextureKeys].sort(),
              bakeSummary512: bakeSummary,
              staleManifestRefusedWithAssetsJobOutputs: !staleDraft.ok,
              hotReloadRecook: {
                res512Extent: tex512.shape.extent,
                res512Bytes: tex512.data.byteLength,
                res512Fingerprint: cooked512.inputFingerprint,
                res1024Extent: tex1024.shape.extent,
                res1024Bytes: tex1024.data.byteLength,
                res1024Fingerprint: cooked1024.inputFingerprint,
                reverted512FingerprintMatches:
                  cooked512Reloaded.inputFingerprint === cooked512.inputFingerprint,
              },
            },
          },
          null,
          2,
        ),
      );
    }
  });
});
