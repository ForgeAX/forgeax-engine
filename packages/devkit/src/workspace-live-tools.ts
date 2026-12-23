import { defineTool, type ToolContribution, toolJsonSchema } from '@forgeax/engine-tool-runtime';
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
    const admission = {
      type: 'object',
      required: [...(defaultRoot ? [] : ['root']), ...(operation === 'verify' ? ['revision'] : [])],
      properties: {
        root: { type: 'string', minLength: 1 },
        revision: { type: 'string', minLength: 1 },
        timeoutMs: { type: 'integer', ...(operation === 'verify' ? { minimum: 1 } : {}) },
      },
    } as const;
    return {
      id: `engine.run.${operation}`,
      path: ['engine', 'run', ...operation.split('.')],
      title: `Engine run ${operation}`,
      summary: `${operation} an independent Engine run with fixed project inputs.`,
      realm: 'host' as const,
      argsSchema: toolJsonSchema<Record<string, unknown>>(admission),
      resultSchema: toolJsonSchema({}),
      inputSchema: {
        ...admission,
        properties: {
          ...admission.properties,
          headless: { type: 'boolean' },
          backend: { enum: ['hardware', 'software', 'auto'] },
          workers: executionWorkersSchema,
          animation: animationPlaybackSchema,
          revision: { type: 'string' },
          code: { type: 'string' },
          output: { type: 'string' },
          checkpoint: { type: 'string' },
          lease: { type: 'boolean' },
          readyTimeoutMs: { type: 'integer', minimum: 0 },
          requireUi: { type: 'boolean' },
          entity: { type: 'number' },
        },
      },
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
      defineTool(descriptor(operation), (args) =>
        json(liveDevControl(root(args), operation, args, { snapshot: true })),
      ),
    ),
  ] as readonly ToolContribution[];
}
