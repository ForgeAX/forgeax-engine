//! Global typed HandleTable registry for Layer 1 (`packages/native-runtime`).
//!
//! Every native object exposed across the pure C-ABI is stored behind a generational `u64`
//! handle in this registry. Cross-module calls (e.g. `canvas2d_upload_to_kernel`,
//! `ui_paint_into_kernel`, `FXU1 SYNC_CANVAS_NODE`) resolve handles safely without raw pointers.

#[cfg(feature = "canvas2d")]
use crate::abi_generated::HANDLE_TAG_CANVAS2D;
#[cfg(feature = "render")]
use crate::abi_generated::HANDLE_TAG_KERNEL;
#[cfg(feature = "physics")]
use crate::abi_generated::HANDLE_TAG_PHYSICSWORLD;
#[cfg(feature = "ui")]
use crate::abi_generated::HANDLE_TAG_UIDOC;
#[cfg(feature = "video")]
use crate::abi_generated::HANDLE_TAG_VIDEO;
use crate::handle_table::HandleTable;
use std::collections::HashMap;
use std::sync::{mpsc, OnceLock};
use std::thread::ThreadId;

#[cfg(feature = "render")]
use forgeax_render_kernel_wgpu::DedicatedNativeRenderThread;

#[cfg(all(feature = "render", feature = "window"))]
use crate::window::KernelNativeWindow;

#[cfg(feature = "ui")]
use forgeax_ui_blitz::UiDocument;

#[cfg(feature = "canvas2d")]
use forgeax_ui_blitz::Canvas2D;

#[cfg(feature = "video")]
use forgeax_codec_native::video::VideoStream;

#[cfg(all(feature = "render", feature = "window"))]
pub struct ThreadCheckedWindow {
    owner: ThreadId,
    window: KernelNativeWindow,
}

#[cfg(all(feature = "render", feature = "window"))]
// SAFETY: Access to `window` is strictly guarded by `owner == std::thread::current().id()`.
unsafe impl Send for ThreadCheckedWindow {}

#[cfg(all(feature = "render", feature = "window"))]
impl ThreadCheckedWindow {
    pub fn new(window: KernelNativeWindow) -> Self {
        Self {
            owner: std::thread::current().id(),
            window,
        }
    }

    pub fn get(&self) -> Result<&KernelNativeWindow, String> {
        if std::thread::current().id() != self.owner {
            return Err("window handle accessed from non-owning thread".to_owned());
        }
        Ok(&self.window)
    }
}

#[cfg(feature = "render")]
pub struct KernelEntry {
    // Field drop order is safety-critical: `thread` MUST drop (releasing wgpu::Surface)
    // before `window` drops its native surface / `Arc<winit::window::Window>`.
    pub thread: Option<DedicatedNativeRenderThread>,
    #[cfg(feature = "window")]
    pub window: Option<ThreadCheckedWindow>,
}

#[cfg(feature = "render")]
// SAFETY: `DedicatedNativeRenderThread` is `Send`, and `ThreadCheckedWindow` validates owning-thread
// access on every borrow. Explicit `Send` avoids rustc E0275 recursion through `wgpu_core` types.
unsafe impl Send for KernelEntry {}

#[cfg(feature = "render")]
impl KernelEntry {
    pub fn rt(&self) -> Result<&DedicatedNativeRenderThread, String> {
        self.thread
            .as_ref()
            .ok_or_else(|| "NativeRenderKernelHandle has been disposed".to_owned())
    }

    pub fn dispose(&mut self) {
        #[cfg(feature = "window")]
        if let (Some(_), Some(rt)) = (&self.window, &self.thread) {
            let _ = rt.detach_surface();
        }
        self.thread.take();
        #[cfg(feature = "window")]
        self.window.take();
    }
}

#[cfg(feature = "ui")]
pub type VelloScenePair = (
    forgeax_ui_blitz::vello_gpu::Scene,
    forgeax_ui_blitz::vello_gpu::Resources,
);

#[cfg(feature = "ui")]
pub const VELLO_POOL_SLOTS: usize = 3;

#[cfg(feature = "ui")]
pub struct UiEntry {
    owner: ThreadId,
    pub inner: Option<UiDocument>,
    pub vello_pool: Vec<VelloScenePair>,
    pub vello_initialized: bool,
    pub recycle_tx: mpsc::Sender<VelloScenePair>,
    pub recycle_rx: mpsc::Receiver<VelloScenePair>,
    pub use_cpu_fallback: bool,
    pub canvas_revisions: HashMap<u64, u64>,
}

