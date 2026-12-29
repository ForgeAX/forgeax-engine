//! Dedicated OS render thread owning both `RenderKernelCore` and `WgpuKernelExecutor`.
//! Supports deterministic synchronous calls and non-blocking bounded-in-flight async frame
//! pipelining so gameplay / scripting on the host JS thread is never blocked by command
//! planning, culling, or wgpu encoding/submission.

use crate::executor::WgpuKernelExecutor;
use crate::scene_accel::{RayQueryCaps, SceneRtCullConfig};
use crate::types::{
    NativeBufferDesc, NativeCullRequest, NativeCullSummary, NativeFrameReceipt, NativeKernelError,
    NativeMaterialDesc, NativeMeshDesc, NativeSamplerDesc, NativeShaderProgramDesc,
    NativeSubmeshDesc, NativeTextureDesc, NativeThreadStats,
};
use forgeax_render_kernel_core::cull::{CullParams, CULL_FLAG_INCLUDE_SHADOW_ONLY};
use forgeax_render_kernel_core::handles::HandlePool;
use forgeax_render_kernel_core::scene::{MaterialMeta, MeshMeta, SubmeshRange};
use forgeax_render_kernel_core::RenderKernelCore;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::Instant;

type FrameReply = mpsc::Receiver<Result<NativeFrameReceipt, NativeKernelError>>;

type FrameSender = mpsc::Sender<Result<NativeFrameReceipt, NativeKernelError>>;

/// Only a display reply can be taken before presentation. Pipelined work owns a
/// distinct admission slot that is always released at the end of the worker job.
enum FrameCompletion {
    Synchronous(FrameSender),
    Display(FrameSender),
    Delivered,
    Pipelined,
}

impl FrameCompletion {
    // The success path may reach both boundaries. Construct the receipt (including
    // its command and bitmap copies) only for the first actual receiver.
    fn reply_once(
        &mut self,
        result: impl FnOnce() -> Result<NativeFrameReceipt, NativeKernelError>,
    ) {
        if let Self::Display(tx) | Self::Synchronous(tx) = self {
            let _ = tx.send(result());
            *self = Self::Delivered;
        }
    }
}

#[test]
fn delivery_never_replies_twice_or_consumes_a_pipelined_slot() {
    for kind in [FrameCompletion::Display, FrameCompletion::Synchronous] {
        let (tx, rx) = mpsc::channel();
        let mut completion = kind(tx);
        completion.reply_once(|| Err(NativeKernelError::ChannelClosed));
        completion.reply_once(|| panic!("second receipt"));
        assert!(matches!(completion, FrameCompletion::Delivered));
        assert!(matches!(
            rx.try_recv(),
            Ok(Err(NativeKernelError::ChannelClosed))
        ));
        assert!(matches!(
            rx.try_recv(),
            Err(mpsc::TryRecvError::Disconnected)
        ));
    }
    let mut pipelined = FrameCompletion::Pipelined;
    pipelined.reply_once(|| panic!("pipelined submission has no receipt"));
    assert!(matches!(pipelined, FrameCompletion::Pipelined));
}

struct FrameSetup {
    frame_id: u64,
    width: u32,
    height: u32,
    delta_bytes: Option<Vec<u8>>,
    culls: Vec<NativeCullRequest>,
}

enum ThreadCmd {
    CreateMesh {
        id: u32,
        desc: NativeMeshDesc,
        vertex_bytes: Vec<u8>,
        index_bytes: Option<Vec<u8>>,
        tracked_bytes: u64,
        reply: Option<mpsc::Sender<Result<(), NativeKernelError>>>,
    },
    SetMeshExternalVertexBuffer {
        id: u32,
        buffer_id: Option<u32>,
    },
    UpdateMeshVertices {
        id: u32,
        bytes: Vec<u8>,
    },
    UpdateMeshIndices {
        id: u32,
        bytes: Vec<u8>,
        byte_offset: u64,
    },
    UpdateMeshSubmeshes {
        id: u32,
        submeshes: Vec<NativeSubmeshDesc>,
    },
    DestroyMesh {
        id: u32,
    },
    CreateTexture {
        id: u32,
        desc: NativeTextureDesc,
        initial_bytes: Option<Vec<u8>>,
        tracked_bytes: u64,
        reply: Option<mpsc::Sender<Result<(), NativeKernelError>>>,
    },
    UpdateTexture {
        id: u32,
        desc: NativeTextureDesc,
        bytes: Option<Vec<u8>>,
        tracked_bytes: u64,
    },
    DestroyTexture {
        id: u32,
    },
    CreateDynamicTexture {
        width: u32,
        height: u32,
        format_code: u8,
        reply: mpsc::Sender<Result<u32, NativeKernelError>>,
    },
    UploadDynamicTexture {
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
        bytes: Vec<u8>,
        reply: mpsc::Sender<Result<bool, NativeKernelError>>,
    },
    UploadDynamicTextureAsync {
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
        bytes: Vec<u8>,
    },
    DestroyDynamicTexture {
        id: u32,
        reply: mpsc::Sender<Result<(), NativeKernelError>>,
    },
    #[cfg(feature = "vello-gpu")]
    InitVelloGpuPool {
        width: u32,
        height: u32,
        slots: usize,
        reply: mpsc::Sender<Result<Vec<(vello_gpu::Scene, vello_gpu::Resources)>, NativeKernelError>>,
    },
    /// Fire-and-forget GPU UI scene handoff: queued on the render thread and encoded into the
    /// next frame's main `CommandEncoder` (zero JS blocking stall, single `queue.submit()`).
    #[cfg(feature = "vello-gpu")]
    QueueVelloGpuUi {
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
        scene: vello_gpu::Scene,
        resources: vello_gpu::Resources,
        ext_images: Vec<(u32, u64, u32, u32, Vec<u8>)>,
        canvas_textures: Vec<u32>,
        backdrop_blur_rects: Vec<crate::ui_backdrop_blur::UiBackdropBlurRect>,
        recycle_tx: mpsc::Sender<(vello_gpu::Scene, vello_gpu::Resources)>,
    },
    #[cfg(feature = "vello-gpu")]
    QueueVelloCompositorRaster {
        revision: u32,
        pending: Box<crate::ui_compositor::PendingUiCompositorRaster>,
    },
    #[cfg(feature = "vello-gpu")]
    QueueVelloCompositorOnly {
        id: u32,
        revision: u32,
        plan: Box<crate::ui_compositor::UiCompositorPlan>,
    },
    CreateBuffer {
        id: u32,
        desc: NativeBufferDesc,
        initial_bytes: Option<Vec<u8>>,
        tracked_bytes: u64,
        reply: Option<mpsc::Sender<Result<(), NativeKernelError>>>,
    },
    WriteBuffer {
        id: u32,
        offset: u64,
        bytes: Vec<u8>,
    },
    DestroyBuffer {
        id: u32,
    },
    CreateSampler {
        desc: NativeSamplerDesc,
        reply: mpsc::Sender<Result<u32, NativeKernelError>>,
    },
    DestroySampler {
        id: u32,
        reply: mpsc::Sender<Result<(), NativeKernelError>>,
    },
    InstallShaderProgram {
        id: u32,
        desc: NativeShaderProgramDesc,
        module: wgpu::ShaderModule,
        fragment_module: Option<wgpu::ShaderModule>,
    },
    DestroyShaderProgram {
        id: u32,
    },
    CreateMaterial {
        id: u32,
        desc: NativeMaterialDesc,
        initial_param_bytes: Vec<u8>,
        tracked_bytes: u64,
        reply: Option<mpsc::Sender<Result<(), NativeKernelError>>>,
    },
    UpdateMaterialParams {
        id: u32,
        param_bytes: Vec<u8>,
    },
    DestroyMaterial {
        id: u32,
    },
    SetSkinJoints {
        slot_offset: u32,
        joint_matrices: Vec<f32>,
    },
    UploadVisibleSurfaceData {
        visible_surface_rows: Vec<u32>,
        prev_objects_bytes: Vec<u8>,
        temporal_view_bytes: Vec<u8>,
    },
    SetSceneLightModifiers {
        ies: Option<u32>,
        cookie: Option<u32>,
        sampler: Option<u32>,
        info: Option<u32>,
    },
    SetSceneLightFunctionAtlas {
        atlas: Option<u32>,
        info: Option<u32>,
    },
    SetSceneCloudShadow {
        map: Option<u32>,
    },
    WriteTextureLayer {
        id: u32,
        mip_level: u32,
        layer: u32,
        bytes: Vec<u8>,
        reply: mpsc::Sender<Result<(), NativeKernelError>>,
    },
    SupportsOcclusionDraws {
        reply: mpsc::Sender<Result<bool, NativeKernelError>>,
    },
    SetSceneBoundsEnabled {
        enabled: bool,
    },
    SceneBoundsBytes {
        reply: mpsc::Sender<Result<u64, NativeKernelError>>,
    },
    SetSceneOcclusionDrawsEnabled {
        enabled: bool,
    },
    SceneOcclusionDrawsBytes {
        reply: mpsc::Sender<Result<u64, NativeKernelError>>,
    },
    SupportsScene4Bgl {
        reply: mpsc::Sender<Result<bool, NativeKernelError>>,
    },
    SupportsExtendedLighting {
        reply: mpsc::Sender<Result<bool, NativeKernelError>>,
    },
    SupportsPrimitiveIndex {
        reply: mpsc::Sender<Result<bool, NativeKernelError>>,
    },
    DeviceLimits {
        reply: mpsc::Sender<Result<Vec<u32>, NativeKernelError>>,
    },
    CommitSceneDelta {
        bytes: Vec<u8>,
        reply: mpsc::Sender<Result<u32, NativeKernelError>>,
    },
    BeginFrame {
        frame_id: u64,
        surface_width: u32,
        surface_height: u32,
        reply: mpsc::Sender<Result<(), NativeKernelError>>,
    },
    Cull {
        req: NativeCullRequest,
        reply: mpsc::Sender<Result<NativeCullSummary, NativeKernelError>>,
    },
    /// A pre-begun synchronous frame or a single FIFO packet with its view culls.
    /// Only the legacy fire-and-forget path has no receipt consumer.
    SubmitFrame {
        setup: Option<FrameSetup>,
        input_cmds: Vec<u32>,
        uniform_bytes: Vec<u8>,
        completion: FrameCompletion,
    },
    ReadbackPoolTexture {
        slot_id: u32,
        reply: mpsc::Sender<Result<(u32, u32, Vec<u8>), NativeKernelError>>,
    },
    ReadbackBuffer {
        buf_id: u32,
        offset: u64,
        size: u64,
        reply: mpsc::Sender<Result<Vec<u8>, NativeKernelError>>,
    },
    BeginReadBufferAsync {
        ticket_id: u32,
        buf_id: u32,
        size: u32,
    },
    PollReadBuffer {
        ticket_id: u32,
        reply: mpsc::Sender<Result<Option<Vec<u8>>, NativeKernelError>>,
    },
    ReadbackTicket {
        ticket_id: u32,
        reply: mpsc::Sender<Result<(u32, u32, String, Vec<u8>), NativeKernelError>>,
    },
    Flush {
        reply: mpsc::Sender<Result<(), NativeKernelError>>,
    },
    ResizeSurface {
        width: u32,
        height: u32,
        reply: mpsc::Sender<Result<(), NativeKernelError>>,
    },
    DetachSurface {
        reply: mpsc::Sender<Result<(), NativeKernelError>>,
    },
    AttachSurface {
        surface: wgpu::Surface<'static>,
        width: u32,
        height: u32,
        reply: mpsc::Sender<Result<String, NativeKernelError>>,
    },
    TrimPoolTextures {
        reply: mpsc::Sender<Result<u64, NativeKernelError>>,
    },
    RecoverDevice {
        reply: mpsc::Sender<Result<u64, NativeKernelError>>,
    },
    SetRtCullConfig {
        config: SceneRtCullConfig,
    },
    ArmRhiCapture {
        options_json: String,
        reply: mpsc::Sender<Result<u64, NativeKernelError>>,
    },
    SetPassLabels {
        labels: Vec<String>,
    },
    EnablePassTiming {
        max_passes: u32,
        max_frames: u32,
        reply: mpsc::Sender<Result<bool, NativeKernelError>>,
    },
    TakePassTimingJson {
        reply: mpsc::Sender<Result<String, NativeKernelError>>,
    },
}

enum WorkerMessage {
    Render(u64, ThreadCmd),
    CreateOffscreen {
        id: u64,
        telemetry: Arc<SharedTelemetry>,
        gate: Arc<(Mutex<usize>, Condvar)>,
        handles: Arc<ResourceHandlePools>,
        reply: mpsc::Sender<()>,
    },
    ImportOffscreenTexture {
        source: u64,
        texture: u32,
        reply: mpsc::Sender<Result<u32, NativeKernelError>>,
    },
    CloseOffscreen(u64),
    Shutdown,
}

const MAX_PENDING_DYNAMIC_UPLOAD_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PENDING_RESOURCE_UPLOAD_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Default)]
struct ResourceHandlePools {
    meshes: Mutex<HandlePool>,
    textures: Mutex<HandlePool>,
    buffers: Mutex<HandlePool>,
    shaders: Mutex<HandlePool>,
    materials: Mutex<HandlePool>,
}

impl ResourceHandlePools {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn alloc(pool: &Mutex<HandlePool>) -> Result<u32, NativeKernelError> {
        pool.lock()
            .map_err(|_| NativeKernelError::ChannelClosed)?
            .allocate()
            .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
    }

    fn release(pool: &Mutex<HandlePool>, id: u32) {
        if let Ok(mut guard) = pool.lock() {
            guard.release(id);
        }
    }

    fn reset(&self) {
        if let Ok(mut g) = self.meshes.lock() {
            g.reset();
        }
        if let Ok(mut g) = self.textures.lock() {
            g.reset();
        }
        if let Ok(mut g) = self.buffers.lock() {
            g.reset();
        }
        if let Ok(mut g) = self.shaders.lock() {
            g.reset();
        }
        if let Ok(mut g) = self.materials.lock() {
            g.reset();
        }
    }
}

