//! Mobile native surface owner for Android (`ANativeWindow*`) and iOS (`CAMetalLayer*`),
//! matching the `KernelNativeWindow` contract used by `NativeRenderKernelHandle`.

use forgeax_render_kernel_wgpu::{
    evaluate_android_vulkan_policy, probe_adapter_info, query_android_api_level,
    AndroidBackendPolicy, AndroidDeviceProfile, AndroidVulkanDecision, AndroidVulkanWatchdog,
    DedicatedNativeRenderThread, WatchdogState, WgpuKernelExecutor,
};
type NativeResult<T> = std::result::Result<T, String>;
use raw_window_handle::{
    DisplayHandle, HandleError, HasDisplayHandle, HasWindowHandle, RawDisplayHandle,
    RawWindowHandle, WindowHandle,
};
use serde::{Deserialize, Serialize};
use std::ffi::{c_char, c_void, CStr};
use std::path::PathBuf;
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
    #[serde(default)]
    pub android_backend_policy: Option<AndroidBackendPolicy>,
    #[serde(default)]
    pub probe_cache_dir: Option<String>,
    #[serde(default)]
    pub present_mode: Option<String>,
}

#[cfg_attr(feature = "napi-binding", napi_derive::napi(object))]
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JsWindowFacts {
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub visible: bool,
    pub fullscreen: bool,
    pub safe_area_top: Option<f64>,
    pub safe_area_right: Option<f64>,
    pub safe_area_bottom: Option<f64>,
    pub safe_area_left: Option<f64>,
}

pub use crate::events::JsWindowEvent;

#[cfg(target_os = "android")]
#[link(name = "android")]
extern "C" {
    fn ANativeWindow_acquire(window: *mut c_void);
    fn ANativeWindow_release(window: *mut c_void);
}

#[derive(Clone)]
struct MobileSurfaceState {
    target: Arc<MobileSurfaceTarget>,
    handle: usize,
    surface_id: u64,
    width: u32,
    height: u32,
    scale_factor: f64,
    visible: bool,
    generation: u64,
}

static SURFACE_STATE: Mutex<Option<MobileSurfaceState>> = Mutex::new(None);
static SURFACE_GEN: AtomicU64 = AtomicU64::new(1);
static SURFACE_ID_SEQ: AtomicU64 = AtomicU64::new(1);
static SAFE_AREA_INSETS: Mutex<[f64; 4]> = Mutex::new([0.0; 4]);
static PROBE_CACHE_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Register the app cache directory from Android Kotlin/JNI (`context.cacheDir.absolutePath`)
/// so the Android Vulkan crash watchdog persists across cold starts.
#[no_mangle]
pub extern "C" fn forgeax_mobile_set_probe_cache_dir(path: *const c_char) {
    let mut guard = PROBE_CACHE_DIR.lock().unwrap_or_else(|e| e.into_inner());
    if path.is_null() {
        *guard = None;
        forgeax_render_kernel_wgpu::set_pipeline_cache_dir(None);
        return;
    }
    let parsed = unsafe { CStr::from_ptr(path) }
        .to_str()
        .ok()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    forgeax_render_kernel_wgpu::set_pipeline_cache_dir(parsed.clone());
    *guard = parsed;
}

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
    // Drop any replaced surface state outside the mutex so ANativeWindow_release never runs under lock.
    let _replaced = {
        let mut guard = SURFACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
        let gen = SURFACE_GEN.fetch_add(1, Ordering::Relaxed) + 1;
        if native_handle.is_null() {
            guard.take()
        } else {
            let handle = native_handle as usize;
            let (target, surface_id) = match guard.as_ref() {
                Some(prev) if prev.handle == handle => (Arc::clone(&prev.target), prev.surface_id),
                _ => (
                    MobileSurfaceTarget::retain(handle),
                    SURFACE_ID_SEQ.fetch_add(1, Ordering::Relaxed) + 1,
                ),
            };
            guard.replace(MobileSurfaceState {
                target,
                handle,
                surface_id,
                width: width.max(1),
                height: height.max(1),
                scale_factor: if scale_factor.is_finite() && scale_factor > 0.0 {
                    scale_factor
                } else {
                    1.0
                },
                visible: true,
                generation: gen,
            })
        }
    };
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

