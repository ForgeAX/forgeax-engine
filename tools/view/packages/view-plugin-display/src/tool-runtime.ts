import type { ToolCallerIdentity, ToolSchema, ToolDescriptor } from '@forgeax/engine-tool-runtime';
import { defineTool } from '@forgeax/engine-tool-runtime';

export const VIEW_STATUS_OPERATION = 'view.display.status';

const statusInput = {
  type: 'object',
  properties: {
    includeImage: { type: 'boolean', description: 'Include inline base64 PNG bytes in CLI JSON output (default false on CLI).' },
  },
  additionalProperties: false,
};

export function createViewStatusToolContributions(broker: { handshake: (caller?: ToolCallerIdentity, args?: { includeImage?: boolean }) => object | Promise<object> }, description: Pick<ToolDescriptor, "id" | "path" | "title" | "summary">) {
  const argsSchema: ToolSchema<{ includeImage?: boolean }> = {
    parse(value) {
      if (value === undefined) return { ok: true, value: {} };
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, error: 'View status arguments must be an object' };
      }
      const record = value as Record<string, unknown>;
      if (Object.keys(record).some(key => key !== 'includeImage') || (record.includeImage !== undefined && typeof record.includeImage !== 'boolean')) {
        return { ok: false, error: 'View status only accepts optional boolean includeImage' };
      }
      return { ok: true, value: record as { includeImage?: boolean } };
    },
    describe: JSON.stringify(statusInput),
  };
  const resultSchema: ToolSchema<object> = {
    parse(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? { ok: true, value }
        : { ok: false, error: 'View status result must be an object' };
    },
    describe: 'JSON object returned by the View status operation.',
  };
  return [
    defineTool<unknown, object>(
      {
        id: description.id,
        path: description.path,
        title: description.title,
        summary: description.summary,
        realm: 'host',
        argsSchema,
        resultSchema,
        inputSchema: statusInput,
        outputSchema: { type: 'object' },
        evidence: [],
      },
      async (args, context) => broker.handshake(context.caller, args as { includeImage?: boolean }),
    ),
  ];
}
