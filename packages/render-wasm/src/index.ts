// packages/render-wasm/src/index.ts — ensureReady singleton wrapper (plan-strategy D-P3 /
// research F-4).
//
// SSOT for wasm init across all consumers (@forgeax/engine-render-kernel + @forgeax/engine-naga).
// The single-Promise cache + null-reset-on-rejection semantics is required so that:
//
// 1. Multiple thin shells calling ensureReady() concurrently share one wasm instance
//    (charter proposition 6 Idempotency: reference equality across calls).
// 2. The wasm boundary is crossed exactly once per page lifecycle — a second call
//    after success returns the same wasm namespace without re-running init().
// 3. A transient init failure (e.g. fetch jitter) null-resets the cached Promise;
//    subsequent calls re-attempt _loadWasm() (charter proposition 4 explicit failure:
//    the original error is surfaced on each attempt, but the caller may retry).
//
// Browser assets are resolved as URLs relative to this package entry. The raw
// glue bytes are a build-produced dist asset, so browser verification does not
// depend on a bundler's module-response format. Node reads the same asset from
// disk before initializing the statically imported wasm-bindgen module.

import init, * as wasm from '../pkg/render_wasm.js';

/**
 * The typed wasm namespace surface (camelCase per wasm-bindgen `js_name` rewrites).
 *
 * Consumers (@forgeax/engine-render-kernel / @forgeax/engine-naga) destructure or call
 * methods directly: `await wasm.createWasmWgpuKernelForCanvas(...)`,
 * `const parsed = wasm.parse(source)`, etc.
 */
export type WgpuWasm = typeof wasm;

interface LoadedWasm {
  readonly wasm: WgpuWasm;
  readonly compilerFingerprint: string;
}

/** One load owns both native execution and its verified identity. */
interface WasmLoad {
  readonly loaded: Promise<LoadedWasm>;
  readonly ready: Promise<WgpuWasm>;
}

/** @internal */
let _instance: WasmLoad | null = null;

/**
 * Initialise the merged wgpu + naga wasm module (or return the cached instance).
 *
 * Idempotent: N calls return the same Promise reference. The Promise resolves to
 * the same wasm namespace reference across N awaits (charter proposition 6).
 *
 * Null-reset on transient failure: if the underlying `init(wasmUrl)` rejects,
 * the cached Promise is cleared (set to null) so the next call retries
 * `_loadWasm()` (charter proposition 4 explicit failure; transient errors such
 * as fetch jitter are recoverable by the caller without manual reset).
 */
// Avoid @types/node devDep (mirror @forgeax/engine-math + @forgeax/engine-shader-compiler strategy).
// The process value on globalThis is fetched via an unknown bridge; runtime detection
// plus the dynamic import('node:*') module id are transparent to ts-strict.
interface NodeProcessLike {
  readonly versions?: { readonly node?: string };
}
interface NodeFsLike {
  readFile(path: string): Promise<Uint8Array>;
}
interface NodeUrlLike {
  fileURLToPath(url: URL): string;
}

interface WasmProvenance {
  readonly schemaVersion: 'wgpu-wasm-provenance/1';
  readonly sourceContentKey: string;
  readonly artifactSha256: string;
  readonly artifactBytes: number;
  readonly glueSha256: string;
  readonly glueBytes: number;
  readonly toolchain: Readonly<Record<string, string>>;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly compilerFingerprint: string;
}

interface NodeCryptoLike {
  createHash(name: string): {
    update(value: Uint8Array | string): {
      digest(encoding: 'hex'): string;
    };
  };
}

