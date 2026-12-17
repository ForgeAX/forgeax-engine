// End-to-end smoke test for ForgeAX Layer 2 V8 Host (`forgeax-v8-host`).
import {
  EXPECTED_ABI_HASH,
  EXPECTED_ABI_VERSION,
  assert,
  encodeFxc2FillRectBatch,
} from './smoke_helper.mjs';

const native = globalThis.__forgeaxNative;
const host = globalThis.__forgeaxHost;

const t0 = performance.now();
console.log(
  `[smoke] V8=${host.v8Version} platform=${host.platform} arch=${host.arch} cores=${host.hardwareConcurrency}`,
);

// ---------------------------------------------------------------------------
// 1. ABI Hash + runtimeVersion + runtimeFeaturesJson + core Web primitives
// ---------------------------------------------------------------------------
assert(native && host, '__forgeaxNative and __forgeaxHost must exist');
assert(
  native.abiHash === EXPECTED_ABI_HASH,
  `ABI hash mismatch: got ${native.abiHash}, expected ${EXPECTED_ABI_HASH}`,
);
assert(
  native.abiVersion === EXPECTED_ABI_VERSION,
  `ABI version mismatch: got ${native.abiVersion}`,
);

const runtimeVer = native.runtimeVersion();
const features = JSON.parse(native.runtimeFeaturesJson());
assert(typeof runtimeVer === 'string' && runtimeVer.length > 0, 'runtimeVersion non-empty');
assert(Array.isArray(features) || typeof features === 'object', 'runtimeFeaturesJson parses');

// Verify CSPRNG + microtasks + timers
const rnd = new Uint8Array(16);
crypto.getRandomValues(rnd);
assert(rnd.some((b) => b !== 0), 'crypto.getRandomValues must produce non-zero entropy');

let microtaskRan = false;
queueMicrotask(() => {
  microtaskRan = true;
});
await new Promise((resolve) => setTimeout(resolve, 5));
assert(microtaskRan, 'queueMicrotask and setTimeout must execute');

// Verify dynamic import() + import.meta.url
assert(typeof import.meta.url === 'string' && import.meta.url.includes('smoke.mjs'), 'import.meta.url set');
const dynMod = await import('./smoke_helper.mjs');
assert(dynMod.EXPECTED_ABI_HASH === EXPECTED_ABI_HASH, 'dynamic import() resolves cached module');

console.log(`[1/6 PASS] ABI=0x${native.abiHash.toString(16)} runtimeVersion=${runtimeVer} features=${JSON.stringify(features)}`);

// ---------------------------------------------------------------------------
// 2. Canvas2D + FXC2 batch + Zero-copy External BackingStore pixel verification
// ---------------------------------------------------------------------------
const canvas = native.canvas2dCreate(32, 32);
assert(typeof canvas === 'bigint' && canvas > 0n, 'canvas2dCreate returned valid handle');

// Paint a 16x16 solid orange-red rectangle rgb(220, 64, 32) at (4, 4)
const batch = encodeFxc2FillRectBatch('rgba(220, 64, 32, 1)', 4, 4, 16, 16);
const rev = native.canvas2dFlushCommands(canvas, batch);
assert(typeof rev === 'bigint' && rev >= 1n, `canvas2dFlushCommands returned revision ${rev}`);

const pixels = native.canvas2dGetImageData(canvas, 0, 0, 32, 32);
assert(pixels instanceof Uint8Array, 'canvas2dGetImageData returns Uint8Array');
assert(pixels.byteLength === 32 * 32 * 4, `expected 4096 bytes, got ${pixels.byteLength}`);

// Sample inside rect (10, 10)
const insideOff = (10 * 32 + 10) * 4;
const [rIn, gIn, bIn, aIn] = [
  pixels[insideOff],
  pixels[insideOff + 1],
  pixels[insideOff + 2],
  pixels[insideOff + 3],
];
assert(rIn === 220 && gIn === 64 && bIn === 32 && aIn === 255,
  `expected painted pixel (220,64,32,255), got (${rIn},${gIn},${bIn},${aIn})`);

// Sample outside rect (0, 0)
const [rOut, gOut, bOut, aOut] = [pixels[0], pixels[1], pixels[2], pixels[3]];
assert(rOut === 0 && gOut === 0 && bOut === 0 && aOut === 0,
  `expected transparent pixel (0,0,0,0), got (${rOut},${gOut},${bOut},${aOut})`);

