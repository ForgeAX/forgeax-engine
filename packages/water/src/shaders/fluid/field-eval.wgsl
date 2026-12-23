// SimStage[12]: ComputeNormals -> NormalAndHeight = (Normal.x, Normal.z, Height_m, Foam) & VelocityRT = (vx, vz, 0, 0).
const FIELD_MAX_F16_SAFE: f32 = 65500.0;

fn sanitizeFieldF16(v: f32, limit: f32) -> f32 {
  if (v != v) {
    return 0.0;
  }
  return clamp(v, -limit, limit);
}

fn fluid_velocity_eval(p: vec2<i32>, dims: vec2<i32>) -> vec4<f32> {
  if (u.params.x < 0.5) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  let last = dims - vec2<i32>(1, 1);
  let own = textureLoad(t_state, clamp(p, vec2<i32>(0, 0), last), 0).ba;
  let right = textureLoad(t_state, clamp(p + vec2<i32>(1, 0), vec2<i32>(0, 0), last), 0).b;
  let up = textureLoad(t_state, clamp(p + vec2<i32>(0, 1), vec2<i32>(0, 0), last), 0).a;
  let vx = sanitizeFieldF16(0.5 * (own.x + right), FIELD_MAX_F16_SAFE);
  let vz = sanitizeFieldF16(0.5 * (own.y + up), FIELD_MAX_F16_SAFE);
  return vec4<f32>(vx, vz, 0.0, 0.0);
}

fn fluid_field_eval(p: vec2<i32>, dims: vec2<i32>) -> vec4<f32> {
  if (u.postSim.w > 0.5) {
    return fluid_velocity_eval(p, dims);
  }
  if (u.params.x < 0.5) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }

  let last = dims - vec2<i32>(1, 1);
  let centerRaw = fluid_raw_cell_sample(p, dims);
  let elevHere = fluid_elevation_eval(p, dims);
  if (!elevHere.isActive) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }

  //  shallow-water body solver SimStage[12] forward-difference normal mapped to ForgeaX RH Y-up:
  // T_z(0, h_up - h, dz) x T_x(dx, h_right - h, 0) -> normalize(-(h_right - h)/dx, +1, -(h_up - h)/dz)
  let hHere = elevHere.etaM;
  let hRight = fluid_elevation(min(p + vec2<i32>(1, 0), last), dims);
  let hUp = fluid_elevation(min(p + vec2<i32>(0, 1), last), dims);

  let dxX = max(u.params.y, 1.0e-5);
  let dxZ = max(u.params.z, 1.0e-5);
  let slopeX = sanitizeFieldF16((hRight - hHere) / dxX, FIELD_MAX_F16_SAFE);
  let slopeZ = sanitizeFieldF16((hUp - hHere) / dxZ, FIELD_MAX_F16_SAFE);

  let unnorm = vec3<f32>(-slopeX, 1.0, -slopeZ);
  let lenSq = dot(unnorm, unnorm);
  let normalYUp = select(
    vec3<f32>(0.0, 1.0, 0.0),
    unnorm * inverseSqrt(lenSq),
    lenSq > 1.0e-20 && lenSq <= 1.0e30,
  );

  let maxDispM = max(u.postSim.z, 0.01);
  let clampedHeightM = sanitizeFieldF16(hHere, maxDispM);
  let clampedFoam = clamp(sanitizeFieldF16(centerRaw.foam, 1.0), 0.0, 1.0);

  // SampleFluidSimulation (@ 0x20dcd) & water-surface.wgsl:438-446:
  // .rg = Normal.xz, .b = Height_m in [-10.24, +10.24], .a = Foam in [0, 1]
  return vec4<f32>(normalYUp.x, normalYUp.z, clampedHeightM, clampedFoam);
}
