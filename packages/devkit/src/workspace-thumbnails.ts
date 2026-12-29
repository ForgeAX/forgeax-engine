import { resolve } from 'node:path';
import {
  type EngineWorkspaceAsset,
  type EngineWorkspaceRuntime,
  projectEngineWorkspaceAssets,
} from '@forgeax/engine-app/workspace';
import { previewThumbnailInput, THUMBNAIL_PREVIEW } from '@forgeax/engine-devkit/preview';
import { decodeCatalogWire } from '@forgeax/engine-pack';
import { DdcEntryStore, ddcOutputDigest, withDdcLock } from '@forgeax/engine-pack/ddc';
import { defineTool, toolJsonSchema } from '@forgeax/engine-tool-runtime';
import type { CatalogEntry } from '@forgeax/engine-types';
import { sha256 } from '@forgeax/engine-types';
import type { Browser, Page } from 'playwright';
import { resolveChromiumLaunchOptions } from './browser-capture.js';
import { launchChromiumBrowser } from './chromium-sandbox.js';
import { decodeArtifactDataUri, PNG_DATA_URI } from './tools/evidence-image.js';
import { rejectCommand } from './types.js';
import { runningWorkspaceTarget } from './workspace-preparation.js';

export function thumbnailKey(input: string, producer: string): string {
  return sha256(JSON.stringify([THUMBNAIL_PREVIEW, producer, input]));
}

function assertThumbnailPng(bytes: Buffer): void {
  if (
    bytes.length < 24 ||
    bytes.length > 1024 * 1024 ||
    !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    bytes.toString('ascii', 12, 16) !== 'IHDR' ||
    bytes.readUInt32BE(16) !== THUMBNAIL_PREVIEW.size ||
    bytes.readUInt32BE(20) !== THUMBNAIL_PREVIEW.size
  )
    throw new Error('Preview returned an invalid thumbnail PNG');
}

export function thumbnailPng(dataUrl: string): Uint8Array {
  if (!dataUrl.startsWith(PNG_DATA_URI)) throw new Error('Preview returned no PNG');
  const bytes = decodeArtifactDataUri(dataUrl);
  assertThumbnailPng(bytes);
  return bytes;
}

export function createThumbnailCache(root: string) {
  const store = new DdcEntryStore(root);
  return {
    async read(key: string): Promise<string | undefined> {
      const entry = await store.read(key);
      const image = entry?.artifacts['preview.png'];
      if (!image || image.mediaType !== 'image/png') return undefined;
      const bytes = Buffer.from(image.bytes);
      try {
        assertThumbnailPng(bytes);
        return PNG_DATA_URI + bytes.toString('base64');
      } catch {
        return undefined;
      }
    },
    async write(key: string, guid: string, producer: string, dataUrl: string): Promise<void> {
      const body = {
        guid,
        payload: THUMBNAIL_PREVIEW,
        refs: [],
        artifacts: { 'preview.png': { mediaType: 'image/png', bytes: thumbnailPng(dataUrl) } },
      };
      await withDdcLock(root, key, async () => {
        const existing = await store.readChecked(key);
        if (!existing.ok) await store.remove(key);
        if (existing.ok && existing.value) return;
        const published = await store.write({
          ...body,
          key,
          receipt: {
            guid,
            key,
            producer,
            inputFingerprint: key,
            outputDigest: ddcOutputDigest(body),
          },
        });
        if (published.result === 'conflict') throw new Error('Preview cache content conflict');
      });
    },
  };
}

export interface WorkspaceThumbnail {
  readonly guid: string;
  readonly state: 'queued' | 'cooking' | 'ready' | 'failed' | 'unsupported';
  readonly dataUrl?: string;
  readonly error?: { readonly code: string; readonly expected: string; readonly hint: string };
  readonly metrics?: {
    readonly cache: 'hit' | 'miss';
    readonly capture?: Omit<PreviewImageCapture, 'dataUrl'>;
  };
}
interface Job {
  readonly asset: EngineWorkspaceAsset;
  readonly input: string;
  readonly key: string;
  row: WorkspaceThumbnail;
  checked: boolean;
}
interface Inputs {
  readonly producer: string;
  readonly entries: readonly CatalogEntry[];
}

