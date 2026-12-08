import { parseCssAuthoring } from './authoring/css.js';

const manifestVersion = 1;
const bundleOrigin = 'https://native-ui.invalid';

export interface NativeUiBundle {
  readonly version: 1;
  readonly stylesheet: string;
  readonly resources: readonly string[];
}

export const nativeUiBundleFile = 'native-ui.json';

function hasInvalidControlChar(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function assertResourcePath(path: string): void {
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('\\') ||
    path
      .split('/')
      .slice(1)
      .some((part) => !part || part === '.' || part === '..') ||
    /[?#%]/.test(path) ||
    hasInvalidControlChar(path)
  ) {
    throw new Error(`Invalid native UI bundle path: ${path}`);
  }
}

/** Verify the browser bundler's output. Copy assets returned by stage to their URL paths. */
export function createNativeUiBundle(options: {
  readonly stylesheet: string;
  readonly css: string;
  readonly emitted: readonly string[];
  readonly stage: (path: string) => boolean;
  readonly dynamic?: readonly { readonly source: string; readonly paths: readonly string[] }[];
}): NativeUiBundle {
  const stylesheet = options.stylesheet;
  const resources = new Set(options.emitted);
  for (const path of resources) assertResourcePath(path);
  if (!resources.has(stylesheet)) throw new Error(`Missing native UI stylesheet: ${stylesheet}`);

  const missing: string[] = [];
  const require = (ref: string, source: string) => {
    if (ref.startsWith('#') || ref.startsWith('data:')) return;
    const url = new URL(ref, bundleOrigin + stylesheet);
    if (url.origin === bundleOrigin) {
      const path = decodeURIComponent(url.pathname);
      assertResourcePath(path);
      if (resources.has(path)) return;
      if (options.stage(path)) {
        resources.add(path);
        return;
      }
    }
    missing.push(`${source}: ${ref}`);
  };
  for (const { value, range } of parseCssAuthoring(options.css, stylesheet, {
    portableOnly: true,
  }).references) {
    require(value, `${stylesheet}:${range.line}:${range.column}`);
  }
  for (const { source, paths } of options.dynamic ?? []) {
    for (const path of paths) require(path, source);
  }
  if (missing.length) throw new Error(`Missing native UI resources:\n${missing.join('\n')}`);

  return { version: manifestVersion, stylesheet, resources: [...resources].sort() };
}

/** Exposes the original same-origin URLs through an injected native file reader. */
export function openNativeUiBundle(
  value: unknown,
  baseUrl: string,
  read: (path: string) => Promise<Uint8Array>,
) {
  const manifest = value as Partial<NativeUiBundle> | null;
  if (
    manifest?.version !== manifestVersion ||
    typeof manifest.stylesheet !== 'string' ||
    !Array.isArray(manifest.resources) ||
    !manifest.resources.every((path) => typeof path === 'string')
  ) {
    throw new Error('Invalid native UI bundle manifest');
  }
  const resources = new Set<string>(manifest.resources);
  for (const path of resources) assertResourcePath(path);
  if (!resources.has(manifest.stylesheet))
    throw new Error('Missing native UI stylesheet in manifest');

  const origin = new URL(baseUrl).origin;
  function resolve(url: string): string | undefined {
    const resource = new URL(url, baseUrl);
    if (resource.origin !== origin) return undefined;
    const path = decodeURIComponent(resource.pathname);
    return resources.has(path) ? path.slice(1) : undefined;
  }
  return {
    stylesheet: manifest.stylesheet,
    resolve,
    async read(url: string): Promise<Uint8Array> {
      const path = resolve(url);
      if (!path) throw new Error(`UI resource is not in the native bundle: ${url}`);
      return read(path);
    },
  };
}
