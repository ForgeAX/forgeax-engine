//! Mobile native surface owner for Android (`ANativeWindow*`) and iOS (`CAMetalLayer*`),
//! matching the `KernelNativeWindow` contract used by `NativeRenderKernelHandle`.

use forgeax_render_kernel_wgpu::DedicatedNativeRenderThread;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use raw_window_handle::{
    DisplayHandle, HandleError, HasDisplayHandle, HasWindowHandle, RawDisplayHandle,
    RawWindowHandle, WindowHandle,
};
use serde::Deserialize;
use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeWindowOptions {
    #[allow(dead_code)]
    pub title: String,
    pub width: u32,
    pub height: u32,
}

#[napi(object)]
#[derive(Clone, Default)]
pub struct JsWindowFacts {
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub visible: bool,
    pub safe_area_top: Option<f64>,
    pub safe_area_right: Option<f64>,
    pub safe_area_bottom: Option<f64>,
    pub safe_area_left: Option<f64>,
}

#[napi(object)]
#[derive(Clone, Default)]
pub struct JsWindowEvent {
    pub kind: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub scale_factor: Option<f64>,
    pub focused: Option<bool>,
    pub visible: Option<bool>,
    pub code: Option<String>,
    pub key: Option<String>,
    pub text: Option<String>,
    pub repeat: Option<bool>,
    pub shift_key: Option<bool>,
    pub ctrl_key: Option<bool>,
    pub alt_key: Option<bool>,
    pub meta_key: Option<bool>,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub dx: Option<f64>,
    pub dy: Option<f64>,
    pub button: Option<String>,
    pub generation: Option<u32>,
}

#[derive(Clone, Copy)]
struct MobileSurfaceState {
    handle: usize,
    width: u32,
    height: u32,
    scale_factor: f64,
    visible: bool,
    generation: u64,
}

static SURFACE_STATE: Mutex<Option<MobileSurfaceState>> = Mutex::new(None);
static SURFACE_GEN: AtomicU64 = AtomicU64::new(1);
static SAFE_AREA_INSETS: Mutex<[f64; 4]> = Mutex::new([0.0; 4]);

/// Register or clear the process-owned native surface handle from Kotlin/JNI (`ANativeWindow*`)
/// or Swift/ObjC (`CAMetalLayer*`). Passing null clears the handle on background/teardown,
/// allowing the render thread to suspend presentation cleanly and hot-reattach on resume.
#[no_mangle]
pub extern "C" fn forgeax_mobile_set_surface(
    native_handle: *mut c_void,
    width: u32,
    height: u32,
    scale_factor: f64,
) {
    let mut guard = SURFACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
    let gen = SURFACE_GEN.fetch_add(1, Ordering::Relaxed) + 1;
    if native_handle.is_null() {
        *guard = None;
    } else {
        *guard = Some(MobileSurfaceState {
            handle: native_handle as usize,
            width: width.max(1),
            height: height.max(1),
            scale_factor: if scale_factor.is_finite() && scale_factor > 0.0 {
                scale_factor
            } else {
                1.0
            },
            visible: true,
            generation: gen,
        });
    }
}

/// Update device display safe-area insets (top, right, bottom, left in logical CSS pixels) from
/// Android `WindowInsetsCompat` or iOS `UIView.safeAreaInsets`.
#[no_mangle]
pub extern "C" fn forgeax_mobile_set_safe_area(top: f64, right: f64, bottom: f64, left: f64) {
    let mut guard = SAFE_AREA_INSETS.lock().unwrap_or_else(|e| e.into_inner());
    *guard = [
        if top.is_finite() { top.max(0.0) } else { 0.0 },
        if right.is_finite() { right.max(0.0) } else { 0.0 },
        if bottom.is_finite() { bottom.max(0.0) } else { 0.0 },
        if left.is_finite() { left.max(0.0) } else { 0.0 },
    ];
}

struct MobileSurfaceTarget {
    handle: usize,
}

unsafe impl Send for MobileSurfaceTarget {}
unsafe impl Sync for MobileSurfaceTarget {}