export async function readPreviewInputs(url: string, signal: AbortSignal): Promise<Inputs> {
  const response = await fetch(new URL('/__forgeax/preview-inputs', url), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok)
    throw new Error(
      `Preview input HTTP ${response.status}: ${(await response.text()).slice(0, 2048)}`,
    );
  const source = (await response.json()) as { producer?: unknown; catalog?: unknown };
  if (typeof source.producer !== 'string' || !source.producer)
    throw new Error('Preview producer identity missing');
  const decoded = decodeCatalogWire(source.catalog);
  if (!decoded.ok) throw decoded.error;
  return { producer: source.producer, entries: decoded.value };
}
function failure(cause: unknown): NonNullable<WorkspaceThumbnail['error']> {
  return {
    code: 'thumbnail-preview-failed',
    expected: 'A current Engine preview image',
    hint: (cause instanceof Error ? cause.message : JSON.stringify(cause) || String(cause)).slice(
      0,
      4096,
    ),
  };
}

/** The project owns a bounded asynchronous queue; View only reads its progressive results. */
export function createWorkspaceThumbnails(
  runtime: Pick<EngineWorkspaceRuntime, 'project'> & {
    readonly play?: EngineWorkspaceRuntime['play'];
  },
  changed: () => void,
  dependencies = { readInputs: readPreviewInputs, createBatch: createWorkspacePreviewBatch },
) {
  let project: EngineWorkspaceRuntime['project'];
  let jobs = new Map<string, Job>();
  let cache: ReturnType<typeof createThumbnailCache> | undefined;
  let batch: ReturnType<typeof createWorkspacePreviewBatch> | undefined;
  let controller = new AbortController();
  let revision = 0;
  let producer = '';
  let scannedUrl: string | undefined;
  let readerActive = false;
  let scanning = false;
  let draining = false;
  let closed = false;
  let error: WorkspaceThumbnail['error'];
  let notification: ReturnType<typeof setTimeout> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const notify = () => {
    if (closed || notification) return;
    notification = setTimeout(() => {
      notification = undefined;
      changed();
    }, 50);
  };
  const closeBatch = async () => {
    const old = batch;
    batch = undefined;
    if (idle) clearTimeout(idle);
    idle = undefined;
    await old?.close();
  };
  const nextDrainableJob = (signal: AbortSignal): { job: Job; url: string } | undefined => {
    if (closed || signal.aborted || runtime.play !== undefined || !cache) return undefined;
    const url = runningWorkspaceTarget(project)?.url;
    if (!url) return undefined;
    const job = [...jobs.values()].find((candidate) => candidate.row.state === 'queued');
    return job?.checked ? { job, url } : undefined;
  };
  const drain = async () => {
    if (draining || closed || runtime.play !== undefined) return;
    draining = true;
    const signal = controller.signal;
    try {
      for (;;) {
        const next = nextDrainableJob(signal);
        if (!next || !cache) break;
        const { job, url } = next;
        job.row = { guid: job.asset.guid, state: 'cooking' };
        notify();
        try {
          if (idle) clearTimeout(idle);
          idle = undefined;
          batch ??= dependencies.createBatch(url);
          const capture = await batch.capture(
            { guid: job.asset.guid, kind: job.asset.kind },
            job.input,
            signal,
          );
          if (signal.aborted || jobs.get(job.asset.guid) !== job) continue;
          await cache.write(job.key, job.asset.guid, producer, capture.dataUrl);
          if (signal.aborted || jobs.get(job.asset.guid) !== job) continue;
          const { dataUrl: _dataUrl, ...metrics } = capture;
          job.row = {
            guid: job.asset.guid,
            state: 'ready',
            metrics: { cache: 'miss', capture: metrics },
          };
        } catch (cause) {
          if (!signal.aborted && jobs.get(job.asset.guid) === job)
            job.row = { guid: job.asset.guid, state: 'failed', error: failure(cause) };
          await closeBatch();
        }
        notify();
      }
    } finally {
      draining = false;
      if (nextDrainableJob(controller.signal)) void drain();
      else if (!scanning && batch)
        idle = setTimeout(() => {
          void closeBatch();
        }, 30_000);
    }
  };
  const resetProjectState = (next: EngineWorkspaceRuntime['project']) => {
    controller.abort();
    controller = new AbortController();
    project = next;
    readerActive = false;
    scannedUrl = undefined;
    jobs.clear();
    cache = undefined;
    void closeBatch();
    if (next)
      cache = createThumbnailCache(resolve(next.project.root, '.forgeax/ddc/v2/thumbnails'));
  };
  const refresh = () => {
    if (closed) return;
    const next = runtime.project;
    if (next !== project) resetProjectState(next);
    const current = ++revision;
    const signal = controller.signal;
    const url = runningWorkspaceTarget(project)?.url;
    scannedUrl = url;
    error = undefined;
    scanning = false;
    if (!url || !cache) {
      notify();
      return;
    }
    scanning = true;
    const previous = jobs;
    jobs = new Map();
    notify();
    const currentCache = cache;
    void dependencies
      .readInputs(url, signal)
      .then(async (input) => {
        if (closed || signal.aborted || revision !== current) return;
        producer = input.producer;
        const catalog = new Map(input.entries.map((entry) => [entry.guid, entry]));
        jobs = new Map(
          projectEngineWorkspaceAssets(input.entries).map((asset) => {
            const content = asset.previewable
              ? previewThumbnailInput(catalog, asset.guid)
              : undefined;
            const key = content === undefined ? '' : thumbnailKey(content, input.producer);
            const retained = previous.get(asset.guid);
            return [
              asset.guid,
              retained?.key === key &&
              (retained.row.state === 'ready' || retained.row.state === 'unsupported')
                ? retained
                : ({
                    asset,
                    input: content ?? '',
                    key,
                    checked: content === undefined,
                    row: {
                      guid: asset.guid,
                      state: content === undefined ? 'unsupported' : 'queued',
                    },
                  } satisfies Job),
            ];
          }),
        );
        notify();
        const pending = [...jobs.values()].filter((job) => !job.checked);
        let index = 0;
        await Promise.all(
          Array.from({ length: Math.min(8, pending.length) }, async () => {
            for (;;) {
              const job = pending[index++];
              if (!job || signal.aborted || revision !== current) return;
              const hit = await currentCache.read(job.key);
              if (signal.aborted || revision !== current || jobs.get(job.asset.guid) !== job)
                continue;
              job.checked = true;
              if (hit)
                job.row = { guid: job.asset.guid, state: 'ready', metrics: { cache: 'hit' } };
              notify();
              void drain();
            }
          }),
        );
      })
      .catch((cause) => {
        if (!signal.aborted && revision === current) {
          error = failure(cause);
          notify();
        }
      })
      .finally(() => {
        if (revision === current) {
          scanning = false;
          void drain();
        }
      });
  };
  const refreshIfRequested = (): boolean => {
    if (closed) return false;
    const next = runtime.project;
    if (next !== project) {
      resetProjectState(next);
      notify();
      return false;
    }
    if (!readerActive) return false;
    refresh();
    return true;
  };
  const resumeDrain = (): void => {
    if (!closed && runtime.play === undefined) void drain();
  };
  const read = async (
    guids: readonly string[],
  ): Promise<{ thumbnails: readonly WorkspaceThumbnail[] }> => {
    const currentUrl = runningWorkspaceTarget(runtime.project)?.url;
    const projectChanged = runtime.project !== project;
    if (projectChanged || currentUrl !== scannedUrl) refresh();
    readerActive = runtime.project !== undefined;
    const active = project;
    const rows = await Promise.all(
      guids.map(async (guid): Promise<WorkspaceThumbnail> => {
        const job = jobs.get(guid);
        if (!job)
          return error
            ? { guid, state: 'failed', error }
            : { guid, state: scanning ? 'queued' : 'unsupported' };
        if (job.row.state !== 'ready') return job.row;
        const dataUrl = await cache?.read(job.key);
        if (project !== active || jobs.get(guid) !== job) return { guid, state: 'queued' };
        if (dataUrl) return { ...job.row, dataUrl };
        job.row = { guid, state: 'queued' };
        void drain();
        return job.row;
      }),
    );
    return { thumbnails: rows };
  };
  const schema = {
    type: 'object',
    required: ['projectId', 'guids'],
    properties: {
      projectId: { type: 'string', minLength: 1 },
      targetId: {
        type: 'string',
        minLength: 1,
        description: 'Published target identity for an explicitly addressed workspace request.',
      },
      guids: {
        type: 'array',
        minItems: 1,
        maxItems: 32,
        uniqueItems: true,
        items: { type: 'string', minLength: 1 },
      },
    },
  } as const;
  const outputSchema = {
    type: 'object',
    required: ['thumbnails'],
    properties: {
      thumbnails: {
        type: 'array',
        maxItems: 32,
        items: {
          type: 'object',
          required: ['guid', 'state'],
          properties: {
            guid: { type: 'string' },
            state: { enum: ['queued', 'cooking', 'ready', 'failed', 'unsupported'] },
            dataUrl: {
              type: 'string',
              description: 'A verified 128x128 transparent PNG, present when ready.',
            },
            error: {
              type: 'object',
              required: ['code', 'expected', 'hint'],
              properties: {
                code: { type: 'string' },
                expected: { type: 'string' },
                hint: { type: 'string' },
              },
            },
            metrics: {
              type: 'object',
              required: ['cache'],
              properties: {
                cache: { enum: ['hit', 'miss'] },
                capture: {
                  type: 'object',
                  properties: {
                    preparedMs: { type: 'number' },
                    totalMs: { type: 'number' },
                    submitted: { type: 'integer' },
                    ready: { type: 'integer' },
                  },
                },
              },
            },
          },
        },
      },
    },
  } as const;
  const tool = defineTool<unknown, unknown>(
    {
      id: 'engine.assets.thumbnails',
      path: ['engine', 'assets', 'thumbnails'],
      title: 'Asset thumbnails',
      summary: 'Read progressively cached Engine asset previews; generation runs asynchronously.',
      realm: 'host',
      argsSchema: toolJsonSchema(schema),
      resultSchema: toolJsonSchema(outputSchema),
      inputSchema: schema,
      outputSchema,
      evidence: [],
    },
    async (value) => {
      const args = value as { projectId: string; guids: string[] };
      if (!runtime.project || args.projectId !== runtime.project.project.id)
        return rejectCommand({
          code: 'engine-workspace-project-mismatch',
          expected: 'The current project',
          hint: 'Open the project first.',
        });
      return read(args.guids);
    },
  );
  return {
    refresh,
    refreshIfRequested,
    resumeDrain,
    read,
    tool,
    async close() {
      closed = true;
      revision++;
      controller.abort();
      if (notification) clearTimeout(notification);
      await closeBatch();
      jobs.clear();
    },
  };
}

