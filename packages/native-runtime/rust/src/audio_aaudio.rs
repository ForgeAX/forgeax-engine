//! Android low-latency `AAudio` real-time output bridge for `SpatialAudioMixer`
//! (Woodworth ITD + head-shadow ILD HRTF).
//!
//! Real-time audio callback invariant:
//! - Uses `Mutex::try_lock()` inside the AAudio callback so the audio thread
//!   never blocks on render-thread pose updates (falls back to silence on brief
//!   contention instead of risking priority inversion).
//! - Performs zero heap allocations inside `aaudio_data_callback`.

use crate::audio_spatial::{ListenerPose, SpatialAudioMixer, SpatialModel, SpatialVoice};
use std::f32::consts::PI;

/// Synthesizes a short, pleasant harmonic chime (C5 + G5 exponential decay) for
/// tactile grab / pinch / release spatial feedback.
pub fn synthesize_spatial_chime_pcm(sample_rate_hz: u32, base_freq_hz: f32, duration_ms: u32) -> Vec<f32> {
    let n = ((sample_rate_hz as u64 * duration_ms as u64) / 1000).max(64) as usize;
    let sr = sample_rate_hz.max(8_000) as f32;
    let mut pcm = Vec::with_capacity(n);
    for i in 0..n {
        let t = i as f32 / sr;
        let attack = (t / 0.006).min(1.0);
        let decay = (-t * 14.0).exp();
        let env = attack * decay;
        let s = 0.65 * (2.0 * PI * base_freq_hz * t).sin()
            + 0.35 * (2.0 * PI * (base_freq_hz * 1.5) * t).sin();
        pcm.push((s * env * 0.45).clamp(-1.0, 1.0));
    }
    pcm
}

/// Synthesizes a subtle looping spatial beacon pulse (gentle 1.2s soft ping) so
/// users wearing an XR headset can immediately hear 3D HRTF directionality as
/// they turn their head around the calibration centerpiece.
pub fn synthesize_spatial_beacon_pcm(sample_rate_hz: u32) -> Vec<f32> {
    let sr = sample_rate_hz.max(8_000);
    let total = (sr as usize * 12) / 10; // 1.2s loop
    let mut pcm = vec![0.0f32; total];
    let pulse_len = (sr as usize * 22) / 100; // 220ms soft tone
    for (i, slot) in pcm.iter_mut().take(pulse_len.min(total)).enumerate() {
        let t = i as f32 / sr as f32;
        let env = (t / 0.012).min(1.0) * (-t * 12.0).exp();
        let sig = 0.7 * (2.0 * PI * 392.0 * t).sin() + 0.3 * (2.0 * PI * 784.0 * t).sin();
        *slot = (sig * env * 0.22).clamp(-1.0, 1.0);
    }
    pcm
}

/// Helper to create a pre-populated `SpatialAudioMixer` with an orbiting HRTF
/// beacon (entity 1) and grab/release chimes (entities 2 & 3).
pub fn create_xr_hrtf_mixer(sample_rate_hz: u32) -> SpatialAudioMixer {
    let mut mixer = SpatialAudioMixer::new(sample_rate_hz);
    mixer.master_volume = 0.85;

    let mut beacon = SpatialVoice::new(1, synthesize_spatial_beacon_pcm(sample_rate_hz), SpatialModel::Hrtf);
    beacon.looping = true;
    beacon.playing = true;
    beacon.volume = 0.85;
    beacon.pos = [0.0, 1.5, -2.25];
    mixer.add_voice(beacon);

    let mut grab_chime = SpatialVoice::new(
        2,
        synthesize_spatial_chime_pcm(sample_rate_hz, 523.25, 180),
        SpatialModel::Hrtf,
    );
    grab_chime.playing = false;
    grab_chime.volume = 1.0;
    mixer.add_voice(grab_chime);

    let mut release_chime = SpatialVoice::new(
        3,
        synthesize_spatial_chime_pcm(sample_rate_hz, 392.0, 160),
        SpatialModel::Hrtf,
    );
    release_chime.playing = false;
    release_chime.volume = 0.9;
    mixer.add_voice(release_chime);

    mixer
}

/// Restarts a one-shot spatial voice at `pos` without allocating.
pub fn trigger_spatial_voice(mixer: &mut SpatialAudioMixer, entity_id: u32, pos: [f32; 3]) {
    for v in &mut mixer.voices {
        if v.entity_id == entity_id {
            v.pos = pos;
            v.cursor = 0;
            v.playing = true;
        }
    }
}

