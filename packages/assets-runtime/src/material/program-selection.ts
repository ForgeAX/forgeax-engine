import type { MaterialCookRasterContext } from '@forgeax/engine-pack/material-cook';
import type { MaterialAsset, MaterialPass, MaterialProgramAbi } from '@forgeax/engine-types';
import type { AssetRegistry } from '../asset-registry.js';
import {
  assertMaterialStaticSelection,
  findMaterialPassProgram,
  type MaterialRenderProjection,
  selectMaterialPassProgram,
} from '../index.js';
import { materialProgramContextForPass } from './cook-helpers.js';

export interface MaterialSceneIndexProgramKey {
  readonly specializationKey: string;
  readonly pass: MaterialCookRasterContext['pass'];
}

export type MaterialProgramSelection = Readonly<Record<'pass' | 'specializationKey', string>> & {
  readonly context: MaterialCookRasterContext;
  readonly abi?: MaterialProgramAbi;
};

function materialProjectionForSelection(material: MaterialAsset, assets: AssetRegistry) {
  const projection = assets.getMaterialProjectionForPayload(material);
  assertMaterialStaticSelection(material.staticSwitches, projection, undefined, material);
  return projection;
}

function selectRasterPrograms(
  passes: readonly MaterialPass[],
  projection: MaterialRenderProjection,
  context: MaterialCookRasterContext | undefined,
  address: 'direct' | 'scene-index',
  vertexColorAvailable: boolean,
): readonly (MaterialProgramSelection & { readonly artifactHash: string })[] {
  if (context === undefined) {
    throw new Error('Published material selection requires renderer-owned compiler context');
  }
  return passes.map((pass) => {
    const mode = String(
      (pass.renderState?.tags as Record<string, unknown> | undefined)?.LightMode ?? pass.name,
    );
    const selectedContext = materialProgramContextForPass(context, mode);
    const selected = selectMaterialPassProgram(
      projection,
      pass.name,
      selectedContext,
      address,
      vertexColorAvailable,
    );
    return {
      pass: pass.name,
      artifactHash: selected.artifactHash,
      context: selectedContext,
      specializationKey: selected.specializationKey,
      ...(selected.abi === undefined ? {} : { abi: selected.abi }),
    };
  });
}

export function materialProgramSelectionsForMaterial(
  material: MaterialAsset,
  assets: AssetRegistry,
  context: MaterialCookRasterContext | undefined,
  address: 'direct' | 'scene-index' = 'direct',
  vertexColorAvailable = false,
): readonly MaterialProgramSelection[] | undefined {
  const projection = materialProjectionForSelection(material, assets);
  return projection === undefined
    ? undefined
    : selectRasterPrograms(
        material.passes ?? [],
        projection,
        context,
        address,
        vertexColorAvailable,
      );
}

export function materialProgramKeysForMaterial(
  material: MaterialAsset,
  assets: AssetRegistry,
  context: MaterialCookRasterContext | undefined,
  vertexColorAvailable = false,
): Readonly<Record<string, string>> | undefined {
  const selections = materialProgramSelectionsForMaterial(
    material,
    assets,
    context,
    'direct',
    vertexColorAvailable,
  );
  return selections === undefined
    ? undefined
    : Object.fromEntries(
        selections.map(({ pass, specializationKey }) => [pass, specializationKey]),
      );
}

export function isMissingMaterialProgram(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { readonly code?: unknown }).code === 'material-specialization-not-cooked'
  );
}

export function materialSceneIndexProgramKeysForMaterial(
  material: MaterialAsset,
  assets: AssetRegistry,
  context: MaterialCookRasterContext | undefined,
  vertexColorAvailable = false,
): Readonly<Record<string, MaterialSceneIndexProgramKey>> | undefined {
  const projection = materialProjectionForSelection(material, assets);
  if (projection === undefined) return undefined;
  if (context === undefined) {
    throw new Error('Published material selection requires renderer-owned compiler context');
  }
  const entries: Record<string, MaterialSceneIndexProgramKey> = {};
  for (const pass of material.passes ?? []) {
    const mode = String(
      (pass.renderState?.tags as Record<string, unknown> | undefined)?.LightMode ?? pass.name,
    );
    const selectedContext = materialProgramContextForPass(context, mode);
    try {
      const selected = findMaterialPassProgram(
        projection,
        pass.name,
        selectedContext,
        'scene-index',
        vertexColorAvailable,
      );
      if (selected === undefined) continue;
      entries[pass.name] = {
        specializationKey: selected.specializationKey,
        pass: selectedContext.pass,
      };
    } catch (error) {
      if (!isMissingMaterialProgram(error)) throw error;
    }
  }
  return Object.keys(entries).length === 0 ? undefined : entries;
}
