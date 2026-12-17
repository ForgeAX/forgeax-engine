import { randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  createEngineWorkspaceRuntime,
  type EngineWorkspaceAsset,
  type EngineWorkspaceProjectLifecycle,
} from '@forgeax/engine-app/workspace';
import type { ArtifactRef, JsonValue, ToolTerminal } from '@forgeax/engine-tool-runtime';
import { createBrowserCapture } from '../browser-capture.js';
import { completeCommand, failToolRun, rejectCommand } from '../types.js';
import { createDevKitWorkspaceProvider } from '../workspace-provider.js';
import {
  decodeArtifactDataUri,
  PNG_DATA_URI,
  projectArtifactUri,
  publishPng,
  toolRunDirectory,
} from './evidence-image.js';

const DEFAULT_SIZE = 1024;
type ScenePreviewBackend = 'auto' | 'hardware' | 'software';

interface ScenePreviewArgs {
  readonly guid: string;
  readonly width: number;
  readonly height: number;
  readonly backend: ScenePreviewBackend;
  readonly headless?: boolean;
  readonly output?: string;
}

interface WorkspaceCapture {
  readonly targetId: string;
  readonly frameId: number;
  readonly width: number;
  readonly height: number;
  readonly png: string;
  readonly errors?: readonly Readonly<Record<string, string>>[];
}

const failure = (
  code: string,
  expected: string,
  hint: string,
  detail: Record<string, unknown> = {},
  artifacts: readonly ArtifactRef[] = [],
): ToolTerminal<never> =>
  failToolRun(
    {
      code: 'tool-domain-failed',
      expected,
      hint,
      detail: { code, payload: detail as unknown as JsonValue },
    },
    artifacts,
  );

const invalidArg = (expected: string, hint: string, detail?: Record<string, unknown>) =>
  rejectCommand(failure('tool-invalid-args', expected, hint, detail));

const positiveExtent = (value: unknown, fallback: number): number | undefined =>
  value === undefined
    ? fallback
    : typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
      ? value
      : undefined;

function parseArgs(
  value: unknown,
):
  | { readonly ok: true; readonly value: ScenePreviewArgs }
  | { readonly ok: false; readonly error: ToolTerminal<never> } {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return invalidArg(
      'scene preview arguments to be an object with a GUID',
      'Pass { kind: "scene", guid } and retry.',
    );
  const c = value as Record<string, unknown>;
  if (typeof c.guid !== 'string' || c.guid.trim() === '')
    return invalidArg(
      'scene preview arguments to include a non-empty guid',
      'Pass the published SceneAsset GUID from `asset list`.',
    );
  const width = positiveExtent(c.width, DEFAULT_SIZE);
  const height = positiveExtent(c.height, DEFAULT_SIZE);
  if (width === undefined || height === undefined)
    return invalidArg(
      'width and height to be positive safe integers',
      'Pass positive integer viewport dimensions.',
      { width: c.width ?? null, height: c.height ?? null },
    );
  const backend = c.backend;
  if (backend !== undefined && !['auto', 'hardware', 'software'].includes(String(backend)))
    return invalidArg(
      'backend to be auto, hardware, or software',
      'Use backend: auto for hardware-first fallback.',
      { backend },
    );
  if (c.headless !== undefined && typeof c.headless !== 'boolean')
    return invalidArg('headless to be boolean', 'Pass headless: true or false.', {
      headless: c.headless,
    });
  if (c.output !== undefined && typeof c.output !== 'string')
    return invalidArg('output to be a project-relative path', 'Pass a relative PNG output path.', {
      output: c.output,
    });
  return completeCommand({
    guid: c.guid,
    width,
    height,
    backend: (backend as ScenePreviewBackend | undefined) ?? 'auto',
    ...(c.headless === undefined ? {} : { headless: c.headless }),
    ...(c.output === undefined ? {} : { output: c.output }),
  });
}

function jsonCopy(value: unknown): unknown {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError('workspace result is not JSON serializable');
  return JSON.parse(encoded) as unknown;
}

const sceneAsset = (assets: readonly EngineWorkspaceAsset[], guid: string) =>
  assets.find((a) => a.kind === 'scene' && a.guid.toLowerCase() === guid.toLowerCase());

const projectDocumentUrl = (status: EngineWorkspaceProjectLifecycle): string | undefined =>
  status.phase === 'starting' || status.phase === 'running' ? status.document.url : undefined;

