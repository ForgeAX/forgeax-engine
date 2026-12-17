import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareBootstrapEntry } from '../execution/bootstrap-entry';
import { ssrIdentityFixture, workerSelection } from './execution-fixtures';

const mocks = vi.hoisted(() => ({
  construct: vi.fn(),
  constructKernel: vi.fn(),
  dispose: vi.fn(),
}));
function mockWorkerHost() {
  return {
    ok: true,
    value: {
      renderer: {
        state: () => 'alive',
        attach: () => ({ ok: true, value: { dispose() {} } }),
        inspect: () => ({ capabilities: {}, frame: { frameId: 0, deviceGeneration: 0 } }),
        dispose: mocks.dispose,
        subscribe: () => () => {},
      },
      assets: {},
      featureHost: {},
      debugDrawHost: undefined,
      initialization: Promise.resolve({ ok: true, value: undefined }),
      kernelRenderer: { ownedGpuDevice: undefined },
    },
  };
}
vi.mock('@forgeax/engine-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@forgeax/engine-runtime')>()),
  createKernelCompatRenderer: (...args: unknown[]) => {
    mocks.constructKernel(...args);
    return Promise.resolve(mockWorkerHost());
  },
}));
vi.mock('../asset-runtime-catalog', () => ({
  createAssetRuntimeAssembly: () => ({ ok: true, value: { registry: {}, dispose() {} } }),
}));
vi.mock('../renderer-plugin', () => ({ createRenderFeatureHost: () => ({}) }));
vi.mock('../internal/engine-profile', () => ({ engineProfile: () => ({}) }));
vi.mock('@forgeax/engine-ecs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@forgeax/engine-ecs')>()),
  createWorldContext: async () => ({ fiber: { async dispose() {} } }),
}));
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

it.each([
  ['engine', false],
  ['engine', true],
  ['render', false],
  ['render', true],
] as const)('constructs the %s Worker Renderer with optional validated SSR identity: %s', async (owner, provided) => {
  const post = vi.fn();
  const close = vi.fn();
  vi.stubGlobal('postMessage', post);
  vi.stubGlobal('close', close);
  vi.stubGlobal('onmessage', undefined);
  const bootstrapUrl = `data:text/javascript,${encodeURIComponent(`
    const identity=${JSON.stringify(ssrIdentityFixture)};
    export default () => (${provided ? '{ssrIdentity:identity}' : '{}'});
  `)}`;
  const prepared = await prepareBootstrapEntry(bootstrapUrl, undefined);
  if (!prepared.ok) throw prepared.error;
  if (owner === 'engine') await import('../execution/engine-worker-runtime');
  const dispatch =
    owner === 'engine'
      ? globalThis.onmessage
      : (await import('../execution/render-worker-runtime')).receiveRenderWorkerInput;
  const receive = dispatch as unknown as (event: { data: unknown }) => void;
  receive({
    data: {
      kind: 'init',
      canvas: { width: 64, height: 64 },
      bootstrapUrl,
      ...(owner === 'engine'
        ? { workers: workerSelection({ render: false, kernels: false }) }
        : {
            identity: { source: 'fixture-publication', epoch: 1 },
            worldIdentity: 'fixture-world',
          }),
    },
  });
  try {
    await vi.waitFor(() =>
      expect(post).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ready' })),
    );
    expect(mocks.constructKernel).toHaveBeenCalledTimes(1);
    if (provided) {
      const options = mocks.constructKernel.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(options.ssrIdentity).toBe(prepared.value.ssrIdentity);
    }
  } finally {
    receive({ data: { kind: 'dispose' } });
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith({ kind: 'disposed' }));
  }
  expect(close).toHaveBeenCalledTimes(1);
});
