//! Vendor-neutral OpenXR 1.1 Layer 1 session runtime and `FXR1` / `FXS1` binary codec.
//!
//! Responsibilities:
//! - Capability probing (`xr_probe_capabilities_json`), reflecting live OpenXR
//!   host capabilities when an active `OpenXrAppHost` is registered,
//! - Complete bit-exact 2,012-byte `FXR1` packet encoding (stereo poses + `tan(fov)`,
//!   2 controllers, 2x26 hand joints) and `FXS1` submit packet decoding aligned with
//!   `@forgeax/engine-xr` (`packages/xr/src/fxr1.ts`),
//! - Tier 1 simulated OpenXR session lifecycle (`mode: "simulated"`) AND live
//!   OpenXR host bridge (`mode: "openxr"`) with strict `frameToken` fencing,
//!   `maxLayerCount` enforcement, haptics forwarding, and clean fail-closed
//!   `xr-runtime-unavailable` when no OpenXR loader/host is attached.

use crate::xr_openxr_abi::{
    XrPosef, XR_HAND_JOINT_COUNT_EXT, XR_SPACE_LOCATION_POSITION_VALID_BIT,
};
use crate::xr_openxr_session::{
    identity_pose, OpenXrFrameTelemetry, OpenXrHapticPulse, OpenXrInputSnapshot, XrView,
};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

pub const FXR1_MAGIC: u32 = 0x3152_5846; // "FXR1"
pub const FXR1_VERSION: u16 = 1;
pub const FXR1_HEADER_AND_BODY_BYTES: usize = 348;
pub const FXR1_HAND_JOINT_STRIDE_BYTES: usize = 32;
pub const FXR1_TOTAL_BYTES: usize = 2012;
pub const FXR1_FLAG_SHOULD_RENDER: u16 = 1 << 0;
pub const FXR1_FLAG_VIEWS_VALID: u16 = 1 << 1;
pub const FXR1_FLAG_LEFT_HAND_TRACKED: u16 = 1 << 2;
pub const FXR1_FLAG_RIGHT_HAND_TRACKED: u16 = 1 << 3;
pub const FXR1_FLAG_REF_SPACE_RESET: u16 = 1 << 4;

pub const FXR1_CONTROLLER_ACTIVE: u32 = 1 << 0;
pub const FXR1_CONTROLLER_GRIP_VALID: u32 = 1 << 1;
pub const FXR1_CONTROLLER_AIM_VALID: u32 = 1 << 2;

pub const FXS1_MAGIC: u32 = 0x3153_5846; // "FXS1"
pub const FXS1_VERSION: u16 = 1;
pub const FXS1_FLAG_SUBMIT_DEPTH: u16 = 1 << 0;
pub const FXS1_FLAG_ALPHA_BLEND: u16 = 1 << 1;
pub const FXS1_HEADER_BYTES: usize = 24;
pub const FXS1_UI_LAYER_STRIDE_BYTES: usize = 48;

const DEFAULT_MAX_LAYER_COUNT: u32 = 16;

/// Decoded compositor UI quad layer entry from an `FXS1` submit packet.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fxs1UiQuadLayer {
    pub layer_handle: u32,
    pub pos: [f32; 3],
    pub quat: [f32; 4],
    pub width_meters: f32,
    pub height_meters: f32,
    pub opacity: f32,
}

/// Decoded `FXS1` frame submission packet (JS -> native runtime).
#[derive(Clone, Debug, PartialEq)]
pub struct Fxs1DecodedPacket {
    pub frame_token: u64,
    pub submit_depth: bool,
    pub alpha_blend: bool,
    pub ui_layers: Vec<Fxs1UiQuadLayer>,
}

/// Snapshot of live OpenXR hardware capabilities registered by `OpenXrAppHost`.
#[derive(Clone, Debug)]
pub struct LiveOpenXrCapabilities {
    pub multiview: bool,
    pub multisample_array: bool,
    pub foveation: bool,
    pub hand_tracking: bool,
    pub depth_layer: bool,
    pub passthrough: bool,
    pub body_tracking: bool,
    pub max_layer_count: u32,
    pub refresh_rate_hz: f32,
    pub eye_width: u32,
    pub eye_height: u32,
}

