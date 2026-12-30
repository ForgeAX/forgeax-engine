import { describe, expect, it } from 'vitest';
import { projectPluginRuntimeSource } from '../plugin-programs.js';
import { tryProjectPackRuntimeCode } from '../plugin-runtime-prune.js';

describe('projectPluginRuntimeSource dead build-only declaration & import pruning', () => {
  it('strips build-only modeling helpers, definePackageId, and dead imports from a mixed .pack.ts', () => {
    const source = `import { model, sel } from '@forgeax/engine/modeling/edit';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import type {} from '@forgeax/engine/assets-runtime';
import type { Plugin } from '@forgeax/engine/plugin';
import { worldDespawnScene } from '@forgeax/engine/scene';
import { ok } from '@forgeax/engine/types';

const PACKAGE_ID = definePackageId('019fb7ce-9900-7000-8000-000000000001');

function buildHeroProp() {
  const m = model();
  m.box({ size: [1, 1, 1], tag: 'body' });
  m.bevel(sel.facing('+y').boundary(), { width: 0.04, segments: 2 });
  return m.finish({ key: 'hero-prop' });
}

export const heroPlugin: Plugin.Object = {
  name: 'hero/runtime',
  apply(ctx) {
    return worldDespawnScene(ctx.world, 0);
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_ID,
  build: () => {
    const built = buildHeroProp();
    if (!built.ok) return built;
    return ok({
      ...built.value,
      'plugin/hero': {
        kind: 'plugin',
        module: { specifier: './hero.pack.ts', export: 'heroPlugin' },
      },
    });
  },
});
`;
    const projected = projectPluginRuntimeSource(source, 'hero.pack.ts').code;
    expect(projected).toContain('export const heroPlugin');
    expect(projected).toContain("import type {} from '@forgeax/engine/assets-runtime'");
    expect(projected).toContain("import type { Plugin } from '@forgeax/engine/plugin'");
    expect(projected).toContain("import { worldDespawnScene } from '@forgeax/engine/scene'");
    expect(projected).not.toContain('@forgeax/engine/modeling/edit');
    expect(projected).not.toContain('@forgeax/engine/pack/source');
    expect(projected).not.toContain('@forgeax/engine/types');
    expect(projected).not.toContain('definePackageId');
    expect(projected).not.toContain('buildHeroProp');
    expect(projected).not.toContain('PACKAGE_ID');
    expect(projected).not.toContain('definePack');
  });

  it('retains transitively referenced helpers, aliased exports, shorthand props, and bare side-effect imports', () => {
    const source = `import './runtime-side-effect.js';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { keptHelper, droppedHelper } from './helpers.js';

const leafValue = keptHelper();
function formatRuntime() {
  return { leafValue };
}
function unusedBuildOnly() {
  return droppedHelper();
}
const aliasedLocal = () => formatRuntime();
export { aliasedLocal as runtimeEntry };

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('019fb7ce-9900-7000-8000-000000000002'),
  build: () => unusedBuildOnly(),
});
`;
    const projected = projectPluginRuntimeSource(source, 'transitive.pack.ts').code;
    expect(projected).toContain("import './runtime-side-effect.js'");
    expect(projected).toContain('keptHelper');
    expect(projected).toContain('leafValue');
    expect(projected).toContain('formatRuntime');
    expect(projected).toContain('aliasedLocal');
    expect(projected).toContain('export { aliasedLocal as runtimeEntry }');
    expect(projected).not.toContain('droppedHelper');
    expect(projected).not.toContain('unusedBuildOnly');
    expect(projected).not.toContain('definePackageId');
  });

  it('does not falsely retain build-only imports due to property access or shadowed parameters', () => {
    const source = `import { model } from '@forgeax/engine/modeling/edit';
import { definePack } from '@forgeax/engine/pack/source';

export const runtimePlugin = {
  name: 'shadow-test',
  apply(ctx: { readonly model: string }) {
    const inspect = (model: string) => ({ model: ctx.model + model });
    return inspect('ok');
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  build: () => model().finish({ key: 'box' }),
});
`;
    const projected = projectPluginRuntimeSource(source, 'shadow.pack.ts').code;
    expect(projected).toContain('export const runtimePlugin');
    expect(projected).not.toContain('@forgeax/engine/modeling/edit');
    expect(projected).not.toContain('definePack');
  });

  it('keeps Runtime Pack exported generators while stripping build-only modeling code in tryProjectPackRuntimeCode', () => {
    const source = `import { createBoxGeometry } from '@forgeax/engine/geometry';
import { modelingScope } from '@forgeax/engine/modeling';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';

export function generateRuntimeBox() {
  return ok({ 'mesh/box': createBoxGeometry(1, 1, 1).unwrap() });
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('019fb7ce-9900-7000-8000-000000000003'),
  runtime: { export: 'generateRuntimeBox', outputs: { 'mesh/box': 'mesh' }, dependencies: [] },
  build: () => modelingScope((m) => m.box([1, 1, 1]).finish({ key: 'offline' })),
});
`;
    const projected = tryProjectPackRuntimeCode(source, 'hybrid.pack.ts');
    expect(projected).toBeDefined();
    expect(projected).toContain('export function generateRuntimeBox');
    expect(projected).toContain('@forgeax/engine/geometry');
    expect(projected).not.toContain('modelingScope');
    expect(projected).not.toContain('@forgeax/engine/modeling');
  });
});
