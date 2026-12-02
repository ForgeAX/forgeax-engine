#import forgeax_vfx::prelude::{
  VfxParticle,
  VfxSpawnContext,
  VfxUpdateContext,
  vfx_forever,
  vfx_loop_phase,
  vfx_random_words,
}

// Dust and moisture in the pendant lamps' cones. A mote never dies: each one loops through
// a life of 18 to 40 seconds, and on every loop takes a new place in its cone. Its position
// is a function of the effect clock alone, so the field does not depend on frame rate.

const TAU = 6.283185307179586;
// The lamps' colour, lifted toward white: small bright things read whiter than their light.
const WARM = vec3<f32>(1.0, 0.74, 0.44);

fn rnd(seed: u32, id: u32, cycle: u32, key: u32) -> f32 {
  return vfx_random_words(seed, id, cycle, key);
}

fn place(seed: u32, id: u32, whole: u32, frac: f32, particle: ptr<function, VfxParticle>) {
  let line = vfx_parameters().lampLine;
  let cone = vfx_parameters().cone;
  let lamps = max(u32(cone.x), 1u);
  let lamp = id % lamps;
  let apex = vec3<f32>(line.x, line.y, line.z + line.w * f32(lamp));

  // One life: 18 to 40 seconds, each mote out of step with the others.
  let rate = 1.0 / mix(18.0, 40.0, rnd(seed, id, 0u, 1u));
  let offset = rnd(seed, id, 0u, 2u);
  let phase = vfx_loop_phase(whole, frac, rate, offset);
  let cycle = u32(floor(f32(whole) * rate + frac * rate + offset));
  let age = phase / rate;

  // Even along the cone's axis: the narrow top holds as many motes as the wide bottom,
  // so they crowd under the lamp and thin out below.
  let depth = mix(0.25, cone.y, rnd(seed, id, cycle, 3u));
  let radius = depth * cone.z * 1.08 * sqrt(rnd(seed, id, cycle, 4u));
  let around = rnd(seed, id, cycle, 5u) * TAU;
  let home = apex + vec3<f32>(cos(around) * radius, -depth, sin(around) * radius);

  // A slow drift, settling slightly, with a wander of a few centimetres on top.
  let heading = rnd(seed, id, cycle, 6u) * TAU;
  let speed = mix(0.008, 0.03, rnd(seed, id, cycle, 7u));
  let drift = vec3<f32>(cos(heading) * speed, mix(-0.018, 0.006, rnd(seed, id, cycle, 8u)), sin(heading) * speed);
  let a = vfx_loop_phase(whole, frac, mix(0.09, 0.2, rnd(seed, id, 0u, 9u)), rnd(seed, id, 0u, 10u)) * TAU;
  let b = vfx_loop_phase(whole, frac, mix(0.13, 0.27, rnd(seed, id, 0u, 11u)), rnd(seed, id, 0u, 12u)) * TAU;
  let wander = vec3<f32>(sin(a) + 0.5 * sin(b * 2.0), 0.6 * cos(b), cos(a) + 0.5 * cos(b * 2.0 + 1.3)) * 0.05;
  let position = home + drift * age + wander;

  // Lit by the lamp: brightest under the shade, soft at the cone's edge. The falloff is
  // gentler than inverse square so the lower cone still carries a few. A mote that drifts
  // out of the cone goes dark, as it would.
  let below = apex - position;
  let reach = max(length(below), 0.05);
  let cosine = below.y / reach;
  let half = atan(cone.z);
  let edge = smoothstep(cos(half * 1.02), cos(half * 0.45), cosine);
  let lit = edge * pow(1.0 / (0.5 + reach * reach), 0.6);

  // A tumbling fleck catches the light in glints.
  let turn = vfx_loop_phase(whole, frac, mix(0.25, 1.1, rnd(seed, id, 0u, 13u)), rnd(seed, id, 0u, 14u)) * TAU;
  let glint = 0.35 + 2.2 * pow(0.5 + 0.5 * sin(turn), 8.0);
  let fade = smoothstep(0.0, 0.12, phase) * (1.0 - smoothstep(0.85, 1.0, phase));

  // 5 mm to 18 mm across (the sprite size is a half extent), most of them small.
  let grain = rnd(seed, id, 0u, 15u);
  let size = mix(0.0018, 0.0065, grain * grain * grain);

  (*particle).position = position;
  (*particle).velocity = vec3<f32>(0.0);
  // Below full size: at the nearest lamp a centimetre mote reads as snow; much smaller and
  // the far cones lose them under the pixel.
  (*particle).sprite_size = vec2<f32>(size * 0.75);
  (*particle).sprite_rotation = 0.0;
  (*particle).color = vec4<f32>(WARM * (cone.w * 5.0 * lit * glint), fade);
}

fn vfx_spawn(ctx: VfxSpawnContext, particle: ptr<function, VfxParticle>) {
  (*particle).lifetime = vfx_forever();
  place(ctx.seed, ctx.particleId, ctx.time_whole, ctx.time_fract, particle);
}

fn vfx_update(ctx: VfxUpdateContext, particle: ptr<function, VfxParticle>) {
  place(ctx.seed, ctx.particleId, ctx.time_whole, ctx.time_fract, particle);
}
