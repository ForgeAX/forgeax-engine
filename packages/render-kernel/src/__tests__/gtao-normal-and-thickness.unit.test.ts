import { describe, expect, it } from 'vitest';
import { createNativeRenderKernel, isNativeRenderKernelAvailable } from '../desktop/index.js';
import {
  buildGtaoHorizonWgsl,
  createGtaoKernelFeature,
  type GtaoNormalEncoding,
  gtaoNormalEncodingCode,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  WGSL_KERNEL_SSAO,
  WGSL_KERNEL_SSAO_MSAA,
} from '../index.js';

async function renderOverhangCornerGtao(opts: {
  readonly normalEncoding: GtaoNormalEncoding;
  readonly gbufferNormalMode: GtaoNormalEncoding;
  readonly radius: number;
  readonly thickness: number;
  readonly includeForegroundStrip?: boolean;
}): Promise<Uint8Array | undefined> {
  if (!isNativeRenderKernelAvailable()) return undefined;
  const kernelRes = createNativeRenderKernel({ width: 64, height: 64, headless: true });
  if (!kernelRes.ok) return undefined;
  const kernel = kernelRes.value;
  const renderer = KernelStandardSceneRenderer.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const gtao = createGtaoKernelFeature(renderer.assets, {
    radius: opts.radius,
    thickness: opts.thickness,
    intensity: 2.0,
    strength: 1.0,
    temporalBlend: 0,
    normalEncoding: opts.normalEncoding,
  }).unwrap();

  try {
    // Concave balcony overhang: downward-facing soffit (y = +1, N = (0, -1, 0)) + back wall (z = 0, N = (0, 0, +1))
    const positions = [
      // Back wall (z=0, facing +Z)
      -2, -1, 0, 2, -1, 0, 2, 1, 0, -2, 1, 0,
      // Overhang underside (y=+1, facing -Y)
      -2, 1, 0, 2, 1, 0, 2, 1, 2.2, -2, 1, 2.2,
    ];
    const normals = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0];
    const uvs = [0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1];
    const indices = [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7];

    if (opts.includeForegroundStrip === true) {
      // Thin foreground post at z = +1.8 (1.8m in front of the z=0 back wall -> dz = 1.8 > thickness 0.40)
      positions.push(-0.15, -1, 1.8, 0.15, -1, 1.8, 0.15, 0.4, 1.8, -0.15, 0.4, 1.8);
      normals.push(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1);
      uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
      indices.push(8, 9, 10, 8, 10, 11);
    }

    const verts = packKernelMeshVertices(positions, normals, uvs);
    renderer
      .ensureMesh({ key: 'overhang', vertices: verts, indices: new Uint16Array(indices) })
      .unwrap();
    renderer
      .ensureMaterial({
        key: 'matte',
        baseColor: [0.9, 0.9, 0.9, 1],
        unlit: true,
        doubleSided: true,
      })
      .unwrap();

    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const viewProj = new Float32Array(16);
    kernelMat4LookAt([0, 0.15, 3.6], [0, 0.55, 0], [0, 1, 0], view);
    kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 50, proj);
    kernelMat4Multiply(proj, view, viewProj);

    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    renderer.registerFeature(gtao.feature);
    renderer
      .renderFrame({
        width: 64,
        height: 64,
        camera: {
          viewProj,
          view,
          proj,
          position: [0, 0.15, 3.6],
          clearColor: [0.2, 0.2, 0.2, 1],
          tonemap: 'none',
          exposure: 1.0,
        },
        lights: [],
        objects: [
          { entityId: 1, meshKey: 'overhang', materialKey: 'matte', worldMatrix: identity },
        ],
        mrtGBuffer: true,
        gbufferNormalMode: opts.gbufferNormalMode,
        readbackTicketId: 4201,
      })
      .unwrap();
    const rb = (await renderer.readbackTicket(4201)).unwrap();
    return new Uint8Array(rb.pixels);
  } finally {
    gtao.dispose();
    renderer.dispose();
    kernel.dispose();
  }
}

