// Pure 1:1 SI-metric (m, m/s, m/s^2) & ForgeaX RH Y-up WGSL translation of
//  shallow-water body solver (SimStage[3..10], Exp[2226..2228, 2870]):
// - Pass 0 (u.simFlags.x < 0.5): SimStage[3..7] (Init / MovingWindow_ShiftGrids / PreSim Colliders & NDC Impacts /
//   FlowVelocityForce / SimStage[5] DistributeOverlapVolume disabled per shallow-water body solver @ 0x369a9e /
//   3x3 ExtrapolateVelocities / MAC Bicubic AdvectWater & 5-tap FoamSpread)
// - Pass 1 (u.simFlags.x >= 0.5): SimStage[8..10] (5x5 ExtrapolateHeight / Staggered MAC UpdateVelocity + Manning Riverbed
//   Friction + 0.999 Dissipation / UpdateDepth with SecondsUntilDestroyed Fade, DepthLimiter, Thin-Film Dissipation,
//   Collider Displacement, Radial Boundary Absorption per shallow-water body solver:2597-2603, and River Source/Sink Volumes)

__FX_RTPL_0__

const SW_SAFE_F16_LIMIT: f32 = 65500.0;

struct SwCollisionCell {
  isCollider: f32,
  overlapVolumeM: f32,
  collisionVelXZ: vec2<f32>,
  foamImpulse: f32,
};

fn sanitizeFinite(v: f32, limit: f32) -> f32 {
  if (v != v) {
    return 0.0;
  }
  return clamp(v, -limit, limit);
}

fn swCellWorldXZ(cellCoord: vec2<f32>, dimsF: vec2<f32>, grid: vec4<f32>) -> vec2<f32> {
  return grid.xy + ((cellCoord + vec2<f32>(0.5, 0.5)) / dimsF - vec2<f32>(0.5, 0.5)) * grid.zw;
}