export async function runScenePreviewTool(
  args: unknown,
  projectRoot: string,
): Promise<ToolTerminal<unknown>> {
  const parsed = parseArgs(args);
  if (!parsed.ok) return parsed.error;
  const input = parsed.value;
  const runId = `scene.preview:${randomUUID()}`;
  const outputRoot = toolRunDirectory(projectRoot, runId);
  const output = resolve(
    projectRoot,
    input.output ?? `${projectArtifactUri(projectRoot, outputRoot)}/engine-canvas.png`,
  );
  const provider = createDevKitWorkspaceProvider({
    width: input.width,
    height: input.height,
    headed: input.headless === false,
    readyTimeoutMs: 120_000,
  });
  const runtime = createEngineWorkspaceRuntime(provider);
  const browser = createBrowserCapture(projectRoot);
  let browserSession: Awaited<ReturnType<typeof browser.open>> | undefined;
  let preview: Awaited<ReturnType<typeof runtime.openPreview>> | undefined;
  let engineArtifact: ArtifactRef | undefined;
  let compositorArtifact: ArtifactRef | undefined;
  let captureErrors: WorkspaceCapture['errors'] | undefined;
  let reportUri: string | undefined;
  try {
    const opened = await runtime.openProject({ root: projectRoot });
    const serverUrl = projectDocumentUrl(opened.status);
    if (!serverUrl)
      return failure(
        'scene-preview-target-url-missing',
        'the workspace provider to publish a browser target URL',
        'Reopen the project through the Engine workspace provider.',
      );
    browserSession = await browser.open({
      serverUrl,
      target: { kind: 'project' },
      backend: input.backend,
      headless: input.headless ?? true,
      width: input.width,
      height: input.height,
      runId,
      outputDir: projectArtifactUri(projectRoot, outputRoot),
    });
    const assets = await runtime.listAssets({ project: opened.project, handle: opened.handle });
    const asset = sceneAsset(assets, input.guid);
    if (asset === undefined)
      return failure(
        'scene-preview-asset-not-found',
        'the requested GUID to resolve to a published SceneAsset',
        'Run `asset list --type scene` and retry with a current GUID.',
        { guid: input.guid },
      );
    preview = await runtime.openPreview({
      project: opened.project,
      projectHandle: opened.handle,
      asset,
      width: input.width,
      height: input.height,
    });
    const camera = jsonCopy(await preview.getCamera({ targetId: preview.target.targetId }));
    if (preview.capture === undefined)
      return failure(
        'scene-preview-capture-unavailable',
        'the SceneAsset workspace preview to expose Engine canvas capture',
        'Use a workspace target with capture support and retry.',
        { guid: asset.guid },
      );
    const capture = (await preview.capture({
      targetId: preview.target.targetId,
      width: input.width,
      height: input.height,
    })) as WorkspaceCapture;
    if (!capture.png.startsWith(PNG_DATA_URI))
      throw new TypeError('workspace capture did not return a base64 PNG data URI');
    await mkdir(resolve(output, '..'), { recursive: true });
    engineArtifact = await publishPng(projectRoot, output, decodeArtifactDataUri(capture.png));
    const compositorPath = resolve(outputRoot, 'compositor.png');
    captureErrors = capture.errors;
    const compositor = await browserSession.capture(undefined, {
      purpose: 'validate',
      output: projectArtifactUri(projectRoot, compositorPath),
    });
    const report = browserSession.report();
    reportUri = projectArtifactUri(projectRoot, report.report);
    compositorArtifact = {
      kind: 'png',
      digest: compositor.digest,
      uri: projectArtifactUri(projectRoot, compositorPath),
      mediaType: 'image/png',
      sizeBytes: (await stat(compositorPath)).size,
    };
    if (capture.errors?.length)
      return failure(
        'scene-preview-render-errors',
        'the SceneAsset workspace preview to complete without Engine renderer errors',
        'Inspect capture.errors and the retained PNG/report artifacts before retrying.',
        {
          guid: asset.guid,
          errors: jsonCopy(capture.errors) as JsonValue,
          engineCapture: engineArtifact.uri,
          compositorCapture: compositorArtifact.uri,
          report: reportUri,
        },
        [engineArtifact, compositorArtifact],
      );
    return {
      outcome: 'succeeded',
      result: {
        kind: 'scene',
        guid: asset.guid,
        asset,
        target: preview.target,
        camera,
        capture: {
          frameId: capture.frameId,
          width: capture.width,
          height: capture.height,
          digest: engineArtifact.digest,
          uri: engineArtifact.uri,
          ...(capture.errors === undefined ? {} : { errors: capture.errors }),
          compositor: {
            digest: compositor.digest,
            uri: compositorArtifact.uri,
            width: compositor.pixels.width,
            height: compositor.pixels.height,
          },
        },
        backend: {
          requested: report.backendRequested,
          observed: report.backend,
          ...(report.fallbackReason === undefined ? {} : { fallbackReason: report.fallbackReason }),
          report: reportUri,
        },
      },
      artifacts: [engineArtifact, compositorArtifact],
    };
  } catch (cause) {
    if (reportUri === undefined && browserSession !== undefined) {
      try {
        reportUri = projectArtifactUri(projectRoot, browserSession.report().report);
      } catch {
        // Browser may fail before its diagnostic report is available.
      }
    }
    return failure(
      'scene-preview-failed',
      'the SceneAsset workspace preview and capture to complete',
      cause instanceof Error ? cause.message : String(cause),
      {
        guid: input.guid,
        ...(captureErrors?.length ? { errors: jsonCopy(captureErrors) } : {}),
        ...(engineArtifact ? { engineCapture: engineArtifact.uri } : {}),
        ...(compositorArtifact ? { compositorCapture: compositorArtifact.uri } : {}),
        ...(reportUri ? { report: reportUri } : {}),
      },
      [engineArtifact, compositorArtifact].filter((v): v is ArtifactRef => v !== undefined),
    );
  } finally {
    if (preview !== undefined) await runtime.closePreview(preview).catch(() => {});
    await runtime.dispose().catch(() => {});
    await browserSession?.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}