describe('GTAO normal encoding unpack and independent radius/thickness gating', () => {
  it('maps normalEncoding modes to stable shader flag codes with view default', () => {
    expect(gtaoNormalEncodingCode(undefined)).toBe(0);
    expect(gtaoNormalEncodingCode('view')).toBe(0);
    expect(gtaoNormalEncodingCode('view-packed')).toBe(1);
    expect(gtaoNormalEncodingCode('world')).toBe(2);
  });

  it('emits view-packed [0,1]->[-1,1] unpack, world->view transform, and radius-independent thickness gate in WGSL', () => {
    for (const msaa of [false, true]) {
      const wgsl = buildGtaoHorizonWgsl(msaa);
      expect(wgsl).toContain('sampled_n4.xyz * 2.0 - vec3<f32>(1.0)');
      expect(wgsl).toContain('u_gtao.view_mat * vec4<f32>(sampled_n4.xyz, 0.0)');
      expect(wgsl).toContain('abs(v1.z) < thickness');
      expect(wgsl).toContain('abs(v2.z) < thickness');
      expect(wgsl).toContain('min(len1 / radius, 1.0)');
      expect(wgsl).toContain('min(len2 / radius, 1.0)');
      expect(wgsl).not.toContain('radius * thickness');
    }
  });

  it('matches view, view-packed, and world G-Buffer normal AO on downward-facing overhang underside on GPU', async () => {
    const viewPx = await renderOverhangCornerGtao({
      normalEncoding: 'view',
      gbufferNormalMode: 'view',
      radius: 1.2,
      thickness: 0.4,
    });
    if (viewPx === undefined) return;
    const packedPx = await renderOverhangCornerGtao({
      normalEncoding: 'view-packed',
      gbufferNormalMode: 'view-packed',
      radius: 1.2,
      thickness: 0.4,
    });
    const worldPx = await renderOverhangCornerGtao({
      normalEncoding: 'world',
      gbufferNormalMode: 'world',
      radius: 1.2,
      thickness: 0.4,
    });
    expect(packedPx).toBeDefined();
    expect(worldPx).toBeDefined();
    if (packedPx === undefined || worldPx === undefined) return;

    let maxPackedDiff = 0;
    let maxWorldDiff = 0;
    let overhangDarkMin = 255;
    let openWallBrightMax = 0;
    for (let y = 10; y < 54; y++) {
      for (let x = 16; x < 48; x++) {
        const off = (y * 64 + x) * 4;
        const v = viewPx[off] ?? 0;
        const p = packedPx[off] ?? 0;
        const w = worldPx[off] ?? 0;
        maxPackedDiff = Math.max(maxPackedDiff, Math.abs(v - p));
        maxWorldDiff = Math.max(maxWorldDiff, Math.abs(v - w));
        if (y >= 16 && y <= 28) overhangDarkMin = Math.min(overhangDarkMin, p);
        if (y >= 46 && y <= 52) openWallBrightMax = Math.max(openWallBrightMax, p);
      }
    }
    // View-packed and world encodings must match raw view normals within quantization tolerance.
    expect(maxPackedDiff).toBeLessThanOrEqual(2);
    expect(maxWorldDiff).toBeLessThanOrEqual(2);
    // Concave overhang corner must still darken significantly even with small thickness=0.40 and radius=1.2.
    expect(overhangDarkMin).toBeLessThan(openWallBrightMax - 25);
  });

  it('rejects foreground occluders beyond thickness without haloing background wall', async () => {
    const tight = await renderOverhangCornerGtao({
      normalEncoding: 'view-packed',
      gbufferNormalMode: 'view-packed',
      radius: 1.2,
      thickness: 0.4,
      includeForegroundStrip: true,
    });
    if (tight === undefined) return;
    const noStrip = await renderOverhangCornerGtao({
      normalEncoding: 'view-packed',
      gbufferNormalMode: 'view-packed',
      radius: 1.2,
      thickness: 0.4,
      includeForegroundStrip: false,
    });
    expect(noStrip).toBeDefined();
    if (noStrip === undefined) return;

    // Sample background wall pixels immediately adjacent to the foreground strip (dz = 1.8m > thickness 0.40m).
    let maxHaloDiff = 0;
    for (let y = 34; y <= 46; y++) {
      for (const x of [24, 25, 38, 39]) {
        const off = (y * 64 + x) * 4;
        maxHaloDiff = Math.max(maxHaloDiff, Math.abs((tight[off] ?? 0) - (noStrip[off] ?? 0)));
      }
    }
    expect(maxHaloDiff).toBeLessThanOrEqual(3);
  });

  it('reconstructs GTAO and SSAO view positions at exact depth-texel centers to prevent half-res banding', () => {
    for (const msaa of [false, true]) {
      const wgsl = buildGtaoHorizonWgsl(msaa);
      expect(wgsl).toContain('let uv0 = (vec2<f32>(coord) + 0.5) * inv_dims;');
      expect(wgsl).toContain('let p0 = reconstruct_view_pos(uv0, depth0);');
      expect(wgsl).toContain('let uv1_c = (vec2<f32>(c1) + 0.5) * inv_dims;');
      expect(wgsl).toContain('let v1 = reconstruct_view_pos(uv1_c, d1) - p0;');
      expect(wgsl).toContain('let uv2_c = (vec2<f32>(c2) + 0.5) * inv_dims;');
      expect(wgsl).toContain('let v2 = reconstruct_view_pos(uv2_c, d2) - p0;');
      expect(wgsl).not.toContain('reconstruct_view_pos(in.uv, depth0)');
      expect(wgsl).not.toContain('reconstruct_view_pos(uv1, d1)');
      expect(wgsl).not.toContain('reconstruct_view_pos(uv2, d2)');
    }
    for (const ssao of [WGSL_KERNEL_SSAO, WGSL_KERNEL_SSAO_MSAA]) {
      expect(ssao).toContain('let uv0 = (vec2<f32>(px) + 0.5) * inv_dims;');
      expect(ssao).toContain('let p0 = view_pos_from_depth(uv0, d0);');
      expect(ssao).toContain(
        'let sp = view_pos_from_depth((vec2<f32>(spx) + 0.5) * inv_dims, sd);',
      );
    }
  });

  it('produces uniform AO with zero horizontal banding on a grazing flat ground plane at half-res without G-Buffer', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 320;
    const height = 173; // odd height with scale=0.5 forces fractional half-res->full-res texel boundaries
    const kernelRes = createNativeRenderKernel({ width, height, headless: true });
    if (!kernelRes.ok) return;
    const kernel = kernelRes.value;
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const gtao = createGtaoKernelFeature(renderer.assets, {
      radius: 0.95,
      thickness: 0.44,
      intensity: 2.0,
      strength: 1.0,
      scale: 0.5,
      temporalBlend: 0,
    }).unwrap();
    try {
      const verts = packKernelMeshVertices(
        [-80, 0, -80, 80, 0, -80, 80, 0, 80, -80, 0, 80],
        [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
        [0, 0, 1, 0, 1, 1, 0, 1],
      );
      renderer
        .ensureMesh({
          key: 'ground',
          vertices: verts,
          indices: new Uint16Array([0, 2, 1, 0, 3, 2]),
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'asphalt',
          baseColor: [0.8, 0.8, 0.8, 1],
          unlit: true,
          doubleSided: true,
        })
        .unwrap();
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 1.8, 0], [0, 0.4, -5.0], [0, 1, 0], view);
      kernelMat4Perspective((50 * Math.PI) / 180, width / height, 0.25, 170, proj);
      kernelMat4Multiply(proj, view, viewProj);
      const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      renderer.registerFeature(gtao.feature);
      renderer
        .renderFrame({
          width,
          height,
          camera: {
            viewProj,
            view,
            proj,
            position: [0, 1.8, 0],
            clearColor: [0.5, 0.7, 0.9, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [],
          objects: [
            { entityId: 1, meshKey: 'ground', materialKey: 'asphalt', worldMatrix: identity },
          ],
          readbackTicketId: 4202,
        })
        .unwrap();
      const rb = (await renderer.readbackTicket(4202)).unwrap();
      let minRow = 255;
      let maxRow = 0;
      for (let y = Math.floor(height * 0.6); y < height - 6; y++) {
        let sum = 0;
        for (let x = 80; x < 240; x++) {
          sum += rb.pixels[(y * width + x) * 4] ?? 0;
        }
        const avg = sum / 160;
        minRow = Math.min(minRow, avg);
        maxRow = Math.max(maxRow, avg);
      }
      expect(maxRow - minRow).toBeLessThanOrEqual(4);
    } finally {
      gtao.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
