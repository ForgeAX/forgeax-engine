import type { Context } from '@forgeax/engine-plugin';
import type { ToolContribution } from '@forgeax/engine-tool-runtime';
import type { BrokerOptions, WorkspaceAuthorization } from './broker.ts';
export type WorkspaceBackendConfig = { workspaceAccessToken?: string; workspaceAuthorize?: WorkspaceAuthorization; packSources?: BrokerOptions['packSources'] };
declare module '@forgeax/engine-plugin' { interface EngineContextServices { viewWorkspaceCore: ViewWorkspaceBroker; viewWorkspaceAccessToken: string; } }
import { ViewWorkspaceBroker } from './broker.ts';
import { registerTools } from '@forgeax/engine-plugin';
import { defineTool, toolJsonSchema } from '@forgeax/engine-tool-runtime';
import { VIEW_WORKSPACE_OPERATIONS, createWorkspaceRequest } from './contract.ts';
import { resolveWorkspaceOperation } from './api.ts';
import { createWorkspaceToolContributions, defineWorkspaceOperations, workspaceOperationResult } from './tool-runtime.ts';

export const VIEW_WORKSPACE_CORE_PLUGIN_ID = 'forgeax.view.service.workspace.backend';
export const VIEW_WORKSPACE_CORE_MODULE = '@forgeax/view-workspace-core/backend';

const OWNER_PREFIXED_OPERATIONS = new Set(['display.bind', 'display.status']);

export const viewWorkspaceCoreBackendPlugin = {
  name: VIEW_WORKSPACE_CORE_PLUGIN_ID,
  inject: ['toolApi'],
  provide: ['viewWorkspaceCore', 'viewWorkspaceAccessToken'],
  apply(ctx: Context, config: WorkspaceBackendConfig = {}) {
    const workspace = new ViewWorkspaceBroker({
      engine: ctx.get?.('engineWorkspace', false),
      engineForCaller: ctx.get?.('engineWorkspaceForCaller', false),
      toolApi: ctx.get?.('toolApi', false),
      display: caller => ctx.get?.('viewStatus', false)?.(caller),
      accessToken: config.workspaceAccessToken,
      authorize: config.workspaceAuthorize,
      packSources: config.packSources,
    });
    const toolApi = ctx.get?.('toolApi', false);
    const operations = defineWorkspaceOperations(
      VIEW_WORKSPACE_OPERATIONS
        .filter(operation => !OWNER_PREFIXED_OPERATIONS.has(operation))
        .map(operation => resolveWorkspaceOperation(operation, toolApi)),
    );
    const tools: ToolContribution[] = createWorkspaceToolContributions(workspace, operations);
    const callInputSchema = {
      type: 'object',
      properties: {
        operation: { type: 'string', minLength: 1, description: 'Relative workspace operation ID, e.g. tabs.get, pack.reveal, asset.open.' },
        args: { type: 'object', description: 'Typed argument object for the operation.' },
        root: { type: 'string', minLength: 1 },
      },
      required: ['operation'],
      additionalProperties: false,
    } as const;
    tools.push(defineTool({
      id: 'view.workspace.call', path: ['view', 'workspace', 'call'],
      title: 'Call View workspace API', summary: 'Call an operation on the running View workspace.',
      realm: 'host',
      argsSchema: toolJsonSchema(callInputSchema),
      resultSchema: toolJsonSchema({}), inputSchema: callInputSchema, outputSchema: {}, evidence: [],
    }, async (input, context) => {
      const op = (input as { operation: string }).operation;
      const result = await workspace.call(createWorkspaceRequest(op, (input as { args?: Record<string, unknown> }).args ?? {}, {
        clientId: 'view-cli', token: workspace.accessToken,
      }), { signal: context.signal, caller: context.caller });
      return workspaceOperationResult(op, result);
    }));
    const revokeTools = toolApi ? registerTools(ctx, tools, {
      sourceId: 'view-workspace', module: '@forgeax/view-workspace-core/backend', realm: 'host',
    }) : undefined;
    const connection = ctx.get?.('hostTransport', false);
    const transport = connection && 'register' in connection ? connection : undefined;
    const unregister = transport ? workspace.registerTransport(transport, {
      routeThroughTools: Boolean(revokeTools),
    }) : undefined;
    const unsubscribeProjectStatus = workspace.engine?.subscribeProjectStatus?.(() => workspace.changed());
    ctx.provide('viewWorkspaceCore', workspace);
    ctx.provide('viewWorkspaceAccessToken', workspace.accessToken);
    ctx.effect(() => async () => { unsubscribeProjectStatus?.(); unregister?.(); await revokeTools?.(); await workspace.dispose(); });
  },
};
export default viewWorkspaceCoreBackendPlugin;
