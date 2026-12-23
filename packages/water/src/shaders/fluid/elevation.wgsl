// SimStage[11]: ExtrapolateRenderHeight (shallow-water body solver:2658-2769; HalfWidth = 2, SmoothingHeightCutoff = 0.50 m, BorderWidth = 2).
__FX_RTPL_0__

struct FluidCellRenderSample {
  etaM: f32,
  depthM: f32,
  foam: f32,
  isCollider: f32,
  restDepthM: f32,
};

struct FluidElevationEval {
  etaM: f32,
  isActive: bool,
};

fn fieldQuatInverseRotateVec3(qRaw: vec4<f32>, v: vec3<f32>) -> vec3<f32> {
  let qLenSq = dot(qRaw, qRaw);
  let q = select(vec4<f32>(0.0, 0.0, 0.0, 1.0), qRaw * inverseSqrt(qLenSq), qLenSq > 1.0e-12);
  let uVec = -q.xyz;
  let s = q.w;
  return 2.0 * dot(uVec, v) * uVec + (s * s - dot(uVec, uVec)) * v + 2.0 * s * cross(uVec, v);
}

fn evalFieldColliderSignedDistanceM(
  worldPointM: vec3<f32>,
  centerM: vec3<f32>,
  shapeKind: u32,
  extentsM: vec3<f32>,
  quat: vec4<f32>,
) -> f32 {
  let localP = fieldQuatInverseRotateVec3(quat, worldPointM - centerM);
  if (shapeKind == 0u) {
    return length(localP) - max(extentsM.x, 1.0e-4);
  }
  if (shapeKind == 1u) {
    let radius = max(extentsM.x, 1.0e-4);
    let segHalf = max(extentsM.y, 0.0);
    let clampedY = clamp(localP.y, -segHalf, segHalf);
    return length(localP - vec3<f32>(0.0, clampedY, 0.0)) - radius;
  }
  let q = abs(localP) - max(extentsM, vec3<f32>(1.0e-4));
  return length(max(q, vec3<f32>(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0);
}

fn evaluateFieldCellIsCollider(
  p: vec2<i32>,
  dims: vec2<i32>,
  worldXZ: vec2<f32>,
  bed: FluidBedSample,
) -> f32 {
  let borderW = i32(max(u.counts.w, 1.0));
  if (p.x < borderW || p.y < borderW || p.x >= dims.x - borderW || p.y >= dims.y - borderW) {
    return 1.0;
  }

  var isCollider = 0.0;
  let dxM = max(min(u.params.y, u.params.z), 1.0e-5);
  let samplePointM = vec3<f32>(worldXZ.x, bed.waterSurfaceYM, worldXZ.y);
  let softFalloffM = max(u.collisionParams.x, 1.0e-4);
  let minRelSpeedMps = u.collisionParams.y;
  let collisionOffsetM = -dxM;

  let colliderCount = min(u32(max(u.counts.x, 0.0) + 0.5), SW_FIELD_MAX_COLLIDERS);
  for (var idx = 0u; idx < colliderCount; idx = idx + 1u) {
    let c0 = u.colliders[idx * 4u];
    let c1 = u.colliders[idx * 4u + 1u];
    let c2 = u.colliders[idx * 4u + 2u];
    let c3 = u.colliders[idx * 4u + 3u];
    if (c1.w <= 0.0) {
      continue;
    }
    let shapeKind = u32(max(c0.w, 0.0) + 0.5);
    let rawDistM = evalFieldColliderSignedDistanceM(samplePointM, c0.xyz, shapeKind, c1.xyz, c2);
    let shiftedDistM = rawDistM + collisionOffsetM;
    if (shiftedDistM < 0.0) {
      let relSpeed = length(c3.xz - bed.flowVelocityXZ);
      let areaFraction = clamp(1.0 - smoothstep(-softFalloffM, 0.0, shiftedDistM), 0.0, 1.0) *
        clamp(c1.w, 0.0, 1.0);
      if (areaFraction > 1.0e-6 && relSpeed > minRelSpeedMps) {
        isCollider = max(isCollider, areaFraction);
      }
    }
  }

  let impactCount = min(u32(max(u.counts.y, 0.0) + 0.5), SW_FIELD_MAX_IMPACTS);
  let halfDxM = 0.5 * dxM;
  let impactFalloffRatio = clamp(u.collisionParams.z, 0.05, 0.99);
  for (var idx = 0u; idx < impactCount; idx = idx + 1u) {
    let imp0 = u.impacts[idx * 2u];
    let radiusM = imp0.w;
    if (radiusM <= 1.0e-5) {
      continue;
    }
    var spherePosM = imp0.xyz;
    if (spherePosM.y < samplePointM.y) {
      spherePosM.y = samplePointM.y + (samplePointM.y - spherePosM.y);
    }
    let dist3D = length(spherePosM - samplePointM);
    let outerR = radiusM + halfDxM;
    let innerR = radiusM * impactFalloffRatio;
    if (dist3D < outerR && bed.restDepthM > 1.0e-6) {
      let cellOverlap = smoothstep(outerR, min(innerR, outerR - 1.0e-4), dist3D);
      if (cellOverlap > 1.0e-5) {
        isCollider = max(isCollider, cellOverlap);
      }
    }
  }

  return isCollider;
}

fn fluid_raw_cell_sample(pRaw: vec2<i32>, dims: vec2<i32>) -> FluidCellRenderSample {
  let p = clamp(pRaw, vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  let worldXZ = u.grid.xy + ((vec2<f32>(p) + vec2<f32>(0.5, 0.5)) / vec2<f32>(dims) - vec2<f32>(0.5, 0.5)) * u.grid.zw;
  let bed = sampleFluidBedInfo(
    worldXZ,
    u.params.w > 0.5,
    u.postSim.x,
    u.zoneBounds,
    u.zoneAxes,
    u.zoneHeights,
  );
  if (u.params.x < 0.5) {
    return FluidCellRenderSample(0.0, bed.restDepthM, 0.0, 0.0, bed.restDepthM);
  }
  let isCollider = evaluateFieldCellIsCollider(p, dims, worldXZ, bed);
  let st = textureLoad(t_state, p, 0);
  let depthM = max(st.r, 0.0);
  // Exposed dry shore/reefs above water surface (bottomContourM > 0) have restDepthM = 0 and must
  // never lift surface WPO displacement etaM up to dry terrain elevation.
  let wetBottomM = min(bed.bottomContourM, 0.0);
  let etaM = select(0.0, wetBottomM + depthM, depthM > 1.0e-6);
  return FluidCellRenderSample(etaM, depthM, clamp(st.g, 0.0, 1.0), isCollider, bed.restDepthM);
}

fn fluid_elevation_eval(pRaw: vec2<i32>, dims: vec2<i32>) -> FluidElevationEval {
  let p = clamp(pRaw, vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  if (u.params.x < 0.5) {
    return FluidElevationEval(0.0, false);
  }
  let borderW = i32(max(u.counts.w, 1.0));
  if (p.x < borderW || p.y < borderW || p.x >= dims.x - borderW || p.y >= dims.y - borderW) {
    return FluidElevationEval(0.0, false);
  }

  let center = fluid_raw_cell_sample(p, dims);
  let cutoffM = max(u.postSim.y, 1.0e-3);
  let isColliderCell = center.isCollider > 1.0 - 1.0e-5;
  //  shallow-water body solver:2661: IsExtrapCell = !IsBorder && (IsCollider > 1 - 1e-5 || WaterDepth < 1e-5)
  let isExtrapCell = isColliderCell || (center.depthM <= 1.0e-5);

  var weightedEtaSum = 0.0;
  var weightSum = 0.0;
  for (var dy = -2; dy <= 2; dy = dy + 1) {
    for (var dx = -2; dx <= 2; dx = dx + 1) {
      if (isExtrapCell && dx == 0 && dy == 0) {
        continue;
      }
      let np = clamp(p + vec2<i32>(dx, dy), vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
      let ns = fluid_raw_cell_sample(np, dims);
      //  shallow-water body solver:2706: only consider non-collision and wet cells
      if (ns.isCollider < 1.0 - 1.0e-5 && ns.depthM > 1.0e-5) {
        let dh = abs(ns.etaM - center.etaM);
        if (isExtrapCell || dh <= cutoffM) {
          let w = 1.0 / (1.0 + f32(dx * dx + dy * dy));
          weightedEtaSum = weightedEtaSum + ns.etaM * w;
          weightSum = weightSum + w;
        }
      }
    }
  }

  if (weightSum <= 1.0e-6) {
    if (isColliderCell) {
      return FluidElevationEval(0.0, center.restDepthM > 1.0e-5 || center.depthM > 1.0e-6);
    }
    if (!isExtrapCell) {
      return FluidElevationEval(center.etaM, true);
    }
    return FluidElevationEval(0.0, false);
  }
  let smoothedEta = weightedEtaSum / weightSum;
  let outEta = select(mix(center.etaM, smoothedEta, 0.25), smoothedEta, isExtrapCell);
  return FluidElevationEval(outEta, true);
}

fn fluid_elevation(pRaw: vec2<i32>, dims: vec2<i32>) -> f32 {
  return fluid_elevation_eval(pRaw, dims).etaM;
}
