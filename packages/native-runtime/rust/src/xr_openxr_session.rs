//! Real OpenXR 1.1 session, 2-layer `D2Array` swapchain, and `OpenXrFrameDriver`
//! implementation for Android / Linux Vulkan hosts (`feature = "openxr-vulkan"`).
//!
//! Ownership & destruction invariants:
//! - `OpenXrPresentationState` owns all wrapped `wgpu::Texture` / `TextureView`
//!   handles and clears them in its `Drop` BEFORE dropping `Box<dyn OpenXrFrameDriver>`.
//! - `NativeOpenXrFrameDriver::drop` then destroys swapchains, reference spaces,
//!   and the `XrSession` before `OpenXrVulkanTakeover::drop` destroys `XrInstance`.
//! - Every `wait_frame()` increments a monotonic `frame_token`; `begin_frame()` and
//!   `end_frame()` enforce strict equality (`OpenXrError::FrameTokenMismatch`).

use crate::xr_openxr_abi::*;
use std::ffi::c_void;

pub const XR_REFERENCE_SPACE_TYPE_VIEW: u32 = 1;
pub const XR_REFERENCE_SPACE_TYPE_LOCAL: u32 = 2;
pub const XR_REFERENCE_SPACE_TYPE_STAGE: u32 = 3;
pub const XR_REFERENCE_SPACE_TYPE_LOCAL_FLOOR: u32 = 1_000_426_000;

pub const XR_TYPE_SESSION_BEGIN_INFO: XrStructureType = 10;
pub const XR_TYPE_SWAPCHAIN_IMAGE_ACQUIRE_INFO: XrStructureType = 55;
pub const XR_TYPE_SWAPCHAIN_IMAGE_WAIT_INFO: XrStructureType = 56;
pub const XR_TYPE_SWAPCHAIN_IMAGE_RELEASE_INFO: XrStructureType = 57;
pub const XR_TYPE_REFERENCE_SPACE_CREATE_INFO: XrStructureType = 37;
pub const XR_TYPE_VIEW_CONFIGURATION_VIEW: XrStructureType = 41;
pub const XR_TYPE_VIEW_STATE: XrStructureType = 11;
pub const XR_TYPE_EVENT_DATA_BUFFER: XrStructureType = 16;
pub const XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED: XrStructureType = 18;