impl HasDisplayHandle for MobileSurfaceTarget {
    fn display_handle(&self) -> std::result::Result<DisplayHandle<'_>, HandleError> {
        #[cfg(target_os = "android")]
        let raw = RawDisplayHandle::Android(raw_window_handle::AndroidDisplayHandle::new());
        #[cfg(target_os = "ios")]
        let raw = RawDisplayHandle::UiKit(raw_window_handle::UiKitDisplayHandle::new());
        Ok(unsafe { DisplayHandle::borrow_raw(raw) })
    }
}

impl HasWindowHandle for MobileSurfaceTarget {
    fn window_handle(&self) -> std::result::Result<WindowHandle<'_>, HandleError> {
        let ptr = NonNull::new(self.handle as *mut c_void).ok_or(HandleError::Unavailable)?;
        #[cfg(target_os = "android")]
        let raw = RawWindowHandle::AndroidNdk(raw_window_handle::AndroidNdkWindowHandle::new(ptr));
        #[cfg(target_os = "ios")]
        let raw = RawWindowHandle::UiKit(raw_window_handle::UiKitWindowHandle::new(ptr));
        Ok(unsafe { WindowHandle::borrow_raw(raw) })
    }
}

struct AttachedMobileSurface {
    _target: Option<Arc<MobileSurfaceTarget>>,
    handle: usize,
    width: u32,
    height: u32,
    generation: u64,
}

pub struct KernelNativeWindow {
    instance: wgpu::Instance,
    attached: Mutex<AttachedMobileSurface>,
}

