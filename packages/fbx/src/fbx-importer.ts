// fbx-importer.ts — TS wrapper around the ufbx WASM parser.

import {
  type ImportContext,
  type Importer,
  type ImportResult,
  readConservativeAnimatedBounds,
  type SkeletonPod,
} from '@forgeax/engine-types';
import { fbxErr } from './errors.js';
import { type FbxLodGroupInput, parseFbxLodGroup } from './lod/parse-lod-group.js';
import {
  type FbxRawAnimDoc,
  parseAnimationClips,
  resolveAnimationTargetIds,
} from './parse-animation-clip.js';
import {
  type FbxMaterialReplacement,
  type FbxMaterialReplacements,
  type FbxRawMaterial,
  parseMaterial,
} from './parse-material.js';
import { type FbxRawDocument, type FbxRawMesh, parseMesh } from './parse-mesh.js';
import { type FbxRawNodes, parseScene } from './parse-scene.js';
import { type FbxRawSkeletonDoc, parseSkeleton } from './parse-skeleton.js';
import { type FbxRawSkinDoc, parseSkin } from './parse-skin.js';
import { parseTextures } from './parse-texture.js';
import { pruneFbxSkinJoints } from './prune-skin-joints.js';
import { deriveFbxAnimatedBounds, deriveFbxShadowCapsules } from './skeleton-geometry.js';
import { toAssetPack } from './to-asset-pack.js';
import { initFbxWasm, parseFbx } from './wasm.js';

export interface FbxSourceKeyOutput {
  readonly kind: string;
  readonly name?: string;
}

export type FbxSourceKeyResult =
  | { readonly ok: true; readonly keys: readonly string[] }
  | {
      readonly ok: false;
      readonly code: 'missing-source-key' | 'duplicate-source-key' | 'ambiguous-source-key';
    };

function throwWithCause(message: string, cause: unknown): never {
  const wrapper = new Error(message);
  (wrapper as { cause?: unknown }).cause = cause;
  throw wrapper;
}

/** Derive FBX output identity from producer semantics, never from sourceIndex. */
export function sourceKeyForFbxOutput(output: FbxSourceKeyOutput): string | undefined {
  const kind = output.kind.trim();
  if (kind.length === 0) return undefined;
  const name = output.name?.trim();
  return name === undefined || name.length === 0 ? `fbx:${kind}` : `fbx:${kind}:${name}`;
}

export function deriveFbxSourceKeys(outputs: readonly FbxSourceKeyOutput[]): FbxSourceKeyResult {
  const keys = outputs.map(sourceKeyForFbxOutput);
  if (keys.some((key) => key === undefined)) return { ok: false, code: 'missing-source-key' };
  const seen = new Set<string>();
  for (const [index, key] of keys.entries()) {
    if (key === undefined) continue;
    if (seen.has(key)) {
      return {
        ok: false,
        code: outputs[index]?.name === undefined ? 'ambiguous-source-key' : 'duplicate-source-key',
      };
    }
    seen.add(key);
  }
  return { ok: true, keys: keys as string[] };
}

/**
 * Apply the explicit sidecar producer row when an FBX source cannot carry
 * ForgeAX extras. Missing or malformed rows preserve the parsed raw value (or
 * no bounds), so the renderer never receives a guessed bind-pose AABB.
 */
