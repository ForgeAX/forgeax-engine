export function sameValue(
  left: unknown,
  right: unknown,
  ignore?: ReadonlySet<string>,
  proven?: Map<object, object>,
): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null)
    return false;
  if (ArrayBuffer.isView(left) || ArrayBuffer.isView(right)) return sameViews(left, right);
  if (left instanceof ArrayBuffer || right instanceof ArrayBuffer)
    return (
      left instanceof ArrayBuffer &&
      right instanceof ArrayBuffer &&
      sameBytes(new Uint8Array(left), new Uint8Array(right))
    );
  if (proven?.get(right) === left) return true;
  const equal =
    Array.isArray(left) || Array.isArray(right)
      ? sameArray(left, right, proven)
      : left instanceof Map || right instanceof Map
        ? sameMap(left, right, proven)
        : sameRecord(
            left as Record<string, unknown>,
            right as Record<string, unknown>,
            ignore,
            proven,
          );
  if (equal && ignore === undefined) proven?.set(right, left);
  return equal;
}
function sameViews(left: object, right: object): boolean {
  if (!ArrayBuffer.isView(left) || !ArrayBuffer.isView(right)) return false;
  return sameBytes(
    new Uint8Array(left.buffer, left.byteOffset, left.byteLength),
    new Uint8Array(right.buffer, right.byteOffset, right.byteLength),
  );
}
function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.length; index += 1)
    if (left[index] !== right[index]) return false;
  return true;
}
function sameArray(left: object, right: object, proven: Map<object, object> | undefined): boolean {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1)
    if (!sameValue(left[index], right[index], undefined, proven)) return false;
  return true;
}
function sameMap(left: object, right: object, proven: Map<object, object> | undefined): boolean {
  if (!(left instanceof Map) || !(right instanceof Map) || left.size !== right.size) return false;
  for (const [key, value] of left)
    if (!right.has(key) || !sameValue(value, right.get(key), undefined, proven)) return false;
  return true;
}
function sameRecord(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  ignore: ReadonlySet<string> | undefined,
  proven: Map<object, object> | undefined,
): boolean {
  let count = 0;
  for (const key in left) {
    if (!Object.hasOwn(left, key) || ignore?.has(key) === true) continue;
    count += 1;
    if (!Object.hasOwn(right, key) || !sameValue(left[key], right[key], undefined, proven))
      return false;
  }
  for (const key in right) if (Object.hasOwn(right, key) && ignore?.has(key) !== true) count -= 1;
  return count === 0;
}
