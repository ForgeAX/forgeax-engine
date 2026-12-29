// Copyright Epic Games, Inc. All Rights Reserved.
// Use of the source material is governed by the Unreal Engine EULA. See ATTRIBUTION.md.
// m_SimpleVolumetricCloud, UE 5.10.0. The expression suffixes below refer to the
// graph export pinned in provenance.json. All shared World Wrap samples explicitly
// select their level, as in TextureSampleFunctions.ush under FORCE_TEXTURE_MIP.

// WorldPosition_3 -> Divide_0 -> TruncateLWC_0 -> Rotator_1 -> Subtract_11.
// The material's X,Y,Z vectors use UE coordinates. One UE unit is one centimetre.
fn cloudLayoutPosition(ctx: VolumeContext, p: VolumeParameters) -> vec3f {
    let cm = ctx.positionMeters.xzy * 100.0;
    let scale = p.Layout_CloudGlobalScale * 100000.0;
    let uvw = cm / scale + vec3f(0.5, 0.5, 0.0);
    let placement = p.Layout_GlobalTexturePlacement;
    let c = cos(placement.w);
    let s = sin(placement.w);
    let offset = uvw.xy - vec2f(0.5);
    let rotated = vec2f(dot(vec2f(c, -s), offset), dot(vec2f(s, c), offset)) + vec2f(0.5);
    return vec3f(rotated, uvw.z) - placement.xyz;
}

// Time_1 and _2 have the same period override and use game time.
fn cloudMaterialTime(ctx: VolumeContext) -> f32 {
    return ctx.timeSeconds % 9999999.0;
}

fn cloudShapeNoise(ctx: VolumeContext, p: VolumeParameters, uvw: vec3f) -> f32 {
    let controls = p.Layout_WindControls;
    let resolution = f32(textureDimensions(Layout_CloudGlobalPattern, 0).x);
    let cycle = (resolution / p.Layout_CloudGlobalScale) * 1000.0;
    let wind = (controls.xyz * controls.w) * (cloudMaterialTime(ctx) / cycle);
    let n1 = p.Noise1_Coordinates;
    let n2 = p.Noise2_Coordinates;
    let strength = p.Noise_Strength;
    let storm = p.StormClouds;

    // TextureSample_12.R offsets the coordinates of TextureSample_9.G.
    let uv2 = n2.xyz * uvw + n2.w * wind;
    let red = textureSampleLevel(Noise_Texture3D, volumeSampler, uv2, 0.0).r;
    let distortion = (red - p.Noise_Bias.y) * mix(strength.y, strength.y * strength.w, storm);
    let h = ctx.heightFraction * (1.0 - 0.05) + 0.05;
    let edge = abs(h - 0.5) * 2.0;
    let uv1 = n1.xyz * uvw + n1.w * wind + vec3f(h, h, edge * edge) * distortion;
    let green = textureSampleLevel(Noise_Texture3D, volumeSampler, uv1, 0.0).g;
    let base = (green - p.Noise_Bias.x + p.Cloud_GlobalCoverage) * strength.x;
#if UseNoise3
    // StaticSwitchParameter_0 true branch: TextureSample_14 and Lerp_18.
    let n3 = p.Noise3_Coordinates;
    let uv3 = n3.xyz * uvw + n3.w * wind;
    let detail = textureSampleLevel(Noise_Texture3D, volumeSampler, uv3, 0.0).rgb;
    let weights = p.Noise3_MultChannel;
    let modulator = mix(dot(weights.xyz, detail), detail.g, storm) * weights.w;
    let erosion = strength.z * (p.Cloud_GlobalCoverage + (detail.b - p.Noise_Bias.z));
    return base * modulator + erosion;
#else
    return base;
#endif
}

fn cloudMaxChannel(v: vec3f) -> f32 {
    return max(max(v.x, v.y), v.z);
}

// VolumetricAdvancedMaterialOutput_0 input 6, MakeFloat4_10. The first
// component gates the march. All four components reach AdvancedMaterialInput_3.
fn evaluateConservativeDensity(ctx: VolumeContext, p: VolumeParameters) -> vec4f {
    let layoutPosition = cloudLayoutPosition(ctx, p);
    let xy = layoutPosition.xy - vec2f(0.5);
    let scale = p.Layout_CloudPerTypeScale;
    let cloudType = p.Layout_CloudType;
    let storm = p.StormClouds;
    let height = ctx.heightFraction;

    // TextureSample_25, _20, _26, _27. Each type has its own repeat frequency.
    let layoutValues = vec4f(
        textureSampleLevel(Layout_CloudGlobalPattern, volumeSampler, xy * scale.x, 0.0).r,
        textureSampleLevel(Layout_CloudGlobalPattern, volumeSampler, xy * scale.y, 0.0).g,
        textureSampleLevel(Layout_CloudGlobalPattern, volumeSampler, xy * scale.z, 0.0).b,
        textureSampleLevel(Layout_CloudGlobalPattern, volumeSampler, xy * scale.w, 0.0).a,
    );
    // TextureSample_19, _18, _17, _22. The profile axes are height, then pattern.
    let profile = vec3f(
        textureSampleLevel(Layout_CloudHeightProfile, volumeSampler, vec2f(height, layoutValues.x), 0.0).r,
        textureSampleLevel(Layout_CloudHeightProfile, volumeSampler, vec2f(height, layoutValues.y), 0.0).g,
        textureSampleLevel(Layout_CloudHeightProfile, volumeSampler, vec2f(height, layoutValues.z), 0.0).b,
    );
    let stormProfile = textureSampleLevel(
        Layout_CloudHeightProfile, volumeSampler, vec2f(height, layoutValues.w), 0.0,
    ).a;
    let peak = cloudMaxChannel(layoutValues.rgb * cloudType.xyz);
    let profilePeak = cloudMaxChannel(cloudType.xyz * profile);
    return vec4f(
        mix(peak, max(peak, layoutValues.a), storm),
        mix(peak, layoutValues.a, storm),
        mix(profilePeak, cloudType.w * stormProfile, storm) - 0.5,
        cloudShapeNoise(ctx, p, layoutPosition),
    );
}

