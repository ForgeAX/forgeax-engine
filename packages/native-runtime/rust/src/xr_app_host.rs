//! Reusable vendor-neutral Android OpenXR 1.1 application host (`OpenXrAppHost`).
//!
//! Decouples OpenXR 1.1 + `XR_KHR_vulkan_enable2` + `wgpu_hal::vulkan` lifecycle,
//! `AAudio` real-time HRTF audio, live `FXR1/FXS1` C-ABI host registration, and
//! machine-readable `FORGEAX_XR_TELEMETRY` reporting from individual scenes.
//!
//! Any scene implementing [`OpenXrScene`] (diagnostic interactive smoke,
//! `render-kernel` `WgpuKernelExecutor`, or a future V8-driven game loop) runs on
//! the exact same verified OpenXR frame driver and strict drop order.

use crate::audio_aaudio::android_output::AndroidHrtfAudioEngine;
use crate::xr_openxr_abi::{
    vulkan_takeover::bootstrap_openxr_vulkan, XrExtent2Df, XrPosef, XrQuaternionf, XrVector3f,
};
use crate::xr_openxr_session::{
    native_driver::{NativeOpenXrFrameDriver, OpenXrLiveBridge},
    OpenXrInputSnapshot, OpenXrQuadLayerConfig, XrView,
};
use crate::xr_runtime::{
    encode_live_fxr1_packet, register_live_openxr_host, unregister_live_openxr_host,
    LiveOpenXrCapabilities, LiveOpenXrHostBinding, FXR1_TOTAL_BYTES,
};
use forgeax_render_kernel_wgpu::xr_presentation::{
    OpenXrError, OpenXrFrameSubmitDesc, OpenXrPresentationState, OpenXrSessionState,
};
use parking_lot::Mutex;
use std::ffi::{c_char, CString};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

pub const ANDROID_LOG_INFO: i32 = 4;
pub const ANDROID_LOG_WARN: i32 = 5;
pub const ANDROID_LOG_ERROR: i32 = 6;
pub const DEFAULT_MSAA_SAMPLE_COUNT: u32 = 4;

#[link(name = "log")]
extern "C" {
    fn __android_log_print(prio: i32, tag: *const c_char, fmt: *const c_char, ...) -> i32;
}

pub fn log_android(prio: i32, msg: &str) {
    let tag = CString::new("ForgeaxXR").unwrap();
    let fmt = CString::new("%s").unwrap();
    let cmsg =
        CString::new(msg.replace('\0', " ")).unwrap_or_else(|_| CString::new("log").unwrap());
    unsafe {
        __android_log_print(prio, tag.as_ptr(), fmt.as_ptr(), cmsg.as_ptr());
    }
}

pub fn install_android_panic_hook() {
    static INSTALLED: AtomicBool = AtomicBool::new(false);
    if INSTALLED.swap(true, Ordering::AcqRel) {
        return;
    }
    std::panic::set_hook(Box::new(|info| {
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown".to_owned());
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
            .unwrap_or("non-string panic payload");
        log_android(ANDROID_LOG_ERROR, &format!("RUST_PANIC at {loc}: {payload}"));
    }));
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            c if c.is_control() => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

/// Configuration passed when starting [`run_openxr_app_host`].
pub struct OpenXrHostConfig {
    pub app_name: &'static str,
    pub enable_depth_swapchain: bool,
    pub quad_layer: Option<OpenXrQuadLayerConfig>,
    pub preferred_msaa_samples: u32,
    pub initial_passthrough: bool,
}

impl Default for OpenXrHostConfig {
    fn default() -> Self {
        Self {
            app_name: "ForgeAX XR Lab",
            enable_depth_swapchain: true,
            quad_layer: Some(OpenXrQuadLayerConfig {
                width: 640,
                height: 128,
                head_locked: true,
                pose: XrPosef {
                    orientation: XrQuaternionf {
                        x: 0.0,
                        y: 0.0,
                        z: 0.0,
                        w: 1.0,
                    },
                    position: XrVector3f {
                        x: 0.0,
                        y: 0.44,
                        z: -1.6,
                    },
                },
                size: XrExtent2Df {
                    width: 0.88,
                    height: 0.176,
                },
            }),
            preferred_msaa_samples: DEFAULT_MSAA_SAMPLE_COUNT,
            initial_passthrough: false,
        }
    }
}

/// GPU & OpenXR handles supplied to [`OpenXrScene::init`].
pub struct OpenXrSceneInitContext<'a> {
    pub adapter: &'a wgpu::Adapter,
    pub device: &'a wgpu::Device,
    pub queue: &'a wgpu::Queue,
    pub presentation: &'a OpenXrPresentationState,
    pub bridge: &'a OpenXrLiveBridge,
    pub quad_config: Option<OpenXrQuadLayerConfig>,
    pub use_multiview: bool,
    pub sample_count: u32,
    pub audio_active: bool,
}

