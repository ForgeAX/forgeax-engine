// UE VolumetricCloud.usf:RayIntersectSphereSolution. Keep both roots, even for
// tangent rays. An inverted interval denotes a miss.
fn cloud_roots(a: f32, b: f32, c: f32) -> vec2f {
  let d = b * b - 4.0 * a * c;
  if d < 0.0 { return vec2f(1.0, -1.0); }
  return (-b + vec2f(-1.0, 1.0) * sqrt(d)) / (2.0 * a);
}

fn cloud_sphere_interval(radial: f32, projection: f32, radius: f32) -> vec2f {
  let roots = cloud_roots(1.0, 2.0 * projection, radial * radial - radius * radius);
  return select(roots, vec2f(-1.0), roots.x > roots.y);
}

// The optical march uses meters. Solve the planetary intersections in kilometers,
// as in MainCommon, then convert only the segment. zw retain the far roots for
// camera-limited tracing that leaves and re-enters the layer.
fn cloud_shell(origin: vec3f, direction: vec3f) -> vec4f {
  let p = origin * 0.001 - cloud.planet.xyz * 0.001;
  let inner = cloud.planet.w * 0.001 + cloud.layer.x * 0.001;
  let outer = inner + cloud.layer.y * 0.001;
  let radial2 = dot(p, p);
  let a = dot(direction, direction);
  let b = 2.0 * dot(direction, p);
  let top = cloud_roots(a, b, radial2 - outer * outer);
  if top.x > top.y { return vec4f(0.0); }
  let bottom = cloud_roots(a, b, radial2 - inner * inner);
  var segment = top;
  if bottom.x <= bottom.y {
    let hit_top = select(top.y, top.x, top.x > 0.0);
    let hit_bottom = select(bottom.y, bottom.x, bottom.x > 0.0);
    let edge = select(hit_top, max(0.0, top.x), bottom.x > 0.0);
    segment = vec2f(min(edge, hit_bottom), max(edge, hit_bottom));
  }
  return vec4f(max(segment, vec2f(0.0)), top.y, select(-1.0, bottom.y, bottom.x > 0.0 && bottom.x <= bottom.y)) * 1000.0;
}

fn cloud_clip_shell(shell: vec4f, scene_m: f32) -> vec2f {
  var entry = shell.x;
  var exit_m = shell.y;
  if cloud.view.x != 2.0 {
    exit_m = min(exit_m, scene_m);
  }
  if cloud.clip.y == 0.0 {
    exit_m = entry + min(cloud.layer.w, exit_m - entry);
  } else {
    entry = min(entry, cloud.layer.w);
    if shell.w > 0.0 && shell.w <= cloud.layer.w {
      exit_m = min(shell.z, scene_m);
    }
    exit_m = min(exit_m, cloud.layer.w);
  }
  entry = max(entry, cloud.clip.x);
  return vec2f(entry, max(entry, exit_m));
}

// VolumetricCloudMaterialPixelCommon.ush:UpdateMaterialCloudParam. The material
// interface receives meters, including distance along the secondary ray.
fn cloud_volume_context(position: vec3f, direction: vec3f, shadow_distance: f32) -> VolumeContext {
  let relative = position - cloud.camera.xyz;
  let radial = length(position * 100.0 - cloud.planet.xyz * 100.0);
  let planet_cm = cloud.planet.w * 100.0;
  let bottom_cm = (cloud.planet.w * 0.001 + cloud.layer.x * 0.001) * 100000.0;
  let height = radial - bottom_cm;
  var camera_vector = -direction;
  if cloud.view.z > 0.0 {
    camera_vector = direction;
  } else if shadow_distance > 0.0 {
    camera_vector = normalize(-relative);
  }
  return VolumeContext(position, relative, camera_vector, vec3f(0.0), vec3f(0.0),
    (radial - planet_cm) * 0.01, height * 0.01, saturate(height / (cloud.layer.y * 100.0)),
    shadow_distance, select(0.0, cloud.shadow.z * 0.5 * 1.73, shadow_distance == 0.0), cloud.camera.w);
}
