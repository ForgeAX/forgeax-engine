// Full 3-layer live E2E test executed directly inside the standalone `forgeax-v8-host` binary
// (ZERO Node.js, ZERO N-API):
//   Layer 3: @forgeax/engine-platform-native/dist/index.mjs (createV8HostSpi + installNativeGlobals + NativePlatform)
//   Layer 2: forgeax-v8-host + generated C++ binding_v8_generated.cc
//   Layer 1: libforgeax_native.darwin-arm64.a (pure C-ABI Rust: wgpu Metal + Canvas2D FXC2 + UiDocument FXU1 + VFS + gzip)
import {
  Canvas2DBatchEncoder,
  FORGEAX_NATIVE_ABI_HASH,
  FORGEAX_NATIVE_ABI_VERSION,
  UiMutationBatchEncoder,
} from '../../dist/batch.mjs';
import {
  createNativePlatform,
  createV8HostSpi,
  NativeBridge,
} from '../../../platform-native/dist/index.mjs';
import {
  createNativeIndexedDB,
  installNativeGlobals,
  NativeLocalStorage,
} from '../../../platform-native/dist/web-compat.mjs';

const t0 = performance.now();
const native = globalThis.__forgeaxNative;

if (native.abiVersion !== FORGEAX_NATIVE_ABI_VERSION || native.abiHash !== FORGEAX_NATIVE_ABI_HASH) {
  throw new Error(`ABI mismatch: host=${native.abiHash} vs ts=${FORGEAX_NATIVE_ABI_HASH}`);
}
console.log(`[E2E 1/6 PASS] 3-Layer ABI hash matched: 0x${native.abiHash.toString(16)}`);

// Mount temp VFS directories passed via --asset-root / --data-root (already mounted by host CLI)
const spi = createV8HostSpi();
const installed = installNativeGlobals({ spi, maxWorkers: 2 });

// 2. Layer 3 localStorage + lossless binary IndexedDB -> Layer 2 __v8Serialize -> Layer 1 VFS atomic write
const ls = new NativeLocalStorage(spi);
ls.setItem('player', 'forgeax-v8');
if (new NativeLocalStorage(spi).getItem('player') !== 'forgeax-v8') {
  throw new Error('localStorage persistence failed');
}

const idb = createNativeIndexedDB(spi);
const db = await new Promise((resolve, reject) => {
  const req = idb.open('e2e-db', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('l2');
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
const sample = {
  tag: 'sample-mesh-l2',
  floats: new Float32Array([1.5, -2.25, 42.0]),
  bytes: new Uint8Array([10, 20, 30, 40]),
};
await new Promise((resolve, reject) => {
  const req = db.transaction('l2', 'readwrite').objectStore('l2').put(sample, 'k1');
  req.onsuccess = () => resolve();
  req.onerror = () => reject(req.error);
});
const loaded = await new Promise((resolve, reject) => {
  const req = db.transaction('l2', 'readonly').objectStore('l2').get('k1');
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
if (!(loaded.floats instanceof Float32Array) || loaded.floats[2] !== 42.0 || loaded.bytes[3] !== 40) {
  throw new Error('Lossless binary IndexedDB roundtrip failed');
}
console.log('[E2E 2/6 PASS] Layer 3 localStorage + binary IndexedDB -> Layer 2 __v8Serialize -> Layer 1 VFS');

// 3. Layer 1 FXC2 Canvas2DBatchEncoder -> Layer 2 C++ binding -> Rust Canvas2D -> zero-copy BackingStore
const canvas = native.canvas2dCreate(32, 32);
const cEnc = new Canvas2DBatchEncoder();
cEnc.save().setFillColor('#33aaee').fillRect(0, 0, 16, 16).restore();
const rev = native.canvas2dFlushCommands(canvas, cEnc.finish());
const px = native.canvas2dGetImageData(canvas, 4, 4, 1, 1);
if (px[0] !== 0x33 || px[1] !== 0xaa || px[2] !== 0xee || px[3] !== 0xff) {
  throw new Error(`Unexpected Canvas2D pixel: ${Array.from(px)}`);
}
native.canvas2dDispose(canvas);
console.log(`[E2E 3/6 PASS] TS Canvas2DBatchEncoder (FXC2) -> Rust Canvas2D rev=${rev} px=(${Array.from(px)})`);

// 4. Layer 1 FXU1 UiMutationBatchEncoder -> Layer 2 C++ binding -> Rust Blitz UiDocument
const doc = native.uiCreate(
  '<!doctype html><html><body><div id="hud">boot</div></body></html>',
  320,
  180,
  1.0,
  new Uint8Array(0),
  '',
  '',
);
const rootId = BigInt(JSON.parse(native.uiQueryJson(doc, 'root', '{}')));
const hudIds = JSON.parse(native.uiQueryJson(doc, 'query', JSON.stringify({ scope: rootId.toString(), selector: '#hud' })));
const hudId = BigInt(hudIds[0]);
const uEnc = new UiMutationBatchEncoder();
uEnc
  .setAttribute(hudId, 'data-runtime', 'v8-host')
  .setStyle(hudId, 'opacity', '0.9', '')
  .setTextContent(hudId, '60 FPS');
const applied = native.uiApplyMutations(doc, uEnc.finish());
const textAfter = JSON.parse(native.uiQueryJson(doc, 'text_content', JSON.stringify({ id: hudId.toString() })));
const attrAfter = JSON.parse(native.uiQueryJson(doc, 'attribute', JSON.stringify({ id: hudId.toString(), attr: 'data-runtime' })));
if (applied !== 3 || textAfter !== '60 FPS' || attrAfter !== 'v8-host') {
  throw new Error(`FXU1 mutation mismatch: applied=${applied} text=${textAfter} attr=${attrAfter}`);
}
native.uiDispose(doc);
console.log(`[E2E 4/6 PASS] TS UiMutationBatchEncoder (FXU1) -> Rust Blitz DOM (${applied} ops, text="${textAfter}")`);

// 5. Layer 3 NativePlatform + NativeBridge mock + gzip
const bridge = new NativeBridge(spi.bridge);
bridge.registerMock('sdk.login', async (_m, p) => ({ uid: 'u-100', channel: p.channel }));
const loginRes = await bridge.invoke('sdk.login', 'signIn', { channel: 'demo' });
if (!loginRes.ok || loginRes.value.uid !== 'u-100') throw new Error('NativeBridge mock failed');

const plat = createNativePlatform({
  spi,
  initialDisplay: {
    width: 1280,
    height: 720,
    pixelRatio: 2,
    safeArea: { x: 0, y: 0, width: 1280, height: 720 },
    drawingWidth: 2560,
    drawingHeight: 1440,
  },
});
const now = plat.now();
if (!now.ok || !Number.isFinite(now.value)) throw new Error('NativePlatform clock invalid');
plat.dispose();
console.log(`[E2E 5/6 PASS] Layer 3 NativeBridge + NativePlatform clock=${now.value.toFixed(2)}ms`);

// 6. Layer 1 headless wgpu Metal RenderKernel
const k = native.kernelCreate(2, '');
const stats = JSON.parse(native.kernelStatsJson(k));
native.kernelDispose(k);
installed.dispose();
console.log(`[E2E 6/6 PASS] Headless wgpu adapter=${stats.adapterName} backend=${stats.backendName}`);
console.log(`[E2E] FULL 3-LAYER ZERO-NODE STACK PASSED in ${(performance.now() - t0).toFixed(2)} ms`);
