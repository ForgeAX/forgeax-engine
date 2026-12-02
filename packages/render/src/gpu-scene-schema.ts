import { STANDARD_PIPELINE_PARAM_SCHEMA } from '@forgeax/engine-shader';
import { derive, MATERIAL_NUMERIC_LAYOUT, WGSL_NUMERIC_LAYOUT } from '@forgeax/engine-types';

type GpuSceneScalar = 'u32' | 'i32' | 'f32';
type GpuSceneFieldType = GpuSceneScalar | 'vec2<f32>' | 'vec3<f32>' | 'vec4<f32>' | 'mat4x4<f32>';

interface GpuSceneField {
  readonly name: string;
  readonly type: GpuSceneFieldType;
}

interface GpuSceneTableSchema {
  readonly name: string;
  readonly fields: readonly GpuSceneField[];
}

interface GpuSceneFieldLayout extends GpuSceneField {
  readonly offset: number;
  readonly size: number;
  readonly alignment: number;
}

export interface GpuSceneTableLayout {
  readonly name: string;
  readonly stride: number;
  readonly fields: readonly GpuSceneFieldLayout[];
}

const TYPE_LAYOUT: Readonly<
  Record<GpuSceneFieldType, { readonly size: number; readonly alignment: number }>
> = {
  ...WGSL_NUMERIC_LAYOUT,
  'mat4x4<f32>': { size: 64, alignment: 16 },
};

function align(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

function deriveGpuSceneTableLayout(schema: GpuSceneTableSchema): GpuSceneTableLayout {
  let cursor = 0;
  let tableAlignment = 4;
  const fields = schema.fields.map((field) => {
    const typeLayout = TYPE_LAYOUT[field.type];
    cursor = align(cursor, typeLayout.alignment);
    tableAlignment = Math.max(tableAlignment, typeLayout.alignment);
    const layout: GpuSceneFieldLayout = { ...field, offset: cursor, ...typeLayout };
    cursor += typeLayout.size;
    return layout;
  });
  return { name: schema.name, stride: align(cursor, tableAlignment), fields };
}

export function gpuSceneFieldOffset(layout: GpuSceneTableLayout, name: string): number {
  const field = layout.fields.find((candidate) => candidate.name === name);
  if (field === undefined) throw new RangeError(`${layout.name} has no field named ${name}`);
  return field.offset;
}

export function gpuSceneWgsl(layout: GpuSceneTableLayout): string {
  const fields = layout.fields.map((field) => `  ${field.name}: ${field.type},`).join('\n');
  return `struct ${layout.name} {\n${fields}\n};`;
}

/**
 * Project the canonical Standard material UBO into the GPU Scene storage row.
 * The compiler-generated `MaterialParameters` struct, the row packer, and the
 * shadow alpha-mask reader all consume this projection, so a new root numeric
 * field or coordinate pair cannot silently create a second hand-written ABI.
 */
function deriveStandardMaterialFields(): readonly GpuSceneField[] {
  const derived = derive(STANDARD_PIPELINE_PARAM_SCHEMA);
  const fields = [
    ...derived.numericMembers.map((member) => ({
      offset: member.offset,
      field: { name: member.name, type: MATERIAL_NUMERIC_LAYOUT[member.type].wgslType },
    })),
    ...derived.coordinateRecords.flatMap((record) => [
      {
        offset: record.offset,
        field: { name: record.transformMember, type: 'vec4<f32>' as const },
      },
      {
        offset: record.offset + 16,
        field: { name: record.metadataMember, type: 'vec4<f32>' as const },
      },
      {
        offset: record.offset + 32,
        field: { name: record.rotationMember, type: 'vec4<f32>' as const },
      },
    ]),
  ];
  fields.sort((left, right) => left.offset - right.offset);
  return fields.map(({ field }) => field);
}

const fieldsOf = (
  entries: readonly (readonly [string, GpuSceneFieldType] | string)[],
): readonly GpuSceneField[] =>
  entries.map((entry) =>
    typeof entry === 'string' ? { name: entry, type: 'u32' } : { name: entry[0], type: entry[1] },
  );

export const GPU_SCENE_SCHEMAS = Object.freeze({
  lod: {
    name: 'GpuSceneLod',
    fields: fieldsOf([
      'generation',
      'level',
      'firstIndex',
      'indexCount',
      ['baseVertex', 'i32'],
      ['screenSize', 'f32'],
      ['hysteresis', 'f32'],
      'ready',
    ]),
  },
  primitive: {
    name: 'GpuScenePrimitive',
    fields: fieldsOf([
      'generation',
      'flags',
      'transformIndex',
      'materialIndex',
      'instanceStart',
      'instanceCount',
      'sourceIndex',
      ['localBoundsMin', 'vec3<f32>'],
      'lightingChannels',
      ['localBoundsMax', 'vec4<f32>'],
    ]),
  },
  instance: {
    name: 'GpuSceneInstance',
    fields: fieldsOf(['primitiveIndex', 'transformIndex', 'customDataStart', 'flags']),
  },
  transform: {
    name: 'GpuSceneTransform',
    fields: fieldsOf([['currentWorld', 'mat4x4<f32>'], 'previousIndex', 'stamp']),
  },
  material: {
    name: 'GpuSceneMaterial',
    fields: deriveStandardMaterialFields(),
  },
} satisfies Readonly<Record<string, GpuSceneTableSchema>>);

export const GPU_SCENE_LAYOUTS = Object.freeze(
  Object.fromEntries(
    Object.entries(GPU_SCENE_SCHEMAS).map(([name, schema]) => [
      name,
      deriveGpuSceneTableLayout(schema),
    ]),
  ) as {
    readonly [Name in keyof typeof GPU_SCENE_SCHEMAS]: GpuSceneTableLayout;
  },
);

export const GPU_SCENE_WGSL = Object.values(GPU_SCENE_LAYOUTS).map(gpuSceneWgsl).join('\n\n');
