//! Vendor-neutral OpenXR 1.1 presentation backend and Tier 1 simulated driver
//! for `WgpuKernelExecutor`.
//!
//! Ownership invariants:
//! - Every `wgpu::Texture` / `wgpu::TextureView` wrapping an OpenXR swapchain
//!   image MUST drop before the underlying `OpenXrFrameDriver` drops (which
//!   destroys the OpenXR swapchain / session).
//! - Every submitted frame MUST present the exact `frame_token` returned by
//!   `wait_frame()`; any mismatch fails closed with `OpenXrError::FrameTokenMismatch`
//!   so asynchronous timewarp (ATW) never reprojects a frame with mismatched poses.
//! - When `should_render == false`, `begin_frame()` and `end_frame()` are still
//!   paired without acquiring swapchain images, obeying the OpenXR 1.1 specification.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// Closed OpenXR session lifecycle state aligned with OpenXR 1.1 `XrSessionState`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum OpenXrSessionState {
    Idle = 0,
    Ready = 1,
    Synchronized = 2,
    Visible = 3,
    Focused = 4,
    Stopping = 5,
    LossPending = 6,
    Exiting = 7,
}

/// Closed error union for OpenXR presentation operations.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OpenXrError {
    FrameTokenMismatch { expected: u64, got: u64 },
    SessionNotRunning(OpenXrSessionState),
    SwapchainAcquireFailed(String),
    UiLayerLimitExceeded { requested: u32, max: u32 },
    VulkanInteropFailed(String),
}

impl std::fmt::Display for OpenXrError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::FrameTokenMismatch { expected, got } => {
                write!(f, "xr-frame-token-mismatch: expected {expected}, got {got}")
            }
            Self::SessionNotRunning(state) => {
                write!(f, "xr-session-not-running: session state is {state:?}")
            }
            Self::SwapchainAcquireFailed(msg) => {
                write!(f, "xr-swapchain-acquire-failed: {msg}")
            }
            Self::UiLayerLimitExceeded { requested, max } => {
                write!(f, "xr-ui-layer-limit-exceeded: requested {requested}, max {max}")
            }
            Self::VulkanInteropFailed(msg) => {
                write!(f, "xr-vulkan-interop-failed: {msg}")
            }
        }
    }
}

impl std::error::Error for OpenXrError {}

/// Result returned by `OpenXrFrameDriver::wait_frame()`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OpenXrWaitedFrame {
    pub frame_token: u64,
    pub predicted_display_time_ns: i64,
    pub predicted_display_period_ns: i64,
    pub should_render: bool,
    pub session_state: OpenXrSessionState,
}

/// Submission metadata passed to `OpenXrFrameDriver::end_frame()`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OpenXrFrameSubmitDesc {
    pub frame_token: u64,
    pub predicted_display_time_ns: i64,
    pub should_render: bool,
    pub submit_depth: bool,
    pub ui_layer_count: u32,
}

/// Summary of one executed OpenXR stereo frame on `WgpuKernelExecutor`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OpenXrExecutedFrame {
    pub frame_token: u64,
    pub rendered: bool,
    pub color_image_index: Option<u32>,
    pub left_draws: u32,
    pub right_draws: u32,
}

/// Pre-wrapped OpenXR `2d-array` (2 layers) swapchain image and its views.
pub struct OpenXrSwapchainImage {
    pub texture: wgpu::Texture,
    /// Phase 1 dual-pass stereo views: layer 0 = left eye, layer 1 = right eye.
    pub eye_views: [wgpu::TextureView; 2],
    /// Phase 2 single-pass multiview view covering both array layers.
    pub multiview_view: wgpu::TextureView,
}

impl OpenXrSwapchainImage {
    /// Wraps a 2-layer `D2Array` `wgpu::Texture` (external `wgpu_hal` Vulkan
    /// swapchain image or desktop simulated texture) with per-eye and multiview views.
    pub fn from_array_texture(texture: wgpu::Texture, format: wgpu::TextureFormat) -> Self {
        let eye_left = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("openxr.swapchain.eye0"),
            format: Some(format),
            dimension: Some(wgpu::TextureViewDimension::D2),
            aspect: wgpu::TextureAspect::All,
            base_mip_level: 0,
            mip_level_count: Some(1),
            base_array_layer: 0,
            array_layer_count: Some(1),
            usage: None,
        });
        let eye_right = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("openxr.swapchain.eye1"),
            format: Some(format),
            dimension: Some(wgpu::TextureViewDimension::D2),
            aspect: wgpu::TextureAspect::All,
            base_mip_level: 0,
            mip_level_count: Some(1),
            base_array_layer: 1,
            array_layer_count: Some(1),
            usage: None,
        });
        let multiview_view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("openxr.swapchain.multiview"),
            format: Some(format),
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            aspect: wgpu::TextureAspect::All,
            base_mip_level: 0,
            mip_level_count: Some(1),
            base_array_layer: 0,
            array_layer_count: Some(2),
            usage: None,
        });
        Self {
            texture,
            eye_views: [eye_left, eye_right],
            multiview_view,
        }
    }
}

