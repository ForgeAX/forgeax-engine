#define_import_path courtyard::height_to_normal

// Shared Pass 2 raster shader: converts any periodic r32float height field
// into a tangent-space normal map using a 3x3 Sobel gradient operator.

struct HeightNormalParams {
    _textureSize: vec2<f32>,
    normalStrength: f32,
};

@group(0) @binding(0) var<uniform> params: HeightNormalParams;
@group(0) @binding(1) var heightField: texture_2d<f32>;

fn sample_height(p: vec2<i32>, extent: vec2<i32>) -> f32 {
    let wrapped = ((p % extent) + extent) % extent;
    return textureLoad(heightField, wrapped, 0).r;
}

@fragment
fn heightToNormal(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    let extent = vec2<i32>(textureDimensions(heightField));
    let p = vec2<i32>(position.xy);

    let tl = sample_height(p + vec2<i32>(-1, -1), extent);
    let tc = sample_height(p + vec2<i32>( 0, -1), extent);
    let tr = sample_height(p + vec2<i32>( 1, -1), extent);
    let ml = sample_height(p + vec2<i32>(-1,  0), extent);
    let mr = sample_height(p + vec2<i32>( 1,  0), extent);
    let bl = sample_height(p + vec2<i32>(-1,  1), extent);
    let bc = sample_height(p + vec2<i32>( 0,  1), extent);
    let br = sample_height(p + vec2<i32>( 1,  1), extent);

    // 3x3 Sobel filter scaled by normalStrength (normalized by 8).
    let dx = ((tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl)) * 0.25 * params.normalStrength;
    let dy = ((bl + 2.0 * bc + br) - (tl + 2.0 * tc + tr)) * 0.25 * params.normalStrength;

    let n = normalize(vec3<f32>(-dx, -dy, 1.0));
    return vec4<f32>(n * 0.5 + vec3<f32>(0.5), 1.0);
}
