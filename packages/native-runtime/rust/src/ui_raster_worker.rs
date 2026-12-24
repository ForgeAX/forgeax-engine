//! Dedicated background UI raster worker thread that replays `UiDisplayList`s into
//! `vello_gpu::Scene` + `vello_gpu::Resources` (CPU strip generation + glyph atlas prep)
//! off the V8 JS main thread and submits them directly to `DedicatedNativeRenderThread`.

#[cfg(all(feature = "ui", feature = "render"))]
use crate::registry::{KernelEntry, VelloScenePair, VELLO_POOL_SLOTS};
#[cfg(all(feature = "ui", feature = "render"))]
use forgeax_ui_blitz::compositor::{
    CompOp, CompPlan, CompRasterBatchPlan, CompRasterTarget, CompRecordedRasterBatch,
    CompositorFrameOutput,
};
#[cfg(all(feature = "ui", feature = "render"))]
use forgeax_ui_blitz::gpu::UiDisplayList;
#[cfg(all(feature = "ui", feature = "render"))]
use parking_lot::Mutex;
#[cfg(all(feature = "ui", feature = "render"))]
use std::collections::HashMap;
#[cfg(all(feature = "ui", feature = "render"))]
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
#[cfg(all(feature = "ui", feature = "render"))]
use std::sync::{mpsc, Arc, OnceLock};
#[cfg(all(feature = "ui", feature = "render"))]
use std::time::Duration;

#[cfg(all(feature = "ui", feature = "render"))]
struct DocVelloPool {
    kernel_id: u64,
    vello_pool: Vec<VelloScenePair>,
    recycle_tx: mpsc::Sender<VelloScenePair>,
    recycle_rx: mpsc::Receiver<VelloScenePair>,
}

#[cfg(all(feature = "ui", feature = "render"))]
impl DocVelloPool {
    fn drain_recycled(&mut self) {
        while let Ok(pair) = self.recycle_rx.try_recv() {
            if self.vello_pool.len() < VELLO_POOL_SLOTS {
                self.vello_pool.push(pair);
            }
        }
    }
}

#[cfg(all(feature = "ui", feature = "render"))]
pub(crate) fn convert_comp_raster_target(
    t: CompRasterTarget,
) -> forgeax_render_kernel_wgpu::UiRasterTarget {
    match t {
        CompRasterTarget::Tile {
            key,
            width,
            height,
            partial_rect,
            ink,
        } => forgeax_render_kernel_wgpu::UiRasterTarget::Tile {
            key: forgeax_render_kernel_wgpu::UiTileKey {
                slice_id: key.slice_id,
                tx: key.tx,
                ty: key.ty,
            },
            width,
            height,
            partial_rect,
            ink,
        },
        CompRasterTarget::VectorLayer {
            layer_id,
            width,
            height,
        } => forgeax_render_kernel_wgpu::UiRasterTarget::VectorLayer {
            layer_id,
            width,
            height,
        },
    }
}

#[cfg(all(feature = "ui", feature = "render"))]
pub(crate) fn convert_comp_raster_plan_to_wgpu(
    rp: &CompRasterBatchPlan,
) -> forgeax_render_kernel_wgpu::UiRasterBatchPlan {
    match rp {
        CompRasterBatchPlan::None => forgeax_render_kernel_wgpu::UiRasterBatchPlan::None,
        CompRasterBatchPlan::DirectSingle { target } => {
            forgeax_render_kernel_wgpu::UiRasterBatchPlan::DirectSingle {
                target: convert_comp_raster_target(*target),
            }
        }
        CompRasterBatchPlan::BatchAtlas {
            batch_width,
            batch_height,
            copies,
        } => forgeax_render_kernel_wgpu::UiRasterBatchPlan::BatchAtlas {
            batch_width: *batch_width,
            batch_height: *batch_height,
            copies: copies
                .iter()
                .map(|c| forgeax_render_kernel_wgpu::UiRasterAtlasCopy {
                    target: convert_comp_raster_target(c.target),
                    atlas_src_x: c.atlas_src_x,
                    atlas_src_y: c.atlas_src_y,
                    dst_x: c.dst_x,
                    dst_y: c.dst_y,
                    copy_w: c.copy_w,
                    copy_h: c.copy_h,
                })
                .collect(),
        },
    }
}

