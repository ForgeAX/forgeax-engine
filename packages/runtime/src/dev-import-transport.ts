import type { ImportTransport, PackIndexEntry, RuntimeAssetBinding } from '@forgeax/engine-types';

export type DevImportTransportBinding = Pick<
  RuntimeAssetBinding,
  'scopeId' | 'generation' | 'status' | 'importUrlBase'
>;

/** Build a dev-only {@link ImportTransport} that POSTs single-GUID imports to the dev server. */
export function createDevImportTransport(binding?: DevImportTransportBinding): ImportTransport {
  return {
    async fetchPack(
      guid: string,
      scope?: Pick<RuntimeAssetBinding, 'scopeId' | 'generation' | 'status'>,
    ): Promise<
      { readonly ok: true; readonly entries?: readonly PackIndexEntry[] } | { readonly ok: false }
    > {
      if (
        binding === undefined ||
        binding.status !== 'ready' ||
        scope === undefined ||
        scope.status !== 'ready' ||
        scope.scopeId !== binding.scopeId ||
        scope.generation !== binding.generation
      ) {
        return { ok: false };
      }
      try {
        const base = binding.importUrlBase.replace(/\/+$/, '');
        const response = await fetch(`${base}/${encodeURIComponent(guid)}`, { method: 'POST' });
        if (!response.ok) {
          try {
            const fail = (await response.json()) as {
              code?: string;
              error?: string;
              reason?: string;
              hint?: string;
            };
            console.warn(
              `[forgeax] import failed for ${guid} (HTTP ${response.status}): ` +
                `${fail.code ?? fail.error ?? 'import-failed'} - ${fail.reason ?? ''}` +
                (fail.hint ? ` | hint: ${fail.hint}` : ''),
            );
          } catch {
            // Non-JSON error body.
          }
          return { ok: false };
        }
        try {
          const body = (await response.json()) as unknown;
          if (Array.isArray(body)) return { ok: true, entries: body as readonly PackIndexEntry[] };
        } catch {
          // Empty or non-JSON body; caller re-resolves from cache.
        }
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
  };
}
