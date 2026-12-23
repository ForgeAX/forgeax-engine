//! WeChat links the existing document and renderer into one wasm-bindgen module.
//! Only handles cross JS. Vello scenes, images and the device stay in Rust.
use forgeax_render_kernel_wgpu::{PendingVelloGpuUi, UiBackdropBlurRect};
pub use forgeax_ui_blitz::UiDocument;
use forgeax_ui_blitz::vello_gpu::{Resources, Scene};
pub use render_wasm::*;
use std::sync::mpsc::{Receiver, Sender, channel};
use wasm_bindgen::prelude::*;

/// The native renderer returns a scene after encoding. The single-threaded
/// host must never block waiting for an earlier frame or another worker.
#[wasm_bindgen]
pub struct BlitzPainter {
    recycle: Sender<(Scene, Resources)>,
    returned: Receiver<(Scene, Resources)>,
}

#[wasm_bindgen]
impl BlitzPainter {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        let (recycle, returned) = channel();
        Self { recycle, returned }
    }

    pub fn paint(
        &mut self,
        kernel: &mut WasmWgpuRenderKernel,
        document: &mut UiDocument,
        target: u32,
        reset: bool,
    ) -> Result<bool, JsValue> {
        if reset {
            document.reset_gpu_image_cache();
        }
        if !document.is_dirty() {
            return Ok(false);
        }
        let (width, height) = (document.viewport_width(), document.viewport_height());
        let executor = kernel.ui_executor();
        let (mut scene, mut resources) = match self.returned.try_recv() {
            Ok((mut scene, resources)) => {
                scene.reset_and_resize(width as u16, height as u16);
                (scene, resources)
            }
            Err(_) => executor
                .init_vello_gpu_pool(width, height, 1)
                .pop()
                .ok_or_else(|| JsValue::from_str("Blitz scene allocation failed"))?,
        };
        let Some(images) = document.paint_vello_gpu(&mut scene, &mut resources, false)? else {
            let _ = self.recycle.send((scene, resources));
            return Ok(false);
        };
        executor.queue_vello_gpu_ui(PendingVelloGpuUi {
            tex_id: target,
            width,
            height,
            reallocated: false,
            scene,
            resources,
            ext_images: images
                .bitmaps
                .into_iter()
                .map(|im| (im.id, im.blob_id, im.width, im.height, im.rgba))
                .collect(),
            canvas_textures: images.canvas_textures,
            backdrop_blur_rects: images
                .backdrop_blur_rects
                .into_iter()
                .map(|r| UiBackdropBlurRect {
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
            recycle_tx: self.recycle.clone(),
        });
        Ok(true)
    }
}
