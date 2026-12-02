import { describe, expect, it } from 'vitest';
import { freezeCompilerValue, freezeSnapshot } from '../frozen.js';

function snapshot<T>(value: T) {
  const result = freezeSnapshot(value);
  if (!result) throw new Error('Expected a supported snapshot');
  return result;
}

describe('compiler-owned snapshots', () => {
  it('shares certified immutable descendants while copying new ownership', () => {
    const source = { bindings: [{ name: 'buffer' }], wgsl: 'shared WGSL' };
    const first = snapshot(source);
    const second = snapshot({ ...first.value, deps: ['module'] });
    expect(first.value.bindings).not.toBe(source.bindings);
    expect(second.value.bindings).toBe(first.value.bindings);
    expect(Object.isFrozen(second.value.bindings[0])).toBe(true);
    Object.assign(source.bindings[0] ?? {}, { name: 'changed' });
    expect(second.value.bindings[0]?.name).toBe('buffer');
    expect(second.bytes).toBe(
      snapshot({ ...source, bindings: [{ name: 'buffer' }], deps: ['module'] }).bytes,
    );
  });

  it('owns repeated compiler outputs once and charges their retained containers once', () => {
    const binding = { name: 'buffer' };
    const result = snapshot({ direct: binding, scene: binding });
    expect(result.value.direct).toBe(result.value.scene);
    expect(result.value.direct).not.toBe(binding);
    expect(result.bytes).toBe(snapshot({ direct: binding }).bytes);
    const resaved = snapshot([result.value, result.value]);
    expect(resaved.value[0]).toBe(result.value);
    expect(resaved.bytes).toBe(snapshot([result.value]).bytes);
  });

  it('retains plain dictionary keys and prototypes under both cache policies', () => {
    const dictionary = Object.assign(Object.create(null), { name: 'source' });
    const source = { ['__proto__']: dictionary };
    for (const result of [snapshot(source).value, freezeCompilerValue(source)]) {
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      expect(Object.hasOwn(result ?? {}, '__proto__')).toBe(true);
      expect(Object.getPrototypeOf(result?.__proto__)).toBeNull();
      expect(result?.__proto__).not.toBe(dictionary);
      expect(result?.__proto__.name).toBe('source');
    }
  });

  it('does not trust a caller-frozen container or invoke accessors', () => {
    const mutable = { name: 'buffer' };
    const caller = Object.freeze({ mutable });
    const detached = snapshot(caller);
    mutable.name = 'changed';
    expect(detached.value.mutable.name).toBe('buffer');
    expect(detached.value).not.toBe(caller);
    let reads = 0;
    expect(
      freezeSnapshot({
        get value() {
          reads++;
          return 1;
        },
      }),
    ).toBeUndefined();
    expect(reads).toBe(0);
    const cycle: { value?: unknown } = {};
    cycle.value = cycle;
    expect(freezeSnapshot(cycle)).toBeUndefined();
  });
});
