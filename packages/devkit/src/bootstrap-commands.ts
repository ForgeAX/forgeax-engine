import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { UI_AUTHORING_PROFILE, type UiAuthoringProfile } from '@forgeax/engine-ui/authoring';
import { execFileCommand } from './child-process.js';
import {
  configureEngineBuildCache,
  type EngineAuthoringContext,
  findEngineAuthoringContext,
} from './engine-authoring.js';
import { engineDoctorCommand, readEngineBinding } from './engine-binding.js';
import {
  agentOnboarding,
  MINIMUM_SUPPORTED_PNPM,
  pnpmRequirement,
  pnpmVersionAtLeast,
  projectInstallArgs,
  readPnpmVersion,
} from './engine-bootstrap.js';
import {
  directoryOccupancy,
  isFilesystemPathWithin,
  isMissingPathError,
  publishPreparedDirectory,
} from './filesystem-path.js';
import { applyInitPlan, createInitPlan } from './init.js';
import { registerKnownProject } from './known-projects.js';
import { withLocalEngineSource } from './local-engine-source.js';
import { commandError, readProjectFacts, resolveProjectDirectory } from './project.js';
import {
  classifyLocalEngineDependencyOverride,
  inspectRunDependencyClosure,
  isMutableLocalDependencySpecifier,
  localDependencyProtocol,
} from './run-snapshot.js';
import {
  type AgentEnvironmentStatus,
  copyEngineSkills,
  inspectAgentEnvironment,
  installProjectSkills,
  PROJECT_SKILL_MOUNT_ROOTS,
} from './skill-install.js';
import {
  readTemplateDescriptor,
  resolveProjectIdentity,
  writeProjectIdentity,
} from './templates/materialize.js';
import type { CommandResult, InitOptions, NewOptions, ProjectCommandOptions } from './types.js';
import { completeCommand, failCommand } from './types.js';

async function canonicalProspectivePath(path: string): Promise<string> {
  let cursor = resolve(path);
  const suffix: string[] = [];
  for (;;) {
    try {
      return resolve(await realpath(cursor), ...suffix.reverse());
    } catch (cause) {
      if (!isMissingPathError(cause)) throw cause;
      const parent = dirname(cursor);
      if (parent === cursor) throw cause;
      suffix.push(basename(cursor));
      cursor = parent;
    }
  }
}

export interface DoctorReport {
  readonly root: string;
  readonly projectId: string;
  readonly node: string;
  readonly pnpm: string;
  readonly workspaceDependencies: readonly string[];
  /** Authored Pack sources loaded with the same admission rules as `project play`. */
  readonly packSources: number;
  readonly uiAuthoringProfile: UiAuthoringProfile;
  /** Offline dry cook of authored material and particle-effect rows. */
  readonly assets: { readonly checked: number; readonly skipped: readonly string[] };
  /** Offline Naga validation of inline `surfaceWgsl` and `GpuTextures.bakePbr` snippets. */
  readonly inlineWgsl: { readonly checked: number; readonly skippedDynamic: number };
  /** Read-only status of CLI working directory, rule files, and project skill mounts. */
  readonly agentEnvironment: AgentEnvironmentStatus;
}

function nodeSupported(): boolean {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 13);
}

async function finishDoctor(
  facts: Extract<Awaited<ReturnType<typeof readProjectFacts>>, { ok: true }>['value'],
  pnpm: string,
  workspaceDependencies: DoctorReport['workspaceDependencies'],
): Promise<CommandResult<DoctorReport>> {
  const [sources, agentEnvironment] = await Promise.all([
    (await import('./assets.js')).checkProjectSources(facts),
    inspectAgentEnvironment(facts.root),
  ]);
  if (!sources.ok) return sources;
  return completeCommand({
    root: facts.root,
    projectId: facts.id,
    node: process.versions.node,
    pnpm,
    workspaceDependencies,
    ...sources.value,
    uiAuthoringProfile: UI_AUTHORING_PROFILE,
    agentEnvironment,
  });
}

export interface ProjectLocalDependencyClassification {
  readonly all: readonly string[];
  readonly mutable: readonly string[];
  readonly archives: readonly string[];
}

