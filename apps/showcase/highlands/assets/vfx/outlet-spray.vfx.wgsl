#import forgeax_vfx::prelude::{
  VfxParticle,
  VfxSpawnContext,
  VfxUpdateContext,
  vfx_forever,
  vfx_loop_phase,
  vfx_random_words,
}

// Spray over the outlet's landing: three kinds of puff share one emitter.
//  - drift (most): mist rolling up and downstream from the boil, growing and fading;
//  - veil: fine spray torn off the falling jet along its arc;
//  - burst: dense white spray thrown up round the point of impact.
// Every puff loops through its life with a new random place each loop, as a function of
// the effect clock, so the plume does not depend on frame rate.

const TAU = 6.283185307179586;

fn rnd(seed: u32, id: u32, cycle: u32, key: u32) -> f32 {
  return vfx_random_words(seed, id, cycle, key);
}

fn place(seed: u32, id: u32, whole: u32, frac: f32, particle: ptr<function, VfxParticle>) {
  let landing = vfx_parameters().landing;
  let mouth = vfx_parameters().mouth;
  let kind = id % 10u;

  var life = mix(7.0, 14.0, rnd(seed, id, 0u, 1u));
  if (kind == 0u || kind == 1u) { life = mix(1.6, 3.0, rnd(seed, id, 0u, 1u)); }
  if (kind == 2u || kind == 3u) { life = mix(2.0, 4.0, rnd(seed, id, 0u, 1u)); }
  let rate = 1.0 / life;
  let offset = rnd(seed, id, 0u, 2u);
  let phase = vfx_loop_phase(whole, frac, rate, offset);
  let cycle = u32(floor(f32(whole) * rate + frac * rate + offset));
  let age = phase * life;
  let r1 = rnd(seed, id, cycle, 3u);
  let r2 = rnd(seed, id, cycle, 4u);
  let r3 = rnd(seed, id, cycle, 5u);
  let r4 = rnd(seed, id, cycle, 6u);

  var position = vec3<f32>(0.0);
  var size = 1.0;
  var alpha = 0.0;
  var tone = 0.9;
  if (kind == 0u || kind == 1u) {
    // Veil: torn off the jet somewhere on its arc, slowing and settling.
    let fall = sqrt(2.0 * mouth.w / 9.81);
    let t = fall * mix(0.15, 1.0, sqrt(r1));
    let on = vec3<f32>(mouth.x - landing.w * t, mouth.y - 4.905 * t * t, mouth.z);
    let out = vec3<f32>(r2 - 0.5, r3 * 0.4, r4 - 0.5) * vec3<f32>(3.0, 2.0, 4.0 + 6.0 * t / fall);
    position = on + out + vec3<f32>(-landing.w * 0.35, -1.2, 0.0) * age + vec3<f32>(0.0, 0.0, (r4 - 0.5) * 2.0) * age;
    size = mix(0.25, 0.9, r2) * (1.0 + age);
    alpha = 0.55 * (1.0 - phase) * smoothstep(0.0, 0.1, phase);
    tone = 1.0;
  } else if (kind == 2u || kind == 3u) {
    // Burst: thrown up and out round the impact, falling back.
    let ang = r1 * TAU;
    let speed = mix(2.0, 7.0, r2);
    let up = mix(3.0, 9.0, r3);
    let v = vec3<f32>(cos(ang) * speed - 1.5, up, sin(ang) * speed);
    position = landing.xyz + vec3<f32>(cos(ang), 0.0, sin(ang)) * 1.5 + v * age + vec3<f32>(0.0, -2.0 * age * age, 0.0);
    position.y = max(position.y, landing.y + 0.3);
    size = mix(0.7, 1.8, r4) * (1.0 + age * 1.2);
    alpha = 0.6 * (1.0 - phase) * smoothstep(0.0, 0.08, phase);
    tone = 1.0;
  } else {
    // Drift: mist leaving the boil, carried downstream and up the gorge, growing thin.
    let ang = r1 * TAU;
    let spread = sqrt(r2) * 6.0;
    let home = landing.xyz + vec3<f32>(cos(ang) * spread * 1.4 - 2.0, 0.4, sin(ang) * spread);
    let drift = vec3<f32>(-mix(0.8, 2.6, r3), mix(0.35, 1.3, r4), (r3 - 0.5) * 0.9);
    position = home + drift * age;
    size = mix(1.6, 3.4, r4) * (1.0 + phase * 2.2);
    alpha = 0.32 * smoothstep(0.0, 0.15, phase) * (1.0 - smoothstep(0.45, 1.0, phase));
    tone = mix(0.7, 0.9, r2);
  }

  (*particle).position = position;
  (*particle).velocity = vec3<f32>(0.0);
  (*particle).sprite_size = vec2<f32>(size);
  (*particle).sprite_rotation = r1 * TAU;
  // Lit by the dawn sky: pale blue-grey, a little brighter than the fog.
  (*particle).color = vec4<f32>(vec3<f32>(0.55, 0.6, 0.68) * tone, alpha);
}

fn vfx_spawn(ctx: VfxSpawnContext, particle: ptr<function, VfxParticle>) {
  (*particle).lifetime = vfx_forever();
  place(ctx.seed, ctx.particleId, ctx.time_whole, ctx.time_fract, particle);
}

fn vfx_update(ctx: VfxUpdateContext, particle: ptr<function, VfxParticle>) {
  place(ctx.seed, ctx.particleId, ctx.time_whole, ctx.time_fract, particle);
}
