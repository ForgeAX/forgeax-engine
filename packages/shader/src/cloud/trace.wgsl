// VolumetricCloud.usf:MainCommon. Both fragment and compute calls use this march.
// color and closest are pre-exposed RGB with mean transmittance in alpha.
// depth stores representative cloud distance, scene distance and optional min/max (km).
struct CloudTrace {
  color: vec4f,
  depth: vec4f,
  closest: vec4f,
};
struct CloudIntegral {
  radiance: vec3f,
  transmission: vec3f,
  depth_sum: f32,
  weight_sum: f32,
};

fn cloud_front_depth(acc: CloudIntegral, fallback: f32) -> f32 {
  return select(fallback, acc.depth_sum / max(1.0e-10, acc.weight_sum), acc.weight_sum != 0.0);
}

fn cloud_finish(acc: CloudIntegral, direction: vec3f, depth: f32) -> vec4f {
  let mean = dot(acc.transmission, vec3f(1.0 / 3.0));
  var value = vec4f(acc.radiance, mean);
  if cloud.transport.w > 0.0 { value = vec4f(0.0, 0.0, 0.0, mean); }
  if !CLOUD_DEFER_AP && (acc.weight_sum > 0.0 || cloud.transport.z > 0.0) {
    let relative = direction * depth;
    if cloud.transport.x > 0.0 { value = cloud_aerial_transport(relative, value); }
    if cloud.transport.y == 0.0 { value = cloud_fog_transport(relative, value); }
  }
  return vec4f(value.rgb * cloud.exposure.x, select(mean, 0.0, mean < cloud.clip.w));
}

fn cloud_march(ray: CloudRay, offset_x: CloudRay, offset_y: CloudRay, depth_km: vec2f,
    jitter: f32, skip_m: f32) -> CloudTrace {
  var output = CloudTrace(CLOUD_CLEAR, vec4f(CLOUD_MAX_KM), CLOUD_CLEAR);
  let shell = cloud_shell(ray.origin, ray.direction);
  if shell.y <= shell.x || shell.x > cloud.layer.z { return output; }
  if cloud.view.z > 0.0 && length(ray.origin - cloud.planet.xyz) < cloud.planet.w + cloud.layer.x + cloud.layer.y {
    return output;
  }
  output.depth = vec4f(depth_km.yy, depth_km);
  let far_m = depth_km.y * 1000.0;
  if cloud.view.x != 2.0 && far_m < shell.x { return output; }
  let segment = cloud_clip_shell(shell, far_m);
  let length_m = segment.y - segment.x;
  if length_m <= 0.0 { return output; }

  // The clamp shortens work at the tail; it does not redistribute the steps.
  let evaluated = u32(max(cloud.sampling.x, cloud.sampling.y * saturate(length_m * cloud.sampling.w)));
  if evaluated == 0u { return output; }
  let step_m = length_m / f32(evaluated);
  let count = min(evaluated, u32(cloud.sampling.z));
  var t = segment.x + jitter * step_m;
  var i = 0u;
  if t < skip_m {
    i = u32(skip_m / step_m);
    t += f32(i) * step_m;
  }

  let nearest_m = depth_km.x * 1000.0;
  var far = CloudIntegral(vec3f(0.0), vec3f(1.0), 0.0, 0.0);
  var near = far;
  var view_ctx = cloud_volume_context(ray.origin, ray.direction, 0.0);
  let factors = volumeScattering(view_ctx);
  var phase = vec3f(0.0);
  if !VOLUME_PER_SAMPLE_PHASE { phase = volumePhase(view_ctx); }
  let n_suns = cloud_light_count();
  var sky = vec3f(0.0);
  if cloud.light.y > 0.0 { sky = cloud_distant_sky(); }
  while i < count {
    let position = ray.origin + ray.direction * t;
    var ctx = cloud_volume_context(position, ray.direction, 0.0);
    ctx.sampleDxMeters = (offset_x.origin - ray.origin) + (offset_x.direction - ray.direction) * t;
    ctx.sampleDyMeters = (offset_y.origin - ray.origin) + (offset_y.direction - ray.direction) * t;
    let density = volumeConservativeDensity(ctx);
    if VOLUME_CONSERVATIVE && density.x <= 0.0 {
      i += u32(cloud.shadow.y);
      t += cloud.shadow.y * step_m;
      continue;
    }
    i += 1u;
    if ctx.heightFraction <= 0.0 || ctx.heightFraction >= 1.0 {
      t += step_m;
      continue;
    }

    let medium = volumeSample(ctx, density);
    let extinction = cloud_material_channels(medium.extinctionPerMeter);
    let scattering = cloud_material_channels(medium.albedo) * extinction;
    let emission = cloud_material_channels(medium.emissivePerMeter);
    if VOLUME_PER_SAMPLE_PHASE { phase = volumePhase(ctx); }
    let ao = select(saturate(cloud.ground.w + ctx.heightFraction), medium.materialAO, VOLUME_OVERRIDE_AO);
    var ambient = sky * ao;
    var sun0 = CloudSun();
    var sun1 = CloudSun();
    var local: CloudLocalRadiance;
    if any(scattering > vec3f(0.0)) {
      if cloud.light.z > 0.0 { local = cloud_local_lighting(ctx, ray.direction, factors); }
      if VOLUME_GROUND && n_suns > 0u && any(far.transmission > vec3f(0.01)) {
        ambient += cloud_ground(ctx, n_suns);
      }
      if cloud.light.x > 0.0 {
        if n_suns > 0u { sun0 = cloud_sun(0u, ctx, ray.direction, phase); }
        if n_suns > 1u { sun1 = cloud_sun(1u, ctx, ray.direction, phase); }
      }
    }

    // The depth witness is weighted by the least transmitting channel *before* this step.
    if any(extinction > vec3f(0.0)) {
      let weight = min(far.transmission.x, min(far.transmission.y, far.transmission.z));
      far.depth_sum += weight * t;
      far.weight_sum += weight;
      if CLOUD_MIN_MAX && t <= nearest_m {
        near.depth_sum += weight * t;
        near.weight_sum += weight;
      }
    }

    // Higher-order terms share the view transmittance. Only order zero advances it.
    for (var order = i32(VOLUME_OCTAVES); order >= 0; order -= 1) {
      let scale = cloud_octave(factors, u32(order));
      var incident = cloud_direct(sun0, scale);
      if n_suns > 1u { incident += cloud_direct(sun1, scale); }
      if order == 0 { incident += ambient; }
      incident += local[u32(order)];
      let source = incident * (scattering * scale.x) + emission;
      let safe = max(vec3f(1.0e-6), extinction * scale.y);
      let segment_t = exp(-safe * step_m);
      let integral = (source - source * segment_t) / safe;
      let contribution = far.transmission * integral;
      far.radiance += contribution;
      if CLOUD_MIN_MAX && t <= nearest_m { near.radiance += contribution; }
      if order == 0 {
        far.transmission *= segment_t;
        if CLOUD_MIN_MAX && t < nearest_m { near.transmission *= segment_t; }
      }
    }
    if all(far.transmission < vec3f(cloud.clip.w)) { break; }
    t += step_m;
  }

  let depth_m = cloud_front_depth(far, segment.y);
  output.color = cloud_finish(far, ray.direction, depth_m);
  output.depth.x = select(depth_m, segment.y, output.color.a > 0.99) * 0.001;
  if CLOUD_MIN_MAX {
    output.closest = cloud_finish(near, ray.direction, cloud_front_depth(near, segment.y));
  }
  return output;
}