export function classifyProjectLocalDependencies(
  packageJson: Record<string, unknown>,
): ProjectLocalDependencyClassification {
  const all = new Set<string>();
  const mutable = new Set<string>();
  const archives = new Set<string>();
  for (const section of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    const entries = packageJson[section];
    if (entries === null || typeof entries !== 'object') continue;
    for (const [name, specifier] of Object.entries(entries)) {
      if (typeof specifier !== 'string' || localDependencyProtocol(specifier) === undefined)
        continue;
      all.add(name);
      if (isMutableLocalDependencySpecifier(specifier)) mutable.add(name);
      else archives.add(name);
    }
  }
  return {
    all: [...all].sort(),
    mutable: [...mutable].sort(),
    archives: [...archives].sort(),
  };
}

type DoctorEngineBinding = NonNullable<
  Extract<Awaited<ReturnType<typeof readEngineBinding>>, { ok: true }>['value']
>;

async function verifyDoctorEngineBinding(
  root: string,
  binding: DoctorEngineBinding,
): Promise<CommandResult<string>> {
  const engine = await engineDoctorCommand({ root });
  if (!engine.ok) return engine;
  if (
    engine.value.mode !== 'local' ||
    engine.value.binding === null ||
    resolve(engine.value.binding.path) !== resolve(binding.path) ||
    engine.value.workspace === null
  )
    return failCommand(
      'project-engine-binding-changed',
      'the same healthy local Engine binding to remain selected during doctor',
      'Recheck the project Engine binding and retry doctor.',
      { binding: binding.path, mode: engine.value.mode },
    );
  return completeCommand(engine.value.workspace.digest);
}

async function verifyDoctorDependencyClosure(
  root: string,
  binding: DoctorEngineBinding | null,
  engineDigest: string | undefined,
  pnpm: string,
  localDependencies: ProjectLocalDependencyClassification,
): Promise<CommandResult<void>> {
  try {
    const overrideKind =
      binding !== null || localDependencies.mutable.length > 0
        ? 'mutable'
        : await classifyLocalEngineDependencyOverride(root);
    if (binding !== null || localDependencies.mutable.length > 0 || overrideKind === 'mutable') {
      await inspectRunDependencyClosure(root, binding, engineDigest, pnpm);
    } else if (localDependencies.archives.length > 0 || overrideKind === 'archive') {
      await inspectRunDependencyClosure(root, null, undefined, pnpm, {
        immutableArchivesOnly: true,
      });
    }
    return completeCommand(undefined);
  } catch (cause) {
    return { ok: false, error: commandError(cause, 'project-dependency-closure-invalid') };
  }
}

export async function doctorCommand(
  options: ProjectCommandOptions = {},
): Promise<CommandResult<DoctorReport>> {
  const facts = await readProjectFacts(options.root);
  if (!facts.ok) return facts;
  let pnpm: string;
  try {
    pnpm = await readPnpmVersion(facts.value.root, facts.value.packageJson.packageManager);
  } catch (cause) {
    return failCommand(
      'pnpm-unavailable',
      'pnpm to be available on PATH',
      'Install the Engine-supported pnpm version and retry.',
      { reason: cause instanceof Error ? cause.message : String(cause) },
    );
  }
  if (!nodeSupported())
    return failCommand(
      'node-version-unsupported',
      'Node.js >=22.13.0',
      'Select a supported Node.js installation and retry.',
      { actual: process.versions.node },
    );
  if (!pnpmVersionAtLeast(pnpm, MINIMUM_SUPPORTED_PNPM))
    return failCommand(
      'pnpm-version-unsupported',
      `pnpm ${pnpmRequirement(MINIMUM_SUPPORTED_PNPM)}`,
      'Enable the packageManager-declared pnpm version with Corepack and retry.',
      { actual: pnpm },
    );
  const localDependencies = classifyProjectLocalDependencies(facts.value.packageJson);
  const binding = await readEngineBinding(facts.value.root);
  if (!binding.ok) return binding;
  let engineDigest: string | undefined;
  if (binding.value !== null) {
    const verified = await verifyDoctorEngineBinding(facts.value.root, binding.value);
    if (!verified.ok) return verified;
    engineDigest = verified.value;
  }
  const closure = await verifyDoctorDependencyClosure(
    facts.value.root,
    binding.value,
    engineDigest,
    pnpm,
    localDependencies,
  );
  if (!closure.ok) return closure;
  return finishDoctor(facts.value, pnpm, localDependencies.all);
}

