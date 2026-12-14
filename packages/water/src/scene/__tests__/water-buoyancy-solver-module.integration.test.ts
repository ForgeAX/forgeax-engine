import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

// Physics imports the solver module by URL inside its Worker. An application bundler copies or
// inlines that file without resolving its specifiers, so the built module must import nothing.
it('loads the built buoyancy solver module from a data URL', async () => {
  const built = await readFile(new URL('../../../dist/water-buoyancy-solver.mjs', import.meta.url));
  const module = (await import(
    /* @vite-ignore */ `data:text/javascript;base64,${built.toString('base64')}`
  )) as { readonly processPhysicsSolverTask?: unknown };
  expect(typeof module.processPhysicsSolverTask).toBe('function');
});
