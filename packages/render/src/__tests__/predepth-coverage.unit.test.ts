import {
  createMaterialShaderProgram,
  createStandardPbrArtifactReceipt,
  materialDepthCoversEntry,
  materialDepthFragmentEntry,
  PREDEPTH_FRAGMENT_ENTRY,
} from '@forgeax/engine-shader';
import type { ShaderEntryPointEffects, ShaderEntryPointReads } from '@forgeax/engine-types';
import { expect, it } from 'vitest';

const effects: ShaderEntryPointEffects = {
  mayDiscard: false,
  writesDepth: false,
  writesSampleMask: false,
  writesStorage: false,
};
const entry = (
  name: string,
  facts: ShaderEntryPointEffects | undefined = effects,
): ShaderEntryPointReads => ({
  name,
  stage: 'fragment',
  bindings: [],
  ...(facts === undefined ? {} : { effects: facts }),
});
const program = (entries = [entry('fs_main'), entry('fs_depth_masked')]) => ({
  entryPoints: entries,
});

it('requires native fs_depth_masked entry with explicit effects before covering a color entry', () => {
  expect(PREDEPTH_FRAGMENT_ENTRY).toBe('fs_depth_masked');
  expect(createStandardPbrArtifactReceipt().positionBounds).toBe('standard-input');
  expect(materialDepthCoversEntry({ entryPoints: undefined }, 'fs_main')).toBe(false);
  expect(materialDepthCoversEntry(program([entry('fs_main')]), 'fs_main')).toBe(false);
  expect(
    materialDepthCoversEntry(
      program([entry('fs_main'), { name: 'fs_depth_masked', stage: 'fragment', bindings: [] }]),
      'fs_main',
    ),
  ).toBe(false);
  expect(materialDepthCoversEntry(program(), 'fs_main')).toBe(true);
  expect(materialDepthFragmentEntry(program())).toBe('fs_depth_masked');
});

it('keeps alpha/hash/view/LOD discards while rejecting duplicated shader effects', () => {
  const discarded = { ...effects, mayDiscard: true };
  expect(
    materialDepthCoversEntry(
      program([entry('fs_main', discarded), entry('fs_depth_masked', discarded)]),
      'fs_main',
    ),
  ).toBe(true);
  for (const effect of ['writesDepth', 'writesSampleMask', 'writesStorage'] as const) {
    for (const name of ['fs_main', 'fs_depth_masked']) {
      const candidate = program(
        ['fs_main', 'fs_depth_masked'].map((candidateName) =>
          entry(candidateName, candidateName === name ? { ...effects, [effect]: true } : effects),
        ),
      );
      expect(materialDepthCoversEntry(candidate, 'fs_main'), `${name}:${effect}`).toBe(false);
    }
  }
});

it('selects legacy fs_ao_input when fs_depth_masked is absent', () => {
  const stock = program([entry('fs_main'), entry('fs_ao_input')]);
  expect(materialDepthFragmentEntry(stock)).toBe('fs_ao_input');
  expect(materialDepthCoversEntry(stock, 'fs_main')).toBe(true);
  const sideEffectAo = program([
    entry('fs_main'),
    entry('fs_ao_input', { ...effects, writesStorage: true }),
  ]);
  expect(materialDepthCoversEntry(sideEffectAo, 'fs_main')).toBe(false);
});

it('withholds a coverage proof from non-color entries even when their native effects are pure', () => {
  for (const fragmentEntry of ['fs_temporal', 'fs_shadow', 'fs_ao_input', 'fs_custom']) {
    const candidate = program([entry('fs_main'), entry('fs_depth_masked'), entry(fragmentEntry)]);
    expect(materialDepthCoversEntry(candidate, fragmentEntry), fragmentEntry).toBe(false);
  }
});

it('keeps color-entry effects independent across fixed and borrowed shader revisions', () => {
  const inputs = [
    entry('fs_main'),
    entry('fs_opaque', { ...effects, writesDepth: true }),
    entry('fs_forward_screen'),
    entry('fs_ao_input'),
    entry('fs_depth_masked'),
  ];
  const borrowed = program(inputs);
  const fixed = createMaterialShaderProgram('depth-entry-test', inputs);
  for (const candidate of [borrowed, fixed]) {
    expect(materialDepthCoversEntry(candidate, 'fs_main')).toBe(true);
    expect(materialDepthCoversEntry(candidate, 'fs_opaque')).toBe(false);
    expect(materialDepthCoversEntry(candidate, 'fs_forward_screen')).toBe(true);
  }
  inputs.splice(3, 2, entry('fs_ao_input', { ...effects, writesStorage: true }));
  expect(materialDepthCoversEntry(borrowed, 'fs_main')).toBe(false);
  expect(materialDepthFragmentEntry(borrowed)).toBe('fs_ao_input');
  expect(materialDepthCoversEntry(fixed, 'fs_main')).toBe(true);
  expect(materialDepthFragmentEntry(fixed)).toBe('fs_depth_masked');
  const replaced = { ...fixed, entryPoints: inputs };
  expect(materialDepthCoversEntry(replaced, 'fs_main')).toBe(false);
});

it('checks changing draw state without iterating admitted shader reflection again', () => {
  const entries = Object.freeze(
    ['fs_main', 'fs_opaque', 'fs_depth_masked'].map((name) =>
      Object.freeze({
        name,
        stage: 'fragment' as const,
        bindings: Object.freeze([]),
        effects: Object.freeze({ ...effects }),
      }),
    ),
  );
  let indexedReads = 0;
  const observed = new Proxy(entries, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) indexedReads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const shader = createMaterialShaderProgram('fixed-depth-entry-test', observed);
  expect(shader.entryPoints).toBe(observed);
  const afterAdmission = indexedReads;
  for (let frame = 0; frame < 60; frame++) {
    expect(materialDepthCoversEntry(shader, frame % 2 === 0 ? 'fs_main' : 'fs_opaque')).toBe(true);
    expect(materialDepthFragmentEntry(shader)).toBe('fs_depth_masked');
  }
  expect(indexedReads).toBe(afterAdmission);
});
