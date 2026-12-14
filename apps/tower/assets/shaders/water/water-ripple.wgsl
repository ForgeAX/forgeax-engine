#define_import_path clocktower::water_ripple
#import forgeax_material::single_layer_medium_surface_v2::{SingleLayerMediumSurfaceInput, SingleLayerMediumSurfaceData}
#import forgeax_material::parameters::{material}

// Single-Layer-Medium v2 shallow water surface for the Astral Clocktower 2 cm floor layer (Y = 0.02 m):
// - Consumes live hardware `t_scene_backdrop` + `t_opaque_depth` so dark glistening flagstones,
//   mortar joints, RGB LightFunction projections, and rotating 3D clockwork shadows at Y = 0.00 m
//   remain clearly readable through the shallow water with gentle cold-slate Beer-Lambert optics.
// - Consumes live mipped `planarReflectionTexture` + `PlanarReflectionUniform` (distortion +
//   12-tap anisotropic GGX candle streaks) via unattenuated Schlick Fresnel.
// - Evaluates world-space dual-scroll animated breeze micro-ripples + faint expanding concentric
//   condensation drips + stationary puddle-basin & Gothic flagstone roughness/coverage modulation.
// - Feathers coverage smoothly to 0.0 via `input.vertexColor.r` along the dry altar plinth cutout.

const WATER_TAU: f32 = 6.28318530718;

