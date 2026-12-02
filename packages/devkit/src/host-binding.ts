import type { BackendHost } from '@forgeax/engine-host/backend';
import {
  createHostAssembly,
  type HostAssembly,
  HostAssemblyError,
  validateHostAssembly,
} from '@forgeax/engine-host/protocol';
import type { InlineConfig, PluginOption } from 'vite';

export type DevKitWorkspacePage = NonNullable<DevKitHostBinding['workspace']> & {
  readonly assembly?: HostAssembly;
};

/** One resource server admits pages; revoking a page never closes the server. */
export class DevKitProjectPages {
  private readonly pages = new Map<string, DevKitWorkspacePage>();
  private readonly revoked = new Set<(page: DevKitWorkspacePage) => void>();
  prepareGame: (() => Promise<HostAssembly>) | undefined;

  register(page: DevKitWorkspacePage): () => void {
    if (this.pages.has(page.sessionId)) hostBindingError('workspace page already admitted');
    this.pages.set(page.sessionId, page);
    return () => {
      if (this.pages.get(page.sessionId) !== page) return;
      this.pages.delete(page.sessionId);
      for (const listener of this.revoked) listener(page);
    };
  }

  resolve(sessionId: string | null): DevKitWorkspacePage | undefined {
    return sessionId === null ? undefined : this.pages.get(sessionId);
  }

  onRevoke(listener: (page: DevKitWorkspacePage) => void): () => void {
    this.revoked.add(listener);
    return () => this.revoked.delete(listener);
  }
}

/** A project server borrows transport and authority; it never disposes the owner. */
export interface DevKitHostBinding {
  /** An author session consumes preview edits; saved sources still republish the Catalog. */
  readonly authoringSourceChanged?: (sourcePath: string) => boolean | Promise<boolean>;
  readonly backend: BackendHost;
  readonly pages?: DevKitProjectPages;
  /** Optional connection projection; does not mutate the borrowed Host's assembly. */
  readonly frontendAssembly?: HostAssembly | undefined;
  readonly scenePreviewLighting?: true | undefined;
  /** Trusted immutable module supplied by the frontend owner, separate from wire program identity. */
  readonly frontendModule?:
    | {
        readonly specifier: string;
        readonly export?: string;
        /** Native plugin export activated in the frontend Context before connecting the Host. */
        readonly prepare?: string;
      }
    | undefined;
  readonly workspace?: {
    /** Game projections borrow the backend without contributing to its default frontend. */
    readonly execution?: 'preview' | 'game';
    readonly sessionId: string;
    readonly targetId: string;
    readonly admissionToken: string;
  };
}
/** A workspace target that previews resources rather than playing the game. */
export function isWorkspacePreview(host: DevKitHostBinding | undefined): boolean {
  return host?.workspace !== undefined && host.workspace.execution !== 'game';
}

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    devkitHostBinding: DevKitHostBinding;
  }
}
export function hostBindingError(reason: string): never {
  throw new HostAssemblyError(
    'host-assembly-invalid',
    'one unambiguous project host binding',
    'bind one project session to the host',
    { reason },
  );
}
export function validateHostBinding(binding: DevKitHostBinding): void {
  if (binding.frontendAssembly) {
    const checked = validateHostAssembly(binding.frontendAssembly);
    if (!checked.ok) throw checked.error;
  }
  const externalRoot = (binding.frontendAssembly ?? binding.backend.assembly.current).root;
  if (binding.workspace?.execution !== 'game' && externalRoot && !binding.frontendModule)
    hostBindingError('an external frontend root requires an explicit immutable frontendModule');
  if (
    binding.frontendModule &&
    (!binding.frontendModule.specifier ||
      binding.frontendModule.export === '' ||
      binding.frontendModule.prepare === '')
  )
    hostBindingError('frontendModule requires nonempty specifier, export and prepare names');
  if (
    binding.workspace &&
    Object.values(binding.workspace).some((value) => typeof value !== 'string' || !value)
  )
    hostBindingError('workspace identity and admission token must be nonempty');
  if (
    binding.frontendAssembly === undefined &&
    binding.workspace?.execution !== 'game' &&
    binding.backend.context.get('devkitHostBinding') !== undefined
  )
    hostBindingError('backend already serves a project');
}
export function composeBoundHostAssembly(
  binding: DevKitHostBinding,
  project: HostAssembly,
): HostAssembly {
  const current = binding.frontendAssembly ?? binding.backend.assembly.current;
  if (project.root && current.root)
    hostBindingError('compose roots through a native root plugin before binding');
  const root = project.root ?? current.root;
  return createHostAssembly({
    sessionGeneration: current.sessionGeneration + 1,
    ...(root ? { root } : {}),
    ...(current.config === undefined ? {} : { config: current.config }),
  });
}

/** Project resources exist before Vite can adopt the configuration into a server. */
export function preparedProjectSession(config: {
  readonly plugins?: readonly PluginOption[] | undefined;
}) {
  return config.plugins
    ?.flat()
    .find(
      (plugin) =>
        plugin &&
        typeof plugin === 'object' &&
        'name' in plugin &&
        plugin.name === 'forgeax:project-session',
    ) as { inputPaths(): readonly string[]; disposeUnadopted(): Promise<void> } | undefined;
}

export async function adoptProjectConfig<T>(
  config: InlineConfig,
  adopt: () => Promise<T>,
  isAdopted?: () => boolean,
): Promise<T> {
  try {
    return await adopt();
  } catch (cause) {
    // A Vite restart may adopt its next root before listening fails. That server owns disposal.
    if (isAdopted?.()) throw cause;
    try {
      await preparedProjectSession(config)?.disposeUnadopted();
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], 'Project server admission and cleanup failed');
    }
    throw cause;
  }
}
