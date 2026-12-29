import { describe, expect, it } from 'vitest';
import { preprocessWaterWgslModule, WATER_WAVES_WGSL } from '../../shaders/embedded.js';
import {
  packWaterQuadTreeTileInstance,
  traverseWaterQuadTreeForView,
  WATER_TILE_INSTANCE_FLAGS,
  WaterQuadTree,
  WaterQuadTreeBuilder,
} from '../../water-mesh.js';

describe('QuadTree LOD morph guard and FarMesh height alignment on hardware WebGPU', () => {
  it('keeps Ocean FarMesh at SurfaceBaseHeight - MaxWaveHeight and prevents coarsest perimeter tiles from over-morphing off +/-halfExtentXZ when global morph grid is active', async () => {
    const builder = new WaterQuadTreeBuilder();
    builder.init({
      waterZoneBoundsXZ: { minM: [-192, -192], maxM: [192, 192] },
      extentInTilesXZ: [8, 8],
      tileSizeM: 24,
      farDistanceMaterialKey: 'far-water',
      farDistanceMeshExtentM: 1024,
    });
    builder.addWaterBody({
      bodyType: 'ocean',
      materialKey: 'ocean-water',
      waterBodyIndex: 1,
      overlapMaterialPriority: 0,
      surfaceBaseHeightM: 2.5,
      maxWaveHeightM: 1.75,
      boundsM: { minM: [-192, -20, -192], maxM: [192, 4.25, 192] },
      polygonBatchesXZ: [],
    });

    const quadTree = new WaterQuadTree();
    expect(builder.buildWaterQuadTree(quadTree, [0, 0])).toBe(true);
    const traversal = traverseWaterQuadTreeForView({
      quadTree,
      observerPositionM: [0, 15, 0],
      tessellationFactor: 6,
      lodScale: 1.0,
      lodMorphingEnabled: true,
    });
    const travF32 = new Float32Array(
      traversal.instanceBytes.buffer,
      traversal.instanceBytes.byteOffset,
      traversal.instanceBytes.byteLength / 4,
    );
    const travU32 = new Uint32Array(
      traversal.instanceBytes.buffer,
      traversal.instanceBytes.byteOffset,
      traversal.instanceBytes.byteLength / 4,
    );
    let farTileY: number | undefined;
    for (let i = 0; i < travU32.length / 8; i++) {
      if (((travU32[i * 8 + 4] ?? 0) & WATER_TILE_INSTANCE_FLAGS.FAR_MESH) !== 0) {
        farTileY = travF32[i * 8 + 1];
        break;
      }
    }
    expect(farTileY).toBeCloseTo(2.5 - 1.75, 6);

    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error('WebGPU adapter required');
    const device = await adapter.requestDevice();

    const cleanWaves = preprocessWaterWgslModule(WATER_WAVES_WGSL, new Set(), true);
    const computeWgsl = `
${cleanWaves}

@group(0) @binding(0) var<storage, read_write> outPositions: array<vec4<f32>>;

@compute @workgroup_size(1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  // 4 corners + 1 edge midpoint on a 2x2 coarsest tile (gid.x in 0..4 for coarsest tile 0, 5..9 for morphing tile 1)
  let instIdx = gid.x / 5u;
  let vIdx = gid.x % 5u;
  var localXZ = vec2<f32>(-0.5, -0.5);
  if (vIdx == 1u) {
    localXZ = vec2<f32>(0.5, -0.5);
  } else if (vIdx == 2u) {
    localXZ = vec2<f32>(0.5, 0.5);
  } else if (vIdx == 3u) {
    localXZ = vec2<f32>(-0.5, 0.5);
  } else if (vIdx == 4u) {
    localXZ = vec2<f32>(0.0, 0.5);
  }
  let res = waterMeshTileVertex(vec3<f32>(localXZ.x, 0.0, localXZ.y), instIdx);
  outPositions[gid.x] = vec4<f32>(res.position, select(0.0, 1.0, res.far));
}
`;

    const outBuf = device.createBuffer({
      size: 10 * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readBuf = device.createBuffer({
      size: 10 * 16,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const bodyBuf = device.createBuffer({
      size: 128,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const infoTex = device.createTexture({
      size: [4, 4],
      format: 'rgba32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const nonFilterSampler = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' });
    const zoneBuf = device.createBuffer({
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const drawStride = 256;
    const drawBuf = device.createBuffer({
      size: drawStride * 2,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const instBuf = device.createBuffer({
      size: 64,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const exclBuf = device.createBuffer({
      size: 128,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    try {
      // Instance 0: Coarsest perimeter tile (2x2 quads, scale = 96 m, center = [144, 0, 144] -> outer edges at +192 m)
      // shouldMorph = false, canMorphTwice = false, even though draw uniform hasGlobalMorphGrid = 1.0!
      // Instance 1: Finer tile (8x8 quads, scale = 48 m, center = [72, 0, 72]) with shouldMorph = true, canMorphTwice = false.
      const instFloats = new Float32Array(16);
      packWaterQuadTreeTileInstance(instFloats, 0, {
        translationWorldM: [144, 2.5, 144],
        scaleXZ: [96, 96],
        waterBodyIndex: 1,
        lodLevel: 4,
        heightLodFactor: 0,
        shouldMorph: false,
        canMorphTwice: false,
      });
      packWaterQuadTreeTileInstance(instFloats, 8, {
        translationWorldM: [72, 2.5, 72],
        scaleXZ: [48, 48],
        waterBodyIndex: 1,
        lodLevel: 1,
        heightLodFactor: 0,
        shouldMorph: true,
        canMorphTwice: false,
      });
      expect(
        (new Uint32Array(instFloats.buffer)[4] ?? 0) & WATER_TILE_INSTANCE_FLAGS.SHOULD_MORPH,
      ).toBe(0);
      expect(
        (new Uint32Array(instFloats.buffer)[12] ?? 0) & WATER_TILE_INSTANCE_FLAGS.SHOULD_MORPH,
      ).toBe(WATER_TILE_INSTANCE_FLAGS.SHOULD_MORPH);
      device.queue.writeBuffer(instBuf, 0, instFloats);

      device.queue.writeBuffer(
        zoneBuf,
        0,
        new Float32Array([0, 0, 384, 384, -10, 10, -20, 1, 1, 0, 0, 1]),
      );

      // Slice 0: numQuadsPerTileSide = 2 (coarsest density bucket), lodMorphingEnabled = true, hasGlobalMorphGrid = 1.0
      const writeDrawSlice = (sliceIdx: number, firstInstance: number, numQuads: number) => {
        const raw = new ArrayBuffer(64);
        const u32 = new Uint32Array(raw);
        const f32 = new Float32Array(raw);
        u32[0] = 1;
        u32[1] = firstInstance;
        u32[2] = numQuads;
        u32[3] = 1 | 2;
        f32[4] = 0.0;
        f32[5] = 10.0;
        f32[6] = 0.0;
        f32[7] = 12.0; // small lodScale so perimeter at [144, 144] is deep in morph zone
        f32[8] = 24.0;
        u32[9] = 4;
        u32[10] = 16;
        u32[11] = 0;
        f32[12] = -192.0;
        f32[13] = -192.0;
        f32[14] = 1.0; // hasGlobalMorphGrid = true
        f32[15] = 0.0;
        device.queue.writeBuffer(drawBuf, sliceIdx * drawStride, raw);
      };
      writeDrawSlice(0, 0, 2);
      writeDrawSlice(1, 0, 8);

      const mod = device.createShaderModule({ code: computeWgsl });
      const compInfo = await mod.getCompilationInfo();
      expect(compInfo.messages.filter((m) => m.type === 'error')).toEqual([]);

      const bgl0 = device.createBindGroupLayout({
        entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }],
      });
      const bgl1 = device.createBindGroupLayout({
        entries: [
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          {
            binding: 3,
            visibility: GPUShaderStage.COMPUTE,
            texture: { sampleType: 'unfilterable-float' },
          },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'non-filtering' } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          {
            binding: 6,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: 'uniform', hasDynamicOffset: true },
          },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        ],
      });

      const pipeline = await device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [bgl0, bgl1] }),
        compute: { module: mod, entryPoint: 'cs_main' },
      });
      const bg0 = device.createBindGroup({
        layout: bgl0,
        entries: [{ binding: 0, resource: { buffer: outBuf } }],
      });
      const bg1 = device.createBindGroup({
        layout: bgl1,
        entries: [
          { binding: 1, resource: { buffer: bodyBuf } },
          { binding: 3, resource: infoTex.createView() },
          { binding: 4, resource: nonFilterSampler },
          { binding: 5, resource: { buffer: zoneBuf } },
          { binding: 6, resource: { buffer: drawBuf, size: 64 } },
          { binding: 7, resource: { buffer: instBuf } },
          { binding: 8, resource: { buffer: exclBuf } },
        ],
      });

      const enc = device.createCommandEncoder();
      const pass0 = enc.beginComputePass();
      pass0.setPipeline(pipeline);
      pass0.setBindGroup(0, bg0);
      pass0.setBindGroup(1, bg1, [0]);
      pass0.dispatchWorkgroups(5);
      pass0.end();
      enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, 10 * 16);
      device.queue.submit([enc.finish()]);

      await readBuf.mapAsync(GPUMapMode.READ);
      const out = new Float32Array(readBuf.getMappedRange().slice(0));
      readBuf.unmap();

      // Coarsest perimeter tile (tileShouldMorph = false) MUST NOT morph any outer corner or midpoint away from +192 m!
      // vIdx 1: [192, 2.5, 96], vIdx 2: [192, 2.5, 192], vIdx 3: [96, 2.5, 192], vIdx 4 (midpoint): [144, 2.5, 192]
      expect(out[1 * 4 + 0]).toBeCloseTo(192.0, 5);
      expect(out[1 * 4 + 2]).toBeCloseTo(96.0, 5);
      expect(out[2 * 4 + 0]).toBeCloseTo(192.0, 5);
      expect(out[2 * 4 + 2]).toBeCloseTo(192.0, 5);
      expect(out[3 * 4 + 0]).toBeCloseTo(96.0, 5);
      expect(out[3 * 4 + 2]).toBeCloseTo(192.0, 5);
      expect(out[4 * 4 + 0]).toBeCloseTo(144.0, 5);
      expect(out[4 * 4 + 2]).toBeCloseTo(192.0, 5);
    } finally {
      outBuf.destroy();
      readBuf.destroy();
      bodyBuf.destroy();
      infoTex.destroy();
      zoneBuf.destroy();
      drawBuf.destroy();
      instBuf.destroy();
      exclBuf.destroy();
      device.destroy();
    }
  });
});
