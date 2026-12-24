import { getNativeCodecHost, type NativeDracoDecodeResult } from '@forgeax/engine-codec';
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  ColorManagement,
  SRGBColorSpace,
  type TypedArray,
} from 'three';
import { DRACOLoader as UpstreamDRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';

interface DracoTaskConfig {
  readonly attributeIDs?: Record<string, string | number>;
  readonly attributeTypes?: Record<string, string>;
  readonly useUniqueIDs?: boolean;
  readonly vertexColorSpace?: string;
}
const CTORS: Record<
  string,
  { new (b: ArrayBuffer, o: number, l: number): TypedArray; BYTES_PER_ELEMENT: number }
> = {
  Float32Array,
  Int8Array,
  Uint8Array,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
};
const sliceArr = (tp: string, d: Uint8Array, off: number, len: number): TypedArray => {
  const C = CTORS[tp] ?? Float32Array;
  return new C(d.slice(off, off + len).buffer, 0, len / C.BYTES_PER_ELEMENT);
};
function buildGeo(dec: NativeDracoDecodeResult, vcs?: string): BufferGeometry {
  const g = new BufferGeometry();
  if (dec.index && dec.index.count > 0)
    g.setIndex(
      new BufferAttribute(
        sliceArr(dec.index.arrayType, dec.data, dec.index.byteOffset, dec.index.byteLength),
        1,
      ),
    );
  const col = new Color();
  for (const a of dec.attributes) {
    const arr = sliceArr(a.arrayType, dec.data, a.byteOffset, a.byteLength);
    const attr = new BufferAttribute(arr, a.itemSize, a.normalized);
    if (a.name === 'color') {
      if (vcs === SRGBColorSpace)
        for (let i = 0; i < attr.count; i++) {
          ColorManagement.colorSpaceToWorking(col.fromBufferAttribute(attr, i), SRGBColorSpace);
          attr.setXYZ(i, col.r, col.g, col.b);
        }
      attr.normalized = !(arr instanceof Float32Array);
    }
    g.setAttribute(a.name, attr);
  }
  return g;
}
export class DRACOLoader extends UpstreamDRACOLoader {
  override preload(): this {
    return getNativeCodecHost()?.decodeDracoAsync ? this : super.preload();
  }
  decodeGeometry(buf: ArrayBuffer, cfg: DracoTaskConfig): Promise<BufferGeometry> {
    const fn = getNativeCodecHost()?.decodeDracoAsync;
    if (!fn)
      return (
        UpstreamDRACOLoader.prototype as unknown as {
          decodeGeometry(b: ArrayBuffer, c: DracoTaskConfig): Promise<BufferGeometry>;
        }
      ).decodeGeometry.call(this, buf, cfg);
    const json = JSON.stringify({
      attributeIDs: cfg.attributeIDs,
      attributeTypes: cfg.attributeTypes,
      useUniqueIDs: Boolean(cfg.useUniqueIDs),
    });
    return fn(new Uint8Array(buf), json).then((d) => buildGeo(d, cfg.vertexColorSpace));
  }
}
