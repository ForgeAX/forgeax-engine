import { resolve } from 'node:path';
import { parseAllDocuments } from 'yaml';
import { execFileCommand } from './child-process.js';
import type { EngineAuthoringContext } from './engine-authoring.js';
import { shellArgument } from './types.js';

export interface ReopenInProjectRootGuidance {
  readonly currentCwd: string;
  readonly projectRoot: string;
  readonly cdCommand: string;
  readonly hint: string;
}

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
  readonly reopenInProjectRoot?: ReopenInProjectRootGuidance;
}

export function agentOnboarding(
  engine: EngineAuthoringContext,
  projectRoot?: string,
  currentCwd?: string,
): AgentOnboarding {
  const root = projectRoot ?? engine.root;
  const reopenInProjectRoot =
    projectRoot !== undefined &&
    currentCwd !== undefined &&
    resolve(currentCwd) !== resolve(projectRoot)
      ? {
          currentCwd: resolve(currentCwd),
          projectRoot: resolve(projectRoot),
          cdCommand: `cd ${shellArgument(resolve(projectRoot))}`,
          hint: `IMPORTANT: Your session started in ${resolve(currentCwd)}, outside the new game root (a shell cd does not change your conversation root). Run "cd ${shellArgument(resolve(projectRoot))}" and reopen your coding CLI (or open ${resolve(projectRoot)} directly in your coding app) — otherwise AGENTS.md, CLAUDE.md, and project skills (including Skye / /skye, ForgeAX's engine specialist) will not load automatically and you will miss the engine's full guided support.`,
        }
      : undefined;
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
    ...(reopenInProjectRoot === undefined ? {} : { reopenInProjectRoot }),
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