fn wr_hash21(p: vec2<f32>) -> f32 {
    var p3 = fract(vec3<f32>(p.x, p.y, p.x) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

fn wr_vnoise(p: vec2<f32>) -> f32 {
    let i = floor(p);
    let f = fract(p);
    let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    let a = wr_hash21(i + vec2<f32>(0.0, 0.0));
    let b = wr_hash21(i + vec2<f32>(1.0, 0.0));
    let c = wr_hash21(i + vec2<f32>(0.0, 1.0));
    let d = wr_hash21(i + vec2<f32>(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn wr_fbm2(p: vec2<f32>) -> f32 {
    let rot = mat2x2<f32>(0.8, 0.6, -0.6, 0.8);
    let q = rot * p * 2.03 + vec2<f32>(17.3, 31.7);
    return wr_vnoise(p) * 0.65 + wr_vnoise(q) * 0.35;
}

fn wr_drip_ring(
    worldXZ: vec2<f32>,
    tilePeriod: f32,
    center01: vec2<f32>,
    waveFreq: f32,
    t: f32,
    phaseOffset: f32,
    speed: f32,
) -> f32 {
    let uv = fract(worldXZ / tilePeriod);
    let dVec = fract(uv - center01 + vec2<f32>(0.5)) - vec2<f32>(0.5);
    let d = length(dVec) * tilePeriod;
    let cycle = fract(t * 0.14 + phaseOffset);
    let pulseEnv = sin(cycle * 3.14159265);
    let frontRadius = 0.15 + cycle * 1.45;
    let delta = (d - frontRadius) * 2.4;
    let ringBand = exp(-(delta * delta));
    let spatialFade = smoothstep(0.04, 0.18, d) * exp(-d * 0.95);
    return sin(d * waveFreq - t * speed - phaseOffset * WATER_TAU) * ringBand * spatialFade * pulseEnv;
}

// Evaluates gentle multi-scale sanctuary shallow-water wave height at world XZ (meters).
fn wr_eval_ripple_height(worldXZ: vec2<f32>, t: f32) -> f32 {
    // 1. Slow counter-drifting broad draft swells (calm cathedral interior).
    let d1 = worldXZ + vec2<f32>(0.18, -0.11) * t;
    let d2 = worldXZ + vec2<f32>(-0.14, 0.16) * t;
    let s1 = sin(dot(d1, vec2<f32>(2.15, 1.35)) + 0.40) * 0.32;
    let s2 = sin(dot(d2, vec2<f32>(-1.60, 2.55)) + 1.85) * 0.28;
    let s3 = sin(dot(d1, vec2<f32>(3.10, -2.05)) + 3.10) * 0.20;
    let broadSwell = (s1 + s2 + s3) * 0.32;

    // 2. Gentle capillary breeze micro-ripples.
    let c1 = sin(dot(d1, vec2<f32>(5.40, 3.60)) + 0.95) * 0.18;
    let c2 = sin(dot(d2, vec2<f32>(-4.80, 6.10)) + 2.30) * 0.15;
    let nA = wr_vnoise(d1 * 1.65 + vec2<f32>(5.2, 11.4)) - 0.5;
    let capillary = (c1 + c2) * 0.30 + nA * 0.42;

    // 3. Faint periodic concentric condensation drip rings across the hall floor.
    let r1 = wr_drip_ring(worldXZ, 8.0, vec2<f32>(0.21, 0.28), 16.5, t, 0.11, 3.4) * 0.28;
    let r2 = wr_drip_ring(worldXZ, 8.0, vec2<f32>(0.68, 0.62), 18.0, t, 0.57, 3.6) * 0.24;

    return broadSwell + capillary + r1 + r2;
}

// Stationary staggered Gothic flagstone relief & mortar modulation (~1.33 m slabs).
fn wr_flagstone_modulation(worldXZ: vec2<f32>) -> vec2<f32> {
    let tileScale = 0.75; // 1.333 m per flagstone matching hall-floor-slab ashlar cadence
    let rowCoord = worldXZ.y * tileScale;
    let rowIdx = floor(rowCoord);
    let rowParity = rowIdx - 2.0 * floor(rowIdx * 0.5);
    let colCoord = worldXZ.x * tileScale + rowParity * 0.5;
    let colIdx = floor(colCoord);

    let cellUv = vec2<f32>(fract(colCoord), fract(rowCoord));
    let edgeDist = min(min(cellUv.x, 1.0 - cellUv.x), min(cellUv.y, 1.0 - cellUv.y));
    let mortarMask = 1.0 - smoothstep(0.020, 0.058, edgeDist);
    let slabElev = wr_hash21(vec2<f32>(colIdx, rowIdx) + vec2<f32>(71.0, 19.0)) - 0.5;
    return vec2<f32>(mortarMask, slabElev);
}

fn evaluate_surface(input: SingleLayerMediumSurfaceInput) -> SingleLayerMediumSurfaceData {
    let edgeFeather = clamp(input.vertexColor.r, 0.0, 1.0);
    if (edgeFeather <= 0.001) {
        return SingleLayerMediumSurfaceData(
            vec3<f32>(0.0, 1.0, 0.0),
            0.20,
            0.0,
            0.0,
            vec3<f32>(0.0),
            vec3<f32>(0.0),
            1.333,
            0.0,
            0.5,
            vec3<f32>(0.0),
            vec3<f32>(0.0),
            vec3<f32>(0.0),
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            vec3<f32>(0.0),
            vec3<f32>(0.0),
            0.0,
        );
    }

    let xz = input.positionWS.xz;
    let t = input.frameTime * material.rippleSpeed;

    // Stationary organic puddle basins modulated by underlying flagstones and mortar joints.
    let warpX = (wr_vnoise(xz * 0.28 + vec2<f32>(11.0, 23.0)) - 0.5) * 0.85;
    let warpZ = (wr_vnoise(xz * 0.28 + vec2<f32>(31.0, 5.0)) - 0.5) * 0.85;
    let warpedXZ = xz + vec2<f32>(warpX, warpZ);

    let macroBasin = wr_fbm2(warpedXZ * 0.18 + vec2<f32>(3.0, 17.0));
    let medBasin = wr_fbm2(warpedXZ * 0.42 + vec2<f32>(29.0, 43.0));
    let stoneGrain = wr_vnoise(xz * 2.8 + vec2<f32>(61.0, 83.0));
    let stoneMod = wr_flagstone_modulation(xz);
    let mortarMask = stoneMod.x;
    let slabElev = stoneMod.y;

    let rawPool = macroBasin * 0.62 + medBasin * 0.38 - slabElev * 0.20 + mortarMask * 0.18;
    // Live puddle coverage separation:
    // - Dry stone crowns (`puddleMask = 0`) drop to coverage 0 & reflection 0 so rough stone below
    //   shows pure diffuse RGB LightFunction illumination & rotating clockwork shadows.
    // - Standing puddle basins (`puddleMask -> 1`) deliver crisp mirror PlanarReflection & ripples.
    let targetCoverage = clamp(material.puddleCoverage, 0.0, 1.0);
    let threshold = mix(0.84, 0.16, targetCoverage);
    let edgeW = clamp(material.puddleEdgeWidth, 0.04, 0.30);
    let puddleMask = select(
        smoothstep(threshold - edgeW, threshold + edgeW, rawPool),
        0.0,
        targetCoverage <= 0.001,
    );

    // Early-out dry stone crowns cleanly so rough stone underneath stays 100% unmasked.
    let coverage = clamp(edgeFeather * puddleMask, 0.0, 1.0);
    if (coverage <= 0.001) {
        return SingleLayerMediumSurfaceData(
            vec3<f32>(0.0, 1.0, 0.0),
            0.22,
            0.0,
            0.0,
            vec3<f32>(0.0),
            vec3<f32>(0.0),
            material.waterIor,
            0.0,
            0.45,
            vec3<f32>(0.0),
            vec3<f32>(0.0),
            vec3<f32>(0.0),
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            vec3<f32>(0.0),
            vec3<f32>(0.0),
            0.0,
        );
    }

    // 3-tap forward-difference world-space ripple normal (saves 25% ripple evaluations per sample).
    let eps = 0.04;
    let h0 = wr_eval_ripple_height(xz, t);
    let hX = wr_eval_ripple_height(xz + vec2<f32>(eps, 0.0), t);
    let hZ = wr_eval_ripple_height(xz + vec2<f32>(0.0, eps), t);

    let rippleScale = material.rippleStrength * mix(0.012, 0.044, puddleMask);
    let dhdx = ((hX - h0) / eps) * rippleScale;
    let dhdz = ((hZ - h0) / eps) * rippleScale;
    let normalWS = normalize(vec3<f32>(-dhdx, 1.0, -dhdz));

    // Roughness:
    // - Standing puddle centers: 0.040-0.068 (crisp rose-window reflection + GGX candle streaks)
    // - Thin meniscus rim along dry stone border: 0.13-0.20 (soft wet transition, no plastic edge)
    let basinRough = mix(0.066, 0.040, smoothstep(0.54, 0.90, rawPool));
    let rimRough = mix(0.200, 0.125, smoothstep(0.14, 0.48, rawPool));
    let microBreakup = (stoneGrain - 0.5) * 0.014 * (1.0 - puddleMask * 0.75);
    let roughness = clamp(
        mix(rimRough, basinRough, puddleMask) - mortarMask * 0.010 + microBreakup,
        0.040,
        0.230,
    );

    // Reflection strength is strictly confined to standing puddles (`puddleMask`), scaled by
    // live `reflectionBoost` and altar/wall `edgeFeather`. Dry stone crowns get zero mirror glare.
    let reflectionStrength = clamp(
        puddleMask * material.reflectionBoost * edgeFeather,
        0.0,
        1.0,
    );

    // Subtle cold-slate shallow-water absorption preserves dark flagstones, mortar joints,
    // RGB LightFunction stained-glass projections, and rotating clockwork shadows underneath.
    let absorption = vec3<f32>(0.58, 0.48, 0.42) * mix(0.55, 1.05, puddleMask);
    let scattering = vec3<f32>(0.010, 0.014, 0.020);

    return SingleLayerMediumSurfaceData(
        normalWS,
        roughness,
        coverage,
        0.0, // foam (zero foam on calm interior gothic water)
        absorption,
        scattering,
        material.waterIor,
        0.15, // phaseG
        0.45, // maxDistanceMeters (tight shallow-water fallback bound)
        vec3<f32>(0.0), // emission
        vec3<f32>(0.0), // foamColor
        vec3<f32>(0.02, 0.028, 0.036), // bodyAlbedo
        0.0, // bodyDiffuse
        0.0, // waveHeight
        0.0, // sssStrength
        0.12, // glintStrength
        0.08, // sunSpecular
        0.35, // sunSpecularMax
        reflectionStrength,
        vec3<f32>(0.0), // transmissionEmission
        vec3<f32>(0.0), // transmissionTint
        0.0, // transmissionTintWeight
    );
}