export function applyFbxImportSettingsBounds(
  skeleton: SkeletonPod,
  importSettings: Readonly<Record<string, unknown>>,
): SkeletonPod {
  const bounds = readConservativeAnimatedBounds(importSettings, 0);
  return bounds === undefined ? skeleton : { ...skeleton, bounds };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readMaterialReplacements(ctx: ImportContext): FbxMaterialReplacements | undefined {
  const fromSettings = ctx.importSettings.materialReplacements;
  const base: FbxMaterialReplacements | undefined =
    typeof fromSettings === 'function'
      ? (fromSettings as FbxMaterialReplacements)
      : isPlainObject(fromSettings)
        ? (fromSettings as Readonly<Record<string, FbxMaterialReplacement>>)
        : undefined;

  const overrideMap: Record<string, FbxMaterialReplacement> = {};
  let hasOverrides = false;
  if (ctx.sourceOverrides !== undefined) {
    for (const [sourceKey, entry] of Object.entries(ctx.sourceOverrides)) {
      if (!isPlainObject(entry)) continue;
      const replacement = entry.materialReplacement;
      if (isPlainObject(replacement)) {
        overrideMap[sourceKey] = replacement as FbxMaterialReplacement;
        hasOverrides = true;
      }
    }
  }
  if (!hasOverrides) return base;
  if (base === undefined) return overrideMap;
  if (typeof base === 'function') {
    return (facts) => {
      const name = facts.name?.trim();
      if (name !== undefined && name.length > 0) {
        const override = overrideMap[`fbx:material:${name}`] ?? overrideMap[name];
        if (override !== undefined) return override;
      }
      return overrideMap[`slot:${facts.slotIndex}`] ?? base(facts);
    };
  }
  return { ...base, ...overrideMap };
}

export const fbxImporter: Importer = {
  key: 'fbx',
  capabilities: { parallelPreparation: true },

  async import(ctx: ImportContext): Promise<ImportResult<unknown>> {
    const read = await ctx.readSource();
    if (!read.ok) throwWithCause(`fbx-source-unreadable: ${ctx.source}`, read.error);

    await initFbxWasm();
    const doc = pruneFbxSkinJoints(JSON.parse(parseFbx(read.value))) as FbxRawDocument &
      FbxRawNodes &
      FbxRawSkeletonDoc &
      FbxRawSkinDoc &
      FbxRawAnimDoc & {
        error?: { code: string; meshType: string; meshName: string };
        lodGroups?: readonly FbxLodGroupInput[];
        textures?: readonly unknown[];
        materials?: readonly FbxRawMaterial[];
      };

    if (doc.error?.code === 'fbx-mesh-type-unsupported') {
      const e = fbxErr('fbx-mesh-type-unsupported', {
        meshType: doc.error.meshType as 'nurbs' | 'patch',
        meshName: doc.error.meshName,
      });
      throwWithCause(`${e.code}: ${e.expected}`, e);
    }

    const meshes = (doc.meshes ?? ([] as readonly FbxRawMesh[])).map((raw, i) => parseMesh(raw, i));
    const scene = parseScene(doc);
    const lodGroups = [];
    for (const rawGroup of doc.lodGroups ?? []) {
      const parsed = parseFbxLodGroup(rawGroup);
      if (!parsed.ok)
        throwWithCause(`${parsed.error.code}: ${parsed.error.expected}`, parsed.error);
      lodGroups.push(parsed.value);
    }

    const textures = parseTextures({ textures: doc.textures as never });
    const materialDocs = doc.materials ?? [];
    const materialReplacements = readMaterialReplacements(ctx);
    const materials =
      materialDocs.length > 0
        ? materialDocs.map((raw, slotIndex) =>
            parseMaterial(raw, {
              slotIndex,
              textures,
              ...(materialReplacements === undefined ? {} : { materialReplacements }),
            }),
          )
        : [
            parseMaterial(
              { kind: 'fallback', sourceIndex: 0 },
              {
                slotIndex: 0,
                textures,
                ...(materialReplacements === undefined ? {} : { materialReplacements }),
              },
            ),
          ];

    const authoredSkeleton = applyFbxImportSettingsBounds(parseSkeleton(doc), ctx.importSettings);
    const skin = parseSkin(doc);
    const animationTargets = resolveAnimationTargetIds(doc.nodes ?? [], doc.clips ?? []);
    if (!animationTargets.ok) {
      throwWithCause(
        `${animationTargets.error.code}: ${animationTargets.error.expected}`,
        animationTargets.error,
      );
    }
    const animationClips = parseAnimationClips(doc);
    const skeleton = deriveFbxShadowCapsules(
      deriveFbxAnimatedBounds(authoredSkeleton, doc, animationClips),
      doc,
    );
    const standardMaterialGuid =
      typeof ctx.importSettings?.standardMaterialGuid === 'string'
        ? ctx.importSettings.standardMaterialGuid
        : undefined;

    return {
      ok: true,
      value: {
        assets: toAssetPack({
          meshCollision: ctx.importSettings.meshCollision,
          meshes,
          scene,
          materials,
          textures,
          skeleton,
          skin,
          animationClips,
          subAssets: ctx.subAssets,
          ...(standardMaterialGuid === undefined ? {} : { standardMaterialGuid }),
          ...(ctx.sourceOverrides === undefined ? {} : { sourceOverrides: ctx.sourceOverrides }),
          ...(lodGroups.length === 0 ? {} : { lodGroups }),
        }),
        sourceDependencies: [],
      },
    };
  },
};
