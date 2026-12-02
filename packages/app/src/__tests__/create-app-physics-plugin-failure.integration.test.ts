import { World } from '@forgeax/engine-ecs';
import { PhysicsError, PhysicsWorldResource } from '@forgeax/engine-physics';
import physics2d from '@forgeax/engine-physics-rapier2d';
import physics3d from '@forgeax/engine-physics-rapier3d';
import type { Renderer } from '@forgeax/engine-render';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppFromAssemble as createApp } from '../app-assembly';
import { testPlatform } from './platform-fixture';

const rapier3d = vi.hoisted(() => ({
  load: vi.fn(),
  createWorld: vi.fn(),
  registerSystems: vi.fn(),
}));

const rapier2d = vi.hoisted(() => ({
  load: vi.fn(),
  createWorld: vi.fn(),
  registerSystems: vi.fn(),
}));

vi.mock('@forgeax/engine-physics-rapier3d', async () => {
  const { definePhysicsPlugin } = await import('@forgeax/engine-physics');
  return {
    default: definePhysicsPlugin({
      name: 'rapier-3d',
      load: rapier3d.load,
      create: rapier3d.createWorld,
      registerSystems: rapier3d.registerSystems,
    }),
  };
});

vi.mock('@forgeax/engine-physics-rapier2d', async () => {
  const { definePhysicsPlugin } = await import('@forgeax/engine-physics');
  return {
    default: definePhysicsPlugin({
      name: 'rapier-2d',
      load: rapier2d.load,
      create: rapier2d.createWorld,
      registerSystems: rapier2d.registerSystems,
    }),
  };
});

function rendererStub(): Renderer {
  return {
    backend: 'webgpu',
    ready: Promise.resolve({ ok: true, value: undefined }),
    draw: () => ({ ok: true, value: undefined }),
    onError: () => () => {},
    onLost: () => () => {},
    assets: {},
    dispose: () => {},
  } as unknown as Renderer;
}

function injectedWasmFailure(backend: '2D' | '3D', reason: string): PhysicsError {
  return new PhysicsError({
    code: 'wasm-load-failed',
    expected: `the injected Rapier ${backend} loader to become ready`,
    hint: `injected failure: ${reason}`,
    detail: { code: 'wasm-load-failed', reason },
  });
}

describe('createApp Rapier 3D activation failure', () => {
  beforeEach(() => {
    rapier3d.load.mockReset();
    rapier3d.createWorld.mockReset();
    rapier3d.registerSystems.mockReset();
  });

  it.each([
    {
      phase: 'loader return',
      inject: () => rapier3d.load.mockResolvedValue(injectedWasmFailure('3D', 'loader return')),
    },
    {
      phase: 'compat import',
      inject: () => rapier3d.load.mockRejectedValue(new Error('injected compat import rejection')),
    },
    {
      phase: 'WASM init',
      inject: () => rapier3d.load.mockRejectedValue(new Error('injected WASM init rejection')),
    },
  ])('normalizes $phase before PhysicsWorld creation', async ({ inject }) => {
    inject();
    const world = new World();

    const result = await createApp({
      platform: testPlatform(),
      renderer: rendererStub(),
      world,
      plugins: [physics3d],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('app-plugin-activation-failed');
    if (result.error.code !== 'app-plugin-activation-failed') return;
    expect(result.error.detail.cause).toMatchObject({
      name: 'PhysicsError',
      code: 'wasm-load-failed',
      detail: { code: 'wasm-load-failed' },
    });
    expect(rapier3d.createWorld).not.toHaveBeenCalled();
    expect(rapier3d.registerSystems).not.toHaveBeenCalled();
    expect(world.hasResource(PhysicsWorldResource)).toBe(false);
    expect(world.update(0)).toMatchObject({ ok: true });
  });
});

describe('createApp Rapier 2D activation failure', () => {
  beforeEach(() => {
    rapier2d.load.mockReset();
    rapier2d.createWorld.mockReset();
    rapier2d.registerSystems.mockReset();
  });

  it.each([
    {
      phase: 'loader return',
      inject: () => rapier2d.load.mockResolvedValue(injectedWasmFailure('2D', 'loader return')),
    },
    {
      phase: 'compat import',
      inject: () => rapier2d.load.mockRejectedValue(new Error('injected compat import rejection')),
    },
    {
      phase: 'WASM init',
      inject: () => rapier2d.load.mockRejectedValue(new Error('injected WASM init rejection')),
    },
  ])('normalizes $phase before PhysicsWorld creation', async ({ inject }) => {
    inject();
    const world = new World();

    const result = await createApp({
      platform: testPlatform(),
      renderer: rendererStub(),
      world,
      plugins: [physics2d],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('app-plugin-activation-failed');
    if (result.error.code !== 'app-plugin-activation-failed') return;
    expect(result.error.detail.cause).toMatchObject({
      name: 'PhysicsError',
      code: 'wasm-load-failed',
      detail: { code: 'wasm-load-failed' },
    });
    expect(rapier2d.createWorld).not.toHaveBeenCalled();
    expect(rapier2d.registerSystems).not.toHaveBeenCalled();
    expect(world.hasResource(PhysicsWorldResource)).toBe(false);
    expect(world.update(0)).toMatchObject({ ok: true });
  });
});
