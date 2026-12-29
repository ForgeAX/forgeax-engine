import { isDeepStrictEqual } from 'node:util';
import { HostAssemblyError } from '@forgeax/engine-devkit/host';
import { Context, createToolApiPlugin } from '@forgeax/engine-plugin';
import {
  createToolCommandRegistry,
  defineCommand,
  domainFailureError,
  type JsonValue,
  operationCommandPath,
  TOOL_REALMS,
  type ToolApi,
  type ToolApiProviderInput,
  type ToolCommandHelp,
  type ToolCommandRegistry,
  type ToolContribution,
  type ToolDescriptor,
  type ToolExecutionContext,
  type ToolJsonSchema,
  type ToolRunOptions,
  type ToolTerminal,
  toolJsonSchema,
} from '@forgeax/engine-tool-runtime';
import type { ProjectCookers } from '../build/cookers.js';
import { createOperationHistoryStore } from '../operation-history.js';
import { readProjectFacts } from '../project.js';
import { failCommand, failToolRun } from '../types.js';
import { mountToolProviders } from './execution.js';
import type { ProjectToolBinding, ProjectToolDiscoveryOptions } from './project-tools.js';

export interface ToolCatalogEntry
  extends Pick<ToolDescriptor, 'id' | 'title' | 'summary' | 'realm' | 'evidence'> {
  readonly path: readonly string[];
  readonly argsSchema?: string;
  readonly resultSchema?: string;
}

export interface ToolRealmOwner
  extends Pick<ToolApiProviderInput, 'realm' | 'module'>,
    Partial<Pick<ToolApiProviderInput, 'sourceId' | 'providerId'>> {
  readonly contributions: ToolApiProviderInput['tools'];
}

export interface ToolClientOptions extends ProjectToolDiscoveryOptions {
  readonly projectRoot: string;
  /** Existing Cordis root that owns this command client's provider Fibers. */
  readonly context?: Context;
  /** Optional physical realm owners used by a host/carrier integration. */
  readonly realmOwners?: readonly ToolRealmOwner[];
  /** Injectable builtins for physical host tests and alternate Engine adapters. */
  readonly baseContributions?: readonly ToolContribution[];
  readonly projectDiscovery?: (projectRoot: string) => Promise<readonly ProjectToolBinding[]>;
  /** Discover live resident backend tools even when offline projectDiscovery is overridden. */
  readonly includeBackendTools?: boolean;
  /** Load `model.*` command contributions (default true; CLI skips them for non-model commands). */
  readonly includeModeling?: boolean;
  /** Use the Tool API owned by an existing Host when one is available. */
  readonly toolApi?: ToolApi;
}

export interface ToolClient extends Pick<ToolCommandRegistry, 'help' | 'tree'> {
  readonly list: () => readonly ToolCatalogEntry[];
  readonly describe: (id: string) => ToolCatalogEntry | undefined;
  readonly runPath: <TResult = unknown>(
    path: readonly string[] | string,
    args: unknown,
    options?: ToolRunOptions,
  ) => Promise<ToolTerminal<TResult>>;
  readonly run: <TResult = unknown>(
    id: string,
    args: unknown,
    options?: ToolRunOptions,
  ) => Promise<ToolTerminal<TResult>>;
  readonly dispose?: () => Promise<void>;
}

interface ClientProviderInput
  extends Pick<ToolApiProviderInput, 'realm' | 'tools' | 'sourceId' | 'module'> {
  readonly providerId?: ToolApiProviderInput['providerId'];
}

interface HelpArgs {
  readonly path?: readonly string[];
  readonly tree?: boolean;
}

function projectDescriptor(descriptor: ToolDescriptor): ToolCatalogEntry {
  return {
    id: descriptor.id,
    path: descriptor.path ?? operationCommandPath(descriptor.id),
    title: descriptor.title,
    summary: descriptor.summary,
    realm: descriptor.realm,
    evidence: [...descriptor.evidence],
    ...(descriptor.argsSchema.describe === undefined
      ? {}
      : { argsSchema: descriptor.argsSchema.describe }),
    ...(descriptor.resultSchema.describe === undefined
      ? {}
      : { resultSchema: descriptor.resultSchema.describe }),
  };
}

async function decorateResourcePreviewTerminal<TResult>(
  terminal: ToolTerminal<TResult>,
): Promise<ToolTerminal<TResult>> {
  if (terminal.outcome === 'succeeded') return terminal;
  if (terminal.failure.code !== 'tool-domain-failed') return terminal;
  const { describeResourcePreviewFailure } = await import('@forgeax/engine-devkit/preview');
  const recovery = describeResourcePreviewFailure(terminal.failure);
  if (recovery === undefined) return terminal;
  return {
    ...terminal,
    failure: {
      ...terminal.failure,
      detail: {
        ...terminal.failure.detail,
        ...(recovery.suggestedOperation === undefined
          ? {}
          : { suggestedOperation: recovery.suggestedOperation }),
        recovery: recovery.actions,
      },
    },
  };
}

