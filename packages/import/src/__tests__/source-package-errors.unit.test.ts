import { IMPORT_ERROR_HINTS } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  containsSourcePackageError,
  normalizeSourcePackageError,
  sourcePackageError,
} from '../source-package-errors.js';

const context = {
  sourceMeta: '/game/assets/fox.glb.meta.json',
  anchorGuid: '018e7a4d-1234-7abc-8def-000000000020',
  affectedGuids: ['018e7a4d-1234-7abc-8def-000000000020'],
  producer: 'source-package/gltf',
  importer: 'gltf',
};

describe('source-package error normalization', () => {
  it('walks nested production wrappers to retain the source-package failure', () => {
    const sourceFailure = sourcePackageError('source-package-ddc-failed', context, {
      stage: 'ddc',
      reason: 'DDC lifecycle commit returned stale',
    });
    const wrapped = {
      code: 'commit-failed',
      expected: 'DDC to commit the staged publication',
      hint: 'retry the active generation',
      detail: { stage: 'commit' },
      cause: {
        code: 'produce-failed',
        expected: 'the production generation to complete',
        hint: 'repair the producer',
        detail: { stage: 'produce' },
        cause: sourceFailure,
      },
    };

    expect(normalizeSourcePackageError(wrapped, context)).toEqual(sourceFailure);
    expect(containsSourcePackageError(wrapped)).toBe(true);
  });

  it('preserves the typed cause through deep and cyclic producer wrappers', () => {
    const failure = sourcePackageError('source-package-ddc-failed', context, { stage: 'ddc' });
    let wrapped: unknown = failure;
    for (let i = 0; i < 16_384; i++) wrapped = { cause: wrapped };
    expect(containsSourcePackageError(wrapped)).toBe(true);
    expect(normalizeSourcePackageError(wrapped, context)).toBe(failure);
    const cycle = { cause: {} };
    cycle.cause = cycle;
    expect(containsSourcePackageError(cycle)).toBe(false);
    expect(normalizeSourcePackageError(cycle, context).code).toBe(
      'source-package-conversion-failed',
    );
  });

  it('does not mistake an unrelated lifecycle wrapper for an ImportError', () => {
    const normalized = normalizeSourcePackageError(
      {
        code: 'commit-failed',
        expected: 'a commit',
        hint: 'retry',
        detail: { stage: 'commit' },
      },
      context,
    );

    expect(normalized.code).toBe('source-package-conversion-failed');
    expect(normalized.detail.reason).toContain('commit-failed');
    expect(
      containsSourcePackageError({
        code: 'pack-source-load-failed',
        expected: 'a ScriptablePack build',
        hint: 'retry',
        detail: { reason: 'timeout' },
      }),
    ).toBe(false);
  });

  it('recognizes every ImportError code and rejects inherited object keys', () => {
    for (const code of Object.keys(IMPORT_ERROR_HINTS)) {
      const error = { code, expected: 'an import', hint: 'repair', detail: {} };
      expect(containsSourcePackageError(error)).toBe(true);
    }
    for (const code of ['toString', 'constructor']) {
      const error = { code, expected: 'an import', hint: 'repair', detail: {} };
      expect(containsSourcePackageError(error)).toBe(false);
    }
  });
});
