import type { BindGroupLayoutDescriptor } from '@forgeax/engine-types';

export type CloudRgb = readonly [number, number, number];
export type CloudVector = CloudRgb | readonly [number, number, number, number];
export type CloudParameterValue = number | boolean | string | CloudVector;
export type CloudParameter = {
  readonly label?: string;
  readonly group?: string;
  readonly description?: string;
  readonly sort?: number;
  /** Authoring visibility dependency. It never changes the value of the parameter. */
  readonly enabledBy?: string;
} & (
  | {
      readonly kind: 'scalar';
      readonly default: number;
      readonly unit: 'm' | 'km' | 'm/s' | 'm^-1' | 'unitless';
      /** Legal range, independent of the editor slider. */
      readonly range?: readonly [number, number];
      readonly slider?: readonly [number, number];
    }
  | {
      readonly kind: 'vector';
      readonly default: CloudVector;
      readonly channels?: readonly string[];
    }
  | { readonly kind: 'static'; readonly default: boolean }
  | {
      readonly kind: 'texture';
      readonly default: string;
      readonly dimension: '2d' | '3d';
      /** When omitted, the bound texture determines decoding and available levels. */
      readonly colorSpace?: 'linear' | 'srgb';
      readonly mipLevels?: number;
      /** Constant texture expressions are dependencies, not instance controls. */
      readonly fixed?: boolean;
    }
);

/** Compile-time volume output policy. Changing these settings requires a new Cook. */
export interface VolumeMaterialSettings {
  readonly advanced: boolean;
  readonly octaves: 0 | 1 | 2;
  readonly grayscale: boolean;
  readonly ground: boolean;
  readonly raymarchShadow: boolean;
  readonly perSamplePhase: boolean;
  readonly overrideAO: boolean;
  readonly conservative: boolean;
  readonly emptySpaceSkipping: boolean;
  readonly clampMultiScatteringContribution: boolean;
}

export interface CloudMaterialSource {
  readonly version: 2;
  readonly source: string;
  readonly parameters: Readonly<Record<string, CloudParameter>>;
  readonly settings?: Partial<VolumeMaterialSettings>;
}

export interface CloudMaterialInstanceSource {
  readonly version: 2;
  readonly material: string;
  readonly overrides: Readonly<Record<string, CloudParameterValue>>;
}

export interface CloudProgramVariant {
  readonly staticValues: Readonly<Record<string, boolean>>;
  readonly programIdentity: string;
  readonly artifact: string;
  readonly compilerIdentity: string;
  readonly programDigest: string;
  readonly bindings: readonly BindGroupLayoutDescriptor[];
}

/** One linkable module per static permutation, shared by all consuming passes. */
export interface CloudMaterialAsset {
  readonly kind: 'cloud-material';
  readonly version: 3;
  readonly parameters: Readonly<Record<string, CloudParameter>>;
  readonly settings: VolumeMaterialSettings;
  readonly variants: readonly CloudProgramVariant[];
  readonly cookIdentity: string;
  readonly parameterIdentity: string;
  /** Present after artifact verification. Never synthesized by the render thread. */
  readonly rendererPrograms?: Readonly<Record<string, string>>;
}
export interface CloudMaterialInstanceAsset extends CloudMaterialInstanceSource {
  readonly kind: 'cloud-material-instance';
  readonly parameterIdentity: string;
}