/// Shared state connecting a live `OpenXrAppHost` to `xr_runtime`'s `FXR1/FXS1` C-ABI.
pub struct LiveOpenXrHostBinding {
    pub capabilities: LiveOpenXrCapabilities,
    pub views: Arc<Mutex<[XrView; 2]>>,
    pub input: Arc<Mutex<OpenXrInputSnapshot>>,
    pub telemetry: Arc<Mutex<OpenXrFrameTelemetry>>,
    pub pending_haptics: Arc<Mutex<[Option<OpenXrHapticPulse>; 2]>>,
    pub requested_passthrough: Arc<Mutex<bool>>,
    pub requested_reference_space: Arc<Mutex<u32>>,
    pub last_submitted_fxs1: Arc<Mutex<Option<Fxs1DecodedPacket>>>,
}

// SAFETY: Live snapshots only read plain `XrPosef`/`XrFovf` values (`XrView::next` is never dereferenced).
unsafe impl Send for LiveOpenXrHostBinding {}
unsafe impl Sync for LiveOpenXrHostBinding {}

static LIVE_OPENXR_HOST: OnceLock<Mutex<Option<Arc<LiveOpenXrHostBinding>>>> = OnceLock::new();

fn live_host_slot() -> &'static Mutex<Option<Arc<LiveOpenXrHostBinding>>> {
    LIVE_OPENXR_HOST.get_or_init(|| Mutex::new(None))
}

/// Registers an active `OpenXrAppHost` so `xr_session_create({"mode":"openxr"})`
/// and `xr_probe_capabilities_json()` bind directly to the live OpenXR 1.1 session.
pub fn register_live_openxr_host(binding: Arc<LiveOpenXrHostBinding>) {
    *live_host_slot().lock() = Some(binding);
}

/// Clears the live OpenXR host binding on clean session shutdown.
pub fn unregister_live_openxr_host() {
    *live_host_slot().lock() = None;
}

/// Returns whether a live OpenXR host binding is currently active.
pub fn has_live_openxr_host() -> bool {
    live_host_slot().lock().is_some()
}

fn write_f32(buf: &mut [u8], offset: usize, val: f32) -> usize {
    buf[offset..offset + 4].copy_from_slice(&val.to_le_bytes());
    offset + 4
}

fn write_pose(buf: &mut [u8], offset: usize, pos: [f32; 3], quat: [f32; 4]) -> usize {
    let vals = [pos[0], pos[1], pos[2], quat[0], quat[1], quat[2], quat[3]];
    let mut off = offset;
    for v in vals {
        off = write_f32(buf, off, v);
    }
    off
}

fn write_xr_pose(buf: &mut [u8], offset: usize, pose: XrPosef) -> usize {
    write_pose(
        buf,
        offset,
        [pose.position.x, pose.position.y, pose.position.z],
        [
            pose.orientation.x,
            pose.orientation.y,
            pose.orientation.z,
            pose.orientation.w,
        ],
    )
}