native.canvas2dDispose(canvas);
console.log(`[2/6 PASS] Canvas2D FXC2 flush rev=${rev} inside=(${rIn},${gIn},${bIn},${aIn}) outside=(${rOut},${gOut},${bOut},${aOut})`);

// ---------------------------------------------------------------------------
// 3. Layer 1 System IO (mount asset/data root, atomic write/read, gzip roundtrip)
// ---------------------------------------------------------------------------
const scriptDir = import.meta.url.replace(/^file:\/\//, '').replace(/\/[^/]+$/, '');
const tmpDataRoot = `${scriptDir}/../build/smoke-data`;

native.ioMountAssetRoot(scriptDir);
assert(native.ioAssetExists('smoke.mjs') === true, 'ioAssetExists finds smoke.mjs');
const assetBytes = native.ioReadAsset('smoke_helper.mjs');
assert(assetBytes instanceof Uint8Array && assetBytes.byteLength > 100, 'ioReadAsset reads smoke_helper.mjs');

native.ioMountDataRoot(tmpDataRoot);
const payloadText = 'ForgeAX Layer 2 V8 Host atomic persistence + gzip payload! '.repeat(32);
const payloadBytes = new TextEncoder().encode(payloadText);

native.ioWriteDataAtomic('saves/slot1.bin', payloadBytes);
const readBack = native.ioReadData('saves/slot1.bin');
assert(readBack.byteLength === payloadBytes.byteLength, 'ioReadData byteLength matches');
for (let i = 0; i < payloadBytes.byteLength; i++) {
  if (readBack[i] !== payloadBytes[i]) {
    throw new Error(`ioReadData mismatch at byte ${i}`);
  }
}

const compressed = native.ioGzipCompress(payloadBytes);
assert(compressed.byteLength > 0 && compressed.byteLength < payloadBytes.byteLength,
  `gzip should shrink repetitive payload (${compressed.byteLength} < ${payloadBytes.byteLength})`);
const decompressed = native.ioGzipDecompress(compressed);
assert(new TextDecoder().decode(decompressed) === payloadText, 'gzip decompress roundtrip matches');

const deleted = native.ioDeleteData('saves/slot1.bin');
assert(deleted === true, 'ioDeleteData returns true');
console.log(`[3/6 PASS] IO VFS + atomic write/read (${payloadBytes.byteLength}B) + gzip (${compressed.byteLength}B)`);

// ---------------------------------------------------------------------------
// 4. __v8Serialize / __v8Deserialize lossless roundtrip (Float32Array + Uint8Array)
// ---------------------------------------------------------------------------
const f32 = new Float32Array([1.25, -3.5, Math.PI, 0.0, 42.75]);
const u8 = new Uint8Array([0, 1, 127, 128, 254, 255]);
const complexPayload = {
  tag: 'v8-serializer-roundtrip',
  big: 0xea52024f6818f20fn,
  f32,
  u8,
  nested: { ok: true, list: [1, 2, 3] },
  map: new Map([['k', 99]]),
};
const serialized = globalThis.__v8Serialize(complexPayload);
assert(serialized instanceof Uint8Array && serialized.byteLength > 0, '__v8Serialize returns Uint8Array');
const deserialized = globalThis.__v8Deserialize(serialized);

assert(deserialized.tag === complexPayload.tag, 'tag preserved');
assert(deserialized.big === complexPayload.big, 'BigInt preserved');
assert(deserialized.f32 instanceof Float32Array && deserialized.f32.length === f32.length, 'Float32Array type/length preserved');
for (let i = 0; i < f32.length; i++) {
  assert(Object.is(deserialized.f32[i], f32[i]), `Float32Array[${i}] exact match`);
}
assert(deserialized.u8 instanceof Uint8Array && deserialized.u8.length === u8.length, 'Uint8Array type/length preserved');
for (let i = 0; i < u8.length; i++) {
  assert(deserialized.u8[i] === u8[i], `Uint8Array[${i}] exact match`);
}
assert(deserialized.map instanceof Map && deserialized.map.get('k') === 99, 'Map preserved');
console.log(`[4/6 PASS] __v8Serialize/__v8Deserialize lossless roundtrip (${serialized.byteLength}B)`);

// ---------------------------------------------------------------------------
// 5. Multi-Isolate Worker: background Isolate Canvas2D + postMessage roundtrip
// ---------------------------------------------------------------------------
const workerSource = `
  const n = globalThis.__forgeaxNative;
  const h = globalThis.__forgeaxHost;
  self.onmessage = (ev) => {
    const { width, height, batch } = ev.data;
    const isWorker = h.isWorker === true;
    const kernelHidden = typeof n.kernelCreate === 'undefined';
    const c = n.canvas2dCreate(width, height);
    const rev = n.canvas2dFlushCommands(c, batch);
    const rgba = n.canvas2dGetImageData(c, 0, 0, width, height);
    // Copy into plain JS-owned Uint8Array before disposing canvas
    const copy = new Uint8Array(rgba.byteLength);
    copy.set(rgba);
    n.canvas2dDispose(c);
    self.postMessage({
      isWorker,
      kernelHidden,
      abiHash: n.abiHash,
      rev,
      rgba: copy,
      weights: new Float32Array([0.25, 0.5, 0.75]),
    });
  };
`;

const worker = host.spawnWorker(workerSource, true, { name: 'canvas2d-worker', type: 'classic' });
const workerBatch = encodeFxc2FillRectBatch('rgba(16, 180, 240, 1)', 0, 0, 8, 8);

const workerReply = await new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('Worker timed out after 5000ms')), 5000);
  worker.addEventListener('error', (ev) => {
    clearTimeout(timeout);
    reject(new Error(`Worker error: ${ev.message}`));
  });
  worker.addEventListener('message', (ev) => {
    clearTimeout(timeout);
    resolve(ev.data);
  });
  worker.postMessage({ width: 8, height: 8, batch: workerBatch });
});

