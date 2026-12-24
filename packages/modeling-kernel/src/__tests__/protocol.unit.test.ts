import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createModelingProtocolClient,
  createWasmModelingProtocolTransport,
  decodeFmexRenderMesh,
  decodeFxm1Receipt,
  FXM1_BLOB_FMEX,
  FXM1_BLOB_FXEM,
  FXM1_BLOB_STATS_JSON,
  Fxm1BatchBuilder,
  getNativeModelingExtensionRegistry,
  hasNativeModelingExtension,
  initModelingKernelWasmSync,
  MODELING_EXTENSION_NAME,
  modelingKernelWasmUrl,
  type NativeExtensionRegistryLike,
  rustNurbsCheckCurve,
  setNativeModelingExtensionRegistry,
} from '../index';

beforeAll(() => {
  initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
});

describe('FXM1 ModelingProtocolClient (WASM + Native Extension SPI transport)', () => {
  it('executes an ephemeral FXM1 batch in one round-trip and exports FMEX + FXEM + stats', () => {
    const client = createModelingProtocolClient();
    expect(client.transport.kind).toBe('wasm');

    const info = client.info();
    expect(info.protocol).toBe('FXM1');
    expect(info.version).toBe(1);
    expect(info.parallel).toBe(false);

    const batch = new Fxm1BatchBuilder()
      .box({ size: [1.2, 0.8, 0.6], tag: 'body', material: 'metal' })
      .inset(0.05, 1, 'panel')
      .subdivide({ levels: 1 })
      .uvAuto({ resolution: 512, paddingTexels: 2 })
      .exportFmex('{"key":"crate","normals":{"mode":"weighted"}}')
      .exportFxem()
      .meshStats();

    const receipt = client.exec(batch);
    expect(receipt.faceCount).toBeGreaterThanOrEqual(120);
    expect(receipt.vertexCount).toBeGreaterThanOrEqual(100);
    expect(receipt.blobs.length).toBe(3);

    const fmex = receipt.blobs.find((b) => b.kind === FXM1_BLOB_FMEX);
    const fxem = receipt.blobs.find((b) => b.kind === FXM1_BLOB_FXEM);
    const stats = receipt.blobs.find((b) => b.kind === FXM1_BLOB_STATS_JSON);
    expect(fmex).toBeDefined();
    expect(fxem).toBeDefined();
    expect(stats).toBeDefined();
    if (!fmex || !fxem || !stats) throw new Error('expected FMEX, FXEM, and stats blobs');
    // "FMEX" magic = 0x58454d46 LE
    expect(new DataView(fmex.bytes.buffer, fmex.bytes.byteOffset, 4).getUint32(0, true)).toBe(
      0x5845_4d46,
    );
    const parsedStats = JSON.parse(new TextDecoder().decode(stats.bytes)) as {
      faces: number;
      closed: boolean;
      volume: number;
    };
    expect(parsedStats.faces).toBe(receipt.faceCount);
    expect(parsedStats.closed).toBe(true);
    expect(parsedStats.volume).toBeGreaterThan(0.3);
  });

  it('executes FXP1 parallel envelopes deterministically matching sequential receipts byte-for-byte', () => {
    const client = createModelingProtocolClient();
    const batches = [1, 2, 3, 4].map((i) =>
      new Fxm1BatchBuilder()
        .box({ size: [0.4 * i, 0.5, 0.5], tag: 'prop' })
        .inset(0.04, 1)
        .uvProject({ mode: 0, scale: 1.0 })
        .exportFxem()
        .finish(),
    );

    const parallelReceipts = client.execParallel(batches);
    expect(parallelReceipts.length).toBe(batches.length);

    for (let i = 0; i < batches.length; i += 1) {
      const batch = batches[i];
      const par = parallelReceipts[i];
      if (!batch || !par) throw new Error(`missing batch or parallel receipt at ${i}`);
      const seq = client.exec(batch);
      expect(par.faceCount).toBe(seq.faceCount);
      expect(par.blobs[0]?.bytes).toEqual(seq.blobs[0]?.bytes);
    }
  });

  it('runs multi-op standalone batches, auto-selects NativeExtensionRegistry, and rejects removed session wire requests', () => {
    const wasmTransport = createWasmModelingProtocolTransport();
    let nativeCalls = 0;
    const mockRegistry: NativeExtensionRegistryLike = {
      has: (name) => name === MODELING_EXTENSION_NAME,
      invoke: (name, method, payload) => {
        expect(name).toBe(MODELING_EXTENSION_NAME);
        nativeCalls += 1;
        const bytes =
          payload instanceof Uint8Array
            ? payload
            : payload instanceof ArrayBuffer
              ? new Uint8Array(payload)
              : payload
                ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
                : new Uint8Array(0);
        return wasmTransport.invoke(method as Parameters<typeof wasmTransport.invoke>[0], bytes);
      },
    };

    const client = createModelingProtocolClient({ registry: mockRegistry });
    expect(client.transport.kind).toBe('native-extension');

    // Box + plane in one batch yields 7 faces; two independent batches yield 6 and 1 faces.
    const combined = client.exec(
      new Fxm1BatchBuilder()
        .box({ size: [1, 2, 3] })
        .plane({ width: 1, height: 1, center: [3, 0, 0] })
        .exportFxem(),
    );
    expect(combined.faceCount).toBe(7);
    expect(client.exec(new Fxm1BatchBuilder().box({ size: [1, 2, 3] })).faceCount).toBe(6);
    expect(client.exec(new Fxm1BatchBuilder().plane({ width: 1, height: 1 })).faceCount).toBe(1);
    expect(nativeCalls).toBe(3);

    // Removed cross-batch session RPCs, fxm1.reset, and legacy non-zero FXM1 session handles fail closed.
    const rawTransport = client.transport as unknown as {
      invoke(method: string, payload?: Uint8Array): Uint8Array;
    };
    expect('createSession' in client).toBe(false);
    expect('destroySession' in client).toBe(false);
    expect('reset' in client).toBe(false);
    expect(() => rawTransport.invoke('session.create')).toThrow(/unknown modeling protocol method/);
    expect(() => rawTransport.invoke('session.destroy', new Uint8Array(8))).toThrow(
      /unknown modeling protocol method/,
    );
    expect(() => rawTransport.invoke('fxm1.reset')).toThrow(/unknown modeling protocol method/);
    const legacyNonZeroBatch = new Fxm1BatchBuilder().box({ size: [1, 1, 1] }).finish();
    new DataView(
      legacyNonZeroBatch.buffer,
      legacyNonZeroBatch.byteOffset,
      legacyNonZeroBatch.byteLength,
    ).setBigUint64(8, 1n, true);
    expect(() => client.exec(legacyNonZeroBatch)).toThrow(/removed|session_handle == 0/);
    expect(() => client.execParallel([legacyNonZeroBatch])).toThrow(/removed|session_handle == 0/);

    // Ensure decodeFxm1Receipt rejects corrupt magic cleanly.
    expect(() => decodeFxm1Receipt(new Uint8Array(28))).toThrow(/Invalid FXR1/);
  });

  it('decodes FMEX packets to typed render arrays and generates procedural PBR RGBA8 textures', () => {
    const client = createModelingProtocolClient();
    const receipt = client.exec(
      new Fxm1BatchBuilder()
        .box({ size: [1, 1, 1] })
        .uvProject()
        .exportFmex('{"key":"box","normals":{"mode":"weighted"}}'),
    );
    const fmexBlob = receipt.blobs.find((b) => b.kind === FXM1_BLOB_FMEX);
    if (!fmexBlob) throw new Error('expected FMEX blob');
    const mesh = decodeFmexRenderMesh(fmexBlob.bytes);
    expect(mesh.vertexCount).toBeGreaterThanOrEqual(8);
    expect(mesh.indexCount).toBe(36);
    expect(mesh.positions.length).toBe(mesh.vertexCount * 3);
    expect(mesh.normals.length).toBe(mesh.vertexCount * 3);
    expect(mesh.tangents.length).toBe(mesh.vertexCount * 4);
    expect(mesh.uv0?.length).toBe(mesh.vertexCount * 2);
    expect(mesh.aabb.length).toBe(6);

    const pbr = client.generateProceduralPbrSurface({
      width: 16,
      height: 16,
      generator: 'brick',
      seed: 42,
      scale: 4,
      metallic: 0.2,
    });
    expect(pbr.width).toBe(16);
    expect(pbr.height).toBe(16);
    expect(pbr.albedoRgba8.byteLength).toBe(16 * 16 * 4);
    expect(pbr.normalRgba8.byteLength).toBe(16 * 16 * 4);
    expect(pbr.roughnessRgba8.byteLength).toBe(16 * 16 * 4);
    expect(pbr.metallicRgba8.byteLength).toBe(16 * 16 * 4);
  });

  it('auto-detects installed NativeExtensionRegistry for protocol RPC domains (NURBS)', () => {
    const wasmTransport = createWasmModelingProtocolTransport();
    const methods: string[] = [];
    const registry: NativeExtensionRegistryLike = {
      has: (name) => name === MODELING_EXTENSION_NAME,
      invoke: (_name, method, payload) => {
        methods.push(method);
        const bytes =
          payload instanceof Uint8Array
            ? payload
            : payload instanceof ArrayBuffer
              ? new Uint8Array(payload)
              : payload
                ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
                : new Uint8Array(0);
        return wasmTransport.invoke(method as Parameters<typeof wasmTransport.invoke>[0], bytes);
      },
    };
    setNativeModelingExtensionRegistry(registry);
    try {
      expect(getNativeModelingExtensionRegistry()).toBe(registry);
      expect(hasNativeModelingExtension()).toBe(true);
      const checked = rustNurbsCheckCurve({
        degree: 1,
        points: [
          [0, 0, 0],
          [1, 0, 0],
        ],
        knots: [0, 0, 1, 1],
      });
      expect(checked.ok).toBe(true);
      if (checked.ok) expect(checked.value.ok).toBe(true);
      expect(methods).toContain('rpc.nurbs.check_curve');
    } finally {
      setNativeModelingExtensionRegistry(undefined);
    }
    expect(hasNativeModelingExtension()).toBe(false);
  });
});
