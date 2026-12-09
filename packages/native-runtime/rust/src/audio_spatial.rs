//! Native real-time spatial audio mixer with Woodworth ITD + head-shadow ILD HRTF
//! for Android / Desktop XR hosts (`packages/audio` `AudioBackend` protocol counterpart).
//!
//! Real-time thread invariant:
//! - `SpatialAudioMixer::render_interleaved_stereo()` performs **zero heap allocations**
//!   and is safe to run directly inside an Android AAudio/Oboe real-time audio callback.
//! - Voices support both `'equalpower'` and `'hrtf'` spatial models matching
//!   `@forgeax/engine-audio`'s `AudioSpatialModel`.

use std::f32::consts::PI;

pub const DEFAULT_SAMPLE_RATE_HZ: u32 = 48_000;
const MAX_ITD_DELAY_SAMPLES: usize = 64; // > 1.3ms @ 48kHz (human max ITD ~0.66ms)
const HEAD_RADIUS_METERS: f32 = 0.0875;
const SPEED_OF_SOUND_MPS: f32 = 343.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpatialModel {
    EqualPower = 0,
    Hrtf = 1,
}

#[derive(Clone, Copy, Debug)]
pub struct ListenerPose {
    pub pos: [f32; 3],
    pub forward: [f32; 3],
    pub up: [f32; 3],
}

impl Default for ListenerPose {
    fn default() -> Self {
        Self {
            pos: [0.0, 1.6, 0.0],
            forward: [0.0, 0.0, -1.0],
            up: [0.0, 1.0, 0.0],
        }
    }
}

#[derive(Clone, Debug)]
pub struct SpatialVoice {
    pub entity_id: u32,
    pub pcm_mono: Vec<f32>,
    pub cursor: usize,
    pub playing: bool,
    pub looping: bool,
    pub volume: f32,
    pub spatial_blend: f32,
    pub spatial_model: SpatialModel,
    pub pos: [f32; 3],
    // Per-voice pre-allocated delay lines & contralateral head-shadow filter states (0 alloc in callback)
    delay_l: [f32; MAX_ITD_DELAY_SAMPLES],
    delay_r: [f32; MAX_ITD_DELAY_SAMPLES],
    delay_write: usize,
    lp_l: f32,
    lp_r: f32,
}

