import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { compileShader } from '../../../shader-compiler/src/compile';

it('compiles the bilateral compute and raster entries with isolated bindings', async () => {
  const result = await compileShader(
    readFileSync(new URL('../local-exposure.wgsl', import.meta.url), 'utf8'),
    {},
  );
  if (!result.ok) throw result.error;
  const entries = result.value.reflection.entryPoints;
  const expected = {
    fullscreen: [],
    build_grid: [0, 1, 2],
    reduce_color: [0, 6],
    setup_log: [0, 1, 6],
    gaussian: [0, 1, 6],
    apply_local: [0, 1, 3, 4, 5, 6],
  };
  for (const [name, slots] of Object.entries(expected)) {
    expect(
      entries
        ?.find((e) => e.name === name)
        ?.bindings.map((b) => b.binding)
        .sort(),
      name,
    ).toEqual(slots);
  }
});
