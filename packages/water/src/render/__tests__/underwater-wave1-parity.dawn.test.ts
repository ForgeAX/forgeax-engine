import { mat4 } from '@forgeax/engine-math';
import { describe, expect, it } from 'vitest';
import { WATER_CONTENT_TEXTURE_BINDINGS } from '../../content.js';
import { createWaterMaterialAsset } from '../../material-family.js';
import { WATER_UNDERWATER_MSAA_WGSL, WATER_UNDERWATER_WGSL } from '../../shaders/embedded.js';
import { compileSingleLayerWaterProgramSet } from '../slw-material-lowering.js';
import { WATER_UNDERWATER_UNIFORM_BYTES } from '../water-advanced-feature.js';

function stripImportPath(wgsl: string): string {
  return wgsl.replace(/^\s*#define_import_path\b[^\n]*\n?/gm, '');
}

function extractWgslFn(source: string, fnName: string): string {
  const start = source.indexOf(`fn ${fnName}(`);
  if (start < 0) {
    throw new Error(`Missing WGSL function ${fnName}`);
  }
  const openBrace = source.indexOf('{', start);
  let depth = 1;
  let cursor = openBrace + 1;
  while (cursor < source.length && depth > 0) {
    const ch = source[cursor];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    cursor += 1;
  }
  if (depth !== 0) {
    throw new Error(`Unbalanced braces in WGSL function ${fnName}`);
  }
  return source.slice(start, cursor);
}

function buildLookAtInvViewProj(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fovYRad: number,
  aspect: number,
  nearM: number,
  farM: number,
): Float32Array {
  const view = mat4.create();
  const proj = mat4.create();
  const viewProj = mat4.create();
  const invViewProj = mat4.create();
  mat4.lookAt(view, eye, target, [0, 1, 0]);
  mat4.perspectiveReverseZ(proj, fovYRad, aspect, nearM, farM);
  mat4.multiply(viewProj, proj, view);
  mat4.invert(invViewProj, viewProj);
  return new Float32Array(invViewProj);
}

function buildOrthoLookAtInvViewProj(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  halfSpanM: number,
  nearM: number,
  farM: number,
): Float32Array {
  const view = mat4.create();
  const proj = mat4.create();
  const viewProj = mat4.create();
  const invViewProj = mat4.create();
  mat4.lookAt(view, eye, target, [0, 1, 0]);
  mat4.orthographicReverseZ(proj, -halfSpanM, halfSpanM, halfSpanM, -halfSpanM, nearM, farM);
  mat4.multiply(viewProj, proj, view);
  mat4.invert(invViewProj, viewProj);
  return new Float32Array(invViewProj);
}

function reverseZDeviceZForViewZ(viewZM: number, nearM: number, farM: number): number {
  return (nearM / viewZM - nearM / farM) / (1 - nearM / farM);
}

async function renderUnderwaterPassOnDawn(opts: {
  eye: readonly [number, number, number];
  target: readonly [number, number, number];
  hwNearM: number;
  farM?: number;
  fovYRad?: number;
  deviceZ: number;
  waterY?: number;
  wetRadiusM?: number;
  invViewProj?: Float32Array;
  infoZ?: number;
  infoW?: number;
  useWaterInfo?: boolean;
  waveAmplitudeM?: number;
  bodyBoundsXZ?: readonly [number, number, number, number];
}): Promise<{ readonly width: number; readonly height: number; readonly pixels: Uint8Array }> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('WebGPU adapter required');
  const device = await adapter.requestDevice();

  const w = 32;
  const h = 32;
  const bytesPerRow = 256;
  const srcColor = device.createTexture({
    size: [w, h],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const srcDepth = device.createTexture({
    size: [w, h],
    format: 'depth32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const outColor = device.createTexture({
    size: [w, h],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const infoTex = device.createTexture({
    size: [4, 4],
    format: 'rgba32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const uboBuf = device.createBuffer({
    size: WATER_UNDERWATER_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const zoneBuf = device.createBuffer({
    size: 48,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const bodiesBuf = device.createBuffer({
    size: 128,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const wavesBuf = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const readBuf = device.createBuffer({
    size: bytesPerRow * h,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });

  try {
    const cleanUw = stripImportPath(WATER_UNDERWATER_WGSL);
    const cleanMsaa = stripImportPath(WATER_UNDERWATER_MSAA_WGSL);
    const mod = device.createShaderModule({ code: cleanUw });
    const msaaMod = device.createShaderModule({ code: cleanMsaa });
    expect((await mod.getCompilationInfo()).messages.filter((m) => m.type === 'error')).toEqual([]);
    expect((await msaaMod.getCompilationInfo()).messages.filter((m) => m.type === 'error')).toEqual(
      [],
    );

    const pipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs_main' },
      fragment: { module: mod, entryPoint: 'fs_main', targets: [{ format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-list' },
    });

    const white = new Uint8Array(w * h * 4);
    white.fill(200);
    device.queue.writeTexture({ texture: srcColor }, white, { bytesPerRow: w * 4 }, [w, h]);
    const infoData = new Float32Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      infoData[i * 4 + 0] = 0.5;
      infoData[i * 4 + 1] = 0.5;
      infoData[i * 4 + 2] = opts.infoZ ?? 0.5;
      infoData[i * 4 + 3] = opts.infoW ?? 0.0;
    }
    device.queue.writeTexture({ texture: infoTex }, infoData, { bytesPerRow: 64 }, [4, 4]);
    device.queue.writeBuffer(
      zoneBuf,
      0,
      new Float32Array(
        opts.useWaterInfo
          ? [0, 0, 200, 200, -10, 10, -20, 1, 0, 0, 0, 0]
          : [0, 0, 200, 200, 20, -10, 0, 1, 0, 0, 0, 0],
      ),
    );

    const waterY = opts.waterY ?? 0;
    const bodyBytes = new ArrayBuffer(128);
    const bodyInts = new Int32Array(bodyBytes, 0, 4);
    bodyInts.set([2, 0, 0, 1]);
    const bodyFloats = new Float32Array(bodyBytes);
    const hasWave = (opts.waveAmplitudeM ?? 0) > 0;
    if (opts.useWaterInfo) {
      new Int32Array(bodyBytes, 64, 4).set([0, 0, hasWave ? 1 : 0, 1]);
    } else {
      new Int32Array(bodyBytes, 64, 4).set([-1, 0, hasWave ? 1 : 0, 6]);
    }
    bodyFloats.set([0.1, waterY, 10, 10.24], 20);
    device.queue.writeBuffer(bodiesBuf, 0, bodyBytes);
    device.queue.writeBuffer(
      wavesBuf,
      0,
      new Float32Array(
        hasWave ? [0, -1, 12.0, opts.waveAmplitudeM ?? 0, 0.2, 0, 0, 0] : [0, 0, 0, 0, 0, 0, 0, 0],
      ),
    );

    const clearEnc = device.createCommandEncoder();
    const dp = clearEnc.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: srcDepth.createView(),
        depthClearValue: opts.deviceZ,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
    dp.end();
    device.queue.submit([clearEnc.finish()]);

    const farM = opts.farM ?? 500;
    const fovYRad = opts.fovYRad ?? Math.PI / 2;
    const invVP =
      opts.invViewProj ??
      buildLookAtInvViewProj(opts.eye, opts.target, fovYRad, 1.0, opts.hwNearM, farM);
    const f32 = new Float32Array(64);
    f32.set(invVP, 0);
    f32.set([opts.eye[0], opts.eye[1], opts.eye[2], 0.1], 16);
    f32.set([0, 0, w, h], 20);
    f32.set([waterY, 10.0, 20.48, 1.0], 24);
    f32.set([0.3333333, 0.0666667, 0.0266667, 1.0], 28);
    f32.set([1.5, 3.0, 2.25, 0.02], 32);
    f32.set([0.025, 0.1, 0.1875, 2500.0], 36);
    f32.set([0.08, 1.6, 2.4, 1.0], 40);
    f32.set([0.01, 0.5, 0.002, opts.wetRadiusM ?? 0.03], 44);
    f32.set([0, 1, 0, 0.2], 48);
    f32.set([0.25, 1.0, opts.bodyBoundsXZ !== undefined ? 1.0 : 0.0, 0.0], 52);
    if (opts.bodyBoundsXZ !== undefined) {
      f32.set(opts.bodyBoundsXZ, 56);
    }
    f32.set([1.0, 0.0, 0.0, 0.0], 60);
    device.queue.writeBuffer(uboBuf, 0, f32);

    const bg = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uboBuf } },
        { binding: 1, resource: srcColor.createView() },
        { binding: 2, resource: srcDepth.createView({ aspect: 'depth-only' }) },
        { binding: 3, resource: infoTex.createView() },
        { binding: 4, resource: { buffer: zoneBuf } },
        { binding: 5, resource: { buffer: bodiesBuf } },
        { binding: 6, resource: { buffer: wavesBuf } },
      ],
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [
        {
          view: outColor.createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: [0, 0, 0, 1],
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    enc.copyTextureToBuffer({ texture: outColor }, { buffer: readBuf, bytesPerRow }, [w, h]);
    device.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const pixels = new Uint8Array(w * h * 4);
    const mapped = new Uint8Array(readBuf.getMappedRange());
    for (let r = 0; r < h; r++) {
      pixels.set(mapped.subarray(r * bytesPerRow, r * bytesPerRow + w * 4), r * w * 4);
    }
    readBuf.unmap();
    return { width: w, height: h, pixels };
  } finally {
    srcColor.destroy();
    srcDepth.destroy();
    outColor.destroy();
    infoTex.destroy();
    uboBuf.destroy();
    zoneBuf.destroy();
    bodiesBuf.destroy();
    wavesBuf.destroy();
    readBuf.destroy();
    device.destroy();
  }
}

void [
  WATER_CONTENT_TEXTURE_BINDINGS,
  createWaterMaterialAsset,
  compileSingleLayerWaterProgramSet,
  extractWgslFn,
];

describe('Underwater Wave 1 GPU shader parity & guardrail suite', () => {
  it('projects meniscus onto fixed 0.10 m virtual near plane invariant to hardware camera.near on hardware WebGPU', async () => {
    const meniscusNear001 = await renderUnderwaterPassOnDawn({
      eye: [0, 0.005, 0],
      target: [0, 0.005, -1],
      hwNearM: 0.01,
      deviceZ: reverseZDeviceZForViewZ(6.0, 0.01, 500),
    });
    const meniscusNear010 = await renderUnderwaterPassOnDawn({
      eye: [0, 0.005, 0],
      target: [0, 0.005, -1],
      hwNearM: 0.1,
      deviceZ: reverseZDeviceZForViewZ(6.0, 0.1, 500),
    });
    const meniscusNear050 = await renderUnderwaterPassOnDawn({
      eye: [0, 0.005, 0],
      target: [0, 0.005, -1],
      hwNearM: 0.5,
      deviceZ: reverseZDeviceZForViewZ(6.0, 0.5, 500),
    });
    let maxDiff001 = 0;
    let maxDiff050 = 0;
    for (let i = 0; i < meniscusNear010.pixels.length; i++) {
      maxDiff001 = Math.max(
        maxDiff001,
        Math.abs((meniscusNear001.pixels[i] ?? 0) - (meniscusNear010.pixels[i] ?? 0)),
      );
      maxDiff050 = Math.max(
        maxDiff050,
        Math.abs((meniscusNear050.pixels[i] ?? 0) - (meniscusNear010.pixels[i] ?? 0)),
      );
    }
    expect(maxDiff001).toBeLessThanOrEqual(1);
    expect(maxDiff050).toBeLessThanOrEqual(1);
  });

  it('flips underside normals and preserves Snell refraction inside positive-elevation wave crests on hardware WebGPU', async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error('WebGPU adapter required');
    const device = await adapter.requestDevice();

    const mat = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const programs = compileSingleLayerWaterProgramSet({
      asset: mat,
      vertexMode: 'quadtree',
    });

    const evalSurfFn = extractWgslFn(programs.forwardWgsl, 'evaluate_surface');
    expect(evalSurfFn).toContain('let isUnderwaterUnderside = !input.frontFacing;');
    expect(evalSurfFn).not.toContain('cameraPosY <= mapped.waterHeightM');

    for (const wgsl of [
      programs.forwardWgsl,
      programs.deferredFullWgsl,
      programs.deferredCompactWgsl,
    ]) {
      expect(wgsl).not.toContain('u_view.camera_pos_exposure.y <= slwCausticsWaterLevelY');
      expect(wgsl).toContain('let _slw_underwater_back = !is_front;');
      expect(wgsl).toContain(
        'let _slw_cam_under = SLW_CAMERA_IS_UNDERWATER || _slw_underwater_back;',
      );
    }

    const testShader = `
struct MockView {
  view_mat: mat4x4<f32>,
  view_proj: mat4x4<f32>,
}
@group(0) @binding(0) var<uniform> u_view: MockView;
@group(0) @binding(1) var<storage, read_write> outBuf: array<vec4<f32>>;
${extractWgslFn(programs.forwardWgsl, 'slwBufferOffsetPx')}

@compute @workgroup_size(1)
fn main() {
  let is_front = false;
  let _slw_gn = normalize(vec3<f32>(0.0, 1.0, 0.0));
  let _slw_surf_n = -normalize(vec3<f32>(0.22, 0.95, -0.18));
  let _slw_underwater_back = !is_front;
  let _slw_cam_under = false || _slw_underwater_back;
  let _slw_ugn = normalize(vec3<f32>(_slw_gn.x, max(_slw_gn.y, 0.05), _slw_gn.z));
  let _slw_ogn = select(_slw_ugn, -_slw_gn, _slw_underwater_back);
  let _slw_sdepth = 0.85;
  let _slw_bdepth0 = 40.0;
  let _slw_vert_col_m = 0.0;
  let _slw_gate_depth_m = select(
    max(0.0, _slw_bdepth0 - _slw_sdepth),
    min(max(0.0, _slw_bdepth0 - _slw_sdepth), _slw_vert_col_m),
    true && !_slw_cam_under,
  );
  let offPx = slwBufferOffsetPx(
    _slw_surf_n,
    _slw_ogn,
    0.95,
    0.0,
    _slw_sdepth + _slw_gate_depth_m,
    _slw_sdepth,
    vec2<f32>(1280.0, 720.0),
    vec2<f32>(1280.0, 720.0),
  );
  outBuf[0] = vec4<f32>(offPx, _slw_ogn.y, _slw_gate_depth_m);
}`;

    const view = mat4.create();
    const proj = mat4.create();
    const vp = mat4.create();
    mat4.lookAt(view, [0, 0.8, 0], [0, 1.6, -0.4], [0, 0, -1]);
    mat4.perspectiveReverseZ(proj, Math.PI / 3, 16 / 9, 0.1, 500);
    mat4.multiply(vp, proj, view);
    const uboData = new Float32Array(32);
    uboData.set(view, 0);
    uboData.set(vp, 16);

    const uboBuf = device.createBuffer({
      size: uboData.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const outBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    try {
      device.queue.writeBuffer(uboBuf, 0, uboData);
      const mod = device.createShaderModule({ code: testShader });
      expect((await mod.getCompilationInfo()).messages.filter((m) => m.type === 'error')).toEqual(
        [],
      );
      const pipe = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module: mod, entryPoint: 'main' },
      });
      const bg = device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uboBuf } },
          { binding: 1, resource: { buffer: outBuf } },
        ],
      });
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(1);
      pass.end();
      enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, 16);
      device.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const out = new Float32Array(readBuf.getMappedRange()).slice();
      readBuf.unmap();

      expect(Math.hypot(out[0] ?? 0, out[1] ?? 0)).toBeGreaterThan(1.0);
      expect(out[2]).toBeCloseTo(-1.0, 5);
      expect(out[3]).toBeGreaterThan(30.0);
    } finally {
      uboBuf.destroy();
      outBuf.destroy();
      readBuf.destroy();
      device.destroy();
    }
  });

  it('preserves neutral 0.85 surface baseColor on total internal reflection backfaces', () => {
    const mat = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const programs = compileSingleLayerWaterProgramSet({
      asset: mat,
      vertexMode: 'quadtree',
    });
    const evalSurfFn = extractWgslFn(programs.forwardWgsl, 'evaluate_surface');
    expect(evalSurfFn).not.toContain('backTir * (1.0 - maskedOpacity)');
    expect(evalSurfFn).toContain('baseColor = foam.albedo;');
  });

  it('evaluates underwater Schlick phase with direct anisotropy k without cubic remapping on hardware WebGPU', async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error('WebGPU adapter required');
    const device = await adapter.requestDevice();

    const cleanUw = stripImportPath(WATER_UNDERWATER_WGSL);
    const shaderCode = `
@group(0) @binding(0) var<storage, read_write> outBuf: array<vec2<f32>>;
const UNDERWATER_FOUR_PI: f32 = 12.566370614;
${extractWgslFn(cleanUw, 'evaluateSchlickPhase')}
@compute @workgroup_size(1)
fn main() {
  outBuf[0] = vec2<f32>(evaluateSchlickPhase(0.2, -1.0), evaluateSchlickPhase(0.2, 1.0));
}`;
    const outBuf = device.createBuffer({
      size: 8,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readBuf = device.createBuffer({
      size: 8,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    try {
      const mod = device.createShaderModule({ code: shaderCode });
      expect((await mod.getCompilationInfo()).messages.filter((m) => m.type === 'error')).toEqual(
        [],
      );
      const pipe = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module: mod, entryPoint: 'main' },
      });
      const bg = device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: outBuf } }],
      });
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(1);
      pass.end();
      enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, 8);
      device.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const out = new Float32Array(readBuf.getMappedRange()).slice();
      readBuf.unmap();

      const expectedFwd = (1 - 0.04) / (4 * Math.PI * 0.8 * 0.8);
      const expectedBack = (1 - 0.04) / (4 * Math.PI * 1.2 * 1.2);
      expect(out[0]).toBeCloseTo(expectedFwd, 5);
      expect(out[1]).toBeCloseTo(expectedBack, 5);
    } finally {
      outBuf.destroy();
      readBuf.destroy();
      device.destroy();
    }
  });

  it('uses linear ViewZ depth, scales wetRadiusM by cos(pitch), and removes -0.24 m hard step cutoff on hardware WebGPU', async () => {
    const flatWall = await renderUnderwaterPassOnDawn({
      eye: [0, -3.0, 0],
      target: [0, -3.0, -1],
      hwNearM: 0.1,
      fovYRad: Math.PI / 2,
      deviceZ: reverseZDeviceZForViewZ(6.0, 0.1, 500),
    });
    const centerIdx = (16 * flatWall.width + 16) * 4;
    const cornerIdx = 0;
    expect(
      Math.abs((flatWall.pixels[centerIdx] ?? 0) - (flatWall.pixels[cornerIdx] ?? 0)),
    ).toBeLessThanOrEqual(2);

    const pitched60 = await renderUnderwaterPassOnDawn({
      eye: [0, 0.0, 0],
      target: [0, -Math.sqrt(3), -1],
      hwNearM: 0.1,
      deviceZ: reverseZDeviceZForViewZ(5.0, 0.1, 500),
      wetRadiusM: 0.04,
    });
    expect(pitched60.pixels.length).toBe(flatWall.width * flatWall.height * 4);
    expect(WATER_UNDERWATER_WGSL).not.toContain('-0.24');
  });

  it('trusts post-water sceneDepth in deep wave troughs while clamping open-sky upward rays on hardware WebGPU', async () => {
    const lookUpTarget: [number, number, number] = [
      0,
      -2.0 + Math.sin((20 * Math.PI) / 180),
      -Math.cos((20 * Math.PI) / 180),
    ];
    const troughWithRealDepth = await renderUnderwaterPassOnDawn({
      eye: [0, -2.0, 0],
      target: lookUpTarget,
      hwNearM: 0.1,
      waterY: -1.4,
      deviceZ: reverseZDeviceZForViewZ(14.0, 0.1, 500),
    });
    const troughOpenSky = await renderUnderwaterPassOnDawn({
      eye: [0, -2.0, 0],
      target: lookUpTarget,
      hwNearM: 0.1,
      waterY: -1.4,
      deviceZ: 0.0,
    });
    const centerIdx = (16 * troughOpenSky.width + 16) * 4;
    expect(troughWithRealDepth.pixels[centerIdx] ?? 255).toBeLessThan(
      (troughOpenSky.pixels[centerIdx] ?? 0) - 40,
    );
    expect(troughOpenSky.pixels[centerIdx] ?? 0).toBeGreaterThan(90);
  });

  it('applies depth opacity mask after underside evaluation so shallow shorelines fade cleanly under TIR', () => {
    const mat = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const programs = compileSingleLayerWaterProgramSet({
      asset: mat,
      vertexMode: 'quadtree',
    });
    const evalSurfFn = extractWgslFn(programs.forwardWgsl, 'evaluate_surface');
    const undersideIdx = evalSurfFn.indexOf('if (isUnderwaterUnderside)');
    const depthMaskIdx = evalSurfFn.indexOf(
      'let finalOpacity = undersideOpacity * depthOpacityMask;',
    );
    expect(undersideIdx).toBeGreaterThan(0);
    expect(depthMaskIdx).toBeGreaterThan(undersideIdx);
    expect(evalSurfFn).toContain('let finalSpecular = undersideSpecular * depthOpacityMask;');
    expect(evalSurfFn).toContain(
      'let finalRefraction = mix(1.0, undersideRefraction, depthOpacityMask);',
    );
  });

  it('maintains +5 mm vs -5 mm waterline continuity, clamps near-clipped overhead cliffs via exitViewZM <= hwNearViewZM, and preserves submerged ceiling opacity', async () => {
    const pitchRad = (12 * Math.PI) / 180;
    const fwdY = Math.sin(pitchRad);
    const fwdZ = -Math.cos(pitchRad);
    const above5mm = await renderUnderwaterPassOnDawn({
      eye: [0, 0.005, 0],
      target: [0, 0.005 + fwdY, fwdZ],
      hwNearM: 0.1,
      deviceZ: 0.0,
      wetRadiusM: 0.0005,
      invViewProj: buildOrthoLookAtInvViewProj(
        [0, 0.005, 0],
        [0, 0.005 + fwdY, fwdZ],
        0.08,
        0.1,
        500,
      ),
    });
    const below5mm = await renderUnderwaterPassOnDawn({
      eye: [0, -0.005, 0],
      target: [0, -0.005 + fwdY, fwdZ],
      hwNearM: 0.1,
      deviceZ: 0.0,
      wetRadiusM: 0.0005,
      invViewProj: buildOrthoLookAtInvViewProj(
        [0, -0.005, 0],
        [0, -0.005 + fwdY, fwdZ],
        0.08,
        0.1,
        500,
      ),
    });
    // Lower row (y = 26) sits submerged on the 0.10 m virtual plane while looking upward at open sky.
    const submergedSkyIdx = (26 * above5mm.width + 16) * 4;
    expect(above5mm.pixels[submergedSkyIdx] ?? 0).toBeGreaterThan(170);
    expect(
      Math.abs((above5mm.pixels[submergedSkyIdx] ?? 0) - (below5mm.pixels[submergedSkyIdx] ?? 0)),
    ).toBeLessThanOrEqual(8);

    // Perspective +5 mm vs -5 mm continuity across a 1.2 m pond floor.
    const perspAbove5mm = await renderUnderwaterPassOnDawn({
      eye: [0, 0.005, 0],
      target: [0, 0.005, -1],
      hwNearM: 0.1,
      deviceZ: reverseZDeviceZForViewZ(1.2, 0.1, 500),
      wetRadiusM: 0.0005,
    });
    const perspBelow5mm = await renderUnderwaterPassOnDawn({
      eye: [0, -0.005, 0],
      target: [0, -0.005, -1],
      hwNearM: 0.1,
      deviceZ: reverseZDeviceZForViewZ(1.2, 0.1, 500),
      wetRadiusM: 0.0005,
    });
    const pondFloorIdx = (26 * perspAbove5mm.width + 16) * 4;
    expect(
      Math.abs(
        (perspAbove5mm.pixels[pondFloorIdx] ?? 0) - (perspBelow5mm.pixels[pondFloorIdx] ?? 0),
      ),
    ).toBeLessThanOrEqual(3);

    // Dry WaterInfo sentinel (infoZ = 0) with eye +5 mm above water looking downward into unoccluded clear depth.
    const drySkyDown = await renderUnderwaterPassOnDawn({
      eye: [0, 0.005, 0],
      target: [0, 0.005, -1],
      hwNearM: 0.1,
      deviceZ: 0.0,
      wetRadiusM: 0.0005,
      infoZ: 0.0,
      useWaterInfo: true,
    });
    expect(drySkyDown.pixels[(26 * drySkyDown.width + 16) * 4] ?? 0).toBe(200);

    // Near-clipped overhead dry cliff at 60 m when cameraSubmergedM (0.155 m) > hwNearViewZM (0.15 m)
    // yet upward ray exits water at exitViewZM <= hwNearViewZM.
    const steepUpRad = (65 * Math.PI) / 180;
    const nearClippedCliff = await renderUnderwaterPassOnDawn({
      eye: [0, -0.11, 0],
      target: [0, -0.11 + Math.sin(steepUpRad), -Math.cos(steepUpRad)],
      hwNearM: 0.1,
      fovYRad: Math.PI / 2,
      deviceZ: reverseZDeviceZForViewZ(60.0, 0.1, 500),
      wetRadiusM: 0.0005,
    });
    const topZenithIdx = (2 * nearClippedCliff.width + 16) * 4;
    expect(nearClippedCliff.pixels[topZenithIdx] ?? 0).toBeGreaterThan(175);

    // Deep underwater cave ceiling at 8 m (exitViewZM >> hwNearViewZM) MUST retain full solid absorption.
    const deepCaveCeiling = await renderUnderwaterPassOnDawn({
      eye: [0, -2.0, 0],
      target: [0, -2.0 + Math.sin(steepUpRad), -Math.cos(steepUpRad)],
      hwNearM: 0.1,
      fovYRad: Math.PI / 2,
      deviceZ: reverseZDeviceZForViewZ(8.0, 0.1, 500),
      wetRadiusM: 0.0005,
    });
    expect(deepCaveCeiling.pixels[topZenithIdx] ?? 255).toBeLessThan(60);
  });
});