assert(workerReply.isWorker === true, 'Worker Isolate reports isWorker=true');
assert(workerReply.kernelHidden === true, 'Worker Isolate hides main-thread-only kernelCreate');
assert(workerReply.abiHash === EXPECTED_ABI_HASH, 'Worker Isolate verified ABI hash');
assert(workerReply.rgba instanceof Uint8Array && workerReply.rgba.byteLength === 8 * 8 * 4, 'Worker returned RGBA buffer');
assert(
  workerReply.rgba[0] === 16 &&
    workerReply.rgba[1] === 180 &&
    workerReply.rgba[2] === 240 &&
    workerReply.rgba[3] === 255,
  `Worker pixel mismatch: (${workerReply.rgba[0]},${workerReply.rgba[1]},${workerReply.rgba[2]},${workerReply.rgba[3]})`,
);
assert(
  workerReply.weights instanceof Float32Array && workerReply.weights[1] === 0.5,
  'Worker Float32Array postMessage roundtrip preserved',
);
worker.terminate();

// Verify WorkerPool concurrency cap enforcement (spawn up to max=4, 5th throws, terminate frees slots)
const poolWorkers = [];
for (let i = 0; i < 4; i++) {
  poolWorkers.push(host.spawnWorker('self.onmessage = () => {};', true, { type: 'classic' }));
}
let capThrown = false;
try {
  host.spawnWorker('self.onmessage = () => {};', true, { type: 'classic' });
} catch (err) {
  capThrown = String(err).includes('WorkerPool capacity reached');
}
assert(capThrown, 'WorkerPool must reject spawning beyond concurrency cap');
for (const w of poolWorkers) w.terminate();

console.log(
  `[5/6 PASS] Multi-Isolate Worker Canvas2D + postMessage pixel=(${workerReply.rgba[0]},${workerReply.rgba[1]},${workerReply.rgba[2]},${workerReply.rgba[3]}) + pool cap verified`,
);

// ---------------------------------------------------------------------------
// 6. Headless wgpu Metal RenderKernel: kernelCreate(2, "") + kernelStatsJson + kernelDispose
// ---------------------------------------------------------------------------
const kernel = native.kernelCreate(2, '');
assert(typeof kernel === 'bigint' && kernel > 0n, `kernelCreate returned valid handle: ${kernel}`);
const statsRaw = native.kernelStatsJson(kernel);
const stats = JSON.parse(statsRaw);
assert(typeof stats === 'object' && stats !== null, 'kernelStatsJson returned valid JSON object');
native.kernelDispose(kernel);
console.log(`[6/6 PASS] Headless wgpu Metal kernelCreate(2,"") handle=${kernel} stats=${statsRaw}`);

const elapsed = (performance.now() - t0).toFixed(2);
console.log(`[smoke] ALL 6/6 CHECKS PASSED in ${elapsed} ms`);