function missingTool(id: string): ToolTerminal<never> {
  return failToolRun(
    {
      code: 'tool-capability-unavailable',
      expected: `tool ${id} to exist in the project-derived catalog`,
      hint: 'Run forgeax help --tree and choose one of the discovered command paths.',
      detail: { capability: `tool:${id}`, realm: 'build' },
    },
    [],
  );
}

function hostToolFailure(
  id: string,
  error: unknown,
  signal: AbortSignal | undefined,
): ToolTerminal<never> {
  const failure = signal?.aborted
    ? {
        code: 'tool-run-cancelled' as const,
        expected: `host tool ${id} to finish before cancellation`,
        hint: 'Start a fresh request if the operation is still needed.',
        detail: { reason: 'caller aborted' },
      }
    : error instanceof HostAssemblyError
      ? domainFailureError(error.code, error.expected, error.hint, error.detail)
      : {
          code: 'tool-capability-unavailable' as const,
          expected: `an active backend provider for ${id}`,
          hint: error instanceof Error ? error.message : String(error),
          detail: { capability: `tool:${id}`, realm: 'host' as const },
        };
  return { outcome: 'failed', artifacts: [], failure };
}

function uniqueContributions(
  contributions: readonly ToolContribution[],
): readonly ToolContribution[] {
  const seen = new Map<string, ToolContribution['descriptor']>();
  return contributions.filter((contribution) => {
    const id = contribution.descriptor.id;
    const previous = seen.get(id);
    if (previous) {
      // Distinct providers may implement the same contract, never competing schemas.
      if (
        !isDeepStrictEqual(
          { ...previous, argsSchema: undefined, resultSchema: undefined },
          { ...contribution.descriptor, argsSchema: undefined, resultSchema: undefined },
        ) ||
        previous.argsSchema.describe !== contribution.descriptor.argsSchema.describe ||
        previous.resultSchema.describe !== contribution.descriptor.resultSchema.describe
      )
        throw new TypeError(`conflicting tool contracts for ${id}`);
      return false;
    }
    seen.set(id, contribution.descriptor);
    return true;
  });
}

function wrapContribution(
  contribution: ToolContribution,
  nativePreviewOwner: (id: string) => unknown,
  projectRoot: string,
): ToolContribution {
  const descriptor = {
    ...contribution.descriptor,
    path: contribution.descriptor.path ?? operationCommandPath(contribution.descriptor.id),
  };
  if (nativePreviewOwner(descriptor.id) === undefined) return { ...contribution, descriptor };
  return {
    ...contribution,
    descriptor,
    // Native previews perform their per-run plugin/host activation in the domain owner.
    // The Tool API still owns admission and the outer executor lifetime.
    execute: async (args: unknown, context: ToolExecutionContext) => {
      const nativePreview = await import('./native-preview.js');
      return nativePreview.runNativePreviewTool(
        contribution as ToolContribution<unknown, unknown>,
        args,
        {
          signal: context.signal,
          ...(context.snapshot === undefined ? {} : { snapshot: context.snapshot }),
          ...(context.caller === undefined ? {} : { caller: context.caller }),
        },
        projectRoot,
      );
    },
  };
}

async function resolveOwnerApi(
  ownerContext: Context,
  ownsContext: boolean,
  suppliedApi: ToolApi | undefined,
): Promise<ToolApi> {
  if (ownsContext) {
    if (suppliedApi === undefined) {
      await ownerContext.plugin(createToolApiPlugin());
    } else {
      await ownerContext.plugin({
        name: 'forgeax:devkit-supplied-tool-api',
        apply(ctx) {
          ctx.provide('toolApi', suppliedApi);
        },
      });
    }
  }
  const api = suppliedApi ?? (ownerContext.get('toolApi', false) as ToolApi | undefined);
  if (api === undefined)
    throw new TypeError('DevKit ToolClient requires the ToolApi service from its Cordis owner');
  if (suppliedApi !== undefined && !ownsContext) {
    const contextApi = ownerContext.get('toolApi', false) as ToolApi | undefined;
    if (contextApi !== undefined && contextApi !== suppliedApi)
      throw new TypeError('DevKit ToolClient context and toolApi must identify the same owner');
  }
  return api;
}