#[cfg(all(feature = "ui", feature = "render"))]
pub(crate) fn convert_comp_plan_to_wgpu(
    plan: &CompPlan,
) -> forgeax_render_kernel_wgpu::UiCompositorPlan {
    let trees = forgeax_render_kernel_wgpu::UiPropertyTrees {
        transforms: plan
            .trees
            .transforms
            .iter()
            .map(|t| forgeax_render_kernel_wgpu::UiTransformNode {
                parent: t.parent,
                dom_node_id: t.dom_node_id,
                scroll_id: t.scroll_id,
                local: t.local,
                pre_translate: t.pre_translate,
                post_translate: t.post_translate,
                world: t.world,
            })
            .collect(),
        clips: plan
            .trees
            .clips
            .iter()
            .map(|c| forgeax_render_kernel_wgpu::UiClipNode {
                parent: c.parent,
                transform_id: c.transform_id,
                local_rect: c.local_rect,
                radii: c.radii,
                screen_clip: c.screen_clip,
                rounded_box: c.rounded_box,
                rounded_radii: c.rounded_radii,
            })
            .collect(),
        effects: plan
            .trees
            .effects
            .iter()
            .map(|e| forgeax_render_kernel_wgpu::UiEffectNode {
                parent: e.parent,
                dom_node_id: e.dom_node_id,
                opacity: e.opacity,
                world_opacity: e.world_opacity,
                blend_mode: e.blend_mode,
                has_backdrop_blur: e.has_backdrop_blur,
                backdrop_sigma: e.backdrop_sigma,
            })
            .collect(),
        scrolls: plan
            .trees
            .scrolls
            .iter()
            .map(|s| forgeax_render_kernel_wgpu::UiScrollNode {
                parent: s.parent,
                dom_node_id: s.dom_node_id,
                scroll_offset: s.scroll_offset,
                scroll_bounds: s.scroll_bounds,
            })
            .collect(),
    };

    let ops = plan
        .ops
        .iter()
        .map(|op| match op {
            CompOp::DrawTileSlice {
                slice_id,
                transform_id,
                clip_id,
                effect_id,
            } => forgeax_render_kernel_wgpu::UiCompositorOp::DrawTileSlice {
                slice_id: *slice_id,
                transform_id: *transform_id,
                clip_id: *clip_id,
                effect_id: *effect_id,
            },
            CompOp::DrawPromotedCanvas {
                tagged_tex_id,
                local_rect,
                radii,
                transform_id,
                clip_id,
                effect_id,
                straight_alpha,
            } => forgeax_render_kernel_wgpu::UiCompositorOp::DrawPromotedCanvas {
                tagged_tex_id: *tagged_tex_id,
                local_rect: *local_rect,
                radii: *radii,
                transform_id: *transform_id,
                clip_id: *clip_id,
                effect_id: *effect_id,
                straight_alpha: *straight_alpha,
            },
            CompOp::BackdropBlur {
                rects,
                clip_id,
                effect_id,
            } => forgeax_render_kernel_wgpu::UiCompositorOp::BackdropBlur {
                rects: rects
                    .iter()
                    .map(|r| forgeax_render_kernel_wgpu::UiBackdropBlurRect {
                        x0: r.x0,
                        y0: r.y0,
                        x1: r.x1,
                        y1: r.y1,
                        clip_x0: r.clip_x0,
                        clip_y0: r.clip_y0,
                        clip_x1: r.clip_x1,
                        clip_y1: r.clip_y1,
                        radii: r.radii,
                        std_deviation: r.std_deviation,
                        opacity: r.opacity,
                        color_matrix_rows: r.color_matrix_rows,
                    })
                    .collect(),
                clip_id: *clip_id,
                effect_id: *effect_id,
            },
            CompOp::DrawVectorLayer {
                layer_id,
                local_rect,
                radii,
                transform_id,
                clip_id,
                effect_id,
            } => forgeax_render_kernel_wgpu::UiCompositorOp::DrawVectorLayer {
                layer_id: *layer_id,
                local_rect: *local_rect,
                radii: *radii,
                transform_id: *transform_id,
                clip_id: *clip_id,
                effect_id: *effect_id,
            },
        })
        .collect();

    let active_tiles = plan
        .active_tiles
        .iter()
        .map(|t| forgeax_render_kernel_wgpu::UiActiveTile {
            key: forgeax_render_kernel_wgpu::UiTileKey {
                slice_id: t.key.slice_id,
                tx: t.key.tx,
                ty: t.key.ty,
            },
            width: t.width,
            height: t.height,
        })
        .collect();

    let active_vector_layers = plan
        .active_vector_layers
        .iter()
        .map(|l| forgeax_render_kernel_wgpu::UiActiveVectorLayer {
            layer_id: l.layer_id,
            width: l.width,
            height: l.height,
        })
        .collect();

    forgeax_render_kernel_wgpu::UiCompositorPlan {
        ui_width: plan.ui_width,
        ui_height: plan.ui_height,
        scale_bits: plan.scale_bits,
        compositor_epoch: plan.compositor_epoch,
        full_invalidate: plan.full_invalidate,
        trees,
        ops,
        active_tiles,
        active_vector_layers,
    }
}

