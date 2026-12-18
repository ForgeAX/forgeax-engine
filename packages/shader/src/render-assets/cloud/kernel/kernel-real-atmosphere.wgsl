
struct AtmosphereMedium {
  originRadius: vec4f,
  geometry: vec4f,
};

fn atmosphere_position(medium: AtmosphereMedium, worldPosition: vec3f) -> vec3f {
  return worldPosition * 0.001 - medium.originRadius.xyz + vec3f(0.0, medium.originRadius.w, 0.0);
}

fn cloud_atmo_sphere(p: vec3f, direction: vec3f, radius: f32) -> vec2f {
  let b = dot(p, direction);
  let lengthP = length(p);
  let c = (lengthP - radius) * (lengthP + radius);
  let discriminant = b * b - c;
  if discriminant < 0.0 { return vec2f(-1.0); }
  let root = sqrt(discriminant);
  return vec2f(-b - root, -b + root);
}

fn cloud_atmo_planet_visibility(medium: AtmosphereMedium, p: vec3f, sun: vec3f) -> f32 {
  let radius = length(p);
  if radius <= medium.originRadius.w {
    return select(0.0, 1.0, radius == medium.originRadius.w && dot(p, sun) >= 0.0);
  }
  let ground = cloud_atmo_sphere(p, sun, medium.originRadius.w);
  return select(1.0, 0.0, ground.x > 0.0 || ground.y > 0.0);
}

fn atmosphere_solar_transmittance(
  medium: AtmosphereMedium,
  p: vec3f,
  directionToLight: vec3f,
  transmittance: texture_2d<f32>,
  filtering: sampler,
) -> vec3f {
  let bottom = medium.originRadius.w;
  if bottom <= 0.0 || medium.geometry.x <= 0.0 { return vec3f(1.0); }
  if cloud_atmo_planet_visibility(medium, p, directionToLight) < 0.5 { return vec3f(0.0); }
  var position = p;
  let top = bottom + medium.geometry.x;
  if length(position) > top {
    let interval = cloud_atmo_sphere(position, directionToLight, top);
    if interval.x < 0.0 { return vec3f(1.0); }
    position += directionToLight * interval.x;
  }
  let radius = clamp(length(position), bottom, top);
  let mu = dot(position, directionToLight) / max(length(position), 0.0001);
  let H = sqrt((top - bottom) * (top + bottom));
  let rho = sqrt(max((radius - bottom) * (radius + bottom), 0.0));
  let dist = max(-radius * mu + sqrt(max(radius * radius * mu * mu + (top - radius) * (top + radius), 0.0)), 0.0);
  let minimum = top - radius;
  let maximum = rho + H;
  let uv = vec2f((dist - minimum) / max(maximum - minimum, 0.00001), rho / max(H, 0.00001));
  let dims = vec2f(textureDimensions(transmittance, 0));
  let subUv = (vec2f(0.5) + clamp(uv, vec2f(0.0), vec2f(1.0)) * (dims - vec2f(1.0))) / dims;
  return textureSampleLevel(transmittance, filtering, subUv, 0.0).rgb;
}
