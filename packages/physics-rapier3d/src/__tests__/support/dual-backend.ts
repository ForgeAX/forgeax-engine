import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type NativePhysicsCAbiHost,
  registerNativePhysicsHost,
  setPhysicsBackendPreference,
} from '@forgeax/engine-physics/rapier';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';

export type DualPhysicsBackend = 'wasm' | 'native';

export const DUAL_PHYSICS_BACKENDS: readonly DualPhysicsBackend[] = ['wasm', 'native'] as const;

let loadedAddon: NativePhysicsCAbiHost | undefined;

export function resolveNativePhysicsAddonPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const addonFile = `forgeax-native.${process.platform}-${process.arch}.node`;
  return resolve(here, '../../../../native-runtime/native', addonFile);
}

export function hasPrebuiltNativePhysicsAddon(): boolean {
  return loadedAddon !== undefined || existsSync(resolveNativePhysicsAddonPath());
}

export function shouldRunNativePhysicsTests(): boolean {
  const envFilter = process.env.FORGEAX_TEST_PHYSICS_BACKEND;
  if (envFilter === 'wasm') return false;
  if (envFilter === 'native') return true;
  return hasPrebuiltNativePhysicsAddon();
}

export function ensureNativePhysicsAddonLoaded(): NativePhysicsCAbiHost {
  if (loadedAddon !== undefined) {
    registerNativePhysicsHost(loadedAddon);
    return loadedAddon;
  }
  const addonPath = resolveNativePhysicsAddonPath();
  if (!existsSync(addonPath)) {
    throw new Error(
      `Missing prebuilt native physics addon at ${addonPath}. Run 'pnpm --filter @forgeax/engine-native-runtime build:native'.`,
    );
  }
  const req = createRequire(import.meta.url);
  const raw = req(addonPath) as NativePhysicsCAbiHost;
  loadedAddon = raw;
  registerNativePhysicsHost(raw);
  return raw;
}

export function activateTestPhysicsBackend(backend: DualPhysicsBackend): void {
  if (backend === 'native') {
    ensureNativePhysicsAddonLoaded();
    setPhysicsBackendPreference('native');
  } else {
    setPhysicsBackendPreference('wasm');
  }
}

export function describeDualBackend(name: string, fn: (backend: DualPhysicsBackend) => void): void {
  const envFilter = process.env.FORGEAX_TEST_PHYSICS_BACKEND;
  const availableBackends: readonly DualPhysicsBackend[] = hasPrebuiltNativePhysicsAddon()
    ? DUAL_PHYSICS_BACKENDS
    : (['wasm'] as const);
  const backends: readonly DualPhysicsBackend[] =
    envFilter === 'wasm' || envFilter === 'native' ? [envFilter] : availableBackends;

  describe.each(backends)(`${name} [%s]`, (backend) => {
    beforeAll(() => {
      activateTestPhysicsBackend(backend);
    });
    beforeEach(() => {
      activateTestPhysicsBackend(backend);
    });
    afterAll(() => {
      setPhysicsBackendPreference('wasm');
    });
    fn(backend);
  });
}

if (process.env.FORGEAX_TEST_PHYSICS_BACKEND === 'native') {
  activateTestPhysicsBackend('native');
} else if (process.env.FORGEAX_TEST_PHYSICS_BACKEND === 'wasm') {
  activateTestPhysicsBackend('wasm');
}

export function itDualBackend(
  title: string,
  fn: (backend: DualPhysicsBackend) => void | Promise<void>,
): void {
  describeDualBackend(title, (backend) => {
    it(title, () => fn(backend));
  });
}
