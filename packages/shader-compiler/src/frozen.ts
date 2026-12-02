// Only snapshots certified here may share containers across later snapshots.
// Object.isFrozen alone does not prove that a caller's descendants are immutable.
const snapshots = new WeakSet<object>();

const unsupported = Symbol('unsupported compiler value');

function copyDataProperties(
  input: object,
  prototype: object | null,
  copy: (value: unknown) => unknown,
) {
  const output = Array.isArray(input) ? new Array(input.length) : Object.create(prototype);
  for (const key of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (typeof key !== 'string' || !descriptor || !('value' in descriptor)) return unsupported;
    if (!descriptor.enumerable) continue;
    const child = copy(descriptor.value);
    if (child === unsupported) return unsupported;
    if (key === '__proto__') Object.defineProperty(output, key, { enumerable: true, value: child });
    else output[key] = child;
  }
  snapshots.add(output);
  return Object.freeze(output) as object;
}

interface SnapshotSize {
  readonly strings: Set<string>;
  containers: number;
}

/** Detach compiler inputs and results without invoking getters or retaining caller-owned objects. */
export function freezeCompilerValue<T>(value: T, size?: SnapshotSize): T | undefined {
  // A null entry marks an ancestor. Completed entries preserve shared subtrees.
  const copies = new Map<object, object | null>();
  const copy = (input: unknown): unknown => {
    if (typeof input === 'string') {
      size?.strings.add(input);
      return input;
    }
    if (input === null || typeof input !== 'object') {
      return typeof input === 'function' || typeof input === 'symbol' || typeof input === 'bigint'
        ? unsupported
        : input;
    }
    if (!size && snapshots.has(input)) return input;
    const prototype = Object.getPrototypeOf(input);
    const array = Array.isArray(input);
    const previous = copies.get(input);
    if (previous) return previous;
    if (previous === null || (!array && prototype !== Object.prototype && prototype !== null))
      return unsupported;
    copies.set(input, null);
    if (size) size.containers++;
    const reusable = snapshots.has(input);
    if (reusable) {
      for (const child of Object.values(input)) copy(child);
      copies.set(input, input);
      return input;
    }
    const output = copyDataProperties(input, prototype, copy);
    if (output !== unsupported) copies.set(input, output);
    return output;
  };
  const snapshot = copy(value);
  return snapshot === unsupported ? undefined : (snapshot as T);
}

/** Charge distinct retained strings and containers when admitting a bounded cache entry. */
export function freezeSnapshot<T>(value: T): { value: T; bytes: number } | undefined {
  const size: SnapshotSize = { strings: new Set(), containers: 0 };
  const snapshot = freezeCompilerValue(value, size);
  if (snapshot === undefined && value !== undefined) return undefined;
  let bytes = size.containers * 64;
  for (const text of size.strings) bytes += text.length * 2;
  return { value: snapshot as T, bytes };
}
