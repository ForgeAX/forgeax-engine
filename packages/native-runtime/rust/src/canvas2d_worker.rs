//! Dedicated ordered background worker thread for `Canvas2D` command execution,
//! `vello_cpu` software rasterization, and async GPU dynamic-texture upload.
//!
//! Keeps `canvas2d_flush_commands` and `canvas2d_upload_to_kernel` off the V8 JS
//! main thread while preserving exact synchronous semantics via `sync_barrier()`
//! whenever a readback (`measureText`, `getImageData`, `encodePngDataUrl`,
//! `putImageData`, `sync_canvas_node`, or `dispose`) is requested.

#[cfg(feature = "canvas2d")]
use crate::abi_generated::{CANVAS2D_BATCH_MAGIC, CANVAS2D_BATCH_VERSION};
#[cfg(feature = "canvas2d")]
use crate::batch::canvas2d_batch::execute_canvas2d_batch;
#[cfg(all(feature = "canvas2d", feature = "render"))]
use crate::registry::KernelEntry;
#[cfg(feature = "canvas2d")]
use crate::registry::{registry, CanvasEntry};
#[cfg(feature = "canvas2d")]
use parking_lot::Mutex;
#[cfg(feature = "canvas2d")]
use std::collections::HashMap;
#[cfg(feature = "canvas2d")]
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
#[cfg(feature = "canvas2d")]
use std::sync::{mpsc, Arc, OnceLock};

#[cfg(feature = "canvas2d")]
enum Canvas2dJob {
    FlushCommands {
        canvas: u64,
        dst_arc: Arc<Mutex<CanvasEntry>>,
        cmd_bytes: Vec<u8>,
    },
    #[cfg(feature = "render")]
    UploadToKernel {
        canvas: u64,
        dst_arc: Arc<Mutex<CanvasEntry>>,
        kernel_arc: Arc<Mutex<KernelEntry>>,
        tex_id: u32,
        revision: u32,
        seq: u64,
        latest_seq: Arc<AtomicU64>,
    },
    ForgetCanvas {
        canvas: u64,
    },
    SyncBarrier {
        reply: mpsc::SyncSender<()>,
    },
}

#[cfg(feature = "canvas2d")]
struct CanvasMeta {
    logical_rev: u64,
    latest_upload_seq: Arc<AtomicU64>,
}

#[cfg(feature = "canvas2d")]
impl CanvasMeta {
    fn new() -> Self {
        Self {
            logical_rev: 1,
            latest_upload_seq: Arc::new(AtomicU64::new(0)),
        }
    }
}

#[cfg(feature = "canvas2d")]
pub struct Canvas2dWorker {
    tx: mpsc::Sender<Canvas2dJob>,
    in_flight: Arc<AtomicUsize>,
    meta: Mutex<HashMap<u64, CanvasMeta>>,
}

#[cfg(feature = "canvas2d")]
impl Canvas2dWorker {
    fn new() -> Self {
        let (tx, rx) = mpsc::channel::<Canvas2dJob>();
        let in_flight = Arc::new(AtomicUsize::new(0));
        let worker_in_flight = Arc::clone(&in_flight);

        let _ = std::thread::Builder::new()
            .name("forgeax-canvas2d".to_owned())
            .spawn(move || {
                #[cfg(feature = "render")]
                let mut uploaded_real_revs: HashMap<(u64, u32), u64> = HashMap::new();

                while let Ok(job) = rx.recv() {
                    match job {
                        Canvas2dJob::FlushCommands {
                            canvas,
                            dst_arc,
                            cmd_bytes,
                        } => {
                            let mut dst = dst_arc.lock();
                            let _ = execute_canvas2d_batch(
                                dst.ensure(),
                                &cmd_bytes,
                                |src_handle, f| {
                                    if src_handle == canvas {
                                        return Err(
                                            "drawImageCanvas self-draw handle recursion is unsupported"
                                                .to_owned(),
                                        );
                                    }
                                    let src_arc = registry().canvases.get(src_handle)?;
                                    let mut src = src_arc.lock();
                                    f(src.ensure());
                                    Ok(())
                                },
                            );
                            drop(dst);
                            worker_in_flight.fetch_sub(1, Ordering::Release);
                        }
                        #[cfg(feature = "render")]
                        Canvas2dJob::UploadToKernel {
                            canvas,
                            dst_arc,
                            kernel_arc,
                            tex_id,
                            revision,
                            seq,
                            latest_seq,
                        } => {
                            if seq >= latest_seq.load(Ordering::Acquire) {
                                let mut c = dst_arc.lock();
                                let real_rev = c.ensure().revision();
                                let already_uploaded =
                                    uploaded_real_revs.get(&(canvas, tex_id)) == Some(&real_rev);
                                if !already_uploaded {
                                    let (w, h, snap_rev, bytes) =
                                        c.ensure().snapshot_premultiplied_rgba();
                                    drop(c);
                                    uploaded_real_revs.insert((canvas, tex_id), snap_rev);
                                    let k = kernel_arc.lock();
                                    if let Ok(rt) = k.rt() {
                                        let _ = rt.upload_dynamic_texture_async(
                                            tex_id, revision, w, h, bytes,
                                        );
                                    }
                                }
                            }
                            worker_in_flight.fetch_sub(1, Ordering::Release);
                        }
                        Canvas2dJob::ForgetCanvas { canvas } => {
                            #[cfg(feature = "render")]
                            uploaded_real_revs.retain(|&(cid, _), _| cid != canvas);
                            worker_in_flight.fetch_sub(1, Ordering::Release);
                        }
                        Canvas2dJob::SyncBarrier { reply } => {
                            let _ = reply.send(());
                        }
                    }
                }
            });

        Self {
            tx,
            in_flight,
            meta: Mutex::new(HashMap::new()),
        }
    }