/// Encodes live OpenXR views, controllers, and 2x26 skeletal hand joints into a
/// pre-allocated 2,012-byte `FXR1` packet with zero heap allocations.
#[allow(clippy::too_many_arguments)]
pub fn encode_live_fxr1_packet(
    views: &[XrView; 2],
    input: &OpenXrInputSnapshot,
    frame_token: u64,
    predicted_display_time_ns: i64,
    predicted_display_period_ns: i64,
    session_state_u32: u32,
    should_render: bool,
    views_valid: bool,
    ref_space_reset: bool,
    out: &mut [u8; FXR1_TOTAL_BYTES],
) {
    out.fill(0);
    let mut flags: u16 = 0;
    if should_render {
        flags |= FXR1_FLAG_SHOULD_RENDER;
    }
    if views_valid {
        flags |= FXR1_FLAG_VIEWS_VALID;
    }
    if input.hands[0].active {
        flags |= FXR1_FLAG_LEFT_HAND_TRACKED;
    }
    if input.hands[1].active {
        flags |= FXR1_FLAG_RIGHT_HAND_TRACKED;
    }
    if ref_space_reset {
        flags |= FXR1_FLAG_REF_SPACE_RESET;
    }

    out[0..4].copy_from_slice(&FXR1_MAGIC.to_le_bytes());
    out[4..6].copy_from_slice(&FXR1_VERSION.to_le_bytes());
    out[6..8].copy_from_slice(&flags.to_le_bytes());
    out[8..16].copy_from_slice(&frame_token.to_le_bytes());
    out[16..24].copy_from_slice(&predicted_display_time_ns.to_le_bytes());
    out[24..32].copy_from_slice(&predicted_display_period_ns.to_le_bytes());
    out[32..36].copy_from_slice(&session_state_u32.to_le_bytes());
    out[36..40].copy_from_slice(&2u32.to_le_bytes());

    let head_pos = [
        0.5 * (views[0].pose.position.x + views[1].pose.position.x),
        0.5 * (views[0].pose.position.y + views[1].pose.position.y),
        0.5 * (views[0].pose.position.z + views[1].pose.position.z),
    ];
    let q0 = views[0].pose.orientation;
    let mut off = write_pose(out, 40, head_pos, [q0.x, q0.y, q0.z, q0.w]);

    for v in views {
        off = write_xr_pose(out, off, v.pose);
        off = write_f32(out, off, v.fov.angle_left.tan());
        off = write_f32(out, off, v.fov.angle_right.tan());
        off = write_f32(out, off, v.fov.angle_up.tan());
        off = write_f32(out, off, v.fov.angle_down.tan());
    }
    debug_assert_eq!(off, 156);

    for ctrl in &input.controllers {
        let mut cflags = 0u32;
        if ctrl.active {
            cflags |= FXR1_CONTROLLER_ACTIVE;
        }
        if ctrl.pose_valid {
            cflags |= FXR1_CONTROLLER_GRIP_VALID | FXR1_CONTROLLER_AIM_VALID;
        }
        out[off..off + 4].copy_from_slice(&cflags.to_le_bytes());
        off += 4;
        let pose = if ctrl.pose_valid {
            ctrl.pose
        } else {
            identity_pose()
        };
        off = write_xr_pose(out, off, pose); // grip
        off = write_xr_pose(out, off, pose); // aim
        off = write_f32(out, off, ctrl.trigger);
        off = write_f32(out, off, ctrl.squeeze);
        off = write_f32(out, off, ctrl.thumbstick[0]);
        off = write_f32(out, off, ctrl.thumbstick[1]);
        let mut buttons = 0u32;
        if ctrl.primary_click {
            buttons |= 1 << 0;
        }
        if ctrl.secondary_click {
            buttons |= 1 << 1;
        }
        out[off..off + 4].copy_from_slice(&buttons.to_le_bytes());
        out[off + 4..off + 8].copy_from_slice(&buttons.to_le_bytes());
        off += 8;
        off = write_f32(out, off, 0.0);
        off = write_f32(out, off, 0.0);
        off = write_f32(out, off, 0.0);
    }
    debug_assert_eq!(off, FXR1_HEADER_AND_BODY_BYTES);

    for hand in &input.hands {
        for j in &hand.joints[..XR_HAND_JOINT_COUNT_EXT] {
            if (j.location_flags & XR_SPACE_LOCATION_POSITION_VALID_BIT) != 0 {
                off = write_xr_pose(out, off, j.pose);
                off = write_f32(out, off, j.radius);
            } else {
                off = write_xr_pose(out, off, identity_pose());
                off = write_f32(out, off, 0.0);
            }
        }
    }
    debug_assert_eq!(off, FXR1_TOTAL_BYTES);
}

/// Decodes and validates an `FXS1` frame submission packet from JS / ECS.
pub fn decode_fxs1_packet(submit_bytes: &[u8]) -> Result<Fxs1DecodedPacket, String> {
    if submit_bytes.len() < FXS1_HEADER_BYTES {
        return Err(format!(
            "xr-abi-version-mismatch: FXS1 payload {} bytes < {FXS1_HEADER_BYTES}",
            submit_bytes.len()
        ));
    }
    let magic = u32::from_le_bytes(submit_bytes[0..4].try_into().unwrap());
    let version = u16::from_le_bytes(submit_bytes[4..6].try_into().unwrap());
    if magic != FXS1_MAGIC || version != FXS1_VERSION {
        return Err(format!(
            "xr-abi-version-mismatch: invalid FXS1 magic=0x{magic:08x} version={version}"
        ));
    }
    let flags = u16::from_le_bytes(submit_bytes[6..8].try_into().unwrap());
    let frame_token = u64::from_le_bytes(submit_bytes[8..16].try_into().unwrap());
    let ui_layer_count = u32::from_le_bytes(submit_bytes[16..20].try_into().unwrap());
    let expected_len = FXS1_HEADER_BYTES
        .checked_add((ui_layer_count as usize).saturating_mul(FXS1_UI_LAYER_STRIDE_BYTES))
        .unwrap_or(usize::MAX);
    if submit_bytes.len() < expected_len {
        return Err(format!(
            "xr-abi-version-mismatch: FXS1 truncated ({} < {expected_len})",
            submit_bytes.len()
        ));
    }
    let read_f32 = |o: usize| f32::from_le_bytes(submit_bytes[o..o + 4].try_into().unwrap());
    let mut ui_layers = Vec::with_capacity(ui_layer_count as usize);
    let mut off = FXS1_HEADER_BYTES;
    for _ in 0..ui_layer_count {
        let layer_handle = u32::from_le_bytes(submit_bytes[off..off + 4].try_into().unwrap());
        let pos = [read_f32(off + 4), read_f32(off + 8), read_f32(off + 12)];
        let quat = [
            read_f32(off + 16),
            read_f32(off + 20),
            read_f32(off + 24),
            read_f32(off + 28),
        ];
        let width_meters = read_f32(off + 32);
        let height_meters = read_f32(off + 36);
        let opacity = read_f32(off + 40);
        ui_layers.push(Fxs1UiQuadLayer {
            layer_handle,
            pos,
            quat,
            width_meters,
            height_meters,
            opacity,
        });
        off += FXS1_UI_LAYER_STRIDE_BYTES;
    }
    Ok(Fxs1DecodedPacket {
        frame_token,
        submit_depth: (flags & FXS1_FLAG_SUBMIT_DEPTH) != 0,
        alpha_blend: (flags & FXS1_FLAG_ALPHA_BLEND) != 0,
        ui_layers,
    })
}