impl SpatialVoice {
    pub fn new(entity_id: u32, pcm_mono: Vec<f32>, spatial_model: SpatialModel) -> Self {
        Self {
            entity_id,
            pcm_mono,
            cursor: 0,
            playing: true,
            looping: false,
            volume: 1.0,
            spatial_blend: 1.0,
            spatial_model,
            pos: [0.0, 1.6, -1.0],
            delay_l: [0.0; MAX_ITD_DELAY_SAMPLES],
            delay_r: [0.0; MAX_ITD_DELAY_SAMPLES],
            delay_write: 0,
            lp_l: 0.0,
            lp_r: 0.0,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct BinauralParams {
    pub gain_l: f32,
    pub gain_r: f32,
    pub delay_samples_l: f32,
    pub delay_samples_r: f32,
    /// One-pole lowpass alpha in (0, 1]: 1.0 = bypass (ipsilateral), lower = head-shadowed contralateral.
    pub lp_alpha_l: f32,
    pub lp_alpha_r: f32,
}

fn vec3_norm(v: [f32; 3]) -> [f32; 3] {
    let l = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    if l <= 1e-6 {
        [0.0, 0.0, -1.0]
    } else {
        [v[0] / l, v[1] / l, v[2] / l]
    }
}

fn vec3_cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn vec3_dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/// Computes physically grounded binaural parameters (distance rolloff, Woodworth ITD,
/// head-shadow ILD, and rear-hemisphere pinna damping) for a source relative to a listener.
pub fn compute_binaural_params(
    listener: &ListenerPose,
    source_pos: [f32; 3],
    spatial_blend: f32,
    model: SpatialModel,
    sample_rate_hz: u32,
) -> BinauralParams {
    let blend = spatial_blend.clamp(0.0, 1.0);
    if blend <= 1e-4 {
        return BinauralParams {
            gain_l: 1.0,
            gain_r: 1.0,
            delay_samples_l: 0.0,
            delay_samples_r: 0.0,
            lp_alpha_l: 1.0,
            lp_alpha_r: 1.0,
        };
    }

    let fwd = vec3_norm(listener.forward);
    let up = vec3_norm(listener.up);
    let right = vec3_norm(vec3_cross(fwd, up));
    let rel = [
        source_pos[0] - listener.pos[0],
        source_pos[1] - listener.pos[1],
        source_pos[2] - listener.pos[2],
    ];
    let dist = (rel[0] * rel[0] + rel[1] * rel[1] + rel[2] * rel[2]).sqrt();
    let atten = 1.0 / (1.0 + 0.35 * dist.max(0.25));

    let dir = if dist > 1e-5 {
        [rel[0] / dist, rel[1] / dist, rel[2] / dist]
    } else {
        fwd
    };
    let local_x = vec3_dot(dir, right).clamp(-1.0, 1.0); // +1 = right ear, -1 = left ear
    let local_fwd = vec3_dot(dir, fwd).clamp(-1.0, 1.0); // +1 = front, -1 = rear

    // Azimuth in [-PI, PI] where 0 = straight ahead, +PI/2 = right, -PI/2 = left
    let azimuth = local_x.atan2(local_fwd);

    match model {
        SpatialModel::EqualPower => {
            let pan = (local_x * 0.5 + 0.5).clamp(0.0, 1.0);
            let gl = (pan * 0.5 * PI).cos() * atten;
            let gr = (pan * 0.5 * PI).sin() * atten;
            BinauralParams {
                gain_l: 1.0 + (gl - 1.0) * blend,
                gain_r: 1.0 + (gr - 1.0) * blend,
                delay_samples_l: 0.0,
                delay_samples_r: 0.0,
                lp_alpha_l: 1.0,
                lp_alpha_r: 1.0,
            }
        }
        SpatialModel::Hrtf => {
            // Woodworth spherical-head ITD formula: dt = (a / c) * (|sin(theta)| + |theta_front|)
            let az_front = azimuth.abs().min(0.5 * PI);
            let itd_sec = (HEAD_RADIUS_METERS / SPEED_OF_SOUND_MPS) * (az_front.sin() + az_front);
            let itd_samples = (itd_sec * sample_rate_hz as f32)
                .clamp(0.0, (MAX_ITD_DELAY_SAMPLES - 2) as f32)
                * blend;

            let (delay_samples_l, delay_samples_r) = if local_x >= 0.0 {
                // Source is on the RIGHT -> LEFT ear is delayed
                (itd_samples, 0.0)
            } else {
                // Source is on the LEFT -> RIGHT ear is delayed
                (0.0, itd_samples)
            };

            // Head-shadow ILD + subtle rear-hemisphere pinna damping
            let rear_factor = if local_fwd < 0.0 {
                1.0 - 0.14 * (-local_fwd)
            } else {
                1.0
            };
            let shadow_amount = local_x.abs(); // 0 at center, 1 at +/-90 deg
            let contra_gain = 1.0 - 0.48 * shadow_amount;
            let ipsi_gain = 1.0 + 0.10 * shadow_amount;
            let (raw_l, raw_r) = if local_x >= 0.0 {
                (contra_gain, ipsi_gain)
            } else {
                (ipsi_gain, contra_gain)
            };

            // One-pole lowpass alpha for contralateral head shadow (1.0 = bypass, ~0.28 = heavy shadow)
            let contra_alpha = 1.0 - 0.65 * shadow_amount * blend;
            let (lp_alpha_l, lp_alpha_r) = if local_x >= 0.0 {
                (contra_alpha, 1.0)
            } else {
                (1.0, contra_alpha)
            };

            let gl = raw_l * atten * rear_factor;
            let gr = raw_r * atten * rear_factor;
            BinauralParams {
                gain_l: 1.0 + (gl - 1.0) * blend,
                gain_r: 1.0 + (gr - 1.0) * blend,
                delay_samples_l,
                delay_samples_r,
                lp_alpha_l,
                lp_alpha_r,
            }
        }
    }
}

/// Real-time lock-free-compatible stereo spatial mixer (designed to run inside
/// Android AAudio/Oboe or desktop audio callbacks with zero per-block heap allocation).
pub struct SpatialAudioMixer {
    pub sample_rate_hz: u32,
    pub listener: ListenerPose,
    pub voices: Vec<SpatialVoice>,
    pub master_volume: f32,
}

impl SpatialAudioMixer {
    pub fn new(sample_rate_hz: u32) -> Self {
        Self {
            sample_rate_hz: sample_rate_hz.max(8_000),
            listener: ListenerPose::default(),
            voices: Vec::with_capacity(32),
            master_volume: 1.0,
        }
    }

    pub fn add_voice(&mut self, voice: SpatialVoice) {
        self.voices.push(voice);
    }

    pub fn set_listener_pose(&mut self, pose: ListenerPose) {
        self.listener = pose;
    }

    pub fn set_source_pos(&mut self, entity_id: u32, pos: [f32; 3]) {
        for v in &mut self.voices {
            if v.entity_id == entity_id {
                v.pos = pos;
            }
        }
    }

    #[inline]
    fn read_fractional_delay(buf: &[f32; MAX_ITD_DELAY_SAMPLES], write_idx: usize, delay: f32) -> f32 {
        let d0 = delay.floor() as usize;
        let frac = delay - (d0 as f32);
        let idx0 = (write_idx + MAX_ITD_DELAY_SAMPLES - d0) % MAX_ITD_DELAY_SAMPLES;
        let idx1 = (write_idx + MAX_ITD_DELAY_SAMPLES - (d0 + 1)) % MAX_ITD_DELAY_SAMPLES;
        buf[idx0] * (1.0 - frac) + buf[idx1] * frac
    }

    /// Mixes `out_interleaved.len() / 2` stereo frames `[L0, R0, L1, R1, ...]` in-place
    /// with zero heap allocations.
    pub fn render_interleaved_stereo(&mut self, out_interleaved: &mut [f32]) {
        out_interleaved.fill(0.0);
        let frame_count = out_interleaved.len() / 2;
        if frame_count == 0 {
            return;
        }

        let listener = self.listener;
        let sr = self.sample_rate_hz;
        let master = self.master_volume;

        for voice in &mut self.voices {
            if !voice.playing || voice.pcm_mono.is_empty() {
                continue;
            }
            let bp = compute_binaural_params(
                &listener,
                voice.pos,
                voice.spatial_blend,
                voice.spatial_model,
                sr,
            );
            let vol = voice.volume * master;

            for f in 0..frame_count {
                let sample = if voice.cursor < voice.pcm_mono.len() {
                    let s = voice.pcm_mono[voice.cursor];
                    voice.cursor += 1;
                    if voice.cursor >= voice.pcm_mono.len() && voice.looping {
                        voice.cursor = 0;
                    }
                    s
                } else {
                    voice.playing = false;
                    0.0
                };

                let w = voice.delay_write;
                voice.delay_l[w] = sample;
                voice.delay_r[w] = sample;

                let raw_l = Self::read_fractional_delay(&voice.delay_l, w, bp.delay_samples_l);
                let raw_r = Self::read_fractional_delay(&voice.delay_r, w, bp.delay_samples_r);
                voice.delay_write = (w + 1) % MAX_ITD_DELAY_SAMPLES;

                // Head-shadow 1-pole lowpass filter
                voice.lp_l += bp.lp_alpha_l * (raw_l - voice.lp_l);
                voice.lp_r += bp.lp_alpha_r * (raw_r - voice.lp_r);

                out_interleaved[f * 2] += voice.lp_l * bp.gain_l * vol;
                out_interleaved[f * 2 + 1] += voice.lp_r * bp.gain_r * vol;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn render_impulse_at(pos: [f32; 3]) -> (Vec<f32>, Vec<f32>) {
        let mut mixer = SpatialAudioMixer::new(DEFAULT_SAMPLE_RATE_HZ);
        let mut pcm = vec![0.0f32; 256];
        pcm[16] = 1.0; // Clean Dirac impulse at sample 16
        let mut voice = SpatialVoice::new(1, pcm, SpatialModel::Hrtf);
        voice.pos = pos;
        mixer.add_voice(voice);

        let mut interleaved = vec![0.0f32; 256 * 2];
        mixer.render_interleaved_stereo(&mut interleaved);
        let left: Vec<f32> = interleaved.iter().step_by(2).copied().collect();
        let right: Vec<f32> = interleaved.iter().skip(1).step_by(2).copied().collect();
        (left, right)
    }

    fn peak_index(samples: &[f32]) -> usize {
        samples
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.abs().partial_cmp(&b.1.abs()).unwrap())
            .map(|(i, _)| i)
            .unwrap_or(0)
    }

    fn rms(samples: &[f32]) -> f32 {
        let sum: f32 = samples.iter().map(|s| s * s).sum();
        (sum / samples.len() as f32).sqrt()
    }

    #[test]
    fn hrtf_impulse_response_verifies_left_right_center_itd_and_ild() {
        // 1) Pure Left (-90 deg): x = -1.5m, y = 1.6m, z = 0.0m
        let (l_left, r_left) = render_impulse_at([-1.5, 1.6, 0.0]);
        let peak_l = peak_index(&l_left);
        let peak_r = peak_index(&r_left);
        assert!(
            peak_r > peak_l + 15 && peak_r < peak_l + 42,
            "Left source must arrive earlier at left ear by Woodworth ITD (~31 samples @ 48kHz): peak_l={peak_l}, peak_r={peak_r}"
        );
        assert!(
            rms(&l_left) > rms(&r_left) * 1.4,
            "Left source must be louder in left ear due to head-shadow ILD: L={}, R={}",
            rms(&l_left),
            rms(&r_left)
        );

        // 2) Pure Right (+90 deg): exact mirror symmetry
        let (l_right, r_right) = render_impulse_at([1.5, 1.6, 0.0]);
        let pr_l = peak_index(&l_right);
        let pr_r = peak_index(&r_right);
        assert!(pr_l > pr_r + 15 && pr_l < pr_r + 42);
        assert!(rms(&r_right) > rms(&l_right) * 1.4);

        // 3) Dead Center Ahead (0 deg): balanced L/R with zero ITD
        let (l_center, r_center) = render_impulse_at([0.0, 1.6, -1.5]);
        assert_eq!(peak_index(&l_center), peak_index(&r_center));
        let max_diff = l_center
            .iter()
            .zip(r_center.iter())
            .map(|(a, b)| (a - b).abs())
            .fold(0.0f32, f32::max);
        assert!(max_diff < 1e-6, "Center source must have symmetric L/R (diff={max_diff})");
    }

    #[test]
    fn hrtf_orbiting_source_renders_clean_finite_stereo() {
        let mut mixer = SpatialAudioMixer::new(DEFAULT_SAMPLE_RATE_HZ);
        let pcm: Vec<f32> = (0..1024)
            .map(|i| (2.0 * PI * 440.0 * i as f32 / DEFAULT_SAMPLE_RATE_HZ as f32).sin() * 0.5)
            .collect();
        let mut voice = SpatialVoice::new(42, pcm, SpatialModel::Hrtf);
        voice.looping = true;
        mixer.add_voice(voice);

        let mut block = [0.0f32; 256 * 2];
        for step in 0..8 {
            let angle = (step as f32 / 8.0) * 2.0 * PI;
            mixer.set_source_pos(42, [angle.sin() * 1.5, 1.6, -angle.cos() * 1.5]);
            mixer.render_interleaved_stereo(&mut block);
            assert!(block.iter().all(|s| s.is_finite()));
        }
    }
}