/// Updates listener pose from an OpenXR HMD orientation quaternion `(x, y, z, w)` and position.
pub fn listener_pose_from_xr(pos: [f32; 3], quat_xyzw: [f32; 4]) -> ListenerPose {
    let [qx, qy, qz, qw] = quat_xyzw;
    let norm = (qx * qx + qy * qy + qz * qz + qw * qw).sqrt();
    let (x, y, z, w) = if norm > 1e-6 {
        (qx / norm, qy / norm, qz / norm, qw / norm)
    } else {
        (0.0, 0.0, 0.0, 1.0)
    };
    // Rotate local forward (0, 0, -1) and local up (0, 1, 0) by quaternion
    let forward = [
        -2.0 * (x * z + w * y),
        -2.0 * (y * z - w * x),
        -(1.0 - 2.0 * (x * x + y * y)),
    ];
    let up = [
        2.0 * (x * y - w * z),
        1.0 - 2.0 * (x * x + z * z),
        2.0 * (y * z + w * x),
    ];
    ListenerPose { pos, forward, up }
}

#[cfg(target_os = "android")]
pub mod android_output {
    use super::*;
    use parking_lot::Mutex;
    use std::ffi::c_void;
    use std::sync::Arc;

    const AAUDIO_OK: i32 = 0;
    const AAUDIO_DIRECTION_OUTPUT: i32 = 0;
    const AAUDIO_FORMAT_PCM_FLOAT: i32 = 2;
    const AAUDIO_PERFORMANCE_MODE_LOW_LATENCY: i32 = 12;
    const AAUDIO_CALLBACK_RESULT_CONTINUE: i32 = 0;

    type AAudioStreamBuilder = c_void;
    type AAudioStream = c_void;
    type AAudioDataCallback = unsafe extern "C" fn(
        stream: *mut AAudioStream,
        user_data: *mut c_void,
        audio_data: *mut c_void,
        num_frames: i32,
    ) -> i32;

    #[link(name = "aaudio")]
    extern "C" {
        fn AAudio_createStreamBuilder(builder: *mut *mut AAudioStreamBuilder) -> i32;
        fn AAudioStreamBuilder_setDirection(builder: *mut AAudioStreamBuilder, direction: i32);
        fn AAudioStreamBuilder_setSampleRate(builder: *mut AAudioStreamBuilder, sample_rate: i32);
        fn AAudioStreamBuilder_setChannelCount(builder: *mut AAudioStreamBuilder, channel_count: i32);
        fn AAudioStreamBuilder_setFormat(builder: *mut AAudioStreamBuilder, format: i32);
        fn AAudioStreamBuilder_setPerformanceMode(builder: *mut AAudioStreamBuilder, mode: i32);
        fn AAudioStreamBuilder_setDataCallback(
            builder: *mut AAudioStreamBuilder,
            callback: AAudioDataCallback,
            user_data: *mut c_void,
        );
        fn AAudioStreamBuilder_openStream(
            builder: *mut AAudioStreamBuilder,
            stream: *mut *mut AAudioStream,
        ) -> i32;
        fn AAudioStreamBuilder_delete(builder: *mut AAudioStreamBuilder) -> i32;
        fn AAudioStream_getSampleRate(stream: *mut AAudioStream) -> i32;
        fn AAudioStream_requestStart(stream: *mut AAudioStream) -> i32;
        fn AAudioStream_requestStop(stream: *mut AAudioStream) -> i32;
        fn AAudioStream_close(stream: *mut AAudioStream) -> i32;
    }

    unsafe extern "C" fn aaudio_data_callback(
        _stream: *mut AAudioStream,
        user_data: *mut c_void,
        audio_data: *mut c_void,
        num_frames: i32,
    ) -> i32 {
        if user_data.is_null() || audio_data.is_null() || num_frames <= 0 {
            return AAUDIO_CALLBACK_RESULT_CONTINUE;
        }
        let samples = (num_frames as usize) * 2;
        let out = std::slice::from_raw_parts_mut(audio_data.cast::<f32>(), samples);
        let mixer_arc = &*(user_data as *const Arc<Mutex<SpatialAudioMixer>>);
        if let Some(mut guard) = mixer_arc.try_lock() {
            guard.render_interleaved_stereo(out);
        } else {
            out.fill(0.0);
        }
        AAUDIO_CALLBACK_RESULT_CONTINUE
    }

