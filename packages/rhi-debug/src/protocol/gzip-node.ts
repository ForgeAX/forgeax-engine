interface NodeZlib {
  gzipSync(bytes: Uint8Array): Uint8Array;
  gunzipSync(bytes: Uint8Array): Uint8Array;
}

const nodeZlib = (
  globalThis as {
    readonly process?: { readonly getBuiltinModule?: (id: string) => unknown };
  }
).process?.getBuiltinModule?.('node:zlib') as NodeZlib | undefined;

function requireNodeZlib(): NodeZlib {
  if (nodeZlib === undefined) {
    throw new Error('node:zlib is unavailable in this runtime; use the portable #tape-gzip entry');
  }
  return nodeZlib;
}

// Buffer.slice aliases storage. Preserve the portable codec's owned Uint8Array contract.
export function gzip(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(requireNodeZlib().gzipSync(bytes));
}

// The container decoder owns the one complete decompressed-byte copy.
export function ungzip(bytes: Uint8Array): Uint8Array {
  return requireNodeZlib().gunzipSync(bytes);
}