fn finish_resource_create(
    res: Result<(), NativeKernelError>,
    id: u32,
    tracked_bytes: u64,
    reply: Option<mpsc::Sender<Result<(), NativeKernelError>>>,
    pool: &Mutex<HandlePool>,
    tel: &SharedTelemetry,
) {
    if tracked_bytes > 0 {
        tel.pending_resource_upload_bytes
            .fetch_sub(tracked_bytes, Ordering::Relaxed);
    }
    match reply {
        Some(tx) => {
            if res.is_err() {
                ResourceHandlePools::release(pool, id);
            }
            let _ = tx.send(res);
        }
        None => {
            if let Err(err) = res {
                if let Ok(mut slot) = tel.last_async_error.lock() {
                    *slot = Some(err.to_string());
                }
            }
        }
    }
}

fn apply_dynamic_texture_upload(
    core: &mut RenderKernelCore,
    executor: &mut WgpuKernelExecutor,
    id: u32,
    revision: u32,
    width: u32,
    height: u32,
    bytes: &[u8],
) -> Result<bool, NativeKernelError> {
    use forgeax_render_kernel_core::scene::DynamicTextureUpdateOutcome;
    let outcome = core
        .update_dynamic_texture_outcome(id, revision, width, height)
        .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))?;
    match outcome {
        DynamicTextureUpdateOutcome::Unchanged => Ok(false),
        DynamicTextureUpdateOutcome::UpdatedInPlace => {
            executor.upload_dynamic_texture(id, width, height, false, bytes)?;
            Ok(false)
        }
        DynamicTextureUpdateOutcome::Reallocated => {
            executor.upload_dynamic_texture(id, width, height, true, bytes)?;
            Ok(true)
        }
    }
}

struct RenderContext {
    core: RenderKernelCore,
    executor: WgpuKernelExecutor,
    telemetry: Arc<SharedTelemetry>,
    gate: Arc<(Mutex<usize>, Condvar)>,
    handles: Arc<ResourceHandlePools>,
    pass_timing_tracker: crate::pass_timing::NativePassTimingTracker,
    frame_cull_layer_mask: Option<u32>,
}

struct SharedTelemetry {
    submitted_frames: AtomicU64,
    completed_frames: AtomicU64,
    last_completed_frame_id: AtomicU64,
    total_plan_ns: AtomicU64,
    total_encode_submit_ns: AtomicU64,
    last_plan_ns: AtomicU64,
    last_encode_submit_ns: AtomicU64,
    total_sync_gpu_ns: AtomicU64,
    total_encode_ns: AtomicU64,
    total_vello_ui_ns: AtomicU64,
    total_acquire_ns: AtomicU64,
    total_hal_encode_ns: AtomicU64,
    total_submit_ns: AtomicU64,
    total_present_ns: AtomicU64,
    total_gpu_wait_ns: AtomicU64,
    last_sync_gpu_ns: AtomicU64,
    last_encode_ns: AtomicU64,
    last_vello_ui_ns: AtomicU64,
    last_acquire_ns: AtomicU64,
    last_hal_encode_ns: AtomicU64,
    last_submit_ns: AtomicU64,
    last_present_ns: AtomicU64,
    last_gpu_wait_ns: AtomicU64,
    gpu_in_flight_count: AtomicU64,
    last_pass_count: AtomicU64,
    last_draw_count: AtomicU64,
    last_scene_draw_count: AtomicU64,
    last_triangle_count: AtomicU64,
    vello_ui_raster_count: AtomicU64,
    gpu_mesh_count: AtomicU64,
    gpu_texture_count: AtomicU64,
    gpu_material_count: AtomicU64,
    gpu_pool_texture_count: AtomicU64,
    frame_bg_cache_len: AtomicU64,
    dirty_rows_uploaded: AtomicU64,
    dirty_range_writes: AtomicU64,
    material_uploads: AtomicU64,
    surface_presents: AtomicU64,
    gpu_memory_bytes: AtomicU64,
    pool_memory_bytes: AtomicU64,
    peak_mesh_retiring_bytes: AtomicU64,
    pending_dynamic_upload_bytes: AtomicU64,
    pending_resource_upload_bytes: AtomicU64,
    device_generation: AtomicU64,
    recovery_count: AtomicU64,
    surface_format: Option<String>,
    last_async_error: Mutex<Option<String>>,
    adapter_name: String,
    backend_name: String,
    adapter_driver: String,
    adapter_driver_info: String,
    texture_compression_bc: bool,
    texture_compression_etc2: bool,
    texture_compression_astc: bool,
    timestamp_query: bool,
    timestamp_period_ns: f32,
    max_texture_array_layers: u32,
    shader_f16: bool,
    ray_query_caps: RayQueryCaps,
    texture_atomic64: AtomicBool,
    float16_storage_load_mask: AtomicU32,
    rt_blas_count: AtomicU64,
    rt_compacted_blas_count: AtomicU64,
    rt_tlas_instance_count: AtomicU64,
    rt_far_field_instance_count: AtomicU64,
    rt_triangle_count: AtomicU64,
    surface_cache_stats: Mutex<crate::surface_cache::SurfaceCacheStats>,
    skinned_rt_stats: Mutex<crate::rt_skinning::SkinnedRtStats>,
    next_async_readback_ticket: AtomicU32,
    completed_buffer_readbacks: Mutex<HashMap<u32, Result<Vec<u8>, String>>>,
}

impl SharedTelemetry {
    #[allow(clippy::too_many_arguments)]
    fn new(
        device_generation: u64,
        recovery_count: u64,
        surface_format: Option<String>,
        adapter_name: String,
        backend_name: String,
        adapter_driver: String,
        adapter_driver_info: String,
        compression_caps: (bool, bool, bool),
        timestamp_period_ns: Option<f32>,
        max_texture_array_layers: u32,
        shader_f16: bool,
        ray_query_caps: RayQueryCaps,
        texture_atomic64: bool,
        float16_storage_load_mask: u32,
    ) -> Arc<Self> {
        Arc::new(Self {
            submitted_frames: AtomicU64::new(0),
            completed_frames: AtomicU64::new(0),
            last_completed_frame_id: AtomicU64::new(0),
            total_plan_ns: AtomicU64::new(0),
            total_encode_submit_ns: AtomicU64::new(0),
            last_plan_ns: AtomicU64::new(0),
            last_encode_submit_ns: AtomicU64::new(0),
            total_sync_gpu_ns: AtomicU64::new(0),
            total_encode_ns: AtomicU64::new(0),
            total_vello_ui_ns: AtomicU64::new(0),
            total_acquire_ns: AtomicU64::new(0),
            total_hal_encode_ns: AtomicU64::new(0),
            total_submit_ns: AtomicU64::new(0),
            total_present_ns: AtomicU64::new(0),
            total_gpu_wait_ns: AtomicU64::new(0),
            last_sync_gpu_ns: AtomicU64::new(0),
            last_encode_ns: AtomicU64::new(0),
            last_vello_ui_ns: AtomicU64::new(0),
            last_acquire_ns: AtomicU64::new(0),
            last_hal_encode_ns: AtomicU64::new(0),
            last_submit_ns: AtomicU64::new(0),
            last_present_ns: AtomicU64::new(0),
            last_gpu_wait_ns: AtomicU64::new(0),
            gpu_in_flight_count: AtomicU64::new(0),
            last_pass_count: AtomicU64::new(0),
            last_draw_count: AtomicU64::new(0),
            last_scene_draw_count: AtomicU64::new(0),
            last_triangle_count: AtomicU64::new(0),
            vello_ui_raster_count: AtomicU64::new(0),
            gpu_mesh_count: AtomicU64::new(0),
            gpu_texture_count: AtomicU64::new(0),
            gpu_material_count: AtomicU64::new(0),
            gpu_pool_texture_count: AtomicU64::new(0),
            frame_bg_cache_len: AtomicU64::new(0),
            dirty_rows_uploaded: AtomicU64::new(0),
            dirty_range_writes: AtomicU64::new(0),
            material_uploads: AtomicU64::new(0),
            surface_presents: AtomicU64::new(0),
            gpu_memory_bytes: AtomicU64::new(0),
            pool_memory_bytes: AtomicU64::new(0),
            peak_mesh_retiring_bytes: AtomicU64::new(0),
            pending_dynamic_upload_bytes: AtomicU64::new(0),
            pending_resource_upload_bytes: AtomicU64::new(0),
            device_generation: AtomicU64::new(device_generation),
            recovery_count: AtomicU64::new(recovery_count),
            surface_format,
            last_async_error: Mutex::new(None),
            adapter_name: adapter_name,
            backend_name: backend_name,
            adapter_driver,
            adapter_driver_info,
            texture_compression_bc: compression_caps.0,
            texture_compression_etc2: compression_caps.1,
            texture_compression_astc: compression_caps.2,
            timestamp_query: timestamp_period_ns.is_some(),
            timestamp_period_ns: timestamp_period_ns.unwrap_or(0.0),
            max_texture_array_layers,
            shader_f16,
            ray_query_caps,
            texture_atomic64: AtomicBool::new(texture_atomic64),
            float16_storage_load_mask: AtomicU32::new(float16_storage_load_mask),
            rt_blas_count: AtomicU64::new(0),
            rt_compacted_blas_count: AtomicU64::new(0),
            rt_tlas_instance_count: AtomicU64::new(0),
            rt_far_field_instance_count: AtomicU64::new(0),
            rt_triangle_count: AtomicU64::new(0),
            surface_cache_stats: Mutex::new(crate::surface_cache::SurfaceCacheStats::default()),
            skinned_rt_stats: Mutex::new(crate::rt_skinning::SkinnedRtStats::default()),
            next_async_readback_ticket: AtomicU32::new(0x8000_0001),
            completed_buffer_readbacks: Mutex::new(HashMap::new()),
        })
    }
}

fn harvest_buffer_readbacks(executor: &mut WgpuKernelExecutor, tel: &SharedTelemetry) {
    let completed = executor.harvest_completed_buffer_readbacks();
    if completed.is_empty() {
        return;
    }
    if let Ok(mut map) = tel.completed_buffer_readbacks.lock() {
        if map.len().saturating_add(completed.len()) > 64 {
            map.clear();
        }
        for (ticket_id, res) in completed {
            map.insert(ticket_id, res);
        }
    }
}

/// Dedicated OS render thread owning `RenderKernelCore` and `WgpuKernelExecutor`.
/// Uses a FIFO command queue paired with an explicit `max_in_flight` frame gate so per-frame
/// uniform/buffer updates and scene teardown destroys never stall the host JS thread while
/// keeping pipelined frame queuing strictly bounded.
pub struct DedicatedNativeRenderThread {
    // One outstanding reply per context, owned until the consumer takes it.
    // The render worker never takes this lock, including while the caller drains it.
    pending_frame: Mutex<Option<FrameReply>>,
    tx: Arc<mpsc::Sender<WorkerMessage>>,
    context: u64,
    next_context: AtomicU64,
    max_in_flight: usize,
    in_flight_gate: Arc<(Mutex<usize>, Condvar)>,
    telemetry: Arc<SharedTelemetry>,
    handles: Arc<ResourceHandlePools>,
    shader_compiler: Arc<crate::executor::SharedShaderCompiler>,
    #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
    rhi_tape_recorder: Option<forgeax_rhi_tape_recorder::RhiTapeRecorderController>,
    join: Option<thread::JoinHandle<()>>,
}

impl DedicatedNativeRenderThread {
    pub fn spawn_headless(max_in_flight: usize) -> Result<Self, NativeKernelError> {
        let executor = WgpuKernelExecutor::new_headless()?;
        Ok(Self::spawn(executor, max_in_flight))
    }

    pub fn spawn_with_surface(
        instance: &wgpu::Instance,
        surface: wgpu::Surface<'static>,
        width: u32,
        height: u32,
        max_in_flight: usize,
    ) -> Result<Self, NativeKernelError> {
        let executor = WgpuKernelExecutor::new_with_surface(instance, surface, width, height)?;
        Ok(Self::spawn(executor, max_in_flight))
    }

