// Pure 1:1 SI-metric (m, m/s) & ForgeaX RH Y-up AShallowWaterRiver::Bake() kernel
// producing (heightOffsetM, depthM, vx_mps, vz_mps) + unit Y-up normal (nx, ny, nz, 1.0)
// matching packages/water/src/river-bake.ts (water-river-bake/2).
__FX_RTPL_0__

const BAKE_MAX_F16_SAFE: f32 = 65500.0;

struct BakeEval {
  grid: vec4<f32>,
  normal: vec4<f32>,
};

fn sanitizeBakeF16(v: f32) -> f32 {
  if (v != v) {
    return 0.0;
  }
  return clamp(v, -BAKE_MAX_F16_SAFE, BAKE_MAX_F16_SAFE);
}

// x = surface displacement heightOffsetM above rest surface, y = nonnegative water depthM
fn bake_cell(pRaw: vec2<i32>, dims: vec2<i32>) -> vec2<f32> {
  let q = clamp(pRaw, vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  let worldXZ = u.grid.xy + ((vec2<f32>(q) + vec2<f32>(0.5, 0.5)) / vec2<f32>(dims) - vec2<f32>(0.5, 0.5)) * u.grid.zw;
  let bed = sampleFluidBedInfo(
    worldXZ,
    u.params.w > 0.5,
    u.postSim.x,
    u.zoneBounds,
    u.zoneAxes,
    u.zoneHeights,
  );
  if (u.params.x < 0.5) {
    return vec2<f32>(0.0, max(bed.restDepthM, 0.0));
  }
  let depthM = max(sanitizeBakeF16(textureLoad(t_state, q, 0).r), 0.0);
  let heightOffsetM = select(0.0, sanitizeBakeF16(bed.bottomContourM + depthM), depthM > 1.0e-6);
  return vec2<f32>(heightOffsetM, depthM);
}

fn fluid_bake_eval(p: vec2<i32>, dims: vec2<i32>) -> BakeEval {
  let last = dims - vec2<i32>(1, 1);
  let here = bake_cell(p, dims);

  var velocityXZ = vec2<f32>(0.0, 0.0);
  if (u.params.x > 0.5) {
    // Staggered -X and -Z MAC faces averaged with +X (p + (1,0)) and +Z (p + (0,1)) faces
    let own = textureLoad(t_state, clamp(p, vec2<i32>(0, 0), last), 0).ba;
    let rightVx = textureLoad(t_state, clamp(p + vec2<i32>(1, 0), vec2<i32>(0, 0), last), 0).b;
    let upVz = textureLoad(t_state, clamp(p + vec2<i32>(0, 1), vec2<i32>(0, 0), last), 0).a;
    velocityXZ = vec2<f32>(
      sanitizeBakeF16(0.5 * (own.x + select(own.x, rightVx, p.x + 1 < dims.x))),
      sanitizeBakeF16(0.5 * (own.y + select(own.y, upVz, p.y + 1 < dims.y))),
    );
  }

  let leftH = bake_cell(p + vec2<i32>(-1, 0), dims).x;
  let rightH = bake_cell(p + vec2<i32>(1, 0), dims).x;
  let downH = bake_cell(p + vec2<i32>(0, -1), dims).x;
  let upH = bake_cell(p + vec2<i32>(0, 1), dims).x;
  let texelSpan = max(u.grid.zw / vec2<f32>(dims), vec2<f32>(1.0e-5, 1.0e-5));
  let span = vec2<f32>(
    select(2.0, 1.0, p.x == 0 || p.x == dims.x - 1),
    select(2.0, 1.0, p.y == 0 || p.y == dims.y - 1),
  ) * texelSpan;

  let slopeX = sanitizeBakeF16((rightH - leftH) / span.x);
  let slopeZ = sanitizeBakeF16((upH - downH) / span.y);
  let unnorm = vec3<f32>(-slopeX, 1.0, -slopeZ);
  let lenSq = dot(unnorm, unnorm);
  let normalYUp = select(
    vec3<f32>(0.0, 1.0, 0.0),
    unnorm * inverseSqrt(lenSq),
    lenSq > 1.0e-20 && lenSq <= 1.0e30,
  );

  return BakeEval(
    vec4<f32>(here.x, max(here.y, 0.0), velocityXZ.x, velocityXZ.y),
    vec4<f32>(normalYUp, 1.0),
  );
}
