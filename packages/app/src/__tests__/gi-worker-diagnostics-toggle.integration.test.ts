import type { GiDiagnostics, RenderProfile } from '@forgeax/engine-render';
import { ok } from '@forgeax/engine-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineStartupPlan } from '../configuration';
import {
  type ConfiguredExecutionControl,
  configurationApplyResponse,
} from '../configuration-apply';
import { createEngineConfigurationControl } from '../configuration-control';
import { createWorkerExecutionApp } from '../execution/host-controller';
import type {
  EngineToHostMessage,
  ExecutionReadyMessage,
  HostToEngineMessage,
} from '../execution/protocol';
import { createWorkerRealmConfigurationControl } from '../execution/worker-configuration-bridge';
import {
  type EngineConfigurationDefinition,
  resolveEngineStartup,
  selectExecutionWorkers,
} from '../index';
import { executionFacts } from './execution-fixtures';

type SessionListener = (message: EngineToHostMessage) => void;

const transport = vi.hoisted(() => {
  const listeners: SessionListener[] = [];
  let readyOverride: Partial<ExecutionReadyMessage> = {};
  return {
    listeners,
    get readyOverride() {
      return readyOverride;
    },
    set readyOverride(value: Partial<ExecutionReadyMessage>) {
      readyOverride = value;
    },
    hostPost: vi.fn<(message: HostToEngineMessage) => void>(),
    emitFromEngine(message: EngineToHostMessage) {
      for (const listener of listeners) listener(message);
    },
    reset() {
      listeners.length = 0;
      readyOverride = {};
      this.hostPost.mockReset();
    },
  };
});

vi.mock('@forgeax/engine-platform/browser', async () => {
  const { ok: okResult } = await import('@forgeax/engine-types');
  return {
    createBrowserPlatform: vi.fn(() =>
      okResult({
        now: () => okResult(performance.now()),
        visible: () => true,
        requestFrame: () => okResult(() => {}),
        subscribe: () => okResult(() => {}),
        dispose: vi.fn(),
      }),
    ),
  };
});

vi.mock('../execution/engine-worker', async () => {
  const { ok: okResult } = await import('@forgeax/engine-types');
  return {
    startEngineWorker: vi.fn(async () =>
      okResult({
        worker: {},
        ready: {
          kind: 'ready' as const,
          worldIdentity: 'worker-gi-world',
          realm: 'worker' as const,
          workerWebGpu: true,
          ...transport.readyOverride,
        },
        post: transport.hostPost,
        listen: vi.fn((listener: SessionListener) => {
          transport.listeners.push(listener);
          return () => {};
        }),
        dispose: vi.fn(async () => okResult(undefined)),
      }),
    ),
  };
});

vi.mock('@forgeax/engine-input', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@forgeax/engine-input')>()),
  attachBrowserInputBackend: vi.fn(() => {
    const detach = (() => {}) as (() => void) & {
      backend: import('@forgeax/engine-input').InputBackend;
    };
    detach.backend = {
      sample: () => ({
        downKeys: new Set(),
        upKeys: new Set(),
        buttons: [false, false, false],
        movementX: 0,
        movementY: 0,
        wheelDelta: 0,
        focused: true,
        pointerLocked: false,
      }),
      detach: vi.fn(),
      clear: vi.fn(),
      setPointerLockAllowed: vi.fn(),
      setInputAllowed: vi.fn(),
    };
    return detach;
  }),
}));

vi.mock('@forgeax/engine-audio/webaudio', () => ({
  createHostAudioConsumer: vi.fn(() => ({
    consume: vi.fn(),
    state: () => ({
      contextState: 'running',
      cachedBytes: 0,
      cachedSources: 0,
      activeVoices: 0,
      pendingPlays: 0,
    }),
    dispose: vi.fn(),
  })),
}));

function giDiagnosticsForProfile(profile: RenderProfile): GiDiagnostics {
  if (profile.gi?.mode === 'lumen-hwrt') {
    return {
      requestedMode: 'lumen-hwrt',
      effectiveMode: 'lumen-hwrt',
      gather: profile.gi.gather ?? 'screen-probe',
      fallbackReason: null,
      active: true,
      activePasses: ['lumen-hwrt.probe-trace', 'lumen-hwrt.refl-trace', 'lumen-hwrt.refl-denoise'],
    };
  }
  return {
    requestedMode: 'off',
    effectiveMode: 'off',
    gather: null,
    fallbackReason: 'disabled-by-config',
    active: false,
    activePasses: [],
  };
}