// TextureSample_23 and _24 share VT_Lightning. The second uses the authored
// fractional LOD. PositiveClampedPow in Common.ush handles near-zero bases.
fn cloudLightning(ctx: VolumeContext, p: VolumeParameters, uvw: vec3f) -> f32 {
    let anim = p.Storm_LightningAnim;
    let clouds = p.Storm_LightningClouds;
    let seconds = cloudMaterialTime(ctx);
    let xy = (p.Layout_CloudPerTypeScale.w * uvw.xy) * p.Storm_LightningTexScale;
    let flicker = (sin(seconds * 6.283185307179586) * 0.001) * anim.x;
    let uv = vec3f(xy + xy * flicker, seconds * anim.y + anim.z);
    let direct = textureSampleLevel(lightningVolume, volumeSampler, uv, 0.0).r;
    let blurred = textureSampleLevel(lightningVolume, volumeSampler, uv, clouds.w).r;
    var core = 0.0;
    if (direct > 2.980233e-8) {
        core = pow(direct, clouds.x);
    }
    return (core + (direct * direct) * clouds.y + clouds.z * blurred) / (clouds.y + clouds.z + 1.0);
}

// ShadingPathSwitch_0..3 use the Default/Deferred outputs. UE VolumetricCloudRendering.cpp
// requires SM5. MobileShadingRenderer.cpp excludes the mobile shading path from clouds.
fn evaluateVolume(ctx: VolumeContext, p: VolumeParameters, density: vec4f) -> VolumeSample {
    let uvw = cloudLayoutPosition(ctx, p);
    let maskUv = uvw.xy + p.Layout_GlobalTexturePlacement.xy;
    let mask = textureSampleLevel(Layout_GlobalCloudMask, volumeSampler, maskUv, 0.0).rgb;
    let maskControls = p.Layout_CloudTypeMask;
    let masked = dot(maskControls.xyz, mask * p.Layout_CloudType.xyz) * (maskControls.w * 0.01);

    // Add_32, Lerp_17, Multiply_47. Both StormClouds inputs name one scalar.
    let storm = p.StormClouds;
    let globalDensity = p.Cloud_GlobalDensity;
    let densityScale = mix(globalDensity, globalDensity + 0.6666669845581055 * storm, storm);
    let body = (masked + density.y * (density.z + density.w)) * densityScale;
    // WorldPosition_2 is camera-relative. If_1 has EqualsThreshold = 0.48.
    let nearFade = saturate(length(ctx.cameraRelativeMeters * 100.0) * 0.00002);
    let inProfile = select(1.0, 0.0, abs(ctx.heightFraction - 0.5) > 0.48);
    let extinction = saturate(inProfile * (body * nearFade));

    // Lerp_10 and _11 address albedo and the independent AO material input.
    let albedo = p.Cloud_AlbedoColor;
    let stormColor = p.Storm_AlbedoColor;
    let blend = (1.0 - (extinction * extinction) * extinction) * storm;
    let color = mix(albedo.rgb, stormColor.rgb, blend);
    let ao = mix(albedo.a, stormColor.a * albedo.a, storm);

    let alphaUv = (uvw.xy - vec2f(0.5)) * p.Layout_CloudPerTypeScale.w;
    let alpha = textureSampleLevel(Layout_CloudGlobalPattern, volumeSampler, alphaUv, 0.0).a;
    let masks = p.Storm_LightningMasks;
    let lightningMask = saturate((alpha - masks.x) * masks.y) * mix(body, density.x, masks.z);
    let tint = p.Storm_LightningColor;
    let brightness = pow(4.0, -extinction) * extinction;
    let emission = (cloudLightning(ctx, p, uvw) * lightningMask)
        * mix(vec3f(0.0), (tint.rgb * tint.a) * brightness, storm);
    return VolumeSample(vec3f(extinction), color, emission, ao);
}

fn evaluateVolumePhase(ctx: VolumeContext, p: VolumeParameters) -> vec3f {
    return p.Phase_Controls.xyz;
}

fn evaluateVolumeScattering(ctx: VolumeContext, p: VolumeParameters) -> vec3f {
    return p.Multiscatter_Controls.xyz;
}