    /// Owns an active low-latency Android AAudio stereo stream feeding `SpatialAudioMixer`.
    pub struct AndroidHrtfAudioEngine {
        stream: *mut AAudioStream,
        callback_ctx: *mut Arc<Mutex<SpatialAudioMixer>>,
        pub mixer: Arc<Mutex<SpatialAudioMixer>>,
        pub sample_rate_hz: u32,
    }

    // SAFETY: `AAudioStream` is closed exclusively on `Drop`; `mixer` is `Arc<Mutex<_>>`.
    unsafe impl Send for AndroidHrtfAudioEngine {}

    impl AndroidHrtfAudioEngine {
        pub fn start() -> Result<Self, String> {
            let mut builder: *mut AAudioStreamBuilder = std::ptr::null_mut();
            let rc = unsafe { AAudio_createStreamBuilder(&mut builder) };
            if rc != AAUDIO_OK || builder.is_null() {
                return Err(format!("AAudio_createStreamBuilder failed ({rc})"));
            }

            let mixer = Arc::new(Mutex::new(create_xr_hrtf_mixer(48_000)));
            let callback_ctx = Box::into_raw(Box::new(Arc::clone(&mixer)));

            unsafe {
                AAudioStreamBuilder_setDirection(builder, AAUDIO_DIRECTION_OUTPUT);
                AAudioStreamBuilder_setSampleRate(builder, 48_000);
                AAudioStreamBuilder_setChannelCount(builder, 2);
                AAudioStreamBuilder_setFormat(builder, AAUDIO_FORMAT_PCM_FLOAT);
                AAudioStreamBuilder_setPerformanceMode(builder, AAUDIO_PERFORMANCE_MODE_LOW_LATENCY);
                AAudioStreamBuilder_setDataCallback(
                    builder,
                    aaudio_data_callback,
                    callback_ctx.cast::<c_void>(),
                );
            }

            let mut stream: *mut AAudioStream = std::ptr::null_mut();
            let orc = unsafe { AAudioStreamBuilder_openStream(builder, &mut stream) };
            unsafe {
                let _ = AAudioStreamBuilder_delete(builder);
            }
            if orc != AAUDIO_OK || stream.is_null() {
                unsafe {
                    drop(Box::from_raw(callback_ctx));
                }
                return Err(format!("AAudioStreamBuilder_openStream failed ({orc})"));
            }

            let actual_sr = unsafe { AAudioStream_getSampleRate(stream) }.max(8_000) as u32;
            if actual_sr != 48_000 {
                *mixer.lock() = create_xr_hrtf_mixer(actual_sr);
            }

            let src = unsafe { AAudioStream_requestStart(stream) };
            if src != AAUDIO_OK {
                unsafe {
                    let _ = AAudioStream_close(stream);
                    drop(Box::from_raw(callback_ctx));
                }
                return Err(format!("AAudioStream_requestStart failed ({src})"));
            }

            Ok(Self {
                stream,
                callback_ctx,
                mixer,
                sample_rate_hz: actual_sr,
            })
        }
    }

    impl Drop for AndroidHrtfAudioEngine {
        fn drop(&mut self) {
            if !self.stream.is_null() {
                unsafe {
                    let _ = AAudioStream_requestStop(self.stream);
                    let _ = AAudioStream_close(self.stream);
                }
                self.stream = std::ptr::null_mut();
            }
            if !self.callback_ctx.is_null() {
                unsafe {
                    drop(Box::from_raw(self.callback_ctx));
                }
                self.callback_ctx = std::ptr::null_mut();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn procedural_hrtf_pcm_and_listener_pose_are_finite_and_normalized() {
        let mut mixer = create_xr_hrtf_mixer(48_000);
        let pose = listener_pose_from_xr([0.0, 1.65, 0.0], [0.0, 0.0, 0.0, 1.0]);
        assert!((pose.forward[2] - (-1.0)).abs() < 1e-5);
        assert!((pose.up[1] - 1.0).abs() < 1e-5);
        mixer.set_listener_pose(pose);

        trigger_spatial_voice(&mut mixer, 2, [0.5, 1.4, -0.6]);
        let mut out = vec![0.0f32; 512 * 2];
        mixer.render_interleaved_stereo(&mut out);
        assert!(out.iter().all(|s| s.is_finite() && s.abs() <= 1.0));
        let energy: f32 = out.iter().map(|s| s * s).sum();
        assert!(energy > 0.01, "expected audible HRTF output energy, got {energy}");
    }
}
