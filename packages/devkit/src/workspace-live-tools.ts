import {
  defineTool,
  type JsonValue,
  type ToolContribution,
  type ToolJsonSchema,
  toolJsonSchema,
} from '@forgeax/engine-tool-runtime';
import { animationPlayback, animationPlaybackSchema } from './animation-playback.js';
import { executionWorkers, executionWorkersSchema } from './execution-workers.js';
import { liveDevControl, liveDevStatus, startLiveDev } from './live-dev.js';
import { safeJsonValue } from './safe-json.js';

/** Both dev and run select the same execution controls. Page and capture defaults belong to each owner. */
export function liveExecutionOptions(
  args: Readonly<Record<string, unknown>>,
): Pick<NonNullable<Parameters<typeof startLiveDev>[1]>, 'backend' | 'workers' | 'animation'> {
  const { backend } = args;
  return {
    ...(backend === 'hardware' || backend === 'software' || backend === 'auto' ? { backend } : {}),
    ...(args.workers === undefined ? {} : { workers: executionWorkers(args.workers) }),
    ...(args.animation === undefined ? {} : { animation: animationPlayback(args.animation) }),
  };
}

/** Thin operation adapters over the existing live owner and its discovery file. */
export function createWorkspaceLiveTools(defaultRoot?: string): readonly ToolContribution[] {
  const descriptor = (operation: string) => {
    const baseProperties: Record<string, ToolJsonSchema> = {
      root: { type: 'string', minLength: 1 },
      timeoutMs: { type: 'integer', ...(operation === 'verify' ? { minimum: 1 } : {}) },
    };
    const extraByOperation: Record<string, Record<string, ToolJsonSchema>> = {
      start: {
        headless: { type: 'boolean' },
        backend: { enum: ['hardware', 'software', 'auto'] },
        workers: executionWorkersSchema as ToolJsonSchema,
        animation: animationPlaybackSchema as ToolJsonSchema,
        readyTimeoutMs: { type: 'integer', minimum: 0 },
        requireUi: { type: 'boolean' },
      },
      status: {},
      observe: {
        runId: { type: 'string', minLength: 1 },
        revision: { type: 'string', minLength: 1 },
        readyTimeoutMs: { type: 'integer', minimum: 0 },
      },
      reload: {
        runId: { type: 'string', minLength: 1 },
        revision: { type: 'string', minLength: 1 },
        readyTimeoutMs: { type: 'integer', minimum: 0 },
        force: { type: 'boolean' },
        rebuild: { type: 'boolean' },
      },
      stop: {
        runId: { type: 'string', minLength: 1 },
        revision: { type: 'string', minLength: 1 },
        readyTimeoutMs: { type: 'integer', minimum: 0 },
      },
      capture: {
        runId: { type: 'string', minLength: 1 },
        revision: { type: 'string', minLength: 1 },
        readyTimeoutMs: { type: 'integer', minimum: 0 },
        output: { type: 'string', minLength: 1 },
        checkpoint: { type: 'string' },
        hideUi: { type: 'boolean' },
        view: { enum: ['final', 'luminance'] },
        waitMs: { type: 'integer', minimum: 0 },
        width: { type: 'integer', minimum: 1 },
        height: { type: 'integer', minimum: 1 },
        deterministic: { type: 'boolean' },
        requireUi: { type: 'boolean' },
      },
      verify: {
        revision: { type: 'string', minLength: 1 },
        readyTimeoutMs: { type: 'integer', minimum: 0 },
        runId: { type: 'string', minLength: 1 },
        checkpoint: { type: 'string' },
        output: { type: 'string', minLength: 1 },
        hideUi: { type: 'boolean' },
        view: { enum: ['final', 'luminance'] },
      },
      eval: {
        runId: { type: 'string', minLength: 1 },
        revision: { type: 'string', minLength: 1 },
        readyTimeoutMs: { type: 'integer', minimum: 0 },
        worldIdentity: { type: 'string', minLength: 1 },
        code: { type: 'string' },
        lease: { type: 'boolean' },
        entity: { type: 'number' },
      },
    };
    const required = [
      ...(defaultRoot ? [] : ['root']),
      ...(operation === 'verify' ? ['revision'] : []),
    ];
    const admission: ToolJsonSchema = {
      type: 'object',
      required,
      properties: {
        ...baseProperties,
        ...(operation === 'verify' ? { revision: { type: 'string', minLength: 1 } } : {}),
      },
    };
    const inputSchema: JsonValue = {
      type: 'object',
      required,
      properties: {
        ...baseProperties,
        ...(extraByOperation[operation] ?? {}),
      } as Record<string, JsonValue>,
    };
    return {
      id: `engine.run.${operation}`,
      path: ['engine', 'run', ...operation.split('.')],
      title: `Engine run ${operation}`,
      summary: `${operation} an independent Engine run with fixed project inputs.`,
      realm: 'host' as const,
      argsSchema: toolJsonSchema<Record<string, unknown>>(admission),
      resultSchema: toolJsonSchema({}),
      inputSchema,
      outputSchema: {},
      evidence: [],
    };
  };
  const root = (args: Record<string, unknown>) => String(args.root ?? defaultRoot);
  const json = async (value: unknown) => safeJsonValue(await value);
  return [
    defineTool(descriptor('start'), (args) => {
      const headless = args.headless !== false;
      return json(
        startLiveDev(root(args), {
          headless,
          snapshot: true,
          ...liveExecutionOptions(args),
        }),
      );
    }),
    defineTool(descriptor('status'), (args) => json(liveDevStatus(root(args), { snapshot: true }))),
    // A sealed run is driven and checked, not explored: scene inspection goes through `eval`.
    ...(['observe', 'reload', 'stop', 'capture', 'verify', 'eval'] as const).map((operation) =>
      defineTool(descriptor(operation), async (args) => {
        const result = await json(liveDevControl(root(args), operation, args, { snapshot: true }));
        if (
          operation === 'capture' &&
          result !== null &&
          typeof result === 'object' &&
          !Array.isArray(result) &&
          Array.isArray((result as { artifacts?: unknown }).artifacts)
        ) {
          const record = result as {
            readonly artifacts: readonly {
              readonly kind?: unknown;
              readonly mediaType?: unknown;
            }[];
          };
          // Keep value.report intact while filtering unpersistable JSON artifacts out of history.
          const persistable = record.artifacts.filter(
            (artifact) => artifact.mediaType === 'image/png' || artifact.kind === 'png',
          );
          return { ...record, artifacts: persistable };
        }
        return result;
      }),
    ),
  ] as readonly ToolContribution[];
}
