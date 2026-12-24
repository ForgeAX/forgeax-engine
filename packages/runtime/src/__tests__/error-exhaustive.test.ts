import { ASSET_ERROR_HINTS, type AssetErrorCode } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';

describe('ASSET_ERROR_HINTS runtime guard', () => {
  it('ASSET_ERROR_HINTS includes the asset-invalidated key with non-empty hint', () => {
    expect(ASSET_ERROR_HINTS).toHaveProperty('asset-invalidated');
    const hint: string = ASSET_ERROR_HINTS['asset-invalidated'];
    expect(typeof hint).toBe('string');
    expect(hint.length).toBeGreaterThan(0);
  });

  it('ASSET_ERROR_HINTS includes the mesh-bin-contract-violation key with non-empty hint', () => {
    expect(ASSET_ERROR_HINTS).toHaveProperty('mesh-bin-contract-violation');
    const hint: string = ASSET_ERROR_HINTS['mesh-bin-contract-violation'];
    expect(typeof hint).toBe('string');
    expect(hint.length).toBeGreaterThan(0);
  });
});

describe('AssetErrorCode exhaustive switch', () => {
  it('every code has an exhaustive classification and a nonempty hint', () => {
    function classify(code: AssetErrorCode): string {
      switch (code) {
        case 'asset-not-ready':
        case 'asset-cpu-data-unavailable':
        case 'asset-reference-invalid':
        case 'asset-owner-closed':
        case 'asset-write-conflict':
        case 'asset-budget-exceeded':
          return code;
        case 'asset-not-found':
          return 'not-found';
        case 'asset-parse-failed':
          return 'parse-failed';
        case 'asset-format-unsupported':
          return 'format-unsupported';
        case 'asset-fetch-failed':
          return 'fetch-failed';
        case 'catalog-source-unconfigured':
          return 'catalog-source-unconfigured';
        case 'asset-invalid-value':
          return 'invalid-value';
        case 'cubemap-handle-missing':
          return 'cubemap-handle-missing';
        case 'invalid-source-format':
          return 'invalid-source-format';
        case 'load-failed':
          return 'load-failed';
        case 'device-unsupported':
          return 'device-unsupported';
        case 'ibl-precompute-not-dispatched':
          return 'ibl-precompute-not-dispatched';
        case 'mesh-vertex-stride-mismatch':
          return 'mesh-vertex-stride-mismatch';
        case 'material-shader-ref-broken':
          return 'material-shader-ref-broken';
      }
      const remainingCode = code;
      function describePayloadError(): string {
        switch (remainingCode) {
          case 'loader-not-registered':
            return 'loader-not-registered';
          case 'asset-not-imported':
            return 'asset-not-imported';
          case 'texture-source-not-imported':
            return 'texture-source-not-imported';
          case 'source-not-imported':
            return 'source-not-imported';
          case 'mesh-renderer-material-override-invalid':
            return 'mesh-renderer-material-override-invalid';
          case 'mesh-renderer-material-override-overflow':
            return 'mesh-renderer-material-override-overflow';
          case 'mesh-asset-submeshes-empty':
            return 'mesh-asset-submeshes-empty';
          case 'mesh-asset-material-slot-index-out-of-range':
            return 'mesh-asset-material-slot-index-out-of-range';
          case 'mesh-submesh-index-range-out-of-bounds':
            return 'mesh-submesh-index-range-out-of-bounds';
          case 'asset-invalidated':
            return 'asset-invalidated';
          case 'mesh-bin-contract-violation':
            return 'mesh-bin-contract-violation';
          case 'mipgen-unsupported-compressed-format':
            return 'mipgen-unsupported-compressed-format';
        }
      }
      return describePayloadError();
    }
    for (const code of Object.keys(ASSET_ERROR_HINTS) as AssetErrorCode[]) {
      expect(classify(code).length).toBeGreaterThan(0);
      expect(ASSET_ERROR_HINTS[code].length).toBeGreaterThan(0);
    }
    expect(classify('asset-invalidated')).toBe('asset-invalidated');
    expect(classify('asset-not-found')).toBe('not-found');
  });
});
