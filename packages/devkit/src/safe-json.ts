function safeJsonPrimitive(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  const kind = typeof value;
  if (kind === 'boolean' || kind === 'string') return value;
  if (kind === 'number') {
    return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : String(value);
  }
  if (kind === 'bigint') return value.toString();
  if (kind === 'function') {
    const name = (value as { readonly name?: string }).name;
    return name ? `[Function: ${name}]` : '[Function]';
  }
  return String(value);
}

function safeJsonCollection(
  obj: object,
  seen: WeakSet<object>,
  depth: number,
): { readonly handled: true; readonly value: unknown } | { readonly handled: false } {
  if (ArrayBuffer.isView(obj)) {
    const view =
      obj instanceof DataView
        ? new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength)
        : (obj as unknown as ArrayLike<unknown>);
    const limit = Math.min(view.length, 4_096);
    const out = new Array<unknown>(limit);
    for (let i = 0; i < limit; i++) out[i] = safeJsonValue(view[i], seen, depth + 1);
    if (view.length > 4_096) out.push(`... (+${view.length - 4_096} more)`);
    return { handled: true, value: out };
  }
  if (Array.isArray(obj)) {
    const out = new Array<unknown>(obj.length);
    for (let i = 0; i < obj.length; i++)
      out[i] = i in obj ? safeJsonValue(obj[i], seen, depth + 1) : null;
    return { handled: true, value: out };
  }
  if (obj instanceof Set) {
    const out: unknown[] = [];
    for (const item of obj) out.push(safeJsonValue(item, seen, depth + 1));
    return { handled: true, value: out };
  }
  if (obj instanceof Map) {
    const out: [unknown, unknown][] = [];
    for (const [k, v] of obj.entries())
      out.push([safeJsonValue(k, seen, depth + 1), safeJsonValue(v, seen, depth + 1)]);
    return { handled: true, value: out };
  }
  return { handled: false };
}

function safeJsonObject(obj: object, seen: WeakSet<object>, depth: number): unknown {
  if (obj instanceof Date) return Number.isFinite(obj.getTime()) ? obj.toISOString() : null;
  if (obj instanceof RegExp) return String(obj);
  if (obj instanceof Error) {
    return {
      name: obj.name,
      message: obj.message,
      ...(typeof obj.stack === 'string' ? { stack: obj.stack } : {}),
    };
  }
  const collection = safeJsonCollection(obj, seen, depth);
  if (collection.handled) return collection.value;
  const withToJson = obj as { toJSON?: () => unknown };
  if (typeof withToJson.toJSON === 'function') {
    try {
      const serialized = withToJson.toJSON();
      if (serialized !== obj) return safeJsonValue(serialized, seen, depth + 1);
    } catch {
      // Fall back to own enumerable properties.
    }
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(obj)) {
    if (entry !== undefined) out[key] = safeJsonValue(entry, seen, depth + 1);
  }
  return out;
}

/**
 * Convert arbitrary JavaScript values (including `undefined`, `BigInt`, typed
 * arrays, `Map`, `Set`, non-finite numbers, `Error`, and circular references)
 * into plain JSON-safe values so `dev eval` and tool results never crash with
 * `script-result-unserializable` or `JSON.parse(undefined)`.
 */
export function safeJsonValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): unknown {
  if (value === null || typeof value !== 'object') return safeJsonPrimitive(value);
  if (depth >= 16) return Array.isArray(value) ? `[Array(${value.length})]` : '[MaxDepth]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    return safeJsonObject(value, seen, depth);
  } finally {
    seen.delete(value);
  }
}
