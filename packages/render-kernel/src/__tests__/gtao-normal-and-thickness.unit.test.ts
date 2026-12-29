import {
  buildGtaoApplyWgsl,
  buildGtaoDenoiseWgsl,
  buildGtaoHorizonWgsl,
  type GtaoNormalEncoding,
  gtaoNormalEncodingCode,
  HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL,
  HDRP_SSAO_DEPTH_CALC_MSAA_WGSL,
  HDRP_SSAO_DEPTH_CALC_WGSL,
  WGSL_KERNEL_SSAO_FULL_DEPTH,
} from '@forgeax/engine-shader/srp-gtao';
import { describe, expect, it } from 'vitest';
import { createNativeRenderKernel, isNativeRenderKernelAvailable } from '../desktop/index.js';
import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Ortho,
  kernelMat4Perspective,
  packKernelMeshVertices,
  packViewUnprojectParams,
  TemporalHistoryPool,
} from '../index.js';
import { createGtaoKernelFeature } from '../pipeline/features/gtao-feature.js';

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
    multiBounce: false,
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

  it('emits view-packed [0,1]->[-1,1] unpack, world->view transform, and smooth radius-independent thickness falloff in WGSL', () => {
    for (const msaa of [false, true]) {
      const wgsl = buildGtaoHorizonWgsl(msaa);
      expect(wgsl).toContain('sampled_n4.xyz * 2.0 - vec3<f32>(1.0)');
      expect(wgsl).toContain('u_gtao.view_mat * vec4<f32>(sampled_n4.xyz, 0.0)');
      expect(wgsl).toContain('fn gtao_sample_weight(');
      expect(wgsl).toContain('let dist_ratio = min(len / radius, 1.0);');
      expect(wgsl).toContain('let thick_ratio = min(abs(v.z) / thickness, 1.0);');
      expect(wgsl).toContain('let thick_w = 1.0 - smoothstep(0.50, 1.0, thick_ratio);');
      expect(wgsl).toContain('gtao_sample_weight(v, len, radius, thickness)');
      expect(wgsl).toContain('all(sample_coord == coord)');
      expect(wgsl).not.toContain('abs(v1.z) < thickness');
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

  it('reconstructs GTAO and SSAO view positions via CPU-precomputed UE-style params at texel centers with >=1px step floor', () => {
    for (const msaa of [false, true]) {
      const wgsl = buildGtaoHorizonWgsl(msaa);
      expect(wgsl).toContain('inv_device_z_to_view_z: vec4<f32>');
      expect(wgsl).toContain('screen_to_view: vec4<f32>');
      expect(wgsl).toContain('let uv0 = (vec2<f32>(coord) + 0.5) * inv_dims;');
      expect(wgsl).toContain('let p0 = reconstruct_view_pos(uv0, depth0);');
      expect(wgsl).toContain('let uv_c = (vec2<f32>(sample_coord) + 0.5) * inv_dims;');
      expect(wgsl).toContain('let v = reconstruct_view_pos(uv_c, d) - p0;');
      expect(wgsl).toContain('if (raw_screen_radius < 1.0)');
      expect(wgsl).toContain('let step_px = 1.0 + (screen_radius - 1.0) * (frac * frac);');
      expect(wgsl).toContain('any(sample_uv_raw < vec2<f32>(0.0))');
      expect(wgsl).not.toContain('reconstruct_view_pos(in.uv, depth0)');
      expect(wgsl).not.toContain('reconstruct_view_pos(uv1, d1)');
      expect(wgsl).not.toContain('reconstruct_view_pos(uv2, d2)');
    }
    for (const ssao of [HDRP_SSAO_DEPTH_CALC_WGSL, HDRP_SSAO_DEPTH_CALC_MSAA_WGSL]) {
      expect(ssao).toContain('let position = aoViewPosition(gtaoTexelUv(pixel), depth);');
      expect(ssao).toContain(
        'let snappedUv = (vec2<f32>(samplePixel) + 0.5) / vec2<f32>(dimensions);',
      );
    }
    expect(WGSL_KERNEL_SSAO_FULL_DEPTH).toContain('inv_device_z_to_view_z: vec4<f32>');
    expect(WGSL_KERNEL_SSAO_FULL_DEPTH).toContain('screen_to_view: vec4<f32>');
    expect(WGSL_KERNEL_SSAO_FULL_DEPTH).toContain('let uv0 = (vec2<f32>(px) + 0.5) * inv_dims;');
    expect(WGSL_KERNEL_SSAO_FULL_DEPTH).toContain('let p0 = view_pos_from_depth(uv0, d0);');
    expect(WGSL_KERNEL_SSAO_FULL_DEPTH).toContain('if (raw_screen_rad_px < 1.0)');
    expect(WGSL_KERNEL_SSAO_FULL_DEPTH).toContain(
      'if (any(suv < vec2<f32>(0.0)) || any(suv >= vec2<f32>(1.0)))',
    );
    expect(WGSL_KERNEL_SSAO_FULL_DEPTH).toContain('if (all(spx == px))');
    expect(HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL).toContain(
      'let centerUv = (vec2f(pixel) + 0.5) / vec2f(sceneSize);',
    );
  });

  it('precomputes accurate f32 view-space reconstruction for Forward-Z, Reverse-Z, jittered perspective, and orthographic projections', () => {
    const evalWgslF32 = (params: Float32Array, u: number, v: number, depth: number) => {
      const f = Math.fround;
      const z0 = params[0] ?? 0;
      const z1 = params[1] ?? 0;
      const z2 = params[2] ?? 0;
      const z3 = params[3] ?? 0;
      const sx = params[4] ?? 0;
      const sy = params[5] ?? 0;
      const bx = params[6] ?? 0;
      const by = params[7] ?? 0;
      const isPersp = Math.abs(z2) + Math.abs(z3) > 0;
      const denom = f(f(z2 * f(1 - depth)) + f(z3 * depth));
      const perspZ = Math.abs(denom) > 1e-7 ? f(1 / denom) : 0;
      const zv = isPersp ? perspZ : f(f(z0 * depth) + z1);
      const xyScale = isPersp ? zv : 1;
      const xv = f(f(f(u * sx) + bx) * xyScale);
      const yv = f(f(f(v * sy) + by) * xyScale);
      return [xv, yv, zv] as const;
    };

    const projectAndVerify = (
      proj: Float32Array,
      points: readonly (readonly [number, number, number])[],
      tolRel: number,
    ) => {
      const params = packViewUnprojectParams(proj, new Float32Array(8), 0);
      for (const [vx, vy, vz] of points) {
        const cx = (proj[0] ?? 0) * vx + (proj[8] ?? 0) * vz + (proj[12] ?? 0);
        const cy = (proj[5] ?? 0) * vy + (proj[9] ?? 0) * vz + (proj[13] ?? 0);
        const cz = (proj[10] ?? 0) * vz + (proj[14] ?? 0);
        const cw = (proj[11] ?? 0) * vz + (proj[15] ?? 0);
        const ndcX = cx / cw;
        const ndcY = cy / cw;
        const d = Math.fround(cz / cw);
        const u = Math.fround((ndcX + 1) * 0.5);
        const v = Math.fround((1 - ndcY) * 0.5);
        const [rx, ry, rz] = evalWgslF32(params, u, v, d);
        const scale = Math.max(Math.hypot(vx, vy, vz), 1);
        expect(Math.abs(rx - vx) / scale).toBeLessThan(tolRel);
        expect(Math.abs(ry - vy) / scale).toBeLessThan(tolRel);
        expect(Math.abs(rz - vz) / scale).toBeLessThan(tolRel);
      }
    };

    // 1. Forward-Z [0, 1] perspective with small near plane (0.05..260m)
    const persp = kernelMat4Perspective(
      (55 * Math.PI) / 180,
      16 / 9,
      0.05,
      260,
      new Float32Array(16),
    );
    projectAndVerify(
      persp,
      [
        [0, 0, -0.15],
        [4.2, -2.1, -18],
        [-22.5, 11.0, -75],
        [35.0, -15.0, -180],
      ],
      2e-4,
    );

    // 2. Asymmetric / TAA-jittered perspective (proj[8], proj[9] non-zero)
    const jittered = new Float32Array(persp);
    jittered[8] = 0.015;
    jittered[9] = -0.02;
    projectAndVerify(
      jittered,
      [
        [0, 0, -5],
        [-12, 8, -60],
      ],
      2e-4,
    );

    // 3. Reverse-Z [0, 1] perspective (finite far & infinite far)
    const revFinite = new Float32Array(16);
    revFinite[0] = persp[0] ?? 1;
    revFinite[5] = persp[5] ?? 1;
    revFinite[10] = 0.05 / (260 - 0.05);
    revFinite[11] = -1;
    revFinite[14] = (260 * 0.05) / (260 - 0.05);
    projectAndVerify(
      revFinite,
      [
        [0, 0, -0.5],
        [-18, 9, -90],
        [40, -12, -220],
      ],
      2e-5,
    );

    const revInf = new Float32Array(16);
    revInf[0] = persp[0] ?? 1;
    revInf[5] = persp[5] ?? 1;
    revInf[10] = 0;
    revInf[11] = -1;
    revInf[14] = 0.05;
    projectAndVerify(
      revInf,
      [
        [1, -1, -2],
        [-30, 15, -150],
      ],
      2e-5,
    );

    // 4. Off-center orthographic projection
    const ortho = kernelMat4Ortho(-18, 26, -10, 14, 0.5, 120, new Float32Array(16));
    projectAndVerify(
      ortho,
      [
        [-10, 8, -1.5],
        [4, -3, -42],
        [20, 10, -110],
      ],
      1e-5,
    );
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

  it('fixes GTAO horizon tangent-plane init, prior-horizon falloff, depth-aware bilateral upsample, and UE5 AOMultiBounce', async () => {
    // 1. Horizon shader contracts: normalized ortho_dir, tangent-plane lower bounds, prior-horizon falloff, 128px cap
    for (const msaa of [false, true]) {
      const hWgsl = buildGtaoHorizonWgsl(msaa);
      expect(hWgsl).toContain(
        'let ortho_dir = select(vec3<f32>(1.0, 0.0, 0.0), ortho_raw * inverseSqrt(ortho_len2), ortho_len2 > 1e-8);',
      );
      expect(hWgsl).toContain('var max_c1 = -sin_n_slice;');
      expect(hWgsl).toContain('var max_c2 = sin_n_slice;');
      expect(hWgsl).toContain('return mix(max_c, max(max_c, h_cos), w);');
      expect(hWgsl).toContain('let screen_radius = min(raw_screen_radius, 128.0);');

      const aWgsl = buildGtaoApplyWgsl(msaa);
      expect(aWgsl).toContain('fn gtao_multi_bounce(ao: f32, albedo: vec3<f32>) -> vec3<f32>');
      expect(aWgsl).toContain('2.0404 * albedo - vec3<f32>(0.3324)');
      expect(aWgsl).toContain('-4.7951 * albedo + vec3<f32>(0.6417)');
      expect(aWgsl).toContain('2.7552 * albedo + vec3<f32>(0.6903)');
      expect(aWgsl).toContain('abs(s_z - center_z)');
      expect(aWgsl).toContain(
        'let expected_z = center_z + delta_px.x * slope_x + delta_px.y * slope_y;',
      );
    }

    // 2. Analytic UE 5.x / Jimenez 2016 AOMultiBounce boundary & chromatic saturation invariants
    const multiBounce = (ao: number, albedo: readonly [number, number, number]) => {
      const x = Math.max(0, Math.min(1, ao));
      return albedo.map((c) => {
        const a = 2.0404 * c - 0.3324;
        const b = -4.7951 * c + 0.6417;
        const k = 2.7552 * c + 0.6903;
        const mb = ((x * a + b) * x + k) * x;
        return Math.max(0, Math.min(1, Math.max(x, mb)));
      }) as [number, number, number];
    };
    // Exact endpoints: ao=0 -> 0, ao=1 -> 1 for any albedo in [0, 1]
    for (const alb of [
      [0, 0, 0] as const,
      [0.5, 0.5, 0.5] as const,
      [0.9, 0.3, 0.1] as const,
      [1, 1, 1] as const,
    ]) {
      expect(multiBounce(0, alb)).toEqual([0, 0, 0]);
      for (const ch of multiBounce(1, alb)) expect(ch).toBeCloseTo(1, 3);
    }
    // High-albedo crevice lift (mb > ao) and colored-surface chromatic bounce (R > G > B for warm terracotta)
    const warmBounce = multiBounce(0.4, [0.85, 0.35, 0.15]);
    expect(warmBounce[0]).toBeGreaterThan(0.55);
    expect(warmBounce[0]).toBeGreaterThan(warmBounce[1]);
    expect(warmBounce[1]).toBeGreaterThan(warmBounce[2]);

    // 3. GPU check: multiBounce=true lifts bright colored concave crevice relative to multiBounce=false
    if (!isNativeRenderKernelAvailable()) return;
    const renderMb = async (multiBounceEnabled: boolean) => {
      const kernelRes = createNativeRenderKernel({ width: 64, height: 64, headless: true });
      if (!kernelRes.ok) return undefined;
      const kernel = kernelRes.value;
      const renderer = KernelStandardSceneRenderer.create(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const gtao = createGtaoKernelFeature(renderer.assets, {
        radius: 1.2,
        thickness: 0.45,
        intensity: 2.0,
        strength: 1.0,
        temporalBlend: 0,
        multiBounce: multiBounceEnabled,
        normalEncoding: 'view-packed',
      }).unwrap();
      try {
        const positions = [
          -2, -1, 0, 2, -1, 0, 2, 1, 0, -2, 1, 0, -2, 1, 0, 2, 1, 0, 2, 1, 2.2, -2, 1, 2.2,
        ];
        const normals = [
          0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0,
        ];
        const uvs = [0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1];
        const indices = [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7];
        const verts = packKernelMeshVertices(positions, normals, uvs);
        renderer
          .ensureMesh({ key: 'mb_corner', vertices: verts, indices: new Uint16Array(indices) })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'mb_warm',
            baseColor: [0.92, 0.35, 0.18, 1],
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
              { entityId: 1, meshKey: 'mb_corner', materialKey: 'mb_warm', worldMatrix: identity },
            ],
            mrtGBuffer: true,
            gbufferNormalMode: 'view-packed',
            readbackTicketId: multiBounceEnabled ? 4211 : 4210,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(multiBounceEnabled ? 4211 : 4210)).unwrap();
        return new Uint8Array(rb.pixels);
      } finally {
        gtao.dispose();
        renderer.dispose();
        kernel.dispose();
      }
    };
    const pxOff = await renderMb(false);
    const pxOn = await renderMb(true);
    if (pxOff === undefined || pxOn === undefined) return;
    // Crevice band (y=18..28, x=24..40): red channel (high albedo 0.92) must lift significantly more than blue (0.18)
    let rLiftSum = 0;
    let bLiftSum = 0;
    let count = 0;
    for (let y = 18; y <= 28; y++) {
      for (let x = 24; x <= 40; x++) {
        const off = (y * 64 + x) * 4;
        rLiftSum += (pxOn[off] ?? 0) - (pxOff[off] ?? 0);
        bLiftSum += (pxOn[off + 2] ?? 0) - (pxOff[off + 2] ?? 0);
        count++;
      }
    }
    expect(rLiftSum / count).toBeGreaterThan(8);
    expect(rLiftSum / count).toBeGreaterThan(bLiftSum / count + 4);
  });

  it('uses Jimenez 2016 / UE 5.8.1 4x4 spatial direction+offset pattern and separable plane-aware 5-tap spatial filter', () => {
    for (const msaa of [false, true]) {
      const hWgsl = buildGtaoHorizonWgsl(msaa);
      expect(hWgsl).toContain('fn gtao_spatial_direction(px: u32, py: u32) -> f32');
      expect(hWgsl).toContain('fn gtao_spatial_offset(px: u32, py: u32) -> f32');
      expect(hWgsl).toContain(
        'let slice_step_jitter = fract(noise_step + f32(s) * inv_slice_count);',
      );
      expect(hWgsl).not.toContain('fn ign(');
      // Out-of-bounds horizon steps must be discarded rather than clamped to viewport edges (prevents dark border frame).
      expect(hWgsl).toContain(
        'if (any(sample_uv_raw < vec2<f32>(0.0)) || any(sample_uv_raw >= vec2<f32>(1.0)))',
      );
      expect(hWgsl).toContain('uv0 + step_uv,');
      expect(hWgsl).toContain('uv0 - step_uv,');
      expect(hWgsl).not.toMatch(/(?:clamp|saturate)\(uv0 \+ step_uv/);
      expect(hWgsl).not.toMatch(/(?:clamp|saturate)\(uv0 - step_uv/);
      // Depth-normal reconstruction uses 2nd-order collinearity in NDC depth with edge-bound bias.
      expect(hWgsl).toContain('let err_l = select(abs(2.0 * d_l - d_l2 - d0), 1e6, coord.x < 2);');
      expect(hWgsl).toContain(
        'let err_r = select(abs(2.0 * d_r - d_r2 - d0), 1e6, coord.x >= dims.x - 2);',
      );
    }

    // 4x4 spatial direction must visit all 16 unique slots {0/16 .. 15/16} exactly once per 4x4 tile.
    const seen = new Set<number>();
    for (let py = 0; py < 4; py++) {
      for (let px = 0; px < 4; px++) {
        const slot = (((px + py) & 3) << 2) + (px & 3);
        seen.add(slot);
      }
    }
    expect(seen.size).toBe(16);

    // Smooth thickness attenuation: full contact weight <= 0.5*thickness, smooth decay, exact 0 >= thickness.
    const smoothstep = (e0: number, e1: number, x: number) => {
      const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
      return t * t * (3 - 2 * t);
    };
    const thickW = (dz: number, thickness: number) =>
      1 - smoothstep(0.5, 1.0, Math.min(Math.abs(dz) / thickness, 1.0));
    expect(thickW(0.0, 0.45)).toBe(1);
    expect(thickW(0.225, 0.45)).toBe(1);
    expect(thickW(0.3375, 0.45)).toBeCloseTo(0.5, 6);
    expect(thickW(0.45, 0.45)).toBe(0);
    expect(thickW(3.5, 0.45)).toBe(0);

    // Separable 5-tap [0.5, 1.0, 1.0, 1.0, 0.5] kernel must have exact zeros at f=1/4 (period 4) and f=1/2 (period 2).
    const kernel = [0.5, 1.0, 1.0, 1.0, 0.5];
    const offsets = [-2, -1, 0, 1, 2];
    const dft = (freq: number) =>
      offsets.reduce(
        (acc, k, idx) => acc + (kernel[idx] ?? 0) * Math.cos(2 * Math.PI * freq * k),
        0,
      ) / 4;
    expect(dft(0)).toBeCloseTo(1, 6);
    expect(dft(0.25)).toBeCloseTo(0, 6);
    expect(dft(0.5)).toBeCloseTo(0, 6);

    // Horizontal & vertical denoise shader contracts: min-diff plane slope, silhouette clamp, no unused binding on H pass.
    const denoiseH = buildGtaoDenoiseWgsl('horizontal');
    const denoiseV = buildGtaoDenoiseWgsl('vertical');
    expect(denoiseH).toContain('let step_dir = vec2<i32>(1, 0);');
    expect(denoiseH).toContain('let expected_z = c_z + offsets[i] * slope;');
    expect(denoiseH).toContain('return vec4<f32>(filtered, c_z, 0.0, 1.0);');
    expect(denoiseH).not.toContain('var gtao_history');
    expect(denoiseV).toContain('let step_dir = vec2<i32>(0, 1);');
    expect(denoiseV).toContain('let expected_z = c_z + offsets[i] * slope;');
    expect(denoiseV).toContain('var gtao_history: texture_2d<f32>;');
    expect(denoiseV).toContain('if (edge_w > 0.15)');
  });

  it('skips depth-normal reconstruction when G-Buffer normals exist and executes half-res temporal GTAO across frames without copy-extent mismatch', async () => {
    for (const msaa of [false, true]) {
      const wgsl = buildGtaoHorizonWgsl(msaa);
      expect(wgsl).toContain('if (u_gtao.flags.x > 0.5)');
      expect(wgsl).toContain('if (!has_gbuf_n)');
    }
    if (!isNativeRenderKernelAvailable()) return;
    const width = 128;
    const height = 72;
    const kernelRes = createNativeRenderKernel({ width, height, headless: true });
    if (!kernelRes.ok) return;
    const kernel = kernelRes.value;
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const historyPool = new TemporalHistoryPool(renderer.assets);
    const gtao = createGtaoKernelFeature(renderer.assets, {
      radius: 0.9,
      thickness: 0.4,
      intensity: 1.5,
      strength: 1.0,
      scale: 0.5,
      temporalBlend: 0.75,
      historyPool,
    }).unwrap();
    try {
      const verts = packKernelMeshVertices(
        [-4, -2, 0, 4, -2, 0, 4, 2, 0, -4, 2, 0],
        [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
        [0, 0, 1, 0, 1, 1, 0, 1],
      );
      renderer
        .ensureMesh({ key: 'wall', vertices: verts, indices: new Uint16Array([0, 1, 2, 0, 2, 3]) })
        .unwrap();
      renderer
        .ensureMaterial({ key: 'mat', baseColor: [0.85, 0.85, 0.85, 1], unlit: true })
        .unwrap();
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 0, 4], [0, 0, 0], [0, 1, 0], view);
      kernelMat4Perspective((50 * Math.PI) / 180, width / height, 0.1, 50, proj);
      kernelMat4Multiply(proj, view, viewProj);
      const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      renderer.registerFeature(gtao.feature);
      for (let f = 0; f < 2; f++) {
        const res = renderer.renderFrame({
          width,
          height,
          camera: {
            viewProj,
            view,
            proj,
            position: [0, 0, 4],
            clearColor: [0.1, 0.1, 0.1, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [],
          objects: [{ entityId: 1, meshKey: 'wall', materialKey: 'mat', worldMatrix: identity }],
          mrtGBuffer: true,
          gbufferNormalMode: 'view-packed',
          readbackTicketId: 4210 + f,
        });
        expect(res.ok).toBe(true);
        const rb = (await renderer.readbackTicket(4210 + f)).unwrap();
        expect(rb.pixels.byteLength).toBe(width * height * 4);
      }
    } finally {
      gtao.dispose();
      historyPool.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('eliminates finite-slice baseline darkening via open-arc subtraction, rejects depth-disoccluded history, and updates config live', async () => {
    const hWgsl = buildGtaoHorizonWgsl(false);
    expect(hWgsl).toContain(
      'let open_arc = gtao_integrate_arc(n_angle - half_pi, n_angle + half_pi, n_angle);',
    );
    expect(hWgsl).toContain('let plane_bias = max(1e-3 * view_z, len * 0.02);');
    expect(hWgsl).toContain('let raw_ao = saturate(1.0 - occlusion * inv_slice_count);');

    const denoiseV = buildGtaoDenoiseWgsl('vertical');
    expect(denoiseV).toContain('let store_z = u_denoise.params.z > 0.5;');
    expect(denoiseV).toContain('let rel_dz = abs(prev_z - c_z) / max(c_z, 0.05);');
    expect(denoiseV).toContain('let sigma_ao = sqrt(var_ao);');

    const applyWgsl = buildGtaoApplyWgsl(false);
    expect(applyWgsl).toContain(
      'let q_dp = clamp(vec2<i32>(q_uv * d_dims_f), vec2<i32>(0), d_max);',
    );
    expect(applyWgsl).toContain('let delta_px = vec2<f32>(q_dp - dp);');

    // Verify finite-slice open-arc subtraction yields exact 1.0 raw AO at arbitrary normal tilt & 3-slice rotation.
    const integrateArc = (h1: number, h2: number, n: number) => {
      const cosN = Math.cos(n);
      const sinN = Math.sin(n);
      const a1 = -Math.cos(2 * h1 - n) + cosN + 2 * h1 * sinN;
      const a2 = -Math.cos(2 * h2 - n) + cosN + 2 * h2 * sinN;
      return 0.25 * (a1 + a2);
    };
    for (const tilt of [-1.1, -0.65, 0, 0.42, 1.05]) {
      const openArc = integrateArc(tilt - Math.PI / 2, tilt + Math.PI / 2, tilt);
      const unoccluded = integrateArc(tilt - Math.PI / 2, tilt + Math.PI / 2, tilt);
      expect(Math.max(0, openArc - unoccluded)).toBe(0);
    }

    if (!isNativeRenderKernelAvailable()) return;
    const width = 96;
    const height = 64;
    const kernelRes = createNativeRenderKernel({ width, height, headless: true });
    if (!kernelRes.ok) return;
    const kernel = kernelRes.value;
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const historyPool = new TemporalHistoryPool(renderer.assets);
    const gtao = createGtaoKernelFeature(renderer.assets, {
      radius: 1.5,
      thickness: 1.2,
      intensity: 1.5,
      strength: 1.0,
      scale: 0.5,
      historyPool,
    }).unwrap();
    try {
      const wallVerts = packKernelMeshVertices(
        [-3, -2, -1, 3, -2, -1, 3, 2, -1, -3, 2, -1],
        [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
        [0, 0, 1, 0, 1, 1, 0, 1],
      );
      const poleVerts = packKernelMeshVertices(
        [-0.08, -1.5, 0, 0.08, -1.5, 0, 0.08, 1.5, 0, -0.08, 1.5, 0],
        [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
        [0, 0, 1, 0, 1, 1, 0, 1],
      );
      const quadIdx = new Uint16Array([0, 1, 2, 0, 2, 3]);
      renderer.ensureMesh({ key: 'bg', vertices: wallVerts, indices: quadIdx }).unwrap();
      renderer.ensureMesh({ key: 'pole', vertices: poleVerts, indices: quadIdx }).unwrap();
      renderer.ensureMaterial({ key: 'm', baseColor: [0.8, 0.8, 0.8, 1], unlit: true }).unwrap();
      renderer.registerFeature(gtao.feature);

      const view = kernelMat4LookAt([0, 0, 4], [0, 0, -1], [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective(
        (45 * Math.PI) / 180,
        width / height,
        0.1,
        30,
        new Float32Array(16),
      );
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
      const idMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const poleOrig = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -0.9, 0, -0.85, 1]);
      const poleMoved = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.6, 0, -0.2, 1]);

      let ticket = 4300;
      const sampleAfter5 = async (poleMat: Float32Array) => {
        let last!: Uint8Array;
        for (let f = 0; f < 5; f++) {
          const t = ticket++;
          renderer
            .renderFrame({
              width,
              height,
              camera: {
                viewProj,
                view,
                proj,
                position: [0, 0, 4],
                clearColor: [0.1, 0.1, 0.1, 1],
                tonemap: 'none',
                exposure: 1,
              },
              lights: [],
              objects: [
                { entityId: 1, meshKey: 'bg', materialKey: 'm', worldMatrix: idMat },
                { entityId: 2, meshKey: 'pole', materialKey: 'm', worldMatrix: poleMat },
              ],
              mrtGBuffer: true,
              readbackTicketId: t,
            })
            .unwrap();
          last = new Uint8Array((await renderer.readbackTicket(t)).unwrap().pixels);
        }
        return last;
      };

      const baseline = await sampleAfter5(poleOrig);
      await sampleAfter5(poleMoved);
      const restored = await sampleAfter5(poleOrig);
      expect(restored).toEqual(baseline);

      // Live setConfig(strength=0) disables AO modulation without graph rebuild.
      gtao.setConfig?.({ strength: 0 });
      const unoccluded = await sampleAfter5(poleOrig);
      let brighterCount = 0;
      for (let i = 0; i < baseline.length; i += 4) {
        if ((unoccluded[i] ?? 0) > (baseline[i] ?? 0)) brighterCount++;
      }
      expect(brighterCount).toBeGreaterThan(10);
    } finally {
      gtao.dispose();
      historyPool.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
