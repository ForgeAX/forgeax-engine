import {
  assertMaterialAsset,
  type MaterialParameter,
  type MaterialRootAsset,
  type MaterialValue,
} from '@forgeax/engine-types';
import type {
  CloudMaterialSource,
  CloudParameter,
  CloudParameterValue,
} from './cloud-contracts.js';

type CloudOptions = Omit<CloudMaterialSource, 'version' | 'parameters'> & {
  readonly parameters?: CloudMaterialSource['parameters'];
};

export function cloud({ source, parameters = {}, settings }: CloudOptions) {
  return {
    kind: 'cloud-material',
    execution: 'cooked',
    source: { version: 2, source, parameters, ...(settings === undefined ? {} : { settings }) },
  } as const;
}

export interface CloudInstanceOptions<
  TParameters extends Readonly<Record<string, CloudParameter>> = Readonly<
    Record<string, CloudParameter>
  >,
> {
  readonly material: string;
  readonly parameters: TParameters;
  readonly overrides?: Readonly<Partial<Record<keyof TParameters & string, CloudParameterValue>>>;
}

/** Produce an ordinary cooked cloud-material-instance Pack row overriding a cooked cloud material. */
export function cloudInstance<TParameters extends Readonly<Record<string, CloudParameter>>>({
  material,
  parameters,
  overrides,
}: CloudInstanceOptions<TParameters>) {
  return {
    kind: 'cloud-material-instance',
    execution: 'cooked',
    source: {
      version: 2,
      material,
      parameters,
      overrides: (overrides ?? {}) as Readonly<Record<string, CloudParameterValue>>,
    },
  } as const;
}

export interface LightFunctionMaterialOptions {
  readonly module: string;
  /** When `false`, forces Deferred lights to evaluate at full screen resolution instead of the 2D Atlas. */
  readonly atlasCompatible?: boolean;
  readonly parameters?: readonly MaterialParameter[];
  readonly values?: Readonly<Record<string, MaterialValue>>;
  readonly colorSpace?: MaterialRootAsset['colorSpace'];
}
export function lightFunction(options: LightFunctionMaterialOptions): MaterialRootAsset {
  const material: MaterialRootAsset = {
    kind: 'material',
    domain: 'light-function',
    lightFunction: {
      module: options.module.trim(),
      ...(options.atlasCompatible === false ? { atlasCompatible: false } : {}),
    },
    ...(options.parameters === undefined ? {} : { parameters: options.parameters }),
    ...(options.values === undefined ? {} : { values: options.values }),
    ...(options.colorSpace === undefined ? {} : { colorSpace: options.colorSpace }),
  };
  assertMaterialAsset(material, 'Materials.lightFunction');
  return material;
}
export type PostProcessMaterialOptions = { readonly [K in 'name' | 'fragmentEntry']?: string } & {
  readonly module: string;
  readonly reads?: readonly ('color' | 'depth')[];
  readonly parameters?: readonly MaterialParameter[];
  readonly values?: Readonly<Record<string, MaterialValue>>;
  readonly colorSpace?: MaterialRootAsset['colorSpace'];
};
export function postProcess(options: PostProcessMaterialOptions): MaterialRootAsset {
  if (!options.module.trim()) throw new Error('Materials.postProcess requires a shader module');
  const reads = options.reads ?? ['color'];
  if (
    !reads.includes('color') ||
    new Set(reads).size !== reads.length ||
    reads.some((read) => read !== 'color' && read !== 'depth')
  )
    throw new Error('Materials.postProcess requires color and optionally depth');
  return {
    kind: 'material',
    domain: 'post-process',
    ...(options.parameters === undefined ? {} : { parameters: options.parameters }),
    ...(options.values === undefined ? {} : { values: options.values }),
    ...(options.colorSpace === undefined ? {} : { colorSpace: options.colorSpace }),
    passes: [
      {
        name: options.name ?? 'post-process',
        program: {
          module: options.module,
          bindings: reads.includes('depth') ? 'post-process' : 'post-process-color',
          ...(reads.includes('depth') ? { sceneDepth: 'before-pass' as const } : {}),
          ...(options.fragmentEntry === undefined ? {} : { fragmentEntry: options.fragmentEntry }),
          postProcess: {
            placement: 'after-tonemap',
            input: 'current-output',
            output: 'current-output',
          },
        },
        outputs: [{ name: 'color', format: 'rgba16float' }],
        renderState: {
          tags: { LightMode: 'PostProcess' },
          cullMode: 'none',
          depthWriteEnabled: false,
        },
      },
    ],
  };
}
