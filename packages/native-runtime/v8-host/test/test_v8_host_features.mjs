// Verifies Milestone 2 V8 Host production capabilities:
// 1. Desktop requestAnimationFrame auto-pacing
// 2. setTimeout extra args forwarding
// 3. Web Platform globals (URL, Blob, Response, Headers, AbortController, MessageChannel, atob/btoa, randomUUID)
// 4. Transferable ArrayBuffer (detached in sender, intact in Worker) + SharedArrayBuffer Atomics across Isolates
// 5. URL.createObjectURL(new Blob(...)) -> new Worker(blobUrl)

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function run() {
  // 1. setTimeout extra args
  const sum = await new Promise((resolve) => {
    setTimeout((a, b, c) => resolve(a + b + c), 1, 10, 20, 12);
  });
  assert(sum === 42, `expected 42, got ${sum}`);
  console.log('[FEAT 1/6 PASS] setTimeout extra args forwarded -> 42');

  // 2. Desktop requestAnimationFrame auto-pacing (3 consecutive frames)
  const rafStamps = await new Promise((resolve) => {
    const out = [];
    const tick = (ts) => {
      out.push(ts);
      if (out.length >= 3) resolve(out);
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  assert(rafStamps.length === 3 && rafStamps[2] > rafStamps[0], `rAF stamps invalid: ${rafStamps}`);
  console.log(
    `[FEAT 2/6 PASS] desktop requestAnimationFrame 3 frames (${(rafStamps[2] - rafStamps[0]).toFixed(1)} ms)`,
  );

  // 3. Web globals
  assert(atob(btoa('ForgeAX-V8-Host!')) === 'ForgeAX-V8-Host!', 'atob/btoa mismatch');
  const uuid = crypto.randomUUID();
  assert(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid), uuid);
  const url = new URL('assets/scene.glb?lod=2#mesh', 'https://cdn.forgeax.dev/game/');
  assert(url.pathname === '/game/assets/scene.glb' && url.searchParams.get('lod') === '2', url.href);
  const ac = new AbortController();
  let aborted = false;
  ac.signal.addEventListener('abort', () => {
    aborted = true;
  });
  ac.abort('done');
  assert(aborted && ac.signal.aborted && ac.signal.reason === 'done', 'AbortController failed');
  const resp = new Response(JSON.stringify({ ok: true }), {
    status: 201,
    headers: { 'X-ForgeAX': 'v8' },
  });
  assert(resp.ok && resp.headers.get('x-forgeax') === 'v8' && (await resp.json()).ok === true, 'Response failed');
  const mc = new MessageChannel();
  const mcVal = await new Promise((resolve) => {
    mc.port2.onmessage = (ev) => resolve(ev.data.n);
    mc.port1.postMessage({ n: 99 });
  });
  assert(mcVal === 99, `MessageChannel expected 99 got ${mcVal}`);
  console.log(`[FEAT 3/6 PASS] Web globals (atob/btoa, UUID=${uuid}, URL, AbortController, Response, MessageChannel)`);

  // 4. Transferable ArrayBuffer + SharedArrayBuffer Atomics + Blob URL Worker
  const workerCode = `
    self.onmessage = (ev) => {
      const { sab, transferred, nativeBytes } = ev.data;
      const i32 = new Int32Array(sab);
      Atomics.add(i32, 0, 7);
      const u8 = new Uint8Array(transferred);
      let checksum = 0;
      for (let i = 0; i < u8.length; i++) checksum += u8[i];
      const replyBuf = new ArrayBuffer(4);
      new Uint8Array(replyBuf).set([1, 2, 3, 4]);
      self.postMessage({ checksum, replyBuf, nativeBytes }, [replyBuf, nativeBytes]);
      // Verify replyBuf was detached in worker after transfer
      if (replyBuf.byteLength !== 0 || nativeBytes.byteLength !== 0) throw new Error('worker replyBuf not detached');
    };
  `;
  const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));
  const worker = new Worker(blobUrl, { type: 'classic' });

  const sab = new SharedArrayBuffer(16);
  const sabView = new Int32Array(sab);
  Atomics.store(sabView, 0, 35);

  const txBuf = new ArrayBuffer(8);
  new Uint8Array(txBuf).set([1, 2, 3, 4, 5, 6, 7, 8]); // sum = 36

  // Transfer a Rust-owned backing store through a second isolate and back.
  const nativeBytes = __forgeaxNative.ioGzipCompress(new Uint8Array(txBuf)).buffer;
  const workerResult = await new Promise((resolve, reject) => {
    worker.onmessage = (ev) => resolve(ev.data);
    worker.onerror = (ev) => reject(new Error(ev.message || 'worker error'));
    worker.postMessage({ sab, transferred: txBuf, nativeBytes }, [txBuf, nativeBytes]);
    // Sender ArrayBuffer MUST be detached immediately after transfer!
    if (txBuf.byteLength !== 0 || nativeBytes.byteLength !== 0) {
      reject(new Error(`Expected detached buffers, got ${txBuf.byteLength} and ${nativeBytes.byteLength}`));
    }
  });
  worker.terminate();
  URL.revokeObjectURL(blobUrl);

  const decoded = __forgeaxNative.ioGzipDecompress(new Uint8Array(workerResult.nativeBytes));
  assert(decoded.join(',') === '1,2,3,4,5,6,7,8', 'native bytes lost after Worker termination');
  const sabAfter = Atomics.load(sabView, 0);
  const replyBytes = Array.from(new Uint8Array(workerResult.replyBuf));
  assert(sabAfter === 42, `SharedArrayBuffer expected 42, got ${sabAfter}`);
  assert(workerResult.checksum === 36, `Transferred checksum expected 36, got ${workerResult.checksum}`);
  assert(replyBytes.join(',') === '1,2,3,4', `Reply transferred bytes mismatch: ${replyBytes}`);
  console.log(
    `[FEAT 4/6 PASS] Transferable ArrayBuffer (detached=0B, checksum=36) + SharedArrayBuffer Atomics (35+7=${sabAfter}) + Blob URL Worker`,
  );

  // 5. Repeated external backing store readbacks
  const c = __forgeaxNative.canvas2dCreate(128, 128);
  for (let i = 0; i < 64; i++) {
    const px = __forgeaxNative.canvas2dGetImageData(c, 0, 0, 128, 128);
    assert(px.byteLength === 128 * 128 * 4, 'unexpected pixel len');
  }
  __forgeaxNative.canvas2dDispose(c);
  console.log('[FEAT 5/6 PASS] 64 native backing store readbacks');

  // 6. Web Streams (ReadableStream / WritableStream / TransformStream) + Blob.stream() + Response(stream) + Layer 1 gzip
  const payloadText = 'ForgeAX Zero-Node Web Streams + Gzip roundtrip! '.repeat(64);
  const srcBlob = new Blob([payloadText]);
  const upperTransform = new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
    },
  });
  const streamedBytes = new Uint8Array(
    await new Response(srcBlob.stream().pipeThrough(upperTransform)).arrayBuffer(),
  );
  assert(new TextDecoder().decode(streamedBytes) === payloadText, 'ReadableStream/TransformStream/Response mismatch');
  const gz = __forgeaxNative.ioGzipCompress(streamedBytes);
  assert(gz.byteLength > 0 && gz.byteLength < streamedBytes.byteLength, 'ioGzipCompress failed');
  const decompressed = __forgeaxNative.ioGzipDecompress(gz);
  assert(new TextDecoder().decode(decompressed) === payloadText, 'ioGzipDecompress roundtrip mismatch');
  console.log(
    `[FEAT 6/6 PASS] Web Streams + Blob.stream() + Response(stream) + Rust flate2 gzip (${streamedBytes.byteLength}B -> ${gz.byteLength}B)`,
  );
}

run().catch((err) => {
  console.error('[FEAT FAIL]', err);
  throw err;
});