/// Independent compositor quad-layer swapchain for `ui-blitz` spatial UI panels.
/// Static frames skip GPU rasterization so `raster_count` stays constant.
pub struct OpenXrUiLayerSwapchain {
    pub layer_id: u32,
    pub width: u32,
    pub height: u32,
    pub images: Vec<(wgpu::Texture, wgpu::TextureView)>,
    pub has_valid_content: bool,
    pub raster_count: u64,
}

/// Backend-agnostic OpenXR frame lifecycle driver implemented by the native
/// OpenXR 1.1 Vulkan runtime (`xr_openxr.rs`) and desktop `FakeOpenXrDriver`.
pub trait OpenXrFrameDriver: Send {
    fn wait_frame(&mut self) -> Result<OpenXrWaitedFrame, OpenXrError>;
    fn begin_frame(&mut self, frame_token: u64) -> Result<(), OpenXrError>;
    fn acquire_projection_images(&mut self) -> Result<(u32, Option<u32>), OpenXrError>;
    fn release_projection_images(&mut self) -> Result<(), OpenXrError>;
    fn end_frame(&mut self, submit: &OpenXrFrameSubmitDesc) -> Result<(), OpenXrError>;
}

/// Presentation backend owned by `WgpuKernelExecutor` for OpenXR Full-Space sessions.
///
/// Explicit `Drop` clears all wrapped `wgpu::Texture` / `TextureView` handles
/// BEFORE `driver` drops so external `VkImage` views are never alive past
/// `xrDestroySwapchain`.
pub struct OpenXrPresentationState {
    pub width: u32,
    pub height: u32,
    pub color_format: wgpu::TextureFormat,
    pub depth_format: Option<wgpu::TextureFormat>,
    pub color_images: Vec<OpenXrSwapchainImage>,
    pub depth_images: Vec<OpenXrSwapchainImage>,
    pub ui_layers: HashMap<u32, OpenXrUiLayerSwapchain>,
    pub max_ui_layers: u32,
    pub drop_trace: Option<Arc<Mutex<Vec<&'static str>>>>,
    pub driver: Box<dyn OpenXrFrameDriver>,
}