export interface PreviewImageCapture {
  readonly dataUrl: string;
  readonly preparedMs: number;
  readonly totalMs: number;
  readonly submitted: number;
  readonly ready: number;
}
interface PreviewBatchPage {
  ready: boolean;
  error?: { code: string; expected: string; hint: string };
  capture(input: {
    asset: { guid: string; kind: string };
    input: string;
  }): Promise<PreviewImageCapture>;
  dispose(): Promise<void>;
}

/** Lazy browser carrier; one page retains GPU, pipelines and assets across image leases. */
export function createWorkspacePreviewBatch(url: string) {
  let browser: Browser | undefined;
  let page: Page | undefined;
  let closed = false;
  let opening: Promise<Page> | undefined;
  async function open(): Promise<Page> {
    browser = await launchChromiumBrowser(
      await resolveChromiumLaunchOptions({
        backend: process.env.FORGEAX_THUMBNAIL_BACKEND === 'software' ? 'software' : 'hardware',
        headless: true,
        useChannelEnv: true,
        includeEnv: false,
      }),
    );
    if (closed) {
      await browser.close();
      throw new Error('Preview batch retired');
    }
    page = await browser.newPage({
      viewport: { width: THUMBNAIL_PREVIEW.size, height: THUMBNAIL_PREVIEW.size },
    });
    page.setDefaultTimeout(45_000);
    await page.goto(new URL('/preview-batch.html', url).href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () =>
        (globalThis as typeof globalThis & { __forgeaxPreviewBatch?: PreviewBatchPage })
          .__forgeaxPreviewBatch?.ready,
    );
    const error = await page.evaluate(
      () =>
        (globalThis as typeof globalThis & { __forgeaxPreviewBatch: PreviewBatchPage })
          .__forgeaxPreviewBatch.error,
    );
    if (error) throw Object.assign(new Error(error.hint), error);
    return page;
  }
  const close = async (): Promise<void> => {
    closed = true;
    // Retiring the process also cancels stalled page evaluation and asset loading.
    await browser?.close();
  };
  return {
    async capture(
      asset: { guid: string; kind: string },
      input: string,
      signal: AbortSignal,
    ): Promise<PreviewImageCapture> {
      signal.throwIfAborted();
      if (closed) throw new Error('Preview batch retired');
      const retire = () => {
        void close();
      };
      const deadline = setTimeout(retire, 90_000);
      signal.addEventListener('abort', retire, { once: true });
      try {
        opening ??= open();
        const active = await opening;
        signal.throwIfAborted();
        const captured = await active.evaluate(
          async (request) => {
            try {
              return {
                ok: true as const,
                value: await (
                  globalThis as typeof globalThis & { __forgeaxPreviewBatch: PreviewBatchPage }
                ).__forgeaxPreviewBatch.capture(request),
              };
            } catch (cause) {
              return {
                ok: false as const,
                error:
                  JSON.stringify(cause, (_key, value) =>
                    value instanceof Error
                      ? { ...value, name: value.name, message: value.message }
                      : value,
                  ) || String(cause),
              };
            }
          },
          { asset, input },
        );
        signal.throwIfAborted();
        if (!captured.ok) throw new Error(captured.error);
        return captured.value;
      } finally {
        clearTimeout(deadline);
        signal.removeEventListener('abort', retire);
      }
    },
    close,
  };
}
