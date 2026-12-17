// Wave E Stream E4 unit verification suite covering:
// - 5-stream compressed geometry packing (24B static, 40B static+RGBA COLOR_0.a, 36B skinned),
//   secondary UV streams (uv1..uv7 @location(6..12)), and native Float16 / KHR_mesh_quantization preservation
// - Compat ledger promotion (0 unsupported diagnostics on 11+ maps, iridescence, 8 TSL slots, WGSL ShaderMaterial)
// - Deduplicated @group(1) per-slot samplers (Metal 16-sampler budget) & Wave E signature stability
// - TSL companion shaders (deferredGbufferShaderKey, screenShadowShaderKey, depthPrepassShaderKey, clip vertexNode, callable receivedShadowNode).

import {
  decodeTangentFrame32Word,
  STANDARD_VERTEX_LOCATIONS,
  VERTEX_LAYOUT_ID_SKINNED_PACKED_36,
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
  VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { auditDirectMaterialCold, DirectCompatibilityLedger } from '../direct/direct-compat-ledger';
import {
  computeWaveEMaterialSignature,
  type ExtendedMaterialCacheHost,
  hasWaveESecondaryUvChannel,
  resolveWaveEExtendedMaterialSetup,
} from '../direct/direct-extended-materials';
import {
  packGeometryFiveStreamsCompressed,
  packGeometryVertices,
  resolveNativeQuantizedVertexFormat,
} from '../direct/direct-geometry-packing';
import { extractMaterialProps } from '../direct/direct-material-packing';
import { prepareDirectNodeSurface } from '../direct/direct-node-surface';
import { buildSamplerSpecForTexture } from '../direct/direct-texture-packing';
import {
  BufferAttribute,
  BufferGeometry,
  ClampToEdgeWrapping,
  DataTexture,
  Float16BufferAttribute,
  Int16BufferAttribute,
  LinearFilter,
  MeshPhysicalMaterial,
  MeshPhysicalNodeMaterial,
  NearestFilter,
  PlaneGeometry,
  RepeatWrapping,
  RGBAFormat,
  ShaderMaterial,
  Uint8BufferAttribute,
  Uint16BufferAttribute,
  UnsignedByteType,
} from '../index';
import { Fn, float, positionView, uv, vec3, vec4 } from '../tsl';

function makeTex(wrap = ClampToEdgeWrapping, filter = LinearFilter, channel = 0): DataTexture {
  const t = new DataTexture(
    new Uint8Array([255, 128, 64, 255]),
    1,
    1,
    RGBAFormat,
    UnsignedByteType,
  );
  t.wrapS = wrap;
  t.wrapT = wrap;
  t.minFilter = filter;
  t.magFilter = filter;
  t.channel = channel;
  t.needsUpdate = true;
  return t;
}

describe('Wave E Stream E4 compressed geometry, TSL companion shaders, and extended material contracts', () => {
  it('packs 24B static, 40B static+COLOR_0.a, and 36B skinned+COLOR_0.a 5-stream layouts with uv1..uv7', () => {
    const staticGeo = new PlaneGeometry(2, 2, 1, 1);
    const packedStatic = packGeometryVertices(
      staticGeo,
      false,
      'triangle-list',
      undefined,
      0,
      true,
      undefined,
      true,
    );
    expect(packedStatic.vertexLayoutId).toBe(VERTEX_LAYOUT_ID_STATIC_PACKED_24);
    expect(packedStatic.vertexStreams?.length).toBe(3);
    expect(packedStatic.splitVertexData?.byteLength).toBe(packedStatic.vertexCount * 24);

    const staticSplit = packedStatic.splitVertexData ?? new Float32Array(0);
    expect(staticSplit[0] ?? 0).toBeCloseTo(packedStatic.vertices[0] ?? 0, 4);
    const tfStream = packedStatic.vertexStreams?.find((st) =>
      st.attributes.some((a) => a.shaderLocation === STANDARD_VERTEX_LOCATIONS.tangentFrame),
    );
    if (tfStream === undefined) throw new Error('Missing tangentFrame stream');
    const tfWords = new Uint32Array(
      staticSplit.buffer,
      staticSplit.byteOffset + tfStream.offset,
      packedStatic.vertexCount,
    );
    const decodedNT = new Float32Array(7);
    decodeTangentFrame32Word(tfWords[0] ?? 0, decodedNT, 0);
    expect(decodedNT[2]).toBeCloseTo(1.0, 2);

    // 4-component RGBA COLOR_0 with explicit alpha (0.25, 0.5, 0.75, 0.125)
    const colorGeo = new PlaneGeometry(2, 2, 1, 1);
    const rgba = new Float32Array([
      1.0, 0.2, 0.1, 0.25, 0.1, 0.9, 0.3, 0.5, 0.2, 0.3, 1.0, 0.75, 0.8, 0.8, 0.1, 0.125,
    ]);
    colorGeo.setAttribute('color', new BufferAttribute(rgba, 4));
    for (let ch = 1; ch <= 7; ch++) {
      const uvArr = new Float32Array(4 * 2);
      for (let v = 0; v < 4; v++) {
        uvArr[v * 2] = ch * 0.1;
        uvArr[v * 2 + 1] = v * 0.25;
      }
      colorGeo.setAttribute(`uv${ch}`, new BufferAttribute(uvArr, 2));
    }

    const packedColor = packGeometryVertices(
      colorGeo,
      false,
      'triangle-list',
      undefined,
      0,
      true,
      undefined,
      true,
    );
    expect(packedColor.vertexLayoutId).toBe(VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40);
    const colorStream = packedColor.vertexStreams?.find((s) =>
      s.attributes.some((a) => a.shaderLocation === STANDARD_VERTEX_LOCATIONS.color),
    );
    expect(colorStream).toBeDefined();
    expect(colorStream?.arrayStride).toBe(16);
    if (colorStream === undefined || packedColor.splitVertexData === undefined) {
      throw new Error('Missing color stream');
    }
    const colorView = new Float32Array(
      packedColor.splitVertexData.buffer,
      packedColor.splitVertexData.byteOffset + colorStream.offset,
      4 * 4,
    );
    expect(colorView[3]).toBeCloseTo(0.25, 5);
    expect(colorView[7]).toBeCloseTo(0.5, 5);
    expect(colorView[11]).toBeCloseTo(0.75, 5);
    expect(colorView[15]).toBeCloseTo(0.125, 5);

    for (let ch = 1; ch <= 7; ch++) {
      const loc = STANDARD_VERTEX_LOCATIONS.uv1 + (ch - 1);
      const hasLoc = packedColor.vertexStreams?.some((s) =>
        s.attributes.some((a) => a.shaderLocation === loc),
      );
      expect(hasLoc).toBe(true);
    }

    // Skinned 36B + optional @location(13) RGBA color
    const skinnedGeo = new PlaneGeometry(2, 2, 1, 1);
    skinnedGeo.setAttribute('skinIndex', new Uint16BufferAttribute(new Uint16Array(4 * 4), 4));
    const sw = new Float32Array(4 * 4);
    for (let i = 0; i < 4; i++) sw[i * 4] = 1.0;
    skinnedGeo.setAttribute('skinWeight', new BufferAttribute(sw, 4));
    skinnedGeo.setAttribute('color', new BufferAttribute(rgba, 4));

    const compSkinned = packGeometryFiveStreamsCompressed(skinnedGeo, true);
    expect(compSkinned.vertexLayoutId).toBe(VERTEX_LAYOUT_ID_SKINNED_PACKED_36);
    const jointStream = compSkinned.vertexStreams.find((s) =>
      s.attributes.some((a) => a.shaderLocation === STANDARD_VERTEX_LOCATIONS.skinIndex),
    );
    expect(jointStream?.arrayStride).toBe(24);
    const skinnedColorStream = compSkinned.vertexStreams.find((s) =>
      s.attributes.some((a) => a.shaderLocation === STANDARD_VERTEX_LOCATIONS.color),
    );
    expect(skinnedColorStream?.arrayStride).toBe(16);
  });

  it('preserves native Float16 and KHR_mesh_quantization attribute formats without conversion', () => {
    const f16Uv = new Float16BufferAttribute([0.5, 0.25, 1.0, 0.75], 2);
    expect(resolveNativeQuantizedVertexFormat(f16Uv, 'uv')).toBe('float16x2');

    const u16Uv = new Uint16BufferAttribute(new Uint16Array([32768, 65535, 0, 16384]), 2, true);
    expect(resolveNativeQuantizedVertexFormat(u16Uv, 'uv')).toBe('unorm16x2');

    const s16Uv = new Int16BufferAttribute(new Int16Array([16383, 32767, 0, -16384]), 2, true);
    expect(resolveNativeQuantizedVertexFormat(s16Uv, 'uv')).toBe('snorm16x2');

    const u8Color = new Uint8BufferAttribute(
      new Uint8Array([255, 128, 64, 192, 32, 64, 128, 255]),
      4,
      true,
    );
    expect(resolveNativeQuantizedVertexFormat(u8Color, 'color')).toBe('unorm8x4');

    const quantGeo = new BufferGeometry();
    quantGeo.setAttribute(
      'position',
      new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3),
    );
    quantGeo.setAttribute(
      'normal',
      new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3),
    );
    quantGeo.setAttribute(
      'uv',
      new Uint16BufferAttribute(new Uint16Array([0, 0, 65535, 0, 0, 65535]), 2, true),
    );
    quantGeo.setAttribute(
      'color',
      new Uint8BufferAttribute(
        new Uint8Array([255, 0, 0, 128, 0, 255, 0, 200, 0, 0, 255, 255]),
        4,
        true,
      ),
    );

    const comp = packGeometryFiveStreamsCompressed(quantGeo, false, {
      preserveQuantizedStreams: true,
    });
    const uvAttrDesc = comp.vertexStreams
      .flatMap((s) => s.attributes)
      .find((a) => a.shaderLocation === STANDARD_VERTEX_LOCATIONS.uv0);
    expect(uvAttrDesc?.format).toBe('unorm16x2');

    const colorAttrDesc = comp.vertexStreams
      .flatMap((s) => s.attributes)
      .find((a) => a.shaderLocation === STANDARD_VERTEX_LOCATIONS.color);
    expect(colorAttrDesc?.format).toBe('unorm8x4');
  });

  it('deduplicates @group(1) samplers across 11+ maps and keeps compat-ledger diagnostics at 0 for Wave E features', () => {
    const ledger = new DirectCompatibilityLedger();
    const mat = new MeshPhysicalMaterial({
      map: makeTex(RepeatWrapping, LinearFilter, 0),
      normalMap: makeTex(RepeatWrapping, LinearFilter, 0),
      roughnessMap: makeTex(RepeatWrapping, LinearFilter, 0),
      metalnessMap: makeTex(ClampToEdgeWrapping, LinearFilter, 1),
      aoMap: makeTex(ClampToEdgeWrapping, LinearFilter, 2),
      clearcoat: 1,
      clearcoatMap: makeTex(RepeatWrapping, LinearFilter, 0),
      clearcoatRoughnessMap: makeTex(RepeatWrapping, NearestFilter, 1),
      clearcoatNormalMap: makeTex(RepeatWrapping, LinearFilter, 0),
      sheen: 1,
      sheenColorMap: makeTex(ClampToEdgeWrapping, LinearFilter, 3),
      sheenRoughnessMap: makeTex(RepeatWrapping, LinearFilter, 0),
      iridescence: 1,
      iridescenceMap: makeTex(RepeatWrapping, LinearFilter, 0),
      iridescenceThicknessMap: makeTex(ClampToEdgeWrapping, LinearFilter, 1),
      anisotropy: 0.5,
      anisotropyMap: makeTex(RepeatWrapping, LinearFilter, 0),
      specularIntensityMap: makeTex(RepeatWrapping, LinearFilter, 0),
      specularColorMap: makeTex(ClampToEdgeWrapping, LinearFilter, 2),
      transmission: 0.5,
      transmissionMap: makeTex(RepeatWrapping, LinearFilter, 0),
      thickness: 0.4,
      thicknessMap: makeTex(RepeatWrapping, NearestFilter, 0),
    });

    auditDirectMaterialCold(mat, ledger);
    const wgslShader = new ShaderMaterial({
      fragmentShader:
        '@fragment fn fs_main(uv: vec2<f32>) -> @location(0) vec4<f32> { return vec4<f32>(uv, 0.5, 1.0); }',
    });
    auditDirectMaterialCold(wgslShader, ledger);

    const nodeMat = new MeshPhysicalNodeMaterial();
    nodeMat.vertexNode = vec3(0, 0, 0);
    nodeMat.backdropNode = vec3(1, 0, 0);
    nodeMat.backdropAlphaNode = float(0.5);
    (nodeMat as unknown as Record<string, unknown>).envNode = vec3(0.2, 0.3, 0.4);
    (nodeMat as unknown as Record<string, unknown>).receivedShadowNode = float(0.8);
    nodeMat.sheenNode = vec3(0.5, 0.5, 0.5);
    nodeMat.iridescenceNode = float(1.0);
    nodeMat.transmissionNode = float(0.5);
    auditDirectMaterialCold(nodeMat, ledger);

    expect(ledger.snapshot().issues.length).toBe(0);

    const glslShader = new ShaderMaterial({
      fragmentShader: 'void main() { gl_FragColor = vec4(1.0); }',
    });
    auditDirectMaterialCold(glslShader, ledger);
    expect(ledger.snapshot().issues.some((i) => i.code === 'shader-material-unsupported')).toBe(
      true,
    );

    const geo = new PlaneGeometry(1, 1);
    geo.setAttribute('uv1', geo.getAttribute('uv').clone());
    geo.setAttribute('uv2', geo.getAttribute('uv').clone());
    geo.setAttribute('uv3', geo.getAttribute('uv').clone());
    expect(hasWaveESecondaryUvChannel(mat as never, geo)).toBe(true);

    const registeredShaders = new Set<string>();
    let texIdx = 1;
    const texMap = new Map<object, string>();
    const host: ExtendedMaterialCacheHost = {
      renderer: {
        supportsScene4Bgl: true,
        registerCustomShader: () => ({ ok: true }),
      },
      registeredShaders,
      ensureTexture: (tex) => {
        if (tex == null) return undefined;
        let key = texMap.get(tex);
        if (key === undefined) {
          key = `t${texIdx++}`;
          texMap.set(tex, key);
        }
        return {
          source: tex,
          key,
          textureId: texIdx as never,
          version: tex.version,
          external: false,
          isDepthTexture: false,
          lastCheckedEpoch: 0,
        };
      },
      ensureSamplerKeyForTexture: (tex) =>
        tex == null ? undefined : buildSamplerSpecForTexture(tex).key,
      ensureEnvironmentCubemap: () => undefined,
      ensureCustomAttrBuffer: () => 42 as never,
    };

    const props = extractMaterialProps(mat, false);
    const primarySmp = mat.map !== null ? buildSamplerSpecForTexture(mat.map).key : '';
    const setup = resolveWaveEExtendedMaterialSetup(
      host,
      mat as never,
      props,
      false,
      'triangle-list',
      {
        mapTex: host.ensureTexture(mat.map),
        normTex: host.ensureTexture(mat.normalMap),
        mrTex: host.ensureTexture(mat.roughnessMap),
        emTex: undefined,
        aoTex: host.ensureTexture(mat.aoMap),
      },
      primarySmp,
      geo,
    );
    expect(setup).toBeDefined();
    const samplerBindings = setup?.customBindings.filter((b) => b.kind === 'sampler');
    // 3 distinct sampler states across 17 textures -> deduplicated to 3 samplers (<< 13 G1 budget)
    expect(samplerBindings.length).toBeLessThanOrEqual(4);
    expect(computeWaveEMaterialSignature(host, mat as never, geo)).toBe(setup?.waveESignature);

    mat.iridescence = 0.25;
    expect(computeWaveEMaterialSignature(host, mat as never, geo)).not.toBe(setup?.waveESignature);
  });

  it('generates deferredGbufferWgsl, screenShadowWgsl, depthPrepassWgsl, callable receivedShadowNode, and clip vertexNode for TSL NodeMaterial', () => {
    const gbufMat = new MeshPhysicalNodeMaterial();
    gbufMat.colorNode = vec3(0.4, 0.7, 0.2);
    gbufMat.roughnessNode = float(0.3);
    gbufMat.alphaTest = 0.5;
    gbufMat.opacityNode = uv().x;
    const gbufPlan = prepareDirectNodeSurface(gbufMat, false);
    expect(gbufPlan).toBeDefined();
    expect(gbufPlan?.deferredGbufferShaderKey).toBeDefined();
    expect(gbufPlan?.deferredGbufferWgsl).toContain('fn fs_gbuffer');
    expect(gbufPlan?.screenShadowShaderKey).toBeDefined();
    expect(gbufPlan?.screenShadowWgsl).toContain('fs_forward_sun_shadow');
    const deformMat = new MeshPhysicalNodeMaterial();
    deformMat.positionNode = vec3(0.1, 0.2, 0.3);
    const deformPlan = prepareDirectNodeSurface(deformMat, false);
    expect(deformPlan?.depthPrepassShaderKey).toBeDefined();
    expect(deformPlan?.depthPrepassWgsl).toContain('fn fs_depth_masked');
    expect(Boolean(gbufPlan?.forwardOnlyInDeferred)).toBe(false);

    const shadowHookMat = new MeshPhysicalNodeMaterial();
    (shadowHookMat as unknown as Record<string, unknown>).receivedShadowNode = Fn(
      ([s]: [ReturnType<typeof float>]) => vec3(s.mul(0.25), s.mul(0.75), float(1.0)),
    );
    const shadowPlan = prepareDirectNodeSurface(shadowHookMat, false);
    expect(shadowPlan).toBeDefined();
    expect(shadowPlan?.wgsl).toContain('dir_solar_trans = max(mix(tsl_out.');
    expect(shadowPlan?.forwardOnlyInDeferred).toBe(true);

    const clipMat = new MeshPhysicalNodeMaterial();
    clipMat.vertexNode = vec4(positionView.xy, float(-0.5), float(1.0));
    const clipPlan = prepareDirectNodeSurface(clipMat, false);
    expect(clipPlan).toBeDefined();
    expect(clipPlan?.wgsl).toContain('forgeax_tsl_vertex_clip');
  });
});