enum SessionBackend {
    Simulated,
    Live(Arc<LiveOpenXrHostBinding>),
}

struct XrSessionRecord {
    backend: SessionBackend,
    refresh_period_ns: i64,
    reference_space: u32,
    passthrough_enabled: bool,
    passthrough_supported: bool,
    max_layer_count: u32,
    next_token: u64,
    expected_submit_token: Option<u64>,
    ref_space_reset_pending: bool,
    next_layer_handle: u64,
    ui_layers: HashMap<u64, (u32, u32)>,
}

struct XrRegistry {
    next_session: u64,
    sessions: HashMap<u64, XrSessionRecord>,
}

static XR_REGISTRY: OnceLock<Mutex<XrRegistry>> = OnceLock::new();

fn xr_registry() -> &'static Mutex<XrRegistry> {
    XR_REGISTRY.get_or_init(|| {
        Mutex::new(XrRegistry {
            next_session: 1,
            sessions: HashMap::new(),
        })
    })
}

pub fn xr_probe_capabilities_json() -> Result<String, String> {
    if let Some(live) = live_host_slot().lock().as_ref() {
        let c = &live.capabilities;
        return Ok(format!(
            r#"{{"openxrLoaderAvailable":true,"liveHostAttached":true,"simulatedAvailable":true,"multiview":{},"multisampleArray":{},"foveation":{},"handTracking":{},"depthLayer":{},"passthrough":{},"bodyTracking":{},"maxLayerCount":{},"refreshRateHz":{:.1},"eyeWidth":{},"eyeHeight":{},"supportedReferenceSpaces":["local","local-floor"]}}"#,
            c.multiview,
            c.multisample_array,
            c.foveation,
            c.hand_tracking,
            c.depth_layer,
            c.passthrough,
            c.body_tracking,
            c.max_layer_count,
            c.refresh_rate_hz,
            c.eye_width,
            c.eye_height,
        ));
    }
    let loader_available = crate::xr_openxr_abi::is_openxr_loader_attached();
    Ok(format!(
        r#"{{"openxrLoaderAvailable":{loader_available},"liveHostAttached":false,"simulatedAvailable":true,"multiview":true,"multisampleArray":true,"foveation":false,"handTracking":true,"depthLayer":true,"passthrough":false,"bodyTracking":false,"maxLayerCount":16,"supportedReferenceSpaces":["local","local-floor"]}}"#
    ))
}

pub fn xr_session_create(config_json: &str) -> Result<u64, String> {
    let trimmed = config_json.trim();
    let wants_openxr = trimmed.contains("\"openxr\"") && !trimmed.contains("\"simulated\"");
    let (backend, refresh_period_ns, passthrough_supported, max_layer_count) = if wants_openxr {
        let live = live_host_slot().lock().clone().ok_or_else(|| {
            "xr-runtime-unavailable: native OpenXR loader is not attached on this host".to_owned()
        })?;
        let hz = live.capabilities.refresh_rate_hz;
        let period_ns = if hz > 1.0 {
            (1_000_000_000.0 / f64::from(hz)).round() as i64
        } else {
            11_111_111
        };
        let pt = live.capabilities.passthrough;
        let max_layers = live.capabilities.max_layer_count.max(1);
        (SessionBackend::Live(live), period_ns, pt, max_layers)
    } else {
        (
            SessionBackend::Simulated,
            11_111_111, // 90 Hz
            false,
            DEFAULT_MAX_LAYER_COUNT,
        )
    };

    let mut reg = xr_registry().lock();
    let id = reg.next_session;
    reg.next_session = reg.next_session.wrapping_add(1).max(1);
    reg.sessions.insert(
        id,
        XrSessionRecord {
            backend,
            refresh_period_ns,
            reference_space: 1, // local-floor
            passthrough_enabled: false,
            passthrough_supported,
            max_layer_count,
            next_token: 1,
            expected_submit_token: None,
            ref_space_reset_pending: false,
            next_layer_handle: 1,
            ui_layers: HashMap::new(),
        },
    );
    Ok(id)
}

