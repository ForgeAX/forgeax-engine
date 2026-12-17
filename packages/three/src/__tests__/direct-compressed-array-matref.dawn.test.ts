import {
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  Color,
  CompressedArrayTexture,
  DoubleSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  MaterialReferenceNode,
  Mesh,
  MeshStandardNodeMaterial,
  OrthographicCamera,
  RenderTarget,
  RepeatWrapping,
  RGBA_BPTC_Format,
  Scene,
  SRGBColorSpace,
  UnsignedByteType,
  WebGPURenderer,
} from '@forgeax/engine/three';
import { attribute, float, int, round, uv, vec4 } from '@forgeax/engine/three/tsl';
import { describe, expect, it } from 'vitest';

/**
 * Encodes a 4x4 solid-color BC7 Mode 6 block (16 bytes) with endpoints (r,g,b,a) in 7-bit [0..127]
 * and p-bit=1 (so 8-bit value is `(c << 1) | 1`), all selector indices 0.
 */
function encodeBc7Mode6SolidBlock(r7: number, g7: number, b7: number, a7 = 127): Uint8Array {
  // BC7 Mode 6 bit layout (LSB-first):
  // bits 0..6   : mode = 0b1000000 (1 << 6)
  // bits 7..13  : R0 (7b)
  // bits 14..20 : R1 (7b)
  // bits 21..27 : G0 (7b)
  // bits 28..34 : G1 (7b)
  // bits 35..41 : B0 (7b)
  // bits 42..48 : B1 (7b)
  // bits 49..55 : A0 (7b)
  // bits 56..62 : A1 (7b)
  // bit  63     : P0 (1b)
  // bit  64     : P1 (1b)
  // bits 65..127: 16 x 4-bit indices (all 0)
  let lo = 1n << 6n;
  const put = (val: number, bitOffset: bigint) => {
    lo |= BigInt(val & 0x7f) << bitOffset;
  };
  put(r7, 7n);
  put(r7, 14n);
  put(g7, 21n);
  put(g7, 28n);
  put(b7, 35n);
  put(b7, 42n);
  put(a7, 49n);
  put(a7, 56n);
  lo |= 1n << 63n; // P0 = 1
  const hi = 1n; // bit 64: P1 = 1, all indices = 0

  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setBigUint64(0, lo, true);
  dv.setBigUint64(8, hi, true);
  return out;
}

function fillBc7MipLayer(block: Uint8Array, w: number, h: number): Uint8Array {
  const bx = Math.ceil(w / 4);
  const by = Math.ceil(h / 4);
  const out = new Uint8Array(bx * by * 16);
  for (let i = 0; i < bx * by; i++) out.set(block, i * 16);
  return out;
}

class MatTexRefNode extends MaterialReferenceNode {
  private readonly uvNodeRef: unknown;
  private readonly depthNodeRef: unknown;
  constructor(prop: string, uvNode: unknown, depthNode: unknown) {
    super(prop, 'texture', null);
    this.uvNodeRef = uvNode;
    this.depthNodeRef = depthNode;
  }
  override setNodeType(uniformType: string): void {
    super.setNodeType(uniformType);
    const inner = (this as unknown as { node?: Record<string, unknown> }).node;
    if (inner) {
      inner.mergeable = false;
      inner.uvNode = this.uvNodeRef;
      (inner.setUpdateMatrix as ((v: boolean) => void) | undefined)?.(false);
      inner.depthNode = this.depthNodeRef;
    }
  }
}

function sampleRgba(
  bytes: Uint8Array,
  width: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [bytes[idx] ?? 0, bytes[idx + 1] ?? 0, bytes[idx + 2] ?? 0, bytes[idx + 3] ?? 0];
}

