import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { GpuPassTimingOptions } from '@forgeax/engine-render';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import type { CreateAppOptions } from '../types';

const createKernelCompatRenderer = vi.hoisted(() => vi.fn());

vi.mock('@forgeax/engine-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@forgeax/engine-runtime')>();
  return {
    ...actual,
    createKernelCompatRenderer,
  };
});

import { createApp } from '../browser';
// Load the local fixture graph before the runner starts the assertions.
import '../browser-local';

function rendererStub() {
  const lease = {};
  return {
    inspect: () => ({}),
    attach: () => ({ ok: true as const, value: lease }),
    draw: () => ({ ok: true as const, value: {} }),
    observe: async () => ({ ok: true as const, value: {} }),
    releaseSurface: () => ({ ok: true as const, value: undefined }),
    restoreSurface: () => ({ ok: true as const, value: undefined }),
    recover: async () => ({ ok: true as const, value: undefined }),
    subscribe: () => () => undefined,
    dispose: () => ({ ok: true as const, value: undefined }),
  };
}

describe('app GPU pass timing forwarding', () => {
  it('accepts the same option shape and forwards its identity unchanged on KernelRenderHost', async () => {
    const gpuPassTiming = { retentionFrames: 4 } satisfies GpuPassTimingOptions;
    const options = { gpuPassTiming } satisfies CreateAppOptions;
    createKernelCompatRenderer.mockResolvedValue({
      ok: true,
      value: {
        renderer: rendererStub(),
        assets: undefined,
        debugDrawHost: {
          initialization: Promise.resolve(ok(undefined)),
          _internal_setRenderOverlay: () => undefined,
        },
        featureHost: {
          installRenderFeature: async () => ok(undefined),
          uninstallRenderFeature: async () => ok(undefined),
        },
        initialization: Promise.resolve(ok(undefined)),
      },
    });
    const canvas = { tagName: 'canvas', isConnected: true } as HTMLCanvasElement;

    const result = await createApp(canvas, options);

    expect(result.ok).toBe(true);
    expect(createKernelCompatRenderer).toHaveBeenCalledTimes(1);
    expect(createKernelCompatRenderer.mock.calls[0]?.[1].gpuPassTiming).toBe(gpuPassTiming);
  });

  it('keeps GPU timing realm-bound when an execution bootstrap is selected', async () => {
    const canvas = { tagName: 'canvas', isConnected: true } as HTMLCanvasElement;
    const result = await createApp(canvas, {
      gpuPassTiming: {},
      execution: { bootstrap: 'https://example.test/engine-bootstrap.js' },
    });

    expect(result.ok).toBe(false);
  });

  it('does not create a second timing owner in App', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../browser-local.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toMatch(/rendererStartupFields\(opts, \[[^\]]*'gpuPassTiming'/);
    expect(source).not.toContain('createGpuPassTimingSession');
    expect(source).not.toContain('frameLatency');
  });
});

vi.mock('@forgeax/engine-platform-browser', () => import('./platform-fixture'));