pub const XR_INFINITE_DURATION: XrDuration = 0x7FFF_FFFF_FFFF_FFFF;

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSessionCreateInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub create_flags: XrFlags64,
    pub system_id: XrSystemId,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSessionBeginInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub primary_view_configuration_type: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrReferenceSpaceCreateInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub reference_space_type: u32,
    pub pose_in_reference_space: XrPosef,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrViewConfigurationView {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub recommended_image_rect_width: u32,
    pub max_image_rect_width: u32,
    pub recommended_image_rect_height: u32,
    pub max_image_rect_height: u32,
    pub recommended_swapchain_sample_count: u32,
    pub max_swapchain_sample_count: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSwapchainImageAcquireInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSwapchainImageWaitInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub timeout: XrDuration,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSwapchainImageReleaseInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrFrameWaitInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrFrameBeginInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrFrameEndInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub display_time: XrTime,
    pub environment_blend_mode: u32,
    pub layer_count: u32,
    pub layers: *const *const c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrViewLocateInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub view_configuration_type: u32,
    pub display_time: XrTime,
    pub space: XrSpace,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrViewState {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub view_state_flags: XrFlags64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrView {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub pose: XrPosef,
    pub fov: XrFovf,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct XrEventDataBuffer {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub varying: [u8; 4000],
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrEventDataSessionStateChanged {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub session: XrSession,
    pub state: u32,
    pub time: XrTime,
}

pub fn identity_pose() -> XrPosef {
    XrPosef {
        orientation: XrQuaternionf {
            x: 0.0,
            y: 0.0,
            z: 0.0,
            w: 1.0,
        },
        position: XrVector3f {
            x: 0.0,
            y: 0.0,
            z: 0.0,
        },
    }
}

/// Real-time polled state of one OpenXR 1.1 motion controller (left = 0, right = 1).
#[derive(Clone, Copy, Debug, Default)]
pub struct OpenXrControllerState {
    pub active: bool,
    pub pose_valid: bool,
    pub pose: XrPosef,
    pub trigger: f32,
    pub squeeze: f32,
    pub thumbstick: [f32; 2],
    pub primary_click: bool,
    pub secondary_click: bool,
}

/// Real-time polled state of one `XR_EXT_hand_tracking` hand (26 joints).
#[derive(Clone, Copy, Debug)]
pub struct OpenXrHandState {
    pub active: bool,
    pub valid_joints: u32,
    pub pinch_distance_m: f32,
    pub pinch_strength: f32,
    pub is_pinching: bool,
    pub pinch_point: [f32; 3],
    pub joints: [XrHandJointLocationEXT; XR_HAND_JOINT_COUNT_EXT],
}

impl Default for OpenXrHandState {
    fn default() -> Self {
        Self {
            active: false,
            valid_joints: 0,
            pinch_distance_m: 1.0,
            pinch_strength: 0.0,
            is_pinching: false,
            pinch_point: [0.0, 0.0, 0.0],
            joints: [XrHandJointLocationEXT::default(); XR_HAND_JOINT_COUNT_EXT],
        }
    }
}

/// One-shot haptic vibration pulse request queued for a controller hand (`0 = left`, `1 = right`).
#[derive(Clone, Copy, Debug)]
pub struct OpenXrHapticPulse {
    pub amplitude: f32,
    pub duration_ns: i64,
    pub frequency_hz: f32,
}

/// Combined per-frame OpenXR controller + hand input snapshot (zero heap allocations).
#[derive(Clone, Copy, Debug, Default)]
pub struct OpenXrInputSnapshot {
    pub action_set_attached: bool,
    pub hand_tracking_enabled: bool,
    pub controllers: [OpenXrControllerState; 2],
    pub hands: [OpenXrHandState; 2],
}

/// Computes thumb-tip (joint 5) to index-tip (joint 10) pinch distance & normalized
/// pinch strength (`0.0..=1.0`, engage `< 2.2cm`, release `> 3.6cm` with hysteresis)
/// plus the 3D midpoint between both fingertips.
pub fn compute_hand_pinch_hysteresis(
    joints: &[XrHandJointLocationEXT; XR_HAND_JOINT_COUNT_EXT],
    was_pinching: bool,
) -> (f32, f32, bool, [f32; 3]) {
    // Khronos XrHandJointEXT indices: THUMB_TIP = 5, INDEX_TIP = 10
    const THUMB_TIP: usize = 5;
    const INDEX_TIP: usize = 10;
    let valid_mask = XR_SPACE_LOCATION_POSITION_VALID_BIT;
    if (joints[THUMB_TIP].location_flags & valid_mask) == 0
        || (joints[INDEX_TIP].location_flags & valid_mask) == 0
    {
        return (1.0, 0.0, false, [0.0, 0.0, 0.0]);
    }
    let a = joints[THUMB_TIP].pose.position;
    let b = joints[INDEX_TIP].pose.position;
    let dx = a.x - b.x;
    let dy = a.y - b.y;
    let dz = a.z - b.z;
    let dist = (dx * dx + dy * dy + dz * dz).sqrt();
    let strength = ((0.055 - dist) / (0.055 - 0.015)).clamp(0.0, 1.0);
    let pinching = if was_pinching {
        dist < 0.036
    } else {
        dist < 0.022
    };
    let midpoint = [
        0.5 * (a.x + b.x),
        0.5 * (a.y + b.y),
        0.5 * (a.z + b.z),
    ];
    (dist, strength, pinching, midpoint)
}

/// Stateless pinch helper (equivalent to `compute_hand_pinch_hysteresis(joints, false)`).
pub fn compute_hand_pinch(
    joints: &[XrHandJointLocationEXT; XR_HAND_JOINT_COUNT_EXT],
) -> (f32, f32, bool) {
    let (dist, strength, pinching, _) = compute_hand_pinch_hysteresis(joints, false);
    (dist, strength, pinching)
}

/// Configuration for a real OpenXR compositor `XrCompositionLayerQuad` UI layer.
#[derive(Clone, Copy, Debug)]
pub struct OpenXrQuadLayerConfig {
    pub width: u32,
    pub height: u32,
    pub head_locked: bool,
    pub pose: XrPosef,
    pub size: XrExtent2Df,
}

/// Builds a Khronos `XR_KHR_composition_layer_depth` Reverse-Z descriptor.
///
/// Per OpenXR 1.1 spec, `min_depth` (0.0) maps to `near_z` and `max_depth` (1.0)
/// maps to `far_z`. For Reverse-Z (`1.0 = near_m`, `0.0 = far_m`), `near_z` must
/// hold `far_m` and `far_z` must hold `near_m` (`near_z > far_z`).
pub fn reverse_z_depth_layer_info(
    swapchain: XrSwapchain,
    rect: XrRect2Di,
    eye: u32,
    near_m: f32,
    far_m: f32,
) -> XrCompositionLayerDepthInfoKHR {
    XrCompositionLayerDepthInfoKHR {
        ty: XR_TYPE_COMPOSITION_LAYER_DEPTH_INFO_KHR,
        next: std::ptr::null(),
        sub_image: XrSwapchainSubImage {
            swapchain,
            image_rect: rect,
            image_array_index: eye,
        },
        min_depth: 0.0,
        max_depth: 1.0,
        near_z: far_m,
        far_z: near_m,
    }
}

/// Selects a valid OpenXR `XrEnvironmentBlendMode` from runtime-enumerated modes.
///
/// When `XR_FB_passthrough` is actively providing an underlay passthrough layer,
/// `OPAQUE` remains valid because the compositor blends the projection layer over
/// the passthrough layer via `XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT`.
/// Otherwise, requesting passthrough prefers `ALPHA_BLEND`, then `ADDITIVE`,
/// falling back cleanly to `OPAQUE` when the runtime advertises VR-only modes.
pub fn negotiate_blend_mode(
    supported_modes: &[u32],
    passthrough_requested: bool,
    fb_passthrough_active: bool,
) -> u32 {
    if passthrough_requested && !fb_passthrough_active {
        if supported_modes.contains(&XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND) {
            return XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND;
        }
        if supported_modes.contains(&XR_ENVIRONMENT_BLEND_MODE_ADDITIVE) {
            return XR_ENVIRONMENT_BLEND_MODE_ADDITIVE;
        }
    }
    if supported_modes.contains(&XR_ENVIRONMENT_BLEND_MODE_OPAQUE) || supported_modes.is_empty() {
        XR_ENVIRONMENT_BLEND_MODE_OPAQUE
    } else {
        supported_modes[0]
    }
}

/// Zero-allocation per-frame runtime telemetry for Tier 2 / Tier 3 diagnostics.
#[derive(Clone, Copy, Debug, Default)]
pub struct OpenXrFrameTelemetry {
    pub frames_submitted: u64,
    pub multiview_enabled: bool,
    pub depth_layer_active: bool,
    pub depth_layer_submitted: bool,
    pub quad_layer_active: bool,
    pub quad_rerasters: u64,
    pub quad_skips: u64,
    pub last_wait_frame_us: u64,
    pub last_locate_input_us: u64,
    pub last_cpu_record_us: u64,
    pub last_end_frame_us: u64,
    pub last_frame_interval_us: u64,
    pub predicted_period_us: u64,
    pub missed_period_count: u64,
    pub last_locate_rc: i32,
    pub last_view_state_flags: u64,
    pub last_end_frame_rc: i32,
    pub last_layer_count: u32,
    pub refresh_rate_hz: f32,
    pub foveation_level: u32,
    pub haptics_sent: u64,
    pub passthrough_supported: bool,
    pub passthrough_active: bool,
    pub active_blend_mode: u32,
}

impl OpenXrFrameTelemetry {
    pub fn record_frame_interval(&mut self, interval_us: u64, predicted_period_ns: i64) {
        self.last_frame_interval_us = interval_us;
        let period_us = (predicted_period_ns.max(1) as u64) / 1000;
        self.predicted_period_us = period_us;
        if self.frames_submitted > 2 && period_us > 0 && interval_us > (period_us * 3) / 2 {
            self.missed_period_count += 1;
        }
    }
}

#[allow(dead_code)]
fn copy_fixed_str<const N: usize>(src: &str) -> [u8; N] {
    let mut out = [0u8; N];
    let bytes = src.as_bytes();
    let len = bytes.len().min(N.saturating_sub(1));
    out[..len].copy_from_slice(&bytes[..len]);
    out
}

#[cfg(all(
    feature = "openxr-vulkan",
    any(target_os = "android", target_os = "linux")
))]
pub mod native_driver {
    use super::*;
    use crate::xr_openxr_abi::vulkan_takeover::{OpenXrVulkanTakeover, PfnXrGetInstanceProcAddr};
    use ash::vk;
    use forgeax_render_kernel_wgpu::xr_presentation::{
        OpenXrError, OpenXrFrameDriver, OpenXrFrameSubmitDesc, OpenXrPresentationState,
        OpenXrSessionState, OpenXrSwapchainImage, OpenXrWaitedFrame,
    };
    use parking_lot::Mutex;
    use std::collections::HashMap;
    use std::ffi::{c_char, CString};
    use std::sync::Arc;
    use std::time::Instant;

    /// Shared live runtime handles exposed to the renderer / ECS host without
    /// breaking `OpenXrPresentationState`'s strict swapchain drop order.
    pub struct OpenXrLiveBridge {
        pub multiview_enabled: bool,
        pub views: Arc<Mutex<[XrView; 2]>>,
        pub input: Arc<Mutex<OpenXrInputSnapshot>>,
        pub telemetry: Arc<Mutex<OpenXrFrameTelemetry>>,
        pub pending_quad_rgba: Arc<Mutex<Option<Vec<u8>>>>,
        pub pending_haptics: Arc<Mutex<[Option<OpenXrHapticPulse>; 2]>>,
        pub requested_passthrough: Arc<Mutex<bool>>,
    }

    impl OpenXrLiveBridge {
        /// Queues an RGBA8 UI quad buffer for dirty-only upload on the next frame.
        /// Static frames never call this, keeping `quad_rerasters` constant.
        pub fn submit_quad_rgba(&self, rgba: Vec<u8>) {
            *self.pending_quad_rgba.lock() = Some(rgba);
        }

        /// Queues a short haptic vibration pulse on controller hand (`0 = left`, `1 = right`).
        pub fn pulse_haptic(&self, hand: usize, amplitude: f32, duration_ms: u32, frequency_hz: f32) {
            if hand < 2 {
                self.pending_haptics.lock()[hand] = Some(OpenXrHapticPulse {
                    amplitude: amplitude.clamp(0.0, 1.0),
                    duration_ns: i64::from(duration_ms.max(1)) * 1_000_000,
                    frequency_hz: frequency_hz.max(0.0),
                });
            }
        }

        /// Toggles vendor-neutral MR passthrough (uses `XR_FB_passthrough` or `ALPHA_BLEND`).
        pub fn set_passthrough(&self, enabled: bool) {
            *self.requested_passthrough.lock() = enabled;
        }
    }

    type PfnXrCreateSession =
        unsafe extern "C" fn(XrInstance, *const XrSessionCreateInfo, *mut XrSession) -> XrResult;
    type PfnXrDestroySession = unsafe extern "C" fn(XrSession) -> XrResult;
    type PfnXrBeginSession =
        unsafe extern "C" fn(XrSession, *const XrSessionBeginInfo) -> XrResult;
    type PfnXrEndSession = unsafe extern "C" fn(XrSession) -> XrResult;
    type PfnXrCreateReferenceSpace = unsafe extern "C" fn(
        XrSession,
        *const XrReferenceSpaceCreateInfo,
        *mut XrSpace,
    ) -> XrResult;
    type PfnXrDestroySpace = unsafe extern "C" fn(XrSpace) -> XrResult;
    type PfnXrEnumerateViewConfigurationViews = unsafe extern "C" fn(
        XrInstance,
        XrSystemId,
        u32,
        u32,
        *mut u32,
        *mut XrViewConfigurationView,
    ) -> XrResult;
    type PfnXrCreateSwapchain =
        unsafe extern "C" fn(XrSession, *const XrSwapchainCreateInfo, *mut XrSwapchain) -> XrResult;
    type PfnXrEnumerateSwapchainFormats =
        unsafe extern "C" fn(XrSession, u32, *mut u32, *mut i64) -> XrResult;
    type PfnXrDestroySwapchain = unsafe extern "C" fn(XrSwapchain) -> XrResult;
    type PfnXrEnumerateSwapchainImages =
        unsafe extern "C" fn(XrSwapchain, u32, *mut u32, *mut c_void) -> XrResult;
    type PfnXrAcquireSwapchainImage = unsafe extern "C" fn(
        XrSwapchain,
        *const XrSwapchainImageAcquireInfo,
        *mut u32,
    ) -> XrResult;
    type PfnXrWaitSwapchainImage =
        unsafe extern "C" fn(XrSwapchain, *const XrSwapchainImageWaitInfo) -> XrResult;
    type PfnXrReleaseSwapchainImage =
        unsafe extern "C" fn(XrSwapchain, *const XrSwapchainImageReleaseInfo) -> XrResult;
    type PfnXrWaitFrame =
        unsafe extern "C" fn(XrSession, *const XrFrameWaitInfo, *mut XrFrameState) -> XrResult;
    type PfnXrBeginFrame = unsafe extern "C" fn(XrSession, *const XrFrameBeginInfo) -> XrResult;
    type PfnXrEndFrame = unsafe extern "C" fn(XrSession, *const XrFrameEndInfo) -> XrResult;
    type PfnXrLocateViews = unsafe extern "C" fn(
        XrSession,
        *const XrViewLocateInfo,
        *mut XrViewState,
        u32,
        *mut u32,
        *mut XrView,
    ) -> XrResult;
    type PfnXrPollEvent = unsafe extern "C" fn(XrInstance, *mut XrEventDataBuffer) -> XrResult;
    type PfnXrStringToPath =
        unsafe extern "C" fn(XrInstance, *const c_char, *mut XrPath) -> XrResult;
    type PfnXrCreateActionSet = unsafe extern "C" fn(
        XrInstance,
        *const XrActionSetCreateInfo,
        *mut XrActionSet,
    ) -> XrResult;
    type PfnXrDestroyActionSet = unsafe extern "C" fn(XrActionSet) -> XrResult;
    type PfnXrCreateAction =
        unsafe extern "C" fn(XrActionSet, *const XrActionCreateInfo, *mut XrAction) -> XrResult;
    type PfnXrDestroyAction = unsafe extern "C" fn(XrAction) -> XrResult;
    type PfnXrSuggestInteractionProfileBindings =
        unsafe extern "C" fn(XrInstance, *const XrInteractionProfileSuggestedBinding) -> XrResult;
    type PfnXrAttachSessionActionSets =
        unsafe extern "C" fn(XrSession, *const XrSessionActionSetsAttachInfo) -> XrResult;
    type PfnXrCreateActionSpace =
        unsafe extern "C" fn(XrSession, *const XrActionSpaceCreateInfo, *mut XrSpace) -> XrResult;
    type PfnXrSyncActions = unsafe extern "C" fn(XrSession, *const XrActionsSyncInfo) -> XrResult;
    type PfnXrGetActionStateBoolean = unsafe extern "C" fn(
        XrSession,
        *const XrActionStateGetInfo,
        *mut XrActionStateBoolean,
    ) -> XrResult;
    type PfnXrGetActionStateFloat = unsafe extern "C" fn(
        XrSession,
        *const XrActionStateGetInfo,
        *mut XrActionStateFloat,
    ) -> XrResult;
    type PfnXrGetActionStateVector2f = unsafe extern "C" fn(
        XrSession,
        *const XrActionStateGetInfo,
        *mut XrActionStateVector2f,
    ) -> XrResult;
    type PfnXrLocateSpace =
        unsafe extern "C" fn(XrSpace, XrSpace, XrTime, *mut XrSpaceLocation) -> XrResult;
    type PfnXrCreateHandTrackerEXT = unsafe extern "C" fn(
        XrSession,
        *const XrHandTrackerCreateInfoEXT,
        *mut XrHandTrackerEXT,
    ) -> XrResult;
    type PfnXrDestroyHandTrackerEXT = unsafe extern "C" fn(XrHandTrackerEXT) -> XrResult;
    type PfnXrLocateHandJointsEXT = unsafe extern "C" fn(
        XrHandTrackerEXT,
        *const XrHandJointsLocateInfoEXT,
        *mut XrHandJointLocationsEXT,
    ) -> XrResult;
    type PfnXrApplyHapticFeedback = unsafe extern "C" fn(
        XrSession,
        *const XrHapticActionInfo,
        *const c_void,
    ) -> XrResult;
    type PfnXrEnumerateDisplayRefreshRatesFB =
        unsafe extern "C" fn(XrSession, u32, *mut u32, *mut f32) -> XrResult;
    type PfnXrGetDisplayRefreshRateFB = unsafe extern "C" fn(XrSession, *mut f32) -> XrResult;
    type PfnXrRequestDisplayRefreshRateFB = unsafe extern "C" fn(XrSession, f32) -> XrResult;
    type PfnXrCreateFoveationProfileFB = unsafe extern "C" fn(
        XrSession,
        *const XrFoveationProfileCreateInfoFB,
        *mut XrFoveationProfileFB,
    ) -> XrResult;
    type PfnXrDestroyFoveationProfileFB =
        unsafe extern "C" fn(XrFoveationProfileFB) -> XrResult;
    type PfnXrUpdateSwapchainFB =
        unsafe extern "C" fn(XrSwapchain, *const c_void) -> XrResult;
    type PfnXrEnumerateEnvironmentBlendModes = unsafe extern "C" fn(
        XrInstance,
        XrSystemId,
        u32,
        u32,
        *mut u32,
        *mut u32,
    ) -> XrResult;
    type PfnXrCreatePassthroughFB = unsafe extern "C" fn(
        XrSession,
        *const XrPassthroughCreateInfoFB,
        *mut XrPassthroughFB,
    ) -> XrResult;
    type PfnXrDestroyPassthroughFB = unsafe extern "C" fn(XrPassthroughFB) -> XrResult;
    type PfnXrPassthroughStartFB = unsafe extern "C" fn(XrPassthroughFB) -> XrResult;
    type PfnXrPassthroughPauseFB = unsafe extern "C" fn(XrPassthroughFB) -> XrResult;
    type PfnXrCreatePassthroughLayerFB = unsafe extern "C" fn(
        XrSession,
        *const XrPassthroughLayerCreateInfoFB,
        *mut XrPassthroughLayerFB,
    ) -> XrResult;
    type PfnXrDestroyPassthroughLayerFB = unsafe extern "C" fn(XrPassthroughLayerFB) -> XrResult;
    type PfnXrPassthroughLayerResumeFB = unsafe extern "C" fn(XrPassthroughLayerFB) -> XrResult;
    type PfnXrPassthroughLayerPauseFB = unsafe extern "C" fn(XrPassthroughLayerFB) -> XrResult;

    struct XrPassthroughHandles {
        passthrough: XrPassthroughFB,
        layer: XrPassthroughLayerFB,
        running: bool,
        start_pt: PfnXrPassthroughStartFB,
        pause_pt: PfnXrPassthroughPauseFB,
        resume_layer: PfnXrPassthroughLayerResumeFB,
        pause_layer: PfnXrPassthroughLayerPauseFB,
        destroy_layer: PfnXrDestroyPassthroughLayerFB,
        destroy_pt: PfnXrDestroyPassthroughFB,
    }

    struct XrActionHandles {
        action_set: XrActionSet,
        hand_paths: [XrPath; 2],
        aim_action: XrAction,
        aim_spaces: [XrSpace; 2],
        trigger_action: XrAction,
        squeeze_action: XrAction,
        thumbstick_action: XrAction,
        primary_action: XrAction,
        secondary_action: XrAction,
        haptic_action: XrAction,
        destroy_action_set: PfnXrDestroyActionSet,
        destroy_action: PfnXrDestroyAction,
        sync_actions: PfnXrSyncActions,
        get_bool: PfnXrGetActionStateBoolean,
        get_float: PfnXrGetActionStateFloat,
        get_vec2: PfnXrGetActionStateVector2f,
        locate_space: PfnXrLocateSpace,
        apply_haptic: Option<PfnXrApplyHapticFeedback>,
    }

    struct XrFoveationHandle {
        profile: XrFoveationProfileFB,
        destroy_profile: PfnXrDestroyFoveationProfileFB,
    }

    struct XrHandTrackingHandles {
        trackers: [XrHandTrackerEXT; 2],
        locate_joints: PfnXrLocateHandJointsEXT,
        destroy_tracker: PfnXrDestroyHandTrackerEXT,
    }

    struct XrQuadSwapchainRuntime {
        swapchain: XrSwapchain,
        config: OpenXrQuadLayerConfig,
        images: Vec<(wgpu::Texture, wgpu::TextureView)>,
        has_valid_content: bool,
    }

    struct XrSessionFns {
        destroy_session: PfnXrDestroySession,
        begin_session: PfnXrBeginSession,
        end_session: PfnXrEndSession,
        destroy_space: PfnXrDestroySpace,
        destroy_swapchain: PfnXrDestroySwapchain,
        acquire_image: PfnXrAcquireSwapchainImage,
        wait_image: PfnXrWaitSwapchainImage,
        release_image: PfnXrReleaseSwapchainImage,
        wait_frame: PfnXrWaitFrame,
        begin_frame: PfnXrBeginFrame,
        end_frame: PfnXrEndFrame,
        locate_views: PfnXrLocateViews,
        poll_event: PfnXrPollEvent,
    }

    /// Real Khronos OpenXR 1.1 `OpenXrFrameDriver` wired to `WgpuKernelExecutor`.
    pub struct NativeOpenXrFrameDriver {
        takeover: OpenXrVulkanTakeover,
        fns: XrSessionFns,
        session: XrSession,
        app_space: XrSpace,
        view_space: XrSpace,
        color_swapchain: XrSwapchain,
        depth_swapchain: Option<XrSwapchain>,
        quad_runtime: Option<XrQuadSwapchainRuntime>,
        actions: Option<XrActionHandles>,
        hand_tracking: Option<XrHandTrackingHandles>,
        foveation: Option<XrFoveationHandle>,
        passthrough: Option<XrPassthroughHandles>,
        supported_blend_modes: Vec<u32>,
        eye_width: u32,
        eye_height: u32,
        session_state: OpenXrSessionState,
        session_running: bool,
        next_token: u64,
        waited_token: Option<u64>,
        last_views: [XrView; 2],
        last_pinching: [bool; 2],
        shared_views: Arc<Mutex<[XrView; 2]>>,
        shared_input: Arc<Mutex<OpenXrInputSnapshot>>,
        shared_telemetry: Arc<Mutex<OpenXrFrameTelemetry>>,
        pending_quad_rgba: Arc<Mutex<Option<Vec<u8>>>>,
        pending_haptics: Arc<Mutex<[Option<OpenXrHapticPulse>; 2]>>,
        requested_passthrough: Arc<Mutex<bool>>,
        last_frame_instant: Option<Instant>,
    }

    // SAFETY: OpenXR handles are synchronized exclusively through `&mut self` on the render thread.
    unsafe impl Send for NativeOpenXrFrameDriver {}

    fn xr_state_from_u32(v: u32) -> OpenXrSessionState {
        match v {
            1 => OpenXrSessionState::Idle,
            2 => OpenXrSessionState::Ready,
            3 => OpenXrSessionState::Synchronized,
            4 => OpenXrSessionState::Visible,
            5 => OpenXrSessionState::Focused,
            6 => OpenXrSessionState::Stopping,
            7 => OpenXrSessionState::LossPending,
            8 => OpenXrSessionState::Exiting,
            _ => OpenXrSessionState::Idle,
        }
    }

    impl NativeOpenXrFrameDriver {
        /// Creates an OpenXR 1.1 session, reference space, and 2-layer `D2Array`
        /// color (+ optional Reverse-Z depth) swapchains, wrapping all enumerated
        /// `VkImage` handles directly into an `OpenXrPresentationState`.
        pub fn create_presentation(
            takeover: OpenXrVulkanTakeover,
            enable_depth_swapchain: bool,
        ) -> Result<OpenXrPresentationState, String> {
            let (_dev, _queue, state, _views) =
                Self::create_presentation_with_device(takeover, enable_depth_swapchain)?;
            Ok(state)
        }

        /// Creates an OpenXR 1.1 session, reference space, and 2-layer `D2Array`
        /// swapchains, returning clones of the `wgpu::Device` & `wgpu::Queue`
        /// alongside the `OpenXrPresentationState` and shared live stereo views.
        pub fn create_presentation_with_device(
            takeover: OpenXrVulkanTakeover,
            enable_depth_swapchain: bool,
        ) -> Result<
            (
                wgpu::Device,
                wgpu::Queue,
                OpenXrPresentationState,
                Arc<Mutex<[XrView; 2]>>,
            ),
            String,
        > {
            let (dev, queue, state, bridge) =
                Self::create_presentation_with_bridge(takeover, enable_depth_swapchain, None)?;
            Ok((dev, queue, state, bridge.views))
        }

        /// Creates an OpenXR 1.1 session, reference spaces (`LOCAL_FLOOR`/`LOCAL` + `VIEW`),
        /// 2-layer `D2Array` stereo swapchains, optional hardware compositor Quad UI swapchain,
        /// standard Action Sets, and optional `XR_EXT_hand_tracking` trackers.
        pub fn create_presentation_with_bridge(
            takeover: OpenXrVulkanTakeover,
            enable_depth_swapchain: bool,
            ui_quad_config: Option<OpenXrQuadLayerConfig>,
        ) -> Result<
            (
                wgpu::Device,
                wgpu::Queue,
                OpenXrPresentationState,
                OpenXrLiveBridge,
            ),
            String,
        > {
            let device_clone = takeover.wgpu_device.clone();
            let queue_clone = takeover.wgpu_queue.clone();
            let depth_ext_enabled = takeover.discovered_extensions.depth_layer;
            let hand_ext_enabled = takeover.discovered_extensions.hand_tracking;
            let multiview_enabled = takeover.multiview_enabled;
            let get_proc: PfnXrGetInstanceProcAddr = unsafe {
                *takeover
                    .loader
                    .get::<PfnXrGetInstanceProcAddr>(b"xrGetInstanceProcAddr\0")
                    .map_err(|e| format!("xr-vulkan-interop-failed: xrGetInstanceProcAddr: {e}"))?
            };

            macro_rules! load_fn {
                ($name:literal, $ty:ty) => {{
                    let cname = CString::new($name).unwrap();
                    let mut ptr: *const c_void = std::ptr::null();
                    let rc = unsafe { get_proc(takeover.xr_instance, cname.as_ptr(), &mut ptr) };
                    if rc != XR_SUCCESS || ptr.is_null() {
                        return Err(format!("xr-vulkan-interop-failed: missing {} ({rc})", $name));
                    }
                    unsafe { std::mem::transmute::<*const c_void, $ty>(ptr) }
                }};
            }

            let create_session = load_fn!("xrCreateSession", PfnXrCreateSession);
            let destroy_session = load_fn!("xrDestroySession", PfnXrDestroySession);
            let begin_session = load_fn!("xrBeginSession", PfnXrBeginSession);
            let end_session = load_fn!("xrEndSession", PfnXrEndSession);
            let create_ref_space = load_fn!("xrCreateReferenceSpace", PfnXrCreateReferenceSpace);
            let destroy_space = load_fn!("xrDestroySpace", PfnXrDestroySpace);
            let enum_views = load_fn!(
                "xrEnumerateViewConfigurationViews",
                PfnXrEnumerateViewConfigurationViews
            );
            let create_swapchain = load_fn!("xrCreateSwapchain", PfnXrCreateSwapchain);
            let enum_formats = load_fn!(
                "xrEnumerateSwapchainFormats",
                PfnXrEnumerateSwapchainFormats
            );
            let destroy_swapchain = load_fn!("xrDestroySwapchain", PfnXrDestroySwapchain);
            let enum_images = load_fn!("xrEnumerateSwapchainImages", PfnXrEnumerateSwapchainImages);
            let acquire_image = load_fn!("xrAcquireSwapchainImage", PfnXrAcquireSwapchainImage);
            let wait_image = load_fn!("xrWaitSwapchainImage", PfnXrWaitSwapchainImage);
            let release_image = load_fn!("xrReleaseSwapchainImage", PfnXrReleaseSwapchainImage);
            let wait_frame = load_fn!("xrWaitFrame", PfnXrWaitFrame);
            let begin_frame = load_fn!("xrBeginFrame", PfnXrBeginFrame);
            let end_frame = load_fn!("xrEndFrame", PfnXrEndFrame);
            let locate_views = load_fn!("xrLocateViews", PfnXrLocateViews);
            let poll_event = load_fn!("xrPollEvent", PfnXrPollEvent);

            // 1) Create XrSession bound to the wgpu-wrapped Vulkan device & queue.
            let sci = XrSessionCreateInfo {
                ty: XR_TYPE_SESSION_CREATE_INFO,
                next: (&takeover.graphics_binding as *const XrGraphicsBindingVulkan2KHR)
                    .cast::<c_void>(),
                create_flags: 0,
                system_id: takeover.xr_system_id,
            };
            let mut session: XrSession = XR_NULL_HANDLE;
            let rc = unsafe { create_session(takeover.xr_instance, &sci, &mut session) };
            if rc != XR_SUCCESS || session == XR_NULL_HANDLE {
                return Err(format!("xr-vulkan-interop-failed: xrCreateSession failed ({rc})"));
            }

            // 2) Create LOCAL_FLOOR reference space (fallback to LOCAL) + VIEW space for head-locked HUD.
            let mut app_space: XrSpace = XR_NULL_HANDLE;
            let mut rci = XrReferenceSpaceCreateInfo {
                ty: XR_TYPE_REFERENCE_SPACE_CREATE_INFO,
                next: std::ptr::null(),
                reference_space_type: XR_REFERENCE_SPACE_TYPE_LOCAL_FLOOR,
                pose_in_reference_space: identity_pose(),
            };
            let mut space_rc = unsafe { create_ref_space(session, &rci, &mut app_space) };
            if space_rc != XR_SUCCESS {
                rci.reference_space_type = XR_REFERENCE_SPACE_TYPE_LOCAL;
                space_rc = unsafe { create_ref_space(session, &rci, &mut app_space) };
            }
            if space_rc != XR_SUCCESS || app_space == XR_NULL_HANDLE {
                unsafe { let _ = destroy_session(session); }
                return Err(format!(
                    "xr-vulkan-interop-failed: xrCreateReferenceSpace failed ({space_rc})"
                ));
            }
            let mut view_space: XrSpace = XR_NULL_HANDLE;
            let vrci = XrReferenceSpaceCreateInfo {
                ty: XR_TYPE_REFERENCE_SPACE_CREATE_INFO,
                next: std::ptr::null(),
                reference_space_type: XR_REFERENCE_SPACE_TYPE_VIEW,
                pose_in_reference_space: identity_pose(),
            };
            let _ = unsafe { create_ref_space(session, &vrci, &mut view_space) };

            // 3) Query recommended stereo eye dimensions.
            let mut view_count = 0u32;
            let _ = unsafe {
                enum_views(
                    takeover.xr_instance,
                    takeover.xr_system_id,
                    XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO,
                    0,
                    &mut view_count,
                    std::ptr::null_mut(),
                )
            };
            let mut view_configs = vec![
                XrViewConfigurationView {
                    ty: XR_TYPE_VIEW_CONFIGURATION_VIEW,
                    next: std::ptr::null_mut(),
                    recommended_image_rect_width: 1920,
                    max_image_rect_width: 4096,
                    recommended_image_rect_height: 1920,
                    max_image_rect_height: 4096,
                    recommended_swapchain_sample_count: 1,
                    max_swapchain_sample_count: 4,
                };
                view_count.max(2) as usize
            ];
            let _ = unsafe {
                enum_views(
                    takeover.xr_instance,
                    takeover.xr_system_id,
                    XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO,
                    view_configs.len() as u32,
                    &mut view_count,
                    view_configs.as_mut_ptr(),
                )
            };
            let eye_width = view_configs[0].recommended_image_rect_width.max(1);
            let eye_height = view_configs[0].recommended_image_rect_height.max(1);

            // 3.5) Query runtime-supported Vulkan swapchain formats.
            let mut fmt_count = 0u32;
            let _ = unsafe { enum_formats(session, 0, &mut fmt_count, std::ptr::null_mut()) };
            let mut supported_formats = vec![0i64; fmt_count as usize];
            if fmt_count > 0 {
                let _ = unsafe {
                    enum_formats(
                        session,
                        fmt_count,
                        &mut fmt_count,
                        supported_formats.as_mut_ptr(),
                    )
                };
            }
            let (vk_color_fmt, color_fmt) = if supported_formats
                .contains(&i64::from(vk::Format::R8G8B8A8_SRGB.as_raw()))
                || supported_formats.is_empty()
            {
                (vk::Format::R8G8B8A8_SRGB, wgpu::TextureFormat::Rgba8UnormSrgb)
            } else if supported_formats.contains(&i64::from(vk::Format::B8G8R8A8_SRGB.as_raw())) {
                (vk::Format::B8G8R8A8_SRGB, wgpu::TextureFormat::Bgra8UnormSrgb)
            } else {
                (vk::Format::R8G8B8A8_UNORM, wgpu::TextureFormat::Rgba8Unorm)
            };

            // 4) Create 2-layer D2Array stereo color swapchain and wrap its VkImages.
            let csci = XrSwapchainCreateInfo {
                ty: XR_TYPE_SWAPCHAIN_CREATE_INFO,
                next: std::ptr::null(),
                create_flags: 0,
                usage_flags: XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT | XR_SWAPCHAIN_USAGE_SAMPLED_BIT,
                format: i64::from(vk_color_fmt.as_raw()),
                sample_count: 1,
                width: eye_width,
                height: eye_height,
                face_count: 1,
                array_size: 2,
                mip_count: 1,
            };
            let mut color_swapchain: XrSwapchain = XR_NULL_HANDLE;
            let csc_rc = unsafe { create_swapchain(session, &csci, &mut color_swapchain) };
            if csc_rc != XR_SUCCESS || color_swapchain == XR_NULL_HANDLE {
                unsafe {
                    let _ = destroy_space(app_space);
                    let _ = destroy_session(session);
                }
                return Err(format!(
                    "xr-vulkan-interop-failed: xrCreateSwapchain(color) failed ({csc_rc})"
                ));
            }

            let mut color_img_count = 0u32;
            let _ = unsafe {
                enum_images(color_swapchain, 0, &mut color_img_count, std::ptr::null_mut())
            };
            let mut raw_color_imgs = vec![
                XrSwapchainImageVulkan2KHR {
                    ty: XR_TYPE_SWAPCHAIN_IMAGE_VULKAN2_KHR,
                    next: std::ptr::null_mut(),
                    image: 0,
                };
                color_img_count as usize
            ];
            let _ = unsafe {
                enum_images(
                    color_swapchain,
                    color_img_count,
                    &mut color_img_count,
                    raw_color_imgs.as_mut_ptr().cast::<c_void>(),
                )
            };

            let mut color_images = Vec::with_capacity(raw_color_imgs.len());
            for raw in &raw_color_imgs {
                let tex = unsafe {
                    takeover.wrap_swapchain_image(
                        raw.image,
                        eye_width,
                        eye_height,
                        2,
                        color_fmt,
                        wgpu::TextureUsages::RENDER_ATTACHMENT
                            | wgpu::TextureUsages::COPY_SRC
                            | wgpu::TextureUsages::TEXTURE_BINDING,
                        "openxr.vk.color",
                    )?
                };
                color_images.push(OpenXrSwapchainImage::from_array_texture(tex, color_fmt));
            }

            // 5) Optional 2-layer D2Array Depth32Float swapchain for positional timewarp.
            let mut depth_swapchain = None;
            let mut depth_images = Vec::new();
            let mut depth_format = None;
            if enable_depth_swapchain
                && depth_ext_enabled
                && (supported_formats.is_empty()
                    || supported_formats.contains(&i64::from(vk::Format::D32_SFLOAT.as_raw())))
            {
                let dsci = XrSwapchainCreateInfo {
                    ty: XR_TYPE_SWAPCHAIN_CREATE_INFO,
                    next: std::ptr::null(),
                    create_flags: 0,
                    usage_flags: XR_SWAPCHAIN_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT
                        | XR_SWAPCHAIN_USAGE_SAMPLED_BIT,
                    format: i64::from(vk::Format::D32_SFLOAT.as_raw()),
                    sample_count: 1,
                    width: eye_width,
                    height: eye_height,
                    face_count: 1,
                    array_size: 2,
                    mip_count: 1,
                };
                let mut d_sc: XrSwapchain = XR_NULL_HANDLE;
                if unsafe { create_swapchain(session, &dsci, &mut d_sc) } == XR_SUCCESS
                    && d_sc != XR_NULL_HANDLE
                {
                    let mut d_count = 0u32;
                    let _ = unsafe { enum_images(d_sc, 0, &mut d_count, std::ptr::null_mut()) };
                    let mut raw_d_imgs = vec![
                        XrSwapchainImageVulkan2KHR {
                            ty: XR_TYPE_SWAPCHAIN_IMAGE_VULKAN2_KHR,
                            next: std::ptr::null_mut(),
                            image: 0,
                        };
                        d_count as usize
                    ];
                    let _ = unsafe {
                        enum_images(
                            d_sc,
                            d_count,
                            &mut d_count,
                            raw_d_imgs.as_mut_ptr().cast::<c_void>(),
                        )
                    };
                    let dfmt = wgpu::TextureFormat::Depth32Float;
                    for raw in &raw_d_imgs {
                        let tex = unsafe {
                            takeover.wrap_swapchain_image(
                                raw.image,
                                eye_width,
                                eye_height,
                                2,
                                dfmt,
                                wgpu::TextureUsages::RENDER_ATTACHMENT
                                    | wgpu::TextureUsages::TEXTURE_BINDING,
                                "openxr.vk.depth",
                            )?
                        };
                        depth_images.push(OpenXrSwapchainImage::from_array_texture(tex, dfmt));
                    }
                    depth_swapchain = Some(d_sc);
                    depth_format = Some(dfmt);
                }
            }

            // 6) Optional real OpenXR compositor Quad Layer swapchain (static zero-reraster UI).
            let mut quad_runtime: Option<XrQuadSwapchainRuntime> = None;
            if let Some(qcfg) = ui_quad_config {
                let qsci = XrSwapchainCreateInfo {
                    ty: XR_TYPE_SWAPCHAIN_CREATE_INFO,
                    next: std::ptr::null(),
                    create_flags: 0,
                    usage_flags: XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT
                        | XR_SWAPCHAIN_USAGE_TRANSFER_DST_BIT
                        | XR_SWAPCHAIN_USAGE_SAMPLED_BIT,
                    format: i64::from(vk_color_fmt.as_raw()),
                    sample_count: 1,
                    width: qcfg.width.max(1),
                    height: qcfg.height.max(1),
                    face_count: 1,
                    array_size: 1,
                    mip_count: 1,
                };
                let mut q_sc: XrSwapchain = XR_NULL_HANDLE;
                if unsafe { create_swapchain(session, &qsci, &mut q_sc) } == XR_SUCCESS
                    && q_sc != XR_NULL_HANDLE
                {
                    let mut q_count = 0u32;
                    let _ = unsafe { enum_images(q_sc, 0, &mut q_count, std::ptr::null_mut()) };
                    let mut raw_q_imgs = vec![
                        XrSwapchainImageVulkan2KHR {
                            ty: XR_TYPE_SWAPCHAIN_IMAGE_VULKAN2_KHR,
                            next: std::ptr::null_mut(),
                            image: 0,
                        };
                        q_count as usize
                    ];
                    let _ = unsafe {
                        enum_images(
                            q_sc,
                            q_count,
                            &mut q_count,
                            raw_q_imgs.as_mut_ptr().cast::<c_void>(),
                        )
                    };
                    let mut q_images = Vec::with_capacity(raw_q_imgs.len());
                    for raw in &raw_q_imgs {
                        if let Ok(tex) = unsafe {
                            takeover.wrap_swapchain_image(
                                raw.image,
                                qcfg.width.max(1),
                                qcfg.height.max(1),
                                1,
                                color_fmt,
                                wgpu::TextureUsages::RENDER_ATTACHMENT
                                    | wgpu::TextureUsages::COPY_DST
                                    | wgpu::TextureUsages::TEXTURE_BINDING,
                                "openxr.vk.ui_quad",
                            )
                        } {
                            let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
                            q_images.push((tex, view));
                        }
                    }
                    if !q_images.is_empty() {
                        quad_runtime = Some(XrQuadSwapchainRuntime {
                            swapchain: q_sc,
                            config: qcfg,
                            images: q_images,
                            has_valid_content: false,
                        });
                    } else {
                        unsafe { let _ = destroy_swapchain(q_sc); }
                    }
                }
            }

            // 7) Vendor-neutral OpenXR 1.1 Action Sets (controllers + haptics).
            let actions = Self::try_create_action_handles(
                takeover.xr_instance,
                session,
                get_proc,
            );

            // 8) Optional XR_EXT_hand_tracking (26-joint skeletal hands).
            let hand_tracking = if hand_ext_enabled {
                Self::try_create_hand_tracking(takeover.xr_instance, session, get_proc)
            } else {
                None
            };

            // 9) Optional XR_FB_display_refresh_rate probe (request 90Hz if supported).
            let refresh_rate_hz = if takeover.discovered_extensions.display_refresh_rate {
                Self::try_configure_refresh_rate(takeover.xr_instance, session, get_proc, 90.0)
            } else {
                0.0
            };

            // 10) Optional XR_FB_foveation (available via helper; disabled on default swapchain).
            let foveation: Option<XrFoveationHandle> = None;
            let foveation_level = if foveation.is_some() {
                XR_FOVEATION_LEVEL_LOW_FB
            } else {
                XR_FOVEATION_LEVEL_NONE_FB
            };

            // 11) Enumerate supported OpenXR environment blend modes + optional XR_FB_passthrough.
            let supported_blend_modes = Self::enumerate_blend_modes(
                takeover.xr_instance,
                takeover.xr_system_id,
                get_proc,
            );
            let passthrough = if takeover.discovered_extensions.passthrough {
                Self::try_create_passthrough(takeover.xr_instance, session, get_proc)
            } else {
                None
            };
            let passthrough_supported = passthrough.is_some()
                || supported_blend_modes.contains(&XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND)
                || supported_blend_modes.contains(&XR_ENVIRONMENT_BLEND_MODE_ADDITIVE);
            let initial_blend_mode = negotiate_blend_mode(&supported_blend_modes, false, false);

            let default_view = XrView {
                ty: XR_TYPE_VIEW,
                next: std::ptr::null_mut(),
                pose: identity_pose(),
                fov: XrFovf {
                    angle_left: -0.78,
                    angle_right: 0.78,
                    angle_up: 0.78,
                    angle_down: -0.78,
                },
            };
            let shared_views = Arc::new(Mutex::new([default_view, default_view]));
            let shared_input = Arc::new(Mutex::new(OpenXrInputSnapshot {
                action_set_attached: actions.is_some(),
                hand_tracking_enabled: hand_tracking.is_some(),
                ..Default::default()
            }));
            let shared_telemetry = Arc::new(Mutex::new(OpenXrFrameTelemetry {
                multiview_enabled,
                depth_layer_active: depth_swapchain.is_some(),
                depth_layer_submitted: false,
                quad_layer_active: quad_runtime.is_some(),
                refresh_rate_hz,
                foveation_level,
                passthrough_supported,
                passthrough_active: false,
                active_blend_mode: initial_blend_mode,
                ..Default::default()
            }));
            let pending_quad_rgba = Arc::new(Mutex::new(None));
            let pending_haptics = Arc::new(Mutex::new([None, None]));
            let requested_passthrough = Arc::new(Mutex::new(false));

            let driver = Self {
                takeover,
                fns: XrSessionFns {
                    destroy_session,
                    begin_session,
                    end_session,
                    destroy_space,
                    destroy_swapchain,
                    acquire_image,
                    wait_image,
                    release_image,
                    wait_frame,
                    begin_frame,
                    end_frame,
                    locate_views,
                    poll_event,
                },
                session,
                app_space,
                view_space,
                color_swapchain,
                depth_swapchain,
                quad_runtime,
                actions,
                hand_tracking,
                foveation,
                passthrough,
                supported_blend_modes,
                eye_width,
                eye_height,
                session_state: OpenXrSessionState::Idle,
                session_running: false,
                next_token: 1,
                waited_token: None,
                last_views: [default_view, default_view],
                last_pinching: [false, false],
                shared_views: Arc::clone(&shared_views),
                shared_input: Arc::clone(&shared_input),
                shared_telemetry: Arc::clone(&shared_telemetry),
                pending_quad_rgba: Arc::clone(&pending_quad_rgba),
                pending_haptics: Arc::clone(&pending_haptics),
                requested_passthrough: Arc::clone(&requested_passthrough),
                last_frame_instant: None,
            };

            let bridge = OpenXrLiveBridge {
                multiview_enabled,
                views: shared_views,
                input: shared_input,
                telemetry: shared_telemetry,
                pending_quad_rgba,
                pending_haptics,
                requested_passthrough,
            };

            Ok((
                device_clone,
                queue_clone,
                OpenXrPresentationState {
                    width: eye_width,
                    height: eye_height,
                    color_format: color_fmt,
                    depth_format,
                    color_images,
                    depth_images,
                    ui_layers: HashMap::new(),
                    max_ui_layers: 15,
                    drop_trace: None,
                    driver: Box::new(driver),
                },
                bridge,
            ))
        }

        fn try_create_action_handles(
            instance: XrInstance,
            session: XrSession,
            get_proc: PfnXrGetInstanceProcAddr,
        ) -> Option<XrActionHandles> {
            macro_rules! opt_fn {
                ($name:literal, $ty:ty) => {{
                    let cname = CString::new($name).ok()?;
                    let mut ptr: *const c_void = std::ptr::null();
                    if unsafe { get_proc(instance, cname.as_ptr(), &mut ptr) } != XR_SUCCESS
                        || ptr.is_null()
                    {
                        return None;
                    }
                    unsafe { std::mem::transmute::<*const c_void, $ty>(ptr) }
                }};
            }

            let string_to_path = opt_fn!("xrStringToPath", PfnXrStringToPath);
            let create_action_set = opt_fn!("xrCreateActionSet", PfnXrCreateActionSet);
            let destroy_action_set = opt_fn!("xrDestroyActionSet", PfnXrDestroyActionSet);
            let create_action = opt_fn!("xrCreateAction", PfnXrCreateAction);
            let destroy_action = opt_fn!("xrDestroyAction", PfnXrDestroyAction);
            let suggest_bindings = opt_fn!(
                "xrSuggestInteractionProfileBindings",
                PfnXrSuggestInteractionProfileBindings
            );
            let attach_sets = opt_fn!("xrAttachSessionActionSets", PfnXrAttachSessionActionSets);
            let create_action_space = opt_fn!("xrCreateActionSpace", PfnXrCreateActionSpace);
            let sync_actions = opt_fn!("xrSyncActions", PfnXrSyncActions);
            let get_bool = opt_fn!("xrGetActionStateBoolean", PfnXrGetActionStateBoolean);
            let get_float = opt_fn!("xrGetActionStateFloat", PfnXrGetActionStateFloat);
            let get_vec2 = opt_fn!("xrGetActionStateVector2f", PfnXrGetActionStateVector2f);
            let locate_space = opt_fn!("xrLocateSpace", PfnXrLocateSpace);
            let apply_haptic = {
                let cname = CString::new("xrApplyHapticFeedback").ok();
                cname.and_then(|c| {
                    let mut ptr: *const c_void = std::ptr::null();
                    if unsafe { get_proc(instance, c.as_ptr(), &mut ptr) } == XR_SUCCESS
                        && !ptr.is_null()
                    {
                        Some(unsafe { std::mem::transmute::<*const c_void, PfnXrApplyHapticFeedback>(ptr) })
                    } else {
                        None
                    }
                })
            };

            let to_path = |s: &str| -> Option<XrPath> {
                let cs = CString::new(s).ok()?;
                let mut p: XrPath = 0;
                if unsafe { string_to_path(instance, cs.as_ptr(), &mut p) } == XR_SUCCESS && p != 0
                {
                    Some(p)
                } else {
                    None
                }
            };

            let hand_paths = [to_path("/user/hand/left")?, to_path("/user/hand/right")?];
            let asci = XrActionSetCreateInfo {
                ty: XR_TYPE_ACTION_SET_CREATE_INFO,
                next: std::ptr::null(),
                action_set_name: copy_fixed_str("forgeax_gameplay"),
                localized_action_set_name: copy_fixed_str("ForgeAX Gameplay"),
                priority: 0,
            };
            let mut action_set: XrActionSet = XR_NULL_HANDLE;
            if unsafe { create_action_set(instance, &asci, &mut action_set) } != XR_SUCCESS
                || action_set == XR_NULL_HANDLE
            {
                return None;
            }

            let make_action = |name: &str, localized: &str, action_type: u32| -> Option<XrAction> {
                let aci = XrActionCreateInfo {
                    ty: XR_TYPE_ACTION_CREATE_INFO,
                    next: std::ptr::null(),
                    action_name: copy_fixed_str(name),
                    action_type,
                    count_subaction_paths: 2,
                    subaction_paths: hand_paths.as_ptr(),
                    localized_action_name: copy_fixed_str(localized),
                };
                let mut act: XrAction = XR_NULL_HANDLE;
                if unsafe { create_action(action_set, &aci, &mut act) } == XR_SUCCESS
                    && act != XR_NULL_HANDLE
                {
                    Some(act)
                } else {
                    None
                }
            };

            let aim_action = make_action("aim_pose", "Aim Pose", XR_ACTION_TYPE_POSE_INPUT)?;
            let trigger_action = make_action("trigger", "Trigger", XR_ACTION_TYPE_FLOAT_INPUT)?;
            let squeeze_action = make_action("squeeze", "Squeeze", XR_ACTION_TYPE_FLOAT_INPUT)?;
            let thumbstick_action =
                make_action("thumbstick", "Thumbstick", XR_ACTION_TYPE_VECTOR2F_INPUT)?;
            let primary_action =
                make_action("primary_click", "Primary Button", XR_ACTION_TYPE_BOOLEAN_INPUT)?;
            let secondary_action =
                make_action("secondary_click", "Secondary Button", XR_ACTION_TYPE_BOOLEAN_INPUT)?;
            let haptic_action =
                make_action("haptic", "Haptic Feedback", XR_ACTION_TYPE_VIBRATION_OUTPUT)?;

            // Suggest standard Khronos simple_controller (baseline fallback)
            if let (Some(profile), Some(l_aim), Some(r_aim), Some(l_sel), Some(r_sel)) = (
                to_path("/interaction_profiles/khr/simple_controller"),
                to_path("/user/hand/left/input/aim/pose"),
                to_path("/user/hand/right/input/aim/pose"),
                to_path("/user/hand/left/input/select/click"),
                to_path("/user/hand/right/input/select/click"),
            ) {
                let mut bindings = vec![
                    XrActionSuggestedBinding { action: aim_action, binding: l_aim },
                    XrActionSuggestedBinding { action: aim_action, binding: r_aim },
                    XrActionSuggestedBinding { action: primary_action, binding: l_sel },
                    XrActionSuggestedBinding { action: primary_action, binding: r_sel },
                ];
                if let Some(lh) = to_path("/user/hand/left/output/haptic") {
                    bindings.push(XrActionSuggestedBinding { action: haptic_action, binding: lh });
                }
                if let Some(rh) = to_path("/user/hand/right/output/haptic") {
                    bindings.push(XrActionSuggestedBinding { action: haptic_action, binding: rh });
                }
                let ipb = XrInteractionProfileSuggestedBinding {
                    ty: XR_TYPE_INTERACTION_PROFILE_SUGGESTED_BINDING,
                    next: std::ptr::null(),
                    interaction_profile: profile,
                    count_suggested_bindings: bindings.len() as u32,
                    suggested_bindings: bindings.as_ptr(),
                };
                let _ = unsafe { suggest_bindings(instance, &ipb) };
            }

            // Suggest universal OpenXR standard touch_controller profile (full 6-DOF + analog + haptics)
            if let Some(profile) = to_path("/interaction_profiles/oculus/touch_controller") {
                let mut bindings = Vec::new();
                let pairs: [(XrAction, &str); 14] = [
                    (aim_action, "/user/hand/left/input/aim/pose"),
                    (aim_action, "/user/hand/right/input/aim/pose"),
                    (trigger_action, "/user/hand/left/input/trigger/value"),
                    (trigger_action, "/user/hand/right/input/trigger/value"),
                    (squeeze_action, "/user/hand/left/input/squeeze/value"),
                    (squeeze_action, "/user/hand/right/input/squeeze/value"),
                    (thumbstick_action, "/user/hand/left/input/thumbstick"),
                    (thumbstick_action, "/user/hand/right/input/thumbstick"),
                    (primary_action, "/user/hand/left/input/x/click"),
                    (primary_action, "/user/hand/right/input/a/click"),
                    (secondary_action, "/user/hand/left/input/y/click"),
                    (secondary_action, "/user/hand/right/input/b/click"),
                    (haptic_action, "/user/hand/left/output/haptic"),
                    (haptic_action, "/user/hand/right/output/haptic"),
                ];
                for (act, pstr) in pairs {
                    if let Some(bp) = to_path(pstr) {
                        bindings.push(XrActionSuggestedBinding { action: act, binding: bp });
                    }
                }
                if !bindings.is_empty() {
                    let ipb = XrInteractionProfileSuggestedBinding {
                        ty: XR_TYPE_INTERACTION_PROFILE_SUGGESTED_BINDING,
                        next: std::ptr::null(),
                        interaction_profile: profile,
                        count_suggested_bindings: bindings.len() as u32,
                        suggested_bindings: bindings.as_ptr(),
                    };
                    let _ = unsafe { suggest_bindings(instance, &ipb) };
                }
            }

            let attach = XrSessionActionSetsAttachInfo {
                ty: XR_TYPE_SESSION_ACTION_SETS_ATTACH_INFO,
                next: std::ptr::null(),
                count_action_sets: 1,
                action_sets: &action_set,
            };
            if unsafe { attach_sets(session, &attach) } != XR_SUCCESS {
                unsafe { let _ = destroy_action_set(action_set); }
                return None;
            }

            let mut aim_spaces = [XR_NULL_HANDLE; 2];
            for (i, &hp) in hand_paths.iter().enumerate() {
                let sp_ci = XrActionSpaceCreateInfo {
                    ty: XR_TYPE_ACTION_SPACE_CREATE_INFO,
                    next: std::ptr::null(),
                    action: aim_action,
                    subaction_path: hp,
                    pose_in_action_space: identity_pose(),
                };
                let _ = unsafe { create_action_space(session, &sp_ci, &mut aim_spaces[i]) };
            }

            Some(XrActionHandles {
                action_set,
                hand_paths,
                aim_action,
                aim_spaces,
                trigger_action,
                squeeze_action,
                thumbstick_action,
                primary_action,
                secondary_action,
                haptic_action,
                destroy_action_set,
                destroy_action,
                sync_actions,
                get_bool,
                get_float,
                get_vec2,
                locate_space,
                apply_haptic,
            })
        }

        fn try_configure_refresh_rate(
            instance: XrInstance,
            session: XrSession,
            get_proc: PfnXrGetInstanceProcAddr,
            preferred_hz: f32,
        ) -> f32 {
            macro_rules! opt_fn {
                ($name:literal, $ty:ty) => {{
                    let Ok(cname) = CString::new($name) else {
                        return 0.0;
                    };
                    let mut ptr: *const c_void = std::ptr::null();
                    if unsafe { get_proc(instance, cname.as_ptr(), &mut ptr) } != XR_SUCCESS
                        || ptr.is_null()
                    {
                        return 0.0;
                    }
                    unsafe { std::mem::transmute::<*const c_void, $ty>(ptr) }
                }};
            }
            let enum_rates = opt_fn!(
                "xrEnumerateDisplayRefreshRatesFB",
                PfnXrEnumerateDisplayRefreshRatesFB
            );
            let get_rate = opt_fn!("xrGetDisplayRefreshRateFB", PfnXrGetDisplayRefreshRateFB);
            let req_rate = opt_fn!(
                "xrRequestDisplayRefreshRateFB",
                PfnXrRequestDisplayRefreshRateFB
            );

            let mut count = 0u32;
            let _ = unsafe { enum_rates(session, 0, &mut count, std::ptr::null_mut()) };
            let mut rates = vec![0.0f32; count as usize];
            if count > 0 {
                let _ = unsafe { enum_rates(session, count, &mut count, rates.as_mut_ptr()) };
            }
            if let Some(&best) = rates
                .iter()
                .filter(|&&r| r >= 60.0 && r <= preferred_hz + 1.0)
                .max_by(|a, b| a.total_cmp(b))
            {
                let _ = unsafe { req_rate(session, best) };
            }
            let mut cur = 0.0f32;
            if unsafe { get_rate(session, &mut cur) } >= 0 && cur > 0.0 {
                cur
            } else {
                rates.first().copied().unwrap_or(0.0)
            }
        }

        #[allow(dead_code)]
        fn try_apply_swapchain_foveation(
            instance: XrInstance,
            session: XrSession,
            swapchain: XrSwapchain,
            get_proc: PfnXrGetInstanceProcAddr,
            level: u32,
        ) -> Option<XrFoveationHandle> {
            if level == XR_FOVEATION_LEVEL_NONE_FB {
                return None;
            }
            macro_rules! opt_fn {
                ($name:literal, $ty:ty) => {{
                    let cname = CString::new($name).ok()?;
                    let mut ptr: *const c_void = std::ptr::null();
                    if unsafe { get_proc(instance, cname.as_ptr(), &mut ptr) } != XR_SUCCESS
                        || ptr.is_null()
                    {
                        return None;
                    }
                    unsafe { std::mem::transmute::<*const c_void, $ty>(ptr) }
                }};
            }
            let create_profile =
                opt_fn!("xrCreateFoveationProfileFB", PfnXrCreateFoveationProfileFB);
            let destroy_profile =
                opt_fn!("xrDestroyFoveationProfileFB", PfnXrDestroyFoveationProfileFB);
            let update_sc = opt_fn!("xrUpdateSwapchainFB", PfnXrUpdateSwapchainFB);

            let mut level_ci = XrFoveationLevelProfileCreateInfoFB {
                ty: XR_TYPE_FOVEATION_LEVEL_PROFILE_CREATE_INFO_FB,
                next: std::ptr::null_mut(),
                level,
                vertical_offset: 0.0,
                dynamic: XR_FOVEATION_DYNAMIC_LEVEL_ENABLED_FB,
            };
            let prof_ci = XrFoveationProfileCreateInfoFB {
                ty: XR_TYPE_FOVEATION_PROFILE_CREATE_INFO_FB,
                next: (&mut level_ci as *mut XrFoveationLevelProfileCreateInfoFB).cast::<c_void>(),
            };
            let mut profile: XrFoveationProfileFB = XR_NULL_HANDLE;
            if unsafe { create_profile(session, &prof_ci, &mut profile) } != XR_SUCCESS
                || profile == XR_NULL_HANDLE
            {
                return None;
            }
            let state = XrSwapchainStateFoveationFB {
                ty: XR_TYPE_SWAPCHAIN_STATE_FOVEATION_FB,
                next: std::ptr::null_mut(),
                flags: 0,
                profile,
            };
            if unsafe {
                update_sc(
                    swapchain,
                    (&state as *const XrSwapchainStateFoveationFB).cast::<c_void>(),
                )
            } != XR_SUCCESS
            {
                unsafe { let _ = destroy_profile(profile); }
                return None;
            }
            Some(XrFoveationHandle {
                profile,
                destroy_profile,
            })
        }

        fn enumerate_blend_modes(
            instance: XrInstance,
            system_id: XrSystemId,
            get_proc: PfnXrGetInstanceProcAddr,
        ) -> Vec<u32> {
            let Ok(cname) = CString::new("xrEnumerateEnvironmentBlendModes") else {
                return vec![XR_ENVIRONMENT_BLEND_MODE_OPAQUE];
            };
            let mut ptr: *const c_void = std::ptr::null();
            if unsafe { get_proc(instance, cname.as_ptr(), &mut ptr) } != XR_SUCCESS
                || ptr.is_null()
            {
                return vec![XR_ENVIRONMENT_BLEND_MODE_OPAQUE];
            }
            let enum_modes: PfnXrEnumerateEnvironmentBlendModes =
                unsafe { std::mem::transmute(ptr) };
            let mut count = 0u32;
            let _ = unsafe {
                enum_modes(
                    instance,
                    system_id,
                    XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO,
                    0,
                    &mut count,
                    std::ptr::null_mut(),
                )
            };
            if count == 0 {
                return vec![XR_ENVIRONMENT_BLEND_MODE_OPAQUE];
            }
            let mut modes = vec![XR_ENVIRONMENT_BLEND_MODE_OPAQUE; count as usize];
            if unsafe {
                enum_modes(
                    instance,
                    system_id,
                    XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO,
                    count,
                    &mut count,
                    modes.as_mut_ptr(),
                )
            } == XR_SUCCESS
            {
                modes.truncate(count as usize);
                modes
            } else {
                vec![XR_ENVIRONMENT_BLEND_MODE_OPAQUE]
            }
        }

        fn try_create_passthrough(
            instance: XrInstance,
            session: XrSession,
            get_proc: PfnXrGetInstanceProcAddr,
        ) -> Option<XrPassthroughHandles> {
            macro_rules! opt_fn {
                ($name:literal, $ty:ty) => {{
                    let cname = CString::new($name).ok()?;
                    let mut ptr: *const c_void = std::ptr::null();
                    if unsafe { get_proc(instance, cname.as_ptr(), &mut ptr) } != XR_SUCCESS
                        || ptr.is_null()
                    {
                        return None;
                    }
                    unsafe { std::mem::transmute::<*const c_void, $ty>(ptr) }
                }};
            }
            let create_pt = opt_fn!("xrCreatePassthroughFB", PfnXrCreatePassthroughFB);
            let destroy_pt = opt_fn!("xrDestroyPassthroughFB", PfnXrDestroyPassthroughFB);
            let start_pt = opt_fn!("xrPassthroughStartFB", PfnXrPassthroughStartFB);
            let pause_pt = opt_fn!("xrPassthroughPauseFB", PfnXrPassthroughPauseFB);
            let create_layer =
                opt_fn!("xrCreatePassthroughLayerFB", PfnXrCreatePassthroughLayerFB);
            let destroy_layer =
                opt_fn!("xrDestroyPassthroughLayerFB", PfnXrDestroyPassthroughLayerFB);
            let resume_layer =
                opt_fn!("xrPassthroughLayerResumeFB", PfnXrPassthroughLayerResumeFB);
            let pause_layer =
                opt_fn!("xrPassthroughLayerPauseFB", PfnXrPassthroughLayerPauseFB);

            let pt_ci = XrPassthroughCreateInfoFB {
                ty: XR_TYPE_PASSTHROUGH_CREATE_INFO_FB,
                next: std::ptr::null(),
                flags: 0,
            };
            let mut passthrough: XrPassthroughFB = XR_NULL_HANDLE;
            if unsafe { create_pt(session, &pt_ci, &mut passthrough) } != XR_SUCCESS
                || passthrough == XR_NULL_HANDLE
            {
                return None;
            }
            let layer_ci = XrPassthroughLayerCreateInfoFB {
                ty: XR_TYPE_PASSTHROUGH_LAYER_CREATE_INFO_FB,
                next: std::ptr::null(),
                passthrough,
                flags: 0,
                purpose: XR_PASSTHROUGH_LAYER_PURPOSE_RECONSTRUCTION_FB,
            };
            let mut layer: XrPassthroughLayerFB = XR_NULL_HANDLE;
            if unsafe { create_layer(session, &layer_ci, &mut layer) } != XR_SUCCESS
                || layer == XR_NULL_HANDLE
            {
                unsafe { let _ = destroy_pt(passthrough); }
                return None;
            }
            Some(XrPassthroughHandles {
                passthrough,
                layer,
                running: false,
                start_pt,
                pause_pt,
                resume_layer,
                pause_layer,
                destroy_layer,
                destroy_pt,
            })
        }

        fn try_create_hand_tracking(
            instance: XrInstance,
            session: XrSession,
            get_proc: PfnXrGetInstanceProcAddr,
        ) -> Option<XrHandTrackingHandles> {
            macro_rules! opt_fn {
                ($name:literal, $ty:ty) => {{
                    let cname = CString::new($name).ok()?;
                    let mut ptr: *const c_void = std::ptr::null();
                    if unsafe { get_proc(instance, cname.as_ptr(), &mut ptr) } != XR_SUCCESS
                        || ptr.is_null()
                    {
                        return None;
                    }
                    unsafe { std::mem::transmute::<*const c_void, $ty>(ptr) }
                }};
            }

            let create_tracker =
                opt_fn!("xrCreateHandTrackerEXT", PfnXrCreateHandTrackerEXT);
            let destroy_tracker =
                opt_fn!("xrDestroyHandTrackerEXT", PfnXrDestroyHandTrackerEXT);
            let locate_joints =
                opt_fn!("xrLocateHandJointsEXT", PfnXrLocateHandJointsEXT);

            let mut trackers = [XR_NULL_HANDLE; 2];
            for (idx, hand_id) in [XR_HAND_LEFT_EXT, XR_HAND_RIGHT_EXT].into_iter().enumerate() {
                let ci = XrHandTrackerCreateInfoEXT {
                    ty: XR_TYPE_HAND_TRACKER_CREATE_INFO_EXT,
                    next: std::ptr::null(),
                    hand: hand_id,
                    hand_joint_set: XR_HAND_JOINT_SET_DEFAULT_EXT,
                };
                let mut tr: XrHandTrackerEXT = XR_NULL_HANDLE;
                if unsafe { create_tracker(session, &ci, &mut tr) } == XR_SUCCESS
                    && tr != XR_NULL_HANDLE
                {
                    trackers[idx] = tr;
                }
            }
            if trackers[0] == XR_NULL_HANDLE && trackers[1] == XR_NULL_HANDLE {
                return None;
            }
            Some(XrHandTrackingHandles {
                trackers,
                locate_joints,
                destroy_tracker,
            })
        }

        fn poll_inputs(&mut self, display_time: XrTime) {
            let mut snapshot = OpenXrInputSnapshot {
                action_set_attached: self.actions.is_some(),
                hand_tracking_enabled: self.hand_tracking.is_some(),
                ..Default::default()
            };

            if let Some(ref act) = self.actions {
                if self.session_state == OpenXrSessionState::Focused {
                    let active_set = XrActiveActionSet {
                        action_set: act.action_set,
                        subaction_path: 0,
                    };
                    let sync_info = XrActionsSyncInfo {
                        ty: XR_TYPE_ACTIONS_SYNC_INFO,
                        next: std::ptr::null(),
                        count_active_action_sets: 1,
                        active_action_sets: &active_set,
                    };
                    if unsafe { (act.sync_actions)(self.session, &sync_info) } == XR_SUCCESS {
                        for hand in 0..2 {
                            let hp = act.hand_paths[hand];
                            let mut ctrl = OpenXrControllerState::default();

                            if act.aim_spaces[hand] != XR_NULL_HANDLE {
                                let mut loc = XrSpaceLocation {
                                    ty: XR_TYPE_SPACE_LOCATION,
                                    next: std::ptr::null_mut(),
                                    location_flags: 0,
                                    pose: identity_pose(),
                                };
                                if unsafe {
                                    (act.locate_space)(
                                        act.aim_spaces[hand],
                                        self.app_space,
                                        display_time,
                                        &mut loc,
                                    )
                                } == XR_SUCCESS
                                {
                                    let valid = (loc.location_flags
                                        & (XR_SPACE_LOCATION_POSITION_VALID_BIT
                                            | XR_SPACE_LOCATION_ORIENTATION_VALID_BIT))
                                        != 0;
                                    ctrl.pose_valid = valid;
                                    ctrl.pose = loc.pose;
                                    ctrl.active |= valid;
                                }
                            }

                            let get_info = |action: XrAction| XrActionStateGetInfo {
                                ty: XR_TYPE_ACTION_STATE_GET_INFO,
                                next: std::ptr::null(),
                                action,
                                subaction_path: hp,
                            };

                            let mut trig = XrActionStateFloat {
                                ty: XR_TYPE_ACTION_STATE_FLOAT,
                                next: std::ptr::null_mut(),
                                current_state: 0.0,
                                changed_since_last_sync: XR_FALSE,
                                last_change_time: 0,
                                is_active: XR_FALSE,
                            };
                            if unsafe {
                                (act.get_float)(self.session, &get_info(act.trigger_action), &mut trig)
                            } == XR_SUCCESS
                                && trig.is_active == XR_TRUE
                            {
                                ctrl.trigger = trig.current_state;
                                ctrl.active = true;
                            }

                            let mut sq = trig;
                            if unsafe {
                                (act.get_float)(self.session, &get_info(act.squeeze_action), &mut sq)
                            } == XR_SUCCESS
                                && sq.is_active == XR_TRUE
                            {
                                ctrl.squeeze = sq.current_state;
                                ctrl.active = true;
                            }

                            let mut stick = XrActionStateVector2f {
                                ty: XR_TYPE_ACTION_STATE_VECTOR2F,
                                next: std::ptr::null_mut(),
                                current_state: XrVector2f::default(),
                                changed_since_last_sync: XR_FALSE,
                                last_change_time: 0,
                                is_active: XR_FALSE,
                            };
                            if unsafe {
                                (act.get_vec2)(
                                    self.session,
                                    &get_info(act.thumbstick_action),
                                    &mut stick,
                                )
                            } == XR_SUCCESS
                                && stick.is_active == XR_TRUE
                            {
                                ctrl.thumbstick = [stick.current_state.x, stick.current_state.y];
                                ctrl.active = true;
                            }

                            let mut b1 = XrActionStateBoolean {
                                ty: XR_TYPE_ACTION_STATE_BOOLEAN,
                                next: std::ptr::null_mut(),
                                current_state: XR_FALSE,
                                changed_since_last_sync: XR_FALSE,
                                last_change_time: 0,
                                is_active: XR_FALSE,
                            };
                            if unsafe {
                                (act.get_bool)(self.session, &get_info(act.primary_action), &mut b1)
                            } == XR_SUCCESS
                                && b1.is_active == XR_TRUE
                            {
                                ctrl.primary_click = b1.current_state == XR_TRUE;
                                ctrl.active = true;
                            }

                            let mut b2 = b1;
                            if unsafe {
                                (act.get_bool)(
                                    self.session,
                                    &get_info(act.secondary_action),
                                    &mut b2,
                                )
                            } == XR_SUCCESS
                                && b2.is_active == XR_TRUE
                            {
                                ctrl.secondary_click = b2.current_state == XR_TRUE;
                                ctrl.active = true;
                            }

                            snapshot.controllers[hand] = ctrl;
                        }
                    }
                }
            }

            if let Some(ref ht) = self.hand_tracking {
                for hand in 0..2 {
                    let tr = ht.trackers[hand];
                    if tr == XR_NULL_HANDLE {
                        continue;
                    }
                    let mut hs = OpenXrHandState::default();
                    let loc_info = XrHandJointsLocateInfoEXT {
                        ty: XR_TYPE_HAND_JOINTS_LOCATE_INFO_EXT,
                        next: std::ptr::null(),
                        base_space: self.app_space,
                        time: display_time,
                    };
                    let mut locs = XrHandJointLocationsEXT {
                        ty: XR_TYPE_HAND_JOINT_LOCATIONS_EXT,
                        next: std::ptr::null_mut(),
                        is_active: XR_FALSE,
                        joint_count: XR_HAND_JOINT_COUNT_EXT as u32,
                        joint_locations: hs.joints.as_mut_ptr(),
                    };
                    if unsafe { (ht.locate_joints)(tr, &loc_info, &mut locs) } == XR_SUCCESS
                        && locs.is_active == XR_TRUE
                    {
                        hs.active = true;
                        hs.valid_joints = hs
                            .joints
                            .iter()
                            .filter(|j| (j.location_flags & XR_SPACE_LOCATION_POSITION_VALID_BIT) != 0)
                            .count() as u32;
                        let (dist, strength, pinching, midpoint) =
                            compute_hand_pinch_hysteresis(&hs.joints, self.last_pinching[hand]);
                        self.last_pinching[hand] = pinching;
                        hs.pinch_distance_m = dist;
                        hs.pinch_strength = strength;
                        hs.is_pinching = pinching;
                        hs.pinch_point = midpoint;
                    } else {
                        self.last_pinching[hand] = false;
                    }
                    snapshot.hands[hand] = hs;
                }
            }

            // Drain any queued controller haptic vibration pulses.
            let queued = {
                let mut guard = self.pending_haptics.lock();
                let out = *guard;
                *guard = [None, None];
                out
            };
            if let Some(ref act) = self.actions {
                if let Some(apply_haptic) = act.apply_haptic {
                    for (hand, maybe_pulse) in queued.into_iter().enumerate() {
                        if let Some(pulse) = maybe_pulse {
                            let hinfo = XrHapticActionInfo {
                                ty: XR_TYPE_HAPTIC_ACTION_INFO,
                                next: std::ptr::null(),
                                action: act.haptic_action,
                                subaction_path: act.hand_paths[hand],
                            };
                            let vib = XrHapticVibration {
                                ty: XR_TYPE_HAPTIC_VIBRATION,
                                next: std::ptr::null(),
                                duration: pulse.duration_ns,
                                frequency: pulse.frequency_hz,
                                amplitude: pulse.amplitude,
                            };
                            if unsafe {
                                apply_haptic(
                                    self.session,
                                    &hinfo,
                                    (&vib as *const XrHapticVibration).cast::<c_void>(),
                                )
                            } >= 0
                            {
                                self.shared_telemetry.lock().haptics_sent += 1;
                            }
                        }
                    }
                }
            }

            *self.shared_input.lock() = snapshot;
        }

        fn flush_dirty_quad_layer(&mut self) {
            let pending = self.pending_quad_rgba.lock().take();
            let Some(ref mut quad) = self.quad_runtime else {
                return;
            };
            let Some(rgba) = pending else {
                if quad.has_valid_content {
                    self.shared_telemetry.lock().quad_skips += 1;
                }
                return;
            };
            let expected_len = (quad.config.width as usize) * (quad.config.height as usize) * 4;
            if rgba.len() < expected_len {
                return;
            }
            let acq = XrSwapchainImageAcquireInfo {
                ty: XR_TYPE_SWAPCHAIN_IMAGE_ACQUIRE_INFO,
                next: std::ptr::null(),
            };
            let wait = XrSwapchainImageWaitInfo {
                ty: XR_TYPE_SWAPCHAIN_IMAGE_WAIT_INFO,
                next: std::ptr::null(),
                timeout: XR_INFINITE_DURATION,
            };
            let rel = XrSwapchainImageReleaseInfo {
                ty: XR_TYPE_SWAPCHAIN_IMAGE_RELEASE_INFO,
                next: std::ptr::null(),
            };
            let mut idx = 0u32;
            if unsafe { (self.fns.acquire_image)(quad.swapchain, &acq, &mut idx) } != XR_SUCCESS {
                return;
            }
            if unsafe { (self.fns.wait_image)(quad.swapchain, &wait) } != XR_SUCCESS {
                let _ = unsafe { (self.fns.release_image)(quad.swapchain, &rel) };
                return;
            }
            if let Some((tex, view)) = quad.images.get(idx as usize) {
                self.takeover.wgpu_queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    &rgba[..expected_len],
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(quad.config.width * 4),
                        rows_per_image: Some(quad.config.height),
                    },
                    wgpu::Extent3d {
                        width: quad.config.width,
                        height: quad.config.height,
                        depth_or_array_layers: 1,
                    },
                );
                // Transition quad VkImage cleanly back to COLOR_ATTACHMENT_OPTIMAL
                // before xrReleaseSwapchainImage via a LoadOp::Load pass.
                let mut enc = self.takeover.wgpu_device.create_command_encoder(
                    &wgpu::CommandEncoderDescriptor {
                        label: Some("openxr.quad.layout_transition"),
                    },
                );
                {
                    let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                        label: Some("openxr.quad.layout_pass"),
                        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                            view,
                            depth_slice: None,
                            resolve_target: None,
                            ops: wgpu::Operations {
                                load: wgpu::LoadOp::Load,
                                store: wgpu::StoreOp::Store,
                            },
                        })],
                        depth_stencil_attachment: None,
                        timestamp_writes: None,
                        occlusion_query_set: None,
                        multiview_mask: None,
                    });
                }
                self.takeover.wgpu_queue.submit(std::iter::once(enc.finish()));
                quad.has_valid_content = true;
                self.shared_telemetry.lock().quad_rerasters += 1;
            }
            let _ = unsafe { (self.fns.release_image)(quad.swapchain, &rel) };
        }

        fn pump_events(&mut self) {
            loop {
                let mut ev = XrEventDataBuffer {
                    ty: XR_TYPE_EVENT_DATA_BUFFER,
                    next: std::ptr::null(),
                    varying: [0u8; 4000],
                };
                let rc = unsafe { (self.fns.poll_event)(self.takeover.xr_instance, &mut ev) };
                if rc != XR_SUCCESS {
                    break;
                }
                if ev.ty == XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED {
                    let changed =
                        unsafe { &*((&ev as *const XrEventDataBuffer).cast::<XrEventDataSessionStateChanged>()) };
                    self.session_state = xr_state_from_u32(changed.state);
                    match self.session_state {
                        OpenXrSessionState::Ready if !self.session_running => {
                            let sbi = XrSessionBeginInfo {
                                ty: XR_TYPE_SESSION_BEGIN_INFO,
                                next: std::ptr::null(),
                                primary_view_configuration_type:
                                    XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO,
                            };
                            if unsafe { (self.fns.begin_session)(self.session, &sbi) } == XR_SUCCESS
                            {
                                self.session_running = true;
                            }
                        }
                        OpenXrSessionState::Stopping if self.session_running => {
                            let _ = unsafe { (self.fns.end_session)(self.session) };
                            self.session_running = false;
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    impl OpenXrFrameDriver for NativeOpenXrFrameDriver {
        fn wait_frame(&mut self) -> Result<OpenXrWaitedFrame, OpenXrError> {
            self.pump_events();
            if !self.session_running {
                return Err(OpenXrError::SessionNotRunning(self.session_state));
            }
            let wait_info = XrFrameWaitInfo {
                ty: XR_TYPE_FRAME_WAIT_INFO,
                next: std::ptr::null(),
            };
            let mut state = XrFrameState {
                ty: XR_TYPE_FRAME_STATE,
                next: std::ptr::null_mut(),
                predicted_display_time: 0,
                predicted_display_period: 11_111_111,
                should_render: XR_FALSE,
            };
            let t_wait = Instant::now();
            let rc = unsafe { (self.fns.wait_frame)(self.session, &wait_info, &mut state) };
            let wait_us = t_wait.elapsed().as_micros() as u64;
            if rc != XR_SUCCESS {
                return Err(OpenXrError::VulkanInteropFailed(format!(
                    "xrWaitFrame failed ({rc})"
                )));
            }

            let t_locate = Instant::now();
            // Locate stereo eye poses & asymmetric FOVs into a scratch buffer first so
            // invalid/untracked views (e.g. during Ready/Pause transitions) never
            // overwrite `self.last_views` with a zero quaternion (XR_ERROR_POSE_INVALID).
            const XR_VIEW_STATE_ORIENTATION_VALID_BIT: XrFlags64 = 0x0000_0001;
            let locate_info = XrViewLocateInfo {
                ty: XR_TYPE_VIEW_LOCATE_INFO,
                next: std::ptr::null(),
                view_configuration_type: XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO,
                display_time: state.predicted_display_time,
                space: self.app_space,
            };
            let mut view_state = XrViewState {
                ty: XR_TYPE_VIEW_STATE,
                next: std::ptr::null_mut(),
                view_state_flags: 0,
            };
            let mut located = self.last_views;
            let mut out_count = 0u32;
            let lrc = unsafe {
                (self.fns.locate_views)(
                    self.session,
                    &locate_info,
                    &mut view_state,
                    2,
                    &mut out_count,
                    located.as_mut_ptr(),
                )
            };
            let orientation_valid = (view_state.view_state_flags & XR_VIEW_STATE_ORIENTATION_VALID_BIT) != 0;
            let quats_valid = located.iter().all(|v| {
                let q = v.pose.orientation;
                let n2 = q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w;
                n2.is_finite() && n2 > 0.25
            });
            if lrc >= 0 && out_count >= 2 && orientation_valid && quats_valid {
                self.last_views = located;
                *self.shared_views.lock() = self.last_views;
            }
            self.poll_inputs(state.predicted_display_time);
            let locate_us = t_locate.elapsed().as_micros() as u64;

            let now = Instant::now();
            {
                let mut tel = self.shared_telemetry.lock();
                tel.last_wait_frame_us = wait_us;
                tel.last_locate_input_us = locate_us;
                tel.last_locate_rc = lrc;
                tel.last_view_state_flags = view_state.view_state_flags;
                if let Some(prev) = self.last_frame_instant {
                    tel.record_frame_interval(
                        now.duration_since(prev).as_micros() as u64,
                        state.predicted_display_period,
                    );
                }
            }
            self.last_frame_instant = Some(now);

            let token = self.next_token;
            self.next_token = self.next_token.wrapping_add(1).max(1);
            self.waited_token = Some(token);
            Ok(OpenXrWaitedFrame {
                frame_token: token,
                predicted_display_time_ns: state.predicted_display_time,
                predicted_display_period_ns: state.predicted_display_period,
                should_render: state.should_render == XR_TRUE,
                session_state: self.session_state,
            })
        }

        fn begin_frame(&mut self, frame_token: u64) -> Result<(), OpenXrError> {
            match self.waited_token {
                Some(expected) if expected == frame_token => {}
                other => {
                    return Err(OpenXrError::FrameTokenMismatch {
                        expected: other.unwrap_or(0),
                        got: frame_token,
                    });
                }
            }
            let info = XrFrameBeginInfo {
                ty: XR_TYPE_FRAME_BEGIN_INFO,
                next: std::ptr::null(),
            };
            let rc = unsafe { (self.fns.begin_frame)(self.session, &info) };
            // OpenXR positive status codes (e.g. XR_FRAME_DISCARDED = 9) are non-fatal successes.
            if rc < 0 {
                return Err(OpenXrError::VulkanInteropFailed(format!(
                    "xrBeginFrame failed ({rc})"
                )));
            }
            Ok(())
        }

        fn acquire_projection_images(&mut self) -> Result<(u32, Option<u32>), OpenXrError> {
            let acq = XrSwapchainImageAcquireInfo {
                ty: XR_TYPE_SWAPCHAIN_IMAGE_ACQUIRE_INFO,
                next: std::ptr::null(),
            };
            let wait = XrSwapchainImageWaitInfo {
                ty: XR_TYPE_SWAPCHAIN_IMAGE_WAIT_INFO,
                next: std::ptr::null(),
                timeout: XR_INFINITE_DURATION,
            };
            let mut c_idx = 0u32;
            let rc = unsafe { (self.fns.acquire_image)(self.color_swapchain, &acq, &mut c_idx) };
            if rc != XR_SUCCESS {
                return Err(OpenXrError::SwapchainAcquireFailed(format!(
                    "color xrAcquireSwapchainImage failed ({rc})"
                )));
            }
            let wrc = unsafe { (self.fns.wait_image)(self.color_swapchain, &wait) };
            if wrc != XR_SUCCESS {
                return Err(OpenXrError::SwapchainAcquireFailed(format!(
                    "color xrWaitSwapchainImage failed ({wrc})"
                )));
            }

            let d_idx = if let Some(d_sc) = self.depth_swapchain {
                let mut di = 0u32;
                let drc = unsafe { (self.fns.acquire_image)(d_sc, &acq, &mut di) };
                if drc == XR_SUCCESS && unsafe { (self.fns.wait_image)(d_sc, &wait) } == XR_SUCCESS
                {
                    Some(di)
                } else {
                    None
                }
            } else {
                None
            };
            Ok((c_idx, d_idx))
        }

        fn release_projection_images(&mut self) -> Result<(), OpenXrError> {
            let rel = XrSwapchainImageReleaseInfo {
                ty: XR_TYPE_SWAPCHAIN_IMAGE_RELEASE_INFO,
                next: std::ptr::null(),
            };
            let rc = unsafe { (self.fns.release_image)(self.color_swapchain, &rel) };
            if rc != XR_SUCCESS {
                return Err(OpenXrError::VulkanInteropFailed(format!(
                    "color xrReleaseSwapchainImage failed ({rc})"
                )));
            }
            if let Some(d_sc) = self.depth_swapchain {
                let _ = unsafe { (self.fns.release_image)(d_sc, &rel) };
            }
            Ok(())
        }

        fn end_frame(&mut self, submit: &OpenXrFrameSubmitDesc) -> Result<(), OpenXrError> {
            match self.waited_token.take() {
                Some(expected) if expected == submit.frame_token => {}
                other => {
                    return Err(OpenXrError::FrameTokenMismatch {
                        expected: other.unwrap_or(0),
                        got: submit.frame_token,
                    });
                }
            }

            let rect = XrRect2Di {
                offset: XrOffset2Di { x: 0, y: 0 },
                extent: XrExtent2Di {
                    width: self.eye_width as i32,
                    height: self.eye_height as i32,
                },
            };

            let depth_infos = self.depth_swapchain.map(|d_sc| {
                [0u32, 1u32].map(|eye| reverse_z_depth_layer_info(d_sc, rect, eye, 0.05, 100.0))
            });
            let depth_submitted = submit.should_render && submit.submit_depth && depth_infos.is_some();

            let passthrough_wanted = *self.requested_passthrough.lock();
            let mut fb_pt_layer: Option<XrCompositionLayerPassthroughFB> = None;
            if let Some(ref mut pt) = self.passthrough {
                if passthrough_wanted && !pt.running {
                    let s1 = unsafe { (pt.start_pt)(pt.passthrough) };
                    let s2 = unsafe { (pt.resume_layer)(pt.layer) };
                    if s1 >= 0 && s2 >= 0 {
                        pt.running = true;
                    }
                } else if !passthrough_wanted && pt.running {
                    let _ = unsafe { (pt.pause_layer)(pt.layer) };
                    let _ = unsafe { (pt.pause_pt)(pt.passthrough) };
                    pt.running = false;
                }
                if pt.running {
                    fb_pt_layer = Some(XrCompositionLayerPassthroughFB {
                        ty: XR_TYPE_COMPOSITION_LAYER_PASSTHROUGH_FB,
                        next: std::ptr::null(),
                        flags: XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT,
                        space: XR_NULL_HANDLE,
                        layer_handle: pt.layer,
                    });
                }
            }
            let fb_pt_active = fb_pt_layer.is_some();
            let blend_mode = negotiate_blend_mode(
                &self.supported_blend_modes,
                passthrough_wanted,
                fb_pt_active,
            );
            let passthrough_active = fb_pt_active
                || blend_mode == XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND
                || blend_mode == XR_ENVIRONMENT_BLEND_MODE_ADDITIVE;

            let views = [0usize, 1usize].map(|eye| {
                let depth_next = match (&depth_infos, submit.submit_depth) {
                    (Some(d), true) => (&d[eye] as *const XrCompositionLayerDepthInfoKHR).cast::<c_void>(),
                    _ => std::ptr::null(),
                };
                let mut pose = self.last_views[eye].pose;
                let q = pose.orientation;
                let norm = (q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w).sqrt();
                if norm.is_finite() && norm > 1e-4 {
                    pose.orientation = XrQuaternionf {
                        x: q.x / norm,
                        y: q.y / norm,
                        z: q.z / norm,
                        w: q.w / norm,
                    };
                } else {
                    pose.orientation = XrQuaternionf {
                        x: 0.0,
                        y: 0.0,
                        z: 0.0,
                        w: 1.0,
                    };
                }
                XrCompositionLayerProjectionView {
                    ty: XR_TYPE_COMPOSITION_LAYER_PROJECTION_VIEW,
                    next: depth_next,
                    pose,
                    fov: self.last_views[eye].fov,
                    sub_image: XrSwapchainSubImage {
                        swapchain: self.color_swapchain,
                        image_rect: rect,
                        image_array_index: eye as u32,
                    },
                }
            });

            if submit.should_render {
                self.flush_dirty_quad_layer();
            }

            let proj_layer = XrCompositionLayerProjection {
                ty: XR_TYPE_COMPOSITION_LAYER_PROJECTION,
                next: std::ptr::null(),
                layer_flags: if passthrough_active {
                    XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT
                } else {
                    0
                },
                space: self.app_space,
                view_count: 2,
                views: views.as_ptr(),
            };

            let quad_layer = self.quad_runtime.as_ref().and_then(|q| {
                if !q.has_valid_content {
                    return None;
                }
                let qspace = if q.config.head_locked && self.view_space != XR_NULL_HANDLE {
                    self.view_space
                } else {
                    self.app_space
                };
                Some(XrCompositionLayerQuad {
                    ty: XR_TYPE_COMPOSITION_LAYER_QUAD,
                    next: std::ptr::null(),
                    layer_flags: XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT
                        | XR_COMPOSITION_LAYER_UNPREMULTIPLIED_ALPHA_BIT,
                    space: qspace,
                    eye_visibility: XR_EYE_VISIBILITY_BOTH,
                    sub_image: XrSwapchainSubImage {
                        swapchain: q.swapchain,
                        image_rect: XrRect2Di {
                            offset: XrOffset2Di { x: 0, y: 0 },
                            extent: XrExtent2Di {
                                width: q.config.width as i32,
                                height: q.config.height as i32,
                            },
                        },
                        image_array_index: 0,
                    },
                    pose: q.config.pose,
                    size: q.config.size,
                })
            });

            let mut layer_ptrs: [*const c_void; 3] = [std::ptr::null(); 3];
            let mut layer_count = 0usize;
            if submit.should_render {
                if let Some(ref pt_l) = fb_pt_layer {
                    layer_ptrs[layer_count] =
                        (pt_l as *const XrCompositionLayerPassthroughFB).cast::<c_void>();
                    layer_count += 1;
                }
                layer_ptrs[layer_count] =
                    (&proj_layer as *const XrCompositionLayerProjection).cast::<c_void>();
                layer_count += 1;
                if let Some(ref ql) = quad_layer {
                    layer_ptrs[layer_count] =
                        (ql as *const XrCompositionLayerQuad).cast::<c_void>();
                    layer_count += 1;
                }
            }
            let layer_count = layer_count as u32;
            let end_info = XrFrameEndInfo {
                ty: XR_TYPE_FRAME_END_INFO,
                next: std::ptr::null(),
                display_time: submit.predicted_display_time_ns,
                environment_blend_mode: blend_mode,
                layer_count,
                layers: if layer_count > 0 {
                    layer_ptrs.as_ptr()
                } else {
                    std::ptr::null()
                },
            };
            let t_end = Instant::now();
            let rc = unsafe { (self.fns.end_frame)(self.session, &end_info) };
            let end_us = t_end.elapsed().as_micros() as u64;
            {
                let mut tel = self.shared_telemetry.lock();
                tel.last_end_frame_us = end_us;
                tel.last_end_frame_rc = rc;
                tel.last_layer_count = layer_count;
                tel.depth_layer_submitted = depth_submitted;
                tel.passthrough_active = passthrough_active;
                tel.active_blend_mode = blend_mode;
                if submit.should_render {
                    tel.frames_submitted += 1;
                }
            }
            if rc < 0 {
                return Err(OpenXrError::VulkanInteropFailed(format!(
                    "xrEndFrame failed ({rc})"
                )));
            }
            Ok(())
        }
    }

    impl Drop for NativeOpenXrFrameDriver {
        fn drop(&mut self) {
            // Drop every wgpu::Texture wrapper BEFORE destroying its OpenXR swapchain!
            if let Some(mut q) = self.quad_runtime.take() {
                q.images.clear();
                unsafe { let _ = (self.fns.destroy_swapchain)(q.swapchain); }
            }
            if let Some(ht) = self.hand_tracking.take() {
                for tr in ht.trackers {
                    if tr != XR_NULL_HANDLE {
                        unsafe { let _ = (ht.destroy_tracker)(tr); }
                    }
                }
            }
            if let Some(pt) = self.passthrough.take() {
                if pt.running {
                    unsafe {
                        let _ = (pt.pause_layer)(pt.layer);
                        let _ = (pt.pause_pt)(pt.passthrough);
                    }
                }
                if pt.layer != XR_NULL_HANDLE {
                    unsafe { let _ = (pt.destroy_layer)(pt.layer); }
                }
                if pt.passthrough != XR_NULL_HANDLE {
                    unsafe { let _ = (pt.destroy_pt)(pt.passthrough); }
                }
            }
            if let Some(fov) = self.foveation.take() {
                if fov.profile != XR_NULL_HANDLE {
                    unsafe { let _ = (fov.destroy_profile)(fov.profile); }
                }
            }
            if let Some(act) = self.actions.take() {
                for sp in act.aim_spaces {
                    if sp != XR_NULL_HANDLE {
                        unsafe { let _ = (self.fns.destroy_space)(sp); }
                    }
                }
                for a in [
                    act.aim_action,
                    act.trigger_action,
                    act.squeeze_action,
                    act.thumbstick_action,
                    act.primary_action,
                    act.secondary_action,
                    act.haptic_action,
                ] {
                    if a != XR_NULL_HANDLE {
                        unsafe { let _ = (act.destroy_action)(a); }
                    }
                }
                if act.action_set != XR_NULL_HANDLE {
                    unsafe { let _ = (act.destroy_action_set)(act.action_set); }
                }
            }
            // OpenXrPresentationState::drop has already cleared color/depth wgpu::Texture wrappers.
            if let Some(d_sc) = self.depth_swapchain.take() {
                unsafe { let _ = (self.fns.destroy_swapchain)(d_sc); }
            }
            if self.color_swapchain != XR_NULL_HANDLE {
                unsafe { let _ = (self.fns.destroy_swapchain)(self.color_swapchain); }
                self.color_swapchain = XR_NULL_HANDLE;
            }
            if self.view_space != XR_NULL_HANDLE {
                unsafe { let _ = (self.fns.destroy_space)(self.view_space); }
                self.view_space = XR_NULL_HANDLE;
            }
            if self.app_space != XR_NULL_HANDLE {
                unsafe { let _ = (self.fns.destroy_space)(self.app_space); }
                self.app_space = XR_NULL_HANDLE;
            }
            if self.session != XR_NULL_HANDLE {
                unsafe { let _ = (self.fns.destroy_session)(self.session); }
                self.session = XR_NULL_HANDLE;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openxr_session_abi_structs_and_constants() {
        assert_eq!(XR_TYPE_SESSION_BEGIN_INFO, 10);
        assert_eq!(XR_TYPE_REFERENCE_SPACE_CREATE_INFO, 37);
        assert_eq!(XR_TYPE_SWAPCHAIN_IMAGE_ACQUIRE_INFO, 55);
        assert_eq!(XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED, 18);
        assert_eq!(XR_REFERENCE_SPACE_TYPE_LOCAL_FLOOR, 1_000_426_000);
        let p = identity_pose();
        assert_eq!(p.orientation.w, 1.0);
        assert_eq!(p.position.y, 0.0);

        // Verify 26-joint hand pinch math (thumb tip [5] vs index tip [10])
        let mut joints = [XrHandJointLocationEXT::default(); XR_HAND_JOINT_COUNT_EXT];
        joints[5].location_flags = XR_SPACE_LOCATION_POSITION_VALID_BIT;
        joints[5].pose.position = XrVector3f { x: 0.0, y: 1.2, z: -0.4 };
        joints[10].location_flags = XR_SPACE_LOCATION_POSITION_VALID_BIT;
        joints[10].pose.position = XrVector3f { x: 0.018, y: 1.2, z: -0.4 };
        let (dist, strength, pinching) = compute_hand_pinch(&joints);
        assert!((dist - 0.018).abs() < 1e-5);
        assert!(strength > 0.9);
        assert!(pinching);

        // Verify hysteresis pinch (2.2cm engage / 3.6cm release prevents threshold flicker)
        joints[10].pose.position.x = 0.030; // 3.0cm: not pinching if previously open
        let (_, _, p_open, mid) = compute_hand_pinch_hysteresis(&joints, false);
        assert!(!p_open);
        assert!((mid[0] - 0.015).abs() < 1e-5);
        let (_, _, p_held, _) = compute_hand_pinch_hysteresis(&joints, true);
        assert!(p_held);

        // Move index tip apart -> pinch releases cleanly above 3.6cm
        joints[10].pose.position.x = 0.08;
        let (dist2, strength2, pinching2) = compute_hand_pinch(&joints);
        assert!((dist2 - 0.08).abs() < 1e-5);
        assert_eq!(strength2, 0.0);
        assert!(!pinching2);

        // Verify frame telemetry missed-period detection
        let mut tel = OpenXrFrameTelemetry::default();
        tel.frames_submitted = 10;
        tel.record_frame_interval(11_000, 11_111_111);
        assert_eq!(tel.missed_period_count, 0);
        tel.record_frame_interval(25_000, 11_111_111);
        assert_eq!(tel.missed_period_count, 1);

        // Verify Khronos XR_KHR_composition_layer_depth Reverse-Z convention (near_z > far_z)
        let d_info = reverse_z_depth_layer_info(
            99,
            XrRect2Di {
                offset: XrOffset2Di { x: 0, y: 0 },
                extent: XrExtent2Di { width: 1920, height: 1920 },
            },
            1,
            0.05,
            100.0,
        );
        assert_eq!(d_info.ty, XR_TYPE_COMPOSITION_LAYER_DEPTH_INFO_KHR);
        assert_eq!(d_info.min_depth, 0.0);
        assert_eq!(d_info.max_depth, 1.0);
        assert!((d_info.near_z - 100.0).abs() < 1e-6);
        assert!((d_info.far_z - 0.05).abs() < 1e-6);
        assert!(d_info.near_z > d_info.far_z);

        // Verify vendor-neutral EnvironmentBlendMode negotiation
        assert_eq!(
            negotiate_blend_mode(&[XR_ENVIRONMENT_BLEND_MODE_OPAQUE], true, false),
            XR_ENVIRONMENT_BLEND_MODE_OPAQUE
        );
        assert_eq!(
            negotiate_blend_mode(
                &[XR_ENVIRONMENT_BLEND_MODE_OPAQUE, XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND],
                true,
                false
            ),
            XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND
        );
        assert_eq!(
            negotiate_blend_mode(
                &[XR_ENVIRONMENT_BLEND_MODE_OPAQUE, XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND],
                true,
                true
            ),
            XR_ENVIRONMENT_BLEND_MODE_OPAQUE
        );
    }
}
