import type {
  ActiveMediumSurfaceArtifactCore,
  KernelAssetBridgeRegistryLike,
  KernelCustomMaterialLayoutEntry,
} from '@forgeax/engine-render-kernel';
import type { MaterialAsset, MaterialDynamicInputSchema } from '@forgeax/engine-types';

export const MEDIUM_OPAQUE_DEPTH_BINDING = 10;
export const MEDIUM_DYN_RECORDS_BINDING = 11;
export const MEDIUM_FRAME_UNIFORM_BINDING = 12;
export const MEDIUM_DYN_RANGES_BINDING = 13;
export const MEDIUM_PLANAR_TEXTURE_BINDING = 15;
export const MEDIUM_PLANAR_UNIFORM_BINDING = 16;

export const MEDIUM_EXTRA_GROUP1_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: MEDIUM_OPAQUE_DEPTH_BINDING, visibility: 'fragment', kind: 'texture-depth-2d' },
  {
    binding: MEDIUM_DYN_RECORDS_BINDING,
    visibility: 'fragment',
    kind: 'read-only-storage-buffer',
  },
  { binding: MEDIUM_FRAME_UNIFORM_BINDING, visibility: 'fragment', kind: 'uniform-buffer' },
  {
    binding: MEDIUM_DYN_RANGES_BINDING,
    visibility: 'fragment',
    kind: 'read-only-storage-buffer',
  },
  { binding: MEDIUM_PLANAR_TEXTURE_BINDING, visibility: 'fragment', kind: 'texture-2d' },
  { binding: MEDIUM_PLANAR_UNIFORM_BINDING, visibility: 'fragment', kind: 'uniform-buffer' },
];

interface MediumSurfaceAssetShape {
  readonly surface?: {
    readonly model?: string | undefined;
    readonly module?: string | undefined;
    readonly dynamicInput?: MaterialDynamicInputSchema | undefined;
  };
  readonly passes?: readonly {
    readonly program?: {
      readonly module?: string | undefined;
      readonly moduleSlots?: Readonly<Record<string, string>> | undefined;
    };
  }[];
}

export function isSingleLayerMediumMaterialAsset(asset: MaterialAsset): boolean {
  const shaped = asset as unknown as MediumSurfaceAssetShape;
  if (shaped.surface?.model === 'single-layer-medium') return true;
  const passMod = shaped.passes?.[0]?.program?.module;
  return (
    passMod === 'forgeax::single-layer-medium' ||
    passMod === 'forgeax_material::single-layer-medium'
  );
}

export function readSingleLayerMediumModuleName(asset: MaterialAsset): string | undefined {
  const shaped = asset as unknown as MediumSurfaceAssetShape;
  const direct = shaped.surface?.module;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const slot = shaped.passes?.[0]?.program?.moduleSlots?.surface;
  if (typeof slot === 'string' && slot.length > 0) return slot;
  return undefined;
}

export interface MediumSurfaceCompilerRegistration {
  readonly compileSingleLayerMedium: (
    asset: MaterialAsset,
    rawWgsl: string,
    opts?: {
      readonly isV2?: boolean | undefined;
      readonly extraVec4Count?: number | undefined;
      readonly timeExpr?: string | undefined;
      readonly paramsStructWgsl?: string | undefined;
      readonly extraGroup1BindingsWgsl?: string | undefined;
      readonly forwardExtras?: boolean | undefined;
    },
  ) => string;
  readonly registerCompiledSurfaceArtifact: (
    reg: KernelAssetBridgeRegistryLike | undefined,
    materialKey: number,
    wgsl: string,
    templateIdentity: string,
    surfaceModule: string,
    isMedium: boolean,
  ) => ActiveMediumSurfaceArtifactCore | undefined;
}

const MEDIUM_COMPILER_REGISTRY_KEY = Symbol.for('forgeax.render.mediumSurfaceCompiler');

export function registerMediumSurfaceCompiler(
  registration: MediumSurfaceCompilerRegistration | undefined,
): void {
  (globalThis as Record<symbol, MediumSurfaceCompilerRegistration | undefined>)[
    MEDIUM_COMPILER_REGISTRY_KEY
  ] = registration;
}

export function getMediumSurfaceCompiler(): MediumSurfaceCompilerRegistration | undefined {
  return (globalThis as Record<symbol, MediumSurfaceCompilerRegistration | undefined>)[
    MEDIUM_COMPILER_REGISTRY_KEY
  ];
}
