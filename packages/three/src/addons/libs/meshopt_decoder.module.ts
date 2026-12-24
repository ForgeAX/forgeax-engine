import {
  getNativeCodecHost,
  type MeshoptDecodeFilter,
  type MeshoptDecodeMode,
} from '@forgeax/engine-codec';

interface MeshoptSurface {
  readonly ready: Promise<void>;
  readonly supported: boolean;
  useWorkers(count: number): void;
  decodeVertexBuffer(t: Uint8Array, c: number, s: number, src: Uint8Array, f?: string): void;
  decodeIndexBuffer(t: Uint8Array, c: number, s: number, src: Uint8Array): void;
  decodeIndexSequence(t: Uint8Array, c: number, s: number, src: Uint8Array): void;
  decodeGltfBuffer(
    t: Uint8Array,
    c: number,
    s: number,
    src: Uint8Array,
    m: string,
    f?: string,
  ): void;
  decodeGltfBufferAsync(
    c: number,
    s: number,
    src: Uint8Array,
    m: string,
    f?: string,
  ): Promise<Uint8Array>;
}
let loaded: MeshoptSurface | undefined;
let pending: Promise<MeshoptSurface> | undefined;
const loadUp = (): Promise<MeshoptSurface> => {
  pending ??= import('three/examples/jsm/libs/meshopt_decoder.module.js').then(async (m) => {
    const d = m.MeshoptDecoder as unknown as MeshoptSurface;
    if (d.supported && d.ready) await d.ready;
    loaded = d;
    return d;
  });
  return pending;
};
const reqUp = (): MeshoptSurface => {
  if (!loaded)
    throw new Error('MeshoptDecoder: await MeshoptDecoder.ready before synchronous decoding');
  return loaded;
};
const nf = (f?: string): MeshoptDecodeFilter =>
  f === 'OCTAHEDRAL' || f === 'QUATERNION' || f === 'EXPONENTIAL' ? f : 'NONE';
const nm = (m: string): MeshoptDecodeMode =>
  m === 'TRIANGLES' || m === 'INDICES' ? m : 'ATTRIBUTES';
const syncDec = (
  t: Uint8Array,
  c: number,
  s: number,
  src: Uint8Array,
  m: MeshoptDecodeMode,
  f: MeshoptDecodeFilter,
) => {
  const fn = getNativeCodecHost()?.decodeMeshoptBufferSync;
  if (!fn) return false;
  t.set(fn(c, s, src, m, f));
  return true;
};
export const MeshoptDecoder: MeshoptSurface = {
  get ready(): Promise<void> {
    const h = getNativeCodecHost();
    return h?.decodeMeshoptBufferSync || h?.decodeMeshoptBufferAsync
      ? Promise.resolve()
      : loadUp().then(() => undefined);
  },
  get supported(): boolean {
    const h = getNativeCodecHost();
    return Boolean(
      h?.decodeMeshoptBufferSync || h?.decodeMeshoptBufferAsync || typeof WebAssembly === 'object',
    );
  },
  useWorkers(c: number): void {
    if (getNativeCodecHost()?.decodeMeshoptBufferAsync) return;
    if (loaded) loaded.useWorkers(c);
    else void loadUp().then((d) => d.useWorkers(c));
  },
  decodeVertexBuffer(t, c, s, src, f) {
    if (!syncDec(t, c, s, src, 'ATTRIBUTES', nf(f))) reqUp().decodeVertexBuffer(t, c, s, src, f);
  },
  decodeIndexBuffer(t, c, s, src) {
    if (!syncDec(t, c, s, src, 'TRIANGLES', 'NONE')) reqUp().decodeIndexBuffer(t, c, s, src);
  },
  decodeIndexSequence(t, c, s, src) {
    if (!syncDec(t, c, s, src, 'INDICES', 'NONE')) reqUp().decodeIndexSequence(t, c, s, src);
  },
  decodeGltfBuffer(t, c, s, src, m, f) {
    if (!syncDec(t, c, s, src, nm(m), nf(f))) reqUp().decodeGltfBuffer(t, c, s, src, m, f);
  },
  decodeGltfBufferAsync(c, s, src, m, f) {
    const h = getNativeCodecHost();
    if (h?.decodeMeshoptBufferAsync) return h.decodeMeshoptBufferAsync(c, s, src, nm(m), nf(f));
    const syncFn = h?.decodeMeshoptBufferSync;
    if (syncFn) return new Promise((res) => res(syncFn(c, s, src, nm(m), nf(f))));
    return loadUp().then((d) => d.decodeGltfBufferAsync(c, s, src, m, f));
  },
};
