
struct GpuParticle {
  pos_age: vec4<f32>,
  vel_life: vec4<f32>,
  color: vec4<f32>,
  size_flags: vec4<f32>,
};

struct VfxSimUniforms {
  // x: dt, y: drag, z: maxParticles, w: 0
  sim: vec4<f32>,
  // xyz: gravity, w: 0
  gravity: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_sim: VfxSimUniforms;
@group(0) @binding(1) var<storage, read_write> particles: array<GpuParticle>;

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let max_count = u32(u_sim.sim.z + 0.5);
  if (idx >= max_count) {
    return;
  }
  var p = particles[idx];
  let life = p.vel_life.w;
  if (life <= 0.0) {
    return;
  }
  let dt = max(u_sim.sim.x, 0.0);
  let age = p.pos_age.w + dt;
  if (age >= life) {
    p.pos_age.w = life;
    p.vel_life.w = 0.0;
    p.size_flags.x = 0.0;
    particles[idx] = p;
    return;
  }
  let drag_factor = exp(-max(u_sim.sim.y, 0.0) * dt);
  let next_vel = (p.vel_life.xyz + u_sim.gravity.xyz * dt) * drag_factor;
  let next_pos = p.pos_age.xyz + next_vel * dt;
  p.pos_age = vec4<f32>(next_pos, age);
  p.vel_life = vec4<f32>(next_vel, life);
  particles[idx] = p;
}