pub fn xr_session_dispose(session: u64) -> Result<(), String> {
    let mut reg = xr_registry().lock();
    reg.sessions
        .remove(&session)
        .ok_or_else(|| format!("xr-session-lost: unknown XrSession handle {session}"))?;
    Ok(())
}

pub fn xr_wait_and_poll_frame_fxr1(session: u64) -> Result<Vec<u8>, String> {
    let mut reg = xr_registry().lock();
    let s = reg
        .sessions
        .get_mut(&session)
        .ok_or_else(|| format!("xr-session-lost: unknown XrSession handle {session}"))?;
    let token = s.next_token;
    s.next_token = s.next_token.wrapping_add(1);
    s.expected_submit_token = Some(token);

    let ref_reset = s.ref_space_reset_pending;
    s.ref_space_reset_pending = false;

    let mut buf = [0u8; FXR1_TOTAL_BYTES];
    match &s.backend {
        SessionBackend::Live(live) => {
            let views = *live.views.lock();
            let input = *live.input.lock();
            let tel = *live.telemetry.lock();
            let period_ns = if tel.predicted_period_us > 0 {
                (tel.predicted_period_us as i64).saturating_mul(1000)
            } else {
                s.refresh_period_ns
            };
            let display_time_ns = (token as i64).saturating_mul(period_ns);
            encode_live_fxr1_packet(
                &views,
                &input,
                token,
                display_time_ns,
                period_ns,
                4, // focused
                true,
                true,
                ref_reset,
                &mut buf,
            );
        }
        SessionBackend::Simulated => {
            let mut flags = FXR1_FLAG_SHOULD_RENDER | FXR1_FLAG_VIEWS_VALID;
            if ref_reset {
                flags |= FXR1_FLAG_REF_SPACE_RESET;
            }
            let display_time_ns = (token as i64).saturating_mul(s.refresh_period_ns);
            buf[0..4].copy_from_slice(&FXR1_MAGIC.to_le_bytes());
            buf[4..6].copy_from_slice(&FXR1_VERSION.to_le_bytes());
            buf[6..8].copy_from_slice(&flags.to_le_bytes());
            buf[8..16].copy_from_slice(&token.to_le_bytes());
            buf[16..24].copy_from_slice(&display_time_ns.to_le_bytes());
            buf[24..32].copy_from_slice(&s.refresh_period_ns.to_le_bytes());
            buf[32..36].copy_from_slice(&4u32.to_le_bytes()); // focused
            buf[36..40].copy_from_slice(&2u32.to_le_bytes()); // 2 stereo views

            let mut off = write_pose(&mut buf, 40, [0.0, 1.6, 0.0], [0.0, 0.0, 0.0, 1.0]);
            let eyes: [([f32; 3], [f32; 4]); 2] = [
                ([-0.032, 1.6, 0.0], [-0.92, 0.78, 0.85, -0.85]),
                ([0.032, 1.6, 0.0], [-0.78, 0.92, 0.85, -0.85]),
            ];
            for (pos, fov) in eyes {
                off = write_pose(&mut buf, off, pos, [0.0, 0.0, 0.0, 1.0]);
                for v in fov {
                    off = write_f32(&mut buf, off, v);
                }
            }
        }
    }
    Ok(buf.to_vec())
}