function attachExtensionDiscoveryFailure<TResult>(
  terminal: ToolTerminal<TResult>,
  failure: unknown,
): ToolTerminal<TResult> {
  if (terminal.outcome !== 'succeeded') return terminal;
  const reason = failure instanceof Error ? failure.message : String(failure);
  const current = terminal.result;
  return {
    ...terminal,
    result: {
      ...(current !== null && typeof current === 'object' && !Array.isArray(current)
        ? current
        : { value: current }),
      extensionDiscovery: failCommand(
        'project-command-discovery-failed',
        'project command contract modules to load without side effects',
        'Repair the commandContract module; built-in commands remain available.',
        { reason },
      ),
    },
  } as ToolTerminal<TResult>;
}

const HELP_ARGS_SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'array', items: { type: 'string' } },
    tree: { type: 'boolean' },
  },
  additionalProperties: false,
} satisfies ToolJsonSchema;

export async function createToolClient(options: ToolClientOptions): Promise<ToolClient> {
  const projectDiscovery = options.projectDiscovery;
  let initialSources = options.inventory;
  const { nativePreviewOwner, nativePreviewTools } = await import('./preview-catalog.js');
  const builtins = options.baseContributions ?? [
    ...(await import('./core-unified-contributions.js')).createCoreUnifiedCommandContributions(
      options.projectRoot,
      () => {
        const taken = initialSources;
        initialSources = undefined;
        return taken;
      },
    ),
    ...(options.includeModeling === false
      ? []
      : [
          ...(await import('../workspace-modeling-tools.js')).modelingContributions(
            options.projectRoot,
          ),
          (await import('./model-image-commands.js')).createModelReplayTool(options.projectRoot),
        ]),
    ...(await import('./pack-contributions.js')).createPackAuthoringContributions(
      options.projectRoot,
    ),
    ...nativePreviewTools,
  ];
  // Project command contracts are an extension surface. A malformed or
  // missing extension must not hide the built-in command tree: help, status,
  // and project diagnostics remain useful while the extension reports its
  // own load failure when invoked.
  let project: readonly ProjectToolBinding[] = [];
  let projectDiscoveryFailure: unknown;
  try {
    if (projectDiscovery !== undefined) {
      project = await projectDiscovery(options.projectRoot);
    } else {
      project = await (await import('./project-tools.js')).discoverProjectTools(
        options.projectRoot,
        options,
        (inventory) => {
          initialSources = inventory;
        },
      );
    }
  } catch (error) {
    projectDiscoveryFailure = error;
  }
  if (projectDiscovery === undefined) {
    const { devKitBackendHostPack } = await import('../backend-process.js');
    const hostPack = devKitBackendHostPack(options.projectRoot);
    if (hostPack !== undefined) {
      try {
        const { discoverHostPackTools } = await import('./project-tools.js');
        project = [...project, ...(await discoverHostPackTools(hostPack))];
      } catch (error) {
        projectDiscoveryFailure ??= error;
      }
    }
  }
  let commandRegistry: ReturnType<typeof createToolCommandRegistry>;
  const helpContribution = defineCommand<HelpArgs, ToolCommandHelp>(
    {
      id: 'help',
      path: ['help'],
      title: 'Show help',
      summary: 'Progressively discover commands and print the command tree.',
      realm: 'build',
      argsSchema: toolJsonSchema<HelpArgs>(HELP_ARGS_SCHEMA),
      resultSchema: toolJsonSchema<ToolCommandHelp>({ type: 'object' }),
      evidence: [],
      capabilities: [],
      errors: ['tool-invalid-args', 'tool-command-not-found'],
      inputSchema: HELP_ARGS_SCHEMA as JsonValue,
    },
    (args) => commandRegistry.help(args.path ?? [], args.tree === true),
  );
  const projectContributions = project.map(({ contribution }) => contribution);
  const projectIds = new Set(projectContributions.map(({ descriptor }) => descriptor.id));
  const declared = new Set([...projectIds, ...builtins.map(({ descriptor }) => descriptor.id)]);
  let liveContributions: readonly ToolContribution[] = [];
  if (options.includeBackendTools ?? projectDiscovery === undefined) {
    try {
      const { discoverDevKitBackendTools } = await import('../backend-process.js');
      liveContributions = (await discoverDevKitBackendTools(options.projectRoot)).filter(
        ({ descriptor }) => !declared.has(descriptor.id),
      );
    } catch (error) {
      // Stopped/unreachable owners must not hide offline project commands.
      projectDiscoveryFailure ??= error;
    }
  }
  const contributions = [...builtins, ...projectContributions, ...liveContributions].map(
    (contribution) => wrapContribution(contribution, nativePreviewOwner, options.projectRoot),
  );
  const allContributions = [helpContribution, ...contributions] as readonly ToolContribution[];
  const realmOwnerContributions =
    options.realmOwners?.flatMap((owner) => owner.contributions) ?? [];
  const catalogContributions = uniqueContributions([
    ...allContributions,
    ...realmOwnerContributions,
  ]);
  commandRegistry = createToolCommandRegistry(catalogContributions);
  const ownsContext = options.context === undefined;
  const ownerContext = options.context ?? new Context();
  const api = await resolveOwnerApi(ownerContext, ownsContext, options.toolApi);
  let buildSession: Promise<ProjectCookers> | undefined;
  const sourceId = `devkit-local:${crypto.randomUUID()}`;
  const ownerInputs: readonly ClientProviderInput[] =
    options.realmOwners === undefined
      ? TOOL_REALMS.map((realm) => ({
          realm,
          tools: allContributions.filter(
            (contribution) =>
              contribution.descriptor.realm === realm &&
              !projectIds.has(contribution.descriptor.id),
          ),
          sourceId,
        }))
      : options.realmOwners.map((owner, index) => ({
          realm: owner.realm,
          tools: owner.contributions,
          sourceId: owner.sourceId ?? `${sourceId}:${index}`,
          ...(owner.providerId === undefined ? {} : { providerId: owner.providerId }),
          ...(owner.module === undefined ? {} : { module: owner.module }),
        }));
  const mount = await mountToolProviders(
    ownerContext,
    ownerInputs.map((owner, index) => ({
      ...owner,
      name: `forgeax:devkit-tool-provider/${owner.realm}/${index}`,
      providerId:
        owner.providerId ?? `devkit-tool-client:${owner.realm}:${index}:${crypto.randomUUID()}`,
    })),
    ownsContext,
  );
  const catalogEntries = [...commandRegistry.contributions]
    .map(({ descriptor }) => projectDescriptor(descriptor))
    .sort((left, right) => left.id.localeCompare(right.id));
  const executeTool = async <TResult = unknown>(
    id: string,
    args: unknown,
    runOptions: ToolRunOptions = {},
  ): Promise<ToolTerminal<TResult>> => {
    if (api.describe(id).length === 0) {
      if (project.some((binding) => binding.realm === 'host' && binding.declaration.id === id)) {
        try {
          const { runDevKitBackendTool } = await import('../backend-process.js');
          return (await runDevKitBackendTool(
            options.projectRoot,
            id,
            args,
            runOptions.signal,
          )) as ToolTerminal<TResult>;
        } catch (error) {
          return hostToolFailure(id, error, runOptions.signal);
        }
      }
      if (project.some((binding) => binding.realm === 'build' && binding.declaration.id === id)) {
        buildSession ??= (async () => {
          const facts = await readProjectFacts(options.projectRoot);
          if (!facts.ok) throw facts.error;
          const { loadProjectCookers } = await import('../build/cookers.js');
          return loadProjectCookers(facts.value, []);
        })();
        const session = await buildSession;
        if (session.runTool)
          return (await session.runTool(id, args, runOptions)) as ToolTerminal<TResult>;
      }
      return missingTool(id) as ToolTerminal<TResult>;
    }
    let terminal = await decorateResourcePreviewTerminal(
      (await api.run<TResult>(id, args, mount.prefer(id, { ...runOptions }))
        .terminal) as ToolTerminal<TResult>,
    );
    if (id === 'asset.plugin.inspect' && projectDiscoveryFailure !== undefined)
      terminal = attachExtensionDiscoveryFailure(terminal, projectDiscoveryFailure);
    return terminal;
  };
  const runTool = async <TResult = unknown>(
    id: string,
    args: unknown,
    runOptions: ToolRunOptions = {},
  ) => {
    const selectedRoot =
      args && typeof args === 'object' && 'root' in args && typeof args.root === 'string'
        ? args.root
        : options.projectRoot;
    return (await createOperationHistoryStore(selectedRoot)).track(id, args, () =>
      executeTool<TResult>(id, args, runOptions),
    );
  };
  return {
    list: () => catalogEntries,
    describe: (id) => catalogEntries.find((entry) => entry.id === id),
    help: commandRegistry.help,
    tree: commandRegistry.tree,
    async runPath<TResult = unknown>(
      path: readonly string[] | string,
      args: unknown,
      runOptions: ToolRunOptions = {},
    ) {
      const contribution = commandRegistry.get(path);
      if (contribution === undefined)
        return missingTool(
          typeof path === 'string' ? path : path.join(' '),
        ) as ToolTerminal<TResult>;
      return runTool<TResult>(contribution.descriptor.id, args, runOptions);
    },
    run: runTool,
    async dispose() {
      initialSources = undefined;
      const failures: unknown[] = [];
      try {
        await (await buildSession)?.dispose();
      } catch (cause) {
        failures.push(cause);
      }
      await mount.dispose(failures, 'Tool client cleanup failed');
    },
  };
}