impl KernelNativeWindow {
    fn create_surface_for_handle(
        instance: &wgpu::Instance,
        handle: usize,
    ) -> Result<(Arc<MobileSurfaceTarget>, wgpu::Surface<'static>)> {
        let target = Arc::new(MobileSurfaceTarget { handle });
        #[cfg(target_os = "ios")]
        let surface = unsafe {
            instance
                .create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(
                    handle as *mut c_void,
                ))
                .map_err(|e| Error::from_reason(format!("failed to create iOS Metal surface: {e}")))?
        };
        #[cfg(target_os = "android")]
        let surface = instance
            .create_surface(Arc::clone(&target))
            .map_err(|e| Error::from_reason(format!("failed to create Android surface: {e}")))?;
        Ok((target, surface))
    }

    pub fn open(
        opts: NativeWindowOptions,
    ) -> Result<(Self, wgpu::Instance, wgpu::Surface<'static>, u32, u32)> {
        let state = {
            let guard = SURFACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
            guard.ok_or_else(|| {
                Error::from_reason(
                    "mobile native surface not registered; call forgeax_mobile_set_surface first",
                )
            })?
        };
        let width = if state.width > 0 {
            state.width
        } else {
            opts.width.max(1)
        };
        let height = if state.height > 0 {
            state.height
        } else {
            opts.height.max(1)
        };
        let backends = match std::env::var("FORGEAX_WGPU_BACKEND").ok().as_deref() {
            Some("gles") | Some("gl") => wgpu::Backends::GL,
            Some("vulkan") => wgpu::Backends::VULKAN,
            Some("metal") => wgpu::Backends::METAL,
            _ => {
                #[cfg(target_os = "ios")]
                {
                    wgpu::Backends::METAL
                }
                #[cfg(target_os = "android")]
                {
                    wgpu::Backends::VULKAN | wgpu::Backends::GL
                }
            }
        };
        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        desc.backends = backends;
        let instance = wgpu::Instance::new(desc);
        let (target, surface) = Self::create_surface_for_handle(&instance, state.handle)?;
        let win = Self {
            instance: instance.clone(),
            attached: Mutex::new(AttachedMobileSurface {
                _target: Some(target),
                handle: state.handle,
                width,
                height,
                generation: state.generation,
            }),
        };
        Ok((win, instance, surface, width, height))
    }

    /// Synchronizes OS surface suspend/resume/resize transitions reported via
    /// `forgeax_mobile_set_surface` onto the dedicated render thread without rebuilding the device.
    pub fn sync_surface_lifecycle(
        &self,
        rt: &DedicatedNativeRenderThread,
    ) -> Result<Vec<JsWindowEvent>> {
        let current = {
            let guard = SURFACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
            *guard
        };
        let mut attached = self.attached.lock().unwrap_or_else(|e| e.into_inner());
        let mut events = Vec::new();
        match current {
            None => {
                if attached.handle != 0 {
                    let _ = rt.detach_surface();
                    attached._target = None;
                    attached.handle = 0;
                    attached.generation = SURFACE_GEN.load(Ordering::Relaxed);
                    events.push(JsWindowEvent {
                        kind: "visibility".to_owned(),
                        visible: Some(false),
                        ..Default::default()
                    });
                }
            }
            Some(state) => {
                if state.handle != attached.handle || state.generation != attached.generation {
                    if state.handle != attached.handle {
                        let _ = rt.detach_surface();
                        let (target, surface) =
                            Self::create_surface_for_handle(&self.instance, state.handle)?;
                        rt.attach_surface(surface, state.width, state.height)
                            .map_err(|e| Error::from_reason(e.to_string()))?;
                        let was_detached = attached.handle == 0;
                        attached._target = Some(target);
                        attached.handle = state.handle;
                        attached.width = state.width;
                        attached.height = state.height;
                        attached.generation = state.generation;
                        if was_detached {
                            events.push(JsWindowEvent {
                                kind: "visibility".to_owned(),
                                visible: Some(true),
                                ..Default::default()
                            });
                        }
                        events.push(JsWindowEvent {
                            kind: "resized".to_owned(),
                            width: Some(state.width),
                            height: Some(state.height),
                            scale_factor: Some(state.scale_factor),
                            generation: Some(state.generation as u32),
                            ..Default::default()
                        });
                    } else if state.width != attached.width || state.height != attached.height {
                        rt.resize_surface(state.width, state.height)
                            .map_err(|e| Error::from_reason(e.to_string()))?;
                        attached.width = state.width;
                        attached.height = state.height;
                        attached.generation = state.generation;
                        events.push(JsWindowEvent {
                            kind: "resized".to_owned(),
                            width: Some(state.width),
                            height: Some(state.height),
                            scale_factor: Some(state.scale_factor),
                            generation: Some(state.generation as u32),
                            ..Default::default()
                        });
                    } else {
                        attached.generation = state.generation;
                    }
                }
            }
        }
        Ok(events)
    }

    pub fn poll_events(&self) -> Result<Vec<JsWindowEvent>> {
        let visible = {
            let guard = SURFACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
            guard.is_some()
        };
        if !visible {
            return Ok(Vec::new());
        }
        Ok(vec![JsWindowEvent {
            kind: "redraw".to_owned(),
            ..Default::default()
        }])
    }

    pub fn resize(&self, width: u32, height: u32) -> Result<(u32, u32)> {
        let mut guard = SURFACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
        let w = width.max(1);
        let h = height.max(1);
        if let Some(state) = guard.as_mut() {
            state.width = w;
            state.height = h;
        }
        Ok((w, h))
    }

    pub fn physical_size(&self) -> (u32, u32) {
        let guard = SURFACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
        guard.map(|s| (s.width, s.height)).unwrap_or((1, 1))
    }

    pub fn facts(&self) -> JsWindowFacts {
        let guard = SURFACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
        let insets = *SAFE_AREA_INSETS.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .map(|s| JsWindowFacts {
                width: s.width,
                height: s.height,
                scale_factor: s.scale_factor,
                visible: s.visible,
                safe_area_top: Some(insets[0]),
                safe_area_right: Some(insets[1]),
                safe_area_bottom: Some(insets[2]),
                safe_area_left: Some(insets[3]),
            })
            .unwrap_or_else(|| JsWindowFacts {
                width: 0,
                height: 0,
                scale_factor: 1.0,
                visible: false,
                safe_area_top: Some(insets[0]),
                safe_area_right: Some(insets[1]),
                safe_area_bottom: Some(insets[2]),
                safe_area_left: Some(insets[3]),
            })
    }

    pub fn request_redraw(&self) {}

    pub fn set_pointer_lock(&self, _locked: bool) -> bool {
        false
    }

    pub fn set_ime_area(&self, _area: Option<[f64; 4]>) -> u32 {
        0
    }
}
