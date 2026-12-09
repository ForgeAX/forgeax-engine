//! Vendor-neutral Khronos OpenXR 1.1 C-ABI bindings, Android JNI loader context
//! bridge, and `XR_KHR_vulkan_enable2` -> `wgpu_hal::vulkan` takeover.
//!
//! Zero vendor-specific concepts (`Pico`, `Quest`, etc.) live here: this module
//! speaks strictly standard Khronos OpenXR 1.1 + `XR_KHR_vulkan_enable2` +
//! `XR_KHR_android_create_instance` / `XR_KHR_loader_init_android` and probes
//! optional extensions (`XR_KHR_composition_layer_depth`, `XR_EXT_hand_tracking`,
//! `XR_FB_passthrough`) dynamically at runtime.

use parking_lot::Mutex;
use std::ffi::{c_char, c_void};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

// ---------------------------------------------------------------------------
// Khronos OpenXR 1.1 Standard C-ABI Types & Structure Type Constants
// ---------------------------------------------------------------------------

pub type XrResult = i32;
pub type XrVersion = u64;
pub type XrTime = i64;
pub type XrDuration = i64;
pub type XrBool32 = u32;
pub type XrFlags64 = u64;
pub type XrInstance = u64;
pub type XrSystemId = u64;
pub type XrSession = u64;
pub type XrSpace = u64;
pub type XrSwapchain = u64;
pub type XrActionSet = u64;
pub type XrAction = u64;
pub type XrPath = u64;
pub type XrHandTrackerEXT = u64;
pub type XrFoveationProfileFB = u64;
pub type XrPassthroughFB = u64;
pub type XrPassthroughLayerFB = u64;
pub type XrStructureType = u32;

pub const XR_SUCCESS: XrResult = 0;
pub const XR_ERROR_API_VERSION_UNSUPPORTED: XrResult = -4;
pub const XR_FALSE: XrBool32 = 0;
pub const XR_TRUE: XrBool32 = 1;
pub const XR_NULL_HANDLE: u64 = 0;
pub const XR_NULL_SYSTEM_ID: XrSystemId = 0;

pub const XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY: u32 = 1;
pub const XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO: u32 = 2;
pub const XR_ENVIRONMENT_BLEND_MODE_OPAQUE: u32 = 1;
pub const XR_ENVIRONMENT_BLEND_MODE_ADDITIVE: u32 = 2;
pub const XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND: u32 = 3;

pub const XR_SWAPCHAIN_USAGE_COLOR_ATTACHMENT_BIT: XrFlags64 = 0x0000_0001;
pub const XR_SWAPCHAIN_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT: XrFlags64 = 0x0000_0002;
pub const XR_SWAPCHAIN_USAGE_TRANSFER_DST_BIT: XrFlags64 = 0x0000_0010;
pub const XR_SWAPCHAIN_USAGE_SAMPLED_BIT: XrFlags64 = 0x0000_0020;

pub const XR_COMPOSITION_LAYER_BLEND_TEXTURE_SOURCE_ALPHA_BIT: XrFlags64 = 0x0000_0002;
pub const XR_COMPOSITION_LAYER_UNPREMULTIPLIED_ALPHA_BIT: XrFlags64 = 0x0000_0004;
pub const XR_EYE_VISIBILITY_BOTH: u32 = 0;

pub const XR_ACTION_TYPE_BOOLEAN_INPUT: u32 = 1;
pub const XR_ACTION_TYPE_FLOAT_INPUT: u32 = 2;
pub const XR_ACTION_TYPE_VECTOR2F_INPUT: u32 = 3;
pub const XR_ACTION_TYPE_POSE_INPUT: u32 = 4;
pub const XR_ACTION_TYPE_VIBRATION_OUTPUT: u32 = 100;

pub const XR_MIN_HAPTIC_DURATION: XrDuration = -1;
pub const XR_FREQUENCY_UNSPECIFIED: f32 = 0.0;

pub const XR_TYPE_HAPTIC_VIBRATION: XrStructureType = 13;
pub const XR_TYPE_HAPTIC_ACTION_INFO: XrStructureType = 59;

pub const XR_TYPE_FOVEATION_PROFILE_CREATE_INFO_FB: XrStructureType = 1_000_114_000;
pub const XR_TYPE_SWAPCHAIN_CREATE_INFO_FOVEATION_FB: XrStructureType = 1_000_114_001;
pub const XR_TYPE_SWAPCHAIN_STATE_FOVEATION_FB: XrStructureType = 1_000_114_002;
pub const XR_TYPE_FOVEATION_LEVEL_PROFILE_CREATE_INFO_FB: XrStructureType = 1_000_115_000;
pub const XR_SWAPCHAIN_CREATE_FOVEATION_SCALED_BIN_BIT_FB: XrFlags64 = 0x0000_0001;
pub const XR_SWAPCHAIN_CREATE_FOVEATION_FRAGMENT_DENSITY_MAP_BIT_FB: XrFlags64 = 0x0000_0002;
pub const XR_FOVEATION_LEVEL_NONE_FB: u32 = 0;
pub const XR_FOVEATION_LEVEL_LOW_FB: u32 = 1;
pub const XR_FOVEATION_LEVEL_MEDIUM_FB: u32 = 2;
pub const XR_FOVEATION_LEVEL_HIGH_FB: u32 = 3;
pub const XR_FOVEATION_DYNAMIC_DISABLED_FB: u32 = 0;
pub const XR_FOVEATION_DYNAMIC_LEVEL_ENABLED_FB: u32 = 1;

pub const XR_TYPE_PASSTHROUGH_CREATE_INFO_FB: XrStructureType = 1_000_118_001;
pub const XR_TYPE_PASSTHROUGH_LAYER_CREATE_INFO_FB: XrStructureType = 1_000_118_002;
pub const XR_TYPE_COMPOSITION_LAYER_PASSTHROUGH_FB: XrStructureType = 1_000_118_003;
pub const XR_PASSTHROUGH_IS_RUNNING_AT_CREATION_BIT_FB: XrFlags64 = 0x0000_0001;
pub const XR_PASSTHROUGH_LAYER_PURPOSE_RECONSTRUCTION_FB: u32 = 0;

pub const XR_SPACE_LOCATION_ORIENTATION_VALID_BIT: XrFlags64 = 0x0000_0001;
pub const XR_SPACE_LOCATION_POSITION_VALID_BIT: XrFlags64 = 0x0000_0002;
pub const XR_SPACE_LOCATION_ORIENTATION_TRACKED_BIT: XrFlags64 = 0x0000_0004;
pub const XR_SPACE_LOCATION_POSITION_TRACKED_BIT: XrFlags64 = 0x0000_0008;

pub const XR_HAND_LEFT_EXT: u32 = 1;
pub const XR_HAND_RIGHT_EXT: u32 = 2;
pub const XR_HAND_JOINT_SET_DEFAULT_EXT: u32 = 0;
pub const XR_HAND_JOINT_COUNT_EXT: usize = 26;