fn swBedAtCell(p: vec2<i32>, dims: vec2<i32>) -> FluidBedSample {
  let q = clamp(p, vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  let worldXZ = swCellWorldXZ(vec2<f32>(q), vec2<f32>(dims), u.grid);
  return sampleFluidBedInfo(
    worldXZ,
    u.simFlags.z > 0.5,
    u.simFlags.w,
    u.zoneBounds,
    u.zoneAxes,
    u.zoneHeights,
  );
}

fn quatInverseRotateVec3(qRaw: vec4<f32>, v: vec3<f32>) -> vec3<f32> {
  let qLenSq = dot(qRaw, qRaw);
  let q = select(vec4<f32>(0.0, 0.0, 0.0, 1.0), qRaw * inverseSqrt(qLenSq), qLenSq > 1.0e-12);
  let uVec = -q.xyz;
  let s = q.w;
  return 2.0 * dot(uVec, v) * uVec + (s * s - dot(uVec, uVec)) * v + 2.0 * s * cross(uVec, v);
}

fn evalColliderSignedDistanceM(
  worldPointM: vec3<f32>,
  centerM: vec3<f32>,
  shapeKind: u32,
  extentsM: vec3<f32>,
  quat: vec4<f32>,
) -> f32 {
  let localP = quatInverseRotateVec3(quat, worldPointM - centerM);
  if (shapeKind == 0u) {
    // Sphere
    return length(localP) - max(extentsM.x, 1.0e-4);
  }
  if (shapeKind == 1u) {
    // Capsule aligned along local +Y axis (radius = extentsM.x, halfHeight = extentsM.y)
    let radius = max(extentsM.x, 1.0e-4);
    let segHalf = max(extentsM.y, 0.0);
    let clampedY = clamp(localP.y, -segHalf, segHalf);
    return length(localP - vec3<f32>(0.0, clampedY, 0.0)) - radius;
  }
  // Box (halfExtents = extentsM.xyz)
  let q = abs(localP) - max(extentsM, vec3<f32>(1.0e-4));
  return length(max(q, vec3<f32>(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0);
}

// Evaluates SimStage[3..4] BorderWidth, Rigid Body SDF Collisions, and NDC_ShallowWater Impact Spheres at cell p.
fn evaluateCellCollisions(
  p: vec2<i32>,
  dims: vec2<i32>,
  bed: FluidBedSample,
) -> SwCollisionCell {
  let borderW = i32(max(u.counts.w, 1.0));
  let isBorder =
    p.x < borderW || p.y < borderW || p.x >= dims.x - borderW || p.y >= dims.y - borderW;

  var isCollider = select(0.0, 1.0, isBorder);
  var overlapVolumeM = 0.0;
  var collisionVelXZ = vec2<f32>(0.0, 0.0);
  var foamImpulse = 0.0;

  let dxM = max(u.simCore.y, 1.0e-5);
  let worldXZ = swCellWorldXZ(vec2<f32>(p), vec2<f32>(dims), u.grid);
  let samplePointM = vec3<f32>(worldXZ.x, bed.waterSurfaceYM, worldXZ.y);
  let softFalloffM = max(u.collisionParams.x, 1.0e-4);
  let minRelSpeedMps = u.collisionParams.y;
  let collisionOffsetM = -dxM;

  // 1. Rigid body SDF colliders (SimStage[4]: UpdateCollisions)
  let colliderCount = min(u32(max(u.counts.x, 0.0) + 0.5), SW_MAX_COLLIDERS);
  for (var idx = 0u; idx < colliderCount; idx = idx + 1u) {
    let c0 = u.colliders[idx * 4u];
    let c1 = u.colliders[idx * 4u + 1u];
    let c2 = u.colliders[idx * 4u + 2u];
    let c3 = u.colliders[idx * 4u + 3u];
    if (c1.w <= 0.0) {
      continue;
    }

    let shapeKind = u32(max(c0.w, 0.0) + 0.5);
    let rawDistM = evalColliderSignedDistanceM(samplePointM, c0.xyz, shapeKind, c1.xyz, c2);
    let shiftedDistM = rawDistM + collisionOffsetM;
    if (shiftedDistM < 0.0) {
      let relVelXZ = c3.xz - bed.flowVelocityXZ;
      let relSpeed = length(relVelXZ);
      let areaFraction = clamp(1.0 - smoothstep(-softFalloffM, 0.0, shiftedDistM), 0.0, 1.0) *
        clamp(c1.w, 0.0, 1.0);
      //  shallow-water body solver (@ 0x37c180..0x37c550): Result40 = (relSpeed > 0.30 m/s) && Output_IsCollider.
      // Stationary reefs/rocks in calm water (relSpeed <= minRelSpeedMps) do not inject collider depth depression or velocity.
      if (areaFraction > 1.0e-6 && relSpeed > minRelSpeedMps) {
        let penetrationM = min(max(0.0, -rawDistM), max(bed.restDepthM, 0.0));
        overlapVolumeM = max(overlapVolumeM, penetrationM * areaFraction);
        if (areaFraction >= isCollider && !isBorder) {
          collisionVelXZ = relVelXZ;
        }
        isCollider = max(isCollider, areaFraction);
      }
    }
  }

  // 2. NDC_ShallowWater particle impact spheres & impulse stream (SimStage[4]: NDCParticleCollisions)
  let impactCount = min(u32(max(u.counts.y, 0.0) + 0.5), SW_MAX_IMPACTS);
  let halfDxM = 0.5 * dxM;
  let impactFalloffRatio = clamp(u.collisionParams.z, 0.05, 0.99);
  for (var idx = 0u; idx < impactCount; idx = idx + 1u) {
    let imp0 = u.impacts[idx * 2u];
    let imp1 = u.impacts[idx * 2u + 1u];
    let radiusM = imp0.w;
    if (radiusM <= 1.0e-5) {
      continue;
    }

    var spherePosM = imp0.xyz;
    // Mirror sphere center above water surface plane when below so chord depth stays monotonic
    if (spherePosM.y < samplePointM.y) {
      spherePosM.y = samplePointM.y + (samplePointM.y - spherePosM.y);
    }

    let delta3D = spherePosM - samplePointM;
    let dist3D = length(delta3D);
    let outerR = radiusM + halfDxM;
    let innerR = radiusM * impactFalloffRatio;
    if (dist3D < outerR && bed.restDepthM > 1.0e-6) {
      let cellOverlap = smoothstep(outerR, min(innerR, outerR - 1.0e-4), dist3D);
      let horizDistSq = dot(delta3D.xz, delta3D.xz);
      let radiusSq = radiusM * radiusM;
      var chordOverlapM = 0.0;
      if (radiusSq - horizDistSq > 1.0e-5) {
        let chordHalf = sqrt(radiusSq - horizDistSq);
        chordOverlapM = max(0.0, chordHalf - (spherePosM.y - samplePointM.y));
      }

      if (chordOverlapM > overlapVolumeM) {
        overlapVolumeM = chordOverlapM;
      }
      foamImpulse = max(foamImpulse, max(imp1.w, 0.0) * cellOverlap);
      if (!isBorder && cellOverlap > 1.0e-5) {
        let maxVel = max(u.physicsParams.z, 1.0e-3);
        let rawRelVelXZ = imp1.xz - bed.flowVelocityXZ;
        let relVelMag = length(rawRelVelXZ);
        let relImpactVelXZ = select(
          rawRelVelXZ,
          rawRelVelXZ * (maxVel / max(relVelMag, 1.0e-6)),
          relVelMag > maxVel,
        );
        collisionVelXZ = mix(collisionVelXZ, relImpactVelXZ, cellOverlap);
        isCollider = max(isCollider, cellOverlap);
      }
    }
  }

  if (isBorder) {
    isCollider = 1.0;
    collisionVelXZ = vec2<f32>(0.0, 0.0);
  }

  return SwCollisionCell(isCollider, overlapVolumeM, collisionVelXZ, foamImpulse);
}

// Monotonic-clamped Catmull-Rom cubic interpolation across 4 samples
fn catmullRomMonotonicVec4(
  p0: vec4<f32>,
  p1: vec4<f32>,
  p2: vec4<f32>,
  p3: vec4<f32>,
  t: f32,
) -> vec4<f32> {
  let t2 = t * t;
  let t3 = t2 * t;
  let raw = 0.5 * (
    (2.0 * p1) +
    (-p0 + p2) * t +
    (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t2 +
    (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t3
  );
  let lo = min(p1, p2);
  let hi = max(p1, p2);
  return clamp(raw, lo, hi);
}

fn loadStateClamped(coord: vec2<i32>, dims: vec2<i32>) -> vec4<f32> {
  let c = clamp(coord, vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  return textureLoad(t_state, c, 0);
}

// Bounded monotonic bicubic sampler on t_state (r = WaterDepth_m, g = Foam, b = VelX_mps, a = VelZ_mps)
// with bilinear fallback within BorderWidth of grid perimeter (shallow-water body solver Bicubic Sample).
fn sampleStateBicubicCellSpace(texelPos: vec2<f32>, dims: vec2<i32>) -> vec4<f32> {
  let maxCoordF = vec2<f32>(dims) - vec2<f32>(1.0, 1.0);
  let clampedPos = clamp(texelPos, vec2<f32>(0.0, 0.0), maxCoordF);
  let base = vec2<i32>(floor(clampedPos));
  let f = clampedPos - floor(clampedPos);

  let nearEdge =
    base.x < 2 || base.y < 2 || base.x >= dims.x - 3 || base.y >= dims.y - 3;
  if (nearEdge) {
    let s00 = loadStateClamped(base, dims);
    let s10 = loadStateClamped(base + vec2<i32>(1, 0), dims);
    let s01 = loadStateClamped(base + vec2<i32>(0, 1), dims);
    let s11 = loadStateClamped(base + vec2<i32>(1, 1), dims);
    return mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
  }

  let row0 = catmullRomMonotonicVec4(
    loadStateClamped(base + vec2<i32>(-1, -1), dims),
    loadStateClamped(base + vec2<i32>(0, -1), dims),
    loadStateClamped(base + vec2<i32>(1, -1), dims),
    loadStateClamped(base + vec2<i32>(2, -1), dims),
    f.x,
  );
  let row1 = catmullRomMonotonicVec4(
    loadStateClamped(base + vec2<i32>(-1, 0), dims),
    loadStateClamped(base + vec2<i32>(0, 0), dims),
    loadStateClamped(base + vec2<i32>(1, 0), dims),
    loadStateClamped(base + vec2<i32>(2, 0), dims),
    f.x,
  );
  let row2 = catmullRomMonotonicVec4(
    loadStateClamped(base + vec2<i32>(-1, 1), dims),
    loadStateClamped(base + vec2<i32>(0, 1), dims),
    loadStateClamped(base + vec2<i32>(1, 1), dims),
    loadStateClamped(base + vec2<i32>(2, 1), dims),
    f.x,
  );
  let row3 = catmullRomMonotonicVec4(
    loadStateClamped(base + vec2<i32>(-1, 2), dims),
    loadStateClamped(base + vec2<i32>(0, 2), dims),
    loadStateClamped(base + vec2<i32>(1, 2), dims),
    loadStateClamped(base + vec2<i32>(2, 2), dims),
    f.x,
  );
  return catmullRomMonotonicVec4(row0, row1, row2, row3, f.y);
}

// Reads previous state at cell p, applying MovingWindow_ShiftGrids when u.prevGridAndShift.zw != 0.
fn readShiftedPrevState(p: vec2<i32>, dims: vec2<i32>, bedHere: FluidBedSample) -> vec4<f32> {
  if (u.simFlags.y < 0.5) {
    // SimStage[3]: Quiescent equilibrium initialization (WaterHeight = 0 -> WaterDepth = restDepthM)
    return vec4<f32>(bedHere.restDepthM, 0.0, 0.0, 0.0);
  }

  let shiftTexels = u.prevGridAndShift.zw * vec2<f32>(dims);
  if (abs(shiftTexels.x) <= 1.0e-5 && abs(shiftTexels.y) <= 1.0e-5) {
    return loadStateClamped(p, dims);
  }

  let prevCellF = vec2<f32>(p) + shiftTexels;
  let dimsF = vec2<f32>(dims);
  if (
    prevCellF.x < 0.0 ||
    prevCellF.y < 0.0 ||
    prevCellF.x > dimsF.x - 1.0 ||
    prevCellF.y > dimsF.y - 1.0
  ) {
    // Newly uncovered border region enters at quiescent equilibrium
    return vec4<f32>(bedHere.restDepthM, 0.0, 0.0, 0.0);
  }

  let sampledPrev = sampleStateBicubicCellSpace(prevCellF, dims);
  let prevWorldXZ = swCellWorldXZ(prevCellF, dimsF, vec4<f32>(u.prevGridAndShift.xy, u.grid.zw));
  let prevBed = sampleFluidBedInfo(
    prevWorldXZ,
    u.simFlags.z > 0.5,
    u.simFlags.w,
    u.zoneBounds,
    u.zoneAxes,
    u.zoneHeights,
  );
  // Shift free-surface elevation relative to wet bed (never injecting dry-shore bottomContourM > 0 into water height)
  let shiftedHeightM = min(prevBed.bottomContourM, 0.0) + max(sampledPrev.r, 0.0);
  let newDepthM = select(
    0.0,
    clamp(max(0.0, shiftedHeightM - min(bedHere.bottomContourM, 0.0)), 0.0, u.physicsParams.w),
    bedHere.bottomContourM <= shiftedHeightM,
  );
  return vec4<f32>(newDepthM, clamp(sampledPrev.g, 0.0, 1.0), sampledPrev.ba);
}

// Pass 0: SimStage[3..7] (PreSim + MovingWindow_ShiftGrids + DistributeOverlapVolume + ExtrapolateVelocities + AdvectWater & FoamSpread)
fn fluid_presim_advect_step(p: vec2<i32>, dims: vec2<i32>) -> vec4<f32> {
  let simDt = u.simCore.x;
  let dtOverDx = u.simCore.z;
  let maxVelocity = u.physicsParams.z;
  let maxDepth = u.physicsParams.w;

  let bedHere = swBedAtCell(p, dims);
  let collHere = evaluateCellCollisions(p, dims, bedHere);
  let stateHere = readShiftedPrevState(p, dims, bedHere);

  var waterDepthM = clamp(stateHere.r, 0.0, maxDepth);
  var foam = clamp(stateHere.g, 0.0, 1.0);
  var velocityXZ = stateHere.ba;

  // SimStage[4]: FlowVelocityForce (Constant93 = 3.0 where restDepth > 1e-4 m, relaxed toward bed flowVelocityXZ)
  if (bedHere.restDepthM > 1.0e-4) {
    let flowBlend = clamp(simDt * u.collisionParams.w, 0.0, 1.0);
    velocityXZ = velocityXZ + (bedHere.flowVelocityXZ - velocityXZ) * flowBlend;
  }

  // SimStage[5]: Emitter.DistributeOverlapVolume = False in shallow-water body solver (@ 0x369a9e, 0x36a444)
  // and shallow-water substep solver (@ 0x5619fe, 0x567423); volume displacement is handled in SimStage[10] UpdateDepth.

  let waterHeightHereM = bedHere.bottomContourM + waterDepthM;

  // SimStage[6]: ExtrapolateVelocities (3x3 HalfWidth = 1 for collider cells IsCollider > 1 - 1e-5)
  if (collHere.isCollider > 1.0 - 1.0e-5) {
    var bestDistSq = 1.0e9;
    var bestVel = velocityXZ;
    for (var dy = -1; dy <= 1; dy = dy + 1) {
      for (var dx = -1; dx <= 1; dx = dx + 1) {
        if (dx == 0 && dy == 0) {
          continue;
        }
        let np = clamp(p + vec2<i32>(dx, dy), vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
        let nBed = swBedAtCell(np, dims);
        let nState = readShiftedPrevState(np, dims, nBed);
        let nHeight = nBed.bottomContourM + nState.r;
        let nVel = nState.ba;
        let distSq = f32(dx * dx + dy * dy);
        if (
          nState.r > 1.0e-7 &&
          nHeight > waterHeightHereM &&
          dot(nVel, nVel) > 1.0e-14 &&
          distSq < bestDistSq
        ) {
          bestDistSq = distSq;
          bestVel = nVel;
        }
      }
    }
    velocityXZ = bestVel;
  }

  // SimStage[7]: Semi-Lagrangian MAC staggered advection (AdvectWater)
  if (u.simFlags.y > 0.5 && collHere.isCollider < 1.0 - 1.0e-5) {
    let pF = vec2<f32>(p);
    let rightState = readShiftedPrevState(min(p + vec2<i32>(1, 0), dims - vec2<i32>(1, 1)), dims, bedHere);
    let upState = readShiftedPrevState(min(p + vec2<i32>(0, 1), dims - vec2<i32>(1, 1)), dims, bedHere);
    let downState = readShiftedPrevState(max(p - vec2<i32>(0, 1), vec2<i32>(0, 0)), dims, bedHere);
    let leftState = readShiftedPrevState(max(p - vec2<i32>(1, 0), vec2<i32>(0, 0)), dims, bedHere);

    // Cell-centered velocity backtrace for scalar WaterHeight/WaterDepth
    let centerVel = vec2<f32>(
      0.5 * (velocityXZ.x + rightState.b),
      0.5 * (velocityXZ.y + upState.a),
    );
    let backtraceCenter = pF - centerVel * dtOverDx;
    let advectedCenter = sampleStateBicubicCellSpace(backtraceCenter, dims);
    let backtraceBed = sampleFluidBedInfo(
      swCellWorldXZ(clamp(backtraceCenter, vec2<f32>(0.0), vec2<f32>(dims) - vec2<f32>(1.0)), vec2<f32>(dims), u.grid),
      u.simFlags.z > 0.5,
      u.simFlags.w,
      u.zoneBounds,
      u.zoneAxes,
      u.zoneHeights,
    );
    let advectedEta = min(backtraceBed.bottomContourM, 0.0) + max(advectedCenter.r, 0.0);
    waterDepthM = select(
      0.0,
      clamp(max(0.0, advectedEta - min(bedHere.bottomContourM, 0.0)), 0.0, maxDepth),
      bedHere.bottomContourM <= advectedEta,
    );

    // Staggered -X face velocity backtrace
    let vzAtXFace = 0.25 * (velocityXZ.y + upState.a + leftState.a +
      readShiftedPrevState(clamp(p + vec2<i32>(-1, 1), vec2<i32>(0, 0), dims - vec2<i32>(1, 1)), dims, bedHere).a);
    let backtraceXFace = pF - vec2<f32>(velocityXZ.x, vzAtXFace) * dtOverDx;
    let advectedVx = sampleStateBicubicCellSpace(backtraceXFace, dims).b;

    // Staggered -Z face velocity backtrace
    let vxAtZFace = 0.25 * (velocityXZ.x + rightState.b + downState.b +
      readShiftedPrevState(clamp(p + vec2<i32>(1, -1), vec2<i32>(0, 0), dims - vec2<i32>(1, 1)), dims, bedHere).b);
    let backtraceZFace = pF - vec2<f32>(vxAtZFace, velocityXZ.y) * dtOverDx;
    let advectedVz = sampleStateBicubicCellSpace(backtraceZFace, dims).a;

    velocityXZ = vec2<f32>(advectedVx, advectedVz);
  }

  // SimStage[7]: 5-tap FoamSpread ((F0 + FL + FR + FD + FU) / 5 + max(0, (-WaterHeight_m - 0.01) * 100) * 0.05) * 0.75
  let fL = readShiftedPrevState(max(p - vec2<i32>(1, 0), vec2<i32>(0, 0)), dims, bedHere).g;
  let fR = readShiftedPrevState(min(p + vec2<i32>(1, 0), dims - vec2<i32>(1, 1)), dims, bedHere).g;
  let fD = readShiftedPrevState(max(p - vec2<i32>(0, 1), vec2<i32>(0, 0)), dims, bedHere).g;
  let fU = readShiftedPrevState(min(p + vec2<i32>(0, 1), dims - vec2<i32>(1, 1)), dims, bedHere).g;
  let foamAvg5 = (foam + fL + fR + fD + fU) * 0.2;
  let currentEtaM = bedHere.bottomContourM + waterDepthM;
  let troughDepressionCm = max(0.0, (-currentEtaM - u.foamAndFade.z) * 100.0);
  foam = clamp(
    (foamAvg5 + troughDepressionCm * u.foamAndFade.x + collHere.foamImpulse) * u.foamAndFade.y,
    0.0,
    1.0,
  );

  velocityXZ = vec2<f32>(
    sanitizeFinite(velocityXZ.x, maxVelocity),
    sanitizeFinite(velocityXZ.y, maxVelocity),
  );
  return vec4<f32>(sanitizeFinite(waterDepthM, maxDepth), foam, velocityXZ.x, velocityXZ.y);
}

struct ExtrapolatedHeightDepth {
  heightM: f32,
  depthM: f32,
  bottomM: f32,
  restDepthM: f32,
  coll: SwCollisionCell,
};

// SimStage[8]: ExtrapolateHeight (5x5 HalfWidth = 2 for collider cells IsCollider > 1 - 1e-5)
fn evalExtrapolatedCell(pRaw: vec2<i32>, dims: vec2<i32>) -> ExtrapolatedHeightDepth {
  let p = clamp(pRaw, vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  let bed = swBedAtCell(p, dims);
  let coll = evaluateCellCollisions(p, dims, bed);
  let st = loadStateClamped(p, dims);

  var depthM = max(st.r, 0.0);
  var heightM = bed.bottomContourM + depthM;

  if (coll.isCollider > 1.0 - 1.0e-5) {
    var bestDistSq = 1.0e9;
    var found = false;
    var bestHeightM = heightM;
    for (var dy = -2; dy <= 2; dy = dy + 1) {
      for (var dx = -2; dx <= 2; dx = dx + 1) {
        if (dx == 0 && dy == 0) {
          continue;
        }
        let np = clamp(p + vec2<i32>(dx, dy), vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
        let nBed = swBedAtCell(np, dims);
        let nColl = evaluateCellCollisions(np, dims, nBed);
        let nDepth = max(loadStateClamped(np, dims).r, 0.0);
        let distSq = f32(dx * dx + dy * dy);
        if (nColl.isCollider < 1.0 - 1.0e-5 && nDepth > 1.0e-7 && distSq < bestDistSq) {
          bestDistSq = distSq;
          bestHeightM = nBed.bottomContourM + nDepth;
          found = true;
        }
      }
    }
    if (found) {
      heightM = bestHeightM;
      depthM = max(0.0, heightM - bed.bottomContourM);
    }
  }

  return ExtrapolatedHeightDepth(heightM, depthM, bed.bottomContourM, bed.restDepthM, coll);
}

// SimStage[9]: Staggered MAC UpdateVelocity + Manning Riverbed Friction + 0.999 VelocityDissipation
fn evalUpdatedMacVelocityAtCell(pRaw: vec2<i32>, dims: vec2<i32>) -> vec2<f32> {
  let p = clamp(pRaw, vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  let simDt = max(u.simCore.x, 1.0e-6);
  let dtOverDx = u.simCore.z;
  let gravity = u.simCore.w;
  let frictionCoeff = u.physicsParams.x;
  let dissipation = u.physicsParams.y;
  let maxVelocity = u.physicsParams.z;

  let here = evalExtrapolatedCell(p, dims);
  let left = evalExtrapolatedCell(p + vec2<i32>(-1, 0), dims);
  let down = evalExtrapolatedCell(p + vec2<i32>(0, -1), dims);
  let storedVel = loadStateClamped(p, dims).ba;

  // 1. Staggered -X face velocity
  var vx = storedVel.x;
  let dryWallX =
    p.x <= 0 ||
    (here.depthM <= 1.0e-8 && left.depthM <= 1.0e-8) ||
    (left.depthM <= 1.0e-8 && left.bottomM > here.heightM) ||
    (here.depthM <= 1.0e-8 && here.bottomM > left.heightM);
  if (dryWallX) {
    vx = 0.0;
  } else {
    vx = vx - (dtOverDx * gravity) * (here.heightM - left.heightM);
    let leftCollMask = max(here.coll.isCollider, left.coll.isCollider);
    let leftCollVelX = select(left.coll.collisionVelXZ.x, here.coll.collisionVelXZ.x, here.coll.isCollider >= left.coll.isCollider);
    vx = mix(vx, leftCollVelX, clamp(leftCollMask, 0.0, 1.0));
  }

  // 2. Staggered -Z face velocity
  var vz = storedVel.y;
  let dryWallZ =
    p.y <= 0 ||
    (here.depthM <= 1.0e-8 && down.depthM <= 1.0e-8) ||
    (down.depthM <= 1.0e-8 && down.bottomM > here.heightM) ||
    (here.depthM <= 1.0e-8 && here.bottomM > down.heightM);
  if (dryWallZ) {
    vz = 0.0;
  } else {
    vz = vz - (dtOverDx * gravity) * (here.heightM - down.heightM);
    let downCollMask = max(here.coll.isCollider, down.coll.isCollider);
    let downCollVelZ = select(down.coll.collisionVelXZ.y, here.coll.collisionVelXZ.y, here.coll.isCollider >= down.coll.isCollider);
    vz = mix(vz, downCollVelZ, clamp(downCollMask, 0.0, 1.0));
  }

  var vel = mix(vec2<f32>(vx, vz), here.coll.collisionVelXZ, clamp(here.coll.isCollider, 0.0, 1.0));

  // 3. Upwind Manning riverbed friction: FrictionForce = -v * 0.1 * |v| / max(1e-8, pow(AvgDepth_m, 4/3))
  if (frictionCoeff > 0.0) {
    let avgDepthXM = max(select(here.depthM, left.depthM, vel.x >= 0.0), 0.0);
    let avgDepthZM = max(select(here.depthM, down.depthM, vel.y >= 0.0), 0.0);
    let maxDecelX = abs(vel.x) / simDt;
    let maxDecelZ = abs(vel.y) / simDt;

    if (avgDepthXM > 1.0e-6 && abs(vel.x) > 1.0e-8) {
      let denomX = max(1.0e-8, pow(avgDepthXM, 1.33333334));
      let rawForceX = -vel.x * frictionCoeff * abs(vel.x) / denomX;
      let clampedForceX = clamp(rawForceX, -maxDecelX, maxDecelX);
      vel.x = vel.x + simDt * clampedForceX;
    }
    if (avgDepthZM > 1.0e-6 && abs(vel.y) > 1.0e-8) {
      let denomZ = max(1.0e-8, pow(avgDepthZM, 1.33333334));
      let rawForceZ = -vel.y * frictionCoeff * abs(vel.y) / denomZ;
      let clampedForceZ = clamp(rawForceZ, -maxDecelZ, maxDecelZ);
      vel.y = vel.y + simDt * clampedForceZ;
    }
  }

  // 4. Per-substep dissipation (1 - 0.001 = 0.999) and velocity clamp (MaxVelocity = 20.0 m/s)
  vel = vel * dissipation;
  return vec2<f32>(
    sanitizeFinite(vel.x, maxVelocity),
    sanitizeFinite(vel.y, maxVelocity),
  );
}

// Pass 1: SimStage[8..10] (ExtrapolateHeight + MAC UpdateVelocity + UpdateDepth)
fn fluid_momentum_depth_step(p: vec2<i32>, dims: vec2<i32>) -> vec4<f32> {
  let simDt = max(u.simCore.x, 1.0e-6);
  let dxM = max(u.simCore.y, 1.0e-5);
  let dtOverDx = u.simCore.z;
  let gravity = max(u.simCore.w, 1.0e-4);
  let maxDepth = u.physicsParams.w;
  let maxVelocity = u.physicsParams.z;

  let here = evalExtrapolatedCell(p, dims);
  let left = evalExtrapolatedCell(p + vec2<i32>(-1, 0), dims);
  let right = evalExtrapolatedCell(p + vec2<i32>(1, 0), dims);
  let down = evalExtrapolatedCell(p + vec2<i32>(0, -1), dims);
  let up = evalExtrapolatedCell(p + vec2<i32>(0, 1), dims);

  var velHere = evalUpdatedMacVelocityAtCell(p, dims);
  let vxRight = select(0.0, evalUpdatedMacVelocityAtCell(p + vec2<i32>(1, 0), dims).x, p.x + 1 < dims.x);
  let vzUp = select(0.0, evalUpdatedMacVelocityAtCell(p + vec2<i32>(0, 1), dims).y, p.y + 1 < dims.y);

  // SecondsUntilDestroyed fade (StartFade = 1.0 s)
  let fadeMult = smoothstep(0.0, 1.0, u.foamAndFade.w);
  let fadedEtaM = here.heightM * fadeMult;
  var depthM = max(0.0, fadedEtaM - here.bottomM);

  // Conservative symmetric face DepthLimiter (IntegrationDepthMax = 2.0 m/s -> MinIntegrationDepth = 2.0 * dx / (g * SimDt))
  let minIntegrationDepthM = (u.depthParams.x * dxM) / (gravity * simDt);
  let hLeft = clamp(0.5 * (left.depthM + depthM), 0.0, minIntegrationDepthM);
  let hRight = clamp(0.5 * (right.depthM + depthM), 0.0, minIntegrationDepthM);
  let hDown = clamp(0.5 * (down.depthM + depthM), 0.0, minIntegrationDepthM);
  let hUp = clamp(0.5 * (up.depthM + depthM), 0.0, minIntegrationDepthM);
  let fluxDiv = (hRight * vxRight - hLeft * velHere.x) + (hUp * vzUp - hDown * velHere.y);
  depthM = max(0.0, depthM - dtOverDx * fluxDiv);

  // Thin-film shallow dissipation (FadeOutShallowStart = 0.1 * dx, FadeOutShallowSpeed = 0.05 m/s)
  let thinFilmMask = 1.0 - smoothstep(0.0, u.depthParams.y * dxM, depthM);
  depthM = max(0.0, depthM - simDt * u.depthParams.z * thinFilmMask);

  // Collider volume displacement (WaterDepthInsideCollider = -BottomContour - OverlapVolume)
  let depthInsideColliderM = max(0.0, -here.bottomM - here.coll.overlapVolumeM);
  depthM = clamp(
    mix(depthM, depthInsideColliderM, clamp(here.coll.isCollider, 0.0, 1.0)),
    0.0,
    maxDepth,
  );

  //  shallow-water body solver:2597-2603 radial boundary wave absorption (UnitSpaceFalloffStart = 0.499)
  let unitUv = (vec2<f32>(p) + vec2<f32>(0.5, 0.5)) / vec2<f32>(dims);
  let radialDist = 2.0 * length(unitUv - vec2<f32>(0.5, 0.5));
  let boundaryFalloff = smoothstep(u.depthParams.w, 1.0, radialDist);
  let restDepthM = here.restDepthM;
  depthM = clamp(mix(depthM, restDepthM, boundaryFalloff), 0.0, maxDepth);

  // Optional AShallowWaterRiver source & sink endpoint boxes
  let sourceCount = min(u32(max(u.counts.z, 0.0) + 0.5), SW_MAX_SOURCES);
  if (sourceCount > 0u) {
    let worldXZ = swCellWorldXZ(vec2<f32>(p), vec2<f32>(dims), u.grid);
    for (var i = 0u; i < sourceCount; i = i + 1u) {
      let sBox = u.sources[i * 3u];
      let sKind = u.sources[i * 3u + 1u];
      let sPush = u.sources[i * 3u + 2u];
      let d = worldXZ - sBox.xy;
      let localXZ = vec2<f32>(
        sKind.x * d.x + sKind.y * d.y,
        -sKind.y * d.x + sKind.x * d.y,
      );
      if (abs(localXZ.x) <= sBox.z && abs(localXZ.y) <= sBox.w) {
        if (sKind.z < 0.5) {
          depthM = max(depthM, restDepthM + sKind.w);
        } else {
          depthM = depthM * clamp(sKind.w, 0.0, 1.0);
        }
        if (sPush.z > 1.5) {
          velHere = clamp(sPush.xy, vec2<f32>(-maxVelocity), vec2<f32>(maxVelocity));
        } else if (sPush.z > 0.5) {
          velHere = clamp(velHere + sPush.xy, vec2<f32>(-maxVelocity), vec2<f32>(maxVelocity));
        }
      }
    }
  }

  let foam = clamp(loadStateClamped(p, dims).g * fadeMult, 0.0, 1.0);
  return vec4<f32>(
    sanitizeFinite(depthM, maxDepth),
    foam,
    sanitizeFinite(velHere.x, maxVelocity),
    sanitizeFinite(velHere.y, maxVelocity),
  );
}

fn fluid_shallow_step(p: vec2<i32>, dims: vec2<i32>) -> vec4<f32> {
  if (u.simFlags.x < 0.5) {
    return fluid_presim_advect_step(p, dims);
  }
  return fluid_momentum_depth_step(p, dims);
}
