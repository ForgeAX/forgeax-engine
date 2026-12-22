/** biome-ignore-all lint/suspicious/noConsole: Case progress identifies bounded native capture and replay work. */

import { DEFAULT_STANDARD_PROFILE } from '@forgeax/engine-render';
import { afterAll, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { IES_TEST_SIZE, verifyLocalIes } from './ies-local-lights.fixture';
import { verifyLocalIesReplay } from './ies-local-lights-replay.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

async function createIesHost(
  path: 'forward' | 'deferred',
  publicationSource?: { source: string; epoch: number },
) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = IES_TEST_SIZE;
  document.body.append(canvas);
  const recorder = attachRecorder(webgpu).unwrap();
  const host = renderValue(
    await constructRuntimeRendererHost(canvas, {
      rhi: recorder.backend.rhi,
      standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: path, ibl: false },
      ...(publicationSource === undefined ? {} : { publicationSource }),
    }),
  );
  return { canvas, recorder, host };
}

type IesHost = Awaited<ReturnType<typeof createIesHost>>;
/** Each process retains its complete ordinary or publication workload. */
export function registerLocalIesBrowserCases(owner: 'ordinary' | 'publication'): void {
  let ordinaryHost: Promise<IesHost> | undefined;

  async function disposeIesHost({ canvas, recorder, host }: IesHost) {
    renderValue(await host.renderer.dispose());
    canvas.remove();
    (await recorder.dispose()).unwrap();
  }

  afterAll(async () => {
    if (ordinaryHost !== undefined) await disposeIesHost(await ordinaryHost);
  });

  // Keep all four light/path combinations. The publication cases also exercise
  // the complete profile assertions; neither carrier repeats their plain variants.
  for (const [path, kind, combined] of [
    // Both ordinary cases share one renderer. Compile deferred lighting on
    // its first frame, then exercise the switch to the forward path.
    ['deferred', 'rect', false],
    ['forward', 'point', false],
    ['deferred', 'point', true],
    ['forward', 'rect', true],
  ] as const) {
    if (combined !== (owner === 'publication')) continue;
    it(`renders ${path} ${kind} IES ${combined ? 'with publication and shadow/source texture' : ''} in Browser`, {
      timeout: 180_000,
    }, async () => {
      const startedAt = performance.now();
      console.info('[ies-progress]', JSON.stringify({ stage: 'case-start', path, kind, combined }));
      const identity = { source: `ies-${kind}`, epoch: 1 };
      let fixture: IesHost;
      if (combined) fixture = await createIesHost(path, identity);
      else {
        ordinaryHost ??= createIesHost(path);
        fixture = await ordinaryHost;
      }
      const { canvas, recorder, host } = fixture;
      document.body.append(canvas);
      const save = async (name: string, bytes: Uint8Array) => {
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192)
          binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        await commands.writeFile(
          `artifacts/ies-point-area/browser/${name}`,
          btoa(binary),
          'base64',
        );
      };
      try {
        const samples = await verifyLocalIes(host.renderer, kind, path, {
          recorder,
          combined,
          ...(combined
            ? {
                publication: {
                  assets: host.assets,
                  identity,
                },
              }
            : {}),
          async capture(name, tape, image) {
            const shot = await page.elementLocator(canvas).screenshot({ base64: true });
            await save(
              `${name}.png`,
              Uint8Array.from(atob(typeof shot === 'string' ? shot : shot.base64), (c) =>
                c.charCodeAt(0),
              ),
            );
            await save(`${name}.luminance-f32`, new Uint8Array(image.buffer));
            if (tape === undefined) return;
            await save(`${name}.rhitape`, tape.bytes);
            await verifyLocalIesReplay(name, tape, image, save);
          },
        });
        await save(
          `${path}-${kind}-${combined ? 'combined-' : ''}samples.json`,
          new TextEncoder().encode(JSON.stringify(samples, null, 2)),
        );
      } finally {
        canvas.remove();
        if (combined) await disposeIesHost(fixture);
      }
      console.info(
        '[ies-progress]',
        JSON.stringify({
          stage: 'case-complete',
          path,
          kind,
          combined,
          elapsedMs: Math.round(performance.now() - startedAt),
        }),
      );
    });
  }
}
