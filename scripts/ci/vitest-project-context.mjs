import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVitest } from 'vitest/node';

async function resolveVitestProjectContext(options) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const names = new Set(options.project);
  const packages = [];
  if (
    options.coverage?.enabled &&
    options.config === undefined &&
    options.root === undefined &&
    path.resolve(root) === process.cwd()
  ) {
    for (const name of names) {
      const match = /^@forgeax\/engine(?:-([a-z0-9-]+))?$/.exec(name);
      if (!match) break;
      const directory = path.join(root, 'packages', match[1] ?? 'engine');
      if (!existsSync(path.join(directory, 'vitest.config.ts'))) break;
      packages.push(directory);
    }
  }
  if (packages.length && packages.length === names.size) {
    // The root workspace also initializes Browser, Dawn and app plugins. Exact
    // package Coverage needs just the shared root policy and its real configs.
    try {
      const selected = await createVitest(
        'test',
        { ...options, config: path.join(root, 'config/vitest-shared.ts') },
        { test: { projects: packages } },
      );
      if (
        selected.projects.length === names.size &&
        selected.projects.every((project) => names.has(project.name))
      )
        return selected;
      await selected.close();
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('No projects matched the filter'))
        throw error;
    }
  }
  return createVitest('test', options);
}

export async function createVitestProjectContext(options) {
  const context = await resolveVitestProjectContext(options);
  // Vitest 4.1's workspace CLI override list omits typecheck. Apply the
  // requested mode to the resolved projects before Vitest discovers files;
  // otherwise --typecheck.only runs the runtime suite again, and coverage
  // children ignore --typecheck.enabled=false.
  if (options.typecheck !== undefined) {
    for (const project of context.projects) {
      Object.assign(project.config.typecheck, options.typecheck);
      if (options.typecheck.only === true) project.config.typecheck.enabled = true;
    }
  }
  // A checkout can contain other active worktrees. Their tests and declarations
  // belong to their own checkout, including projects with default include globs.
  const checkoutExcludes = ['**/.worktrees/**', '**/.claude/worktrees/**'];
  for (const project of context.projects) {
    // createVitest does not apply these workspace CLI limits to resolved
    // projects. The pool schedules by each project's maxWorkers.
    if (options.maxWorkers !== undefined) project.config.maxWorkers = options.maxWorkers;
    project.config.exclude = [...project.config.exclude, ...checkoutExcludes];
    project.config.typecheck.exclude = [...project.config.typecheck.exclude, ...checkoutExcludes];
  }
  // Vitest does not propagate workspace-level CLI exclusions into each
  // resolved project when using createVitest(). Preserve the CLI contract so
  // split coverage can run expensive semantic preflights exactly once.
  if (options.exclude?.length) {
    const excludes = options.exclude.map((pattern) =>
      (path.isAbsolute(pattern) ? pattern : path.resolve(process.cwd(), pattern)).replaceAll(
        '\\',
        '/',
      ),
    );
    for (const project of context.projects) {
      project.config.exclude = [...project.config.exclude, ...excludes];
    }
  }
  return context;
}