const GI_PROJECT_DEFINITION: EngineConfigurationDefinition = {
  schemaVersion: 1,
  quality: { base: { kind: 'preset', preset: 'high' } },
  settings: {
    rendering: {
      renderPath: 'deferred',
      pbr: true,
      gi: {
        mode: 'lumen-hwrt',
        gather: 'screen-probe',
        reflectionsEnabled: true,
        raysPerProbe: 2,
      },
    },
  },
};

describe('Engine Worker GI diagnostics projection & runtime toggle under workers: auto', () => {
  beforeEach(() => {
    transport.reset();
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
  });

  it('projects RenderInspection.gi and toggles lumen-hwrt <-> off from inside the Engine Worker under default workers: auto', async () => {
    const capabilities = executionFacts();
    // Default workers: {} (omitted -> 'auto') selects Engine + Render Workers.
    const selection = selectExecutionWorkers({ workers: {}, capabilities }).unwrap();
    expect(selection.engine.enabled).toBe(true);
    expect(selection.render.enabled).toBe(true);

    const startup = resolveEngineStartup(GI_PROJECT_DEFINITION, {
      platform: 'windows',
      runtime: 'browser',
    }).unwrap();

    // Simulated Render Worker state owned behind the Engine Worker.
    let renderWorkerPlan: EngineStartupPlan = startup;
    let renderWorkerGi: GiDiagnostics = giDiagnosticsForProfile(startup.rendering.profile);

    transport.readyOverride = { gi: renderWorkerGi };

    let liveApp: import('../types').ExecutionApp | undefined;
    const hostControl = createEngineConfigurationControl(GI_PROJECT_DEFINITION, startup, {
      apply: async (plan) => {
        if (liveApp === undefined) throw new Error('App not ready');
        const execution = liveApp.execution as ConfiguredExecutionControl;
        return execution.applyConfiguration(plan, hostControl.inspect().applied.revision);
      },
    });

    // Simulate the Engine Worker realm configuration control & message loop.
    let workerReady = false;
    const workerConfiguration = createWorkerRealmConfigurationControl({
      worldIdentity: 'worker-gi-world',
      definition: GI_PROJECT_DEFINITION,
      startup,
      isReady: () => workerReady,
      applyBootstrap: (plan) => {
        renderWorkerPlan = plan;
        renderWorkerGi = giDiagnosticsForProfile(plan.rendering.profile);
        return ok(undefined);
      },
      postToHost: (message) => transport.emitFromEngine(message),
    });

    transport.hostPost.mockImplementation((message) => {
      if (message.kind === 'configuration-apply') {
        queueMicrotask(() => {
          renderWorkerPlan = message.plan;
          renderWorkerGi = giDiagnosticsForProfile(message.plan.rendering.profile);
          workerConfiguration.adoptAppliedPlan(message.plan);
          transport.emitFromEngine(
            configurationApplyResponse(message, { ok: true, value: undefined }, renderWorkerGi),
          );
        });
        return;
      }
      if (message.kind === 'host-configuration-result') {
        queueMicrotask(() => workerConfiguration.receiveHostResult(message));
        return;
      }
      if (message.kind === 'renderer-inspect') {
        queueMicrotask(() =>
          transport.emitFromEngine({
            kind: 'renderer-inspect-result',
            requestId: message.requestId,
            worldIdentity: message.worldIdentity,
            result: {
              ok: true,
              value: { gi: structuredClone(renderWorkerGi) },
            },
          }),
        );
      }
    });

    const canvas = {
      cloneNode: () => ({ transferControlToOffscreen: () => ({}) }),
      replaceWith: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const appResult = await createWorkerExecutionApp({
      canvas,
      appOptions: {
        configuration: GI_PROJECT_DEFINITION,
        startup,
        configurationControl: hostControl,
        configurationObserver: hostControl.observe,
        execution: { bootstrap: 'https://example.test/execution-bootstrap.js' },
      },
      capabilities,
      selection,
    });
    const app = appResult.unwrap();
    liveApp = app;
    workerReady = true;

    try {
      // 1. Initial GI diagnostics are readable synchronously and via inspectRenderer.
      expect(app.execution.readGiDiagnostics?.()).toEqual({
        requestedMode: 'lumen-hwrt',
        effectiveMode: 'lumen-hwrt',
        gather: 'screen-probe',
        fallbackReason: null,
        active: true,
        activePasses: [
          'lumen-hwrt.probe-trace',
          'lumen-hwrt.refl-trace',
          'lumen-hwrt.refl-denoise',
        ],
      });
      const initialInspected = await app.execution.inspectRenderer?.({ fields: ['gi'] });
      expect(initialInspected).toEqual({
        ok: true,
        value: {
          gi: expect.objectContaining({
            requestedMode: 'lumen-hwrt',
            effectiveMode: 'lumen-hwrt',
            fallbackReason: null,
            active: true,
          }),
        },
      });

      // 2. Engine Worker plugin toggles GI -> 'off' at runtime via configuration.setQuality.
      const offResult = await workerConfiguration.setQuality({
        base: { kind: 'preset', preset: 'high' },
        groups: { globalIllumination: 'off' },
      });
      expect(offResult.ok).toBe(true);
      expect(renderWorkerPlan.rendering.profile.gi).toEqual({ mode: 'off' });
      expect(workerConfiguration.inspect().applied.effectiveGroups.globalIllumination).toBe('off');
      expect(hostControl.inspect().applied.effectiveGroups.globalIllumination).toBe('off');
      expect(app.execution.readGiDiagnostics?.()).toEqual({
        requestedMode: 'off',
        effectiveMode: 'off',
        gather: null,
        fallbackReason: 'disabled-by-config',
        active: false,
        activePasses: [],
      });

      // 3. Engine Worker plugin toggles GI back -> 'high' (lumen-hwrt).
      const onResult = await workerConfiguration.setQuality({
        base: { kind: 'preset', preset: 'high' },
        groups: { globalIllumination: 'high' },
      });
      expect(onResult.ok).toBe(true);
      expect(renderWorkerPlan.rendering.profile.gi).toMatchObject({
        mode: 'lumen-hwrt',
        gather: 'screen-probe',
        raysPerProbe: 2,
      });
      expect(app.execution.readGiDiagnostics?.()).toMatchObject({
        requestedMode: 'lumen-hwrt',
        effectiveMode: 'lumen-hwrt',
        fallbackReason: null,
        active: true,
      });
    } finally {
      workerConfiguration.dispose();
      hostControl.dispose();
      await app.dispose();
    }

    expect(app.execution.readGiDiagnostics?.()).toBeUndefined();
    const afterDispose = await workerConfiguration.setQuality({
      base: { kind: 'preset', preset: 'high' },
      groups: { globalIllumination: 'off' },
    });
    expect(!afterDispose.ok && afterDispose.error.code).toBe('configuration-stale');
  });

  it('adopts a pre-ready Engine Worker bootstrap GI override (?gi=off) onto the Host configuration control without deadlocking', async () => {
    const capabilities = executionFacts();
    const selection = selectExecutionWorkers({ workers: {}, capabilities }).unwrap();
    const startup = resolveEngineStartup(GI_PROJECT_DEFINITION, {
      platform: 'macos',
      runtime: 'browser',
    }).unwrap();

    let stagedBootstrapPlan: EngineStartupPlan = startup;
    const workerConfiguration = createWorkerRealmConfigurationControl({
      worldIdentity: 'worker-gi-world',
      definition: GI_PROJECT_DEFINITION,
      startup,
      isReady: () => false,
      applyBootstrap: (plan) => {
        stagedBootstrapPlan = plan;
        return ok(undefined);
      },
      postToHost: () => {
        throw new Error('pre-ready bootstrap setQuality must not round-trip to Host');
      },
    });

    // Called inside plugin.apply(ctx) before Engine Worker posts 'ready'.
    const preReadyOff = (
      await workerConfiguration.setQuality({
        base: { kind: 'preset', preset: 'high' },
        groups: { globalIllumination: 'off' },
      })
    ).unwrap();
    expect(preReadyOff.revision).toBe(2);
    expect(stagedBootstrapPlan.rendering.profile.gi).toEqual({ mode: 'off' });

    const preReadyGi = giDiagnosticsForProfile(stagedBootstrapPlan.rendering.profile);
    transport.readyOverride = { startup: stagedBootstrapPlan, gi: preReadyGi };

    const hostControl = createEngineConfigurationControl(GI_PROJECT_DEFINITION, startup, {
      apply: async () => ok(undefined),
    });
    const canvas = {
      cloneNode: () => ({ transferControlToOffscreen: () => ({}) }),
      replaceWith: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const app = (
      await createWorkerExecutionApp({
        canvas,
        appOptions: {
          configuration: GI_PROJECT_DEFINITION,
          startup,
          configurationControl: hostControl,
          execution: { bootstrap: 'https://example.test/execution-bootstrap.js' },
        },
        capabilities,
        selection,
      })
    ).unwrap();

    try {
      expect(hostControl.inspect().applied.revision).toBe(2);
      expect(hostControl.inspect().applied.rendering.profile.gi).toEqual({ mode: 'off' });
      expect(app.execution.readGiDiagnostics?.()).toEqual({
        requestedMode: 'off',
        effectiveMode: 'off',
        gather: null,
        fallbackReason: 'disabled-by-config',
        active: false,
        activePasses: [],
      });
    } finally {
      workerConfiguration.dispose();
      hostControl.dispose();
      await app.dispose();
    }
  });
});
