import {
  assertMaterialAsset,
  type MaterialDomain,
  type MaterialParameter,
  type MaterialRootAsset,
  type MaterialValue,
} from '@forgeax/engine-types';
import type { CloudMaterialSource } from './cloud/contracts';

interface CloudOptions {
  readonly model: CloudMaterialSource['model'];
  readonly parameters?: CloudMaterialSource['parameters'];
}

/** Produce an ordinary cooked Pack row. The cloud cooker owns its schema and executable. */
export function cloud({ model, parameters = {} }: CloudOptions) {
  return {
    kind: 'cloud-material',
    execution: 'cooked',
    source: { version: 1, model, parameters },
  } as const;
}

export interface LightFunctionMaterialOptions {
  readonly module: string;
  readonly parameters?: readonly MaterialParameter[];
  readonly values?: Readonly<Record<string, MaterialValue>>;
  readonly colorSpace?: MaterialRootAsset['colorSpace'];
}

export function lightFunction(options: LightFunctionMaterialOptions): MaterialRootAsset {
  const material: MaterialRootAsset = {
    kind: 'material',
    domain: 'light-function',
    lightFunction: { module: options.module.trim() },
    ...(options.parameters === undefined ? {} : { parameters: options.parameters }),
    ...(options.values === undefined ? {} : { values: options.values }),
    ...(options.colorSpace === undefined ? {} : { colorSpace: options.colorSpace }),
  };
  assertMaterialAsset(material, 'Materials.lightFunction');
  return material;
}

export interface PostProcessMaterialOptions {
  readonly module: string;
  readonly reads?: readonly ('color' | 'depth')[];
  readonly name?: string;
  readonly fragmentEntry?: string;
  readonly parameters?: readonly MaterialParameter[];
  readonly values?: Readonly<Record<string, MaterialValue>>;
  readonly colorSpace?: MaterialRootAsset['colorSpace'];
}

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

/** Inspect a resolved root. Low-level custom passes without a declared domain stay unclassified. */
export function describeMaterial(
  asset: MaterialRootAsset | { readonly kind: 'cloud-material' | 'cloud-material-instance' },
): MaterialDomain | undefined {
  if (asset.kind !== 'material') return 'volume';
  if (asset.domain !== undefined) return asset.domain;
  if (asset.surface !== undefined) return 'surface';
  if (asset.passes?.length && asset.passes.every((pass) => pass.program.postProcess !== undefined))
    return 'post-process';
  return undefined;
}
