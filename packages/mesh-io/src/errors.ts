import { AssetError, err } from '@forgeax/engine-types';

export function formatFailure(field: string, reason: string) {
  return err(
    new AssetError({
      code: 'asset-parse-failed',
      expected: 'a finite, bounded mesh supported by the requested interchange format',
      detail: { field, value: reason, reason },
    }),
  );
}