const runPnpmInstall = (cwd: string, args: readonly string[]) =>
  execFileCommand('pnpm', args, {
    cwd,
    env: { ...process.env, CI: 'true' },
    maxBuffer: 16 * 1024 * 1024,
  });

/** An installed Engine that no registry has supplies itself to the project's install. */
async function installProjectPackages(engine: EngineAuthoringContext, root: string): Promise<void> {
  const args = projectInstallArgs();
  // The authoring directory sits directly inside the installed package.
  await withLocalEngineSource(dirname(engine.root), (source) =>
    runPnpmInstall(root, [...args, ...source]),
  );
}

async function registerInitializedProject(
  root: string,
  result: CommandResult<unknown>,
): Promise<CommandResult<unknown>> {
  const registered = await registerKnownProject(root);
  return registered.ok ? result : registered;
}

async function prepareInitializedProject(
  engine: EngineAuthoringContext,
  root: string,
): Promise<void> {
  const template = engine.templates.get('empty');
  if (template === undefined) throw new Error('engine-bootstrap-template-missing');
  await copyFile(resolve(template, 'pnpm-workspace.yaml'), resolve(root, 'pnpm-workspace.yaml'));
  try {
    await readFile(resolve(root, '.npmrc'), 'utf8');
  } catch (cause) {
    if (!isMissingPathError(cause)) throw cause;
    try {
      await copyFile(resolve(template, '.npmrc'), resolve(root, '.npmrc'));
    } catch (templateCause) {
      if (!isMissingPathError(templateCause)) throw templateCause;
    }
  }
  await ensureClaudeRuleShim(root);
  await copyEngineSkills(engine, root);
  await configureEngineBuildCache(engine.root, root);
  await installProjectSkills(root, engine.manifest);
}

/** Add a 1-line `CLAUDE.md` -> `@AGENTS.md` shim when `AGENTS.md` exists and `CLAUDE.md` is absent. */
async function ensureClaudeRuleShim(root: string): Promise<void> {
  try {
    await readFile(resolve(root, 'AGENTS.md'), 'utf8');
  } catch {
    return;
  }
  try {
    await readFile(resolve(root, 'CLAUDE.md'), 'utf8');
  } catch (cause) {
    if (!isMissingPathError(cause)) throw cause;
    await writeFile(resolve(root, 'CLAUDE.md'), '@AGENTS.md\n');
  }
}

export async function initCommand(options: InitOptions = {}): Promise<CommandResult<unknown>> {
  try {
    const engine = await findEngineAuthoringContext();
    const root = await canonicalProspectivePath(options.root ?? process.cwd());
    const facts = await readProjectFacts(root);
    if (!facts.ok) return facts;
    const plan = createInitPlan(facts.value, engine?.manifest);
    if (!plan.ok) return plan;
    const applied = await applyInitPlan(facts.value, plan.value, options);
    if (!applied.ok || options.dryRun === true) return applied;
    if (engine !== undefined) await prepareInitializedProject(engine, facts.value.root);
    if (options.install === false)
      return await registerInitializedProject(facts.value.root, applied);
    if (engine === undefined)
      await runPnpmInstall(facts.value.root, ['install', '--no-frozen-lockfile']);
    else await installProjectPackages(engine, facts.value.root);
    return await registerInitializedProject(facts.value.root, applied);
  } catch (cause) {
    return { ok: false, error: commandError(cause, 'project-init-failed') };
  }
}

async function selectInstalledTemplate(
  engine: EngineAuthoringContext,
  requested: NewOptions['template'],
) {
  const available = [...engine.templates.keys()].sort();
  if (requested === undefined)
    return failCommand(
      'engine-template-required',
      'forgeax project new to select exactly one template with --template',
      `Choose one of: ${available.join(', ')}.`,
      { templates: available },
    );
  if (requested === 'game-2d')
    return failCommand(
      'engine-template-retired',
      'a supported 3D or empty template ID (empty, game-3d)',
      `Template "game-2d" was retired in ForgeAX Engine v5 (3D-only). Use the last v4 release of @forgeax/engine for 2D projects, or choose one of: ${available.join(', ')}.`,
      { template: requested, lastSupportedRelease: 'v4', templates: available },
    );
  const template = engine.templates.get(requested);
  if (template === undefined)
    return failCommand(
      'engine-template-not-found',
      'a template ID provided by the installed Engine',
      `Choose one of: ${available.join(', ')}.`,
      { template: requested },
    );
  const descriptor = await readTemplateDescriptor(template);
  if (!descriptor.ok) return descriptor;
  if (descriptor.value.id !== requested)
    return failCommand(
      'template-invalid',
      `template.json#id to match the selected template ${requested}`,
      'Repair the descriptor identity or refresh the Engine before creating a project.',
      { id: descriptor.value.id },
    );
  return completeCommand({ templateId: requested, template, descriptor: descriptor.value });
}

