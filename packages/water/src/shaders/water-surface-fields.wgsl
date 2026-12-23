// SPDX-License-Identifier: Apache-2.0
#define_import_path forgeax::water_surface_fields
#import forgeax::water_volume_noise::{volumeNoiseLayer}

fn waterField(point: vec2<f32>, slice: f32, seed: u32, octaves: u32, start: u32) -> f32 {
  let uv = vec3<f32>(fract(point), slice);
  var sum = 0.0;
  var weight = 0.0;
  var amplitude = 1.0;
  for (var octave = 0u; octave < octaves; octave += 1u) {
    sum += amplitude * volumeNoiseLayer(uv, start << octave, seed + octave * 1013u);
    weight += amplitude;
    amplitude *= 0.5;
  }
  return sum / weight;
}
