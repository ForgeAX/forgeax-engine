import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  createBrowserGameSaves,
  createEngineConfigurationControl,
  type GameHost,
  resolveEngineStartup,
} from '@forgeax/engine-app';
import type { GiDiagnostics } from '@forgeax/engine-render';
import { ok } from '@forgeax/engine-types';
import { transformWithOxc } from 'vite';
import { expect, it } from 'vitest';
import { gameProjectionSource } from '../host/game-projection-source.js';
import { createViteConfig } from '../host.js';
import { readProjectFacts } from '../project.js';

async function evaluateTs(source: string, values: Record<string, unknown>) {
  const transformed = await transformWithOxc(source, 'worker-gi-game-host.ts', { lang: 'ts' });
  return runInNewContext(transformed.code, values);
}

it('projects read-only GI diagnostics and runtime configuration toggle onto Worker and Frontend GameHost under default workers: auto', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-worker-gi-host-'));
  try {
    await mkdir(resolve(root, 'assets'));
    await writeFile(
      resolve(root, 'forge.json'),
      JSON.stringify({
        id: 'worker-gi-demo',
        name: 'Worker GI Demo',
        schemaVersion: '3.0.0',
        roots: {},
      }),
    );
    await writeFile(resolve(root, 'package.json'), '{"name":"worker-gi-demo"}');
    const facts = await readProjectFacts(root);
    if (!facts.ok) throw facts.error;
    await createViteConfig(facts.value, 'build');

    const generated = await readFile(resolve(root, '.forgeax/generated/main.ts'), 'utf8');
    const bootstrap = await readFile(
      resolve(root, '.forgeax/generated/execution-bootstrap.ts'),
      'utf8',
    );

    const sourceMarker = "ctx.provide('gameHost', ";
    const sourceStart = bootstrap.indexOf(sourceMarker);
    const sourceEnd =
      bootstrap.indexOf('} satisfies GameHost);', sourceStart) + '} satisfies GameHost'.length;
    expect(sourceStart).toBeGreaterThan(-1);

    const callEnd = generated.indexOf('if (!result.ok)');
    const frontendStart = generated.indexOf(
      "const uiRoot = document.querySelector('#game-ui');",
      callEnd,
    );
    const frontendEnd = generated.indexOf("ctx.provide('gameHost', host);", frontendStart);
    expect(frontendStart).toBeGreaterThan(-1);

    const definition = {
      schemaVersion: 1 as const,
      quality: { base: { kind: 'preset' as const, preset: 'high' as const } },
      settings: {
        rendering: {
          renderPath: 'deferred' as const,
          pbr: true,
          gi: {
            mode: 'lumen-hwrt' as const,
            gather: 'screen-probe' as const,
            raysPerProbe: 2 as const,
          },
        },
      },
    };
    const initialPlan = resolveEngineStartup(definition, {
      platform: 'windows',
      runtime: 'browser',
    }).unwrap();

    let currentGi: GiDiagnostics = {
      requestedMode: 'lumen-hwrt',
      effectiveMode: 'lumen-hwrt',
      gather: 'screen-probe',
      fallbackReason: null,
      active: true,
      activePasses: ['lumen-hwrt.probe-trace', 'lumen-hwrt.refl-trace'],
    };

    const configuration = createEngineConfigurationControl(definition, initialPlan, {
      apply: async (plan) => {
        currentGi =
          plan.rendering.profile.gi?.mode === 'lumen-hwrt'
            ? {
                requestedMode: 'lumen-hwrt',
                effectiveMode: 'lumen-hwrt',
                gather: plan.rendering.profile.gi.gather ?? 'screen-probe',
                fallbackReason: null,
                active: true,
                activePasses: ['lumen-hwrt.probe-trace', 'lumen-hwrt.refl-trace'],
              }
            : {
                requestedMode: 'off',
                effectiveMode: 'off',
                gather: null,
                fallbackReason: 'disabled-by-config',
                active: false,
                activePasses: [],
              };
        return ok(undefined);
      },
    });

    const inspectRenderer = async () => ({
      ok: true as const,
      value: { gi: structuredClone(currentGi) },
    });

    const workerGameHost = (await evaluateTs(
      `(${bootstrap.slice(sourceStart + sourceMarker.length, sourceEnd)})`,
      {
        createBrowserGameSaves,
        createBrowserFileStore: () => ({}),
        ctx: {
          world: { identity: 'worker-world-1' },
          assets: {},
          executionBootstrapHost: {
            drawingBufferSize: () => ({ width: 1280, height: 720 }),
            configuration,
            readGiDiagnostics: () => currentGi,
            inspectRenderer,
            setPointerLockAllowed: () => {},
          },
        },
        gameProjection: {},
      },
    )) as GameHost;

    const frontendGameHost = (await evaluateTs(
      `${gameProjectionSource}\n${generated.slice(frontendStart, frontendEnd)} host;`,
      {
        createBrowserGameSaves,
        createBrowserFileStore: () => ({}),
        document: { querySelector: () => ({}), body: {} },
        HTMLElement: class {},
        ctx: { provide: () => {} },
        app: {
          canvas: { width: 1280, height: 720 },
          configuration,
          execution: {
            readGiDiagnostics: () => currentGi,
            inspectRenderer,
          },
        },
        assets: {},
        canvas: { width: 1280, height: 720 },
        hostAudio: undefined,
        gameChannel: undefined,
        controlMode: { read: () => 'pointer', subscribe: () => () => {} },
      },
    )) as GameHost;

    // Worker realm game plugin reads initial lumen-hwrt GI diagnostics without ctx.renderer.
    expect('renderer' in workerGameHost).toBe(false);
    expect(workerGameHost.readGiDiagnostics?.()).toMatchObject({
      requestedMode: 'lumen-hwrt',
      effectiveMode: 'lumen-hwrt',
      gather: 'screen-probe',
      fallbackReason: null,
      active: true,
    });
    expect(await workerGameHost.inspectRenderer?.({ fields: ['gi'] })).toEqual({
      ok: true,
      value: { gi: currentGi },
    });

    // Worker realm game plugin toggles GI off at runtime via gameHost.app.configuration.
    const offPlan = (
      await workerGameHost.app.configuration?.setQuality({
        base: { kind: 'preset', preset: 'high' },
        groups: { globalIllumination: 'off' },
      })
    )?.unwrap();
    expect(offPlan?.rendering.profile.gi).toEqual({ mode: 'off' });
    expect(workerGameHost.readGiDiagnostics?.()).toEqual({
      requestedMode: 'off',
      effectiveMode: 'off',
      gather: null,
      fallbackReason: 'disabled-by-config',
      active: false,
      activePasses: [],
    });
    expect(frontendGameHost.readGiDiagnostics?.()).toEqual(workerGameHost.readGiDiagnostics?.());

    // Toggle back to lumen-hwrt ('high').
    const restoredPlan = (
      await workerGameHost.app.configuration?.setQuality({
        base: { kind: 'preset', preset: 'high' },
        groups: { globalIllumination: 'high' },
      })
    )?.unwrap();
    expect(restoredPlan?.rendering.profile.gi).toMatchObject({
      mode: 'lumen-hwrt',
      gather: 'screen-probe',
      raysPerProbe: 2,
    });
    expect(workerGameHost.readGiDiagnostics?.()).toMatchObject({
      requestedMode: 'lumen-hwrt',
      effectiveMode: 'lumen-hwrt',
      fallbackReason: null,
      active: true,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
