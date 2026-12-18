import type { UiAsset } from './asset.js';
import type { UiResult } from './errors.js';

export type UiResource =
  | { readonly mediaType: string; readonly bytes: Uint8Array }
  | { readonly mediaType: string; readonly url: string };

/** Canonical artifact key within the author's directory; never a transport URL. */
export function uiResourcePath(reference: string): string | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: URL boundaries reject control characters.
  if (!reference || reference.trim() !== reference || /[\\\u0000-\u0020]/u.test(reference))
    return undefined;
  if (/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(reference)) return undefined;
  try {
    const path = decodeURIComponent(reference.split(/[?#]/, 1)[0] ?? '');
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Escaped controls are invalid asset paths too.
    if (!path || /[\\:%?#\u0000-\u0020]/u.test(path) || path.startsWith('/')) return undefined;
    const parts: string[] = [];
    for (const part of path.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!parts.length) return undefined;
        parts.pop();
      } else parts.push(part);
    }
    return parts.join('/') || undefined;
  } catch {
    return undefined;
  }
}

export function uiResourceMimeType(path: string): string | undefined {
  const extension = path.slice(path.lastIndexOf('.')).toLowerCase();
  return (
    {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.woff2': 'font/woff2',
      '.woff': 'font/woff',
      '.ttf': 'font/ttf',
      '.otf': 'font/otf',
      '.txt': 'text/plain',
    } as Record<string, string>
  )[extension];
}

export function uiResourceFailure(
  asset: UiAsset,
  reference: string,
  reason: string,
  cause?: unknown,
): UiResult<never> {
  return {
    ok: false,
    error: {
      code: 'ui-resource-invalid',
      expected: 'a declared asset-local companion in the current UI instance',
      hint: 'Declare the companion beside the UI author source, reload its publication, and resolve it through the live UI instance.',
      detail: {
        message: `${reference}: ${reason}`,
        ...(cause === undefined ? {} : { cause }),
        guid: asset.guid,
        sourcePath: asset.sourcePath ?? '',
        reference,
        reason,
      },
    },
  };
}
