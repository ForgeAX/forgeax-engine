import { createToolRuntime } from './runtime.js';
import type {
  JsonValue,
  ToolContribution,
  ToolDescriptor,
  ToolExecutor,
  ToolRun,
  ToolRunOptions,
} from './types.js';

export type ToolCommandPath = readonly string[];

export interface ToolCommandDescriptor<TArgs = unknown, TResult = unknown>
  extends ToolDescriptor<TArgs, TResult> {
  readonly path: ToolCommandPath;
}

export interface ToolCommandNode {
  readonly name: string;
  readonly path: string;
  readonly summary: string;
  readonly children?: readonly ToolCommandNode[];
  readonly leaf?: Pick<
    ToolDescriptor,
    'title' | 'realm' | 'inputSchema' | 'outputSchema' | 'example'
  > & {
    readonly inputDescription?: string;
    readonly outputDescription?: string;
    readonly capabilities: readonly string[];
    readonly errors: readonly string[];
  };
}

export interface ToolCommandHelp {
  readonly path: string;
  readonly summary?: string;
  readonly nodes: readonly ToolCommandNode[];
  readonly leaf?: ToolCommandNode['leaf'];
}

export type ToolCommandErrorCode =
  | 'tool-command-invalid-path'
  | 'tool-command-conflict'
  | 'tool-command-not-found';

export class ToolCommandError extends Error {
  readonly code: ToolCommandErrorCode;
  readonly path: string;
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(
    code: ToolCommandErrorCode,
    path: string,
    message: string,
    detail: Readonly<Record<string, unknown>> = {},
  ) {
    super(`${code}: ${message}`);
    this.name = 'ToolCommandError';
    this.code = code;
    this.path = path;
    this.detail = detail;
  }
}

export interface ToolCommandRegistry {
  readonly contributions: readonly ToolContribution[];
  readonly list: (path?: ToolCommandPath) => readonly ToolCommandNode[];
  readonly tree: (path?: ToolCommandPath | string) => readonly ToolCommandNode[];
  readonly describe: (path: ToolCommandPath | string) => ToolCommandDescriptor | undefined;
  readonly help: (path?: ToolCommandPath | string, tree?: boolean) => ToolCommandHelp;
  readonly get: (path: ToolCommandPath | string) => ToolContribution | undefined;
  readonly run: <TResult = unknown>(
    path: ToolCommandPath | string,
    args: unknown,
    options?: ToolRunOptions,
  ) => ToolRun<TResult> | undefined;
}

function normalizePath(path: ToolCommandPath | string): string[] {
  const segments = typeof path === 'string' ? path.split(/\s+/).filter(Boolean) : [...path];
  if (
    (segments.length === 0 && typeof path === 'string') ||
    segments.some((segment) => !/^[a-z][a-z0-9-]*$/.test(segment))
  ) {
    throw new ToolCommandError(
      'tool-command-invalid-path',
      typeof path === 'string' ? path : segments.join(' '),
      'command paths must contain lower-case name segments',
    );
  }
  return segments;
}

export function commandPath(descriptor: ToolDescriptor): ToolCommandPath {
  const path = normalizePath(descriptor.path ?? descriptor.id.split('.'));
  if (path.length === 0) {
    throw new ToolCommandError(
      'tool-command-invalid-path',
      '',
      'command declarations must contain at least one name segment',
    );
  }
  return path;
}

function pathKey(path: ToolCommandPath): string {
  return path.join(' ');
}

function schemaValue(describe: string | undefined): JsonValue | undefined {
  if (describe === undefined) return undefined;
  try {
    const value = JSON.parse(describe) as unknown;
    return value !== null && typeof value === 'object' ? (value as JsonValue) : undefined;
  } catch {
    return undefined;
  }
}

function commandLeaf(descriptor: ToolDescriptor): NonNullable<ToolCommandNode['leaf']> {
  const inputSchema = descriptor.inputSchema ?? schemaValue(descriptor.argsSchema.describe);
  const outputSchema = descriptor.outputSchema ?? schemaValue(descriptor.resultSchema.describe);
  return {
    title: descriptor.title,
    realm: descriptor.realm,
    ...(inputSchema === undefined
      ? descriptor.argsSchema.describe === undefined
        ? {}
        : { inputDescription: descriptor.argsSchema.describe }
      : { inputSchema }),
    ...(outputSchema === undefined
      ? descriptor.resultSchema.describe === undefined
        ? {}
        : { outputDescription: descriptor.resultSchema.describe }
      : { outputSchema }),
    capabilities: [...(descriptor.capabilities ?? [])],
    errors: [...(descriptor.errors ?? [])],
    ...(descriptor.example === undefined ? {} : { example: descriptor.example }),
  };
}

interface Registered {
  readonly key: string;
  readonly contribution: ToolContribution;
}

type CommandChildren = Map<string, CommandGroup | ToolContribution>;

