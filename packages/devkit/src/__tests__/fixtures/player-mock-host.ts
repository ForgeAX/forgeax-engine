import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deserialize, serialize } from 'node:v8';

interface AbiFunction {
  readonly name: string;
  readonly returns: string;
}

const camel = (name: string) =>
  name.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());

/**
 * A stand-in for the Player's host globals, driven by the ABI schema: every
 * function exists and returns a zero value of its declared type. It proves that
 * a built entry is wired to the host contract. It is not a renderer and no
 * result from it is device evidence.
 */
export function installMockPlayerHost(gameRoot: string, schemaPath: string) {
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as {
    readonly abiVersion: number;
    readonly functions: readonly AbiFunction[];
    readonly batchProtocols: {
      readonly events: { readonly opcodes: Readonly<Record<string, number>> };
    };
  };
  // The generator records the hash it derived from this schema beside the bindings.
  const hash = /ABI_HASH: (0x[0-9a-f]+)/.exec(
    readFileSync(resolve(schemaPath, '../../src/abi-meta.generated.ts'), 'utf8'),
  )?.[1];
  if (hash === undefined) throw new Error('The generated ABI metadata has no hash');
  const opcodes = schema.batchProtocols.events.opcodes;
  const calls = new Map<string, number>();
  const data = new Map<string, Uint8Array>();
  const queued: number[] = [];
  let handle = 100n;
  let id = 0;
  let exitRequests = 0;
  const zero = (type: string): unknown => {
    if (type === 'u64') return ++handle;
    if (type === 'u32') return ++id;
    if (type === 'i32' || type === 'f64') return 0;
    if (type === 'bool') return true;
    if (type === 'str') return '{}';
    if (type === 'bytes' || type === 'owned_bytes') return new Uint8Array(0);
    return undefined;
  };
  const host: Record<string, unknown> = { abiVersion: schema.abiVersion, abiHash: BigInt(hash) };
  for (const fn of schema.functions) {
    const name = camel(fn.name);
    host[name] = () => {
      calls.set(name, (calls.get(name) ?? 0) + 1);
      return zero(fn.returns);
    };
  }
  const counted =
    <Args extends unknown[], Value>(name: string, run: (...args: Args) => Value) =>
    (...args: Args): Value => {
      calls.set(name, (calls.get(name) ?? 0) + 1);
      return run(...args);
    };
  const eventBatch = (kinds: readonly number[]) => {
    const bytes = new Uint8Array(9 + kinds.length * 5);
    bytes.set([0x46, 0x58, 0x45, 0x31, 1]);
    new DataView(bytes.buffer).setUint32(5, kinds.length, true);
    kinds.forEach((kind, index) => {
      bytes[9 + index * 5] = kind;
    });
    return bytes;
  };
  Object.assign(host, {
    runtimeVersion: () => 'forgeax-native-runtime/mock',
    runtimeFeaturesJson: () => '{"render":true}',
    ioReadAsset: counted('ioReadAsset', (path: string) => {
      const bytes = readFileSync(resolve(gameRoot, path));
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice();
    }),
    ioAssetExists: counted('ioAssetExists', (path: string) => existsSync(resolve(gameRoot, path))),
    ioReadData: counted('ioReadData', (path: string) => {
      const bytes = data.get(path);
      if (bytes === undefined) throw new Error(`missing data: ${path}`);
      return bytes.slice();
    }),
    ioWriteDataAtomic: counted('ioWriteDataAtomic', (path: string, bytes: Uint8Array) => {
      data.set(path, bytes.slice());
    }),
    ioDeleteData: counted('ioDeleteData', (path: string) => data.delete(path)),
    ioListDataJson: () => '[]',
    kernelWindowFactsJson: () =>
      JSON.stringify({
        width: 1280,
        height: 720,
        scaleFactor: 1,
        visible: true,
        fullscreen: false,
      }),
    kernelStatsJson: () => JSON.stringify({ surfaceFormat: 'bgra8unorm', adapterName: 'mock' }),
    kernelRequestRedraw: counted('kernelRequestRedraw', () => {
      queued.push(opcodes.REDRAW as number);
    }),
    kernelPollWindowEvents: counted('kernelPollWindowEvents', () => eventBatch(queued.splice(0))),
  });
  const globals = globalThis as Record<string, unknown>;
  const previous = {
    native: globals.__forgeaxNative,
    host: globals.__forgeaxHost,
    serialize: globals.__v8Serialize,
    deserialize: globals.__v8Deserialize,
  };
  globals.__forgeaxNative = host;
  globals.__forgeaxHost = {
    platform: 'darwin',
    arch: 'arm64',
    hardwareConcurrency: 4,
    nowMs: () => performance.now(),
    getRandomValues: (target: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(target),
    requestExit: () => {
      exitRequests++;
    },
    spawnWorker: () => {
      throw new Error('The mock Player host has no workers');
    },
  };
  globals.__v8Serialize = (value: unknown) => new Uint8Array(serialize(value));
  globals.__v8Deserialize = (bytes: Uint8Array) => deserialize(bytes);
  return {
    calls: (name: string) => calls.get(name) ?? 0,
    callNames: () => [...calls.keys()].sort(),
    data,
    exitRequests: () => exitRequests,
    requestClose: () => void queued.push(opcodes.CLOSE_REQUESTED as number),
    restore() {
      globals.__forgeaxNative = previous.native;
      globals.__forgeaxHost = previous.host;
      globals.__v8Serialize = previous.serialize;
      globals.__v8Deserialize = previous.deserialize;
    },
  };
}