#[cfg(all(feature = "ui", feature = "render"))]
enum UiRasterJob {
    PaintDisplayList {
        doc: u64,
        kernel_id: u64,
        kernel_arc: Arc<Mutex<KernelEntry>>,
        tex_id: u32,
        revision: u32,
        display_list: UiDisplayList,
        seq: u64,
        latest_seq: Arc<AtomicU64>,
    },
    PaintCompositorBatches {
        doc: u64,
        kernel_id: u64,
        kernel_arc: Arc<Mutex<KernelEntry>>,
        tex_id: u32,
        revision: u32,
        batches: Vec<CompRecordedRasterBatch>,
    },
    CompositorOnly {
        kernel_arc: Arc<Mutex<KernelEntry>>,
        tex_id: u32,
        revision: u32,
        plan: CompPlan,
    },
    ForgetDoc {
        doc: u64,
    },
    SyncBarrier {
        reply: mpsc::SyncSender<()>,
    },
}

#[cfg(all(feature = "ui", feature = "render"))]
pub struct UiRasterWorker {
    tx: mpsc::Sender<UiRasterJob>,
    in_flight: Arc<AtomicUsize>,
    doc_seqs: Mutex<HashMap<u64, Arc<AtomicU64>>>,
}

#[cfg(all(feature = "ui", feature = "render"))]
impl UiRasterWorker {
    fn new() -> Self {
        let (tx, rx) = mpsc::channel::<UiRasterJob>();
        let in_flight = Arc::new(AtomicUsize::new(0));
        let worker_in_flight = Arc::clone(&in_flight);

        let _ = std::thread::Builder::new()
            .name("forgeax-ui-raster".to_owned())
            .spawn(move || {
                let mut pools: HashMap<u64, DocVelloPool> = HashMap::new();

                while let Ok(job) = rx.recv() {
                    match job {
                        UiRasterJob::PaintDisplayList {
                            doc,
                            kernel_id,
                            kernel_arc,
                            tex_id,
                            revision,
                            display_list,
                            seq,
                            latest_seq,
                        } => {
                            let has_new_bitmap_pixels = display_list
                                .images
                                .bitmaps
                                .iter()
                                .any(|im| !im.rgba.is_empty());
                            let superseded = !has_new_bitmap_pixels
                                && seq < latest_seq.load(Ordering::Acquire);
                            if !superseded {
                                let width = display_list.width;
                                let height = display_list.height;
                                let needs_init = pools
                                    .get(&doc)
                                    .is_none_or(|p| p.kernel_id != kernel_id);
                                if needs_init {
                                    let init_res = {
                                        let k = kernel_arc.lock();
                                        k.rt().and_then(|rt| {
                                            rt.init_vello_gpu_pool(width, height, VELLO_POOL_SLOTS)
                                                .map_err(|e| e.to_string())
                                        })
                                    };
                                    if let Ok(vello_pool) = init_res {
                                        let (recycle_tx, recycle_rx) = mpsc::channel();
                                        pools.insert(
                                            doc,
                                            DocVelloPool {
                                                kernel_id,
                                                vello_pool,
                                                recycle_tx,
                                                recycle_rx,
                                            },
                                        );
                                    }
                                }
                                if let Some(pool) = pools.get_mut(&doc) {
                                    pool.drain_recycled();
                                    let slot = pool.vello_pool.pop().or_else(|| {
                                        pool.recycle_rx
                                            .recv_timeout(Duration::from_millis(16))
                                            .ok()
                                    });
                                    if let Some((mut scene, mut resources)) = slot {
                                        display_list.replay_into(&mut scene, &mut resources);
                                        let ext_images: Vec<(u32, u64, u32, u32, Vec<u8>)> =
                                            display_list
                                                .images
                                                .bitmaps
                                                .into_iter()
                                                .map(|im| {
                                                    (im.id, im.blob_id, im.width, im.height, im.rgba)
                                                })
                                                .collect();
                                        let backdrop_blur_rects: Vec<
                                            forgeax_render_kernel_wgpu::UiBackdropBlurRect,
                                        > = display_list
                                            .images
                                            .backdrop_blur_rects
                                            .into_iter()
                                            .map(|r| {
                                                forgeax_render_kernel_wgpu::UiBackdropBlurRect {
                                                    x0: r.x0,
                                                    y0: r.y0,
                                                    x1: r.x1,
                                                    y1: r.y1,
                                                    clip_x0: r.clip_x0,
                                                    clip_y0: r.clip_y0,
                                                    clip_x1: r.clip_x1,
                                                    clip_y1: r.clip_y1,
                                                    radii: r.radii,
                                                    std_deviation: r.std_deviation,
                                                    opacity: r.opacity,
                                                    color_matrix_rows: r.color_matrix_rows,
                                                }
                                            })
                                            .collect();
                                        let queued = {
                                            let k = kernel_arc.lock();
                                            k.rt().and_then(|rt| {
                                                rt.queue_vello_gpu_ui(
                                                    tex_id,
                                                    revision,
                                                    width,
                                                    height,
                                                    scene,
                                                    resources,
                                                    ext_images,
                                                    display_list.images.canvas_textures,
                                                    backdrop_blur_rects,
                                                    pool.recycle_tx.clone(),
                                                )
                                                .map_err(|e| e.to_string())
                                            })
                                        };
                                        let _ = queued;
                                    }
                                }
                            }
                            worker_in_flight.fetch_sub(1, Ordering::Release);
                        }
                        UiRasterJob::PaintCompositorBatches {
                            doc,
                            kernel_id,
                            kernel_arc,
                            tex_id,
                            revision,
                            batches,
                        } => {
                            for mut batch in batches {
                                let needs_init = pools
                                    .get(&doc)
                                    .is_none_or(|p| p.kernel_id != kernel_id);
                                if needs_init {
                                    let init_res = {
                                        let k = kernel_arc.lock();
                                        k.rt().and_then(|rt| {
                                            rt.init_vello_gpu_pool(512, 512, VELLO_POOL_SLOTS)
                                                .map_err(|e| e.to_string())
                                        })
                                    };
                                    if let Ok(vello_pool) = init_res {
                                        let (recycle_tx, recycle_rx) = mpsc::channel();
                                        pools.insert(
                                            doc,
                                            DocVelloPool {
                                                kernel_id,
                                                vello_pool,
                                                recycle_tx,
                                                recycle_rx,
                                            },
                                        );
                                    }
                                }
                                if let Some(pool) = pools.get_mut(&doc) {
                                    pool.drain_recycled();
                                    let slot = pool
                                        .vello_pool
                                        .pop()
                                        .or_else(|| {
                                            pool.recycle_rx
                                                .recv_timeout(Duration::from_millis(32))
                                                .ok()
                                        })
                                        .or_else(|| {
                                            // Never silently drop a retained compositor tile batch:
                                            // `UiCompositorState` already committed the new tile
                                            // fingerprints, so dropping a batch would leave static
                                            // HUD tiles permanently blank. Allocate a transient
                                            // overflow `(Scene, Resources)` sharing the authoritative
                                            // glyph atlas; `drain_recycled` caps pool growth later.
                                            let k = kernel_arc.lock();
                                            k.rt()
                                                .ok()
                                                .and_then(|rt| {
                                                    rt.init_vello_gpu_pool(512, 512, 1).ok()
                                                })
                                                .and_then(|mut extra| extra.pop())
                                        });
                                    if let Some((mut scene, mut resources)) = slot {
                                        batch.replay_into(&mut scene, &mut resources);
                                        let ext_images: Vec<(u32, u64, u32, u32, Vec<u8>)> =
                                            batch
                                                .bitmaps
                                                .into_iter()
                                                .map(|im| {
                                                    (im.id, im.blob_id, im.width, im.height, im.rgba)
                                                })
                                                .collect();
                                        let wgpu_plan = convert_comp_plan_to_wgpu(&batch.plan);
                                        let wgpu_raster =
                                            convert_comp_raster_plan_to_wgpu(&batch.raster_plan);
                                        let pending =
                                            forgeax_render_kernel_wgpu::PendingUiCompositorRaster {
                                                tex_id,
                                                plan: wgpu_plan,
                                                raster: wgpu_raster,
                                                scene,
                                                resources,
                                                ext_images,
                                                canvas_textures: batch.inline_canvas_textures,
                                                recycle_tx: pool.recycle_tx.clone(),
                                            };
                                        let _ = {
                                            let k = kernel_arc.lock();
                                            k.rt().and_then(|rt| {
                                                rt.queue_vello_compositor_raster(revision, pending)
                                                    .map_err(|e| e.to_string())
                                            })
                                        };
                                    }
                                }
                            }
                            worker_in_flight.fetch_sub(1, Ordering::Release);
                        }
                        UiRasterJob::CompositorOnly {
                            kernel_arc,
                            tex_id,
                            revision,
                            plan,
                        } => {
                            let wgpu_plan = convert_comp_plan_to_wgpu(&plan);
                            let _ = {
                                let k = kernel_arc.lock();
                                k.rt().and_then(|rt| {
                                    rt.queue_vello_compositor_only(tex_id, revision, wgpu_plan)
                                        .map_err(|e| e.to_string())
                                })
                            };
                            worker_in_flight.fetch_sub(1, Ordering::Release);
                        }
                        UiRasterJob::ForgetDoc { doc } => {
                            pools.remove(&doc);
                            worker_in_flight.fetch_sub(1, Ordering::Release);
                        }
                        UiRasterJob::SyncBarrier { reply } => {
                            let _ = reply.send(());
                        }
                    }
                }
            });

        Self {
            tx,
            in_flight,
            doc_seqs: Mutex::new(HashMap::new()),
        }
    }

