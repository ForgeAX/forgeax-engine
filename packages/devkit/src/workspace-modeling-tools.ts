import { createModelingTools } from '@forgeax/engine-modeling/tools';
import type {
  ToolContribution,
  ToolExecutionContext,
  ToolRealm,
} from '@forgeax/engine-tool-runtime';
import { createModelRenderTool } from './tools/model-image-commands.js';

/**
 * Modeling operations a workspace frontend (the View modeling plugin) may run through
 * `engine.workspace.call`. All of them re-run a Pack build in a capture Worker and
 * write nothing back to source; `model.render` only publishes PNGs under
 * `.forgeax/tool-runs/`.
 */
export const WORKSPACE_MODELING_OPERATIONS = [
  'model.inspect',
  'model.history',
  'model.select',
  'model.overlay',
  'model.synthesize',
  'model.render',
] as const;

export function modelingContributions(projectRoot: string): readonly ToolContribution[] {
  return [...createModelingTools({ projectRoot }), createModelRenderTool(projectRoot)];
}

/**
 * The same `model.*` contracts, executed against the project root of the caller's
 * admitted workspace session instead of a root fixed at construction. Grouped by
 * realm, because each ToolRuntime provider serves one realm.
 */
export function createWorkspaceModelingTools(
  admittedProject: (context: ToolExecutionContext) => { readonly root: string } | undefined,
): ReadonlyMap<ToolRealm, readonly ToolContribution[]> {
  const byRealm = new Map<ToolRealm, ToolContribution[]>();
  const projectTools = new WeakMap<
    { readonly root: string },
    Map<string, ToolContribution['execute']>
  >();
  const exposed: ReadonlySet<string> = new Set(WORKSPACE_MODELING_OPERATIONS);
  for (const template of modelingContributions('/')) {
    const id = template.descriptor.id;
    if (!exposed.has(id)) continue;
    const tool: ToolContribution = {
      descriptor: template.descriptor,
      async execute(args, context) {
        const project = admittedProject(context);
        if (project === undefined)
          return {
            ok: false as const,
            error: {
              code: 'engine-workspace-project-required',
              expected: 'an open workspace project',
              hint: 'Open the project before running modeling operations on its Packs.',
            },
          };
        let tools = projectTools.get(project);
        if (!tools) {
          tools = new Map(
            modelingContributions(project.root)
              .filter(({ descriptor }) => exposed.has(descriptor.id))
              .map(({ descriptor, execute }) => [descriptor.id, execute]),
          );
          projectTools.set(project, tools);
        }
        const execute = tools.get(id);
        if (!execute) throw new Error(`modeling operation ${id} is unavailable`);
        return execute(args, context);
      },
    };
    const list = byRealm.get(template.descriptor.realm) ?? [];
    list.push(tool);
    byRealm.set(template.descriptor.realm, list);
  }
  return byRealm;
}