function rotr(bits: number, value: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function u32(values: Uint32Array, index: number): number {
  return values[index] ?? 0;
}

/** SHA-256 for pages where `crypto.subtle` is absent, such as plain HTTP. */
function sha256HexBytes(bytes: Uint8Array): string {
  const k = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const bitLength = bytes.length * 8;
  const paddedLength = (bytes.length + 9 + 63) & ~63;
  const data = new Uint8Array(paddedLength);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 4294967296), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1)
      words[index] = view.getUint32(offset + index * 4, false);
    for (let index = 16; index < 64; index += 1) {
      const older = u32(words, index - 15);
      const recent = u32(words, index - 2);
      const s0 = rotr(7, older) ^ rotr(18, older) ^ (older >>> 3);
      const s1 = rotr(17, recent) ^ rotr(19, recent) ^ (recent >>> 10);
      words[index] = (u32(words, index - 16) + s0 + u32(words, index - 7) + s1) | 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const choice = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + choice + u32(k, index) + u32(words, index)) | 0;
      const s0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + majority) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }
  const digest = new Uint8Array(32);
  const digestView = new DataView(digest.buffer);
  const state = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let index = 0; index < state.length; index += 1)
    digestView.setUint32(index * 4, state[index] ?? 0, false);
  return [...digest].map((value) => value.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle !== undefined) {
    const digest = await subtle.digest('SHA-256', bytes as unknown as BufferSource);
    return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
  }
  const proc = (globalThis as unknown as { process?: NodeProcessLike }).process;
  if (typeof proc?.versions?.node === 'string') {
    const cryptoModuleId = 'node:crypto';
    const crypto = (await import(/* @vite-ignore */ cryptoModuleId)) as unknown as NodeCryptoLike;
    return crypto.createHash('sha256').update(bytes).digest('hex');
  }
  return sha256HexBytes(bytes);
}

function provenanceFingerprintInput(manifest: WasmProvenance): string {
  return JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    sourceContentKey: manifest.sourceContentKey,
    artifactSha256: manifest.artifactSha256,
    glueSha256: manifest.glueSha256,
    toolchain: manifest.toolchain,
    dependencies: manifest.dependencies,
  });
}

async function verifyProvenance(
  manifestBytes: Uint8Array,
  artifactBytes: Uint8Array,
  glueBytes: Uint8Array,
): Promise<WasmProvenance> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(manifestBytes));
  } catch {
    throw new Error('render-wasm provenance manifest is not valid JSON');
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as { schemaVersion?: unknown }).schemaVersion !== 'wgpu-wasm-provenance/1'
  ) {
    throw new Error('render-wasm provenance manifest has an unsupported schemaVersion');
  }
  const manifest = parsed as WasmProvenance;
  const artifactSha256 = await sha256Hex(artifactBytes);
  const glueSha256 = await sha256Hex(glueBytes);
  if (
    artifactSha256 !== manifest.artifactSha256 ||
    artifactBytes.byteLength !== manifest.artifactBytes
  ) {
    throw new Error('render-wasm artifact bytes do not match provenance manifest');
  }
  if (glueSha256 !== manifest.glueSha256 || glueBytes.byteLength !== manifest.glueBytes) {
    throw new Error('render-wasm glue bytes do not match provenance manifest');
  }
  const fingerprint = `sha256-${await sha256Hex(
    new TextEncoder().encode(provenanceFingerprintInput(manifest)),
  )}`;
  if (fingerprint !== manifest.compilerFingerprint) {
    throw new Error('render-wasm compiler fingerprint does not match provenance manifest');
  }
  return manifest;
}

/**
 * Reads one payload file. A bundler may inline a small one as a data URL on any host, so that
 * form is decoded first; otherwise Node reads the module-relative file through `readFile` and a
 * browser fetches it.
 */
