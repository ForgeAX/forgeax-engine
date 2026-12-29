import type { ToolCallerIdentity, ToolSchema } from '@forgeax/engine-tool-runtime';
import type { DisplayStatusInput } from './status.ts';
export type DisplayBindArgs = { root: string | null; runId?: string; includeImage?: boolean };
export type DisplayStatusArgs = { includeImage?: boolean };
export type DisplayService = {
  handshake: (caller?: ToolCallerIdentity, args?: DisplayStatusArgs) => object | Promise<object>;
  bind?: (input: DisplayBindArgs, caller?: ToolCallerIdentity, signal?: AbortSignal) => DisplayStatusInput | Promise<DisplayStatusInput>;
};
import { createViewStatusToolContributions } from './tool-runtime.ts';
import { defineTool, toolJsonSchema } from '@forgeax/engine-tool-runtime';
export const DISPLAY_STATUS_OPERATION_DESCRIPTION = Object.freeze({
  id: 'view.display.status',
  path: ['view', 'display', 'status'],
  title: 'View status',
  summary: 'Read the current View display and runtime observation status. CLI omits base64 PNG bytes by default unless includeImage is true.',
});

const bindingInput = {
  type: 'object',
  properties: {
    root: { type: ['string', 'null'], description: 'Project root to observe, or null to disconnect.' },
    runId: { type: 'string', minLength: 1, description: 'Optional exact runId to pin; omit to discover the current run once.' },
    includeImage: { type: 'boolean', description: 'Include inline base64 PNG bytes in CLI JSON output (default false on CLI).' },
  },
  required: ['root'], additionalProperties: false,
};
const bindingArgs: ToolSchema<DisplayBindArgs> = {
  describe: JSON.stringify(bindingInput),
  parse(value: unknown) {
    const input = value as Partial<DisplayBindArgs> | null;
    const valid = value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).every(key => key === 'root' || key === 'runId' || key === 'includeImage')
      && (input?.includeImage === undefined || typeof input.includeImage === 'boolean')
      && (input?.root === null || (typeof input?.root === 'string' && input?.root.trim()
        && (input.runId === undefined || (typeof input.runId === 'string' && input.runId.trim()))));
    return valid ? { ok: true, value: value as DisplayBindArgs } : { ok: false, error: 'Provide a project root, optionally an exact runId, or null root to disconnect.' };
  },
};

/** API (Tool) contributions for the display product plugin. */
export function createDisplayApiTools(broker: DisplayService) {
  return [
    ...createViewStatusToolContributions(broker, DISPLAY_STATUS_OPERATION_DESCRIPTION),
    ...(broker.bind ? [defineTool<unknown, unknown>({
      id: 'view.display.bind', path: ['view', 'display', 'bind'], title: 'Bind observed run',
      summary: 'Observe a project run in the shared View display. Omit runId to discover and pin its current run once; null root disconnects. CLI omits base64 PNG bytes unless includeImage is true.',
      realm: 'host',
      argsSchema: bindingArgs,
      resultSchema: toolJsonSchema({ type: 'object' }), inputSchema: bindingInput, outputSchema: { type: 'object' }, evidence: [],
    }, (args, context) => broker.bind!(args as DisplayBindArgs, context.caller, context.signal))] : []),
  ];
}