pub const XR_TYPE_ACTION_STATE_BOOLEAN: XrStructureType = 23;
pub const XR_TYPE_ACTION_STATE_FLOAT: XrStructureType = 24;
pub const XR_TYPE_ACTION_STATE_VECTOR2F: XrStructureType = 25;
pub const XR_TYPE_ACTION_STATE_POSE: XrStructureType = 27;
pub const XR_TYPE_ACTION_SET_CREATE_INFO: XrStructureType = 28;
pub const XR_TYPE_ACTION_CREATE_INFO: XrStructureType = 29;
pub const XR_TYPE_ACTION_SPACE_CREATE_INFO: XrStructureType = 38;
pub const XR_TYPE_SPACE_LOCATION: XrStructureType = 42;
pub const XR_TYPE_INTERACTION_PROFILE_SUGGESTED_BINDING: XrStructureType = 51;
pub const XR_TYPE_ACTION_STATE_GET_INFO: XrStructureType = 58;
pub const XR_TYPE_SESSION_ACTION_SETS_ATTACH_INFO: XrStructureType = 60;
pub const XR_TYPE_ACTIONS_SYNC_INFO: XrStructureType = 61;
pub const XR_TYPE_SYSTEM_HAND_TRACKING_PROPERTIES_EXT: XrStructureType = 1_000_051_000;
pub const XR_TYPE_HAND_TRACKER_CREATE_INFO_EXT: XrStructureType = 1_000_051_001;
pub const XR_TYPE_HAND_JOINTS_LOCATE_INFO_EXT: XrStructureType = 1_000_051_002;
pub const XR_TYPE_HAND_JOINT_LOCATIONS_EXT: XrStructureType = 1_000_051_003;

pub const XR_TYPE_EXTENSION_PROPERTIES: XrStructureType = 2;
pub const XR_TYPE_INSTANCE_CREATE_INFO: XrStructureType = 3;
pub const XR_TYPE_SYSTEM_GET_INFO: XrStructureType = 4;
pub const XR_TYPE_VIEW_LOCATE_INFO: XrStructureType = 6;
pub const XR_TYPE_VIEW: XrStructureType = 7;
pub const XR_TYPE_SESSION_CREATE_INFO: XrStructureType = 8;
pub const XR_TYPE_SWAPCHAIN_CREATE_INFO: XrStructureType = 9;
pub const XR_TYPE_FRAME_END_INFO: XrStructureType = 12;
pub const XR_TYPE_FRAME_WAIT_INFO: XrStructureType = 33;
pub const XR_TYPE_COMPOSITION_LAYER_PROJECTION: XrStructureType = 35;
pub const XR_TYPE_COMPOSITION_LAYER_QUAD: XrStructureType = 36;
pub const XR_TYPE_FRAME_STATE: XrStructureType = 44;
pub const XR_TYPE_FRAME_BEGIN_INFO: XrStructureType = 46;
pub const XR_TYPE_COMPOSITION_LAYER_PROJECTION_VIEW: XrStructureType = 48;

pub const XR_TYPE_COMPOSITION_LAYER_DEPTH_INFO_KHR: XrStructureType = 1_000_010_000;
pub const XR_TYPE_INSTANCE_CREATE_INFO_ANDROID_KHR: XrStructureType = 1_000_008_000;
pub const XR_TYPE_GRAPHICS_BINDING_VULKAN2_KHR: XrStructureType = 1_000_025_000;
pub const XR_TYPE_SWAPCHAIN_IMAGE_VULKAN2_KHR: XrStructureType = 1_000_025_001;
pub const XR_TYPE_GRAPHICS_REQUIREMENTS_VULKAN2_KHR: XrStructureType = 1_000_025_002;
pub const XR_TYPE_LOADER_INIT_INFO_ANDROID_KHR: XrStructureType = 1_000_089_000;
pub const XR_TYPE_VULKAN_INSTANCE_CREATE_INFO_KHR: XrStructureType = 1_000_090_000;
pub const XR_TYPE_VULKAN_DEVICE_CREATE_INFO_KHR: XrStructureType = 1_000_090_001;
pub const XR_TYPE_VULKAN_GRAPHICS_DEVICE_GET_INFO_KHR: XrStructureType = 1_000_090_003;

pub const fn xr_make_version(major: u16, minor: u16, patch: u32) -> XrVersion {
    ((major as u64 & 0xFFFF) << 48)
        | ((minor as u64 & 0xFFFF) << 32)
        | (patch as u64 & 0xFFFF_FFFF)
}