pub fn xr_submit_frame_fxs1(session: u64, submit_bytes: &[u8]) -> Result<u32, String> {
    let decoded = decode_fxs1_packet(submit_bytes)?;
    let mut reg = xr_registry().lock();
    let s = reg
        .sessions
        .get_mut(&session)
        .ok_or_else(|| format!("xr-session-lost: unknown XrSession handle {session}"))?;
    let expected = s.expected_submit_token.unwrap_or(0);
    if expected == 0 || decoded.frame_token != expected {
        return Err(format!(
            "xr-frame-token-mismatch: expected {expected}, got {}",
            decoded.frame_token
        ));
    }
    let total_layers = 1u32.saturating_add(decoded.ui_layers.len() as u32);
    if total_layers > s.max_layer_count {
        return Err(format!(
            "xr-ui-layer-limit-exceeded: requested {total_layers}, max {}",
            s.max_layer_count
        ));
    }
    if let SessionBackend::Live(ref live) = s.backend {
        *live.last_submitted_fxs1.lock() = Some(decoded);
    }
    s.expected_submit_token = None;
    Ok(0)
}

pub fn xr_set_reference_space(session: u64, space_kind: u32) -> Result<u32, String> {
    if space_kind > 1 {
        return Err(format!(
            "xr-reference-space-unsupported: space_kind={space_kind} not supported by runtime"
        ));
    }
    let mut reg = xr_registry().lock();
    let s = reg
        .sessions
        .get_mut(&session)
        .ok_or_else(|| format!("xr-session-lost: unknown XrSession handle {session}"))?;
    s.reference_space = space_kind;
    s.ref_space_reset_pending = true;
    if let SessionBackend::Live(ref live) = s.backend {
        *live.requested_reference_space.lock() = space_kind;
    }
    Ok(space_kind)
}

pub fn xr_set_passthrough(session: u64, enabled: bool) -> Result<u32, String> {
    let mut reg = xr_registry().lock();
    let s = reg
        .sessions
        .get_mut(&session)
        .ok_or_else(|| format!("xr-session-lost: unknown XrSession handle {session}"))?;
    if enabled && !s.passthrough_supported {
        return Err("xr-feature-not-enabled: passthrough is not enabled on this session".to_owned());
    }
    s.passthrough_enabled = enabled;
    if let SessionBackend::Live(ref live) = s.backend {
        *live.requested_passthrough.lock() = enabled;
    }
    Ok(u32::from(enabled))
}

pub fn xr_trigger_haptics(
    session: u64,
    hand: u32,
    amplitude: f64,
    duration_ns: u64,
    frequency_hz: f64,
) -> Result<u32, String> {
    if hand > 1 || !amplitude.is_finite() || !(0.0..=1.0).contains(&amplitude) {
        return Err(format!(
            "xr-feature-not-enabled: invalid haptics hand={hand} amplitude={amplitude}"
        ));
    }
    let reg = xr_registry().lock();
    let s = reg
        .sessions
        .get(&session)
        .ok_or_else(|| format!("xr-session-lost: unknown XrSession handle {session}"))?;
    if let SessionBackend::Live(ref live) = s.backend {
        live.pending_haptics.lock()[hand as usize] = Some(OpenXrHapticPulse {
            amplitude: amplitude as f32,
            duration_ns: duration_ns.min(i64::MAX as u64).max(1_000_000) as i64,
            frequency_hz: if frequency_hz.is_finite() && frequency_hz >= 0.0 {
                frequency_hz as f32
            } else {
                0.0
            },
        });
    }
    Ok(0)
}

pub fn xr_ui_layer_create(session: u64, width: u32, height: u32) -> Result<u64, String> {
    let mut reg = xr_registry().lock();
    let s = reg
        .sessions
        .get_mut(&session)
        .ok_or_else(|| format!("xr-session-lost: unknown XrSession handle {session}"))?;
    let total = 1u32.saturating_add(s.ui_layers.len() as u32).saturating_add(1);
    if total > s.max_layer_count {
        return Err(format!(
            "xr-ui-layer-limit-exceeded: requested {total}, max {}",
            s.max_layer_count
        ));
    }
    let handle = s.next_layer_handle;
    s.next_layer_handle = s.next_layer_handle.wrapping_add(1).max(1);
    s.ui_layers.insert(handle, (width.max(1), height.max(1)));
    Ok(handle)
}

