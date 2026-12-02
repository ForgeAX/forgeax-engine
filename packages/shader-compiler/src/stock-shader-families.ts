import { projectShaderConditionals } from './conditionals.js';

export interface StockShaderVariant {
  readonly fileName: string;
  readonly source: string;
}

const STANDARD_PBR_SKIN_FIXED_AXES: Readonly<Record<string, boolean>> = {
  TERRAIN_GEOMETRY_AVAILABLE: false,
  DIRECTIONAL_SHADOW_SIMPLE: false,
  LEAN_LIGHTING: false,
  LOD_DITHER: false,
  WATER_WAVES_AVAILABLE: false,
  WATER_INFO_RGBA16: false,
  STANDARD_LEAN_INPUTS: false,
};

const STANDARD_PBR_SKIN_STRIPPED_AXES = new Set<string>([
  ...Object.keys(STANDARD_PBR_SKIN_FIXED_AXES),
  'VISIBLE_SURFACE_AVAILABLE',
]);

const STANDARD_PBR_SKIN_DEFINES: Readonly<Record<string, boolean>> = {
  ...STANDARD_PBR_SKIN_FIXED_AXES,
  SKINNING_ENABLED: true,
};

const STANDARD_PBR_SKIN_AXES = Object.keys(STANDARD_PBR_SKIN_DEFINES);

function projectStandardPbrFamily(source: string): readonly StockShaderVariant[] {
  const rigid = projectShaderConditionals(
    source,
    { SKINNING_ENABLED: false },
    ['SKINNING_ENABLED'],
    true,
  );
  const skin = projectShaderConditionals(
    source,
    STANDARD_PBR_SKIN_DEFINES,
    STANDARD_PBR_SKIN_AXES,
    true,
  )
    .replace(
      /^\s*#define_import_path\s+forgeax_material::standard\s*$/m,
      '#define_import_path forgeax_material::pbr-skin',
    )
    .replace(/^#pragma material_slot deformation\s*\n?/gm, '')
    .replace(/^#pragma variant_axis (\w+)\s*\n?/gm, (line, axis: string) =>
      STANDARD_PBR_SKIN_STRIPPED_AXES.has(axis) ? '' : line,
    );
  return [
    { fileName: 'default-standard-pbr.wgsl', source: rigid },
    { fileName: 'default-standard-pbr-skin.wgsl', source: skin },
  ];
}

function projectSpriteFamily(source: string): readonly StockShaderVariant[] {
  return [
    {
      fileName: 'sprite.wgsl',
      source: projectShaderConditionals(source, { SPRITE_LIT: false }, ['SPRITE_LIT'], true),
    },
    {
      fileName: 'sprite-lit.wgsl',
      source: projectShaderConditionals(source, { SPRITE_LIT: true }, ['SPRITE_LIT'], true).replace(
        /^\s*#define_import_path\s+forgeax_material::sprite\s*$/m,
        '#define_import_path forgeax_material::sprite-lit',
      ),
    },
  ];
}

/** Logical files published by the stock source tree and by the Vite manifest. */
export function stockShaderVariants(
  fileName: string,
  source: string,
): readonly StockShaderVariant[] | undefined {
  if (
    fileName === 'default-standard-pbr.wgsl' &&
    /^#ifdef SKINNING_ENABLED$/m.test(source) &&
    /^#define_import_path forgeax_material::standard$/m.test(source)
  ) {
    return projectStandardPbrFamily(source);
  }
  if (
    fileName === 'sprite.wgsl' &&
    /^#ifdef SPRITE_LIT$/m.test(source) &&
    /^#define_import_path forgeax_material::sprite$/m.test(source)
  ) {
    return projectSpriteFamily(source);
  }
  if (
    fileName === 'water-info-raster.wgsl' &&
    /^#ifdef WATER_INFO_FLOW$/m.test(source) &&
    !/^\s*#define_import_path\s/m.test(source)
  ) {
    const project = (flow: boolean) =>
      projectShaderConditionals(source, { WATER_INFO_FLOW: flow }, ['WATER_INFO_FLOW']);
    const depth = project(false);
    return (['water', 'ground', 'dilation'] as const).map((side) => ({
      fileName: `water-info-raster-${side}.wgsl`,
      source: `#define_import_path forgeax_material::water_info_raster_${side}\n${side === 'water' ? project(true) : depth}`,
    }));
  }
  if (
    fileName === 'depth-of-field.wgsl' &&
    /^#ifndef DOF_MSAA$/m.test(source) &&
    /^#define_import_path forgeax_view::depth_of_field_msaa$/m.test(source)
  ) {
    return [false, true].map((multisampled) => ({
      fileName: multisampled ? 'depth-of-field-msaa.wgsl' : fileName,
      source: projectShaderConditionals(source, { DOF_MSAA: multisampled }, ['DOF_MSAA']),
    }));
  }
  return undefined;
}
