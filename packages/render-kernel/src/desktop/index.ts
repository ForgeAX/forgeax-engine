// Node host adapter for the unified @forgeax/engine-native-runtime addon.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { getGlobalForgeaxNative } from '@forgeax/engine-native-runtime/cabi';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
import {
  loadNativeAddon,
  type NativeAddonModule,
  registerNativeAddonFallbackLoader,
} from './core.js';

const cachedAddons = new Map<string, NativeAddonModule | null>();

export const NATIVE_ADDON_ENV_VAR = 'FORGEAX_NATIVE_ADDON_PATH';

const NATIVE_ADDON_MISSING_HINT =
  'Published `@forgeax/engine` npm packages ship the portable WASM RenderKernel (`@forgeax/engine/render-kernel`) and do not bundle OS-specific desktop `.node` binaries. ' +
  'Pass `addonPath` or set `FORGEAX_NATIVE_ADDON_PATH` to a prebuilt `forgeax-native.<platform>-<arch>.node` binary, ' +
  'build it in an `forgeax-engine` workspace (`pnpm --filter @forgeax/engine-native-runtime build:native`), ' +
  'or package for the Native Player V8 Host (`@forgeax/engine/render-kernel/native-cabi`).';

export type NativeRenderKernelAvailability =
  | {
      readonly available: true;
      readonly source: 'cabi-host' | 'node-addon';
      readonly addonPath?: string;
    }
  | {
      readonly available: false;
      readonly addonPath: string;
      readonly reason: string;
      readonly hint: string;
    };

function resolveNativeRuntimePackageDir(): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    return dirname(req.resolve('@forgeax/engine-native-runtime/package.json'));
  } catch {
    return undefined;
  }
}

export function resolveNativeAddonCandidates(overridePath?: string): readonly string[] {
  if (overridePath !== undefined && overridePath.length > 0) {
    return [overridePath];
  }
  const envPath = process.env[NATIVE_ADDON_ENV_VAR]?.trim();
  if (envPath !== undefined && envPath.length > 0) {
    return [envPath];
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const unifiedFile = `forgeax-native.${process.platform}-${process.arch}.node`;
  const nativeRuntimeDir = resolveNativeRuntimePackageDir();
  const candidates = [
    ...(nativeRuntimeDir === undefined ? [] : [join(nativeRuntimeDir, 'native', unifiedFile)]),
    join(here, '..', '..', '..', 'engine-native-runtime', 'native', unifiedFile),
    join(here, '..', '..', '..', 'native-runtime', 'native', unifiedFile),
    join(here, '..', '..', 'engine-native-runtime', 'native', unifiedFile),
    join(here, '..', '..', 'native-runtime', 'native', unifiedFile),
    join(here, '..', '..', 'native', unifiedFile),
    join(here, '..', 'native', unifiedFile),
    join(here, 'native', unifiedFile),
  ];
  return [...new Set(candidates)];
}

export function resolveNativeAddonPath(overridePath?: string): string {
  const candidates = resolveNativeAddonCandidates(overridePath);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0] as string;
}

export function clearNativeAddonCache(): void {
  cachedAddons.clear();
}

function loadNodeNativeAddon(overridePath?: string): Result<NativeAddonModule, KernelError> {
  const addonPath = resolveNativeAddonPath(overridePath);
  const cached = cachedAddons.get(addonPath);
  if (cached !== undefined) {
    if (cached === null) {
      return kernelErr(
        'kernel-capability-unsupported',
        'NativeRenderKernel',
        `loadable native .node addon at ${addonPath}`,
        NATIVE_ADDON_MISSING_HINT,
      );
    }
    return ok(cached);
  }
  if (!existsSync(addonPath)) {
    return kernelErr(
      'kernel-capability-unsupported',
      'NativeRenderKernel',
      `native .node addon at ${addonPath}`,
      NATIVE_ADDON_MISSING_HINT,
    );
  }
  try {
    let mod: NativeAddonModule;
    if (addonPath.endsWith('.node')) {
      const req = createRequire(import.meta.url);
      mod = req(addonPath) as NativeAddonModule;
    } else {
      // Mobile native addons (iOS framework binary or Android lib*.so) lack a `.node` suffix.
      const nativeMod = { exports: {} as NativeAddonModule };
      process.dlopen(nativeMod as unknown as NodeModule, addonPath);
      mod = nativeMod.exports;
    }
    if (
      typeof (mod as unknown as { physicsCreateWorld?: unknown }).physicsCreateWorld === 'function'
    ) {
      const slot = globalThis as Record<PropertyKey, unknown>;
      slot[Symbol.for('@forgeax/engine-physics.nativePhysicsHost')] ??= mod;
    }
    cachedAddons.set(addonPath, mod);
    return ok(mod);
  } catch (error) {
    cachedAddons.set(addonPath, null);
    return kernelErr(
      'kernel-capability-unsupported',
      'NativeRenderKernel',
      `loadable native addon at ${addonPath}`,
      String(error),
    );
  }
}

/**
 * Inspects whether the native desktop RenderKernel backend is available in the
 * current process and returns actionable path/remediation details when absent.
 */
export function getNativeRenderKernelAvailability(
  addonPath?: string,
): NativeRenderKernelAvailability {
  if (
    (addonPath === undefined || addonPath.length === 0) &&
    getGlobalForgeaxNative() !== undefined
  ) {
    const cabi = loadNativeAddon();
    if (cabi.ok) return { available: true, source: 'cabi-host' };
  }
  const resolvedPath = resolveNativeAddonPath(addonPath);
  const loaded = loadNativeAddon(addonPath);
  if (loaded.ok) {
    return { available: true, source: 'node-addon', addonPath: resolvedPath };
  }
  return {
    available: false,
    addonPath: resolvedPath,
    reason: loaded.error.expected,
    hint: loaded.error.hint ?? NATIVE_ADDON_MISSING_HINT,
  };
}

registerNativeAddonFallbackLoader(loadNodeNativeAddon);

export * from './core.js';
