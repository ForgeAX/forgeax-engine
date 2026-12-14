import { type BrowserFrameCompleted, FORGEAX_FRAME_COMPLETED_EVENT } from '@forgeax/engine-app';
import { createApp } from '@forgeax/engine-app/browser';
import { createCatalogSource } from '@forgeax/engine-assets-runtime';
import physics3d from '@forgeax/engine-physics-rapier3d';
import { expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import {
  type StreamingProbeStatus as Status,
  worldStreamingFixturePlugins,
} from './world-streaming.fixture';

declare module 'vitest/browser' {
  interface BrowserCommands {
    openWorldStreamingFixture(): Promise<{
      origin: string;
      catalog: string;
      world: string;
      cellIds: Record<'detail-0' | 'detail-1' | 'proxy' | 'far', string>;
      cellOrigins: number[][];
      scope: { scopeId: string; generation: number };
    }>;
    holdWorldStreamingDownloads(origin: string): Promise<void>;
    heldWorldStreamingDownloads(origin: string): Promise<number>;
    releaseWorldStreamingDownloads(origin: string): Promise<number>;
    closeWorldStreamingFixture(origin: string): Promise<void>;
  }
}

// Holds two cells of the fixture and not three; the test checks that against the weights in the
// cooked manifest.
const CONTENT_BYTE_BUDGET = 42_000;

async function picture(canvas: HTMLCanvasElement) {
  const screenshot = await page.elementLocator(canvas).screenshot({ base64: true });
  const bytes = Uint8Array.from(
    atob(typeof screenshot === 'string' ? screenshot : screenshot.base64),
    (value) => value.charCodeAt(0),
  );
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const context = new OffscreenCanvas(128, 128).getContext('2d');
  if (context === null) throw Error('Missing pixel decoder');
  context.drawImage(bitmap, 0, 0, 128, 128);
  bitmap.close();
  return context.getImageData(0, 0, 128, 128).data;
}

function changedPixels(before: Uint8ClampedArray, after: Uint8ClampedArray) {
  let changed = 0;
  for (let i = 0; i < before.length; i += 4) {
    const distance =
      Math.abs((before[i] ?? 0) - (after[i] ?? 0)) +
      Math.abs((before[i + 1] ?? 0) - (after[i + 1] ?? 0)) +
      Math.abs((before[i + 2] ?? 0) - (after[i + 2] ?? 0));
    if (distance > 24) changed++;
  }
  return changed;
}

it.each(['local', 'Engine Worker', 'split Worker'] as const)(
  'streams a cooked world around a moving anchor with %s execution',
  async (tier) => {
    const fixture = await commands.openWorldStreamingFixture();
    const input = {
      world: fixture.world,
      cellIds: fixture.cellIds,
      cellOrigins: fixture.cellOrigins,
      contentByteBudget: CONTENT_BYTE_BUDGET,
      // So that an unloaded cell gives back the device memory of assets nothing else uses.
      releaseCache: true,
    };
    const channel = new MessageChannel();
    let nextId = 0;
    let completed = 0;
    let dispose: (() => Promise<void>) | undefined;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 128;
    canvas.style.width = canvas.style.height = '128px';
    canvas.setAttribute('data-forgeax-render-width-limit', '128');
    canvas.setAttribute('data-forgeax-render-height-limit', '128');
    canvas.addEventListener(FORGEAX_FRAME_COMPLETED_EVENT, (event) => {
      if ((event as CustomEvent<BrowserFrameCompleted>).detail.presentation === 'ready') completed++;
    });
    document.body.append(canvas);
    channel.port1.start();
    const request = (kind: string, x?: number): Promise<Status> => {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          channel.port1.removeEventListener('message', receive);
          reject(Error(`Streaming probe timed out waiting for ${kind}`));
        }, 30_000);
        const receive = ({ data }: MessageEvent<Status & { id: number }>) => {
          if (data.id !== id) return;
          clearTimeout(timer);
          channel.port1.removeEventListener('message', receive);
          if (data.error !== undefined) reject(Error(`${kind}: ${data.error}`));
          else resolve(data);
        };
        channel.port1.addEventListener('message', receive);
        channel.port1.postMessage({ id, kind, x });
      });
    };
    try {
      const bundler = { shaderManifestUrl: new URL('/shaders/manifest.json', location.href).href };
      const assetCatalog = { url: fixture.catalog, expectedScope: fixture.scope };
      const app =
        tier === 'local'
          ? (
              await createApp(
                canvas,
                {
                  plugins: [physics3d, ...worldStreamingFixturePlugins(input, channel.port2)],
                  assetCatalog: createCatalogSource(assetCatalog),
                },
                bundler,
              )
            ).unwrap()
          : (
              await createApp(
                canvas,
                {
                  execution: {
                    workers: { engine: true, render: tier === 'split Worker', kernels: false },
                    bootstrap: new URL('./world-streaming-bootstrap.ts', import.meta.url),
                    bootstrapPort: channel.port2,
                    bootstrapData: input,
                    assetCatalog,
                    startupTimeoutMs: 90_000,
                  },
                },
                bundler,
              )
            ).unwrap();
      dispose = async () => {
        try {
          (await app.dispose()).unwrap();
        } finally {
          app.canvas?.remove();
        }
      };
      const errors: unknown[] = [];
      const removeErrors = app.onError((cause) => errors.push(cause));
      try {
        app.start().unwrap();
        await expect.poll(() => completed, { timeout: 45_000 }).toBeGreaterThanOrEqual(60);
        let last: Status | undefined;
        const settle = async (expected: Record<string, string | undefined>) => {
          await expect
            .poll(
              async () => {
                last = await request('inspect');
                return Object.fromEntries(
                  Object.keys(expected).map((id) => {
                    const cell = last?.cells[id];
                    return [id, cell?.current === true && !cell.busy ? cell.phase : undefined];
                  }),
                );
              },
              { timeout: 60_000, interval: 50 },
            )
            .toEqual(expected);
          const status = last as Status;
          for (const cell of Object.values(status.cells)) expect(cell.failure).toBeUndefined();
          return status;
        };

        // Device memory the kernel accounts to its own resources, read where the renderer runs.
        const deviceBytes = async (): Promise<number> => {
          if ('renderer' in app && app.renderer !== undefined) {
            const bytes = app.renderer.inspect().deviceMemory?.kernelBytes;
            if (bytes === undefined) throw Error('Missing device memory in the inspection');
            return bytes;
          }
          const identity = app.execution.report().world.identity;
          if (!identity || app.remoteEval === undefined) throw Error('Missing eval owner');
          const result = (await app.remoteEval(
            'return await execution.inspectRenderer({ fields: ["deviceMemory"] });',
            identity,
          )) as { value?: { deviceMemory?: { kernelBytes?: number } } };
          const bytes = result.value?.deviceMemory?.kernelBytes;
          if (bytes === undefined) throw Error('Missing device memory in the inspection');
          return bytes;
        };
        const memory: Record<string, number> = {};

        // The plugin fetched the cooked manifest by its GUID. No anchor: nothing else is requested
        // and frames keep completing.
        await expect
          .poll(async () => (await request('inspect')).streaming, { timeout: 30_000 })
          .toMatchObject({ cells: 4 });
        memory.idle = await deviceBytes();
        const idle = await request('inspect');
        expect(idle.streaming.manifest).toBeUndefined();
        expect(idle.streaming).toMatchObject({ cells: 4, live: 0, active: 0, prepared: 0 });
        expect(idle.hits).toEqual({ 'detail-0': false, 'detail-1': false, proxy: false, far: false });
        const baseline = await picture(canvas);

        // Far from the detail cells: only their proxy becomes active.
        await request('anchor', -100);
        let status = await settle({ proxy: 'active' });
        expect(status.cells['detail-0']?.requested).toBe('unloaded');
        expect(status.hits).toMatchObject({ proxy: true, 'detail-0': false, 'detail-1': false });
        expect(status.bodies).toBe(0);
        await expect
          .poll(async () => changedPixels(baseline, await picture(canvas)))
          .toBeGreaterThan(24);
        const proxyPicture = await picture(canvas);
        await request('cover');

        // Jump into detail range while downloads are held: the proxy stays until both are ready.
        await commands.holdWorldStreamingDownloads(fixture.origin);
        const framesBefore = completed;
        const updatesBefore = (await request('anchor', 0)).updates;
        await expect
          .poll(() => commands.heldWorldStreamingDownloads(fixture.origin), { timeout: 30_000 })
          .toBeGreaterThan(0);
        await expect.poll(() => completed, { timeout: 30_000 }).toBeGreaterThanOrEqual(framesBefore + 10);
        status = await request('inspect');
        expect(status.updates).toBeGreaterThan(updatesBefore);
        expect(status.cells.proxy).toMatchObject({ phase: 'active', current: true });
        expect(status.cells['detail-0']?.phase).not.toBe('active');
        expect(status.cells['detail-1']?.phase).not.toBe('active');
        expect(status.hits.proxy).toBe(true);
        expect(status.streaming.exchanges + status.streaming.exchangeRefusals).toBe(0);
        expect(changedPixels(proxyPicture, await picture(canvas))).toBeLessThan(16);
        await commands.releaseWorldStreamingDownloads(fixture.origin);

        status = await settle({ 'detail-0': 'active', 'detail-1': 'active' });
        expect(status.cells.proxy?.phase).not.toBe('active');
        expect(status.streaming.exchangeFailure).toBeUndefined();
        expect(status.streaming.exchanges).toBe(1);
        expect(status.streaming.exchangeRefusals).toBe(0);
        expect(status.hits).toMatchObject({ 'detail-0': true, 'detail-1': true, proxy: false });
        expect(status.holes).toBe(0);
        expect(status.overlaps).toBe(0);
        // The crate is placed once its cell is active, and stands on that cell's collision.
        await expect
          .poll(async () => {
            const now = await request('inspect');
            return { objects: now.cells['detail-0']?.objects, bodies: now.bodies };
          })
          .toEqual({ objects: true, bodies: 1 });
        status = await request('inspect');
        expect(status.streaming.objects).toEqual({ live: 1, waiting: 0, destroyed: 0 });
        expect(status.ready).toMatchObject({ 'detail-0': true, 'detail-1': true });
        await expect
          .poll(async () => changedPixels(proxyPicture, await picture(canvas)))
          .toBeGreaterThan(24);

        // Hysteresis: 21 m and 24 m are outside the 20 m active radius, inside its 5 m margin.
        await request('anchor', -22);
        const heldUpdates = (await request('inspect')).updates;
        await expect
          .poll(async () => (await request('inspect')).updates, { timeout: 30_000 })
          .toBeGreaterThanOrEqual(heldUpdates + 10);
        status = await request('inspect');
        expect(status.cells['detail-0']).toMatchObject({ phase: 'active', goal: 'active' });
        expect(status.streaming.exchanges).toBe(1);

        // Both detail cells are shown and fill the budget; the proxy they replaced was only kept
        // prepared, does not fit beside them and is unloaded.
        const weights = [
          status.cells['detail-0']?.contentBytes ?? 0,
          status.cells['detail-1']?.contentBytes ?? 0,
          status.cells.proxy?.contentBytes ?? 0,
        ] as const;
        expect(Math.min(...weights)).toBeGreaterThan(0);
        expect(
          CONTENT_BYTE_BUDGET >= weights[0] + weights[1] &&
            CONTENT_BYTE_BUDGET >= weights[2] + weights[0] &&
            CONTENT_BYTE_BUDGET < weights[0] + weights[1] + weights[2],
          `budget ${CONTENT_BYTE_BUDGET} against manifest weights ${weights.join(' + ')}`,
        ).toBe(true);
        await expect
          .poll(async () => (await request('inspect')).cells.proxy, { timeout: 60_000 })
          .toMatchObject({ requested: 'unloaded', busy: false, evicted: true });
        status = await request('inspect');
        expect(status.streaming.budget).toEqual({
          limit: CONTENT_BYTE_BUDGET,
          contentBytes: weights[0] + weights[1],
          overBudget: false,
        });
        expect(status.streaming.evictions).toBe(1);
        expect(status.holes).toBe(0);
        memory.bothDetail = await deviceBytes();

        // Inside the prepared radius only: the proxy is loaded again and takes over at one
        // boundary, then the budget keeps the nearer detail cell prepared and unloads the other.
        await request('anchor', -30);
        status = await settle({ proxy: 'active', 'detail-0': 'prepared' });
        // The crate left with its cell's visibility, before the proxy took over, and is kept as a
        // record until that cell is active again.
        expect(status.bodies).toBe(0);
        expect(status.cells['detail-0']?.objects).toBeUndefined();
        expect(status.streaming.objects).toEqual({ live: 0, waiting: 1, destroyed: 0 });
        expect(status.ready['detail-0']).toBe(false);
        await expect
          .poll(async () => (await request('inspect')).cells['detail-1']?.requested, {
            timeout: 60_000,
          })
          .toBe('unloaded');
        status = await request('inspect');
        expect(status.cells['detail-1']).toMatchObject({ evicted: true, goal: 'unloaded' });
        expect(status.cells['detail-1']?.failure).toBeUndefined();
        expect(status.cells['detail-0']).toMatchObject({ evicted: false, phase: 'prepared' });
        expect(status.streaming).toMatchObject({ evictions: 2, failed: 0, exchanges: 2 });
        expect(status.streaming.budget).toMatchObject({
          contentBytes: weights[2] + weights[0],
          overBudget: false,
        });
        expect(status.holes).toBe(0);
        expect(status.overlaps).toBe(0);
        const settledUpdates = status.updates;
        await expect
          .poll(async () => (await request('inspect')).updates, { timeout: 30_000 })
          .toBeGreaterThanOrEqual(settledUpdates + 10);
        status = await request('inspect');
        // A cell that does not fit is not loaded again.
        expect(status.cells['detail-1']).toMatchObject({ requested: 'unloaded', busy: false });
        expect(status.streaming.evictions).toBe(2);
        memory.afterEviction = await deviceBytes();

        // Leaving detail range: the remaining detail cell unloads.
        await request('anchor', -100);
        status = await settle({ proxy: 'active' });
        await expect
          .poll(async () => (await request('inspect')).cells['detail-0']?.requested, {
            timeout: 60_000,
          })
          .toBe('unloaded');
        // Each cell has assets of its own. With one detail cell evicted the proxy and the other
        // detail cell were loaded; unloading that one gives its device memory back.
        await expect
          .poll(deviceBytes, { timeout: 30_000, message: JSON.stringify(memory) })
          .toBeLessThan(memory.afterEviction ?? 0);
        memory.afterSecondUnload = await deviceBytes();
        status = await request('inspect');
        expect(status.streaming.exchanges).toBe(2);
        expect(status.streaming.exchangeRefusals).toBe(0);
        expect(status.holes).toBe(0);
        expect(status.overlaps).toBe(0);
        await expect
          .poll(async () => (await request('inspect')).hits, { timeout: 30_000 })
          .toMatchObject({ proxy: true, 'detail-0': false, 'detail-1': false });
        await expect
          .poll(async () => changedPixels(proxyPicture, await picture(canvas)))
          .toBeLessThan(16);
        await request('uncover');

        // A distant region: its own cell becomes active and the proxy is kept prepared.
        await request('anchor', 200);
        status = await settle({ far: 'active', proxy: 'prepared' });
        expect(status.hits).toMatchObject({ far: true, proxy: false });
        await expect
          .poll(async () => changedPixels(baseline, await picture(canvas)))
          .toBeLessThan(16);

        // Without an anchor every cell retires.
        await request('release-anchor');
        await expect
          .poll(async () => (await request('inspect')).streaming.live, { timeout: 60_000 })
          .toBe(0);
        status = await request('inspect');
        expect(status.hits).toEqual({ 'detail-0': false, 'detail-1': false, proxy: false, far: false });
        expect(status.streaming.failed).toBe(0);
        // The cells' assets took device memory, and with every cell gone it is given back.
        expect(memory.bothDetail).toBeGreaterThan(memory.idle ?? 0);
        await expect
          .poll(deviceBytes, { timeout: 30_000, message: JSON.stringify(memory) })
          .toBe(memory.idle);
        expect(errors).toEqual([]);
      } finally {
        removeErrors();
      }
    } finally {
      await dispose?.();
      channel.port1.close();
      channel.port2.close();
      canvas.remove();
      await commands.closeWorldStreamingFixture(fixture.origin);
    }
  },
  240_000,
);