    pub fn spawn(executor: WgpuKernelExecutor, max_in_flight: usize) -> Self {
        let capacity = max_in_flight.clamp(1, 8);
        let (tx, rx) = mpsc::channel::<WorkerMessage>();
        let in_flight_gate = Arc::new((Mutex::new(0usize), Condvar::new()));
        let telemetry = SharedTelemetry::new(
            executor.device_generation(),
            executor.recovery_count(),
            executor.surface_format_name(),
            executor.adapter_name.clone(),
            executor.backend_name.clone(),
            executor.adapter_driver.clone(),
            executor.adapter_driver_info.clone(),
            executor.compression_caps(),
            executor.timestamp_period_ns(),
            executor.max_texture_array_layers(),
            executor.supports_shader_f16(),
            executor.ray_query_caps(),
            executor.supports_texture_atomic64(),
            executor.float16_storage_load_mask(),
        );
        let handles = ResourceHandlePools::new();
        let shader_compiler = executor.shader_compiler();
        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        let rhi_tape_recorder = executor.rhi_tape_recorder.clone();
        let mut primary = RenderContext {
            core: RenderKernelCore::new(),
            executor,
            telemetry: Arc::clone(&telemetry),
            gate: Arc::clone(&in_flight_gate),
            handles: Arc::clone(&handles),
            pass_timing_tracker: crate::pass_timing::NativePassTimingTracker::default(),
            frame_cull_layer_mask: None,
        };

        let join = thread::Builder::new()
            .name("forgeax-render-kernel-thread".to_owned())
            .spawn(move || {
                let mut offscreen = HashMap::<u64, RenderContext>::new();
                while let Ok(message) = rx.recv() {
                    let should_break = crate::executor::apple_autoreleasepool(|| {
                    let (context, cmd) = match message {
                        WorkerMessage::Render(0, ThreadCmd::RecoverDevice { reply }) => {
                            let RenderContext { core, executor, telemetry: tel, handles, pass_timing_tracker, .. } = &mut primary;
                            let res = executor.recover_device().map(|gen| {
                                *core = RenderKernelCore::new();
                                handles.reset();
                                pass_timing_tracker.reset();
                                let atomic64 = executor.supports_texture_atomic64();
                                tel.texture_atomic64.store(atomic64, Ordering::Relaxed);
                                let loads = executor.float16_storage_load_mask();
                                tel.float16_storage_load_mask.store(loads, Ordering::Relaxed);
                                tel.device_generation.store(gen, Ordering::Relaxed);
                                tel.recovery_count
                                    .store(executor.recovery_count(), Ordering::Relaxed);
                                tel.gpu_memory_bytes
                                    .store(executor.gpu_memory_bytes(), Ordering::Relaxed);
                                tel.pool_memory_bytes
                                    .store(executor.pool_memory_bytes(), Ordering::Relaxed);
                                tel.peak_mesh_retiring_bytes
                                    .store(executor.peak_mesh_retiring_bytes(), Ordering::Relaxed);
                                tel.rt_blas_count.store(0, Ordering::Relaxed);
                                tel.rt_compacted_blas_count.store(0, Ordering::Relaxed);
                                tel.rt_tlas_instance_count.store(0, Ordering::Relaxed);
                                tel.rt_far_field_instance_count.store(0, Ordering::Relaxed);
                                tel.rt_triangle_count.store(0, Ordering::Relaxed);
                                if let Ok(mut sc) = tel.surface_cache_stats.lock() {
                                    *sc = Default::default();
                                }
                                if let Ok(mut sk) = tel.skinned_rt_stats.lock() {
                                    *sk = Default::default();
                                }
                                if let Ok(mut map) = tel.completed_buffer_readbacks.lock() {
                                    map.clear();
                                }
                                for target in offscreen.values_mut() {
                                    target.core = RenderKernelCore::new();
                                    target.handles.reset();
                                    target.pass_timing_tracker.reset();
                                    target.executor = executor.offscreen();
                                    target.telemetry.texture_atomic64.store(atomic64, Ordering::Relaxed);
                                    target.telemetry.float16_storage_load_mask.store(loads, Ordering::Relaxed);
                                    target.telemetry.device_generation.store(gen, Ordering::Relaxed);
                                    target.telemetry.gpu_memory_bytes.store(0, Ordering::Relaxed);
                                    target.telemetry.pool_memory_bytes.store(0, Ordering::Relaxed);
                                    target.telemetry.rt_blas_count.store(0, Ordering::Relaxed);
                                    target.telemetry.rt_compacted_blas_count.store(0, Ordering::Relaxed);
                                    target.telemetry.rt_tlas_instance_count.store(0, Ordering::Relaxed);
                                    target.telemetry.rt_far_field_instance_count.store(0, Ordering::Relaxed);
                                    target.telemetry.rt_triangle_count.store(0, Ordering::Relaxed);
                                    if let Ok(mut sc) = target.telemetry.surface_cache_stats.lock() {
                                        *sc = Default::default();
                                    }
                                    if let Ok(mut sk) = target.telemetry.skinned_rt_stats.lock() {
                                        *sk = Default::default();
                                    }
                                    if let Ok(mut map) =
                                        target.telemetry.completed_buffer_readbacks.lock()
                                    {
                                        map.clear();
                                    }
                                }
                                gen
                            });
                            let _ = reply.send(res);
                            return false;
                        }
                        WorkerMessage::Render(0, cmd) => (&mut primary, cmd),
                        WorkerMessage::Render(id, cmd) => {
                            let Some(context) = offscreen.get_mut(&id) else {
                                return false;
                            };
                            (context, cmd)
                        }
                        WorkerMessage::CreateOffscreen { id, telemetry, gate, handles, reply } => {
                            let executor = primary.executor.offscreen();
                            telemetry.device_generation.store(executor.device_generation(), Ordering::Relaxed);
                            offscreen.insert(id, RenderContext {
                                core: RenderKernelCore::new(),
                                executor,
                                telemetry,
                                gate,
                                handles,
                                pass_timing_tracker: crate::pass_timing::NativePassTimingTracker::default(),
                                frame_cull_layer_mask: None,
                            });
                            let _ = reply.send(());
                            return false;
                        }
                        WorkerMessage::ImportOffscreenTexture { source, texture, reply } => {
                            let result = offscreen.get(&source)
                                .and_then(|source| {
                                    let meta = *source.core.scene.textures.get(texture).ok()?;
                                    let resource = source.executor.texture_for_import(texture)?;
                                    Some((meta, resource))
                                })
                                .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("offscreen texture {texture}")))
                                .and_then(|((width, height, format), resource)| {
                                    let id = ResourceHandlePools::alloc(&primary.handles.textures)?;
                                    if let Err(e) = primary.core.register_texture_with_id(id, width, height, format) {
                                        ResourceHandlePools::release(&primary.handles.textures, id);
                                        return Err(NativeKernelError::CoreError(format!("{e:?}")));
                                    }
                                    primary.executor.import_texture(id, resource);
                                    Ok(id)
                                });
                            let _ = reply.send(result);
                            return false;
                        }
                        WorkerMessage::CloseOffscreen(id) => {
                            offscreen.remove(&id);
                            return false;
                        }
                        WorkerMessage::Shutdown => return true,
                    };
                    let RenderContext { core, executor, telemetry: tel, gate, handles, pass_timing_tracker, frame_cull_layer_mask } = context;
                    match cmd {
                        ThreadCmd::CreateMesh {
                            id,
                            desc,
                            vertex_bytes,
                            index_bytes,
                            tracked_bytes,
                            reply,
                        } => {
                            let res = core
                                .register_mesh_with_id(
                                    id,
                                    MeshMeta {
                                        vertex_layout_id: desc.vertex_layout_id as u16,
                                        vertex_count: desc.vertex_count,
                                        index_count: desc.index_count,
                                        is_uint32_index: desc.is_uint32_index,
                                        topology: desc.topology,
                                        submeshes: desc
                                            .submeshes
                                            .iter()
                                            .map(|s| SubmeshRange {
                                                first_index: s.first_index,
                                                index_count: s.index_count,
                                                base_vertex: s.base_vertex,
                                                first_vertex: s.first_vertex,
                                                vertex_count: s.vertex_count,
                                            })
                                            .collect(),
                                    },
                                )
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
                                .map(|()| {
                                    executor.create_mesh(
                                        id,
                                        &desc,
                                        &vertex_bytes,
                                        index_bytes.as_deref(),
                                    );
                                });
                            finish_resource_create(
                                res,
                                id,
                                tracked_bytes,
                                reply,
                                &handles.meshes,
                                tel,
                            );
                        }
                        ThreadCmd::SetMeshExternalVertexBuffer { id, buffer_id } => {
                            if let Err(err) = executor.set_mesh_external_vertex_buffer(id, buffer_id) {
                                if let Ok(mut slot) = tel.last_async_error.lock() {
                                    *slot = Some(err.to_string());
                                }
                            }
                        }
                        ThreadCmd::UpdateMeshVertices { id, bytes } => {
                            if let Err(err) = executor.update_mesh_vertices(id, &bytes) {
                                if let Ok(mut slot) = tel.last_async_error.lock() {
                                    *slot = Some(err.to_string());
                                }
                            }
                        }
                        ThreadCmd::UpdateMeshIndices {
                            id,
                            bytes,
                            byte_offset,
                        } => {
                            if let Err(err) =
                                executor.update_mesh_indices(id, &bytes, byte_offset)
                            {
                                if let Ok(mut slot) = tel.last_async_error.lock() {
                                    *slot = Some(err.to_string());
                                }
                            }
                        }
                        ThreadCmd::UpdateMeshSubmeshes { id, submeshes } => {
                            let converted: Vec<SubmeshRange> = submeshes
                                .iter()
                                .map(|s| SubmeshRange {
                                    first_index: s.first_index,
                                    index_count: s.index_count,
                                    base_vertex: s.base_vertex,
                                    first_vertex: s.first_vertex,
                                    vertex_count: s.vertex_count,
                                })
                                .collect();
                            match core.update_mesh_submeshes(id, converted) {
                                Ok(()) => {
                                    executor.invalidate_mesh_submeshes(id);
                                }
                                Err(err) => {
                                    if let Ok(mut slot) = tel.last_async_error.lock() {
                                        *slot = Some(format!("{err:?}"));
                                    }
                                }
                            }
                        }
                        ThreadCmd::DestroyMesh { id } => {
                            if core.destroy_mesh_reserved(id).is_ok() {
                                executor.destroy_mesh(id);
                                tel.gpu_memory_bytes
                                    .store(executor.gpu_memory_bytes(), Ordering::Relaxed);
                            }
                            ResourceHandlePools::release(&handles.meshes, id);
                        }
                        ThreadCmd::CreateTexture {
                            id,
                            desc,
                            initial_bytes,
                            tracked_bytes,
                            reply,
                        } => {
                            let res = core
                                .register_texture_with_id(
                                    id,
                                    desc.width,
                                    desc.height,
                                    desc.format_code,
                                )
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
                                .map(|()| {
                                    executor.create_texture(id, &desc, initial_bytes.as_deref());
                                });
                            finish_resource_create(
                                res,
                                id,
                                tracked_bytes,
                                reply,
                                &handles.textures,
                                tel,
                            );
                        }
                        ThreadCmd::UpdateTexture {
                            id,
                            desc,
                            bytes,
                            tracked_bytes,
                        } => {
                            if tracked_bytes > 0 {
                                tel.pending_resource_upload_bytes
                                    .fetch_sub(tracked_bytes, Ordering::Relaxed);
                            }
                            if !executor.update_texture_in_place(id, &desc, bytes.as_deref()) {
                                tel.gpu_memory_bytes
                                    .store(executor.gpu_memory_bytes(), Ordering::Relaxed);
                            }
                        }
                        ThreadCmd::DestroyTexture { id } => {
                            if core.destroy_texture_reserved(id).is_ok() {
                                executor.destroy_texture(id);
                                tel.gpu_memory_bytes
                                    .store(executor.gpu_memory_bytes(), Ordering::Relaxed);
                            }
                            ResourceHandlePools::release(&handles.textures, id);
                        }
                        ThreadCmd::CreateDynamicTexture {
                            width,
                            height,
                            format_code,
                            reply,
                        } => {
                            let res = core
                                .register_dynamic_texture(width, height, format_code)
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
                                .map(|id| {
                                    executor.create_dynamic_texture(id, width, height, format_code);
                                    id
                                });
                            let _ = reply.send(res);
                        }
                        ThreadCmd::UploadDynamicTexture {
                            id,
                            revision,
                            width,
                            height,
                            bytes,
                            reply,
                        } => {
                            let res = apply_dynamic_texture_upload(
                                core, executor, id, revision, width, height, &bytes,
                            );
                            let _ = reply.send(res);
                        }
                        ThreadCmd::UploadDynamicTextureAsync {
                            id,
                            revision,
                            width,
                            height,
                            bytes,
                        } => {
                            let byte_len = bytes.len() as u64;
                            let res = apply_dynamic_texture_upload(
                                core, executor, id, revision, width, height, &bytes,
                            );
                            tel.pending_dynamic_upload_bytes
                                .fetch_sub(byte_len, Ordering::Relaxed);
                            if let Err(err) = res {
                                if let Ok(mut slot) = tel.last_async_error.lock() {
                                    *slot = Some(err.to_string());
                                }
                            }
                        }
                        ThreadCmd::DestroyDynamicTexture { id, reply } => {
                            let res = core
                                .destroy_dynamic_texture(id)
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
                                .map(|_| executor.destroy_dynamic_texture(id));
                            let _ = reply.send(res);
                        }
                        #[cfg(feature = "vello-gpu")]
                        ThreadCmd::InitVelloGpuPool {
                            width,
                            height,
                            slots,
                            reply,
                        } => {
                            let pool = executor.init_vello_gpu_pool(width, height, slots);
                            let _ = reply.send(Ok(pool));
                        }
                        #[cfg(feature = "vello-gpu")]
                        ThreadCmd::QueueVelloGpuUi {
                            id,
                            revision,
                            width,
                            height,
                            scene,
                            resources,
                            ext_images,
                            canvas_textures,
                            backdrop_blur_rects,
                            recycle_tx,
                        } => {
                            match core.update_dynamic_texture(id, revision, width, height) {
                                Ok(reallocated) => {
                                    executor.queue_vello_gpu_ui(
                                        crate::executor::PendingVelloGpuUi {
                                            tex_id: id,
                                            width,
                                            height,
                                            reallocated,
                                            scene,
                                            resources,
                                            ext_images,
                                            canvas_textures,
                                            backdrop_blur_rects,
                                            recycle_tx,
                                        },
                                    );
                                }
                                Err(err) => {
                                    let _ = recycle_tx.send((scene, resources));
                                    if let Ok(mut slot) = tel.last_async_error.lock() {
                                        *slot = Some(format!("vello_gpu ui update failed: {err:?}"));
                                    }
                                }
                            }
                        }
                        #[cfg(feature = "vello-gpu")]
                        ThreadCmd::QueueVelloCompositorRaster { revision, pending } => {
                            let id = pending.tex_id;
                            match core.update_dynamic_texture(id, revision, 1, 1) {
                                Ok(_) => {
                                    executor.queue_vello_compositor_raster(*pending);
                                }
                                Err(err) => {
                                    let _ = pending
                                        .recycle_tx
                                        .send((pending.scene, pending.resources));
                                    if let Ok(mut slot) = tel.last_async_error.lock() {
                                        *slot = Some(format!(
                                            "vello_gpu compositor raster failed: {err:?}"
                                        ));
                                    }
                                }
                            }
                        }
                        #[cfg(feature = "vello-gpu")]
                        ThreadCmd::QueueVelloCompositorOnly { id, revision, plan } => {
                            let _ = core.update_dynamic_texture(id, revision, 1, 1);
                            executor.queue_vello_compositor_only_update(id, *plan);
                        }
                        ThreadCmd::CreateBuffer {
                            id,
                            desc,
                            initial_bytes,
                            tracked_bytes,
                            reply,
                        } => {
                            let res = core
                                .register_buffer_with_id(id, desc.size)
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
                                .map(|()| {
                                    executor.create_buffer(id, &desc, initial_bytes.as_deref());
                                });
                            finish_resource_create(
                                res,
                                id,
                                tracked_bytes,
                                reply,
                                &handles.buffers,
                                tel,
                            );
                        }
                        ThreadCmd::WriteBuffer { id, offset, bytes } => {
                            if let Err(err) = executor.write_buffer(id, offset, &bytes) {
                                if let Ok(mut slot) = tel.last_async_error.lock() {
                                    *slot = Some(err.to_string());
                                }
                            }
                        }
                        ThreadCmd::DestroyBuffer { id } => {
                            if core.destroy_buffer_reserved(id).is_ok() {
                                executor.destroy_buffer(id);
                                tel.gpu_memory_bytes
                                    .store(executor.gpu_memory_bytes(), Ordering::Relaxed);
                            }
                            ResourceHandlePools::release(&handles.buffers, id);
                        }
                        ThreadCmd::CreateSampler { desc, reply } => {
                            let res = core
                                .register_sampler(0)
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
                                .map(|id| {
                                    executor.create_sampler(id, &desc);
                                    id
                                });
                            let _ = reply.send(res);
                        }
                        ThreadCmd::DestroySampler { id, reply } => {
                            let res = core
                                .destroy_sampler(id)
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
                                .map(|_| executor.destroy_sampler(id));
                            let _ = reply.send(res);
                        }
                        ThreadCmd::InstallShaderProgram {
                            id,
                            desc,
                            module,
                            fragment_module,
                        } => {
                            let res = core
                                .register_shader_with_id(id, desc.layout_family_id)
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
                                .map(|()| {
                                    executor.install_compiled_shader_program(
                                        id,
                                        desc,
                                        module,
                                        fragment_module,
                                    );
                                });
                            if let Err(err) = res {
                                ResourceHandlePools::release(&handles.shaders, id);
                                if let Ok(mut slot) = tel.last_async_error.lock() {
                                    *slot = Some(err.to_string());
                                }
                            }
                        }
                        ThreadCmd::DestroyShaderProgram { id } => {
                            if core.destroy_shader_reserved(id).is_ok() {
                                executor.destroy_shader_program(id);
                            }
                            ResourceHandlePools::release(&handles.shaders, id);
                        }
                        ThreadCmd::CreateMaterial {
                            id,
                            desc,
                            initial_param_bytes,
                            tracked_bytes,
                            reply,
                        } => {
                            let dynamic_tex_refs = desc
                                .dynamic_texture_ids
                                .iter()
                                .map(|&dt_id| {
                                    let gen = core
                                        .scene
                                        .dynamic_textures
                                        .get(dt_id)
                                        .map(|m| m.view_generation)
                                        .unwrap_or(0);
                                    (dt_id, gen)
                                })
                                .collect();
                            let res = core
                                .register_material_with_id(
                                    id,
                                    MaterialMeta {
                                        shader_program_id: desc.shader_program_id,
                                        layout_family_id: desc.layout_family_id as u16,
                                        render_state_bits: desc.render_state_bits,
                                        variant_flags: desc.variant_flags as u16,
                                        queue: desc.queue,
                                        param_bytes: initial_param_bytes.clone(),
                                        param_dirty: false,
                                        dynamic_tex_refs,
                                        bind_group_generation: 1,
                                    },
                                )
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
                                .map(|()| {
                                    executor.create_material(id, &desc, &initial_param_bytes);
                                });
                            finish_resource_create(
                                res,
                                id,
                                tracked_bytes,
                                reply,
                                &handles.materials,
                                tel,
                            );
                        }
                        ThreadCmd::UpdateMaterialParams { id, param_bytes } => {
                            // Stage into retained scene state so repeated per-frame material
                            // updates coalesce into one mapped-ring staging copy at frame sync.
                            let res = core
                                .scene
                                .materials
                                .get_mut(id)
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
                                .map(|meta| {
                                    meta.param_bytes = param_bytes;
                                    meta.param_dirty = true;
                                });
                            if let Err(err) = res {
                                if let Ok(mut slot) = tel.last_async_error.lock() {
                                    *slot = Some(err.to_string());
                                }
                            }
                        }
                        ThreadCmd::DestroyMaterial { id } => {
                            if core.destroy_material_reserved(id).is_ok() {
                                executor.destroy_material(id);
                                tel.gpu_memory_bytes
                                    .store(executor.gpu_memory_bytes(), Ordering::Relaxed);
                            }
                            ResourceHandlePools::release(&handles.materials, id);
                        }
                        ThreadCmd::SetSkinJoints {
                            slot_offset,
                            joint_matrices,
                        } => {
                            // Stage into retained scene skin palette so all animated skeletons
                            // coalesce into one mapped-ring staging copy at frame sync instead of
                            // allocating a separate StagingBuffer per skinned mesh.
                            let joint_count = joint_matrices.len() / 16;
                            if joint_count > 0 {
                                let offset = slot_offset as usize;
                                let needed = offset.saturating_add(joint_count);
                                if core.scene.skin_joints.len() < needed {
                                    const IDENTITY: [f32; 16] = [
                                        1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0,
                                        0.0, 0.0, 0.0, 1.0,
                                    ];
                                    core.scene.skin_joints.resize(needed, IDENTITY);
                                }
                                for j in 0..joint_count {
                                    let src = &joint_matrices[j * 16..(j + 1) * 16];
                                    core.scene.skin_joints[offset + j].copy_from_slice(src);
                                }
                                core.scene
                                    .skin_dirty_ranges
                                    .push((slot_offset, joint_count as u32));
                            }
                        }
                        ThreadCmd::UploadVisibleSurfaceData {
                            visible_surface_rows,
                            prev_objects_bytes,
                            temporal_view_bytes,
                        } => {
                            executor.upload_visible_surface_data(
                                &visible_surface_rows,
                                &prev_objects_bytes,
                                &temporal_view_bytes,
                            );
                        }
                        ThreadCmd::SetSceneLightModifiers {
                            ies,
                            cookie,
                            sampler,
                            info,
                        } => {
                            executor.set_scene_light_modifiers(ies, cookie, sampler, info);
                        }
                        ThreadCmd::SetSceneLightFunctionAtlas { atlas, info } => {
                            executor.set_scene_light_function_atlas(atlas, info);
                        }
                        ThreadCmd::SetSceneCloudShadow { map } => {
                            executor.set_scene_cloud_shadow(map);
                        }
                        ThreadCmd::WriteTextureLayer {
                            id,
                            mip_level,
                            layer,
                            bytes,
                            reply,
                        } => {
                            let res = executor.write_texture_layer(id, mip_level, layer, &bytes);
                            let _ = reply.send(res);
                        }
                        ThreadCmd::SupportsOcclusionDraws { reply } => {
                            let _ = reply.send(Ok(executor.supports_occlusion_draws()));
                        }
                        ThreadCmd::SetSceneBoundsEnabled { enabled } => {
                            executor.set_scene_bounds_enabled(enabled);
                        }
                        ThreadCmd::SceneBoundsBytes { reply } => {
                            let _ = reply.send(Ok(executor.scene_bounds_bytes()));
                        }
                        ThreadCmd::SetSceneOcclusionDrawsEnabled { enabled } => {
                            executor.set_scene_occlusion_draws_enabled(enabled);
                        }
                        ThreadCmd::SceneOcclusionDrawsBytes { reply } => {
                            let _ = reply.send(Ok(executor.scene_occlusion_draws_bytes()));
                        }
                        ThreadCmd::SupportsScene4Bgl { reply } => {
                            let _ = reply.send(Ok(executor.supports_scene_4bgl()));
                        }
                        ThreadCmd::SupportsExtendedLighting { reply } => {
                            let _ = reply.send(Ok(executor.supports_extended_lighting()));
                        }
                        ThreadCmd::SupportsPrimitiveIndex { reply } => {
                            let _ = reply.send(Ok(executor.supports_primitive_index()));
                        }
                        ThreadCmd::DeviceLimits { reply } => {
                            let _ = reply.send(Ok(executor.device_limits_vec()));
                        }
                        ThreadCmd::CommitSceneDelta { bytes, reply } => {
                            let res = core
                                .commit_scene_delta(&bytes)
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")));
                            let _ = reply.send(res);
                        }
                        ThreadCmd::BeginFrame {
                            frame_id,
                            surface_width,
                            surface_height,
                            reply,
                        } => {
                            *frame_cull_layer_mask = None;
                            let res = core
                                .begin_frame(frame_id, surface_width, surface_height)
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")));
                            let _ = reply.send(res);
                        }
                        ThreadCmd::Cull { req, reply } => {
                            if frame_cull_layer_mask.is_none()
                                && (req.flags & CULL_FLAG_INCLUDE_SHADOW_ONLY) == 0
                            {
                                *frame_cull_layer_mask = Some(req.layer_mask);
                            }
                            let res = core
                                .cull(&CullParams {
                                    view_proj: req.view_proj,
                                    camera_pos: req.camera_pos,
                                    layer_mask: req.layer_mask,
                                    flags: req.flags,
                                    lod_bias: req.lod_bias,
                                })
                                .map_err(|e| NativeKernelError::CoreError(format!("{e:?}")))
                                .map(|s| NativeCullSummary {
                                    cull_id: s.cull_id,
                                    candidate_count: s.candidate_count,
                                    visible_opaque_count: s.visible_opaque_count,
                                    visible_masked_count: s.visible_masked_count,
                                    visible_transparent_count: s.visible_transparent_count,
                                    visible_shadow_caster_count: s.visible_shadow_caster_count,
                                    visible_bounds_min: s.visible_bounds_min,
                                    visible_bounds_max: s.visible_bounds_max,
                                    visible_lights: s.visible_lights.clone(),
                                });
                            let _ = reply.send(res);
                        }
                        ThreadCmd::SubmitFrame {
                            setup,
                            input_cmds,
                            uniform_bytes,
                            mut completion,
                        } => {
                            let frame_id = setup.as_ref().map_or_else(
                                || core.active_frame_id.unwrap_or(0),
                                |frame| frame.frame_id,
                            );
                            let t_plan = Instant::now();
                            let mut rejected_delta = false;
                            let plan_res = (|| {
                                if let Some(frame) = setup {
                                    if let Some(delta) = frame.delta_bytes.filter(|d| !d.is_empty()) {
                                        if let Err(err) = core.commit_scene_delta(&delta) {
                                            rejected_delta = true;
                                            return Err(err);
                                        }
                                    }
                                    core.begin_frame(frame.frame_id, frame.width, frame.height)?;
                                    *frame_cull_layer_mask = None;
                                    for req in frame.culls {
                                        if frame_cull_layer_mask.is_none()
                                            && (req.flags & CULL_FLAG_INCLUDE_SHADOW_ONLY) == 0
                                        {
                                            *frame_cull_layer_mask = Some(req.layer_mask);
                                        }
                                        core.cull(&CullParams {
                                            view_proj: req.view_proj,
                                            camera_pos: req.camera_pos,
                                            layer_mask: req.layer_mask,
                                            flags: req.flags,
                                            lod_bias: req.lod_bias,
                                        })?;
                                    }
                                }
                                core.submit_frame(&input_cmds)
                            })();
                            let plan_ns = t_plan.elapsed().as_nanos() as u64;
                            let res = match plan_res {
                                Err(e) if rejected_delta => Err(NativeKernelError::SceneDeltaRejected(e.code())),
                                Err(e) => Err(NativeKernelError::CoreError(format!("{e:?}"))),
                                Ok(stats) => {
                                    let t_exec = Instant::now();
                                    executor.begin_rhi_capture_frame_scope();
                                    executor.set_occlusion_plan(core.occlusion_slots, &core.occlusion_draws);
                                    let sync_stats = executor.sync_scene_gpu_buffers(
                                        &mut core.scene,
                                        &core.draw_instance_rows,
                                    );
                                    let accel = executor.prepare_scene_acceleration(
                                        &core.scene,
                                        &core.resolved_phys_cmds,
                                        frame_cull_layer_mask.unwrap_or(0xFFFF_FFFF),
                                    );
                                    let sync_gpu_ns = t_exec.elapsed().as_nanos() as u64;
                                    let receipt = |executed_passes, exec_ns: u64| NativeFrameReceipt {
                                        frame_id,
                                        scene_revision: core.scene.revision,
                                        submitted_pass_count: stats.submitted_pass_count,
                                        merged_pass_count: stats.merged_pass_count,
                                        submitted_draw_count: stats.submitted_draw_count,
                                        submitted_scene_draw_count: stats
                                            .submitted_scene_draw_count,
                                        submitted_triangle_count: stats
                                            .submitted_triangle_count,
                                        submitted_indirect_count: stats
                                            .submitted_indirect_count,
                                        pending_pipeline_count: stats
                                            .pending_pipeline_count,
                                        first_missing_object_id: stats
                                            .first_missing_object_id,
                                        first_missing_submesh: stats.first_missing_submesh,
                                        pool_texture_count: stats.pool_texture_count,
                                        pool_allocations: stats.pool_allocations,
                                        pool_reuses: stats.pool_reuses,
                                        executed_passes,
                                        plan_us: plan_ns as f64 / 1_000.0,
                                        encode_submit_us: exec_ns as f64 / 1_000.0,
                                        resolved_physical_commands: core
                                            .resolved_phys_cmds
                                            .clone(),
                                        submitted_bitmap: core.submitted_bitmap.clone(),
                                    };
                                    let display = matches!(completion, FrameCompletion::Display(_));
                                    let mut on_submitted = |passes| {
                                        let elapsed = t_exec.elapsed().as_nanos() as u64;
                                        completion.reply_once(|| Ok(receipt(passes, elapsed)));
                                    };
                                    let exec_res = accel.and_then(|()| executor.execute_scoped_stream(
                                        &core.resolved_phys_cmds,
                                        &uniform_bytes,
                                        None,
                                        None,
                                        display.then_some(&mut on_submitted),
                                    ));
                                    executor.end_rhi_capture_frame_scope();
                                    let exec_ns = t_exec.elapsed().as_nanos() as u64;
                                    match exec_res {
                                        Err(e) => Err(e),
                                        Ok(executed_passes) => {
                                            let br = executor.last_exec_breakdown();
                                            let rc = executor.gpu_resource_counts();
                                            tel.completed_frames.fetch_add(1, Ordering::Relaxed);
                                            tel.last_completed_frame_id
                                                .store(frame_id, Ordering::Relaxed);
                                            tel.total_plan_ns.fetch_add(plan_ns, Ordering::Relaxed);
                                            tel.total_encode_submit_ns
                                                .fetch_add(exec_ns, Ordering::Relaxed);
                                            tel.last_plan_ns.store(plan_ns, Ordering::Relaxed);
                                            tel.last_encode_submit_ns
                                                .store(exec_ns, Ordering::Relaxed);
                                            tel.total_sync_gpu_ns
                                                .fetch_add(sync_gpu_ns, Ordering::Relaxed);
                                            tel.total_encode_ns
                                                .fetch_add(br.encode_ns, Ordering::Relaxed);
                                            tel.total_vello_ui_ns
                                                .fetch_add(br.vello_ui_ns, Ordering::Relaxed);
                                            tel.total_acquire_ns
                                                .fetch_add(br.acquire_ns, Ordering::Relaxed);
                                            tel.total_hal_encode_ns
                                                .fetch_add(br.hal_encode_ns, Ordering::Relaxed);
                                            tel.total_submit_ns
                                                .fetch_add(br.submit_ns, Ordering::Relaxed);
                                            tel.total_present_ns
                                                .fetch_add(br.present_ns, Ordering::Relaxed);
                                            tel.total_gpu_wait_ns
                                                .fetch_add(br.gpu_wait_ns, Ordering::Relaxed);
                                            tel.last_sync_gpu_ns
                                                .store(sync_gpu_ns, Ordering::Relaxed);
                                            tel.last_encode_ns
                                                .store(br.encode_ns, Ordering::Relaxed);
                                            tel.last_vello_ui_ns
                                                .store(br.vello_ui_ns, Ordering::Relaxed);
                                            tel.last_acquire_ns
                                                .store(br.acquire_ns, Ordering::Relaxed);
                                            tel.last_hal_encode_ns
                                                .store(br.hal_encode_ns, Ordering::Relaxed);
                                            tel.last_submit_ns
                                                .store(br.submit_ns, Ordering::Relaxed);
                                            tel.last_present_ns
                                                .store(br.present_ns, Ordering::Relaxed);
                                            tel.last_gpu_wait_ns
                                                .store(br.gpu_wait_ns, Ordering::Relaxed);
                                            tel.gpu_in_flight_count.store(
                                                br.gpu_in_flight_count as u64,
                                                Ordering::Relaxed,
                                            );
                                            tel.last_pass_count
                                                .store(br.pass_count as u64, Ordering::Relaxed);
                                            tel.last_draw_count
                                                .store(br.draw_count as u64, Ordering::Relaxed);
                                            tel.last_scene_draw_count.store(
                                                stats.submitted_scene_draw_count as u64,
                                                Ordering::Relaxed,
                                            );
                                            tel.last_triangle_count.store(
                                                stats.submitted_triangle_count,
                                                Ordering::Relaxed,
                                            );
                                            tel.vello_ui_raster_count
                                                .store(rc.vello_ui_raster_count, Ordering::Relaxed);
                                            tel.gpu_mesh_count
                                                .store(rc.meshes as u64, Ordering::Relaxed);
                                            tel.gpu_texture_count
                                                .store(rc.textures as u64, Ordering::Relaxed);
                                            tel.gpu_material_count
                                                .store(rc.materials as u64, Ordering::Relaxed);
                                            tel.gpu_pool_texture_count
                                                .store(rc.pool_textures as u64, Ordering::Relaxed);
                                            tel.frame_bg_cache_len.store(
                                                rc.frame_bg_cache_len as u64,
                                                Ordering::Relaxed,
                                            );
                                            tel.dirty_rows_uploaded.fetch_add(
                                                sync_stats.dirty_rows_uploaded,
                                                Ordering::Relaxed,
                                            );
                                            tel.dirty_range_writes.fetch_add(
                                                sync_stats.dirty_range_writes,
                                                Ordering::Relaxed,
                                            );
                                            tel.material_uploads.fetch_add(
                                                sync_stats.material_uploads,
                                                Ordering::Relaxed,
                                            );
                                            tel.surface_presents.store(
                                                executor.surface_presents(),
                                                Ordering::Relaxed,
                                            );
                                            tel.gpu_memory_bytes.store(
                                                executor.gpu_memory_bytes(),
                                                Ordering::Relaxed,
                                            );
                                            tel.pool_memory_bytes.store(
                                                executor.pool_memory_bytes(),
                                                Ordering::Relaxed,
                                            );
                                            let accel_stats = executor.scene_accel_stats();
                                            tel.rt_blas_count.store(
                                                accel_stats.blas_count as u64,
                                                Ordering::Relaxed,
                                            );
                                            pass_timing_tracker.on_frame_executed(
                                                executor,
                                                frame_id,
                                                tel.device_generation.load(Ordering::Relaxed),
                                                &tel.backend_name,
                                            );
                                            tel.rt_compacted_blas_count.store(
                                                accel_stats.compacted_blas_count as u64,
                                                Ordering::Relaxed,
                                            );
                                            tel.rt_tlas_instance_count.store(
                                                accel_stats.tlas_instance_count as u64,
                                                Ordering::Relaxed,
                                            );
                                            tel.rt_far_field_instance_count.store(
                                                accel_stats.far_field_instance_count as u64,
                                                Ordering::Relaxed,
                                            );
                                            tel.rt_triangle_count.store(
                                                accel_stats.triangle_count as u64,
                                                Ordering::Relaxed,
                                            );
                                            if let Ok(mut sc) = tel.surface_cache_stats.lock() {
                                                *sc = executor.surface_cache_stats();
                                            }
                                            if let Ok(mut sk) = tel.skinned_rt_stats.lock() {
                                                *sk = executor.scene_accel_skinned_stats();
                                            }
                                            harvest_buffer_readbacks(executor, tel);
                                            completion.reply_once(|| Ok(receipt(executed_passes, exec_ns)));
                                            Ok(())
                                        }
                                    }
                                }
                            };
                            if matches!(completion, FrameCompletion::Pipelined) {
                                if let Err(err) = res {
                                    if let Ok(mut slot) = tel.last_async_error.lock() {
                                        *slot = Some(err.to_string());
                                    }
                                }
                                let (lock, cvar) = &**gate;
                                if let Ok(mut in_flight) = lock.lock() {
                                    *in_flight = in_flight.saturating_sub(1);
                                    cvar.notify_all();
                                }
                            } else if let Err(err) = res {
                                completion.reply_once(|| Err(err));
                            }
                        }
                        ThreadCmd::ReadbackPoolTexture { slot_id, reply } => {
                            let _ = reply.send(executor.readback_pool_texture(slot_id));
                        }
                        ThreadCmd::ReadbackBuffer {
                            buf_id,
                            offset,
                            size,
                            reply,
                        } => {
                            let _ = reply.send(executor.readback_buffer(buf_id, offset, size));
                        }
                        ThreadCmd::BeginReadBufferAsync {
                            ticket_id,
                            buf_id,
                            size,
                        } => {
                            harvest_buffer_readbacks(executor, tel);
                            if let Err(err) =
                                executor.begin_read_buffer_with_ticket(ticket_id, buf_id, u64::from(size))
                            {
                                if let Ok(mut map) = tel.completed_buffer_readbacks.lock() {
                                    if map.len() >= 64 {
                                        map.clear();
                                    }
                                    map.insert(ticket_id, Err(err.to_string()));
                                }
                            }
                        }
                        ThreadCmd::PollReadBuffer { ticket_id, reply } => {
                            harvest_buffer_readbacks(executor, tel);
                            let cached = tel
                                .completed_buffer_readbacks
                                .lock()
                                .ok()
                                .and_then(|mut map| map.remove(&ticket_id));
                            let res = match cached {
                                Some(Ok(bytes)) => Ok(Some(bytes)),
                                Some(Err(msg)) => Err(NativeKernelError::ReadbackFailed(msg)),
                                None => executor.poll_read_buffer(ticket_id),
                            };
                            let _ = reply.send(res);
                        }
                        ThreadCmd::ReadbackTicket { ticket_id, reply } => {
                            let _ = reply.send(executor.readback_ticket(ticket_id));
                        }
                        ThreadCmd::Flush { reply } => {
                            let _ = executor
                                .prewarm_uncompiled_scene_psos(&core.scene, &mut core.pso_table);
                            let _ = executor.device.poll(wgpu::PollType::wait_indefinitely());
                            harvest_buffer_readbacks(executor, tel);
                            tel.gpu_memory_bytes
                                .store(executor.gpu_memory_bytes(), Ordering::Relaxed);
                            tel.pool_memory_bytes
                                .store(executor.pool_memory_bytes(), Ordering::Relaxed);
                            let err = tel
                                .last_async_error
                                .lock()
                                .ok()
                                .and_then(|mut g| g.take());
                            let res = match err {
                                Some(msg) => Err(NativeKernelError::CoreError(msg)),
                                None => Ok(()),
                            };
                            let _ = reply.send(res);
                        }
                        ThreadCmd::ResizeSurface {
                            width,
                            height,
                            reply,
                        } => {
                            let _ = reply.send(executor.resize_surface(width, height));
                        }
                        ThreadCmd::DetachSurface { reply } => {
                            let _ = executor.device.poll(wgpu::PollType::wait_indefinitely());
                            executor.detach_surface();
                            let _ = reply.send(Ok(()));
                        }
                        ThreadCmd::AttachSurface {
                            surface,
                            width,
                            height,
                            reply,
                        } => {
                            let res = executor.attach_surface(surface, width, height);
                            let _ = reply.send(res);
                        }
                        ThreadCmd::TrimPoolTextures { reply } => {
                            let freed = executor.trim_pool_textures();
                            tel.gpu_memory_bytes
                                .store(executor.gpu_memory_bytes(), Ordering::Relaxed);
                            tel.pool_memory_bytes
                                .store(executor.pool_memory_bytes(), Ordering::Relaxed);
                            let _ = reply.send(Ok(freed));
                        }
                        ThreadCmd::RecoverDevice { .. } => unreachable!("recovery is handled by the device owner"),
                        ThreadCmd::SetRtCullConfig { config } => {
                            executor.set_rt_cull_config(config);
                        }
                        ThreadCmd::ArmRhiCapture {
                            options_json,
                            reply,
                        } => {
                            let _ = reply.send(executor.arm_rhi_capture(&options_json));
                        }
                        ThreadCmd::SetPassLabels { labels } => {
                            executor.set_pass_labels(labels.clone());
                            pass_timing_tracker.set_labels(labels);
                        }
                        ThreadCmd::EnablePassTiming {
                            max_passes,
                            max_frames,
                            reply,
                        } => {
                            let enabled =
                                pass_timing_tracker.enable(executor, max_passes, max_frames);
                            let _ = reply.send(Ok(enabled));
                        }
                        ThreadCmd::TakePassTimingJson { reply } => {
                            let json = pass_timing_tracker.take_latest_json(
                                executor,
                                tel.device_generation.load(Ordering::Relaxed),
                                &tel.backend_name,
                            );
                            let _ = reply.send(Ok(json));
                        }
                    }
                    false
                    });
                    if should_break {
                        break;
                    }
                }
                for context in std::iter::once(&primary).chain(offscreen.values()) {
                    let (lock, cvar) = &*context.gate;
                    if let Ok(mut in_flight) = lock.lock() {
                        *in_flight = 0;
                        cvar.notify_all();
                    }
                }
            })
            .expect("spawn forgeax-render-kernel-thread");

        Self {
            tx: Arc::new(tx),
            context: 0,
            next_context: AtomicU64::new(1),
            pending_frame: Mutex::new(None),
            max_in_flight: capacity,
            in_flight_gate,
            telemetry,
            handles,
            shader_compiler,
            #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
            rhi_tape_recorder,
            join: Some(join),
        }
    }

    pub fn create_offscreen(&self) -> Result<Self, NativeKernelError> {
        if self.context != 0 {
            return Err(NativeKernelError::CoreError("offscreen targets require the device owner".into()));
        }
        let id = self.next_context.fetch_add(1, Ordering::Relaxed);
        let telemetry = SharedTelemetry::new(
            self.telemetry.device_generation.load(Ordering::Relaxed),
            0,
            None,
            self.telemetry.adapter_name.clone(),
            self.telemetry.backend_name.clone(),
            self.telemetry.adapter_driver.clone(),
            self.telemetry.adapter_driver_info.clone(),
            (self.telemetry.texture_compression_bc, self.telemetry.texture_compression_etc2, self.telemetry.texture_compression_astc),
            self.telemetry.timestamp_query.then_some(self.telemetry.timestamp_period_ns),
            self.telemetry.max_texture_array_layers,
            self.telemetry.shader_f16,
            self.telemetry.ray_query_caps,
            self.telemetry.texture_atomic64.load(Ordering::Relaxed),
            self.telemetry.float16_storage_load_mask.load(Ordering::Relaxed),
        );
        let gate = Arc::new((Mutex::new(0), Condvar::new()));
        let handles = ResourceHandlePools::new();
        let (reply, ready) = mpsc::channel();
        self.tx.send(WorkerMessage::CreateOffscreen {
            id,
            telemetry: Arc::clone(&telemetry),
            gate: Arc::clone(&gate),
            handles: Arc::clone(&handles),
            reply,
        }).map_err(|_| NativeKernelError::ChannelClosed)?;
        ready.recv().map_err(|_| NativeKernelError::ChannelClosed)?;
        Ok(Self {
            tx: self.tx.clone(),
            context: id,
            next_context: AtomicU64::new(1),
            pending_frame: Mutex::new(None),
            max_in_flight: self.max_in_flight,
            in_flight_gate: gate,
            telemetry,
            handles,
            shader_compiler: Arc::clone(&self.shader_compiler),
            #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
            rhi_tape_recorder: self.rhi_tape_recorder.clone(),
            join: None,
        })
    }

    pub fn import_offscreen_texture(&self, source: &Self, texture: u32) -> Result<u32, NativeKernelError> {
        if self.context != 0 || source.context == 0 || !self.tx_same_worker(source) {
            return Err(NativeKernelError::CoreError("expected an offscreen target on this device".into()));
        }
        let (reply, imported) = mpsc::channel();
        self.tx.send(WorkerMessage::ImportOffscreenTexture { source: source.context, texture, reply })
            .map_err(|_| NativeKernelError::ChannelClosed)?;
        imported.recv().map_err(|_| NativeKernelError::ChannelClosed)?
    }

    fn tx_same_worker(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.tx, &other.tx)
    }

    fn send(&self, command: ThreadCmd) -> Result<(), mpsc::SendError<WorkerMessage>> {
        self.tx.send(WorkerMessage::Render(self.context, command))
    }

    fn call<T>(
        &self,
        make: impl FnOnce(mpsc::Sender<Result<T, NativeKernelError>>) -> ThreadCmd,
    ) -> Result<T, NativeKernelError> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.send(make(reply_tx))
            .map_err(|_| NativeKernelError::ChannelClosed)?;
        reply_rx
            .recv()
            .map_err(|_| NativeKernelError::ChannelClosed)?
    }

    fn enqueue_resource_create(
        &self,
        pool: &Mutex<HandlePool>,
        byte_len: u64,
        make_cmd: impl FnOnce(
            u32,
            u64,
            Option<mpsc::Sender<Result<(), NativeKernelError>>>,
        ) -> ThreadCmd,
    ) -> Result<u32, NativeKernelError> {
        let id = ResourceHandlePools::alloc(pool)?;
        let pending = self
            .telemetry
            .pending_resource_upload_bytes
            .load(Ordering::Relaxed);
        if pending.saturating_add(byte_len) > MAX_PENDING_RESOURCE_UPLOAD_BYTES {
            let (reply_tx, reply_rx) = mpsc::channel();
            if self.send(make_cmd(id, 0, Some(reply_tx))).is_err() {
                ResourceHandlePools::release(pool, id);
                return Err(NativeKernelError::ChannelClosed);
            }
            match reply_rx.recv() {
                Ok(Ok(())) => return Ok(id),
                Ok(Err(err)) => return Err(err),
                Err(_) => {
                    ResourceHandlePools::release(pool, id);
                    return Err(NativeKernelError::ChannelClosed);
                }
            }
        }
        if byte_len > 0 {
            self.telemetry
                .pending_resource_upload_bytes
                .fetch_add(byte_len, Ordering::Relaxed);
        }
        if self.send(make_cmd(id, byte_len, None)).is_err() {
            if byte_len > 0 {
                self.telemetry
                    .pending_resource_upload_bytes
                    .fetch_sub(byte_len, Ordering::Relaxed);
            }
            ResourceHandlePools::release(pool, id);
            return Err(NativeKernelError::ChannelClosed);
        }
        Ok(id)
    }

    pub fn create_mesh(
        &self,
        desc: NativeMeshDesc,
        vertex_bytes: Vec<u8>,
        index_bytes: Option<Vec<u8>>,
    ) -> Result<u32, NativeKernelError> {
        let byte_len =
            (vertex_bytes.len() + index_bytes.as_ref().map_or(0, Vec::len)) as u64;
        self.enqueue_resource_create(
            &self.handles.meshes,
            byte_len,
            |id, tracked_bytes, reply| ThreadCmd::CreateMesh {
                id,
                desc,
                vertex_bytes,
                index_bytes,
                tracked_bytes,
                reply,
            },
        )
    }

    pub fn set_mesh_external_vertex_buffer(
        &self,
        id: u32,
        buffer_id: Option<u32>,
    ) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::SetMeshExternalVertexBuffer { id, buffer_id })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn update_mesh_vertices(&self, id: u32, bytes: Vec<u8>) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::UpdateMeshVertices { id, bytes })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn update_mesh_indices(
        &self,
        id: u32,
        bytes: Vec<u8>,
        byte_offset: u64,
    ) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::UpdateMeshIndices {
                id,
                bytes,
                byte_offset,
            })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn update_mesh_submeshes(
        &self,
        id: u32,
        submeshes: Vec<NativeSubmeshDesc>,
    ) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::UpdateMeshSubmeshes { id, submeshes })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn destroy_mesh(&self, id: u32) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::DestroyMesh { id })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn create_texture(
        &self,
        desc: NativeTextureDesc,
        initial_bytes: Option<Vec<u8>>,
    ) -> Result<u32, NativeKernelError> {
        if desc.format_code == crate::types::TEXTURE_FORMAT_R64_UINT {
            if !self.telemetry.texture_atomic64.load(Ordering::Relaxed) {
                return Err(NativeKernelError::CoreError(
                    "device does not support atomic r64uint textures".into(),
                ));
            }
            let attachment = wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::TRANSIENT_ATTACHMENT;
            if desc.sample_count > 1
                || desc.mip_level_count > 1
                || !matches!(desc.dimension.as_deref(), None | Some("2d"))
                || desc.array_layer_count > 1
                || desc.usage & attachment.bits() != 0
            {
                return Err(NativeKernelError::CoreError(
                    "atomic r64uint requires a single-sample, single-mip 2D storage texture".into(),
                ));
            }
        }
        let byte_len = initial_bytes.as_ref().map_or(0, Vec::len) as u64;
        if let Some(existing_id) = desc.update_texture_id.filter(|&id| id != 0) {
            if byte_len > 0 {
                self.telemetry
                    .pending_resource_upload_bytes
                    .fetch_add(byte_len, Ordering::Relaxed);
            }
            if self
                .send(ThreadCmd::UpdateTexture {
                    id: existing_id,
                    desc,
                    bytes: initial_bytes,
                    tracked_bytes: byte_len,
                })
                .is_err()
            {
                if byte_len > 0 {
                    self.telemetry
                        .pending_resource_upload_bytes
                        .fetch_sub(byte_len, Ordering::Relaxed);
                }
                return Err(NativeKernelError::ChannelClosed);
            }
            return Ok(existing_id);
        }
        self.enqueue_resource_create(
            &self.handles.textures,
            byte_len,
            |id, tracked_bytes, reply| ThreadCmd::CreateTexture {
                id,
                desc,
                initial_bytes,
                tracked_bytes,
                reply,
            },
        )
    }

    pub fn destroy_texture(&self, id: u32) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::DestroyTexture { id })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn create_dynamic_texture(
        &self,
        width: u32,
        height: u32,
        format_code: u8,
    ) -> Result<u32, NativeKernelError> {
        self.call(|reply| ThreadCmd::CreateDynamicTexture {
            width,
            height,
            format_code,
            reply,
        })
    }

    pub fn upload_dynamic_texture(
        &self,
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
        bytes: Vec<u8>,
    ) -> Result<bool, NativeKernelError> {
        self.call(|reply| ThreadCmd::UploadDynamicTexture {
            id,
            revision,
            width,
            height,
            bytes,
            reply,
        })
    }

    /// Enqueues a dynamic texture upload in strict FIFO order without blocking on prior
    /// pipelined frame execution. Applies synchronous backpressure if unread pending bytes
    /// would exceed `MAX_PENDING_DYNAMIC_UPLOAD_BYTES` so rapid uploads remain memory-bounded.
    pub fn upload_dynamic_texture_async(
        &self,
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
        bytes: Vec<u8>,
    ) -> Result<(), NativeKernelError> {
        let byte_len = bytes.len() as u64;
        let pending = self
            .telemetry
            .pending_dynamic_upload_bytes
            .load(Ordering::Relaxed);
        if pending.saturating_add(byte_len) > MAX_PENDING_DYNAMIC_UPLOAD_BYTES {
            self.upload_dynamic_texture(id, revision, width, height, bytes)?;
            return Ok(());
        }
        self.telemetry
            .pending_dynamic_upload_bytes
            .fetch_add(byte_len, Ordering::Relaxed);
        if self
            .send(ThreadCmd::UploadDynamicTextureAsync {
                id,
                revision,
                width,
                height,
                bytes,
            })
            .is_err()
        {
            self.telemetry
                .pending_dynamic_upload_bytes
                .fetch_sub(byte_len, Ordering::Relaxed);
            return Err(NativeKernelError::ChannelClosed);
        }
        Ok(())
    }

    pub fn destroy_dynamic_texture(&self, id: u32) -> Result<(), NativeKernelError> {
        self.call(|reply| ThreadCmd::DestroyDynamicTexture { id, reply })
    }

    #[cfg(feature = "vello-gpu")]
    pub fn init_vello_gpu_pool(
        &self,
        width: u32,
        height: u32,
        slots: usize,
    ) -> Result<Vec<(vello_gpu::Scene, vello_gpu::Resources)>, NativeKernelError> {
        self.call(|reply| ThreadCmd::InitVelloGpuPool {
            width,
            height,
            slots,
            reply,
        })
    }

    #[cfg(feature = "vello-gpu")]
    #[allow(clippy::too_many_arguments)]
    pub fn queue_vello_gpu_ui(
        &self,
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
        scene: vello_gpu::Scene,
        resources: vello_gpu::Resources,
        ext_images: Vec<(u32, u64, u32, u32, Vec<u8>)>,
        canvas_textures: Vec<u32>,
        backdrop_blur_rects: Vec<crate::ui_backdrop_blur::UiBackdropBlurRect>,
        recycle_tx: mpsc::Sender<(vello_gpu::Scene, vello_gpu::Resources)>,
    ) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::QueueVelloGpuUi {
                id,
                revision,
                width,
                height,
                scene,
                resources,
                ext_images,
                canvas_textures,
                backdrop_blur_rects,
                recycle_tx,
            })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    #[cfg(feature = "vello-gpu")]
    pub fn queue_vello_compositor_raster(
        &self,
        revision: u32,
        pending: crate::ui_compositor::PendingUiCompositorRaster,
    ) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::QueueVelloCompositorRaster {
            revision,
            pending: Box::new(pending),
        })
        .map_err(|_| NativeKernelError::ChannelClosed)
    }

    #[cfg(feature = "vello-gpu")]
    pub fn queue_vello_compositor_only(
        &self,
        id: u32,
        revision: u32,
        plan: crate::ui_compositor::UiCompositorPlan,
    ) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::QueueVelloCompositorOnly {
            id,
            revision,
            plan: Box::new(plan),
        })
        .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn create_buffer(
        &self,
        desc: NativeBufferDesc,
        initial_bytes: Option<Vec<u8>>,
    ) -> Result<u32, NativeKernelError> {
        let byte_len = initial_bytes.as_ref().map_or(0, Vec::len) as u64;
        self.enqueue_resource_create(
            &self.handles.buffers,
            byte_len,
            |id, tracked_bytes, reply| ThreadCmd::CreateBuffer {
                id,
                desc,
                initial_bytes,
                tracked_bytes,
                reply,
            },
        )
    }

    pub fn write_buffer(&self, id: u32, offset: u64, bytes: Vec<u8>) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::WriteBuffer { id, offset, bytes })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn destroy_buffer(&self, id: u32) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::DestroyBuffer { id })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn create_sampler(&self, desc: NativeSamplerDesc) -> Result<u32, NativeKernelError> {
        self.call(|reply| ThreadCmd::CreateSampler { desc, reply })
    }

    pub fn destroy_sampler(&self, id: u32) -> Result<(), NativeKernelError> {
        self.call(|reply| ThreadCmd::DestroySampler { id, reply })
    }

    pub fn register_shader_program(
        &self,
        desc: NativeShaderProgramDesc,
    ) -> Result<u32, NativeKernelError> {
        if let Some(groups) = &desc.bind_group_layouts {
            for storage in groups.iter().flatten().filter_map(|e| e.storage_texture.as_ref()) {
                let atomic = storage.access.as_deref() == Some("atomic");
                if !atomic && storage.format != "r64uint" {
                    continue;
                }
                if !atomic
                    || storage.format != "r64uint"
                    || !matches!(storage.view_dimension.as_deref(), None | Some("2d"))
                    || !self.telemetry.texture_atomic64.load(Ordering::Relaxed)
                {
                    return Err(NativeKernelError::CoreError(
                        "expected a supported atomic 2D r64uint storage binding".into(),
                    ));
                }
            }
        }
        let id = ResourceHandlePools::alloc(&self.handles.shaders)?;
        let raw_label = desc
            .label
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("kernel.shader.{id}"));
        WgpuKernelExecutor::harvest_wgsl_if_enabled(&raw_label, &desc);
        let module_label = crate::shader_label::sanitize_shader_module_label(&raw_label);
        let (module, fragment_module) = match self.shader_compiler.compile_shader_modules(
            &raw_label,
            module_label.as_ref(),
            &desc,
            true,
        ) {
            Ok(compiled) => compiled,
            Err(err) => {
                ResourceHandlePools::release(&self.handles.shaders, id);
                return Err(err);
            }
        };
        if self
            .send(ThreadCmd::InstallShaderProgram {
                id,
                desc,
                module,
                fragment_module,
            })
            .is_err()
        {
            ResourceHandlePools::release(&self.handles.shaders, id);
            return Err(NativeKernelError::ChannelClosed);
        }
        Ok(id)
    }

    pub fn destroy_shader_program(&self, id: u32) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::DestroyShaderProgram { id })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn create_material(
        &self,
        desc: NativeMaterialDesc,
        initial_param_bytes: Vec<u8>,
    ) -> Result<u32, NativeKernelError> {
        let byte_len = initial_param_bytes.len() as u64;
        self.enqueue_resource_create(
            &self.handles.materials,
            byte_len,
            |id, tracked_bytes, reply| ThreadCmd::CreateMaterial {
                id,
                desc,
                initial_param_bytes,
                tracked_bytes,
                reply,
            },
        )
    }

    pub fn update_material_params(
        &self,
        id: u32,
        param_bytes: Vec<u8>,
    ) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::UpdateMaterialParams { id, param_bytes })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn destroy_material(&self, id: u32) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::DestroyMaterial { id })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn set_skin_joints(
        &self,
        slot_offset: u32,
        joint_matrices: Vec<f32>,
    ) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::SetSkinJoints {
                slot_offset,
                joint_matrices,
            })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn upload_visible_surface_data(
        &self,
        visible_surface_rows: Vec<u32>,
        prev_objects_bytes: Vec<u8>,
        temporal_view_bytes: Vec<u8>,
    ) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::UploadVisibleSurfaceData {
            visible_surface_rows,
            prev_objects_bytes,
            temporal_view_bytes,
        })
        .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn set_scene_light_modifiers(
        &self,
        ies: Option<u32>,
        cookie: Option<u32>,
        sampler: Option<u32>,
        info: Option<u32>,
    ) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::SetSceneLightModifiers {
            ies,
            cookie,
            sampler,
            info,
        })
        .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn set_scene_light_function_atlas(
        &self,
        atlas: Option<u32>,
        info: Option<u32>,
    ) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::SetSceneLightFunctionAtlas { atlas, info })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn set_scene_cloud_shadow(&self, map: Option<u32>) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::SetSceneCloudShadow { map })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn write_texture_layer(
        &self,
        id: u32,
        mip_level: u32,
        layer: u32,
        bytes: Vec<u8>,
    ) -> Result<(), NativeKernelError> {
        self.call(|reply| ThreadCmd::WriteTextureLayer {
            id,
            mip_level,
            layer,
            bytes,
            reply,
        })
    }

    pub fn supports_occlusion_draws(&self) -> Result<bool, NativeKernelError> {
        self.call(|reply| ThreadCmd::SupportsOcclusionDraws { reply })
    }

    pub fn set_scene_bounds_enabled(&self, enabled: bool) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::SetSceneBoundsEnabled { enabled })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn scene_bounds_bytes(&self) -> Result<u64, NativeKernelError> {
        self.call(|reply| ThreadCmd::SceneBoundsBytes { reply })
    }

    pub fn set_scene_occlusion_draws_enabled(&self, enabled: bool) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::SetSceneOcclusionDrawsEnabled { enabled })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn scene_occlusion_draws_bytes(&self) -> Result<u64, NativeKernelError> {
        self.call(|reply| ThreadCmd::SceneOcclusionDrawsBytes { reply })
    }

    pub fn supports_scene_4bgl(&self) -> Result<bool, NativeKernelError> {
        self.call(|reply| ThreadCmd::SupportsScene4Bgl { reply })
    }

    pub fn supports_extended_lighting(&self) -> Result<bool, NativeKernelError> {
        self.call(|reply| ThreadCmd::SupportsExtendedLighting { reply })
    }

    pub fn supports_primitive_index(&self) -> Result<bool, NativeKernelError> {
        self.call(|reply| ThreadCmd::SupportsPrimitiveIndex { reply })
    }

    pub fn device_limits(&self) -> Result<Vec<u32>, NativeKernelError> {
        self.call(|reply| ThreadCmd::DeviceLimits { reply })
    }

    pub fn commit_scene_delta(&self, bytes: Vec<u8>) -> Result<u32, NativeKernelError> {
        self.call(|reply| ThreadCmd::CommitSceneDelta { bytes, reply })
    }

    pub fn begin_frame(
        &self,
        frame_id: u64,
        surface_width: u32,
        surface_height: u32,
    ) -> Result<(), NativeKernelError> {
        self.call(|reply| ThreadCmd::BeginFrame {
            frame_id,
            surface_width,
            surface_height,
            reply,
        })
    }

    pub fn cull(&self, req: NativeCullRequest) -> Result<NativeCullSummary, NativeKernelError> {
        self.call(|reply| ThreadCmd::Cull { req, reply })
    }

    fn send_frame(
        &self,
        setup: Option<FrameSetup>,
        input_cmds: Vec<u32>,
        uniform_bytes: Vec<u8>,
    ) -> Result<FrameReply, NativeKernelError> {
        let (reply, receiver) = mpsc::channel();
        self.telemetry
            .submitted_frames
            .fetch_add(1, Ordering::Relaxed);
        if self
            .send(ThreadCmd::SubmitFrame {
                completion: match setup {
                    Some(_) => FrameCompletion::Display(reply),
                    None => FrameCompletion::Synchronous(reply),
                },
                setup,
                input_cmds,
                uniform_bytes,
            })
            .is_err()
        {
            self.telemetry
                .submitted_frames
                .fetch_sub(1, Ordering::Relaxed);
            return Err(NativeKernelError::ChannelClosed);
        }
        Ok(receiver)
    }

    pub fn submit_frame_sync(
        &self,
        input_cmds: Vec<u32>,
        uniform_bytes: Vec<u8>,
    ) -> Result<NativeFrameReceipt, NativeKernelError> {
        self.send_frame(None, input_cmds, uniform_bytes)?
            .recv()
            .map_err(|_| NativeKernelError::ChannelClosed)?
    }

    /// Run the normal planned frame on the same FIFO, retaining its exact reply.
    /// A second queued submission cannot replace the previous receipt.
    pub fn enqueue_frame(
        &self,
        frame_id: u64,
        width: u32,
        height: u32,
        delta_bytes: Option<Vec<u8>>,
        culls: Vec<NativeCullRequest>,
        input_cmds: Vec<u32>,
        uniform_bytes: Vec<u8>,
    ) -> Result<(), NativeKernelError> {
        let mut pending = self.pending_frame.lock().unwrap_or_else(|e| e.into_inner());
        if pending.is_some() {
            return Err(NativeKernelError::CoreError(
                "frame receipt still pending".into(),
            ));
        }
        let setup = FrameSetup {
            frame_id,
            width,
            height,
            culls,
            delta_bytes,
        };
        *pending = Some(self.send_frame(Some(setup), input_cmds, uniform_bytes)?);
        Ok(())
    }

    /// Joins command submission, never a GPU fence. Presentation can still be in
    /// progress. A synchronous detach or readback follows it on this same FIFO.
    pub fn finish_frame(
        &self,
        wait: bool,
    ) -> Result<Option<NativeFrameReceipt>, NativeKernelError> {
        let mut pending = self.pending_frame.lock().unwrap_or_else(|e| e.into_inner());
        let receiver = pending
            .as_ref()
            .ok_or_else(|| NativeKernelError::CoreError("no queued frame receipt".into()))?;
        let result = if wait {
            receiver
                .recv()
                .unwrap_or(Err(NativeKernelError::ChannelClosed))
        } else {
            match receiver.try_recv() {
                Ok(result) => result,
                Err(mpsc::TryRecvError::Empty) => return Ok(None),
                Err(mpsc::TryRecvError::Disconnected) => Err(NativeKernelError::ChannelClosed),
            }
        };
        *pending = None;
        result.map(Some)
    }

    /// Enqueues a complete frame (optional scene delta + culls + frame command stream + uniforms)
    /// onto the dedicated OS render thread without blocking on planning, culling, or wgpu submit.
    pub fn submit_pipelined_frame_async(
        &self,
        frame_id: u64,
        surface_width: u32,
        surface_height: u32,
        delta_bytes: Option<Vec<u8>>,
        culls: Vec<NativeCullRequest>,
        input_cmds: Vec<u32>,
        uniform_bytes: Vec<u8>,
    ) -> Result<u64, NativeKernelError> {
        {
            let (lock, cvar) = &*self.in_flight_gate;
            let mut in_flight = lock.lock().unwrap_or_else(|e| e.into_inner());
            while *in_flight >= self.max_in_flight {
                in_flight = cvar.wait(in_flight).unwrap_or_else(|e| e.into_inner());
            }
            *in_flight += 1;
        }
        let send_res = self.send(ThreadCmd::SubmitFrame {
            setup: Some(FrameSetup {
                frame_id,
                width: surface_width,
                height: surface_height,
                delta_bytes,
                culls,
            }),
            input_cmds,
            uniform_bytes,
            completion: FrameCompletion::Pipelined,
        });
        if send_res.is_err() {
            let (lock, cvar) = &*self.in_flight_gate;
            if let Ok(mut in_flight) = lock.lock() {
                *in_flight = in_flight.saturating_sub(1);
                cvar.notify_all();
            }
            return Err(NativeKernelError::ChannelClosed);
        }
        let submitted = self
            .telemetry
            .submitted_frames
            .fetch_add(1, Ordering::Relaxed)
            + 1;
        Ok(submitted)
    }

    pub fn readback_pool_texture(
        &self,
        slot_id: u32,
    ) -> Result<(u32, u32, Vec<u8>), NativeKernelError> {
        self.call(|reply| ThreadCmd::ReadbackPoolTexture { slot_id, reply })
    }

    pub fn readback_buffer(
        &self,
        buf_id: u32,
        offset: u64,
        size: u64,
    ) -> Result<Vec<u8>, NativeKernelError> {
        self.call(|reply| ThreadCmd::ReadbackBuffer {
            buf_id,
            offset,
            size,
            reply,
        })
    }

    pub fn begin_read_buffer(
        &self,
        buf_id: u32,
        size: u32,
    ) -> Result<u32, NativeKernelError> {
        let mut ticket_id = self
            .telemetry
            .next_async_readback_ticket
            .fetch_add(1, Ordering::Relaxed);
        if ticket_id < 0x8000_0001 {
            self.telemetry
                .next_async_readback_ticket
                .store(0x8000_0002, Ordering::Relaxed);
            ticket_id = 0x8000_0001;
        }
        self.send(ThreadCmd::BeginReadBufferAsync {
            ticket_id,
            buf_id,
            size,
        })
        .map_err(|_| NativeKernelError::ChannelClosed)?;
        Ok(ticket_id)
    }

    pub fn poll_read_buffer(
        &self,
        ticket_id: u32,
    ) -> Result<Option<Vec<u8>>, NativeKernelError> {
        if let Some(res) = self
            .telemetry
            .completed_buffer_readbacks
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&ticket_id))
        {
            return match res {
                Ok(bytes) => Ok(Some(bytes)),
                Err(msg) => Err(NativeKernelError::ReadbackFailed(msg)),
            };
        }
        let in_flight = self
            .in_flight_gate
            .0
            .lock()
            .map(|g| *g)
            .unwrap_or(0);
        if in_flight > 0 {
            return Ok(None);
        }
        self.call(|reply| ThreadCmd::PollReadBuffer { ticket_id, reply })
    }

    pub fn readback_ticket(
        &self,
        ticket_id: u32,
    ) -> Result<(u32, u32, String, Vec<u8>), NativeKernelError> {
        self.call(|reply| ThreadCmd::ReadbackTicket { ticket_id, reply })
    }

    pub fn flush(&self) -> Result<(), NativeKernelError> {
        self.call(|reply| ThreadCmd::Flush { reply })
    }

    pub fn resize_surface(&self, width: u32, height: u32) -> Result<(), NativeKernelError> {
        self.call(|reply| ThreadCmd::ResizeSurface {
            width,
            height,
            reply,
        })
    }

    /// Synchronously drains the GPU and drops the attached `wgpu::Surface<'static>` on the
    /// render thread. Callers owning a native `Window` MUST invoke this before dropping the window.
    pub fn detach_surface(&self) -> Result<(), NativeKernelError> {
        self.call(|reply| ThreadCmd::DetachSurface { reply })
    }

    /// Hot-attaches a newly created `wgpu::Surface<'static>` on the render thread after mobile
    /// background/foreground resume or OS surface recreation, preserving all GPU resources.
    pub fn attach_surface(
        &self,
        surface: wgpu::Surface<'static>,
        width: u32,
        height: u32,
    ) -> Result<String, NativeKernelError> {
        self.call(|reply| ThreadCmd::AttachSurface {
            surface,
            width,
            height,
            reply,
        })
    }

    pub fn trim_pool_textures(&self) -> Result<u64, NativeKernelError> {
        self.call(|reply| ThreadCmd::TrimPoolTextures { reply })
    }

    pub fn set_rt_cull_config(&self, config: SceneRtCullConfig) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::SetRtCullConfig { config })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn set_pass_labels(&self, labels: Vec<String>) -> Result<(), NativeKernelError> {
        self.send(ThreadCmd::SetPassLabels { labels })
            .map_err(|_| NativeKernelError::ChannelClosed)
    }

    pub fn enable_pass_timing(
        &self,
        max_passes: u32,
        max_frames: u32,
    ) -> Result<bool, NativeKernelError> {
        self.call(|reply| ThreadCmd::EnablePassTiming {
            max_passes,
            max_frames,
            reply,
        })
    }

    pub fn take_pass_timing_json(&self) -> Result<String, NativeKernelError> {
        self.call(|reply| ThreadCmd::TakePassTimingJson { reply })
    }

    pub fn recover_device(&self) -> Result<u64, NativeKernelError> {
        if self.context != 0 {
            return Err(NativeKernelError::CoreError("only the device owner can recover it".into()));
        }
        self.call(|reply| ThreadCmd::RecoverDevice { reply })
    }

    pub fn stats(&self) -> NativeThreadStats {
        let submitted = self.telemetry.submitted_frames.load(Ordering::Relaxed);
        let completed = self.telemetry.completed_frames.load(Ordering::Relaxed);
        NativeThreadStats {
            submitted_frames: submitted,
            completed_frames: completed,
            last_completed_frame_id: self
                .telemetry
                .last_completed_frame_id
                .load(Ordering::Relaxed),
            in_flight_frames: submitted.saturating_sub(completed),
            total_plan_us: self.telemetry.total_plan_ns.load(Ordering::Relaxed) as f64 / 1_000.0,
            total_encode_submit_us: self
                .telemetry
                .total_encode_submit_ns
                .load(Ordering::Relaxed) as f64
                / 1_000.0,
            last_plan_us: self.telemetry.last_plan_ns.load(Ordering::Relaxed) as f64 / 1_000.0,
            last_encode_submit_us: self
                .telemetry
                .last_encode_submit_ns
                .load(Ordering::Relaxed) as f64
                / 1_000.0,
            total_sync_gpu_us: self.telemetry.total_sync_gpu_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            total_encode_us: self.telemetry.total_encode_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            total_vello_ui_us: self.telemetry.total_vello_ui_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            total_acquire_us: self.telemetry.total_acquire_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            total_hal_encode_us: self.telemetry.total_hal_encode_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            total_submit_us: self.telemetry.total_submit_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            total_present_us: self.telemetry.total_present_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            total_gpu_wait_us: self.telemetry.total_gpu_wait_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            last_sync_gpu_us: self.telemetry.last_sync_gpu_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            last_encode_us: self.telemetry.last_encode_ns.load(Ordering::Relaxed) as f64 / 1_000.0,
            last_vello_ui_us: self.telemetry.last_vello_ui_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            last_acquire_us: self.telemetry.last_acquire_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            last_hal_encode_us: self.telemetry.last_hal_encode_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            last_submit_us: self.telemetry.last_submit_ns.load(Ordering::Relaxed) as f64 / 1_000.0,
            last_present_us: self.telemetry.last_present_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            last_gpu_wait_us: self.telemetry.last_gpu_wait_ns.load(Ordering::Relaxed) as f64
                / 1_000.0,
            gpu_in_flight_count: self.telemetry.gpu_in_flight_count.load(Ordering::Relaxed) as u32,
            last_pass_count: self.telemetry.last_pass_count.load(Ordering::Relaxed) as u32,
            last_draw_count: self.telemetry.last_draw_count.load(Ordering::Relaxed) as u32,
            last_scene_draw_count: self
                .telemetry
                .last_scene_draw_count
                .load(Ordering::Relaxed) as u32,
            last_triangle_count: self.telemetry.last_triangle_count.load(Ordering::Relaxed),
            vello_ui_raster_count: self.telemetry.vello_ui_raster_count.load(Ordering::Relaxed),
            gpu_mesh_count: self.telemetry.gpu_mesh_count.load(Ordering::Relaxed) as u32,
            gpu_texture_count: self.telemetry.gpu_texture_count.load(Ordering::Relaxed) as u32,
            gpu_material_count: self.telemetry.gpu_material_count.load(Ordering::Relaxed) as u32,
            gpu_pool_texture_count: self
                .telemetry
                .gpu_pool_texture_count
                .load(Ordering::Relaxed) as u32,
            frame_bg_cache_len: self.telemetry.frame_bg_cache_len.load(Ordering::Relaxed) as u32,
            dirty_rows_uploaded: self.telemetry.dirty_rows_uploaded.load(Ordering::Relaxed),
            dirty_range_writes: self.telemetry.dirty_range_writes.load(Ordering::Relaxed),
            material_uploads: self.telemetry.material_uploads.load(Ordering::Relaxed),
            surface_presents: self.telemetry.surface_presents.load(Ordering::Relaxed),
            gpu_memory_bytes: self.telemetry.gpu_memory_bytes.load(Ordering::Relaxed),
            pool_memory_bytes: self.telemetry.pool_memory_bytes.load(Ordering::Relaxed),
            peak_mesh_retiring_bytes: self
                .telemetry
                .peak_mesh_retiring_bytes
                .load(Ordering::Relaxed),
            device_generation: self.telemetry.device_generation.load(Ordering::Relaxed),
            recovery_count: self.telemetry.recovery_count.load(Ordering::Relaxed),
            surface_format: self.telemetry.surface_format.clone(),
            adapter_name: self.telemetry.adapter_name.clone(),
            backend_name: self.telemetry.backend_name.clone(),
            adapter_driver: self.telemetry.adapter_driver.clone(),
            adapter_driver_info: self.telemetry.adapter_driver_info.clone(),
            texture_compression_bc: self.telemetry.texture_compression_bc,
            texture_compression_etc2: self.telemetry.texture_compression_etc2,
            texture_compression_astc: self.telemetry.texture_compression_astc,
            timestamp_query: self.telemetry.timestamp_query,
            timestamp_period_ns: self.telemetry.timestamp_period_ns,
            max_texture_array_layers: self.telemetry.max_texture_array_layers,
            shader_f16: self.telemetry.shader_f16,
            ray_query: self.telemetry.ray_query_caps.supported,
            texture_atomic64: self.telemetry.texture_atomic64.load(Ordering::Relaxed),
            float16_storage_load_mask: self.telemetry.float16_storage_load_mask.load(Ordering::Relaxed),
            max_blas_primitive_count: self.telemetry.ray_query_caps.max_blas_primitive_count,
            supports_fused_native_ui_bg: cfg!(feature = "vello-gpu"),
            max_blas_geometry_count: self.telemetry.ray_query_caps.max_blas_geometry_count,
            max_tlas_instance_count: self.telemetry.ray_query_caps.max_tlas_instance_count,
            rt_blas_count: self.telemetry.rt_blas_count.load(Ordering::Relaxed) as u32,
            rt_compacted_blas_count: self
                .telemetry
                .rt_compacted_blas_count
                .load(Ordering::Relaxed) as u32,
            rt_tlas_instance_count: self
                .telemetry
                .rt_tlas_instance_count
                .load(Ordering::Relaxed) as u32,
            rt_far_field_instance_count: self
                .telemetry
                .rt_far_field_instance_count
                .load(Ordering::Relaxed) as u32,
            rt_triangle_count: self
                .telemetry
                .rt_triangle_count
                .load(Ordering::Relaxed) as u32,
            surface_cache: self
                .telemetry
                .surface_cache_stats
                .lock()
                .map(|g| *g)
                .unwrap_or_default(),
            skinned_rt: self
                .telemetry
                .skinned_rt_stats
                .lock()
                .map(|g| *g)
                .unwrap_or_default(),
        }
    }
}


