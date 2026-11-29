#!/usr/bin/env node

import { parseCLI } from 'vitest/node';
import { checkTypeTestProjects } from './check-type-test-projects.mjs';
import { createVitestProjectContext } from './vitest-project-context.mjs';

const { filter, options } = parseCLI(['vitest', ...process.argv.slice(2)]);
process.env.TEST = 'true';
process.env.VITEST = 'true';
process.env.NODE_ENV ??= 'test';
// The named `unit` project is an intentional empty command marker. The
// workspace CLI carries `passWithNoTests` through its command path, but the
// createVitest API does not inherit that project-level setting during
// discovery. Pass the same explicit option only for the marker itself so a
// missing test population in every other project still fails loudly.
const allowEmptyUnitMarker = options.project?.length === 1 && options.project[0] === 'unit';
const runOptions = {
  ...options,
  ...(allowEmptyUnitMarker ? { passWithNoTests: true } : {}),
  run: true,
  watch: false,
};

const context = await createVitestProjectContext(runOptions);
if (allowEmptyUnitMarker) context.config.passWithNoTests = true;
try {
  if (options.typecheck?.only === true) await checkTypeTestProjects(context, filter);
  else await context.start(filter);
} catch (error) {
  if (allowEmptyUnitMarker && error?.code === 'VITEST_FILES_NOT_FOUND') {
    process.exitCode = 0;
  } else {
    process.exitCode = error?.exitCode ?? 1;
    throw error;
  }
} finally {
  // Match the CLI's bounded server/worker shutdown, including its timeout
  // diagnostics when a plugin retains a handle after tests have completed.
  await context.exit();
}
