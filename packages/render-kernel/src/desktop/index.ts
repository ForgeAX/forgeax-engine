// Node host adapter for the unified @forgeax/engine-native-runtime addon.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
import { type NativeAddonModule, registerNativeAddonFallbackLoader } from './core.js';

const cachedAddons = new Map<string, NativeAddonModule | null>();

export function resolveNativeAddonPath(overridePath?: string): string {
  if (overridePath !== undefined && overridePath.length > 0) {
    return overridePath;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const unifiedFile = `forgeax-native.${process.platform}-${process.arch}.node`;
  const candidates = [
    join(here, '..', '..', '..', 'native-runtime', 'native', unifiedFile),
    join(here, '..', '..', 'native-runtime', 'native', unifiedFile),
    join(here, '..', '..', 'native', unifiedFile),
    join(here, '..', 'native', unifiedFile),
    join(here, 'native', unifiedFile),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0] as string;
}

function loadNodeNativeAddon(overridePath?: string): Result<NativeAddonModule, KernelError> {
  const addonPath = resolveNativeAddonPath(overridePath);
  const cached = cachedAddons.get(addonPath);
  if (cached !== undefined) {
    if (cached === null) {
      return kernelErr(
        'kernel-capability-unsupported',
        'NativeRenderKernel',
        `built native .node addon at ${addonPath}`,
        'run `pnpm --filter @forgeax/engine-native-runtime build:native`',
      );
    }
    return ok(cached);
  }
  if (!existsSync(addonPath)) {
    cachedAddons.set(addonPath, null);
    return kernelErr(
      'kernel-capability-unsupported',
      'NativeRenderKernel',
      `addon at ${addonPath}`,
      'run `pnpm --filter @forgeax/engine-native-runtime build:native`',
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
    cachedAddons.set(addonPath, mod);
    return ok(mod);
  } catch (error) {
    cachedAddons.set(addonPath, null);
    return kernelErr(
      'kernel-capability-unsupported',
      'NativeRenderKernel',
      'loadable native addon',
      String(error),
    );
  }
}

registerNativeAddonFallbackLoader(loadNodeNativeAddon);

export * from './core.js';
