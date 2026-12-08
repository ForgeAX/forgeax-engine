export interface AssetVerificationReport {
  readonly schemaVersion: 'asset-verification-v1';
  readonly root: string;
  /** The bounded source scope used for this read-only report. */
  readonly scope: {
    readonly sourceCount: number;
    readonly assetCount: number;
    readonly sourcePaths: readonly string[];
    readonly omittedSourceCount: number;
    readonly assetLimit: number;
    readonly truncated: boolean;
    readonly scriptablePackSourceCount: number;
    readonly scriptablePackSources: readonly {
      readonly sourcePath: string;
      readonly packageId: string;
      readonly output: 'unproduced';
      readonly reason: 'producer-not-run';
    }[];
    readonly omittedScriptablePackSourceCount: number;
  };
  readonly assets: readonly {
    readonly guid: string;
    readonly type: string;
    readonly source: {
      readonly path: string;
      readonly format: 'meta.json' | 'pack.json' | 'pack.ts';
      readonly revision?: string;
      readonly role: 'author';
    };
    readonly output: {
      readonly status: 'produced' | 'unproduced' | 'unknown';
      readonly availability: 'available' | 'missing' | 'unknown';
      readonly freshness: 'unknown';
      readonly packagePath?: string;
      readonly artifactPaths?: readonly string[];
    };
    readonly dependencies: readonly string[];
    readonly producer: { readonly state: 'not-run' | 'published' | 'unknown' };
    readonly name?: string;
    readonly sourceKey?: string;
    readonly sourceIndex?: number;
  }[];
  readonly summary: {
    readonly assetCount: number;
    readonly emittedAssetCount: number;
    readonly materialCount: number;
    readonly unproducedAssetCount: number;
    readonly unknownAssetCount: number;
    readonly unmaterializedScriptablePackCount: number;
  };
}