impl OpenXrPresentationState {
    /// Creates a Tier 1 desktop simulated OpenXR presentation backend backed by
    /// real 2-layer `D2Array` `wgpu::Texture`s on the active desktop GPU.
    pub fn new_simulated(
        device: &wgpu::Device,
        width: u32,
        height: u32,
        color_format: wgpu::TextureFormat,
        depth_format: Option<wgpu::TextureFormat>,
        swapchain_len: usize,
        driver: FakeOpenXrDriver,
    ) -> Self {
        let len = swapchain_len.max(1);
        let drop_trace = driver.drop_trace.clone();
        let mut color_images = Vec::with_capacity(len);
        for i in 0..len {
            let tex = device.create_texture(&wgpu::TextureDescriptor {
                label: Some(&format!("openxr.sim.color.{i}")),
                size: wgpu::Extent3d {
                    width: width.max(1),
                    height: height.max(1),
                    depth_or_array_layers: 2,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: color_format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::COPY_SRC
                    | wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            });
            color_images.push(OpenXrSwapchainImage::from_array_texture(tex, color_format));
        }

        let mut depth_images = Vec::with_capacity(if depth_format.is_some() { len } else { 0 });
        if let Some(dfmt) = depth_format {
            for i in 0..len {
                let tex = device.create_texture(&wgpu::TextureDescriptor {
                    label: Some(&format!("openxr.sim.depth.{i}")),
                    size: wgpu::Extent3d {
                        width: width.max(1),
                        height: height.max(1),
                        depth_or_array_layers: 2,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: dfmt,
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                        | wgpu::TextureUsages::TEXTURE_BINDING,
                    view_formats: &[],
                });
                depth_images.push(OpenXrSwapchainImage::from_array_texture(tex, dfmt));
            }
        }

        Self {
            width: width.max(1),
            height: height.max(1),
            color_format,
            depth_format,
            color_images,
            depth_images,
            ui_layers: HashMap::new(),
            max_ui_layers: 15,
            drop_trace,
            driver: Box::new(driver),
        }
    }

    pub fn register_simulated_ui_layer(
        &mut self,
        device: &wgpu::Device,
        layer_id: u32,
        width: u32,
        height: u32,
    ) -> Result<(), OpenXrError> {
        let requested = (self.ui_layers.len() as u32).saturating_add(1);
        if !self.ui_layers.contains_key(&layer_id) && requested > self.max_ui_layers {
            return Err(OpenXrError::UiLayerLimitExceeded {
                requested,
                max: self.max_ui_layers,
            });
        }
        let tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some(&format!("openxr.sim.ui.{layer_id}")),
            size: wgpu::Extent3d {
                width: width.max(1),
                height: height.max(1),
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
        self.ui_layers.insert(
            layer_id,
            OpenXrUiLayerSwapchain {
                layer_id,
                width: width.max(1),
                height: height.max(1),
                images: vec![(tex, view)],
                has_valid_content: false,
                raster_count: 0,
            },
        );
        Ok(())
    }
}

impl Drop for OpenXrPresentationState {
    fn drop(&mut self) {
        // Guarantee all wgpu texture/view wrappers are dropped before `self.driver` drops.
        self.color_images.clear();
        self.depth_images.clear();
        self.ui_layers.clear();
        if let Some(ref trace) = self.drop_trace {
            if let Ok(mut guard) = trace.lock() {
                guard.push("textures_dropped");
            }
        }
    }
}

/// Tier 1 deterministic OpenXR frame driver for headless CI and desktop GPU tests.
pub struct FakeOpenXrDriver {
    pub session_state: OpenXrSessionState,
    pub swapchain_len: u32,
    pub has_depth_swapchain: bool,
    pub should_render: bool,
    pub refresh_period_ns: i64,
    next_token: u64,
    waited_token: Option<u64>,
    in_frame: bool,
    acquired: bool,
    next_image_idx: u32,
    pub completed_frames: u64,
    pub rendered_frames: u64,
    pub skipped_render_frames: u64,
    pub drop_trace: Option<Arc<Mutex<Vec<&'static str>>>>,
}

impl FakeOpenXrDriver {
    pub fn new(swapchain_len: u32, has_depth_swapchain: bool) -> Self {
        Self {
            session_state: OpenXrSessionState::Focused,
            swapchain_len: swapchain_len.max(1),
            has_depth_swapchain,
            should_render: true,
            refresh_period_ns: 11_111_111, // 90 Hz
            next_token: 1,
            waited_token: None,
            in_frame: false,
            acquired: false,
            next_image_idx: 0,
            completed_frames: 0,
            rendered_frames: 0,
            skipped_render_frames: 0,
            drop_trace: None,
        }
    }

    pub fn with_drop_trace(mut self, trace: Arc<Mutex<Vec<&'static str>>>) -> Self {
        self.drop_trace = Some(trace);
        self
    }
}

impl OpenXrFrameDriver for FakeOpenXrDriver {
    fn wait_frame(&mut self) -> Result<OpenXrWaitedFrame, OpenXrError> {
        match self.session_state {
            OpenXrSessionState::Synchronized
            | OpenXrSessionState::Visible
            | OpenXrSessionState::Focused => {}
            other => return Err(OpenXrError::SessionNotRunning(other)),
        }
        let token = self.next_token;
        self.next_token = self.next_token.wrapping_add(1);
        self.waited_token = Some(token);
        let should_render =
            self.should_render && matches!(self.session_state, OpenXrSessionState::Visible | OpenXrSessionState::Focused);
        Ok(OpenXrWaitedFrame {
            frame_token: token,
            predicted_display_time_ns: (token as i64) * self.refresh_period_ns,
            predicted_display_period_ns: self.refresh_period_ns,
            should_render,
            session_state: self.session_state,
        })
    }

    fn begin_frame(&mut self, frame_token: u64) -> Result<(), OpenXrError> {
        let expected = self.waited_token.unwrap_or(0);
        if expected == 0 || frame_token != expected {
            return Err(OpenXrError::FrameTokenMismatch {
                expected,
                got: frame_token,
            });
        }
        self.in_frame = true;
        Ok(())
    }

    fn acquire_projection_images(&mut self) -> Result<(u32, Option<u32>), OpenXrError> {
        if !self.in_frame {
            return Err(OpenXrError::SwapchainAcquireFailed(
                "acquire_projection_images called outside begin_frame/end_frame".to_owned(),
            ));
        }
        if self.acquired {
            return Err(OpenXrError::SwapchainAcquireFailed(
                "projection swapchain image already acquired".to_owned(),
            ));
        }
        let idx = self.next_image_idx % self.swapchain_len;
        self.next_image_idx = self.next_image_idx.wrapping_add(1);
        self.acquired = true;
        let depth_idx = if self.has_depth_swapchain { Some(idx) } else { None };
        Ok((idx, depth_idx))
    }

    fn release_projection_images(&mut self) -> Result<(), OpenXrError> {
        if !self.acquired {
            return Err(OpenXrError::SwapchainAcquireFailed(
                "release_projection_images called without an acquired image".to_owned(),
            ));
        }
        self.acquired = false;
        Ok(())
    }

    fn end_frame(&mut self, submit: &OpenXrFrameSubmitDesc) -> Result<(), OpenXrError> {
        let expected = self.waited_token.unwrap_or(0);
        if !self.in_frame || submit.frame_token != expected {
            return Err(OpenXrError::FrameTokenMismatch {
                expected,
                got: submit.frame_token,
            });
        }
        if self.acquired {
            return Err(OpenXrError::SwapchainAcquireFailed(
                "end_frame called while swapchain image is still acquired".to_owned(),
            ));
        }
        self.in_frame = false;
        self.waited_token = None;
        self.completed_frames += 1;
        if submit.should_render {
            self.rendered_frames += 1;
        } else {
            self.skipped_render_frames += 1;
        }
        Ok(())
    }
}

impl Drop for FakeOpenXrDriver {
    fn drop(&mut self) {
        if let Some(ref trace) = self.drop_trace {
            if let Ok(mut guard) = trace.lock() {
                guard.push("driver_dropped");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::WgpuKernelExecutor;
    use forgeax_render_kernel_core::planner::{PHYS_BEGIN_RENDER_PASS, PHYS_END_RENDER_PASS};
    use forgeax_render_kernel_core::pso::SURFACE_SWAPCHAIN_HANDLE;

    const LOAD_OP_CLEAR: u32 = 0;
    const STORE_OP_STORE: u32 = 0;

    fn cmd_header(opcode: u16, word_len: usize) -> u32 {
        (((word_len as u32) & 0xFFFF) << 16) | (opcode as u32)
    }

    fn make_clear_surface_stream(rgba: [f32; 4]) -> Vec<u32> {
        // PHYS_BEGIN_RENDER_PASS: [hdr, flags, counts(color=1, hasDepth=0), color0(8 words)]
        // color0: [tex_h, resolve_h, mip_layer, load_op | (store_op << 8), r, g, b, a]
        let mut cmds = Vec::new();
        let word_len = 3 + 8;
        cmds.push(cmd_header(PHYS_BEGIN_RENDER_PASS, word_len));
        cmds.push(0); // flags
        cmds.push(1); // 1 color attachment, no depth
        cmds.push(SURFACE_SWAPCHAIN_HANDLE);
        cmds.push(0); // no resolve target
        cmds.push(0); // mip = 0, layer = 0
        let ls = (LOAD_OP_CLEAR & 0xFF) | ((STORE_OP_STORE & 0xFF) << 8);
        cmds.push(ls);
        cmds.push(rgba[0].to_bits());
        cmds.push(rgba[1].to_bits());
        cmds.push(rgba[2].to_bits());
        cmds.push(rgba[3].to_bits());
        cmds.push(cmd_header(PHYS_END_RENDER_PASS, 1));
        cmds
    }

    fn create_test_device() -> Option<(wgpu::Adapter, wgpu::Device, wgpu::Queue)> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: None,
            force_fallback_adapter: false,
            ..Default::default()
        }))
        .ok()?;
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("openxr-phase0-test"),
            required_features: wgpu::Features::empty(),
            required_limits: adapter.limits(),
            ..Default::default()
        }))
        .ok()?;
        Some((adapter, device, queue))
    }

    #[test]
    fn drop_order_releases_textures_before_driver() {
        let Some((adapter, device, queue)) = create_test_device() else {
            return;
        };
        let trace = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let driver = FakeOpenXrDriver::new(2, true).with_drop_trace(Arc::clone(&trace));
        let xr = OpenXrPresentationState::new_simulated(
            &device,
            64,
            64,
            wgpu::TextureFormat::Rgba8Unorm,
            Some(wgpu::TextureFormat::Depth32Float),
            2,
            driver,
        );
        let exec = WgpuKernelExecutor::from_external_device(Some(adapter), device, queue, Some(xr))
            .expect("from_external_device should succeed");
        drop(exec);
        let events = trace.lock().unwrap().clone();
        assert_eq!(events, vec!["textures_dropped", "driver_dropped"]);
    }

    #[test]
    fn frame_token_mismatch_fails_closed_without_rendering() {
        let Some((adapter, device, queue)) = create_test_device() else {
            return;
        };
        let driver = FakeOpenXrDriver::new(2, false);
        let xr = OpenXrPresentationState::new_simulated(
            &device,
            64,
            64,
            wgpu::TextureFormat::Rgba8Unorm,
            None,
            2,
            driver,
        );
        let mut exec =
            WgpuKernelExecutor::from_external_device(Some(adapter), device, queue, Some(xr))
                .expect("from_external_device should succeed");
        let waited = exec.wait_openxr_frame().expect("wait_frame");
        let left = make_clear_surface_stream([0.0, 1.0, 1.0, 1.0]);
        let right = make_clear_surface_stream([1.0, 0.0, 1.0, 1.0]);
        let err = exec
            .execute_openxr_eye_streams(
                waited.frame_token + 99,
                waited.predicted_display_time_ns,
                true,
                (&left, &[]),
                (&right, &[]),
            )
            .expect_err("mismatched token must fail closed");
        assert!(format!("{err}").contains("xr-frame-token-mismatch"));
        assert_eq!(exec.surface_presents(), 0);
    }

    #[test]
    fn should_render_false_pairs_begin_and_end_without_acquiring() {
        let Some((adapter, device, queue)) = create_test_device() else {
            return;
        };
        let mut driver = FakeOpenXrDriver::new(2, false);
        driver.should_render = false;
        let xr = OpenXrPresentationState::new_simulated(
            &device,
            64,
            64,
            wgpu::TextureFormat::Rgba8Unorm,
            None,
            2,
            driver,
        );
        let mut exec =
            WgpuKernelExecutor::from_external_device(Some(adapter), device, queue, Some(xr))
                .expect("from_external_device should succeed");
        let waited = exec.wait_openxr_frame().expect("wait_frame");
        assert!(!waited.should_render);
        let out = exec
            .execute_openxr_eye_streams(
                waited.frame_token,
                waited.predicted_display_time_ns,
                waited.should_render,
                (&[], &[]),
                (&[], &[]),
            )
            .expect("empty frame pair must succeed");
        assert!(!out.rendered);
        assert_eq!(out.color_image_index, None);
    }

    #[test]
    fn dual_eye_gpu_render_writes_distinct_array_layers_without_crosstalk() {
        let Some((adapter, device, queue)) = create_test_device() else {
            return;
        };
        let driver = FakeOpenXrDriver::new(2, false);
        let xr = OpenXrPresentationState::new_simulated(
            &device,
            64,
            64,
            wgpu::TextureFormat::Rgba8Unorm,
            None,
            2,
            driver,
        );
        let mut exec =
            WgpuKernelExecutor::from_external_device(Some(adapter), device, queue, Some(xr))
                .expect("from_external_device should succeed");
        let waited = exec.wait_openxr_frame().expect("wait_frame");
        // Left eye = cyan (0, 255, 255, 255), Right eye = magenta (255, 0, 255, 255)
        let left = make_clear_surface_stream([0.0, 1.0, 1.0, 1.0]);
        let right = make_clear_surface_stream([1.0, 0.0, 1.0, 1.0]);
        let out = exec
            .execute_openxr_eye_streams(
                waited.frame_token,
                waited.predicted_display_time_ns,
                true,
                (&left, &[]),
                (&right, &[]),
            )
            .expect("dual-eye execution should succeed");
        assert!(out.rendered);
        let img_idx = out.color_image_index.expect("acquired swapchain image");
        assert_eq!(exec.surface_presents(), 1);

        let left_px = exec
            .readback_openxr_eye_rgba(img_idx, 0)
            .expect("left eye readback");
        let right_px = exec
            .readback_openxr_eye_rgba(img_idx, 1)
            .expect("right eye readback");
        // Center pixel verification: zero crosstalk between array layer 0 and array layer 1
        let center = (32 * 64 + 32) * 4;
        assert_eq!(&left_px[center..center + 4], &[0, 255, 255, 255]);
        assert_eq!(&right_px[center..center + 4], &[255, 0, 255, 255]);
    }
}
