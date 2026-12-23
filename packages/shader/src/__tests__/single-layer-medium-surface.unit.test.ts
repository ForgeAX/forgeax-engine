import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildKernel4BglCustomSurfaceWgsl } from '../kernel/core-pipeline-wgsl';

function source(file: string): string {
  return readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8');
}

describe('single-layer medium shader model', () => {
  it('publishes a separate Surface ABI and one Engine-owned template slot', () => {
    const template = source('single-layer-medium.wgsl');
    const abi = source('single-layer-medium-surface_v1.wgsl');
    expect(template).toContain('#define_import_path forgeax::single-layer-medium');
    expect(template).toContain('#pragma material_slot surface');
    expect(template).toContain('fn vs_scene_index');
    expect(template).toContain('view.worldViewProj');
    expect(template).toContain('fn mediumSurfaceToCameraDirection(');
    expect(template).toContain('view.inverseViewProj');
    expect(template).toContain('view.temporalProjection.z >= 0.5');
    expect(template).toContain('view.lightDir');
    expect(template).toContain('surfaceInput.frameTime = frame.frameTime');
    expect(template).toContain('surfaceInput.eventRangeStart = frame.eventRangeStart');
    expect(template).toContain('surfaceInput.instanceIndex = frame.instanceIndex');
    expect(template).toContain('@group(3) @binding(6) var<uniform> surfaceDirectAddress');
    expect(template).toContain('return surfaceDirectAddress.frameBase + instanceIndex;');
    const vertexSource = template.replace(/\s+/g, ' ');
    expect(vertexSource).toContain(
      'return surfaceVertex(vertex, meshes[0u].worldFromLocal, instances[instanceIndex].localFromInstance, meshes[0u].previousWorldFromLocal, instances[instanceIndex].previousLocalFromInstance, view.worldViewProj, view.cameraPos, view.inverseViewProj, view.temporalProjection.z >= 0.5, surfaceInstanceIndex, 0u, meshMotionValid(meshes[0u].temporal.y));',
    );
    expect(vertexSource).toContain(
      'return surfaceVertex(vertex, draw.world, SCENE_INDEX_LOCAL_IDENTITY, draw.previousWorld, SCENE_INDEX_LOCAL_IDENTITY, view.worldViewProj, view.cameraPos, view.inverseViewProj, view.temporalProjection.z >= 0.5, visibleItem.z, visibleItem.y, meshMotionValid(draw.temporal.y));',
    );
    expect(template).toContain(
      'return select(cameraPos - worldPosition, nearWorld - farWorld, orthographic);',
    );
    expect(template).not.toContain('surfaceInstanceIndex, visibleItem.y');
    expect(template).not.toContain('sceneMaterials[input.materialIndex].payload[0].w');
    expect(template).not.toContain('materialAlpha');
    expect(template).toContain('surfaceFrameInputs[index].words');
    expect(template).toContain(
      'let shaded = foamColor * (1.0 - fresnel) + reflection * fresnel + directSpecular;',
    );
    expect(template).toContain('surface.roughness');
    expect(template).toContain('surface.phaseG');
    expect(template).toContain('textureLoad(surfaceRawDepthTexture');
    expect(template).toContain('surface.maxDistanceMeters');
    expect(template).toContain('fn surfacePixelOffset');
    expect(template).toContain('fn surfacePixelInBounds');
    expect(template).toContain('if (inBounds) {');
    expect(template).toContain('let originalOffset = all(abs(offset) < vec2<f32>(0.000001));');
    expect(template).toContain('(footprintValid || (originalOffset && centerValid))');
    expect(template).toContain('if (footprintValid && !originalOffset)');
    expect(template).toContain('textureLoad(surfaceBackdropTexture, centerPixel, 0).rgb');
    expect(template).toContain('SURFACE_BACKGROUND_REASON_FOREGROUND');
    expect(template).toContain('fn fs_nearest_layer');
    expect(template).toContain('fn fs_color');
    expect(template).toContain('textureLoad(surfaceNearestDepthTexture');
    expect(template).toContain(
      '@group(1) @binding(14) var surfaceNearestDepthTexture: texture_2d<f32>',
    );
    expect(template).not.toContain('surfaceNearestDepthTexture: texture_depth_2d');
    expect(template).toContain('length(acceptedEndpoint - input.positionWS)');
    expect(template).toContain('validateSurfaceBackgroundEndpoint');
    expect(template).toContain('let geometricPlaneNormal = normalize(input.geometricNormalWS);');
    expect(template).toContain('orientedPlaneNormal,');
    expect(template).not.toContain('input.positionWS,\n    orientedNormal,');
    expect(template).toContain('dot(endpoint - surfacePosition, surfaceNormal)');
    expect(template).toContain('mediumOneMinusExpNeg');
    expect(template).toContain('if (extinction <= 0.0)');
    expect(template).toContain(
      '#import forgeax_pbr::standard_lighting::{SkylightUniforms, sampleSkylightDiffuse, sampleStandardReflectionRadiance}',
    );
    expect(template.replace(/\s+/g, ' ')).toContain(
      'sampleSkylightDiffuse( mediumSkylight, normal, mediumSkySh, )',
    );
    expect(source('standard-lighting.wgsl')).toContain(
      'return evaluateSkyPolynomial(skySh, inverseRotateEnvironment(normal, rotation))',
    );
    expect(template).toContain('evalDirectionalShadowFactor');
    expect(template).toContain('forgeax_view::common::{forwardScreenSurface}');
    expect(template).toContain('get_ssao_intensity()');
    expect(template).toContain('acceptedBackground = centerBackground');
    expect(template).not.toContain('input.clipPosition.z / max(abs(input.clipPosition.w)');
    expect(template).not.toContain('sceneMaterialFactor * 0.0');
    expect(abi).toContain('struct SingleLayerMediumSurfaceInput');
    expect(abi).toContain('struct SingleLayerMediumSurfaceData');
    expect(abi).toContain('frameTime : f32');
    expect(abi).toContain('eventRangeCount : u32');
    expect(abi).not.toMatch(/@(?:vertex|fragment|compute)\b/);
    expect(abi).not.toMatch(/@group\s*\(/);
    expect(abi).not.toContain('customDataStart');
  });

  it('treats graph-paired raw depth as available for every medium row', () => {
    const template = source('single-layer-medium.wgsl');
    // An unwritten frame row (no dynamicInput page) must not discard the water.
    expect(template).not.toMatch(/words\[11\]/);
    expect(template).toContain('if (surface.coverage <= 0.0 || frame.backgroundAvailable == 0u)');
    expect(template).toContain(
      'return vec4<f32>(clipDepth(input), 0.0, 0.0, saturate(surface.coverage));',
    );
    expect(template).toContain('let skyMissDistance = surfaceSkyMissDistance(surface);');
    expect(template).toContain(
      'let acceptedEndpoint = reconstructBackgroundWorld(acceptedBackground.uv, acceptedBackground.depth);',
    );
    expect(template).toContain('if (frame.backgroundAvailable != 0u && acceptedBackground.valid)');
  });

  it('keeps Standard SurfaceData and module identity unchanged', () => {
    const standard = source('surface_v1.wgsl');
    expect(standard).toContain('struct SurfaceData');
    expect(standard).toContain('alphaClipThreshold');
    expect(standard).not.toContain('SingleLayerMediumSurfaceData');
  });
});

describe('single-layer medium sun, sky and fog', () => {
  const template = source('single-layer-medium.wgsl');

  it('adds footprint-aware GGX direct sun specular from the main DirectionalLight', () => {
    expect(template).toContain('fn mediumDirectSpecularGGX(');
    expect(template).toContain('fwidth(orientedNormal)');
    expect(template).toContain('* fresnel * directSunColor * directionalShadow * (1.0 - foam)');
    expect(template).toContain('let halfSum = lightDirection + viewDirection;');
    expect(template).toContain('footprintVariance');
  });

  it('reflects opaque scene depth through the view pyramid before falling back to the sky', () => {
    const trace = source('ssr-forward.wgsl');
    // Both render paths bind the pyramid and the opaque colour for the colour pass; the
    // helper must not depend on the inline Forward mode of the Standard receivers.
    expect(trace).toContain('fn forwardSsrMedium(');
    expect(trace).toContain(
      'if (v.ssrParams.w < 0.5 || fade <= 0.0 || all(textureDimensions(source, 0) == vec2<u32>(1u))) {',
    );
    expect(template).toContain('#import forgeax_ssr::forward::{forwardSsrMedium}');
    expect(template).toContain('@group(0) @binding(27) var forwardHiZ: texture_2d<f32>;');
    expect(template).toContain('@group(0) @binding(28) var forwardSsrColor: texture_2d<f32>;');
    expect(template).toContain(
      'let tracedReflection = screenReflection.rgb + skyReflection * (1.0 - screenReflection.a);',
    );
    expect(template).toContain(
      'let reflection = planar.rgb + tracedReflection * (1.0 - planar.a);',
    );
  });

  it('fogs the water surface at its own depth and keeps the already fogged backdrop', () => {
    expect(template).toContain('#import forgeax_view::fog::{view_fog}');
    expect(template).toContain('let fog = view_fog(view, input.positionWS);');
    expect(template).toContain(
      'let result = (shaded - carried) * fog.transmittance + carried + waterOpacity * fog.inscatter;',
    );
  });

  it('routes single-layer-water bilateral refraction and forced inline fog + atmospheric aerial transport', () => {
    const slw = source('single-layer-water.wgsl');
    expect(slw).toContain('#define_import_path forgeax::single-layer-water');
    expect(slw).toContain('fn waterRefractedSceneSampleBilateralInRect(');
    const lowered = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: '',
      forceInlineFogAndAerial: true,
    });
    expect(lowered).toContain('apply_transparent_aerial(lit_raw, in.world_pos, is_additive)');
    expect(lowered).toContain('apply_view_fog(');
  });
});
