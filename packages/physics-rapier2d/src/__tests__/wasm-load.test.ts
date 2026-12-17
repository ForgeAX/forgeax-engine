import {
  getPhysicsBackendPreference,
  setPhysicsBackendPreference,
} from '@forgeax/engine-physics/rapier';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ensureNativePhysicsAddonLoaded,
  shouldRunNativePhysicsTests,
} from './support/dual-backend.js';

const { init, module } = vi.hoisted(() => {
  const init = vi.fn();
  return { init, module: { init } };
});
vi.mock('../../pkg/rapier.mjs', () => ({ default: module }));

let savedPref = getPhysicsBackendPreference();

beforeEach(() => {
  savedPref = getPhysicsBackendPreference();
  setPhysicsBackendPreference('wasm');
  vi.resetModules();
  init.mockReset();
});

afterEach(() => {
  setPhysicsBackendPreference(savedPref);
});

it('shares pending and settled initialization across concurrent consumers', async () => {
  let finish!: () => void;
  init.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const { loadRapier2D } = await import('../wasm-browser');
  const first = loadRapier2D();
  const second = loadRapier2D();
  expect(second).toBe(first);
  await vi.waitFor(() => expect(init).toHaveBeenCalledTimes(1));
  finish();
  expect(await first).toBe(module);
  expect(loadRapier2D()).toBe(first);
  expect(init).toHaveBeenCalledTimes(1);
});

it('returns one structured failure to waiting consumers and retries initialization', async () => {
  init.mockRejectedValueOnce(new Error('WASM unavailable')).mockResolvedValueOnce(undefined);
  const { loadRapier2D } = await import('../wasm-browser');
  const failures = await Promise.all([loadRapier2D(), loadRapier2D()]);
  const { PhysicsError } = await import('@forgeax/engine-types');
  expect(failures[0]).toBeInstanceOf(PhysicsError);
  expect(failures[0]).toBe(failures[1]);
  expect(failures[0].code).toBe('wasm-load-failed');
  expect(failures[0].detail.reason).toBe('WASM unavailable');
  expect(init).toHaveBeenCalledTimes(1);
  expect(await loadRapier2D()).toBe(module);
  expect(init).toHaveBeenCalledTimes(2);
});

it.runIf(shouldRunNativePhysicsTests())(
  'auto-selects the Native FXP1 2D backend without loading pkg/rapier.wasm when native runtime bindings are registered',
  async () => {
    ensureNativePhysicsAddonLoaded();
    setPhysicsBackendPreference('auto');
    const { loadRapier2D } = await import('../wasm-browser');
    const first = loadRapier2D();
    const second = loadRapier2D();
    expect(second).toBe(first);
    const resolved = await first;
    expect(resolved.isFxp1Module).toBe(true);
    expect(resolved.dim).toBe(2);
    expect(init).not.toHaveBeenCalled();
  },
);