impl DedicatedNativeRenderThread {
    pub fn arm_rhi_capture(&self, options_json: String) -> Result<u64, NativeKernelError> {
        let (reply, rx) = mpsc::channel();
        self.tx
            .send(WorkerMessage::Render(
                self.context,
                ThreadCmd::ArmRhiCapture {
                    options_json,
                    reply,
                },
            ))
            .map_err(|_| NativeKernelError::ChannelClosed)?;
        rx.recv().map_err(|_| NativeKernelError::ChannelClosed)?
    }

    pub fn take_rhi_capture(&self, capture_id: u64) -> Result<Option<Vec<u8>>, NativeKernelError> {
        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        {
            let Some(ref rec) = self.rhi_tape_recorder else {
                return Err(NativeKernelError::CoreError(
                    "RHI tape recorder is not installed on this render thread".to_owned(),
                ));
            };
            return match rec.take_capture(capture_id) {
                None => Ok(None),
                Some(Ok(bytes)) => Ok(Some(bytes)),
                Some(Err(err)) => Err(NativeKernelError::CoreError(err)),
            };
        }
        #[cfg(not(all(feature = "rhi-debug", not(target_arch = "wasm32"))))]
        {
            let _ = capture_id;
            Err(NativeKernelError::CoreError(
                "native runtime was built without feature 'rhi-debug'".to_owned(),
            ))
        }
    }
}