    pub fn enqueue_display_list(
        &self,
        doc: u64,
        kernel_id: u64,
        kernel_arc: Arc<Mutex<KernelEntry>>,
        tex_id: u32,
        revision: u32,
        display_list: UiDisplayList,
    ) -> Result<(), String> {
        let (seq, latest_seq) = {
            let mut guard = self.doc_seqs.lock();
            let counter = guard
                .entry(doc)
                .or_insert_with(|| Arc::new(AtomicU64::new(0)));
            let seq = counter.fetch_add(1, Ordering::AcqRel) + 1;
            (seq, Arc::clone(counter))
        };
        self.in_flight.fetch_add(1, Ordering::AcqRel);
        if self
            .tx
            .send(UiRasterJob::PaintDisplayList {
                doc,
                kernel_id,
                kernel_arc,
                tex_id,
                revision,
                display_list,
                seq,
                latest_seq,
            })
            .is_err()
        {
            self.in_flight.fetch_sub(1, Ordering::Release);
            return Err("UI raster worker thread stopped".to_owned());
        }
        Ok(())
    }

    pub fn enqueue_compositor_frame(
        &self,
        doc: u64,
        kernel_id: u64,
        kernel_arc: Arc<Mutex<KernelEntry>>,
        tex_id: u32,
        revision: u32,
        frame: CompositorFrameOutput,
    ) -> Result<bool, String> {
        match frame {
            CompositorFrameOutput::Clean => Ok(false),
            CompositorFrameOutput::FallbackFullScene(dl) => {
                self.enqueue_display_list(doc, kernel_id, kernel_arc, tex_id, revision, dl)?;
                Ok(true)
            }
            CompositorFrameOutput::CompositorOnly(plan) => {
                self.in_flight.fetch_add(1, Ordering::AcqRel);
                if self
                    .tx
                    .send(UiRasterJob::CompositorOnly {
                        kernel_arc,
                        tex_id,
                        revision,
                        plan,
                    })
                    .is_err()
                {
                    self.in_flight.fetch_sub(1, Ordering::Release);
                    return Err("UI raster worker thread stopped".to_owned());
                }
                Ok(true)
            }
            CompositorFrameOutput::RasterBatches(batches) => {
                if batches.is_empty() {
                    return Ok(false);
                }
                self.in_flight.fetch_add(1, Ordering::AcqRel);
                if self
                    .tx
                    .send(UiRasterJob::PaintCompositorBatches {
                        doc,
                        kernel_id,
                        kernel_arc,
                        tex_id,
                        revision,
                        batches,
                    })
                    .is_err()
                {
                    self.in_flight.fetch_sub(1, Ordering::Release);
                    return Err("UI raster worker thread stopped".to_owned());
                }
                Ok(true)
            }
        }
    }

    pub fn forget_doc(&self, doc: u64) {
        self.doc_seqs.lock().remove(&doc);
        self.in_flight.fetch_add(1, Ordering::AcqRel);
        if self.tx.send(UiRasterJob::ForgetDoc { doc }).is_err() {
            self.in_flight.fetch_sub(1, Ordering::Release);
        }
    }

    pub fn sync_barrier(&self) {
        if self.in_flight.load(Ordering::Acquire) == 0 {
            return;
        }
        let (reply, rx) = mpsc::sync_channel(1);
        if self.tx.send(UiRasterJob::SyncBarrier { reply }).is_ok() {
            let _ = rx.recv();
        }
    }
}

#[cfg(all(feature = "ui", feature = "render"))]
static UI_RASTER_WORKER: OnceLock<UiRasterWorker> = OnceLock::new();

#[cfg(all(feature = "ui", feature = "render"))]
pub fn ui_raster_worker() -> &'static UiRasterWorker {
    UI_RASTER_WORKER.get_or_init(UiRasterWorker::new)
}

#[cfg(all(test, feature = "ui", feature = "render"))]
#[path = "ui_compositor_adversarial_tests.rs"]
mod ui_compositor_adversarial_tests;