describe('DirectKernel CompressedArrayTexture + MaterialReferenceNode(depthNode) + dynamic Uint32 drawRange (Dawn)', () => {
  it('renders distinct compressed array layers via userData MaterialReferenceNode and updates dynamic Uint32 index subrange', {
    timeout: 60000,
  }, async () => {
    const renderer = new WebGPURenderer({
      forgeax: {
        mode: 'direct-kernel',
        headless: true,
        shadowMapSize: 256,
      },
    });
    renderer.setSize(64, 64, false);
    try {
      await renderer.init();
      renderer.setClearColor(0x000000, 1);

      // Build 2-layer 8x8 BC7 sRGB CompressedArrayTexture with 2 mip levels:
      // Layer 0 = solid bright RED, Layer 1 = solid bright BLUE.
      const redBlk = encodeBc7Mode6SolidBlock(127, 0, 0, 127);
      const blueBlk = encodeBc7Mode6SolidBlock(0, 0, 127, 127);
      const mip0L0 = fillBc7MipLayer(redBlk, 8, 8);
      const mip0L1 = fillBc7MipLayer(blueBlk, 8, 8);
      const mip0 = new Uint8Array(mip0L0.byteLength * 2);
      mip0.set(mip0L0, 0);
      mip0.set(mip0L1, mip0L0.byteLength);

      const mip1L0 = fillBc7MipLayer(redBlk, 4, 4);
      const mip1L1 = fillBc7MipLayer(blueBlk, 4, 4);
      const mip1 = new Uint8Array(mip1L0.byteLength * 2);
      mip1.set(mip1L0, 0);
      mip1.set(mip1L1, mip1L0.byteLength);

      const arrTex = new CompressedArrayTexture(
        [
          { data: mip0, width: 8, height: 8 },
          { data: mip1, width: 4, height: 4 },
        ],
        8,
        8,
        2,
        RGBA_BPTC_Format,
        UnsignedByteType,
      );
      arrTex.colorSpace = SRGBColorSpace;
      arrTex.generateMipmaps = false;
      arrTex.minFilter = LinearMipmapLinearFilter;
      arrTex.magFilter = LinearFilter;
      arrTex.wrapS = RepeatWrapping;
      arrTex.wrapT = RepeatWrapping;
      arrTex.flipY = false;
      arrTex.needsUpdate = true;

      // Packed batched-mesh geometry layout:
      // position (Float32x3), normal (Int8x4 normalized), uv (Float32x2), aLayerMeta (Float32x4), Uint32 index.
      const pos = new Float32Array([
        // Left quad (layer 0 = RED)
        -0.95, -0.95, 0, -0.05, -0.95, 0, -0.05, 0.95, 0, -0.95, 0.95, 0,
        // Right quad (layer 1 = BLUE)
        0.05, -0.95, 0, 0.95, -0.95, 0, 0.95, 0.95, 0, 0.05, 0.95, 0,
      ]);
      const nor = new Int8Array(8 * 4);
      for (let i = 0; i < 8; i++) {
        nor[i * 4] = 0;
        nor[i * 4 + 1] = 0;
        nor[i * 4 + 2] = 127;
        nor[i * 4 + 3] = 0;
      }
      const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1]);
      const meta = new Float32Array([
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0,
        0,
      ]);
      const idxArr = new Uint32Array(12);
      idxArr.set([0, 1, 2, 0, 2, 3]);

      const geo = new BufferGeometry();
      geo.setAttribute('position', new BufferAttribute(pos, 3));
      geo.setAttribute('normal', new BufferAttribute(nor, 4, true));
      geo.setAttribute('uv', new BufferAttribute(uvs, 2));
      geo.setAttribute('aLayerMeta', new BufferAttribute(meta, 4));
      geo.setIndex(new BufferAttribute(idxArr, 1));
      geo.setDrawRange(0, 6);

      const mat = new MeshStandardNodeMaterial({
        roughness: 0.9,
        metalness: 0.0,
        side: DoubleSide,
      });
      mat.color.setRGB(1, 1, 1);
      mat.userData._arrCol = arrTex;
      const metaNode = attribute('aLayerMeta', 'vec4');
      const colSample = new MatTexRefNode('userData._arrCol', uv(), int(round(metaNode.x)));
      mat.colorNode = vec4((colSample as unknown as { rgb: unknown }).rgb as never, float(1.0));

      const scene = new Scene();
      scene.background = new Color(0x000000);
      scene.add(new AmbientLight(0xffffff, 3.0));
      const mesh = new Mesh(geo, mat);
      scene.add(mesh);

      const cam = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      cam.position.set(0, 0, 2);
      cam.lookAt(0, 0, 0);

      const rt = new RenderTarget(64, 64);
      renderer.setRenderTarget(rt);

      // Frame 1: only left quad (layer 0 = RED) active in drawRange [0..6)
      await renderer.renderAsync(scene, cam);
      const px1 = (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array;
      const left1 = sampleRgba(px1, 64, 16, 32);
      const right1 = sampleRgba(px1, 64, 48, 32);
      expect(left1[0]).toBeGreaterThan(150);
      expect(left1[2]).toBeLessThan(30);
      expect(right1[0]).toBeLessThan(15);
      expect(right1[2]).toBeLessThan(15);

      // Frame 2: dynamically append right quad (layer 1 = BLUE) into Uint32 index buffer & widen drawRange
      idxArr.set([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
      geo.setDrawRange(0, 12);
      if (geo.index) geo.index.needsUpdate = true;
      await renderer.renderAsync(scene, cam);
      const px2 = (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array;
      const left2 = sampleRgba(px2, 64, 16, 32);
      const right2 = sampleRgba(px2, 64, 48, 32);
      expect(left2[0]).toBeGreaterThan(150);
      expect(left2[2]).toBeLessThan(30);
      expect(right2[2]).toBeGreaterThan(150);
      expect(right2[0]).toBeLessThan(30);

      rt.dispose();
      geo.dispose();
      mat.dispose();
      arrTex.dispose();
    } finally {
      renderer.dispose();
    }
  });
});