impl Drop for DedicatedNativeRenderThread {
    fn drop(&mut self) {
        if let Some(h) = self.join.take() {
            let _ = self.tx.send(WorkerMessage::Shutdown);
            let _ = h.join();
        } else {
            let _ = self.tx.send(WorkerMessage::CloseOffscreen(self.context));
        }
    }
}

#[cfg(test)]
mod opt7_tests {
    use super::*;
    use forgeax_render_kernel_core::handles::{handle_generation, handle_slot};

    #[test]
    fn async_create_use_destroy_recreate_backpressure_and_failure_safety() {
        let rt = DedicatedNativeRenderThread::spawn_headless(2).unwrap();

        // 1. High-frequency create -> immediately use (write/update) -> destroy -> recreate
        let mut first_buf = 0u32;
        for i in 0..64u32 {
            let buf = rt
                .create_buffer(
                    NativeBufferDesc {
                        size: 16,
                        usage: 0x0080 | 0x0004 | 0x0008,
                        label: None,
                    },
                    Some(vec![i as u8; 16]),
                )
                .unwrap();
            if i == 0 {
                first_buf = buf;
            }
            rt.write_buffer(buf, 0, vec![(i + 1) as u8; 16]).unwrap();
            let mesh = rt
                .create_mesh(
                    NativeMeshDesc {
                        vertex_layout_id: 1,
                        vertex_count: 3,
                        index_count: 3,
                        is_uint32_index: false,
                        topology: 0,
                        submeshes: Vec::new(),
                        vertex_streams: Vec::new(),
                        label: None,
                        ..Default::default()
                    },
                    vec![0u8; 36],
                    Some(vec![0u8; 6]),
                )
                .unwrap();
            rt.update_mesh_vertices(mesh, vec![1u8; 36]).unwrap();
            let tex = rt
                .create_texture(
                    NativeTextureDesc {
                        prefilter_env_cubemap: false,
                        prefilter_blur_sigma: 0.0,
                        width: 4,
                        height: 4,
                        array_layer_count: 1,
                        mip_level_count: 1,
                        format_code: 1,
                        usage: 0x04 | 0x02,
                        dimension: None,
                        update_texture_id: None,
                        sample_count: 1,
                        label: None,
                    },
                    Some(vec![255u8; 64]),
                )
                .unwrap();
            rt.destroy_buffer(buf).unwrap();
            rt.destroy_mesh(mesh).unwrap();
            rt.destroy_texture(tex).unwrap();
        }
        rt.flush().unwrap();

        // After flush, freed slots are recycled with strictly higher generation than first_buf.
        let recycled_buf = rt
            .create_buffer(
                NativeBufferDesc {
                    size: 16,
                    usage: 0x0080 | 0x0004 | 0x0008,
                    label: None,
                },
                Some(vec![42u8; 16]),
            )
            .unwrap();
        assert_ne!(recycled_buf, first_buf);
        if handle_slot(recycled_buf) == handle_slot(first_buf) {
            assert!(handle_generation(recycled_buf) > handle_generation(first_buf));
        }
        let readback = rt.readback_buffer(recycled_buf, 0, 16).unwrap();
        assert_eq!(readback, vec![42u8; 16]);
        rt.destroy_buffer(recycled_buf).unwrap();
        // Double destroy & invalid destroy are harmless no-ops.
        rt.destroy_buffer(recycled_buf).unwrap();
        rt.destroy_buffer(0).unwrap();
        rt.flush().unwrap();

        // 2. >128 MiB backpressure burst (9 x 16 MiB = 144 MiB) drains cleanly without deadlock.
        let chunk = vec![7u8; 16 * 1024 * 1024];
        for _ in 0..9 {
            let big = rt
                .create_buffer(
                    NativeBufferDesc {
                        size: chunk.len() as u32,
                        usage: 0x0080 | 0x0008,
                        label: None,
                    },
                    Some(chunk.clone()),
                )
                .unwrap();
            rt.destroy_buffer(big).unwrap();
        }
        rt.flush().unwrap();
        assert_eq!(
            rt.telemetry
                .pending_resource_upload_bytes
                .load(Ordering::Relaxed),
            0
        );

        // 3. Failed async creation records error cleanly and subsequent destroy_* is harmless + recycles slot.
        let live_mesh = rt
            .create_mesh(
                NativeMeshDesc {
                    vertex_layout_id: 1,
                    vertex_count: 3,
                    index_count: 0,
                    is_uint32_index: false,
                    topology: 0,
                    submeshes: Vec::new(),
                    vertex_streams: Vec::new(),
                    label: None,
                    ..Default::default()
                },
                vec![0u8; 36],
                None,
            )
            .unwrap();
        // Force an async failure by injecting a duplicate CreateMesh for the occupied `live_mesh` id.
        rt.telemetry
            .pending_resource_upload_bytes
            .fetch_add(36, Ordering::Relaxed);
        rt.send(ThreadCmd::CreateMesh {
            id: live_mesh,
            desc: NativeMeshDesc {
                vertex_layout_id: 1,
                vertex_count: 3,
                index_count: 0,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
                vertex_streams: Vec::new(),
                label: None,
                ..Default::default()
            },
            vertex_bytes: vec![0u8; 36],
            index_bytes: None,
            tracked_bytes: 36,
            reply: None,
        })
        .unwrap();
        assert!(rt.flush().is_err());
        assert_eq!(
            rt.telemetry
                .pending_resource_upload_bytes
                .load(Ordering::Relaxed),
            0
        );
        // Also simulate an allocated handle whose async create failed before entering core, then destroy_mesh.
        let orphan_id = ResourceHandlePools::alloc(&rt.handles.meshes).unwrap();
        rt.destroy_mesh(orphan_id).unwrap();
        rt.destroy_mesh(live_mesh).unwrap();
        rt.flush().unwrap();
        assert_eq!(rt.handles.meshes.lock().unwrap().live_count(), 0);
    }

