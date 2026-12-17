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

function sliceTypedArray(
  arrayType: string,
  data: Uint8Array,
  byteOffset: number,
  byteLength: number,
): TypedArray {
  const copy = data.slice(byteOffset, byteOffset + byteLength);
  const buf = copy.buffer;
  switch (arrayType) {
    case 'Float32Array':
      return new Float32Array(buf, 0, byteLength / 4);
    case 'Int8Array':
      return new Int8Array(buf, 0, byteLength);
    case 'Uint8Array':
      return new Uint8Array(buf, 0, byteLength);
    case 'Int16Array':
      return new Int16Array(buf, 0, byteLength / 2);
    case 'Uint16Array':
      return new Uint16Array(buf, 0, byteLength / 2);
    case 'Int32Array':
      return new Int32Array(buf, 0, byteLength / 4);
    case 'Uint32Array':
      return new Uint32Array(buf, 0, byteLength / 4);
    default:
      return new Float32Array(buf, 0, byteLength / 4);
  }
}

function applyVertexColorSpace(attribute: BufferAttribute, inputColorSpace?: string): void {
  if (inputColorSpace !== SRGBColorSpace) return;
  const color = new Color();
  for (let i = 0; i < attribute.count; i++) {
    color.fromBufferAttribute(attribute, i);
    ColorManagement.colorSpaceToWorking(color, SRGBColorSpace);
    attribute.setXYZ(i, color.r, color.g, color.b);
  }
}

function buildGeometryFromNativeDraco(
  decoded: NativeDracoDecodeResult,
  vertexColorSpace?: string,
): BufferGeometry {
  const geometry = new BufferGeometry();
  if (decoded.index && decoded.index.count > 0) {
    const idxArr = sliceTypedArray(
      decoded.index.arrayType,
      decoded.data,
      decoded.index.byteOffset,
      decoded.index.byteLength,
    );
    geometry.setIndex(new BufferAttribute(idxArr, 1));
  }
  for (const attr of decoded.attributes) {
    const arr = sliceTypedArray(attr.arrayType, decoded.data, attr.byteOffset, attr.byteLength);
    const attribute = new BufferAttribute(arr, attr.itemSize, attr.normalized);
    if (attr.name === 'color') {
      applyVertexColorSpace(attribute, vertexColorSpace);
      attribute.normalized = !(arr instanceof Float32Array);
    }
    geometry.setAttribute(attr.name, attribute);
  }
  return geometry;
}

/**
 * Three.js DRACOLoader with transparent NativeCodecHost auto-detection.
 * - On Native (Layer 2 V8 Host / Phase 1 N-API): decodes on OS threadpool with Zero-WASM and Zero-Worker.
 * - On Web: delegates 100% unchanged to upstream Three.js DRACOLoader WASM + Web Worker path.
 */
export class DRACOLoader extends UpstreamDRACOLoader {
  override preload(): this {
    if (getNativeCodecHost()?.decodeDracoAsync) {
      return this;
    }
    return super.preload();
  }

  decodeGeometry(buffer: ArrayBuffer, taskConfig: DracoTaskConfig): Promise<BufferGeometry> {
    const decodeDracoAsync = getNativeCodecHost()?.decodeDracoAsync;
    if (!decodeDracoAsync) {
      const upstreamDecode = (
        UpstreamDRACOLoader.prototype as unknown as {
          decodeGeometry(buf: ArrayBuffer, cfg: DracoTaskConfig): Promise<BufferGeometry>;
        }
      ).decodeGeometry;
      return upstreamDecode.call(this, buffer, taskConfig);
    }
    const configJson = JSON.stringify({
      attributeIDs: taskConfig.attributeIDs,
      attributeTypes: taskConfig.attributeTypes,
      useUniqueIDs: Boolean(taskConfig.useUniqueIDs),
    });
    const bytes = new Uint8Array(buffer);
    return decodeDracoAsync(bytes, configJson).then((decoded) =>
      buildGeometryFromNativeDraco(decoded, taskConfig.vertexColorSpace),
    );
  }
}