pub fn xr_ui_layer_destroy(session: u64, layer: u64) -> Result<(), String> {
    let mut reg = xr_registry().lock();
    let s = reg
        .sessions
        .get_mut(&session)
        .ok_or_else(|| format!("xr-session-lost: unknown XrSession handle {session}"))?;
    s.ui_layers.remove(&layer);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::xr_openxr_abi::{XrFovf, XrQuaternionf, XrVector3f};

    #[test]
    fn encode_live_fxr1_and_decode_fxs1_match_wire_contract_exact_offsets() {
        let mut views = [
            XrView {
                ty: 7,
                next: std::ptr::null_mut(),
                pose: XrPosef {
                    orientation: XrQuaternionf { x: 0.0, y: 0.0, z: 0.0, w: 1.0 },
                    position: XrVector3f { x: -0.032, y: 1.65, z: -0.1 },
                },
                fov: XrFovf {
                    angle_left: -0.8,
                    angle_right: 0.7,
                    angle_up: 0.75,
                    angle_down: -0.75,
                },
            },
            XrView {
                ty: 7,
                next: std::ptr::null_mut(),
                pose: XrPosef {
                    orientation: XrQuaternionf { x: 0.0, y: 0.0, z: 0.0, w: 1.0 },
                    position: XrVector3f { x: 0.032, y: 1.65, z: -0.1 },
                },
                fov: XrFovf {
                    angle_left: -0.7,
                    angle_right: 0.8,
                    angle_up: 0.75,
                    angle_down: -0.75,
                },
            },
        ];
        views[1].pose.position.x = 0.032;

        let mut input = OpenXrInputSnapshot::default();
        input.controllers[1].active = true;
        input.controllers[1].pose_valid = true;
        input.controllers[1].pose.position = XrVector3f { x: 0.25, y: 1.2, z: -0.4 };
        input.controllers[1].trigger = 0.85;
        input.controllers[1].squeeze = 0.5;
        input.controllers[1].thumbstick = [0.25, -0.75];
        input.controllers[1].primary_click = true;
        input.hands[0].active = true;
        input.hands[0].joints[5].location_flags = XR_SPACE_LOCATION_POSITION_VALID_BIT;
        input.hands[0].joints[5].pose.position = XrVector3f { x: -0.12, y: 1.35, z: -0.35 };
        input.hands[0].joints[5].radius = 0.011;

        let mut buf = [0u8; FXR1_TOTAL_BYTES];
        encode_live_fxr1_packet(&views, &input, 42, 420_000_000, 11_111_111, 4, true, true, false, &mut buf);

        let rf32 = |o: usize| f32::from_le_bytes(buf[o..o + 4].try_into().unwrap());
        let ru32 = |o: usize| u32::from_le_bytes(buf[o..o + 4].try_into().unwrap());
        let ru16 = |o: usize| u16::from_le_bytes(buf[o..o + 2].try_into().unwrap());
        let ru64 = |o: usize| u64::from_le_bytes(buf[o..o + 8].try_into().unwrap());

        assert_eq!(ru32(0), FXR1_MAGIC);
        assert_eq!(ru16(4), FXR1_VERSION);
        assert_eq!(ru16(6), FXR1_FLAG_SHOULD_RENDER | FXR1_FLAG_VIEWS_VALID | FXR1_FLAG_LEFT_HAND_TRACKED);
        assert_eq!(ru64(8), 42);
        // Head midpoint X == 0.0, Y == 1.65
        assert!(rf32(40).abs() < 1e-6);
        assert!((rf32(44) - 1.65).abs() < 1e-6);
        // Left eye tanLeft at offset 68 + 28 = 96
        assert!((rf32(96) - (-0.8f32).tan()).abs() < 1e-5);
        // Right controller starts at 156 + 96 = 252
        assert_eq!(ru32(252), FXR1_CONTROLLER_ACTIVE | FXR1_CONTROLLER_GRIP_VALID | FXR1_CONTROLLER_AIM_VALID);
        // Right controller trigger at 252 + 4 + 28 + 28 = 312
        assert!((rf32(312) - 0.85).abs() < 1e-6);
        assert_eq!(ru32(328), 1); // primary_click bit 0
        // Left hand joint 5 (THUMB_TIP) at 348 + 5 * 32 = 508
        assert!((rf32(508) - (-0.12)).abs() < 1e-6);
        assert!((rf32(508 + 28) - 0.011).abs() < 1e-6);

        // Build FXS1 with 1 UI quad layer and roundtrip decode
        let mut fxs1 = vec![0u8; FXS1_HEADER_BYTES + FXS1_UI_LAYER_STRIDE_BYTES];
        fxs1[0..4].copy_from_slice(&FXS1_MAGIC.to_le_bytes());
        fxs1[4..6].copy_from_slice(&FXS1_VERSION.to_le_bytes());
        fxs1[6..8].copy_from_slice(&(FXS1_FLAG_SUBMIT_DEPTH | FXS1_FLAG_ALPHA_BLEND).to_le_bytes());
        fxs1[8..16].copy_from_slice(&42u64.to_le_bytes());
        fxs1[16..20].copy_from_slice(&1u32.to_le_bytes());
        fxs1[24..28].copy_from_slice(&7u32.to_le_bytes());
        fxs1[28..32].copy_from_slice(&0.5f32.to_le_bytes());
        fxs1[56..60].copy_from_slice(&1.2f32.to_le_bytes());
        fxs1[60..64].copy_from_slice(&0.6f32.to_le_bytes());
        fxs1[64..68].copy_from_slice(&0.9f32.to_le_bytes());

        let decoded = decode_fxs1_packet(&fxs1).expect("decode FXS1");
        assert_eq!(decoded.frame_token, 42);
        assert!(decoded.submit_depth);
        assert!(decoded.alpha_blend);
        assert_eq!(decoded.ui_layers.len(), 1);
        assert_eq!(decoded.ui_layers[0].layer_handle, 7);
        assert!((decoded.ui_layers[0].pos[0] - 0.5).abs() < 1e-6);
        assert!((decoded.ui_layers[0].width_meters - 1.2).abs() < 1e-6);
    }

    #[test]
    fn live_openxr_host_binding_serves_mode_openxr_and_forwards_haptics() {
        let binding = Arc::new(LiveOpenXrHostBinding {
            capabilities: LiveOpenXrCapabilities {
                multiview: true,
                multisample_array: true,
                foveation: true,
                hand_tracking: true,
                depth_layer: true,
                passthrough: true,
                body_tracking: false,
                max_layer_count: 16,
                refresh_rate_hz: 90.0,
                eye_width: 2592,
                eye_height: 2400,
            },
            views: Arc::new(Mutex::new([
                XrView {
                    ty: 7,
                    next: std::ptr::null_mut(),
                    pose: identity_pose(),
                    fov: XrFovf { angle_left: -0.7, angle_right: 0.7, angle_up: 0.7, angle_down: -0.7 },
                },
                XrView {
                    ty: 7,
                    next: std::ptr::null_mut(),
                    pose: identity_pose(),
                    fov: XrFovf { angle_left: -0.7, angle_right: 0.7, angle_up: 0.7, angle_down: -0.7 },
                },
            ])),
            input: Arc::new(Mutex::new(OpenXrInputSnapshot::default())),
            telemetry: Arc::new(Mutex::new(OpenXrFrameTelemetry::default())),
            pending_haptics: Arc::new(Mutex::new([None, None])),
            requested_passthrough: Arc::new(Mutex::new(false)),
            requested_reference_space: Arc::new(Mutex::new(1)),
            last_submitted_fxs1: Arc::new(Mutex::new(None)),
        });

        register_live_openxr_host(Arc::clone(&binding));
        let caps = xr_probe_capabilities_json().expect("caps");
        assert!(caps.contains("\"liveHostAttached\":true"));
        assert!(caps.contains("\"eyeWidth\":2592"));

        let session = xr_session_create(r#"{"mode":"openxr"}"#).expect("live openxr session");
        let fxr1 = xr_wait_and_poll_frame_fxr1(session).expect("poll live fxr1");
        assert_eq!(fxr1.len(), FXR1_TOTAL_BYTES);
        let token = u64::from_le_bytes(fxr1[8..16].try_into().unwrap());
        assert_eq!(token, 1);

        xr_trigger_haptics(session, 1, 0.75, 20_000_000, 160.0).expect("haptics");
        let pulse = binding.pending_haptics.lock()[1].expect("queued haptic pulse");
        assert!((pulse.amplitude - 0.75).abs() < 1e-5);

        xr_set_passthrough(session, true).expect("passthrough");
        assert!(*binding.requested_passthrough.lock());

        let mut fxs1 = [0u8; FXS1_HEADER_BYTES];
        fxs1[0..4].copy_from_slice(&FXS1_MAGIC.to_le_bytes());
        fxs1[4..6].copy_from_slice(&FXS1_VERSION.to_le_bytes());
        fxs1[6..8].copy_from_slice(&FXS1_FLAG_SUBMIT_DEPTH.to_le_bytes());
        fxs1[8..16].copy_from_slice(&token.to_le_bytes());
        xr_submit_frame_fxs1(session, &fxs1).expect("submit fxs1");
        assert!(binding.last_submitted_fxs1.lock().as_ref().unwrap().submit_depth);

        xr_session_dispose(session).expect("dispose");
        unregister_live_openxr_host();
        assert!(xr_session_create(r#"{"mode":"openxr"}"#).is_err());
    }
}