export async function newCommand(options: NewOptions = {}): Promise<CommandResult<unknown>> {
  try {
    const engine = await findEngineAuthoringContext();
    if (engine === undefined)
      return failCommand(
        'engine-context-missing',
        'a packaged ForgeAX Engine with project templates',
        'Install @forgeax/engine globally and rerun forgeax project new.',
        {},
      );
    const root = resolve(options.root ?? process.cwd());
    if (
      isFilesystemPathWithin(
        await canonicalProspectivePath(dirname(engine.root)),
        await canonicalProspectivePath(root),
      )
    )
      return failCommand(
        'project-target-inside-engine',
        'forgeax project new target to be outside the Engine installation',
        'Choose a sibling directory or an absolute path outside the Engine installation.',
        { root, engineRoot: engine.root },
      );
    const selected = await selectInstalledTemplate(engine, options.template);
    if (!selected.ok) return selected;
    const { templateId, template, descriptor } = selected.value;
    const occupancy = await directoryOccupancy(root);
    if (occupancy === 'occupied')
      return failCommand(
        'project-target-not-empty',
        'forgeax project new target to be absent or empty',
        'Choose an empty directory so existing files cannot be overwritten.',
        { root },
      );
    const identity = resolveProjectIdentity({
      targetBasename: basename(root),
      descriptor,
      overrides: {
        ...(options.id === undefined ? {} : { id: options.id }),
        ...(options.name === undefined ? {} : { name: options.name }),
        ...(options.packageName === undefined ? {} : { packageName: options.packageName }),
      },
    });
    if (!identity.ok) return identity;
    if (options.dryRun === true)
      return completeCommand({
        root,
        template: templateId,
        identity: identity.value,
        engineVersion: engine.manifest.engineVersion,
      });
    const parent = dirname(root);
    await mkdir(parent, { recursive: true });
    const staging = await mkdtemp(resolve(parent, `.${basename(root)}.forgeax-staging-`));
    try {
      const templateEntries = await readdir(template);
      const hasGitignore = templateEntries.includes('.gitignore');
      for (const name of templateEntries) {
        // npm renames packaged `.gitignore` to `.npmignore` on install when no `.npmignore` is present.
        const targetName = !hasGitignore && name === '.npmignore' ? '.gitignore' : name;
        await cp(resolve(template, name), resolve(staging, targetName), {
          recursive: true,
          errorOnExist: true,
          force: false,
        });
      }
      await writeProjectIdentity(staging, identity.value);
      await copyEngineSkills(engine, staging);
      await configureEngineBuildCache(engine.root, staging);
      return await publishPreparedDirectory(
        staging,
        root,
        occupancy,
        async () => {
          // Create junctions and install packages only at the final project path.
          await installProjectSkills(root, engine.manifest);
          await installProjectPackages(engine, root);
          const [canonicalCwd, canonicalRoot] = await Promise.all([
            resolveProjectDirectory(process.cwd()),
            resolveProjectDirectory(root),
          ]);
          const onboarding = agentOnboarding(
            engine,
            root,
            canonicalCwd === canonicalRoot ? root : canonicalCwd,
          );
          return registerInitializedProject(
            root,
            completeCommand({
              root,
              template: templateId,
              identity: identity.value,
              engineVersion: engine.manifest.engineVersion,
              onboarding,
            }),
          );
        },
        [...PROJECT_SKILL_MOUNT_ROOTS.map((path) => path.split('/')[0] ?? path), 'node_modules'],
      );
    } catch (cause) {
      await rm(staging, { recursive: true, force: true });
      throw cause;
    }
  } catch (cause) {
    return { ok: false, error: commandError(cause, 'project-create-failed') };
  }
}
