import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import {
  isMissingMaterialProgram,
  type MaterialProgramSelection,
  type MaterialSceneIndexProgramKey,
  materialProgramKeysForMaterial,
  selectMaterialProgramsForMaterial as materialProgramSelectionsForMaterial,
  materialSceneIndexProgramKeysForMaterial,
} from '@forgeax/engine-assets-runtime/internal';
import type { RenderProfile } from '@forgeax/engine-render-kernel';
import {
  findVariantByDefines,
  isShaderTemplateManifestRow,
  materialShaderVariantsWithAxis,
} from '@forgeax/engine-shader';
import {
  type MaterialAsset,
  type MaterialProgramAbi,
  materialPassLightMode,
  materialProgramUsesSkin,
} from '@forgeax/engine-types';

export {
  isMissingMaterialProgram,
  type MaterialProgramSelection,
  type MaterialSceneIndexProgramKey,
  materialProgramKeysForMaterial,
  materialProgramSelectionsForMaterial,
  materialSceneIndexProgramKeysForMaterial,
};

export interface SourceMaterialProgramDemand {
  readonly deferred: boolean;
  readonly ray: boolean;
  readonly sceneIndex: boolean;
  readonly deferSourceTemplates?: boolean;
}

export function sourceMaterialProgramDemand(
  profile: RenderProfile | undefined,
  options?: { readonly deferSourceTemplates?: boolean },
): SourceMaterialProgramDemand | undefined {
  const defer = options?.deferSourceTemplates === true;
  if (profile === undefined) {
    return defer
      ? { deferred: true, ray: true, sceneIndex: true, deferSourceTemplates: true }
      : undefined;
  }
  return {
    deferred: profile.renderPath !== 'forward',
    ray: profile.gi?.mode === 'lumen-hwrt',
    sceneIndex: profile.renderPath !== 'forward',
    ...(defer ? { deferSourceTemplates: true } : {}),
  };
}

export function splitWorkerSourceProgramDemand(
  profile: RenderProfile | undefined,
): SourceMaterialProgramDemand {
  return (
    sourceMaterialProgramDemand(profile, { deferSourceTemplates: true }) ?? {
      deferred: true,
      ray: true,
      sceneIndex: true,
      deferSourceTemplates: true,
    }
  );
}

export function isSkinnableSourceTemplateMaterial(material: MaterialAsset): boolean {
  const passes = material.passes ?? [];
  if (
    material.surface?.deformation !== undefined &&
    passes.some(
      (p) =>
        p.program.module === 'forgeax::single-layer-water' ||
        p.program.module === 'forgeax::single-layer-medium',
    )
  ) {
    return false;
  }
  return !passes.some((p) => materialPassLightMode(p) === 'PostProcess');
}

function isStockEngineSkinPositionShader(key: string): boolean {
  return (
    key === 'forgeax::default-shadow-caster' ||
    key === 'forgeax::pbr-skin' ||
    key === 'forgeax::default-standard-pbr-skin' ||
    key === 'forgeax::default-unlit'
  );
}

export function skinnedPositionProof(
  receipt: MaterialProgramAbi | undefined,
  key: string,
  shaders: Pick<AssetRegistry['shaderRegistry'], 'materialShaderManifestEntry'> & {
    readonly isSourceOnlyProgramCompiler?: boolean;
  },
): boolean {
  if (receipt !== undefined && materialProgramUsesSkin(receipt))
    return receipt.positionBounds === 'standard-input';
  const manifest = shaders.materialShaderManifestEntry(key);
  if (manifest === undefined) return false;
  if (shaders.isSourceOnlyProgramCompiler === true && isShaderTemplateManifestRow(manifest)) {
    if (!isStockEngineSkinPositionShader(key)) return false;
    return (
      key === 'forgeax::pbr-skin' ||
      key === 'forgeax::default-standard-pbr-skin' ||
      findVariantByDefines(manifest, { SKINNING_DISABLED: false }) !== undefined
    );
  }
  if (key === 'forgeax::default-shadow-caster' && isShaderTemplateManifestRow(manifest)) {
    const selected = findVariantByDefines(manifest, { SKINNING_DISABLED: false })?.receipt;
    return selected?.positionBounds === 'standard-input' && materialProgramUsesSkin(selected);
  }
  let found = false;
  for (const variant of materialShaderVariantsWithAxis(manifest, 'SKINNING_DISABLED', false)) {
    if (
      variant.receipt?.positionBounds !== 'standard-input' ||
      !materialProgramUsesSkin(variant.receipt)
    )
      return false;
    found = true;
  }
  return found;
}
