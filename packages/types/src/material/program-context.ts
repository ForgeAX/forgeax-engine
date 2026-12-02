import type { MaterialProgramAddress } from '../material-program-abi.js';
import type { MaterialTable } from './resolve.js';

/** Domain-owned inputs used to select a raster material program. */
export interface MaterialCookRasterContext {
  readonly backend: 'webgpu' | 'webgl2' | 'wgpu-native';
  readonly capability:
    | 'storage-buffer-minimum'
    | 'storage-buffer-projector'
    | 'storage-buffer'
    | 'storage-buffer-atmosphere'
    | 'uniform-fallback';
  readonly pipeline: 'forward' | 'deferred';
  readonly visibleSurface?: true;
  readonly viewClipping?: true;
  readonly lodCoverage?: true;
  /**
   * The forward colour program also traces screen-space reflections inline. Published as
   * a sibling of the plain program and selected only on frames that admit SSR.
   */
  readonly inlineReflection?: true;
  readonly geometry: 'mesh' | 'skinned' | 'sprite' | 'sprite-instances' | 'terrain';
  readonly pass: 'forward' | 'shadow' | 'depth';
  readonly profile: 'forgeax-material-wgsl-v1';
  readonly toolchain: 'naga-oil';
  readonly instrumentation: 'none' | 'validation';
}

/** The authored Surface evaluated at a ray hit or Card capture. */
export type MaterialCookRayContext = {
  readonly backend: 'webgpu' | 'wgpu-native';
  readonly capability: 'storage-buffer';
  readonly pipeline: 'ray';
  readonly geometry: 'mesh';
  readonly toolchain: 'naga-oil';
  readonly instrumentation: 'none';
} & (
  | { readonly pass: 'ray-hit'; readonly profile: 'forgeax-material-ray-v1' }
  | { readonly pass: 'card-capture'; readonly profile: 'forgeax-material-card-v4' }
);

export type MaterialCookProgramContext = MaterialCookRasterContext | MaterialCookRayContext;

/** Module identities and provenance retained for deferred shader selection. */
export interface MaterialTemplateSources {
  readonly engine: Readonly<Record<string, string>>;
  readonly project: Readonly<Record<string, string>>;
}

export interface MaterialSourcePublication {
  readonly schemaVersion: 'material-source-modules/1';
  readonly modules: readonly (
    | { readonly kind: 'engine'; readonly module: string; readonly digest: string }
    | {
        readonly kind: 'project';
        readonly module: string;
        readonly digest: string;
        readonly source: string;
      }
  )[];
}

/** One source closure shared by all runtime selections for an authored material. */
export interface MaterialRasterSourceInputs {
  readonly modules: MaterialSourcePublication;
  readonly materials: MaterialTable;
}

/** Exact producer-selected compilation input with the expected output identity. */
export interface MaterialRasterSourceSelection {
  readonly material: string;
  readonly pass: string;
  readonly context: MaterialCookRasterContext;
  readonly address: MaterialProgramAddress;
  readonly artifactDigest: string;
  readonly vertexColorAvailable?: boolean;
}

/** Device-independent program declaration carried by render publication. */
export interface MaterialRasterSourceRecipe {
  readonly inputs: MaterialRasterSourceInputs;
  readonly selection: MaterialRasterSourceSelection;
}