/// Per-frame live OpenXR context supplied to [`OpenXrScene::render_frame`].
pub struct OpenXrSceneFrameContext<'a> {
    pub device: &'a wgpu::Device,
    pub queue: &'a wgpu::Queue,
    pub presentation: &'a OpenXrPresentationState,
    pub bridge: &'a OpenXrLiveBridge,
    pub color_image_index: u32,
    pub depth_image_index: Option<u32>,
    pub views: [XrView; 2],
    pub input: OpenXrInputSnapshot,
    pub fxr1_packet: &'a [u8; FXR1_TOTAL_BYTES],
    pub dt_sec: f32,
    pub elapsed_sec: f32,
    pub passthrough_active: bool,
    pub audio_engine: Option<&'a AndroidHrtfAudioEngine>,
}

/// Per-frame metrics returned by [`OpenXrScene::render_frame`].
#[derive(Clone, Copy, Debug, Default)]
pub struct OpenXrSceneFrameStats {
    pub grabs: u64,
    pub submit_depth: bool,
}

/// Pluggable OpenXR scene rendered inside [`run_openxr_app_host`].
pub trait OpenXrScene {
    fn scene_id(&self) -> &'static str;
    fn init(&mut self, ctx: &mut OpenXrSceneInitContext<'_>) -> Result<(), String>;
    fn render_frame(&mut self, ctx: &mut OpenXrSceneFrameContext<'_>) -> OpenXrSceneFrameStats;
}

/// Runs the complete OpenXR 1.1 session lifecycle, live `FXR1/FXS1` bridge registration,
/// `AAudio` HRTF engine, and per-frame telemetry loop for any [`OpenXrScene`].
pub fn run_openxr_app_host<S: OpenXrScene>(
    mut scene: S,
    config: OpenXrHostConfig,
    running: &AtomicBool,
) {
    install_android_panic_hook();
    log_android(
        ANDROID_LOG_INFO,
        &format!(
            "STAGE 1/4: Bootstrapping Khronos OpenXR 1.1 + XR_KHR_vulkan_enable2 -> wgpu_hal::vulkan (scene={})",
            scene.scene_id()
        ),
    );
    let takeover = match bootstrap_openxr_vulkan(config.app_name) {
        Ok(t) => t,
        Err(e) => {
            log_android(ANDROID_LOG_ERROR, &format!("BOOTSTRAP_FAILED: {e}"));
            return;
        }
    };

    let api_maj = (takeover.negotiated_api_version >> 48) & 0xFFFF;
    let api_min = (takeover.negotiated_api_version >> 32) & 0xFFFF;
    let adapter_clone = takeover.wgpu_adapter.clone();
    let adapter_info = adapter_clone.get_info();
    let discovered = takeover.discovered_extensions;
    let ext_count = takeover.extension_names.len();
    let multiview_flag = takeover.multiview_enabled;
    let ms_array_flag = takeover.multisample_array_enabled;
    log_android(
        ANDROID_LOG_INFO,
        &format!(
            "STAGE 1/4 OK: OpenXR={api_maj}.{api_min}, extensions={ext_count}, multiview={multiview_flag}, ms_array={ms_array_flag}, caps={discovered:?}, wgpu_adapter='{}' ({:?})",
            adapter_info.name, adapter_info.backend
        ),
    );

    log_android(
        ANDROID_LOG_INFO,
        "STAGE 2/4: Creating OpenXR session, D2Array swapchains, Quad HUD, Actions/Haptics, Hand Trackers & AAudio HRTF",
    );
    let (device, queue, mut presentation, bridge) =
        match NativeOpenXrFrameDriver::create_presentation_with_bridge(
            takeover,
            config.enable_depth_swapchain,
            config.quad_layer,
        ) {
            Ok(v) => v,
            Err(e) => {
                log_android(ANDROID_LOG_ERROR, &format!("SESSION_CREATE_FAILED: {e}"));
                return;
            }
        };

    let audio_engine = match AndroidHrtfAudioEngine::start() {
        Ok(eng) => {
            log_android(
                ANDROID_LOG_INFO,
                &format!("AAUDIO_HRTF OK: low-latency stereo @ {} Hz", eng.sample_rate_hz),
            );
            Some(eng)
        }
        Err(e) => {
            log_android(ANDROID_LOG_WARN, &format!("AAUDIO_HRTF unavailable: {e}"));
            None
        }
    };

    let use_multiview = bridge.multiview_enabled;
    let multisample_array_enabled = device.features().contains(wgpu::Features::MULTISAMPLE_ARRAY);
    let sample_count = if config.preferred_msaa_samples > 1
        && (!use_multiview || multisample_array_enabled)
    {
        config.preferred_msaa_samples
    } else {
        1
    };

    if config.initial_passthrough {
        bridge.set_passthrough(true);
    }

    let init_input = *bridge.input.lock();
    let init_tel = *bridge.telemetry.lock();

    // Register live OpenXR host binding so `xr_runtime` (`mode: "openxr"`) speaks
    // directly to this session's real views, controllers, hands, haptics, and MR passthrough.
    let live_binding = Arc::new(LiveOpenXrHostBinding {
        capabilities: LiveOpenXrCapabilities {
            multiview: use_multiview,
            multisample_array: multisample_array_enabled,
            foveation: discovered.foveation,
            hand_tracking: init_input.hand_tracking_enabled,
            depth_layer: presentation.depth_format.is_some(),
            passthrough: init_tel.passthrough_supported,
            body_tracking: discovered.body_tracking,
            max_layer_count: presentation.max_ui_layers.saturating_add(1),
            refresh_rate_hz: init_tel.refresh_rate_hz,
            eye_width: presentation.width,
            eye_height: presentation.height,
        },
        views: Arc::clone(&bridge.views),
        input: Arc::clone(&bridge.input),
        telemetry: Arc::clone(&bridge.telemetry),
        pending_haptics: Arc::clone(&bridge.pending_haptics),
        requested_passthrough: Arc::clone(&bridge.requested_passthrough),
        requested_reference_space: Arc::new(Mutex::new(1)),
        last_submitted_fxs1: Arc::new(Mutex::new(None)),
    });
    register_live_openxr_host(Arc::clone(&live_binding));

    let mut init_ctx = OpenXrSceneInitContext {
        adapter: &adapter_clone,
        device: &device,
        queue: &queue,
        presentation: &presentation,
        bridge: &bridge,
        quad_config: config.quad_layer,
        use_multiview,
        sample_count,
        audio_active: audio_engine.is_some(),
    };
    if let Err(e) = scene.init(&mut init_ctx) {
        log_android(ANDROID_LOG_ERROR, &format!("SCENE_INIT_FAILED ({}): {e}", scene.scene_id()));
        unregister_live_openxr_host();
        drop(audio_engine);
        drop(presentation);
        return;
    }

    log_android(
        ANDROID_LOG_INFO,
        &format!(
            "STAGE 2/4 OK: scene={}, eye={}x{}, color={:?}({}), msaa={}x (ms_array={}), mv={}, hz={:.0}, quad={}, actions={}, hands={}, aaudio_hrtf={}",
            scene.scene_id(),
            presentation.width,
            presentation.height,
            presentation.color_format,
            presentation.color_images.len(),
            sample_count,
            multisample_array_enabled,
            use_multiview,
            init_tel.refresh_rate_hz,
            init_tel.quad_layer_active,
            init_input.action_set_attached,
            init_input.hand_tracking_enabled,
            audio_engine.is_some(),
        ),
    );
    log_android(
        ANDROID_LOG_INFO,
        &format!(
            "FORGEAX_XR_TELEMETRY {{\"event\":\"init\",\"scene\":\"{}\",\"openxr\":\"{api_maj}.{api_min}\",\"adapter\":\"{}\",\"eyeWidth\":{},\"eyeHeight\":{},\"colorFormat\":\"{:?}\",\"swapchainImages\":{},\"multiview\":{},\"multisampleArray\":{},\"msaaSamples\":{},\"refreshRateHz\":{:.1},\"depthLayerActive\":{},\"quadLayer\":{},\"actions\":{},\"hands\":{},\"passthroughSupported\":{},\"passthroughRequested\":{},\"aaudioHrtf\":{},\"audioSampleRateHz\":{},\"liveFxr1Bridge\":true}}",
            json_escape(scene.scene_id()),
            json_escape(&adapter_info.name),
            presentation.width,
            presentation.height,
            presentation.color_format,
            presentation.color_images.len(),
            use_multiview,
            multisample_array_enabled,
            sample_count,
            init_tel.refresh_rate_hz,
            presentation.depth_format.is_some(),
            init_tel.quad_layer_active,
            init_input.action_set_attached,
            init_input.hand_tracking_enabled,
            init_tel.passthrough_supported,
            config.initial_passthrough,
            audio_engine.is_some(),
            audio_engine.as_ref().map(|a| a.sample_rate_hz).unwrap_or(0),
        ),
    );

    log_android(
        ANDROID_LOG_INFO,
        &format!(
            "STAGE 3/4: Entering live OpenXR loop (scene={}, render_mode={}, msaa={}x)",
            scene.scene_id(),
            if use_multiview {
                "SINGLE_PASS_MULTIVIEW"
            } else {
                "DUAL_PASS_STEREO"
            },
            sample_count
        ),
    );

    let start_time = Instant::now();
    let mut prev_tick = Instant::now();
    let mut rendered_frames: u64 = 0;
    let mut fxr1_scratch = [0u8; FXR1_TOTAL_BYTES];
    let mut last_stats = OpenXrSceneFrameStats::default();

    while running.load(Ordering::Acquire) {
        let waited = match presentation.driver.wait_frame() {
            Ok(w) => w,
            Err(OpenXrError::SessionNotRunning(state)) => {
                if state == OpenXrSessionState::Exiting || state == OpenXrSessionState::LossPending {
                    log_android(
                        ANDROID_LOG_INFO,
                        &format!("OpenXR session terminated cleanly (state={state:?})"),
                    );
                    break;
                }
                thread::sleep(Duration::from_millis(16));
                continue;
            }
            Err(e) => {
                log_android(ANDROID_LOG_ERROR, &format!("wait_frame error: {e}"));
                thread::sleep(Duration::from_millis(50));
                continue;
            }
        };

        if let Err(e) = presentation.driver.begin_frame(waited.frame_token) {
            log_android(ANDROID_LOG_ERROR, &format!("begin_frame error: {e}"));
            continue;
        }

        let mut submit_depth = false;
        if waited.should_render {
            let t_record = Instant::now();
            let dt_sec = t_record.duration_since(prev_tick).as_secs_f32().clamp(0.002, 0.05);
            prev_tick = t_record;

            let views: [XrView; 2] = *bridge.views.lock();
            let input = *bridge.input.lock();
            encode_live_fxr1_packet(
                &views,
                &input,
                waited.frame_token,
                waited.predicted_display_time_ns,
                waited.predicted_display_period_ns,
                waited.session_state as u32,
                waited.should_render,
                true,
                false,
                &mut fxr1_scratch,
            );

            match presentation.driver.acquire_projection_images() {
                Ok((c_idx, d_idx)) => {
                    let pt_active =
                        *bridge.requested_passthrough.lock() && init_tel.passthrough_supported;
                    let mut frame_ctx = OpenXrSceneFrameContext {
                        device: &device,
                        queue: &queue,
                        presentation: &presentation,
                        bridge: &bridge,
                        color_image_index: c_idx,
                        depth_image_index: d_idx,
                        views,
                        input,
                        fxr1_packet: &fxr1_scratch,
                        dt_sec,
                        elapsed_sec: start_time.elapsed().as_secs_f32(),
                        passthrough_active: pt_active,
                        audio_engine: audio_engine.as_ref(),
                    };
                    last_stats = scene.render_frame(&mut frame_ctx);
                    submit_depth = last_stats.submit_depth;
                    bridge.telemetry.lock().last_cpu_record_us =
                        t_record.elapsed().as_micros() as u64;

                    if let Err(e) = presentation.driver.release_projection_images() {
                        log_android(ANDROID_LOG_WARN, &format!("release_images error: {e}"));
                    }
                    rendered_frames += 1;
                }
                Err(e) => {
                    log_android(ANDROID_LOG_ERROR, &format!("acquire_images error: {e}"));
                }
            }
        }

        let submit = OpenXrFrameSubmitDesc {
            frame_token: waited.frame_token,
            predicted_display_time_ns: waited.predicted_display_time_ns,
            should_render: waited.should_render,
            submit_depth,
            ui_layer_count: if bridge.telemetry.lock().quad_layer_active {
                1
            } else {
                0
            },
        };
        if let Err(e) = presentation.driver.end_frame(&submit) {
            log_android(ANDROID_LOG_ERROR, &format!("end_frame error: {e}"));
        }

        if rendered_frames == 1 || rendered_frames == 10 || rendered_frames % 90 == 0 {
            let tel = *bridge.telemetry.lock();
            let inp = *bridge.input.lock();
            let views = *bridge.views.lock();
            let ipd_mm = ((views[1].pose.position.x - views[0].pose.position.x).powi(2)
                + (views[1].pose.position.y - views[0].pose.position.y).powi(2)
                + (views[1].pose.position.z - views[0].pose.position.z).powi(2))
            .sqrt()
                * 1000.0;
            log_android(
                ANDROID_LOG_INFO,
                &format!(
                    "STAGE 4/4 LIVE_FRAME #{rendered_frames}: scene={}, state={:?}, mv={}, msaa={}x, hz={:.0}, layers={}, depth_sub={}, pt={}, blend={}, end_rc={}, quad=(r={},s={}), ctrl=({}/{}), hands=({}/{}), grabs={}, haptics={}, ipd={:.1}mm, timing_us=(wait={},loc={},rec={},end={},dt={})",
                    scene.scene_id(),
                    waited.session_state,
                    tel.multiview_enabled,
                    sample_count,
                    tel.refresh_rate_hz,
                    tel.last_layer_count,
                    tel.depth_layer_submitted,
                    tel.passthrough_active,
                    tel.active_blend_mode,
                    tel.last_end_frame_rc,
                    tel.quad_rerasters,
                    tel.quad_skips,
                    inp.controllers[0].active as u8,
                    inp.controllers[1].active as u8,
                    inp.hands[0].active as u8,
                    inp.hands[1].active as u8,
                    last_stats.grabs,
                    tel.haptics_sent,
                    ipd_mm,
                    tel.last_wait_frame_us,
                    tel.last_locate_input_us,
                    tel.last_cpu_record_us,
                    tel.last_end_frame_us,
                    tel.last_frame_interval_us,
                ),
            );
            log_android(
                ANDROID_LOG_INFO,
                &format!(
                    "FORGEAX_XR_TELEMETRY {{\"event\":\"frame\",\"scene\":\"{}\",\"frame\":{rendered_frames},\"sessionState\":\"{:?}\",\"multiview\":{},\"msaaSamples\":{},\"refreshRateHz\":{:.1},\"layers\":{},\"depthSubmitted\":{},\"passthroughActive\":{},\"blendMode\":{},\"endRc\":{},\"quadRerasters\":{},\"quadSkips\":{},\"ctrlLeft\":{},\"ctrlRight\":{},\"handLeft\":{},\"handRight\":{},\"grabs\":{},\"haptics\":{},\"ipdMm\":{:.2},\"waitUs\":{},\"locateUs\":{},\"cpuRecordUs\":{},\"endFrameUs\":{},\"frameIntervalUs\":{},\"missedPeriods\":{}}}",
                    json_escape(scene.scene_id()),
                    waited.session_state,
                    tel.multiview_enabled,
                    sample_count,
                    tel.refresh_rate_hz,
                    tel.last_layer_count,
                    tel.depth_layer_submitted,
                    tel.passthrough_active,
                    tel.active_blend_mode,
                    tel.last_end_frame_rc,
                    tel.quad_rerasters,
                    tel.quad_skips,
                    inp.controllers[0].active,
                    inp.controllers[1].active,
                    inp.hands[0].active,
                    inp.hands[1].active,
                    last_stats.grabs,
                    tel.haptics_sent,
                    ipd_mm,
                    tel.last_wait_frame_us,
                    tel.last_locate_input_us,
                    tel.last_cpu_record_us,
                    tel.last_end_frame_us,
                    tel.last_frame_interval_us,
                    tel.missed_period_count,
                ),
            );
        }
    }

    unregister_live_openxr_host();
    drop(audio_engine);
    drop(presentation);
    log_android(
        ANDROID_LOG_INFO,
        &format!(
            "FORGEAX_XR_TELEMETRY {{\"event\":\"exit\",\"scene\":\"{}\",\"renderedFrames\":{rendered_frames}}}",
            json_escape(scene.scene_id())
        ),
    );
    log_android(
        ANDROID_LOG_INFO,
        &format!(
            "SMOKE_EXIT: cleanly destroyed OpenXR + AAudio (scene={}) after {rendered_frames} frames",
            scene.scene_id()
        ),
    );
}