class CommandGroup extends Map<string, CommandGroup | ToolContribution> {
  constructor(public first: Registered) {
    super();
  }
}

function register(root: CommandChildren, path: ToolCommandPath, entry: Registered): void {
  const conflict = () =>
    new ToolCommandError(
      'tool-command-conflict',
      entry.key,
      'command paths cannot collide with a leaf or its descendants',
      { path: entry.key },
    );
  let group = root;
  for (let i = 0; i < path.length - 1; i++) {
    const name = path[i] as string;
    let child = group.get(name);
    if (child === undefined) {
      child = new CommandGroup(entry);
      group.set(name, child);
    } else if (!(child instanceof CommandGroup)) {
      throw conflict();
    } else if (entry.key.localeCompare(child.first.key) < 0) {
      child.first = entry;
    }
    group = child;
  }
  const name = path[path.length - 1] as string;
  if (group.has(name)) throw conflict();
  group.set(name, entry.contribution);
}

function projectNodes(group: CommandChildren, path: string, recursive: boolean): ToolCommandNode[] {
  return [...group]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, entry]) => {
      const key = path ? `${path} ${name}` : name;
      const contribution = entry instanceof CommandGroup ? entry.first.contribution : entry;
      const node = { name, path: key, summary: contribution.descriptor.summary };
      return recursive && entry instanceof CommandGroup
        ? { ...node, children: projectNodes(entry, key, true) }
        : node;
    });
}

export function defineCommand<TArgs, TResult>(
  descriptor: Omit<ToolCommandDescriptor<TArgs, TResult>, 'id'> & { readonly id?: string },
  execute: ToolExecutor<TArgs, TResult>,
): ToolContribution<TArgs, TResult> {
  const path = commandPath(descriptor as ToolDescriptor);
  return {
    descriptor: {
      ...descriptor,
      id: descriptor.id ?? path.join('.'),
      path,
    },
    execute,
  } as ToolContribution<TArgs, TResult>;
}

export function createToolCommandRegistry(
  contributions: readonly ToolContribution[],
): ToolCommandRegistry {
  const root: CommandChildren = new Map();
  const registered = contributions.map((contribution) => {
    const path = commandPath(contribution.descriptor);
    const entry = { key: pathKey(path), contribution };
    register(root, path, entry);
    return entry;
  });
  const ordered = registered
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((entry) => entry.contribution);
  const { run } = createToolRuntime(ordered);
  const isGroup = (node: unknown): node is CommandChildren =>
    node === root || node instanceof CommandGroup;
  const lookup = (path: ToolCommandPath) => {
    let node: CommandChildren | ToolContribution | undefined = root;
    for (const segment of path) {
      if (!isGroup(node)) return undefined;
      node = node.get(segment);
    }
    return node;
  };
  const get = (path: ToolCommandPath | string) => {
    const node = lookup(normalizePath(path));
    return isGroup(node) ? undefined : node;
  };
  const nodes = (path: ToolCommandPath, recursive: boolean) => {
    const node = lookup(path);
    return isGroup(node) ? projectNodes(node, pathKey(path), recursive) : [];
  };
  const help = (pathInput?: ToolCommandPath | string, recursive = false): ToolCommandHelp => {
    const path = pathInput === undefined ? [] : normalizePath(pathInput);
    const key = pathKey(path);
    const node = lookup(path);
    if (node === undefined) {
      const parent = path.slice(0, -1);
      let group = lookup(parent);
      while (!isGroup(group)) {
        parent.pop();
        group = lookup(parent);
      }
      return missingCommand(key, pathKey(parent), group);
    }
    if (isGroup(node)) return { path: key, nodes: projectNodes(node, key, recursive) };
    const descriptor = node.descriptor;
    return { path: key, summary: descriptor.summary, nodes: [], leaf: commandLeaf(descriptor) };
  };
  return {
    contributions: ordered,
    list: (path = []) => nodes(path, false),
    tree: (path = []) => nodes(normalizePath(path), true),
    describe: (path) => get(path)?.descriptor as ToolCommandDescriptor | undefined,
    help,
    get,
    run: <TResult = unknown>(
      path: ToolCommandPath | string,
      args: unknown,
      options?: ToolRunOptions,
    ) => {
      const contribution = get(path);
      return contribution === undefined
        ? undefined
        : (run(contribution, args, options) as ToolRun<TResult>);
    },
  };
}

function missingCommand(key: string, parent: string, group: CommandChildren): never {
  throw new ToolCommandError('tool-command-not-found', key, 'command path was not found', {
    parent,
    candidates: [...group.keys()].sort((a, b) => a.localeCompare(b)),
  });
}

/** Transport spellings of one public domain operation ID. */
export function operationCommandPath(id: string): readonly string[] {
  if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/.test(id))
    throw new TypeError(`invalid public operation ID: ${id}`);
  return id.split('.');
}

export function operationMcpName(id: string): string {
  return `forgeax_${operationCommandPath(id).join('_').replaceAll('-', '_')}`;
}