impl MobileSurfaceTarget {
    fn retain(handle: usize) -> Arc<Self> {
        #[cfg(target_os = "android")]
        if handle != 0 {
            unsafe {
                ANativeWindow_acquire(handle as *mut c_void);
            }
        }
        Arc::new(Self { handle })
    }
}

impl Drop for MobileSurfaceTarget {
    fn drop(&mut self) {
        #[cfg(target_os = "android")]
        if self.handle != 0 {
            unsafe {
                ANativeWindow_release(self.handle as *mut c_void);
            }
        }
    }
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
    surface_id: u64,
    width: u32,
    height: u32,
    generation: u64,
}

pub struct KernelNativeWindow {
    instance: wgpu::Instance,
    attached: Mutex<AttachedMobileSurface>,
}

impl KernelNativeWindow {
    fn create_surface_for_target(
        instance: &wgpu::Instance,
        target: &Arc<MobileSurfaceTarget>,
    ) -> NativeResult<wgpu::Surface<'static>> {
        #[cfg(target_os = "ios")]
        let surface = unsafe {
            instance
                .create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(
                    target.handle as *mut c_void,
                ))
                .map_err(|e| format!("failed to create iOS Metal surface: {e}"))?
        };
        #[cfg(target_os = "android")]
        let surface = instance
            .create_surface(Arc::clone(target))
            .map_err(|e| format!("failed to create Android surface: {e}"))?;
        Ok(surface)
    }

    fn build_window(
        instance: wgpu::Instance,
        state: &MobileSurfaceState,
        width: u32,
        height: u32,
    ) -> Self {
        Self {
            instance,
            attached: Mutex::new(AttachedMobileSurface {
                _target: Some(Arc::clone(&state.target)),
                handle: state.handle,
                surface_id: state.surface_id,
                width,
                height,
                generation: state.generation,
            }),
        }
    }

    fn resolve_probe_cache_dir(opts: &NativeWindowOptions) -> Option<PathBuf> {
        if let Some(dir) = opts
            .probe_cache_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(PathBuf::from(dir));
        }
        PROBE_CACHE_DIR
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn open_with_backends(
        state: &MobileSurfaceState,
        width: u32,
        height: u32,
        backends: wgpu::Backends,
    ) -> NativeResult<(Self, wgpu::Instance, wgpu::Surface<'static>, u32, u32)> {
        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        desc.backends = backends;
        let instance = wgpu::Instance::new(desc);
        let surface = Self::create_surface_for_target(&instance, &state.target)?;
        let win = Self::build_window(instance.clone(), state, width, height);
        Ok((win, instance, surface, width, height))
    }

    /// Opens the mobile surface and spawns the dedicated render thread.
    /// On Android without a configured graphics backend, applies
    /// the dual-policy (`conservative` for WebGLRenderer, `permissive` for
    /// WebGPURenderer) with disk crash-watchdog and 1-frame offscreen self-test,
    /// falling back cleanly to OpenGL ES 3.2 (`wgpu::Backends::GL`).
    pub fn open_and_spawn(
        opts: NativeWindowOptions,
        max_in_flight: usize,
    ) -> NativeResult<(Self, DedicatedNativeRenderThread)> {
        let state = {
            let guard = SURFACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
            guard.clone().ok_or_else(|| {
                "mobile native surface not registered; call forgeax_mobile_set_surface first".to_owned()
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

        let config = crate::config::current();
        let explicit = match config.graphics_backend {
            crate::config::GraphicsBackend::Gles => Some(wgpu::Backends::GL),
            crate::config::GraphicsBackend::Vulkan => Some(wgpu::Backends::VULKAN),
            crate::config::GraphicsBackend::Metal => Some(wgpu::Backends::METAL),
            crate::config::GraphicsBackend::Auto => None,
        };
        if let Some(backends) = explicit {
            let (win, instance, surface, w, h) =
                Self::open_with_backends(&state, width, height, backends)?;
            let thread = DedicatedNativeRenderThread::spawn_with_surface(
                &instance,
                surface,
                w,
                h,
                max_in_flight,
            )
            .map_err(|e| e.to_string())?;
            return Ok((win, thread));
        }

        #[cfg(target_os = "ios")]
        {
            let (win, instance, surface, w, h) =
                Self::open_with_backends(&state, width, height, wgpu::Backends::METAL)?;
            let thread = DedicatedNativeRenderThread::spawn_with_surface(
                &instance,
                surface,
                w,
                h,
                max_in_flight,
            )
            .map_err(|e| e.to_string())?;
            return Ok((win, thread));
        }

        #[cfg(target_os = "android")]
        {
            let policy = opts
                .android_backend_policy
                .or_else(|| {
                    config.android_backend_policy.as_ref().map(|policy| match policy {
                        crate::config::AndroidBackendPolicy::Conservative => {
                            AndroidBackendPolicy::Conservative
                        }
                        crate::config::AndroidBackendPolicy::Permissive => {
                            AndroidBackendPolicy::Permissive
                        }
                    })
                })
                .unwrap_or(AndroidBackendPolicy::Permissive);
            let watchdog = Self::resolve_probe_cache_dir(&opts)
                .map(|dir| AndroidVulkanWatchdog::in_dir(&dir));

            if let Ok((vk_win, vk_instance, vk_surface, vk_w, vk_h)) =
                Self::open_with_backends(&state, width, height, wgpu::Backends::VULKAN)
            {
                if let Some(info) = probe_adapter_info(&vk_instance, &vk_surface) {
                    let profile =
                        AndroidDeviceProfile::from_adapter_info(query_android_api_level(), &info);
                    let fingerprint = profile.fingerprint();
                    let wd_state = watchdog
                        .as_ref()
                        .map(|w| w.read_state(&fingerprint))
                        .unwrap_or(WatchdogState::Unknown);
                    let decision = evaluate_android_vulkan_policy(policy, &profile, wd_state);
                    forgeax_render_kernel_wgpu::platform_log::log_info(
                        "ForgeaxNative",
                        &format!(
                            "[forgeax-android-policy] policy={policy:?} fingerprint=\"{fingerprint}\" watchdog={wd_state:?} decision={decision:?}"
                        ),
                    );
                    if let AndroidVulkanDecision::AllowVulkan { needs_selftest, .. } = decision {
                        if needs_selftest {
                            if let Some(w) = watchdog.as_ref() {
                                let _ = w.write_state(&fingerprint, WatchdogState::Pending);
                            }
                        }
                        match WgpuKernelExecutor::new_with_surface(
                            &vk_instance,
                            vk_surface,
                            vk_w,
                            vk_h,
                        ) {
                            Ok(executor) => {
                                let probe_ok = if needs_selftest {
                                    let res = executor.run_one_frame_selftest();
                                    forgeax_render_kernel_wgpu::platform_log::log_info(
                                        "ForgeaxNative",
                                        &format!("[forgeax-android-policy] selftest={res:?}"),
                                    );
                                    res.is_ok()
                                } else {
                                    true
                                };
                                if probe_ok {
                                    if needs_selftest {
                                        if let Some(w) = watchdog.as_ref() {
                                            let _ = w.write_state(&fingerprint, WatchdogState::Ok);
                                        }
                                    }
                                    let thread =
                                        DedicatedNativeRenderThread::spawn(executor, max_in_flight);
                                    return Ok((vk_win, thread));
                                }
                                if let Some(w) = watchdog.as_ref() {
                                    let _ = w.write_state(&fingerprint, WatchdogState::Failed);
                                }
                                drop(executor);
                            }
                            Err(err) => {
                                forgeax_render_kernel_wgpu::platform_log::log_warn(
                                    "ForgeaxNative",
                                    &format!("[forgeax-android-policy] vulkan init failed: {err}"),
                                );
                                if let Some(w) = watchdog.as_ref() {
                                    let _ = w.write_state(&fingerprint, WatchdogState::Failed);
                                }
                            }
                        }
                    }
                }
            }

            // Fallback path: OpenGL ES 3.2 via wgpu Backends::GL.
            forgeax_render_kernel_wgpu::platform_log::log_warn(
                "ForgeaxNative",
                "[forgeax-android-policy] falling back to wgpu Backends::GL (OpenGL ES 3.2)",
            );
            let (gl_win, gl_instance, gl_surface, gl_w, gl_h) =
                Self::open_with_backends(&state, width, height, wgpu::Backends::GL)?;
            let thread = DedicatedNativeRenderThread::spawn_with_surface(
                &gl_instance,
                gl_surface,
                gl_w,
                gl_h,
                max_in_flight,
            )
            .map_err(|e| e.to_string())?;
            return Ok((gl_win, thread));
        }

        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        {
            let _ = (opts, max_in_flight, width, height, state);
            Err("window_mobile is only supported on iOS and Android".to_owned())
        }
    }

    /// Synchronizes OS surface suspend/resume/resize transitions reported via
    /// `forgeax_mobile_set_surface` onto the dedicated render thread without rebuilding the device.
    pub fn sync_surface_lifecycle(
        &self,
        rt: &DedicatedNativeRenderThread,
    ) -> NativeResult<Vec<JsWindowEvent>> {
        let current = {
            let guard = SURFACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
            guard.clone()
        };
        let mut attached = self.attached.lock().unwrap_or_else(|e| e.into_inner());
        let mut events = Vec::new();
        match current {
            None => {
                if attached.surface_id != 0 || attached.handle != 0 {
                    let _ = rt.detach_surface();
                    attached._target = None;
                    attached.handle = 0;
                    attached.surface_id = 0;
                    attached.generation = SURFACE_GEN.load(Ordering::Relaxed);
                    events.push(JsWindowEvent {
                        kind: "visibility".to_owned(),
                        visible: Some(false),
                        ..Default::default()
                    });
                }
            }
            Some(state) => {
                if state.surface_id != attached.surface_id || state.generation != attached.generation {
                    if state.surface_id != attached.surface_id {
                        let was_detached = attached.surface_id == 0;
                        let _ = rt.detach_surface();
                        // Release the previous target only after the render thread has destroyed its swapchain/surface.
                        attached._target = None;
                        attached.handle = 0;
                        attached.surface_id = 0;
                        match Self::create_surface_for_target(&self.instance, &state.target)
                            .and_then(|surface| {
                                rt.attach_surface(surface, state.width, state.height)
                                    .map_err(|e| e.to_string())
                            }) {
                            Ok(_) => {
                                attached._target = Some(Arc::clone(&state.target));
                                attached.handle = state.handle;
                                attached.surface_id = state.surface_id;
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
                            }
                            Err(err) => {
                                // Android SurfaceFlinger can invalidate a transient surface between surfaceChanged
                                // and surface.configure. Keep the render thread alive in suspended mode until the
                                // next surfaceChanged generation arrives.
                                forgeax_render_kernel_wgpu::platform_log::log_warn(
                                    "ForgeaxNative",
                                    &format!(
                                        "[forgeax-mobile] attach_surface deferred (gen={}, {}x{}): {err}",
                                        state.generation, state.width, state.height
                                    ),
                                );
                                attached.generation = state.generation;
                            }
                        }
                    } else if state.width != attached.width || state.height != attached.height {
                        match rt.resize_surface(state.width, state.height) {
                            Ok(()) => {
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
                            }
                            Err(err) => {
                                forgeax_render_kernel_wgpu::platform_log::log_warn(
                                    "ForgeaxNative",
                                    &format!(
                                        "[forgeax-mobile] resize_surface deferred (gen={}, {}x{}): {err}",
                                        state.generation, state.width, state.height
                                    ),
                                );
                                attached._target = None;
                                attached.handle = 0;
                                attached.surface_id = 0;
                                attached.generation = state.generation;
                            }
                        }
                    } else {
                        attached.generation = state.generation;
                    }
                }
            }
        }
        Ok(events)
    }

    pub fn poll_events(&self) -> NativeResult<Vec<JsWindowEvent>> {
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

    pub fn resize(&self, width: u32, height: u32) -> NativeResult<(u32, u32)> {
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
        guard.as_ref().map(|s| (s.width, s.height)).unwrap_or((1, 1))
    }

    pub fn facts(&self) -> JsWindowFacts {
        let guard = SURFACE_STATE.lock().unwrap_or_else(|e| e.into_inner());
        let insets = *SAFE_AREA_INSETS.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .map(|s| JsWindowFacts {
                width: s.width,
                height: s.height,
                scale_factor: s.scale_factor,
                visible: s.visible,
                fullscreen: true,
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
                fullscreen: false,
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

    pub fn set_fullscreen(&self, _fullscreen: bool) -> bool {
        true
    }

    pub fn set_ime_area(&self, _area: Option<[f64; 4]>) -> u32 {
        0
    }
}