    pub fn register_canvas(&self, canvas: u64) {
        self.meta.lock().insert(canvas, CanvasMeta::new());
    }

    pub fn logical_rev(&self, canvas: u64) -> u64 {
        self.meta
            .lock()
            .get(&canvas)
            .map_or(1, |m| m.logical_rev)
    }

    pub fn bump_logical_rev(&self, canvas: u64) -> u64 {
        let mut guard = self.meta.lock();
        let entry = guard.entry(canvas).or_insert_with(CanvasMeta::new);
        entry.logical_rev = entry.logical_rev.wrapping_add(1).max(1);
        entry.logical_rev
    }

    pub fn enqueue_flush(
        &self,
        canvas: u64,
        dst_arc: Arc<Mutex<CanvasEntry>>,
        cmd_bytes: &[u8],
    ) -> Result<u64, String> {
        if cmd_bytes.is_empty() {
            return Ok(self.logical_rev(canvas));
        }
        if cmd_bytes.len() < 9 {
            return Err("invalid Canvas2D batch header: truncated".to_owned());
        }
        if cmd_bytes[0..4] != CANVAS2D_BATCH_MAGIC {
            return Err(format!(
                "invalid Canvas2D batch magic: {:?}",
                &cmd_bytes[0..4]
            ));
        }
        if cmd_bytes[4] != CANVAS2D_BATCH_VERSION {
            return Err(format!(
                "unsupported Canvas2D batch version: {}",
                cmd_bytes[4]
            ));
        }
        let next_rev = self.bump_logical_rev(canvas);
        self.in_flight.fetch_add(1, Ordering::AcqRel);
        if self
            .tx
            .send(Canvas2dJob::FlushCommands {
                canvas,
                dst_arc,
                cmd_bytes: cmd_bytes.to_vec(),
            })
            .is_err()
        {
            self.in_flight.fetch_sub(1, Ordering::Release);
            return Err("Canvas2D worker thread stopped".to_owned());
        }
        Ok(next_rev)
    }

    #[cfg(feature = "render")]
    pub fn enqueue_upload(
        &self,
        canvas: u64,
        dst_arc: Arc<Mutex<CanvasEntry>>,
        kernel_arc: Arc<Mutex<KernelEntry>>,
        tex_id: u32,
        revision: u32,
        last_uploaded_rev: u64,
    ) -> Result<u64, String> {
        let (cur_rev, seq, latest_seq) = {
            let mut guard = self.meta.lock();
            let entry = guard.entry(canvas).or_insert_with(CanvasMeta::new);
            if entry.logical_rev == last_uploaded_rev {
                return Ok(last_uploaded_rev);
            }
            let seq = entry.latest_upload_seq.fetch_add(1, Ordering::AcqRel) + 1;
            (entry.logical_rev, seq, Arc::clone(&entry.latest_upload_seq))
        };
        self.in_flight.fetch_add(1, Ordering::AcqRel);
        if self
            .tx
            .send(Canvas2dJob::UploadToKernel {
                canvas,
                dst_arc,
                kernel_arc,
                tex_id,
                revision,
                seq,
                latest_seq,
            })
            .is_err()
        {
            self.in_flight.fetch_sub(1, Ordering::Release);
            return Err("Canvas2D worker thread stopped".to_owned());
        }
        Ok(cur_rev)
    }

    pub fn forget_canvas(&self, canvas: u64) {
        self.sync_barrier();
        self.meta.lock().remove(&canvas);
        self.in_flight.fetch_add(1, Ordering::AcqRel);
        if self
            .tx
            .send(Canvas2dJob::ForgetCanvas { canvas })
            .is_err()
        {
            self.in_flight.fetch_sub(1, Ordering::Release);
        }
    }

    pub fn sync_barrier(&self) {
        if self.in_flight.load(Ordering::Acquire) == 0 {
            return;
        }
        let (reply, rx) = mpsc::sync_channel(1);
        if self.tx.send(Canvas2dJob::SyncBarrier { reply }).is_ok() {
            let _ = rx.recv();
        }
    }
}

#[cfg(feature = "canvas2d")]
static CANVAS2D_WORKER: OnceLock<Canvas2dWorker> = OnceLock::new();

#[cfg(feature = "canvas2d")]
pub fn canvas2d_worker() -> &'static Canvas2dWorker {
    CANVAS2D_WORKER.get_or_init(Canvas2dWorker::new)
}