pub const XR_API_VERSION_1_0: XrVersion = xr_make_version(1, 0, 0);
pub const XR_API_VERSION_1_1: XrVersion = xr_make_version(1, 1, 0);

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct XrQuaternionf {
    pub x: f32,
    pub y: f32,
    pub z: f32,
    pub w: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct XrVector2f {
    pub x: f32,
    pub y: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct XrVector3f {
    pub x: f32,
    pub y: f32,
    pub z: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct XrPosef {
    pub orientation: XrQuaternionf,
    pub position: XrVector3f,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct XrFovf {
    pub angle_left: f32,
    pub angle_right: f32,
    pub angle_up: f32,
    pub angle_down: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct XrOffset2Di {
    pub x: i32,
    pub y: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct XrExtent2Di {
    pub width: i32,
    pub height: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct XrRect2Di {
    pub offset: XrOffset2Di,
    pub extent: XrExtent2Di,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct XrExtent2Df {
    pub width: f32,
    pub height: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrLoaderInitInfoAndroidKHR {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub application_vm: *mut c_void,
    pub application_context: *mut c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrInstanceCreateInfoAndroidKHR {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub application_vm: *mut c_void,
    pub application_activity: *mut c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrExtensionProperties {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub extension_name: [u8; 128],
    pub extension_version: u32,
}

/// Capabilities discovered dynamically via `xrEnumerateInstanceExtensionProperties`
/// (strictly vendor-neutral — zero hardcoded vendor branches in engine core).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OpenXrDiscoveredExtensions {
    pub vulkan_enable2: bool,
    pub depth_layer: bool,
    pub hand_tracking: bool,
    pub passthrough: bool,
    pub foveation: bool,
    pub display_refresh_rate: bool,
    pub body_tracking: bool,
}

impl OpenXrDiscoveredExtensions {
    pub fn from_extension_names<'a>(names: impl IntoIterator<Item = &'a str>) -> Self {
        let mut caps = Self::default();
        for name in names {
            match name {
                "XR_KHR_vulkan_enable2" => caps.vulkan_enable2 = true,
                "XR_KHR_composition_layer_depth" => caps.depth_layer = true,
                "XR_EXT_hand_tracking" => caps.hand_tracking = true,
                "XR_FB_passthrough" | "XR_HTC_passthrough" => caps.passthrough = true,
                "XR_FB_foveation" | "XR_FB_foveation_vulkan" => caps.foveation = true,
                "XR_FB_display_refresh_rate" => caps.display_refresh_rate = true,
                "XR_FB_body_tracking" | "XR_BD_body_tracking" => caps.body_tracking = true,
                _ => {}
            }
        }
        caps
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrApplicationInfo {
    pub application_name: [u8; 128],
    pub application_version: u32,
    pub engine_name: [u8; 128],
    pub engine_version: u32,
    pub api_version: XrVersion,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrInstanceCreateInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub create_flags: XrFlags64,
    pub application_info: XrApplicationInfo,
    pub enabled_api_layer_count: u32,
    pub enabled_api_layer_names: *const *const c_char,
    pub enabled_extension_count: u32,
    pub enabled_extension_names: *const *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSystemGetInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub form_factor: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrGraphicsRequirementsVulkan2KHR {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub min_api_version_supported: XrVersion,
    pub max_api_version_supported: XrVersion,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrVulkanInstanceCreateInfoKHR {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub system_id: XrSystemId,
    pub create_flags: XrFlags64,
    pub pfn_get_instance_proc_addr: *const c_void,
    pub vulkan_create_info: *const c_void,
    pub vulkan_allocator: *const c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrVulkanGraphicsDeviceGetInfoKHR {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub system_id: XrSystemId,
    pub vulkan_instance: *mut c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrVulkanDeviceCreateInfoKHR {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub system_id: XrSystemId,
    pub create_flags: XrFlags64,
    pub pfn_get_instance_proc_addr: *const c_void,
    pub vulkan_physical_device: *mut c_void,
    pub vulkan_create_info: *const c_void,
    pub vulkan_allocator: *const c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrGraphicsBindingVulkan2KHR {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub instance: *mut c_void,
    pub physical_device: *mut c_void,
    pub device: *mut c_void,
    pub queue_family_index: u32,
    pub queue_index: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSwapchainCreateInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub create_flags: XrFlags64,
    pub usage_flags: XrFlags64,
    pub format: i64,
    pub sample_count: u32,
    pub width: u32,
    pub height: u32,
    pub face_count: u32,
    pub array_size: u32,
    pub mip_count: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSwapchainImageVulkan2KHR {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub image: u64, // VkImage non-dispatchable handle
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrFrameState {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub predicted_display_time: XrTime,
    pub predicted_display_period: XrDuration,
    pub should_render: XrBool32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSwapchainSubImage {
    pub swapchain: XrSwapchain,
    pub image_rect: XrRect2Di,
    pub image_array_index: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrCompositionLayerDepthInfoKHR {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub sub_image: XrSwapchainSubImage,
    pub min_depth: f32,
    pub max_depth: f32,
    pub near_z: f32,
    pub far_z: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrCompositionLayerProjectionView {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub pose: XrPosef,
    pub fov: XrFovf,
    pub sub_image: XrSwapchainSubImage,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrCompositionLayerProjection {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub layer_flags: XrFlags64,
    pub space: XrSpace,
    pub view_count: u32,
    pub views: *const XrCompositionLayerProjectionView,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrCompositionLayerQuad {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub layer_flags: XrFlags64,
    pub space: XrSpace,
    pub eye_visibility: u32,
    pub sub_image: XrSwapchainSubImage,
    pub pose: XrPosef,
    pub size: XrExtent2Df,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrActionSetCreateInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub action_set_name: [u8; 64],
    pub localized_action_set_name: [u8; 128],
    pub priority: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrActionCreateInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub action_name: [u8; 64],
    pub action_type: u32,
    pub count_subaction_paths: u32,
    pub subaction_paths: *const XrPath,
    pub localized_action_name: [u8; 128],
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrActionSuggestedBinding {
    pub action: XrAction,
    pub binding: XrPath,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrInteractionProfileSuggestedBinding {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub interaction_profile: XrPath,
    pub count_suggested_bindings: u32,
    pub suggested_bindings: *const XrActionSuggestedBinding,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSessionActionSetsAttachInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub count_action_sets: u32,
    pub action_sets: *const XrActionSet,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrActionSpaceCreateInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub action: XrAction,
    pub subaction_path: XrPath,
    pub pose_in_action_space: XrPosef,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrActiveActionSet {
    pub action_set: XrActionSet,
    pub subaction_path: XrPath,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrActionsSyncInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub count_active_action_sets: u32,
    pub active_action_sets: *const XrActiveActionSet,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrActionStateGetInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub action: XrAction,
    pub subaction_path: XrPath,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrActionStateBoolean {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub current_state: XrBool32,
    pub changed_since_last_sync: XrBool32,
    pub last_change_time: XrTime,
    pub is_active: XrBool32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrActionStateFloat {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub current_state: f32,
    pub changed_since_last_sync: XrBool32,
    pub last_change_time: XrTime,
    pub is_active: XrBool32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrActionStateVector2f {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub current_state: XrVector2f,
    pub changed_since_last_sync: XrBool32,
    pub last_change_time: XrTime,
    pub is_active: XrBool32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSpaceLocation {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub location_flags: XrFlags64,
    pub pose: XrPosef,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrHandTrackerCreateInfoEXT {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub hand: u32,
    pub hand_joint_set: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrHandJointsLocateInfoEXT {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub base_space: XrSpace,
    pub time: XrTime,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct XrHandJointLocationEXT {
    pub location_flags: XrFlags64,
    pub pose: XrPosef,
    pub radius: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrHandJointLocationsEXT {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub is_active: XrBool32,
    pub joint_count: u32,
    pub joint_locations: *mut XrHandJointLocationEXT,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrHapticActionInfo {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub action: XrAction,
    pub subaction_path: XrPath,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrHapticVibration {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub duration: XrDuration,
    pub frequency: f32,
    pub amplitude: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrFoveationProfileCreateInfoFB {
    pub ty: XrStructureType,
    pub next: *mut c_void,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrFoveationLevelProfileCreateInfoFB {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub level: u32,
    pub vertical_offset: f32,
    pub dynamic: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSwapchainCreateInfoFoveationFB {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub flags: XrFlags64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrSwapchainStateFoveationFB {
    pub ty: XrStructureType,
    pub next: *mut c_void,
    pub flags: XrFlags64,
    pub profile: XrFoveationProfileFB,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrPassthroughCreateInfoFB {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub flags: XrFlags64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrPassthroughLayerCreateInfoFB {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub passthrough: XrPassthroughFB,
    pub flags: XrFlags64,
    pub purpose: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct XrCompositionLayerPassthroughFB {
    pub ty: XrStructureType,
    pub next: *const c_void,
    pub flags: XrFlags64,
    pub space: XrSpace,
    pub layer_handle: XrPassthroughLayerFB,
}

// ---------------------------------------------------------------------------
// Thread-Safe Android JNI Loader Context (populated by `android_jni.cc`)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default)]
pub struct AndroidXrContext {
    pub java_vm: usize,
    pub activity_global_ref: usize,
}

static ANDROID_XR_CTX: OnceLock<Mutex<AndroidXrContext>> = OnceLock::new();
static XR_LIFECYCLE_RESUMED: AtomicBool = AtomicBool::new(false);

fn android_xr_ctx() -> &'static Mutex<AndroidXrContext> {
    ANDROID_XR_CTX.get_or_init(|| Mutex::new(AndroidXrContext::default()))
}

pub fn get_android_xr_context() -> AndroidXrContext {
    *android_xr_ctx().lock()
}

pub fn is_xr_lifecycle_resumed() -> bool {
    XR_LIFECYCLE_RESUMED.load(Ordering::Acquire)
}

/// Returns true when the host has an Android OpenXR JNI context bound (or when
/// `openxr-vulkan` dynamic loader probing succeeds on Android/Linux).
pub fn is_openxr_loader_attached() -> bool {
    let ctx = get_android_xr_context();
    if ctx.java_vm != 0 && ctx.activity_global_ref != 0 {
        return true;
    }
    #[cfg(all(
        feature = "openxr-vulkan",
        any(target_os = "android", target_os = "linux")
    ))]
    {
        return vulkan_takeover::probe_loader_library();
    }
    #[cfg(not(all(
        feature = "openxr-vulkan",
        any(target_os = "android", target_os = "linux")
    )))]
    {
        false
    }
}

/// Called from `ForgeaxXrActivity.nativeInitializeOpenXrLoader` via `android_jni.cc`.
#[no_mangle]
pub unsafe extern "C" fn forgeax_xr_set_android_context(
    java_vm: *mut c_void,
    activity_global_ref: *mut c_void,
) {
    let mut guard = android_xr_ctx().lock();
    guard.java_vm = java_vm as usize;
    guard.activity_global_ref = activity_global_ref as usize;
}

/// Called from `ForgeaxXrActivity.nativeShutdownXr` via `android_jni.cc` before
/// deleting the Activity GlobalRef.
#[no_mangle]
pub extern "C" fn forgeax_xr_clear_android_context() {
    let mut guard = android_xr_ctx().lock();
    guard.java_vm = 0;
    guard.activity_global_ref = 0;
    XR_LIFECYCLE_RESUMED.store(false, Ordering::Release);
}

/// Called from `ForgeaxXrActivity.nativeOnXrLifecycleState` via `android_jni.cc`.
#[no_mangle]
pub extern "C" fn forgeax_xr_set_lifecycle_resumed(resumed: u8) {
    XR_LIFECYCLE_RESUMED.store(resumed != 0, Ordering::Release);
}

// ---------------------------------------------------------------------------
// Real `XR_KHR_vulkan_enable2` + `wgpu_hal::vulkan` Takeover (Android / Linux)
// ---------------------------------------------------------------------------

#[cfg(all(
    feature = "openxr-vulkan",
    any(target_os = "android", target_os = "linux")
))]
pub mod vulkan_takeover {
    use super::*;
    use ash::vk;
    use ash::vk::Handle as _;
    use std::ffi::{CStr, CString};

    pub type PfnXrGetInstanceProcAddr =
        unsafe extern "C" fn(XrInstance, *const c_char, *mut *const c_void) -> XrResult;
    pub type PfnXrEnumerateInstanceExtensionProperties = unsafe extern "C" fn(
        *const c_char,
        u32,
        *mut u32,
        *mut XrExtensionProperties,
    ) -> XrResult;
    pub type PfnXrInitializeLoaderKHR =
        unsafe extern "C" fn(*const XrLoaderInitInfoAndroidKHR) -> XrResult;
    pub type PfnXrCreateInstance =
        unsafe extern "C" fn(*const XrInstanceCreateInfo, *mut XrInstance) -> XrResult;
    pub type PfnXrDestroyInstance = unsafe extern "C" fn(XrInstance) -> XrResult;
    pub type PfnXrGetSystem =
        unsafe extern "C" fn(XrInstance, *const XrSystemGetInfo, *mut XrSystemId) -> XrResult;
    pub type PfnXrGetVulkanGraphicsRequirements2KHR = unsafe extern "C" fn(
        XrInstance,
        XrSystemId,
        *mut XrGraphicsRequirementsVulkan2KHR,
    ) -> XrResult;
    pub type PfnXrCreateVulkanInstanceKHR = unsafe extern "C" fn(
        XrInstance,
        *const XrVulkanInstanceCreateInfoKHR,
        *mut vk::Instance,
        *mut vk::Result,
    ) -> XrResult;
    pub type PfnXrGetVulkanGraphicsDevice2KHR = unsafe extern "C" fn(
        XrInstance,
        *const XrVulkanGraphicsDeviceGetInfoKHR,
        *mut vk::PhysicalDevice,
    ) -> XrResult;
    pub type PfnXrCreateVulkanDeviceKHR = unsafe extern "C" fn(
        XrInstance,
        *const XrVulkanDeviceCreateInfoKHR,
        *mut vk::Device,
        *mut vk::Result,
    ) -> XrResult;

    const LOADER_SONAME: &str = if cfg!(target_os = "android") {
        "libopenxr_loader.so"
    } else {
        "libopenxr_loader.so.1"
    };

    pub fn probe_loader_library() -> bool {
        unsafe { libloading::Library::new(LOADER_SONAME).is_ok() }
    }

    /// Holds an OpenXR 1.1 `XrInstance` + `XrSystemId` bootstrapped via
    /// `XR_KHR_vulkan_enable2`, paired with the wrapped `wgpu::Device` & `Queue`
    /// created through `wgpu_hal::vulkan::{Instance::from_raw, Adapter::device_from_raw}`.
    pub struct OpenXrVulkanTakeover {
        pub loader: libloading::Library,
        pub xr_instance: XrInstance,
        pub xr_system_id: XrSystemId,
        pub negotiated_api_version: XrVersion,
        pub discovered_extensions: OpenXrDiscoveredExtensions,
        pub extension_names: Vec<String>,
        pub multiview_enabled: bool,
        pub multisample_array_enabled: bool,
        pub pfn_destroy_instance: PfnXrDestroyInstance,
        pub wgpu_instance: wgpu::Instance,
        pub wgpu_adapter: wgpu::Adapter,
        pub wgpu_device: wgpu::Device,
        pub wgpu_queue: wgpu::Queue,
        pub graphics_binding: XrGraphicsBindingVulkan2KHR,
    }

    impl OpenXrVulkanTakeover {
        /// Wraps an external OpenXR `VkImage` (2-layer `D2Array`) into a `wgpu::Texture`
        /// without transferring destruction ownership (`TextureMemory::External` + no-op
        /// drop callback so OpenXR retains `xrDestroySwapchain` ownership).
        ///
        /// # Safety
        /// `vk_image` must be a valid `VkImage` belonging to `self.wgpu_device`'s
        /// underlying `VkDevice` matching `width`, `height`, `array_layers`, and `format`.
        pub unsafe fn wrap_swapchain_image(
            &self,
            vk_image: u64,
            width: u32,
            height: u32,
            array_layers: u32,
            format: wgpu::TextureFormat,
            usage: wgpu::TextureUsages,
            label: &'static str,
        ) -> Result<wgpu::Texture, String> {
            let hal_uses = if format.is_depth_stencil_format() {
                wgpu::TextureUses::DEPTH_STENCIL_WRITE | wgpu::TextureUses::RESOURCE
            } else {
                let mut u = wgpu::TextureUses::COLOR_TARGET
                    | wgpu::TextureUses::COPY_SRC
                    | wgpu::TextureUses::RESOURCE;
                if usage.contains(wgpu::TextureUsages::COPY_DST) {
                    u |= wgpu::TextureUses::COPY_DST;
                }
                u
            };
            let extent = wgpu::Extent3d {
                width: width.max(1),
                height: height.max(1),
                depth_or_array_layers: array_layers.max(1),
            };
            let hal_desc = wgpu_hal::TextureDescriptor {
                label: Some(label),
                size: extent,
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: hal_uses,
                memory_flags: wgpu_hal::MemoryFlags::empty(),
                view_formats: Vec::new(),
            };
            let hal_tex = self
                .wgpu_device
                .as_hal::<wgpu_hal::api::Vulkan>()
                .ok_or_else(|| "wgpu device is not backed by Vulkan HAL".to_owned())?
                .texture_from_raw(
                    vk::Image::from_raw(vk_image),
                    &hal_desc,
                    Some(Box::new(|| {
                        // OpenXR owns VkImage destruction via xrDestroySwapchain.
                    })),
                    wgpu_hal::vulkan::TextureMemory::External,
                );
            let wgpu_desc = wgpu::TextureDescriptor {
                label: Some(label),
                size: extent,
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage,
                view_formats: &[],
            };
            Ok(self.wgpu_device.create_texture_from_hal::<wgpu_hal::api::Vulkan>(
                hal_tex,
                &wgpu_desc,
                wgpu::TextureUses::UNINITIALIZED,
            ))
        }
    }

    impl Drop for OpenXrVulkanTakeover {
        fn drop(&mut self) {
            if self.xr_instance != XR_NULL_HANDLE {
                unsafe {
                    let _ = (self.pfn_destroy_instance)(self.xr_instance);
                }
                self.xr_instance = XR_NULL_HANDLE;
            }
        }
    }

    /// Executes the full OpenXR 1.1 `XR_KHR_vulkan_enable2` -> `wgpu_hal::vulkan`
    /// takeover sequence required for zero-copy Vulkan swapchain presentation.
    pub fn bootstrap_openxr_vulkan(app_name: &str) -> Result<OpenXrVulkanTakeover, String> {
        let loader = unsafe { libloading::Library::new(LOADER_SONAME) }.map_err(|e| {
            format!("xr-runtime-unavailable: failed to load {LOADER_SONAME}: {e}")
        })?;
        let get_proc: PfnXrGetInstanceProcAddr = unsafe {
            *loader
                .get::<PfnXrGetInstanceProcAddr>(b"xrGetInstanceProcAddr\0")
                .map_err(|e| format!("xr-runtime-unavailable: missing xrGetInstanceProcAddr: {e}"))?
        };

        // Step 1: On Android, initialize the packaged OpenXR loader with JavaVM + Activity.
        #[cfg(target_os = "android")]
        let android_ctx = {
            let ctx = get_android_xr_context();
            if ctx.java_vm == 0 || ctx.activity_global_ref == 0 {
                return Err(
                    "xr-runtime-unavailable: Android JavaVM/Activity not registered via ForgeaxXrActivity"
                        .to_owned(),
                );
            }
            let init_name = CString::new("xrInitializeLoaderKHR").unwrap();
            let mut raw_fn: *const c_void = std::ptr::null();
            let rc = unsafe { get_proc(XR_NULL_HANDLE, init_name.as_ptr(), &mut raw_fn) };
            if rc == XR_SUCCESS && !raw_fn.is_null() {
                let pfn: PfnXrInitializeLoaderKHR = unsafe { std::mem::transmute(raw_fn) };
                let info = XrLoaderInitInfoAndroidKHR {
                    ty: XR_TYPE_LOADER_INIT_INFO_ANDROID_KHR,
                    next: std::ptr::null(),
                    application_vm: ctx.java_vm as *mut c_void,
                    application_context: ctx.activity_global_ref as *mut c_void,
                };
                let irc = unsafe { pfn(&info) };
                if irc != XR_SUCCESS {
                    return Err(format!("xr-vulkan-interop-failed: xrInitializeLoaderKHR={irc}"));
                }
            }
            ctx
        };

        // Step 1.5: Dynamically probe runtime-supported OpenXR extensions.
        let mut extension_names: Vec<String> = Vec::new();
        {
            let enum_ext_name = CString::new("xrEnumerateInstanceExtensionProperties").unwrap();
            let mut raw_enum_ext: *const c_void = std::ptr::null();
            if unsafe { get_proc(XR_NULL_HANDLE, enum_ext_name.as_ptr(), &mut raw_enum_ext) }
                == XR_SUCCESS
                && !raw_enum_ext.is_null()
            {
                let pfn_enum_ext: PfnXrEnumerateInstanceExtensionProperties =
                    unsafe { std::mem::transmute(raw_enum_ext) };
                let mut ext_count = 0u32;
                let rc1 = unsafe {
                    pfn_enum_ext(std::ptr::null(), 0, &mut ext_count, std::ptr::null_mut())
                };
                if rc1 == XR_SUCCESS && ext_count > 0 {
                    let mut props = vec![
                        XrExtensionProperties {
                            ty: XR_TYPE_EXTENSION_PROPERTIES,
                            next: std::ptr::null_mut(),
                            extension_name: [0u8; 128],
                            extension_version: 0,
                        };
                        ext_count as usize
                    ];
                    let rc2 = unsafe {
                        pfn_enum_ext(
                            std::ptr::null(),
                            ext_count,
                            &mut ext_count,
                            props.as_mut_ptr(),
                        )
                    };
                    if rc2 == XR_SUCCESS {
                        for p in &props[..(ext_count as usize).min(props.len())] {
                            let nul = p
                                .extension_name
                                .iter()
                                .position(|&b| b == 0)
                                .unwrap_or(p.extension_name.len());
                            if let Ok(s) = std::str::from_utf8(&p.extension_name[..nul]) {
                                extension_names.push(s.to_owned());
                            }
                        }
                    }
                }
            }
        }
        let discovered_extensions = OpenXrDiscoveredExtensions::from_extension_names(
            extension_names.iter().map(|s| s.as_str()),
        );

        // Step 2: Create OpenXR 1.1 instance (graceful fallback to 1.0 if runtime rejects 1.1)
        // requesting XR_KHR_vulkan_enable2 (+ Android create info + optional depth layer).
        let create_name = CString::new("xrCreateInstance").unwrap();
        let mut raw_create: *const c_void = std::ptr::null();
        let rc = unsafe { get_proc(XR_NULL_HANDLE, create_name.as_ptr(), &mut raw_create) };
        if rc != XR_SUCCESS || raw_create.is_null() {
            return Err(format!("xr-runtime-unavailable: xrCreateInstance lookup failed ({rc})"));
        }
        let pfn_create_instance: PfnXrCreateInstance = unsafe { std::mem::transmute(raw_create) };

        let ext_vk2 = CString::new("XR_KHR_vulkan_enable2").unwrap();
        let ext_depth = CString::new("XR_KHR_composition_layer_depth").unwrap();
        let ext_hand = CString::new("XR_EXT_hand_tracking").unwrap();
        let ext_refresh = CString::new("XR_FB_display_refresh_rate").unwrap();
        let ext_fov = CString::new("XR_FB_foveation").unwrap();
        let ext_fov_cfg = CString::new("XR_FB_foveation_configuration").unwrap();
        let ext_fov_vk = CString::new("XR_FB_foveation_vulkan").unwrap();
        let ext_sc_update = CString::new("XR_FB_swapchain_update_state").unwrap();
        let ext_passthrough = CString::new("XR_FB_passthrough").unwrap();
        #[cfg(target_os = "android")]
        let ext_android = CString::new("XR_KHR_android_create_instance").unwrap();
        let has_ext = |name: &str| extension_names.iter().any(|e| e == name);
        let ext_ptrs: Vec<*const c_char> = {
            let mut v = vec![ext_vk2.as_ptr()];
            #[cfg(target_os = "android")]
            v.push(ext_android.as_ptr());
            if discovered_extensions.depth_layer {
                v.push(ext_depth.as_ptr());
            }
            if discovered_extensions.hand_tracking {
                v.push(ext_hand.as_ptr());
            }
            if discovered_extensions.display_refresh_rate {
                v.push(ext_refresh.as_ptr());
            }
            if discovered_extensions.passthrough {
                v.push(ext_passthrough.as_ptr());
            }
            if has_ext("XR_FB_foveation")
                && has_ext("XR_FB_foveation_configuration")
                && has_ext("XR_FB_swapchain_update_state")
            {
                v.push(ext_fov.as_ptr());
                v.push(ext_fov_cfg.as_ptr());
                v.push(ext_sc_update.as_ptr());
                if has_ext("XR_FB_foveation_vulkan") {
                    v.push(ext_fov_vk.as_ptr());
                }
            }
            v
        };

        let mut app_info = XrApplicationInfo {
            application_name: [0u8; 128],
            application_version: 1,
            engine_name: [0u8; 128],
            engine_version: 1,
            api_version: XR_API_VERSION_1_1,
        };
        let app_bytes = app_name.as_bytes();
        let app_len = app_bytes.len().min(127);
        app_info.application_name[..app_len].copy_from_slice(&app_bytes[..app_len]);
        let eng_bytes = b"ForgeAX";
        app_info.engine_name[..eng_bytes.len()].copy_from_slice(eng_bytes);

        #[cfg(target_os = "android")]
        let android_next = XrInstanceCreateInfoAndroidKHR {
            ty: XR_TYPE_INSTANCE_CREATE_INFO_ANDROID_KHR,
            next: std::ptr::null(),
            application_vm: android_ctx.java_vm as *mut c_void,
            application_activity: android_ctx.activity_global_ref as *mut c_void,
        };
        #[cfg(target_os = "android")]
        let next_ptr = (&android_next as *const XrInstanceCreateInfoAndroidKHR).cast::<c_void>();
        #[cfg(not(target_os = "android"))]
        let next_ptr = std::ptr::null();

        let mut negotiated_api_version = XR_API_VERSION_1_1;
        let mut create_info = XrInstanceCreateInfo {
            ty: XR_TYPE_INSTANCE_CREATE_INFO,
            next: next_ptr,
            create_flags: 0,
            application_info: app_info,
            enabled_api_layer_count: 0,
            enabled_api_layer_names: std::ptr::null(),
            enabled_extension_count: ext_ptrs.len() as u32,
            enabled_extension_names: ext_ptrs.as_ptr(),
        };
        let mut xr_instance: XrInstance = XR_NULL_HANDLE;
        let mut irc = unsafe { pfn_create_instance(&create_info, &mut xr_instance) };
        if irc == XR_ERROR_API_VERSION_UNSUPPORTED {
            negotiated_api_version = XR_API_VERSION_1_0;
            create_info.application_info.api_version = XR_API_VERSION_1_0;
            irc = unsafe { pfn_create_instance(&create_info, &mut xr_instance) };
        }
        if irc != XR_SUCCESS || xr_instance == XR_NULL_HANDLE {
            return Err(format!("xr-runtime-unavailable: xrCreateInstance failed ({irc})"));
        }

        macro_rules! load_xr_fn {
            ($name:literal, $ty:ty) => {{
                let cname = CString::new($name).unwrap();
                let mut ptr: *const c_void = std::ptr::null();
                let lrc = unsafe { get_proc(xr_instance, cname.as_ptr(), &mut ptr) };
                if lrc != XR_SUCCESS || ptr.is_null() {
                    return Err(format!("xr-vulkan-interop-failed: missing {} ({lrc})", $name));
                }
                unsafe { std::mem::transmute::<*const c_void, $ty>(ptr) }
            }};
        }

        let pfn_destroy_instance = load_xr_fn!("xrDestroyInstance", PfnXrDestroyInstance);
        let pfn_get_system = load_xr_fn!("xrGetSystem", PfnXrGetSystem);
        let pfn_get_vk_reqs = load_xr_fn!(
            "xrGetVulkanGraphicsRequirements2KHR",
            PfnXrGetVulkanGraphicsRequirements2KHR
        );
        let pfn_create_vk_instance =
            load_xr_fn!("xrCreateVulkanInstanceKHR", PfnXrCreateVulkanInstanceKHR);
        let pfn_get_vk_phys = load_xr_fn!(
            "xrGetVulkanGraphicsDevice2KHR",
            PfnXrGetVulkanGraphicsDevice2KHR
        );
        let pfn_create_vk_device =
            load_xr_fn!("xrCreateVulkanDeviceKHR", PfnXrCreateVulkanDeviceKHR);

        // Step 3: Get HMD system & query mandatory Vulkan requirements before creating VkInstance.
        let sys_info = XrSystemGetInfo {
            ty: XR_TYPE_SYSTEM_GET_INFO,
            next: std::ptr::null(),
            form_factor: XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY,
        };
        let mut xr_system_id: XrSystemId = XR_NULL_SYSTEM_ID;
        let src = unsafe { pfn_get_system(xr_instance, &sys_info, &mut xr_system_id) };
        if src != XR_SUCCESS || xr_system_id == XR_NULL_SYSTEM_ID {
            unsafe { let _ = pfn_destroy_instance(xr_instance); }
            return Err(format!("xr-runtime-unavailable: xrGetSystem(HMD) failed ({src})"));
        }

        let mut reqs = XrGraphicsRequirementsVulkan2KHR {
            ty: XR_TYPE_GRAPHICS_REQUIREMENTS_VULKAN2_KHR,
            next: std::ptr::null_mut(),
            min_api_version_supported: 0,
            max_api_version_supported: 0,
        };
        let rrc = unsafe { pfn_get_vk_reqs(xr_instance, xr_system_id, &mut reqs) };
        if rrc != XR_SUCCESS {
            unsafe { let _ = pfn_destroy_instance(xr_instance); }
            return Err(format!(
                "xr-vulkan-interop-failed: xrGetVulkanGraphicsRequirements2KHR failed ({rrc})"
            ));
        }

        // Step 4: Load ash::Entry and let OpenXR create VkInstance via xrCreateVulkanInstanceKHR.
        let ash_entry = unsafe { ash::Entry::load() }
            .map_err(|e| format!("xr-vulkan-interop-failed: ash::Entry::load failed: {e}"))?;
        let min_major = ((reqs.min_api_version_supported >> 48) & 0xFFFF) as u32;
        let min_minor = ((reqs.min_api_version_supported >> 32) & 0xFFFF) as u32;
        let min_vk = vk::make_api_version(0, min_major.max(1), min_minor, 0);
        let vk_api_version = vk::API_VERSION_1_1.max(min_vk);
        let vk_app_name = CString::new(app_name).unwrap_or_else(|_| CString::new("ForgeAX").unwrap());
        let vk_eng_name = CString::new("ForgeAX").unwrap();
        let vk_app_info = vk::ApplicationInfo::default()
            .application_name(&vk_app_name)
            .engine_name(&vk_eng_name)
            .api_version(vk_api_version);
        let hal_inst_exts = wgpu_hal::vulkan::Instance::desired_extensions(
            &ash_entry,
            vk_api_version,
            wgpu::InstanceFlags::empty(),
        )
        .map_err(|e| format!("xr-vulkan-interop-failed: desired_extensions failed: {e}"))?;
        let inst_ext_ptrs: Vec<*const c_char> = hal_inst_exts.iter().map(|e| e.as_ptr()).collect();
        let vk_inst_ci = vk::InstanceCreateInfo::default()
            .application_info(&vk_app_info)
            .enabled_extension_names(&inst_ext_ptrs);

        let xr_vk_inst_ci = XrVulkanInstanceCreateInfoKHR {
            ty: XR_TYPE_VULKAN_INSTANCE_CREATE_INFO_KHR,
            next: std::ptr::null(),
            system_id: xr_system_id,
            create_flags: 0,
            pfn_get_instance_proc_addr: ash_entry.static_fn().get_instance_proc_addr as *const c_void,
            vulkan_create_info: (&vk_inst_ci as *const vk::InstanceCreateInfo).cast::<c_void>(),
            vulkan_allocator: std::ptr::null(),
        };
        let mut raw_vk_instance = vk::Instance::null();
        let mut vk_result = vk::Result::SUCCESS;
        let virc = unsafe {
            pfn_create_vk_instance(xr_instance, &xr_vk_inst_ci, &mut raw_vk_instance, &mut vk_result)
        };
        if virc != XR_SUCCESS || vk_result != vk::Result::SUCCESS || raw_vk_instance == vk::Instance::null() {
            unsafe { let _ = pfn_destroy_instance(xr_instance); }
            return Err(format!(
                "xr-vulkan-interop-failed: xrCreateVulkanInstanceKHR failed (xr={virc}, vk={vk_result:?})"
            ));
        }

        let ash_instance = unsafe { ash::Instance::load(ash_entry.static_fn(), raw_vk_instance) };
        let hal_instance = unsafe {
            wgpu_hal::vulkan::Instance::from_raw(
                ash_entry.clone(),
                ash_instance.clone(),
                vk_api_version,
                0,
                None,
                hal_inst_exts,
                wgpu::InstanceFlags::empty(),
                wgpu::MemoryBudgetThresholds::default(),
                false,
                None,
            )
        }
        .map_err(|e| format!("xr-vulkan-interop-failed: wgpu_hal Instance::from_raw failed: {e}"))?;

        // Step 5: Query OpenXR's required VkPhysicalDevice and expose it as a wgpu_hal Adapter.
        let phys_info = XrVulkanGraphicsDeviceGetInfoKHR {
            ty: XR_TYPE_VULKAN_GRAPHICS_DEVICE_GET_INFO_KHR,
            next: std::ptr::null(),
            system_id: xr_system_id,
            vulkan_instance: vk::Handle::as_raw(raw_vk_instance) as *mut c_void,
        };
        let mut vk_phys_dev = vk::PhysicalDevice::null();
        let prc = unsafe { pfn_get_vk_phys(xr_instance, &phys_info, &mut vk_phys_dev) };
        if prc != XR_SUCCESS || vk_phys_dev == vk::PhysicalDevice::null() {
            unsafe { let _ = pfn_destroy_instance(xr_instance); }
            return Err(format!(
                "xr-vulkan-interop-failed: xrGetVulkanGraphicsDevice2KHR failed ({prc})"
            ));
        }
        let exposed_adapter = hal_instance
            .expose_adapter(vk_phys_dev)
            .ok_or_else(|| "xr-vulkan-interop-failed: expose_adapter returned None".to_owned())?;

        // Step 6: Create VkDevice via xrCreateVulkanDeviceKHR with wgpu_hal's required features/extensions.
        let queue_families =
            unsafe { ash_instance.get_physical_device_queue_family_properties(vk_phys_dev) };
        let queue_family_index = queue_families
            .iter()
            .enumerate()
            .find(|(_, props)| props.queue_flags.contains(vk::QueueFlags::GRAPHICS))
            .map(|(i, _)| i as u32)
            .ok_or_else(|| "xr-vulkan-interop-failed: no graphics queue family".to_owned())?;

        let multiview_enabled = exposed_adapter.features.contains(wgpu::Features::MULTIVIEW);
        let multisample_array_enabled = exposed_adapter
            .features
            .contains(wgpu::Features::MULTISAMPLE_ARRAY);
        let mut desired_features = wgpu::Features::empty();
        if multiview_enabled {
            desired_features |= wgpu::Features::MULTIVIEW;
        }
        if multisample_array_enabled {
            desired_features |= wgpu::Features::MULTISAMPLE_ARRAY;
        }
        let desired_limits = exposed_adapter.capabilities.limits.clone();
        let dev_exts: Vec<&'static CStr> = exposed_adapter
            .adapter
            .required_device_extensions(desired_features);
        let dev_ext_ptrs: Vec<*const c_char> = dev_exts.iter().map(|e| e.as_ptr()).collect();
        let mut phys_features = exposed_adapter
            .adapter
            .physical_device_features(&dev_exts, desired_features);
        let queue_priorities = [1.0f32];
        let queue_ci = [vk::DeviceQueueCreateInfo::default()
            .queue_family_index(queue_family_index)
            .queue_priorities(&queue_priorities)];
        let vk_dev_ci = phys_features
            .add_to_device_create(
                vk::DeviceCreateInfo::default()
                    .queue_create_infos(&queue_ci)
                    .enabled_extension_names(&dev_ext_ptrs),
            );

        let xr_vk_dev_ci = XrVulkanDeviceCreateInfoKHR {
            ty: XR_TYPE_VULKAN_DEVICE_CREATE_INFO_KHR,
            next: std::ptr::null(),
            system_id: xr_system_id,
            create_flags: 0,
            pfn_get_instance_proc_addr: ash_entry.static_fn().get_instance_proc_addr as *const c_void,
            vulkan_physical_device: vk::Handle::as_raw(vk_phys_dev) as *mut c_void,
            vulkan_create_info: (&vk_dev_ci as *const vk::DeviceCreateInfo).cast::<c_void>(),
            vulkan_allocator: std::ptr::null(),
        };
        let mut raw_vk_device = vk::Device::null();
        let mut vk_dev_res = vk::Result::SUCCESS;
        let vdrc = unsafe {
            pfn_create_vk_device(xr_instance, &xr_vk_dev_ci, &mut raw_vk_device, &mut vk_dev_res)
        };
        if vdrc != XR_SUCCESS || vk_dev_res != vk::Result::SUCCESS || raw_vk_device == vk::Device::null() {
            unsafe { let _ = pfn_destroy_instance(xr_instance); }
            return Err(format!(
                "xr-vulkan-interop-failed: xrCreateVulkanDeviceKHR failed (xr={vdrc}, vk={vk_dev_res:?})"
            ));
        }

        let ash_device = unsafe { ash::Device::load(ash_instance.fp_v1_0(), raw_vk_device) };
        let open_device = unsafe {
            exposed_adapter.adapter.device_from_raw(
                ash_device,
                None,
                &dev_exts,
                desired_features,
                &desired_limits,
                &wgpu::MemoryHints::Performance,
                queue_family_index,
                0,
            )
        }
        .map_err(|e| format!("xr-vulkan-interop-failed: device_from_raw failed: {e}"))?;

        let wgpu_instance =
            unsafe { wgpu::Instance::from_hal::<wgpu_hal::api::Vulkan>(hal_instance) };
        let wgpu_adapter =
            unsafe { wgpu_instance.create_adapter_from_hal::<wgpu_hal::api::Vulkan>(exposed_adapter) };
        let (wgpu_device, wgpu_queue) = unsafe {
            wgpu_adapter.create_device_from_hal::<wgpu_hal::api::Vulkan>(
                open_device,
                &wgpu::DeviceDescriptor {
                    label: Some("forgeax.openxr.vulkan.device"),
                    required_features: desired_features,
                    required_limits: desired_limits,
                    memory_hints: wgpu::MemoryHints::Performance,
                    trace: wgpu::Trace::Off,
                    experimental_features: wgpu::ExperimentalFeatures::disabled(),
                },
            )
        }
        .map_err(|e| format!("xr-vulkan-interop-failed: create_device_from_hal failed: {e}"))?;

        let graphics_binding = XrGraphicsBindingVulkan2KHR {
            ty: XR_TYPE_GRAPHICS_BINDING_VULKAN2_KHR,
            next: std::ptr::null(),
            instance: vk::Handle::as_raw(raw_vk_instance) as *mut c_void,
            physical_device: vk::Handle::as_raw(vk_phys_dev) as *mut c_void,
            device: vk::Handle::as_raw(raw_vk_device) as *mut c_void,
            queue_family_index,
            queue_index: 0,
        };

        Ok(OpenXrVulkanTakeover {
            loader,
            xr_instance,
            xr_system_id,
            negotiated_api_version,
            discovered_extensions,
            extension_names,
            multiview_enabled,
            multisample_array_enabled,
            pfn_destroy_instance,
            wgpu_instance,
            wgpu_adapter,
            wgpu_device,
            wgpu_queue,
            graphics_binding,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openxr_1_1_c_abi_constants_and_android_context_lifecycle() {
        assert_eq!(XR_API_VERSION_1_1, (1u64 << 48) | (1u64 << 32));
        assert_eq!(XR_TYPE_LOADER_INIT_INFO_ANDROID_KHR, 1_000_089_000);
        assert_eq!(XR_TYPE_GRAPHICS_BINDING_VULKAN2_KHR, 1_000_025_000);
        assert_eq!(XR_TYPE_VULKAN_INSTANCE_CREATE_INFO_KHR, 1_000_090_000);
        assert_eq!(XR_TYPE_VULKAN_DEVICE_CREATE_INFO_KHR, 1_000_090_001);
        assert_eq!(XR_TYPE_VULKAN_GRAPHICS_DEVICE_GET_INFO_KHR, 1_000_090_003);
        assert_eq!(std::mem::size_of::<XrPosef>(), 28);
        assert_eq!(std::mem::size_of::<XrFovf>(), 16);
        assert_eq!(XR_TYPE_EXTENSION_PROPERTIES, 2);
        assert_eq!(XR_TYPE_ACTION_SET_CREATE_INFO, 28);
        assert_eq!(XR_TYPE_ACTION_CREATE_INFO, 29);
        assert_eq!(XR_TYPE_INTERACTION_PROFILE_SUGGESTED_BINDING, 51);
        assert_eq!(XR_TYPE_SESSION_ACTION_SETS_ATTACH_INFO, 60);
        assert_eq!(XR_TYPE_ACTIONS_SYNC_INFO, 61);
        assert_eq!(XR_TYPE_HAND_TRACKER_CREATE_INFO_EXT, 1_000_051_001);
        assert_eq!(XR_TYPE_HAND_JOINTS_LOCATE_INFO_EXT, 1_000_051_002);
        assert_eq!(XR_TYPE_HAND_JOINT_LOCATIONS_EXT, 1_000_051_003);
        assert_eq!(std::mem::size_of::<XrHandJointLocationEXT>(), 40);
        assert_eq!(XR_TYPE_HAPTIC_VIBRATION, 13);
        assert_eq!(XR_TYPE_HAPTIC_ACTION_INFO, 59);
        assert_eq!(XR_ACTION_TYPE_VIBRATION_OUTPUT, 100);
        assert_eq!(XR_TYPE_FOVEATION_PROFILE_CREATE_INFO_FB, 1_000_114_000);
        assert_eq!(XR_TYPE_SWAPCHAIN_CREATE_INFO_FOVEATION_FB, 1_000_114_001);
        assert_eq!(XR_TYPE_SWAPCHAIN_STATE_FOVEATION_FB, 1_000_114_002);
        assert_eq!(XR_TYPE_FOVEATION_LEVEL_PROFILE_CREATE_INFO_FB, 1_000_115_000);
        assert_eq!(std::mem::size_of::<XrHapticVibration>(), 32);
        assert_eq!(XR_ENVIRONMENT_BLEND_MODE_OPAQUE, 1);
        assert_eq!(XR_ENVIRONMENT_BLEND_MODE_ADDITIVE, 2);
        assert_eq!(XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND, 3);
        assert_eq!(XR_TYPE_PASSTHROUGH_CREATE_INFO_FB, 1_000_118_001);
        assert_eq!(XR_TYPE_PASSTHROUGH_LAYER_CREATE_INFO_FB, 1_000_118_002);
        assert_eq!(XR_TYPE_COMPOSITION_LAYER_PASSTHROUGH_FB, 1_000_118_003);
        assert_eq!(std::mem::size_of::<XrPassthroughCreateInfoFB>(), 24);
        assert_eq!(std::mem::size_of::<XrCompositionLayerPassthroughFB>(), 40);

        let caps = OpenXrDiscoveredExtensions::from_extension_names([
            "XR_KHR_vulkan_enable2",
            "XR_KHR_composition_layer_depth",
            "XR_EXT_hand_tracking",
            "XR_FB_passthrough",
            "XR_FB_foveation",
        ]);
        assert!(caps.vulkan_enable2 && caps.depth_layer && caps.hand_tracking);
        assert!(caps.passthrough && caps.foveation && !caps.body_tracking);

        forgeax_xr_clear_android_context();
        assert!(!is_xr_lifecycle_resumed());
        unsafe {
            forgeax_xr_set_android_context(0x1111 as *mut c_void, 0x2222 as *mut c_void);
        }
        forgeax_xr_set_lifecycle_resumed(1);
        let ctx = get_android_xr_context();
        assert_eq!(ctx.java_vm, 0x1111);
        assert_eq!(ctx.activity_global_ref, 0x2222);
        assert!(is_xr_lifecycle_resumed());
        assert!(is_openxr_loader_attached());

        forgeax_xr_clear_android_context();
        assert_eq!(get_android_xr_context().java_vm, 0);
        assert!(!is_xr_lifecycle_resumed());
    }
}