    #[test]
    fn invalid_wgsl_shader_returns_error_without_killing_render_thread() {
        let rt = match DedicatedNativeRenderThread::spawn_headless(2) {
            Ok(rt) => rt,
            Err(NativeKernelError::AdapterUnavailable) => return,
            Err(e) => panic!("unexpected DedicatedNativeRenderThread::spawn_headless error: {e}"),
        };

        let make_desc = |label: &str, code: &str| NativeShaderProgramDesc {
            code: code.to_string(),
            vertex_entry_point: Some("vs_main".to_string()),
            fragment_entry_point: Some("fs_main".to_string()),
            compute_entry_point: None,
            layout_family_id: 0,
            color_formats: vec!["rgba8unorm".to_string()],
            sample_count: 1,
            label: Some(label.to_string()),
            ..Default::default()
        };

        // 1. Bare AbstractFloat `mix(0.58, 1.04, clamp(1.0, 0.0, 1.0))` (exact bakeGpuBark repro)
        // must return Err rather than panicking the dedicated render thread.
        let abstract_wgsl = r#"
@vertex fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
  let c = vec3<f32>( mix( 0.58, 1.04, clamp( 1.0, 0.0, 1.0 ) ) );
  return vec4<f32>(c, 1.0);
}
"#;
        let err1 = rt
            .register_shader_program(make_desc("repro-abstract", abstract_wgsl))
            .expect_err("bare AbstractFloat mix() must return validation Err");
        let msg1 = err1.to_string();
        assert!(
            msg1.contains("create_shader_module") && msg1.contains("repro-abstract"),
            "unexpected shader validation error message: {msg1}"
        );

