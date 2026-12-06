import {
  getNativeCodecHost,
  type MeshoptDecodeFilter,
  type MeshoptDecodeMode,
} from '@forgeax/engine-codec';

interface UpstreamMeshoptDecoderSurface {
  readonly ready: Promise<void>;
  readonly supported: boolean;
  useWorkers(count: number): void;
  decodeVertexBuffer(
    target: Uint8Array,
    count: number,
    size: number,
    source: Uint8Array,
    filter?: string,
  ): void;
  decodeIndexBuffer(target: Uint8Array, count: number, size: number, source: Uint8Array): void;
  decodeIndexSequence(target: Uint8Array, count: number, size: number, source: Uint8Array): void;
  decodeGltfBuffer(
    target: Uint8Array,
    count: number,
    size: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ): void;
  decodeGltfBufferAsync(
    count: number,
    size: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ): Promise<Uint8Array>;
}

let upstreamLoaded: UpstreamMeshoptDecoderSurface | undefined;
let upstreamReadyPromise: Promise<UpstreamMeshoptDecoderSurface> | undefined;

function loadUpstreamDecoder(): Promise<UpstreamMeshoptDecoderSurface> {
  upstreamReadyPromise ??= import('three/examples/jsm/libs/meshopt_decoder.module.js').then(
    async (mod) => {
      const dec = mod.MeshoptDecoder as unknown as UpstreamMeshoptDecoderSurface;
      if (dec.supported && dec.ready) {
        await dec.ready;
      }
      upstreamLoaded = dec;
      return dec;
    },
  );
  return upstreamReadyPromise;
}

function requireUpstream(): UpstreamMeshoptDecoderSurface {
  if (!upstreamLoaded) {
    throw new Error('MeshoptDecoder: await MeshoptDecoder.ready before synchronous decoding');
  }
  return upstreamLoaded;
}

function normalizeFilter(filter?: string): MeshoptDecodeFilter {
  if (filter === 'OCTAHEDRAL' || filter === 'QUATERNION' || filter === 'EXPONENTIAL') {
    return filter;
  }
  return 'NONE';
}

function normalizeMode(mode: string): MeshoptDecodeMode {
  if (mode === 'TRIANGLES' || mode === 'INDICES') return mode;
  return 'ATTRIBUTES';
}

/**
 * Three.js MeshoptDecoder with transparent NativeCodecHost auto-detection.
 * - On Native (Layer 2 V8 Host / Phase 1 N-API): decodes natively with Zero-WASM and Zero-Worker.
 * - On Web: lazily imports and delegates 100% unchanged to upstream Three.js meshopt WASM.
 */
export const MeshoptDecoder: UpstreamMeshoptDecoderSurface = {
  get ready(): Promise<void> {
    const nativeHost = getNativeCodecHost();
    if (nativeHost?.decodeMeshoptBufferSync || nativeHost?.decodeMeshoptBufferAsync) {
      return Promise.resolve();
    }
    return loadUpstreamDecoder().then(() => undefined);
  },

  get supported(): boolean {
    const nativeHost = getNativeCodecHost();
    if (nativeHost?.decodeMeshoptBufferSync || nativeHost?.decodeMeshoptBufferAsync) {
      return true;
    }
    return typeof WebAssembly === 'object';
  },

  useWorkers(count: number): void {
    const nativeHost = getNativeCodecHost();
    if (nativeHost?.decodeMeshoptBufferAsync) {
      // OS threadpool handles parallelism natively without JS Workers.
      return;
    }
    if (upstreamLoaded) {
      upstreamLoaded.useWorkers(count);
    } else {
      void loadUpstreamDecoder().then((dec) => dec.useWorkers(count));
    }
  },

  decodeVertexBuffer(
    target: Uint8Array,
    count: number,
    size: number,
    source: Uint8Array,
    filter?: string,
  ): void {
    const nativeSync = getNativeCodecHost()?.decodeMeshoptBufferSync;
    if (nativeSync) {
      target.set(nativeSync(count, size, source, 'ATTRIBUTES', normalizeFilter(filter)));
      return;
    }
    requireUpstream().decodeVertexBuffer(target, count, size, source, filter);
  },

  decodeIndexBuffer(target: Uint8Array, count: number, size: number, source: Uint8Array): void {
    const nativeSync = getNativeCodecHost()?.decodeMeshoptBufferSync;
    if (nativeSync) {
      target.set(nativeSync(count, size, source, 'TRIANGLES', 'NONE'));
      return;
    }
    requireUpstream().decodeIndexBuffer(target, count, size, source);
  },

  decodeIndexSequence(target: Uint8Array, count: number, size: number, source: Uint8Array): void {
    const nativeSync = getNativeCodecHost()?.decodeMeshoptBufferSync;
    if (nativeSync) {
      target.set(nativeSync(count, size, source, 'INDICES', 'NONE'));
      return;
    }
    requireUpstream().decodeIndexSequence(target, count, size, source);
  },

  decodeGltfBuffer(
    target: Uint8Array,
    count: number,
    size: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ): void {
    const nativeSync = getNativeCodecHost()?.decodeMeshoptBufferSync;
    if (nativeSync) {
      target.set(nativeSync(count, size, source, normalizeMode(mode), normalizeFilter(filter)));
      return;
    }
    requireUpstream().decodeGltfBuffer(target, count, size, source, mode, filter);
  },

  decodeGltfBufferAsync(
    count: number,
    size: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ): Promise<Uint8Array> {
    const nativeHost = getNativeCodecHost();
    if (nativeHost?.decodeMeshoptBufferAsync) {
      return nativeHost.decodeMeshoptBufferAsync(
        count,
        size,
        source,
        normalizeMode(mode),
        normalizeFilter(filter),
      );
    }
    if (nativeHost?.decodeMeshoptBufferSync) {
      try {
        return Promise.resolve(
          nativeHost.decodeMeshoptBufferSync(
            count,
            size,
            source,
            normalizeMode(mode),
            normalizeFilter(filter),
          ),
        );
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return loadUpstreamDecoder().then((dec) =>
      dec.decodeGltfBufferAsync(count, size, source, mode, filter),
    );
  },
};
