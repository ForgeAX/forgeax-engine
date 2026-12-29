// Shared singleton loader and SHA-256 provenance verifier for every render-wasm variant.
//
// Each thin entry module (index.ts, webgpu.ts, webgl2.ts, composer.ts) imports its own
// wasm-bindgen glue statically and passes literal `new URL(..., import.meta.url)` asset
// paths so bundlers (Vite/Rolldown) emit and code-split each variant independently.

export interface WasmProvenance {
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

export interface WasmAssetPaths {
  readonly label: string;
  readonly wasmUrl: () => URL;
  readonly manifestUrl: () => URL;
  readonly glueBytesUrl: () => URL;
  readonly moduleUrl: string;
}

export interface WasmSingletonLoader<TWasm> {
  readonly ensureReady: () => Promise<TWasm>;
  readonly getCompilerFingerprint: () => Promise<string>;
}

interface LoadedWasm<TWasm> {
  readonly wasm: TWasm;
  readonly compilerFingerprint: string;
}

interface WasmLoad<TWasm> {
  readonly loaded: Promise<LoadedWasm<TWasm>>;
  readonly ready: Promise<TWasm>;
}

// Avoid @types/node devDep (mirror @forgeax/engine-math + @forgeax/engine-shader-compiler strategy).
interface NodeProcessLike {
  readonly versions?: { readonly node?: string };
}
interface NodeFsLike {
  readFile(path: string): Promise<Uint8Array>;
}
interface NodeUrlLike {
  fileURLToPath(url: URL): string;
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
  label: string,
  manifestBytes: Uint8Array,
  artifactBytes: Uint8Array,
  glueBytes: Uint8Array,
): Promise<WasmProvenance> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(manifestBytes));
  } catch {
    throw new Error(`${label} provenance manifest is not valid JSON`);
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as { schemaVersion?: unknown }).schemaVersion !== 'wgpu-wasm-provenance/1'
  ) {
    throw new Error(`${label} provenance manifest has an unsupported schemaVersion`);
  }
  const manifest = parsed as WasmProvenance;
  const artifactSha256 = await sha256Hex(artifactBytes);
  const glueSha256 = await sha256Hex(glueBytes);
  if (
    artifactSha256 !== manifest.artifactSha256 ||
    artifactBytes.byteLength !== manifest.artifactBytes
  ) {
    throw new Error(`${label} artifact bytes do not match provenance manifest`);
  }
  if (glueSha256 !== manifest.glueSha256 || glueBytes.byteLength !== manifest.glueBytes) {
    throw new Error(`${label} glue bytes do not match provenance manifest`);
  }
  const fingerprint = `sha256-${await sha256Hex(
    new TextEncoder().encode(provenanceFingerprintInput(manifest)),
  )}`;
  if (fingerprint !== manifest.compilerFingerprint) {
    throw new Error(`${label} compiler fingerprint does not match provenance manifest`);
  }
  return manifest;
}

/**
 * Reads one payload file. A bundler may inline a small one as a data URL on any host, so that
 * form is decoded first; otherwise Node reads the module-relative file through `readFile` and a
 * browser fetches it.
 */
async function readPayload(
  label: string,
  path: URL,
  description: string,
  readFile: ((path: URL) => Promise<Uint8Array>) | undefined,
): Promise<Uint8Array> {
  if (path.protocol === 'data:') {
    const comma = path.href.indexOf(',');
    if (comma < 0) throw new Error(`${label} ${description} data URL is malformed`);
    const payload = decodeURIComponent(path.href.slice(comma + 1));
    return path.href.slice(0, comma).toLowerCase().endsWith(';base64')
      ? Uint8Array.from(atob(payload), (value) => value.charCodeAt(0))
      : new TextEncoder().encode(payload);
  }
  if (readFile !== undefined) return readFile(path);
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${label} ${description} could not be fetched`);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Creates an idempotent singleton loader with null-reset-on-failure for one render-wasm variant.
 */
export function createWasmLoader<TWasm>(
  paths: WasmAssetPaths,
  init: (input: { module_or_path: Uint8Array }) => Promise<unknown>,
  wasm: TWasm,
): WasmSingletonLoader<TWasm> {
  let instance: WasmLoad<TWasm> | null = null;

  async function loadWasm(): Promise<LoadedWasm<TWasm>> {
    const proc = (globalThis as unknown as { process?: NodeProcessLike }).process;
    const isNode = typeof proc?.versions?.node === 'string';
    const wasmPath = paths.wasmUrl();
    const manifestPath = paths.manifestUrl();
    const glueBytesPath = paths.glueBytesUrl();

    let readFile: ((path: URL) => Promise<Uint8Array>) | undefined;
    if (isNode) {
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
          const beside = new URL(name, paths.moduleUrl);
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
      readPayload(paths.label, manifestPath, 'provenance manifest', readFile),
      readPayload(paths.label, wasmPath, 'artifact bytes', readFile),
      readPayload(paths.label, glueBytesPath, 'glue bytes', readFile),
    ]);
    const provenance = await verifyProvenance(paths.label, manifestBytes, wasmBytes, glueBytes);
    await init({ module_or_path: wasmBytes });
    return { wasm, compilerFingerprint: provenance.compilerFingerprint };
  }

  function currentLoad(): WasmLoad<TWasm> {
    if (!instance) {
      const loaded: Promise<LoadedWasm<TWasm>> = loadWasm().catch((e: unknown) => {
        if (instance === owner) instance = null;
        throw e;
      });
      const ready = loaded.then((value) => value.wasm);
      // Identity-only callers observe loaded. Preserve ready's rejection for
      // execution callers without an unobserved derived-Promise rejection.
      void ready.catch(() => {});
      const owner: WasmLoad<TWasm> = { loaded, ready };
      instance = owner;
    }
    return instance;
  }

  return {
    ensureReady: () => currentLoad().ready,
    getCompilerFingerprint: async () => (await currentLoad().loaded).compilerFingerprint,
  };
}