#[cfg(feature = "ui")]
// SAFETY: `UiDocument` is only accessed on its owning JS thread (enforced by `owner` check).
unsafe impl Send for UiEntry {}

#[cfg(feature = "ui")]
impl UiEntry {
    pub fn new(doc: UiDocument) -> Self {
        let (recycle_tx, recycle_rx) = mpsc::channel();
        let use_cpu_fallback = crate::config::current().ui_cpu_fallback;
        Self {
            owner: std::thread::current().id(),
            inner: Some(doc),
            vello_pool: Vec::with_capacity(VELLO_POOL_SLOTS),
            vello_initialized: false,
            recycle_tx,
            recycle_rx,
            use_cpu_fallback,
            canvas_revisions: HashMap::new(),
        }
    }

    pub fn check_thread(&self) -> Result<(), String> {
        if std::thread::current().id() != self.owner {
            return Err("UiDocument handle accessed from non-owning thread".to_owned());
        }
        Ok(())
    }

    pub fn doc(&self) -> Result<&UiDocument, String> {
        self.check_thread()?;
        self.inner
            .as_ref()
            .ok_or_else(|| "ui-disposed: NativeUiDocument has been freed".to_owned())
    }

    pub fn doc_mut(&mut self) -> Result<&mut UiDocument, String> {
        self.check_thread()?;
        self.inner
            .as_mut()
            .ok_or_else(|| "ui-disposed: NativeUiDocument has been freed".to_owned())
    }

    pub fn drain_recycled(&mut self) {
        while let Ok(pair) = self.recycle_rx.try_recv() {
            if self.vello_pool.len() < VELLO_POOL_SLOTS {
                self.vello_pool.push(pair);
            }
        }
    }

    pub fn free(&mut self) {
        self.inner.take();
        self.vello_pool.clear();
        self.canvas_revisions.clear();
    }
}

#[cfg(feature = "canvas2d")]
enum CanvasSlot {
    Lazy { width: u32, height: u32 },
    Ready(Canvas2D),
}

#[cfg(feature = "canvas2d")]
pub struct CanvasEntry {
    slot: CanvasSlot,
}

#[cfg(feature = "canvas2d")]
impl CanvasEntry {
    pub fn lazy(width: u32, height: u32) -> Self {
        Self {
            slot: CanvasSlot::Lazy { width, height },
        }
    }

    #[inline]
    pub fn ensure(&mut self) -> &mut Canvas2D {
        if let CanvasSlot::Lazy { width, height } = self.slot {
            self.slot = CanvasSlot::Ready(Canvas2D::new(width, height));
        }
        match &mut self.slot {
            CanvasSlot::Ready(c) => c,
            CanvasSlot::Lazy { .. } => unreachable!(),
        }
    }
}

#[cfg(feature = "video")]
pub struct VideoEntry {
    pub stream: Option<VideoStream>,
}

#[cfg(feature = "physics")]
use crate::physics::PhysicsWorldEntry;

pub struct NativeRuntimeRegistry {
    #[cfg(feature = "render")]
    pub kernels: HandleTable<KernelEntry>,
    #[cfg(feature = "ui")]
    pub ui_docs: HandleTable<UiEntry>,
    #[cfg(feature = "canvas2d")]
    pub canvases: HandleTable<CanvasEntry>,
    #[cfg(feature = "video")]
    pub videos: HandleTable<VideoEntry>,
    #[cfg(feature = "physics")]
    pub physics_worlds: HandleTable<PhysicsWorldEntry>,
}

impl NativeRuntimeRegistry {
    fn new() -> Self {
        Self {
            #[cfg(feature = "render")]
            kernels: HandleTable::new(HANDLE_TAG_KERNEL),
            #[cfg(feature = "ui")]
            ui_docs: HandleTable::new(HANDLE_TAG_UIDOC),
            #[cfg(feature = "canvas2d")]
            canvases: HandleTable::new(HANDLE_TAG_CANVAS2D),
            #[cfg(feature = "video")]
            videos: HandleTable::new(HANDLE_TAG_VIDEO),
            #[cfg(feature = "physics")]
            physics_worlds: HandleTable::new(HANDLE_TAG_PHYSICSWORLD),
        }
    }
}

// SAFETY: Every field of `NativeRuntimeRegistry` is a mutex-protected `HandleTable` with `Send` entries.
unsafe impl Sync for NativeRuntimeRegistry {}

static REGISTRY: OnceLock<NativeRuntimeRegistry> = OnceLock::new();

pub fn registry() -> &'static NativeRuntimeRegistry {
    REGISTRY.get_or_init(NativeRuntimeRegistry::new)
}
