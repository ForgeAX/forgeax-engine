import { readFile, realpath, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseAllDocuments, parseDocument } from 'yaml';
import { execFileCommand } from './child-process.js';
import type { EngineAuthoringContext } from './engine-authoring.js';

interface AgentOnboarding {
  readonly read: readonly string[];
  readonly templateSelection?: {
    readonly required: true;
    readonly available: readonly string[];
  };
  readonly next?: {
    readonly cwd: string;
    readonly argv: readonly string[];
  };
}

export function agentOnboarding(
  engine: EngineAuthoringContext,
  projectRoot?: string,
): AgentOnboarding {
  const root = projectRoot ?? engine.root;
  return {
    read: [
      resolve(root, 'AGENTS.md'),
      resolve(root, 'skills', 'forgeax-engine-authoring', 'SKILL.md'),
    ],
    ...(projectRoot === undefined
      ? {
          templateSelection: {
            required: true as const,
            available: [...engine.templates.keys()].sort(),
          },
        }
      : {}),
    ...(projectRoot === undefined
      ? {}
      : { next: { cwd: root, argv: ['pnpm', 'exec', 'forgeax', 'help', '--tree', '--json'] } }),
  };
}

export function projectInstallArgs(): string[] {
  return [
    'install',
    '--no-frozen-lockfile',
    '--ignore-scripts',
    '--side-effects-cache=true',
    '--child-concurrency=1',
  ];
}

export function offlineProjectInstallArgs(storeDir: string, frozenLockfile: boolean): string[] {
  return [
    'install',
    frozenLockfile ? '--frozen-lockfile' : '--no-frozen-lockfile',
    frozenLockfile ? '--offline' : '--prefer-offline',
    '--ignore-scripts',
    '--side-effects-cache=true',
    '--child-concurrency=1',
    '--config.minimum-release-age=0',
    '--store-dir',
    storeDir,
  ];
}

/** Persist the offline bundle storeDir in pnpm-workspace.yaml so later pnpm commands stay offline. */
export async function configureOfflineStore(
  root: string,
  store: string | undefined,
): Promise<void> {
  if (store === undefined) return;
  const path = resolve(root, 'pnpm-workspace.yaml');
  const settings = parseDocument(await readFile(path, 'utf8'));
  if (settings.errors.length > 0) throw settings.errors[0];
  settings.set('storeDir', await realpath(store));
  await writeFile(path, settings.toString());
}

/** pnpm writes the project graph last, after any separate environment graph. */
export function parsePnpmLockDocuments(text: string) {
  const documents = parseAllDocuments(text);
  for (const document of documents) {
    if (document.errors.length > 0) throw document.errors[0];
  }
  return documents;
}

export const MINIMUM_SUPPORTED_PNPM = '12.15.0';

export function pnpmVersionAtLeast(version: string, minimum: string): boolean {
  const parse = (value: string): [number, number, number] | undefined => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
    return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const actual = parse(version);
  const required = parse(minimum);
  if (actual === undefined || required === undefined) return false;
  const [actualMajor, actualMinor, actualPatch] = actual;
  const [requiredMajor, requiredMinor, requiredPatch] = required;
  if (actualMajor !== requiredMajor) return false;
  if (actualMinor !== requiredMinor) return actualMinor > requiredMinor;
  return actualPatch >= requiredPatch;
}

export function pnpmRequirement(minimum: string): string {
  const major = Number(minimum.split('.')[0]);
  return `>=${minimum} <${major + 1}`;
}

export async function readPnpmVersion(cwd?: string, packageManager?: unknown): Promise<string> {
  if (typeof packageManager === 'string' && packageManager.startsWith('pnpm@')) {
    try {
      return (await execFileCommand('corepack', ['pnpm', '--version'], { cwd })).stdout.trim();
    } catch {
      // Corepack is optional. Report the pnpm version available directly.
    }
  }
  return (
    await execFileCommand('pnpm', ['--version'], { cwd, maxBuffer: 1024 * 1024 })
  ).stdout.trim();
}