async function readPayload(
  path: URL,
  description: string,
  readFile: ((path: URL) => Promise<Uint8Array>) | undefined,
): Promise<Uint8Array> {
  if (path.protocol === 'data:') {
    // Decoded directly instead of asking the host's connect-src policy to permit a data: fetch.
    const comma = path.href.indexOf(',');
    if (comma < 0) throw new Error(`render-wasm ${description} data URL is malformed`);
    const payload = decodeURIComponent(path.href.slice(comma + 1));
    return path.href.slice(0, comma).toLowerCase().endsWith(';base64')
      ? Uint8Array.from(atob(payload), (value) => value.charCodeAt(0))
      : new TextEncoder().encode(payload);
  }
  if (readFile !== undefined) return readFile(path);
  const response = await fetch(path);
  if (!response.ok) throw new Error(`render-wasm ${description} could not be fetched`);
  return new Uint8Array(await response.arrayBuffer());
}

async function _loadWasm(): Promise<LoadedWasm> {
  // Node when process.versions.node exists. Every host verifies the same module-relative
  // WASM, manifest and raw-glue bytes before init().
  const proc = (globalThis as unknown as { process?: NodeProcessLike }).process;
  const isNode = typeof proc?.versions?.node === 'string';

  // Reach packages/render-wasm/pkg/render_wasm_bg.wasm relative to this module
  // (src/index.ts during vitest; dist/index.mjs after tsup build — both sit
  // one directory up from pkg/). The verified glue copy is emitted into dist/;
  // `../dist` resolves there from both source and built package entries.
  const wasmPath = new URL('../pkg/render_wasm_bg.wasm', import.meta.url);
  const manifestPath = new URL('../pkg/provenance.json', import.meta.url);
  const glueBytesPath = new URL('../dist/render_wasm_glue.bytes', import.meta.url);

  let readFile: ((path: URL) => Promise<Uint8Array>) | undefined;
  if (isNode) {
    // Dynamic imports via string literals avoid triggering missing @types/node
    // errors during ts static resolution.
    const fsModuleId = 'node:fs/promises';
    const urlModuleId = 'node:url';
    const fs = (await import(/* @vite-ignore */ fsModuleId)) as NodeFsLike;
    const url = (await import(/* @vite-ignore */ urlModuleId)) as NodeUrlLike;
    readFile = async (path) => {
      try {
        return await fs.readFile(url.fileURLToPath(path));
      } catch (missing) {
        // A browser bundle refers to its assets by root-absolute URL ('/assets/<name>'). Run
        // by Node that is a path at the filesystem root; the file sits beside this module.
        const name = path.pathname.slice(path.pathname.lastIndexOf('/') + 1);
        const beside = new URL(name, import.meta.url);
        if (beside.href === path.href) throw missing;
        try {
          return await fs.readFile(url.fileURLToPath(beside));
        } catch {
          throw missing;
        }
      }
    };
  }
  const [manifestBytes, wasmBytes, glueBytes] = await Promise.all([
    readPayload(manifestPath, 'provenance manifest', readFile),
    readPayload(wasmPath, 'artifact bytes', readFile),
    readPayload(glueBytesPath, 'glue bytes', readFile),
  ]);
  const provenance = await verifyProvenance(manifestBytes, wasmBytes, glueBytes);
  await init({ module_or_path: wasmBytes });
  return { wasm: wasm as WgpuWasm, compilerFingerprint: provenance.compilerFingerprint };
}

function currentLoad(): WasmLoad {
  if (!_instance) {
    const loaded: Promise<LoadedWasm> = _loadWasm().catch((e: unknown) => {
      if (_instance === owner) _instance = null;
      throw e;
    });
    const ready = loaded.then((value) => value.wasm);
    // Identity-only callers observe loaded. Preserve ready's rejection for
    // execution callers without an unobserved derived-Promise rejection.
    void ready.catch(() => {});
    const owner: WasmLoad = { loaded, ready };
    _instance = owner;
  }
  return _instance;
}

export const ensureReady = (): Promise<WgpuWasm> => currentLoad().ready;

/** Identity of the successfully initialized native compiler, never a disk-only claim. */
export const getCompilerFingerprint = async (): Promise<string> =>
  (await currentLoad().loaded).compilerFingerprint;