        // 2. Malformed WGSL syntax must also fail gracefully and roll back core shader slot.
        let err2 = rt
            .register_shader_program(make_desc("repro-syntax", "@fragment fn broken( {{{"))
            .expect_err("malformed WGSL must return Err");
        assert!(err2.to_string().contains("repro-syntax"));

        // 3. Dedicated render thread must remain 100% alive: concrete f32 shader succeeds immediately,
        // and core shader handle slot 1 was cleanly rolled back (no leak).
        let concrete_wgsl = r#"
@vertex fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(0.0f, 0.0f, 0.0f, 1.0f);
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
  let c = vec3<f32>( mix( 0.58f, 1.04f, clamp( 1.0f, 0.0f, 1.0f ) ) );
  let s = vec3<f32>( smoothstep( 0.0f, 1.0f, 0.5f ) );
  return vec4<f32>(c * s, 1.0f);
}
"#;
        let valid_id = rt
            .register_shader_program(make_desc("repro-concrete-f32", concrete_wgsl))
            .expect("concrete f32 mix/smoothstep shader must succeed on surviving thread");
        rt.destroy_shader_program(valid_id)
            .expect("destroying valid shader must succeed");
        rt.flush().expect("render thread flush must succeed");
        let stats = rt.stats();
        assert!(
            !stats.backend_name.is_empty(),
            "render thread must still respond to stats after shader rejection"
        );
    }

    #[test]
    fn off_thread_shader_register_and_destroy_reuse_handles_cleanly() {
        let rt = DedicatedNativeRenderThread::spawn_headless(2)
            .expect("spawn headless render thread");
        let wgsl = r#"
@vertex fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(0.0f, 0.0f, 0.0f, 1.0f);
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.25f, 0.5f, 0.75f, 1.0f);
}
"#;
        let mk_desc = |label: &str| NativeShaderProgramDesc {
            code: wgsl.to_string(),
            vertex_entry_point: Some("vs_main".to_string()),
            fragment_entry_point: Some("fs_main".to_string()),
            compute_entry_point: None,
            layout_family_id: 0,
            color_formats: vec!["rgba8unorm".to_string()],
            sample_count: 1,
            label: Some(label.to_string()),
            ..Default::default()
        };

        let mut ids = Vec::new();
        for i in 0..8 {
            let id = rt
                .register_shader_program(mk_desc(&format!("off-thread-{i}")))
                .expect("off-thread shader compile must succeed");
            ids.push(id);
        }
        for &id in &ids {
            rt.destroy_shader_program(id)
                .expect("fire-and-forget shader destroy must enqueue cleanly");
        }
        rt.flush()
            .expect("render thread flush after off-thread shader install/destroy must succeed");

        let reused_id = rt
            .register_shader_program(mk_desc("off-thread-reused"))
            .expect("shader slot reuse after destroy must succeed");
        assert_ne!(reused_id, 0);
        rt.destroy_shader_program(reused_id).unwrap();
        rt.flush().unwrap();
    }
}
