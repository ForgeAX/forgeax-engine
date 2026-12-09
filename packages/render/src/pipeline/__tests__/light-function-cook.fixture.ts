import { runtimeMaterialShaderId } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import { Materials } from '@forgeax/engine-render';
import {
  buildMaterialSourceCatalog,
  cookLightFunctionMaterial,
} from '@forgeax/engine-shader-compiler';
import {
  type AssetHandle,
  LIGHT_FUNCTION_ATLAS_FORMATS,
  type LightFunctionAtlasFormat,
  lightFunctionBakePassName,
  type MaterialAsset,
  type MaterialPass,
  type MaterialPassList,
  type MaterialRootAsset,
} from '@forgeax/engine-types';
import { testAssets } from '../../../../runtime/src/__tests__/helpers/runtime-assets';
import LIGHT_FUNCTION_V1_WGSL from '../../../../shader/src/light-function_v1.wgsl?raw';
import LIGHT_FUNCTION_ATLAS_BAKE_WGSL from '../../../../shader/src/light-function-atlas-bake.wgsl?raw';

export interface CookedLfBundle {
  readonly id: string;
  readonly moduleName: string;
  readonly asset: MaterialAsset;
  readonly variants: Record<
    LightFunctionAtlasFormat,
    {
      readonly shaderKey: string;
      readonly wgsl: string;
      readonly paramSchema: NonNullable<MaterialAsset['parameters']>;
    }
  >;
}

export function pickFormatVariant<T>(
  variants: Readonly<Record<LightFunctionAtlasFormat, T>>,
  format: LightFunctionAtlasFormat,
): T {
  switch (format) {
    case 'r8unorm':
      return variants.r8unorm;
    case 'rgba8unorm':
      return variants.rgba8unorm;
    case 'rgba16float':
      return variants.rgba16float;
  }
}

export async function cookTestLightFunction(
  id: string,
  moduleName: string,
  bodyExpr: string,
  options?: {
    readonly imports: string;
    readonly parameters: NonNullable<MaterialRootAsset['parameters']>;
    readonly values: NonNullable<MaterialRootAsset['values']>;
  },
): Promise<CookedLfBundle> {
  const source = `#define_import_path ${moduleName}
#import forgeax_material::light_function_v1::{LightFunctionInput}
${options === undefined ? '' : `#import forgeax_material::parameters::{${options.imports}}`}

fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32> {
  let _uv = input.uv;
  let _t = input.frameTime;
  return ${bodyExpr};
}`;
  const catalog = buildMaterialSourceCatalog({
    engine: [
      { path: 'engine/light-function-atlas-bake.wgsl', source: LIGHT_FUNCTION_ATLAS_BAKE_WGSL },
      { path: 'engine/light-function_v1.wgsl', source: LIGHT_FUNCTION_V1_WGSL },
    ],
    project: [{ path: `test/${id}.wgsl`, source }],
  }).unwrap();
  const root: MaterialRootAsset = Materials.lightFunction({ module: moduleName, ...options });
  const cooked = await cookLightFunctionMaterial({
    material: id,
    table: Object.fromEntries([[id, root]]),
    sources: catalog,
  });
  if (!cooked.ok)
    throw new Error(`cookLightFunctionMaterial(${id}) failed: ${JSON.stringify(cooked.error)}`);

  const lfPasses: MaterialPass[] = LIGHT_FUNCTION_ATLAS_FORMATS.map((format) => ({
    name: lightFunctionBakePassName(format),
    program: {
      module: `${moduleName}@${format}`,
      vertexEntry: 'vs_main',
      fragmentEntry: 'fs_main',
    },
    outputs: [{ name: 'color', format }],
    renderState: {
      cullMode: 'none',
      depthWriteEnabled: false,
      tags: { LightMode: 'LightFunctionBake' },
    },
  }));

  const variantEntries = new Map<
    LightFunctionAtlasFormat,
    CookedLfBundle['variants'][LightFunctionAtlasFormat]
  >();
  for (const format of LIGHT_FUNCTION_ATLAS_FORMATS) {
    const passName = lightFunctionBakePassName(format);
    variantEntries.set(format, {
      shaderKey:
        runtimeMaterialShaderId(`${moduleName}@${format}`, passName) ?? `${moduleName}@${format}`,
      wgsl: pickFormatVariant(cooked.value.variants, format).compile.wgsl,
      paramSchema: cooked.value.paramSchema as NonNullable<MaterialAsset['parameters']>,
    });
  }
  const variants = Object.fromEntries(variantEntries) as CookedLfBundle['variants'];

  return {
    id,
    moduleName,
    asset: {
      ...cooked.value.resolved.asset,
      passes: lfPasses as unknown as MaterialPassList,
    },
    variants,
  };
}

export function registerCookedLfMaterial(
  world: World,
  bundle: CookedLfBundle,
  hostShaderRegistry?: World['assets']['shaderRegistry'],
): AssetHandle<'material'> {
  const assets = testAssets(world);
  for (const format of LIGHT_FUNCTION_ATLAS_FORMATS) {
    const v = pickFormatVariant(bundle.variants, format);
    for (const reg of [assets.shaderRegistry, hostShaderRegistry]) {
      if (reg !== undefined && !reg.findMaterialArtifact(v.shaderKey).ok) {
        reg.installMaterialArtifact(v.shaderKey, {
          source: v.wgsl,
          paramSchema: [],
        });
      }
    }
  }
  return assets.create(bundle.asset).unwrap();
}