it('asks again after the render Worker refuses an exchange as obsolete', async () => {
    const fixture = await commands.openWorldStreamingFixture();
    const input = {
      world: fixture.world,
      cellIds: fixture.cellIds,
      cellOrigins: fixture.cellOrigins,
      // Room for every cell: this test is about the exchange alone.
      contentByteBudget: 1 << 30,
    };
    const channel = new MessageChannel();
    let nextId = 0;
    let completed = 0;
    let dispose: (() => Promise<void>) | undefined;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 128;
    canvas.style.width = canvas.style.height = '128px';
    canvas.setAttribute('data-forgeax-render-width-limit', '128');
    canvas.setAttribute('data-forgeax-render-height-limit', '128');
    canvas.addEventListener(FORGEAX_FRAME_COMPLETED_EVENT, (event) => {
      if ((event as CustomEvent<BrowserFrameCompleted>).detail.presentation === 'ready') completed++;
    });
    document.body.append(canvas);
    channel.port1.start();
    const request = (kind: string, x?: number): Promise<Status> => {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          channel.port1.removeEventListener('message', receive);
          reject(Error(`Streaming probe timed out waiting for ${kind}`));
        }, 30_000);
        const receive = ({ data }: MessageEvent<Status & { id: number }>) => {
          if (data.id !== id) return;
          clearTimeout(timer);
          channel.port1.removeEventListener('message', receive);
          if (data.error !== undefined) reject(Error(`${kind}: ${data.error}`));
          else resolve(data);
        };
        channel.port1.addEventListener('message', receive);
        channel.port1.postMessage({ id, kind, x });
      });
    };
    try {
      const bundler = { shaderManifestUrl: new URL('/shaders/manifest.json', location.href).href };
      const assetCatalog = { url: fixture.catalog, expectedScope: fixture.scope };
      const app =
        false
          ? (
              await createApp(
                canvas,
                {
                  plugins: [physics3d, ...worldStreamingFixturePlugins(input, channel.port2)],
                  assetCatalog: createCatalogSource(assetCatalog),
                },
                bundler,
              )
            ).unwrap()
          : (
              await createApp(
                canvas,
                {
                  execution: {
                    workers: { engine: true, render: true, kernels: false },
                    bootstrap: new URL('./world-streaming-bootstrap.ts', import.meta.url),
                    bootstrapPort: channel.port2,
                    bootstrapData: input,
                    assetCatalog,
                    startupTimeoutMs: 90_000,
                  },
                },
                bundler,
              )
            ).unwrap();
      dispose = async () => {
        try {
          (await app.dispose()).unwrap();
        } finally {
          app.canvas?.remove();
        }
      };
      const errors: unknown[] = [];
      const removeErrors = app.onError((cause) => errors.push(cause));
      try {
        app.start().unwrap();
        await expect.poll(() => completed, { timeout: 45_000 }).toBeGreaterThanOrEqual(60);
        let last: Status | undefined;
        const settle = async (expected: Record<string, string | undefined>) => {
          await expect
            .poll(
              async () => {
                last = await request('inspect');
                return Object.fromEntries(
                  Object.keys(expected).map((id) => {
                    const cell = last?.cells[id];
                    return [id, cell?.current === true && !cell.busy ? cell.phase : undefined];
                  }),
                );
              },
              { timeout: 60_000, interval: 50 },
            )
            .toEqual(expected);
          const status = last as Status;
          for (const cell of Object.values(status.cells)) expect(cell.failure).toBeUndefined();
          return status;
        };

        // Inside the prepared radius only: the proxy is shown and a detail cell is prepared, both
        // for the single view.
        await request('anchor', -30);
        await settle({ proxy: 'active', 'detail-0': 'prepared' });
        await request('cover');
        // A second camera view opens, then the anchor enters detail range. The render Worker
        // refuses to show a Level prepared for one view under two, and the exchange with it.
        await request('second-view', 1);
        await request('anchor', 0);
        const status = await settle({
          'detail-0': 'active',
          'detail-1': 'active',
          proxy: 'prepared',
        });
        expect(status.streaming.evictions).toBe(0);
        // The refused boundary restored the proxy, the detail cells were prepared again for the
        // new views, and the same exchange then replaced the proxy at one boundary.
        expect(status.streaming.exchangeRefusals).toBeGreaterThanOrEqual(1);
        expect(status.streaming.exchanges).toBe(1);
        expect(status.streaming.exchangeFailure).toBeUndefined();
        expect(status.streaming.failed).toBe(0);
        expect(status.holes).toBe(0);
        expect(status.overlaps).toBe(0);
        expect(status.hits).toMatchObject({ 'detail-0': true, 'detail-1': true, proxy: false });
        expect(errors).toEqual([]);
      } finally {
        removeErrors();
      }
    } finally {
      await dispose?.();
      channel.port1.close();
      channel.port2.close();
      canvas.remove();
      await commands.closeWorldStreamingFixture(fixture.origin);
    }
  }, 240_000);
