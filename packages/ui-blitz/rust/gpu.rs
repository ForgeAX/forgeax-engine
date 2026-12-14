//! AnyRender paint semantics projected into Vello's CPU preparation only.
//! GPU resources and command submission remain in the Engine Renderer.
use anyrender::filters::{EdgeMode, FilterEffect, FilterId, FilterInput};
use anyrender::{Filter, Glyph, NormalizedCoord, Paint, PaintRef, PaintScene, RenderContext};
use glifo::FontEmbolden;
use std::sync::Arc;
#[cfg(feature = "gpu-wgpu")]
use vello_common::kurbo::{BezPath, RoundedRect};
use vello_common::{
    filter_effects::{Filter as VelloFilter, FilterPrimitive},
    geometry::RectU16,
    kurbo::{Affine, Diagonal2, Rect, Shape, Stroke},
    paint::{ImageSource, PaintType},
    peniko::{BlendMode, Color, Fill, FontData, ImageBrush, StyleRef},
};
use vello_gpu::{
    Scene,
    portable::{Frame, Preparation},
};

enum LayerKind {
    Layer,
    Clip,
}

pub struct GpuPainter {
    scene: Scene,
    preparation: Preparation,
    layers: Vec<LayerKind>,
    failure: Option<String>,
}

#[cfg_attr(not(any(feature = "wasm", test)), allow(dead_code))]
impl GpuPainter {
    pub fn new(width: u32, height: u32) -> Result<Self, String> {
        Ok(Self {
            scene: Scene::new(width as u16, height as u16),
            preparation: Preparation::new(4096)?,
            layers: Vec::new(),
            failure: None,
        })
    }

    pub fn begin(&mut self, width: u32, height: u32) {
        self.scene.reset_and_resize(width as u16, height as u16);
        self.preparation.begin();
        self.layers.clear();
        self.failure = None;
    }

    pub fn finish(&mut self) -> Result<Frame, String> {
        if let Some(failure) = self.failure.take() {
            return Err(failure);
        }
        if !self.layers.is_empty() {
            return Err("ui-gpu-layer: unbalanced paint layers".into());
        }
        self.preparation.prepare(&mut self.scene)
    }

    fn fail(&mut self, message: impl Into<String>) {
        if self.failure.is_none() {
            self.failure = Some(message.into());
        }
    }

    fn paint(&mut self, paint: PaintRef<'_>) -> PaintType {
        match paint {
            Paint::Solid(color) => PaintType::Solid(color),
            Paint::Gradient(gradient) => PaintType::Gradient(gradient.clone()),
            Paint::Image(image) => match self.preparation.image(image.image) {
                Ok(id) => PaintType::Image(ImageBrush {
                    image: ImageSource::external_texture(
                        id,
                        RectU16::new(0, 0, image.image.width as u16, image.image.height as u16),
                        true,
                    ),
                    sampler: image.sampler,
                }),
                Err(error) => {
                    self.fail(error);
                    PaintType::Solid(Color::TRANSPARENT)
                }
            },
            Paint::Resource(_) | Paint::Custom(_) => {
                self.fail("ui-gpu-paint: renderer-specific resources are not portable UI paint");
                PaintType::Solid(Color::TRANSPARENT)
            }
        }
    }
}

impl RenderContext for GpuPainter {}

impl PaintScene for GpuPainter {
    fn reset(&mut self) {
        self.scene.reset();
        self.layers.clear();
    }

    fn push_layer(
        &mut self,
        fill: Fill,
        blend: impl Into<BlendMode>,
        alpha: f32,
        transform: Affine,
        clip: &impl Shape,
        filter: Option<Arc<Filter>>,
        backdrop_filter: Option<Arc<Filter>>,
    ) {
        if backdrop_filter.is_some() {
            self.fail("ui-gpu-filter: native UI does not admit backdrop filters");
        }
        let filter = match filter.as_deref().map(convert_filter).transpose() {
            Ok(value) => value.flatten(),
            Err(error) => {
                self.fail(error);
                None
            }
        };
        self.scene.set_transform(transform);
        self.scene.set_fill_rule(fill);
        self.scene.push_clip_path(&clip.into_path(0.1));
        self.scene
            .push_layer(None, Some(blend.into()), Some(alpha), None, filter);
        self.layers.push(LayerKind::Layer);
    }

    fn push_clip_layer(&mut self, fill: Fill, transform: Affine, clip: &impl Shape) {
        self.scene.set_transform(transform);
        self.scene.set_fill_rule(fill);
        self.scene.push_clip_path(&clip.into_path(0.1));
        self.layers.push(LayerKind::Clip);
    }

    fn pop_layer(&mut self) {
        match self.layers.pop() {
            Some(LayerKind::Layer) => {
                self.scene.pop_layer();
                self.scene.pop_clip();
            }
            Some(LayerKind::Clip) => self.scene.pop_clip(),
            None => self.fail("ui-gpu-layer: pop without a matching layer"),
        }
    }

    fn stroke<'a>(
        &mut self,
        style: &Stroke,
        transform: Affine,
        paint: impl Into<PaintRef<'a>>,
        brush_transform: Option<Affine>,
        shape: &impl Shape,
    ) {
        let paint = self.paint(paint.into());
        self.scene.set_transform(transform);
        self.scene.set_stroke(style.clone());
        self.scene.set_paint(paint);
        self.scene
            .set_paint_transform(brush_transform.unwrap_or(Affine::IDENTITY));
        self.scene.stroke_path(&shape.into_path(0.1));
    }

    fn fill<'a>(
        &mut self,
        fill: Fill,
        transform: Affine,
        paint: impl Into<PaintRef<'a>>,
        brush_transform: Option<Affine>,
        shape: &impl Shape,
    ) {
        let paint = self.paint(paint.into());
        self.scene.set_transform(transform);
        self.scene.set_fill_rule(fill);
        self.scene.set_paint(paint);
        self.scene
            .set_paint_transform(brush_transform.unwrap_or(Affine::IDENTITY));
        self.scene.fill_path(&shape.into_path(0.1));
    }

    fn draw_glyphs<'a, 's: 'a>(
        &'a mut self,
        font: &'a FontData,
        font_size: f32,
        hint: bool,
        normalized_coords: &'a [NormalizedCoord],
        embolden: vello_common::kurbo::Vec2,
        style: impl Into<StyleRef<'a>>,
        paint: impl Into<PaintRef<'a>>,
        brush_alpha: f32,
        transform: Affine,
        glyph_transform: Option<Affine>,
        glyphs: impl Iterator<Item = Glyph> + Clone,
    ) {
        let paint = self.paint(paint.into());
        self.scene.set_paint(paint);
        self.scene.reset_paint_transform();
        self.scene.set_transform(transform);
        if brush_alpha != 1.0 {
            self.scene.push_opacity_layer(brush_alpha);
        }
        let style: StyleRef<'a> = style.into();
        let result = match style {
            StyleRef::Fill(fill) => {
                self.scene.set_fill_rule(fill);
                self.scene
                    .glyph_run(&mut self.preparation.resources, font)
                    .font_size(font_size)
                    .hint(hint)
                    .normalized_coords(normalized_coords)
                    .font_embolden(FontEmbolden::new(Diagonal2::new(embolden.x, embolden.y)))
                    .glyph_transform(glyph_transform.unwrap_or_default())
                    .fill_glyphs(glyphs.map(|g| glifo::Glyph {
                        id: g.id,
                        x: g.x,
                        y: g.y,
                    }))
            }
            StyleRef::Stroke(stroke) => {
                self.scene.set_stroke(stroke.clone());
                self.scene
                    .glyph_run(&mut self.preparation.resources, font)
                    .font_size(font_size)
                    .hint(hint)
                    .normalized_coords(normalized_coords)
                    .glyph_transform(glyph_transform.unwrap_or_default())
                    .stroke_glyphs(glyphs.map(|g| glifo::Glyph {
                        id: g.id,
                        x: g.x,
                        y: g.y,
                    }))
            }
        };
        if brush_alpha != 1.0 {
            self.scene.pop_layer();
        }
        if let Err(error) = result {
            self.fail(format!("ui-gpu-glyph: {error:?}"));
        }
    }

    fn draw_box_shadow(
        &mut self,
        transform: Affine,
        rect: Rect,
        color: Color,
        radius: f64,
        std_dev: f64,
    ) {
        self.scene.set_transform(transform);
        self.scene.set_paint(PaintType::Solid(color));
        self.scene.reset_paint_transform();
        self.scene
            .fill_blurred_rounded_rect(&rect, radius as f32, std_dev as f32, false);
    }
}

// Vello's filter pass accepts one primitive. A sequence of 4x5 affine color
// matrices can be collapsed into a single ColorMatrix without losing per-step
// clamping whenever every intermediate result stays within [0, 1] for all inputs
// in [0, 1]^4 (e.g. `grayscale(1) brightness(0.58)`, `invert(1) opacity(0.8)`).
fn color_matrix_stays_in_unit_cube(matrix: &[f32; 20]) -> bool {
    const EPS: f32 = 1e-4;
    for row in 0..4 {
        let base = row * 5;
        let bias = matrix[base + 4];
        let mut min_val = bias;
        let mut max_val = bias;
        for col in 0..4 {
            let v = matrix[base + col];
            if !v.is_finite() {
                return false;
            }
            if v < 0.0 {
                min_val += v;
            } else {
                max_val += v;
            }
        }
        if !min_val.is_finite() || !max_val.is_finite() || min_val < -EPS || max_val > 1.0 + EPS {
            return false;
        }
    }
    true
}

fn compose_color_matrices(next: &[f32; 20], acc: &[f32; 20]) -> [f32; 20] {
    let mut out = [0.0f32; 20];
    for row in 0..4 {
        let r = row * 5;
        for col in 0..4 {
            out[r + col] = next[r] * acc[col]
                + next[r + 1] * acc[5 + col]
                + next[r + 2] * acc[10 + col]
                + next[r + 3] * acc[15 + col];
        }
        out[r + 4] = next[r + 4]
            + next[r] * acc[4]
            + next[r + 1] * acc[9]
            + next[r + 2] * acc[14]
            + next[r + 3] * acc[19];
    }
    out
}

fn combine_attenuation_filters(filter: &Filter) -> Option<FilterPrimitive> {
    let nodes = filter.nodes();
    if nodes.is_empty() || usize::from(filter.output().0) + 1 != nodes.len() {
        return None;
    }
    let mut acc = [
        1.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 1.0, 0.0,
    ];
    for (index, node) in nodes.iter().enumerate() {
        let previous = index.checked_sub(1).map(|i| FilterInput::Result(FilterId(i as u16)));
        if node.inputs.primary != previous || node.inputs.secondary.is_some() {
            return None;
        }
        let FilterEffect::ColorMatrix(matrix) = &node.effect else {
            return None;
        };
        // Every step except the final output is followed by a CSS [0, 1] clamp;
        // folding it into a single matrix is exact iff the accumulated matrix cannot
        // exceed [0, 1] for any input in [0, 1]^4.
        acc = compose_color_matrices(&matrix.0, &acc);
        if index + 1 < nodes.len() && !color_matrix_stays_in_unit_cube(&acc) {
            return None;
        }
    }
    Some(FilterPrimitive::ColorMatrix { matrix: acc })
}

pub(crate) fn convert_filter(filter: &Filter) -> Result<Option<VelloFilter>, String> {
    let nodes = filter.nodes();
    if nodes.is_empty() {
        return Ok(None);
    }
    if nodes.len() != 1 {
        return combine_attenuation_filters(filter)
            .map(|primitive| Some(VelloFilter::from_primitive(primitive)))
            .ok_or_else(|| "ui-gpu-filter: unsupported filter chain".into());
    }
    let primitive = match &nodes[0].effect {
        FilterEffect::Flood(color) => FilterPrimitive::Flood { color: *color },
        FilterEffect::GaussianBlur(blur) => FilterPrimitive::GaussianBlur {
            std_deviation: blur.std_deviation,
            edge_mode: convert_edge(blur.edge_mode),
        },
        FilterEffect::DropShadow(shadow) => FilterPrimitive::DropShadow {
            dx: shadow.dx,
            dy: shadow.dy,
            std_deviation: shadow.std_deviation,
            color: shadow.color,
            edge_mode: convert_edge(shadow.edge_mode),
        },
        FilterEffect::Offset(offset) => FilterPrimitive::Offset {
            dx: offset.x as f32,
            dy: offset.y as f32,
        },
        FilterEffect::ColorMatrix(matrix) => FilterPrimitive::ColorMatrix { matrix: matrix.0 },
        _ => return Err("ui-gpu-filter: filter primitive is outside the native UI profile".into()),
    };
    Ok(Some(VelloFilter::from_primitive(primitive)))
}

fn convert_edge(edge: EdgeMode) -> vello_common::filter_effects::EdgeMode {
    use vello_common::filter_effects::EdgeMode as VelloEdge;
    match edge {
        EdgeMode::Duplicate => VelloEdge::Duplicate,
        EdgeMode::Wrap => VelloEdge::Wrap,
        EdgeMode::Mirror => VelloEdge::Mirror,
        EdgeMode::None => VelloEdge::None,
    }
}

/// External image pixels referenced by a `vello_gpu::Scene` during native GPU UI painting.
/// `blob_id` uniquely identifies the backing `peniko::Blob` so the GPU executor can skip
/// redundant `queue.write_texture` uploads when an image or `<canvas>` has not changed.
#[cfg(feature = "gpu-wgpu")]
#[derive(Debug, Clone)]
pub struct DirectGpuImage {
    pub id: u32,
    pub blob_id: u64,
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Decoupled screen-space backdrop blur region extracted from a CSS `backdrop-filter` layer.
///
/// Executed directly against the live 3D render target inside `kernel-wgpu` right before
/// `ui-composite` draws the cached Vello UI texture on top, eliminating per-frame full-screen
/// Vello vector re-rasterization when the UI itself is unchanged.
#[cfg(feature = "gpu-wgpu")]
#[derive(Debug, Clone, PartialEq)]
pub struct DirectGpuBackdropBlurRect {
    pub x0: f32,
    pub y0: f32,
    pub x1: f32,
    pub y1: f32,
    pub clip_x0: f32,
    pub clip_y0: f32,
    pub clip_x1: f32,
    pub clip_y1: f32,
    /// Corner radii in physical pixels: `[top_left, top_right, bottom_right, bottom_left]`.
    pub radii: [f32; 4],
    /// Gaussian blur standard deviation in physical pixels.
    pub std_deviation: f32,
    /// Layer opacity in `(0, 1]`.
    pub opacity: f32,
    /// Linear 3x4 RGB color matrix rows `[r, g, b, bias]` applied after blur.
    pub color_matrix_rows: [[f32; 4]; 3],
}

#[cfg(feature = "gpu-wgpu")]
pub struct DirectGpuImages {
    pub bitmaps: Vec<DirectGpuImage>,
    pub canvas_textures: Vec<u32>,
    pub backdrop_blur_rects: Vec<DirectGpuBackdropBlurRect>,
    pub fingerprint: u64,
}

#[cfg(feature = "gpu-wgpu")]
#[inline]
pub(crate) fn fp_mix(fp: &mut u64, v: u64) {
    *fp = (*fp ^ v).wrapping_mul(0x100000001B3);
}

#[cfg(feature = "gpu-wgpu")]
#[inline]
pub(crate) fn fp_affine(fp: &mut u64, a: Affine) {
    for c in a.as_coeffs() {
        fp_mix(fp, c.to_bits());
    }
}

#[cfg(feature = "gpu-wgpu")]
#[inline]
pub(crate) fn fp_rect(fp: &mut u64, r: Rect) {
    fp_mix(fp, r.x0.to_bits());
    fp_mix(fp, r.y0.to_bits());
    fp_mix(fp, r.x1.to_bits());
    fp_mix(fp, r.y1.to_bits());
}

#[cfg(feature = "gpu-wgpu")]
pub(crate) fn fp_paint_ref(fp: &mut u64, paint: &PaintRef<'_>) {
    match paint {
        Paint::Solid(c) => {
            fp_mix(fp, 0x11);
            for ch in c.components {
                fp_mix(fp, u64::from(ch.to_bits()));
            }
        }
        Paint::Gradient(g) => {
            fp_mix(fp, 0x22);
            fp_mix(fp, g.stops.len() as u64);
            for s in g.stops.iter() {
                fp_mix(fp, u64::from(s.offset.to_bits()));
                for ch in s.color.components {
                    fp_mix(fp, u64::from(ch.to_bits()));
                }
            }
        }
        Paint::Image(im) => {
            fp_mix(fp, 0x33);
            fp_mix(fp, im.image.data.id());
            fp_mix(fp, (u64::from(im.image.width) << 32) | u64::from(im.image.height));
        }
        Paint::Custom(_) => fp_mix(fp, 0x44),
        Paint::Resource(_) => fp_mix(fp, 0x55),
    }
}

/// Persistent `blob_id -> (TextureId, width, height)` registry retained across frames on
/// `UiDocument` so repeated dirty UI paints never re-premultiply or copy unchanged HUD images.
#[cfg(feature = "gpu-wgpu")]
#[derive(Default)]
pub struct DirectGpuImageCache {
    by_blob: std::collections::HashMap<u64, (u32, u32, u32)>,
    next_id: u32,
}

#[cfg(feature = "gpu-wgpu")]
impl DirectGpuImageCache {
    pub fn new() -> Self {
        Self {
            by_blob: std::collections::HashMap::new(),
            next_id: 1,
        }
    }

    pub fn clear(&mut self) {
        self.by_blob.clear();
        self.next_id = 1;
    }

    /// Looks up or allocates a stable texture slot for `(blob_id, width, height)`.
    /// Returns `(slot_id, already_uploaded)`.
    pub fn resolve(&mut self, blob_id: u64, width: u32, height: u32) -> (u32, bool) {
        if blob_id != 0 {
            if let Some(&(id, w, h)) = self.by_blob.get(&blob_id) {
                if w == width && h == height {
                    return (id, true);
                }
            }
        }
        let id = self.next_id.max(1);
        self.next_id = id.saturating_add(1).max(1);
        if blob_id != 0 {
            self.by_blob.insert(blob_id, (id, width, height));
        }
        (id, false)
    }
}

/// Direct native `vello_gpu::Scene` painter that feeds directly into a wgpu `vello_gpu::Renderer`
/// without portable JSON/serde serialization or CPU pixel rasterization.
#[cfg(feature = "gpu-wgpu")]
pub struct DirectGpuPainter<'a> {
    scene: &'a mut Scene,
    resources: &'a mut vello_gpu::Resources,
    cache: &'a mut DirectGpuImageCache,
    images: Vec<DirectGpuImage>,
    emitted_ids: std::collections::HashSet<u32, FastIntBuildHasher>,
    canvas_textures: Vec<u32>,
    backdrop_blur_rects: Vec<DirectGpuBackdropBlurRect>,
    painted_rects: Vec<Rect>,
    painted_bounds: Option<Rect>,
    layers: Vec<LayerKind>,
    clip_stack: Vec<Option<Rect>>,
    path_scratch: vello_common::kurbo::BezPath,
    glyph_scratch: Vec<glifo::Glyph>,
    viewport_rect: Rect,
    backdrop: bool,
    fingerprint: u64,
}

#[cfg(feature = "gpu-wgpu")]
impl<'a> DirectGpuPainter<'a> {
    pub fn new(
        scene: &'a mut Scene,
        resources: &'a mut vello_gpu::Resources,
        cache: &'a mut DirectGpuImageCache,
        width: u32,
        height: u32,
        backdrop: bool,
    ) -> Self {
        scene.reset_and_resize(width as u16, height as u16);
        let mut fingerprint = 0xCBF29CE484222325u64;
        fp_mix(&mut fingerprint, (u64::from(width) << 32) | u64::from(height));
        fp_mix(&mut fingerprint, u64::from(backdrop));
        Self {
            scene,
            resources,
            cache,
            images: Vec::new(),
            emitted_ids: std::collections::HashSet::with_hasher(FastIntBuildHasher::default()),
            canvas_textures: Vec::new(),
            backdrop_blur_rects: Vec::new(),
            painted_rects: Vec::new(),
            painted_bounds: None,
            layers: Vec::new(),
            clip_stack: Vec::new(),
            path_scratch: vello_common::kurbo::BezPath::new(),
            glyph_scratch: Vec::with_capacity(64),
            viewport_rect: Rect::new(0.0, 0.0, f64::from(width), f64::from(height)),
            backdrop,
            fingerprint,
        }
    }

    pub fn finish(mut self) -> DirectGpuImages {
        while let Some(kind) = self.layers.pop() {
            match kind {
                LayerKind::Layer => {
                    self.scene.pop_layer();
                    self.scene.pop_clip();
                }
                LayerKind::Clip => self.scene.pop_clip(),
            }
        }
        self.clip_stack.clear();
        if self.scene.has_backdrop_filter() {
            self.scene.prepend_backdrop_image(vello_gpu::FRAME_BACKDROP_TEXTURE);
            fp_mix(&mut self.fingerprint, 0xBD01);
        }
        for br in &self.backdrop_blur_rects {
            fp_mix(&mut self.fingerprint, 0xBD02);
            for v in [
                br.x0,
                br.y0,
                br.x1,
                br.y1,
                br.clip_x0,
                br.clip_y0,
                br.clip_x1,
                br.clip_y1,
                br.radii[0],
                br.radii[1],
                br.radii[2],
                br.radii[3],
                br.std_deviation,
                br.opacity,
            ] {
                fp_mix(&mut self.fingerprint, u64::from(v.to_bits()));
            }
            for row in &br.color_matrix_rows {
                for &v in row {
                    fp_mix(&mut self.fingerprint, u64::from(v.to_bits()));
                }
            }
        }
        DirectGpuImages {
            bitmaps: self.images,
            canvas_textures: self.canvas_textures,
            backdrop_blur_rects: self.backdrop_blur_rects,
            fingerprint: self.fingerprint,
        }
    }

    fn paint_ref(&mut self, paint: PaintRef<'_>) -> PaintType {
        match paint {
            Paint::Solid(color) => PaintType::Solid(color),
            Paint::Gradient(gradient) => PaintType::Gradient(gradient.clone()),
            Paint::Image(image) => {
                let src = image.image;
                let key = src.data.id();
                let (id_num, already_uploaded) = self.cache.resolve(key, src.width, src.height);
                if self.emitted_ids.insert(id_num) {
                    if already_uploaded {
                        // GPU executor already owns this exact blob_id at `id_num`; skip CPU
                        // premultiplication and pixel allocation completely.
                        self.images.push(DirectGpuImage {
                            id: id_num,
                            blob_id: key,
                            width: src.width,
                            height: src.height,
                            rgba: Vec::new(),
                        });
                    } else if let ImageSource::Pixmap(pixmap) =
                        ImageSource::from_peniko_image_data(src)
                    {
                        self.images.push(DirectGpuImage {
                            id: id_num,
                            blob_id: key,
                            width: src.width,
                            height: src.height,
                            rgba: pixmap.data_as_u8_slice().to_vec(),
                        });
                    } else {
                        return PaintType::Solid(Color::TRANSPARENT);
                    }
                }
                PaintType::Image(ImageBrush {
                    image: ImageSource::external_texture(
                        vello_common::TextureId(u64::from(id_num)),
                        RectU16::new(0, 0, src.width as u16, src.height as u16),
                        true,
                    ),
                    sampler: image.sampler,
                })
            }
            Paint::Custom(custom) => {
                let Some(texture) = custom.downcast_ref::<blitz_paint::CanvasTexture>() else {
                    return PaintType::Solid(Color::TRANSPARENT);
                };
                let id = texture.id as u32;
                if !self.canvas_textures.contains(&id) {
                    self.canvas_textures.push(id);
                }
                PaintType::Image(ImageBrush {
                    image: ImageSource::external_texture(
                        vello_common::TextureId((1u64 << 32) | texture.id),
                        RectU16::new(0, 0, texture.width as u16, texture.height as u16),
                        true,
                    ),
                    sampler: Default::default(),
                })
            }
            Paint::Resource(_) => PaintType::Solid(Color::TRANSPARENT),
        }
    }
}

#[cfg(feature = "gpu-wgpu")]
impl RenderContext for DirectGpuPainter<'_> {}

#[cfg(feature = "gpu-wgpu")]
fn push_direct_gpu_layer(
    scene: &mut Scene,
    layers: &mut Vec<LayerKind>,
    path_scratch: &mut vello_common::kurbo::BezPath,
    fill: Fill,
    blend: BlendMode,
    alpha: f32,
    transform: Affine,
    clip: &impl Shape,
    filter: Option<Arc<Filter>>,
    backdrop: Option<VelloFilter>,
) {
    let vello_filter = filter
        .as_deref()
        .and_then(|f| convert_filter(f).ok().flatten());
    scene.set_transform(transform);
    scene.set_fill_rule(fill);
    if let Some(backdrop) = backdrop {
        path_scratch.truncate(0);
        path_scratch.extend(clip.path_elements(0.1));
        scene.push_clip_path(path_scratch);
        scene.push_backdrop_layer(path_scratch, blend, alpha, vello_filter, backdrop);
    } else {
        if let Some(rect) = clip.as_rect() {
            scene.push_clip_rect(&rect);
        } else {
            path_scratch.truncate(0);
            path_scratch.extend(clip.path_elements(0.1));
            scene.push_clip_path(path_scratch);
        }
        scene.push_layer(None, Some(blend), Some(alpha), None, vello_filter);
    }
    layers.push(LayerKind::Layer);
}

#[cfg(feature = "gpu-wgpu")]
pub(crate) fn transform_axis_aligned_rect(transform: Affine, rect: Rect) -> Option<(Rect, f32)> {
    let [a, b, c, d, tx, ty] = transform.as_coeffs();
    if b.abs() > 1e-4 || c.abs() > 1e-4 || a <= 1e-4 || d <= 1e-4 {
        return None;
    }
    let max_scale = a.max(d);
    if (a - d).abs() > 1e-3 * max_scale {
        return None;
    }
    let out = Rect::new(
        rect.x0 * a + tx,
        rect.y0 * d + ty,
        rect.x1 * a + tx,
        rect.y1 * d + ty,
    );
    if !out.x0.is_finite() || !out.y0.is_finite() || !out.x1.is_finite() || !out.y1.is_finite() {
        return None;
    }
    Some((out, ((a + d) * 0.5) as f32))
}

#[cfg(feature = "gpu-wgpu")]
pub(crate) fn extract_axis_aligned_rounded_rect(shape: &impl Shape) -> Option<(Rect, [f32; 4])> {
    if let Some(rect) = shape.as_rect() {
        if rect.width() > 0.5 && rect.height() > 0.5 {
            return Some((rect, [0.0; 4]));
        }
        return None;
    }
    if let Some(rr) = shape.as_rounded_rect() {
        let rect = rr.rect();
        if rect.width() > 0.5 && rect.height() > 0.5 {
            let rad = rr.radii();
            let max_r = (0.5 * rect.width().min(rect.height())) as f32;
            return Some((
                rect,
                [
                    (rad.top_left as f32).clamp(0.0, max_r),
                    (rad.top_right as f32).clamp(0.0, max_r),
                    (rad.bottom_right as f32).clamp(0.0, max_r),
                    (rad.bottom_left as f32).clamp(0.0, max_r),
                ],
            ));
        }
        return None;
    }
    let bbox = shape.bounding_box();
    if !bbox.x0.is_finite()
        || !bbox.y0.is_finite()
        || !bbox.x1.is_finite()
        || !bbox.y1.is_finite()
        || bbox.width() <= 0.5
        || bbox.height() <= 0.5
    {
        return None;
    }
    let eps = 0.5_f64;
    let in_bbox = |p: vello_common::kurbo::Point| {
        p.x >= bbox.x0 - eps
            && p.x <= bbox.x1 + eps
            && p.y >= bbox.y0 - eps
            && p.y <= bbox.y1 + eps
    };
    let same_edge = |a: vello_common::kurbo::Point, b: vello_common::kurbo::Point| {
        ((a.y - bbox.y0).abs() <= eps && (b.y - bbox.y0).abs() <= eps)
            || ((a.y - bbox.y1).abs() <= eps && (b.y - bbox.y1).abs() <= eps)
            || ((a.x - bbox.x0).abs() <= eps && (b.x - bbox.x0).abs() <= eps)
            || ((a.x - bbox.x1).abs() <= eps && (b.x - bbox.x1).abs() <= eps)
    };
    let in_chord_box = |a: vello_common::kurbo::Point,
                        b: vello_common::kurbo::Point,
                        c: vello_common::kurbo::Point| {
        let min_x = a.x.min(b.x) - eps;
        let max_x = a.x.max(b.x) + eps;
        let min_y = a.y.min(b.y) - eps;
        let max_y = a.y.max(b.y) + eps;
        c.x >= min_x && c.x <= max_x && c.y >= min_y && c.y <= max_y
    };

    let mut top_x: Option<(f64, f64)> = None;
    let mut bot_x: Option<(f64, f64)> = None;
    let mut left_y: Option<(f64, f64)> = None;
    let mut right_y: Option<(f64, f64)> = None;
    let update_range = |slot: &mut Option<(f64, f64)>, v: f64| {
        *slot = Some(match *slot {
            Some((lo, hi)) => (lo.min(v), hi.max(v)),
            None => (v, v),
        });
    };
    let mut record_pt = |p: vello_common::kurbo::Point| {
        if (p.y - bbox.y0).abs() <= eps {
            update_range(&mut top_x, p.x);
        }
        if (p.y - bbox.y1).abs() <= eps {
            update_range(&mut bot_x, p.x);
        }
        if (p.x - bbox.x0).abs() <= eps {
            update_range(&mut left_y, p.y);
        }
        if (p.x - bbox.x1).abs() <= eps {
            update_range(&mut right_y, p.y);
        }
    };

    let mut subpaths = 0usize;
    let mut start_pt = None;
    let mut cur_pt = None;
    for el in shape.path_elements(0.1) {
        match el {
            vello_common::kurbo::PathEl::MoveTo(p) => {
                subpaths += 1;
                if subpaths > 1 || !in_bbox(p) {
                    return None;
                }
                start_pt = Some(p);
                cur_pt = Some(p);
                record_pt(p);
            }
            vello_common::kurbo::PathEl::LineTo(p) => {
                let prev = cur_pt?;
                if !in_bbox(p) {
                    return None;
                }
                if prev.distance(p) > 0.25 && !same_edge(prev, p) {
                    return None;
                }
                cur_pt = Some(p);
                record_pt(p);
            }
            vello_common::kurbo::PathEl::QuadTo(c1, p) => {
                let prev = cur_pt?;
                if !in_bbox(c1) || !in_bbox(p) || !in_chord_box(prev, p, c1) {
                    return None;
                }
                cur_pt = Some(p);
                record_pt(p);
            }
            vello_common::kurbo::PathEl::CurveTo(c1, c2, p) => {
                let prev = cur_pt?;
                if !in_bbox(c1)
                    || !in_bbox(c2)
                    || !in_bbox(p)
                    || !in_chord_box(prev, p, c1)
                    || !in_chord_box(prev, p, c2)
                {
                    return None;
                }
                cur_pt = Some(p);
                record_pt(p);
            }
            vello_common::kurbo::PathEl::ClosePath => {
                if let (Some(prev), Some(st)) = (cur_pt, start_pt) {
                    if prev.distance(st) > 0.25 && !same_edge(prev, st) {
                        return None;
                    }
                }
                cur_pt = start_pt;
            }
        }
    }
    if subpaths != 1 {
        return None;
    }
    if let (Some(prev), Some(st)) = (cur_pt, start_pt) {
        if prev.distance(st) > 0.25 && !same_edge(prev, st) {
            return None;
        }
    }
    let (top_lo, top_hi) = top_x?;
    let (bot_lo, bot_hi) = bot_x?;
    let (left_lo, left_hi) = left_y?;
    let (right_lo, right_hi) = right_y?;

    let corners = [
        ((top_lo - bbox.x0).max(0.0), (left_lo - bbox.y0).max(0.0)),
        ((bbox.x1 - top_hi).max(0.0), (right_lo - bbox.y0).max(0.0)),
        ((bbox.x1 - bot_hi).max(0.0), (bbox.y1 - right_hi).max(0.0)),
        ((bot_lo - bbox.x0).max(0.0), (bbox.y1 - left_hi).max(0.0)),
    ];
    let max_r = (0.5 * bbox.width().min(bbox.height())) as f32;
    let mut radii = [0.0_f32; 4];
    for (dst, (rx, ry)) in radii.iter_mut().zip(corners) {
        if (rx - ry).abs() > 1.5 {
            return None;
        }
        *dst = (((rx + ry) * 0.5) as f32).clamp(0.0, max_r);
    }
    Some((bbox, radii))
}

#[cfg(feature = "gpu-wgpu")]
pub(crate) fn extract_decoupled_backdrop_filter(filter: &Filter) -> Option<(f32, [[f32; 4]; 3])> {
    let nodes = filter.nodes();
    if nodes.is_empty() || usize::from(filter.output().0) + 1 != nodes.len() {
        return None;
    }
    let mut sigma_sq = 0.0_f32;
    let mut has_blur = false;
    let mut cm = [
        [1.0_f32, 0.0, 0.0, 0.0],
        [0.0_f32, 1.0, 0.0, 0.0],
        [0.0_f32, 0.0, 1.0, 0.0],
    ];
    for (index, node) in nodes.iter().enumerate() {
        let previous = index.checked_sub(1).map(|i| FilterInput::Result(FilterId(i as u16)));
        if node.inputs.primary != previous || node.inputs.secondary.is_some() {
            return None;
        }
        match &node.effect {
            FilterEffect::GaussianBlur(blur) => {
                if !matches!(blur.edge_mode, EdgeMode::None | EdgeMode::Duplicate)
                    || !blur.std_deviation.is_finite()
                {
                    return None;
                }
                if blur.std_deviation > 0.0 {
                    sigma_sq += blur.std_deviation * blur.std_deviation;
                    has_blur = true;
                }
            }
            FilterEffect::ColorMatrix(mat) => {
                let m = mat.0;
                // Preserve alpha channel untouched and disallow RGB-from-alpha coupling.
                if m[3].abs() > 1e-5
                    || m[8].abs() > 1e-5
                    || m[13].abs() > 1e-5
                    || m[15].abs() > 1e-5
                    || m[16].abs() > 1e-5
                    || m[17].abs() > 1e-5
                    || (m[18] - 1.0).abs() > 1e-5
                    || m[19].abs() > 1e-5
                {
                    return None;
                }
                let next_rows = [
                    [m[0], m[1], m[2], m[4]],
                    [m[5], m[6], m[7], m[9]],
                    [m[10], m[11], m[12], m[14]],
                ];
                let mut composed = [[0.0_f32; 4]; 3];
                for r in 0..3 {
                    for c in 0..3 {
                        composed[r][c] = next_rows[r][0] * cm[0][c]
                            + next_rows[r][1] * cm[1][c]
                            + next_rows[r][2] * cm[2][c];
                    }
                    composed[r][3] = next_rows[r][0] * cm[0][3]
                        + next_rows[r][1] * cm[1][3]
                        + next_rows[r][2] * cm[2][3]
                        + next_rows[r][3];
                }
                cm = composed;
            }
            _ => return None,
        }
    }
    if !has_blur {
        return None;
    }
    Some((sigma_sq.sqrt(), cm))
}

#[cfg(feature = "gpu-wgpu")]
pub(crate) fn extract_axis_aligned_clip_rect(transform: Affine, clip: &impl Shape) -> Option<Rect> {
    if let Some(rect) = clip.as_rect() {
        return transform_axis_aligned_rect(transform, rect).map(|(sr, _)| sr);
    }
    let bbox = clip.bounding_box();
    if bbox.width() <= 0.5 || bbox.height() <= 0.5 {
        return transform_axis_aligned_rect(transform, bbox).map(|(sr, _)| sr);
    }
    let (rect, radii) = extract_axis_aligned_rounded_rect(clip)?;
    if radii.iter().any(|&r| r > 0.5) {
        return None;
    }
    transform_axis_aligned_rect(transform, rect).map(|(sr, _)| sr)
}

#[cfg(feature = "gpu-wgpu")]
pub(crate) fn paint_ref_is_visible(paint: &PaintRef<'_>) -> bool {
    match paint {
        PaintRef::Solid(color) => color.components[3] > 0.0,
        _ => true,
    }
}

#[cfg(feature = "gpu-wgpu")]
pub(crate) fn transform_bbox(transform: Affine, bbox: Rect) -> Rect {
    let corners = [
        transform * vello_common::kurbo::Point::new(bbox.x0, bbox.y0),
        transform * vello_common::kurbo::Point::new(bbox.x1, bbox.y0),
        transform * vello_common::kurbo::Point::new(bbox.x0, bbox.y1),
        transform * vello_common::kurbo::Point::new(bbox.x1, bbox.y1),
    ];
    let mut x0 = f64::INFINITY;
    let mut y0 = f64::INFINITY;
    let mut x1 = f64::NEG_INFINITY;
    let mut y1 = f64::NEG_INFINITY;
    for pt in corners {
        x0 = x0.min(pt.x);
        y0 = y0.min(pt.y);
        x1 = x1.max(pt.x);
        y1 = y1.max(pt.y);
    }
    if x0.is_finite() && y0.is_finite() && x1.is_finite() && y1.is_finite() {
        Rect::new(x0, y0, x1, y1)
    } else {
        Rect::ZERO
    }
}

#[cfg(feature = "gpu-wgpu")]
impl DirectGpuPainter<'_> {
    fn push_clip_entry(&mut self, entry: Option<Rect>) {
        let next = match (self.current_ancestor_clip(), entry) {
            (Some(cur), Some(r)) => Some(cur.intersect(r)),
            _ => None,
        };
        self.clip_stack.push(next);
    }

    #[inline]
    fn current_ancestor_clip(&self) -> Option<Rect> {
        match self.clip_stack.last() {
            Some(entry) => *entry,
            None => Some(self.viewport_rect),
        }
    }

    #[inline]
    fn record_painted_bounds(&mut self, transform: Affine, local_bbox: Rect) {
        if !self.backdrop || (local_bbox.width() <= 0.0 && local_bbox.height() <= 0.0) {
            return;
        }
        let screen = transform_bbox(transform, local_bbox);
        let clip = self.current_ancestor_clip().unwrap_or(self.viewport_rect);
        let visible = screen.intersect(clip);
        if visible.width() > 0.5 && visible.height() > 0.5 {
            if let Some(last) = self.painted_rects.last() {
                if last.x0 <= visible.x0
                    && last.y0 <= visible.y0
                    && last.x1 >= visible.x1
                    && last.y1 >= visible.y1
                {
                    return;
                }
            }
            self.painted_rects.push(visible);
            self.painted_bounds = Some(match self.painted_bounds {
                Some(b) => b.union(visible),
                None => visible,
            });
        }
    }

    fn has_overlapping_prior_ui(&self, region: Rect) -> bool {
        let Some(bounds) = self.painted_bounds else {
            return false;
        };
        let b_inter = bounds.intersect(region);
        if b_inter.width() <= 0.5 || b_inter.height() <= 0.5 {
            return false;
        }
        self.painted_rects.iter().any(|prior| {
            let inter = prior.intersect(region);
            inter.width() > 0.5 && inter.height() > 0.5
        })
    }

    fn try_decouple_backdrop_blur(
        &mut self,
        blend: BlendMode,
        alpha: f32,
        transform: Affine,
        clip: &impl Shape,
        filter: &Option<Arc<Filter>>,
        backdrop_filter: &Filter,
    ) -> bool {
        if !self.backdrop || filter.is_some() || blend != BlendMode::default() || alpha <= 0.0 {
            return false;
        }
        let Some(ancestor_clip) = self.current_ancestor_clip() else {
            return false;
        };
        let Some((std_dev_local, color_matrix_rows)) =
            extract_decoupled_backdrop_filter(backdrop_filter)
        else {
            return false;
        };
        let Some((local_rect, local_radii)) = extract_axis_aligned_rounded_rect(clip) else {
            return false;
        };
        let Some((screen_rect, scale)) = transform_axis_aligned_rect(transform, local_rect) else {
            return false;
        };
        let visible = screen_rect.intersect(ancestor_clip);
        if visible.width() <= 0.5 || visible.height() <= 0.5 {
            // Completely outside viewport or ancestor clip: safely decoupled with zero draw work.
            return true;
        }
        // Per CSS Filter Effects Level 2, `backdrop-filter` must sample the composite of both
        // the underlying 3D surface and any earlier-painted DOM elements in the same backdrop root.
        // Decoupling to the pre-UI 3D blur pass is only sound when no earlier UI primitives
        // overlap this backdrop region; otherwise retain Vello's native in-scene backdrop filter.
        if self.has_overlapping_prior_ui(visible) {
            return false;
        }
        let max_r = (0.5 * screen_rect.width().min(screen_rect.height())) as f32;
        let radii = [
            (local_radii[0] * scale).clamp(0.0, max_r),
            (local_radii[1] * scale).clamp(0.0, max_r),
            (local_radii[2] * scale).clamp(0.0, max_r),
            (local_radii[3] * scale).clamp(0.0, max_r),
        ];
        self.backdrop_blur_rects.push(DirectGpuBackdropBlurRect {
            x0: screen_rect.x0 as f32,
            y0: screen_rect.y0 as f32,
            x1: screen_rect.x1 as f32,
            y1: screen_rect.y1 as f32,
            clip_x0: visible.x0 as f32,
            clip_y0: visible.y0 as f32,
            clip_x1: visible.x1 as f32,
            clip_y1: visible.y1 as f32,
            radii,
            std_deviation: (std_dev_local * scale).max(0.25),
            opacity: alpha.clamp(0.0, 1.0),
            color_matrix_rows,
        });
        true
    }
}

#[cfg(feature = "gpu-wgpu")]
impl PaintScene for DirectGpuPainter<'_> {
    fn reset(&mut self) {
        self.scene.reset();
        self.layers.clear();
        self.clip_stack.clear();
        self.backdrop_blur_rects.clear();
        self.painted_rects.clear();
    }

    fn push_layer(
        &mut self,
        fill: Fill,
        blend: impl Into<BlendMode>,
        alpha: f32,
        transform: Affine,
        clip: &impl Shape,
        filter: Option<Arc<Filter>>,
        backdrop_filter: Option<Arc<Filter>>,
    ) {
        let blend: BlendMode = blend.into();
        fp_mix(&mut self.fingerprint, 0x01);
        fp_mix(
            &mut self.fingerprint,
            ((blend.mix as u64) << 8) | (blend.compose as u64),
        );
        fp_mix(&mut self.fingerprint, u64::from(alpha.to_bits()));
        fp_affine(&mut self.fingerprint, transform);
        fp_rect(&mut self.fingerprint, clip.bounding_box());
        if filter.is_some() {
            fp_mix(&mut self.fingerprint, 0xF1);
        }
        let decoupled = backdrop_filter.as_deref().is_some_and(|bf| {
            self.try_decouple_backdrop_blur(blend, alpha, transform, clip, &filter, bf)
        });
        let clip_entry = extract_axis_aligned_clip_rect(transform, clip);
        if decoupled {
            self.scene.set_transform(transform);
            self.scene.set_fill_rule(fill);
            if let Some(rect) = clip.as_rect() {
                self.scene.push_clip_rect(&rect);
            } else {
                self.path_scratch.truncate(0);
                self.path_scratch.extend(clip.path_elements(0.1));
                self.scene.push_clip_path(&self.path_scratch);
            }
            if alpha < 1.0 || blend != BlendMode::default() {
                self.scene.push_layer(None, Some(blend), Some(alpha), None, None);
                self.layers.push(LayerKind::Layer);
            } else {
                self.layers.push(LayerKind::Clip);
            }
            self.push_clip_entry(clip_entry);
            return;
        }
        let backdrop = if self.backdrop {
            backdrop_filter.as_deref().and_then(|filter| convert_filter(filter).ok().flatten())
        } else {
            None
        };
        push_direct_gpu_layer(
            self.scene,
            &mut self.layers,
            &mut self.path_scratch,
            fill,
            blend,
            alpha,
            transform,
            clip,
            filter,
            backdrop,
        );
        self.push_clip_entry(clip_entry);
    }

    fn push_clip_layer(&mut self, fill: Fill, transform: Affine, clip: &impl Shape) {
        fp_mix(&mut self.fingerprint, 0x02);
        fp_affine(&mut self.fingerprint, transform);
        fp_rect(&mut self.fingerprint, clip.bounding_box());
        let clip_entry = extract_axis_aligned_clip_rect(transform, clip);
        self.scene.set_transform(transform);
        self.scene.set_fill_rule(fill);
        if let Some(rect) = clip.as_rect() {
            self.scene.push_clip_rect(&rect);
        } else {
            self.path_scratch.truncate(0);
            self.path_scratch.extend(clip.path_elements(0.1));
            self.scene.push_clip_path(&self.path_scratch);
        }
        self.layers.push(LayerKind::Clip);
        self.push_clip_entry(clip_entry);
    }

    fn pop_layer(&mut self) {
        fp_mix(&mut self.fingerprint, 0x03);
        let _ = self.clip_stack.pop();
        match self.layers.pop() {
            Some(LayerKind::Layer) => {
                self.scene.pop_layer();
                self.scene.pop_clip();
            }
            Some(LayerKind::Clip) => self.scene.pop_clip(),
            None => {}
        }
    }

    fn stroke<'a>(
        &mut self,
        style: &Stroke,
        transform: Affine,
        paint: impl Into<PaintRef<'a>>,
        brush_transform: Option<Affine>,
        shape: &impl Shape,
    ) {
        let p = paint.into();
        fp_mix(&mut self.fingerprint, 0x04);
        fp_mix(&mut self.fingerprint, style.width.to_bits());
        fp_affine(&mut self.fingerprint, transform);
        fp_paint_ref(&mut self.fingerprint, &p);
        if let Some(bt) = brush_transform {
            fp_affine(&mut self.fingerprint, bt);
        }
        let shape_bbox = shape.bounding_box();
        fp_rect(&mut self.fingerprint, shape_bbox);
        if paint_ref_is_visible(&p) && style.width > 0.0 {
            let pad = 0.5 * style.width;
            self.record_painted_bounds(transform, shape_bbox.inflate(pad, pad));
        }
        let paint = self.paint_ref(p);
        self.scene.set_transform(transform);
        self.scene.set_stroke(style.clone());
        self.scene.set_paint(paint);
        self.scene
            .set_paint_transform(brush_transform.unwrap_or(Affine::IDENTITY));
        if let Some(rect) = shape.as_rect() {
            self.scene.stroke_rect(&rect);
        } else {
            self.path_scratch.truncate(0);
            self.path_scratch.extend(shape.path_elements(0.1));
            self.scene.stroke_path(&self.path_scratch);
        }
    }

    fn fill<'a>(
        &mut self,
        fill: Fill,
        transform: Affine,
        paint: impl Into<PaintRef<'a>>,
        brush_transform: Option<Affine>,
        shape: &impl Shape,
    ) {
        let p = paint.into();
        fp_mix(&mut self.fingerprint, 0x05);
        fp_affine(&mut self.fingerprint, transform);
        fp_paint_ref(&mut self.fingerprint, &p);
        if let Some(bt) = brush_transform {
            fp_affine(&mut self.fingerprint, bt);
        }
        let shape_bbox = shape.bounding_box();
        fp_rect(&mut self.fingerprint, shape_bbox);
        if paint_ref_is_visible(&p) {
            self.record_painted_bounds(transform, shape_bbox);
        }
        let paint = self.paint_ref(p);
        self.scene.set_transform(transform);
        self.scene.set_fill_rule(fill);
        self.scene.set_paint(paint);
        self.scene
            .set_paint_transform(brush_transform.unwrap_or(Affine::IDENTITY));
        if let Some(rect) = shape.as_rect() {
            self.scene.fill_rect(&rect);
        } else {
            self.path_scratch.truncate(0);
            self.path_scratch.extend(shape.path_elements(0.1));
            self.scene.fill_path(&self.path_scratch);
        }
    }

    fn draw_glyphs<'a, 's: 'a>(
        &'a mut self,
        font: &'a FontData,
        font_size: f32,
        hint: bool,
        normalized_coords: &'a [NormalizedCoord],
        embolden: vello_common::kurbo::Vec2,
        style: impl Into<StyleRef<'a>>,
        paint: impl Into<PaintRef<'a>>,
        brush_alpha: f32,
        transform: Affine,
        glyph_transform: Option<Affine>,
        glyphs: impl Iterator<Item = Glyph> + Clone,
    ) {
        let p = paint.into();
        fp_mix(&mut self.fingerprint, 0x06);
        fp_mix(&mut self.fingerprint, font.data.id());
        fp_mix(&mut self.fingerprint, u64::from(font_size.to_bits()));
        fp_mix(&mut self.fingerprint, u64::from(brush_alpha.to_bits()));
        fp_affine(&mut self.fingerprint, transform);
        fp_paint_ref(&mut self.fingerprint, &p);
        if let Some(gt) = glyph_transform {
            fp_affine(&mut self.fingerprint, gt);
        }
        let mut gx0 = f64::INFINITY;
        let mut gy0 = f64::INFINITY;
        let mut gx1 = f64::NEG_INFINITY;
        let mut gy1 = f64::NEG_INFINITY;
        let font_size_f64 = f64::from(font_size);
        let descender = font_size_f64 * 0.35;
        self.glyph_scratch.clear();
        for g in glyphs {
            fp_mix(&mut self.fingerprint, u64::from(g.id));
            fp_mix(
                &mut self.fingerprint,
                (u64::from(g.x.to_bits()) << 32) | u64::from(g.y.to_bits()),
            );
            let gx = f64::from(g.x);
            let gy = f64::from(g.y);
            gx0 = gx0.min(gx);
            gy0 = gy0.min(gy - font_size_f64);
            gx1 = gx1.max(gx + font_size_f64);
            gy1 = gy1.max(gy + descender);
            self.glyph_scratch.push(glifo::Glyph {
                id: g.id,
                x: g.x,
                y: g.y,
            });
        }
        if brush_alpha > 0.0 && paint_ref_is_visible(&p) && gx0.is_finite() {
            self.record_painted_bounds(transform, Rect::new(gx0, gy0, gx1, gy1));
        }
        let paint = self.paint_ref(p);
        self.scene.set_paint(paint);
        self.scene.reset_paint_transform();
        self.scene.set_transform(transform);
        if brush_alpha != 1.0 {
            self.scene.push_opacity_layer(brush_alpha);
        }
        let style: StyleRef<'a> = style.into();
        let _ = match style {
            StyleRef::Fill(fill) => {
                self.scene.set_fill_rule(fill);
                self.scene
                    .glyph_run(self.resources, font)
                    .font_size(font_size)
                    .hint(hint)
                    .normalized_coords(normalized_coords)
                    .font_embolden(FontEmbolden::new(Diagonal2::new(embolden.x, embolden.y)))
                    .glyph_transform(glyph_transform.unwrap_or_default())
                    .fill_glyphs(self.glyph_scratch.iter().copied())
            }
            StyleRef::Stroke(stroke) => {
                self.scene.set_stroke(stroke.clone());
                self.scene
                    .glyph_run(self.resources, font)
                    .font_size(font_size)
                    .hint(hint)
                    .normalized_coords(normalized_coords)
                    .glyph_transform(glyph_transform.unwrap_or_default())
                    .stroke_glyphs(self.glyph_scratch.iter().copied())
            }
        };
        if brush_alpha != 1.0 {
            self.scene.pop_layer();
        }
    }

    fn draw_box_shadow(
        &mut self,
        transform: Affine,
        rect: Rect,
        color: Color,
        radius: f64,
        std_dev: f64,
    ) {
        fp_mix(&mut self.fingerprint, 0x07);
        fp_affine(&mut self.fingerprint, transform);
        fp_rect(&mut self.fingerprint, rect);
        for ch in color.components {
            fp_mix(&mut self.fingerprint, u64::from(ch.to_bits()));
        }
        fp_mix(&mut self.fingerprint, radius.to_bits());
        fp_mix(&mut self.fingerprint, std_dev.to_bits());
        if color.components[3] > 0.0 {
            let pad = (std_dev * 3.0).max(0.0);
            self.record_painted_bounds(transform, rect.inflate(pad, pad));
        }
        self.scene.set_transform(transform);
        self.scene.set_paint(PaintType::Solid(color));
        self.scene.reset_paint_transform();
        self.scene
            .fill_blurred_rounded_rect(&rect, radius as f32, std_dev as f32, false);
    }
}

/// Shape recorded on the UI main thread without curve flattening or Vello strip generation.
#[cfg(feature = "gpu-wgpu")]
#[derive(Debug, Clone)]
pub enum RecordedShape {
    Rect(Rect),
    RoundedRect(RoundedRect),
    Path(BezPath),
}

#[cfg(feature = "gpu-wgpu")]
impl RecordedShape {
    #[inline]
    pub(crate) fn from_shape(shape: &impl Shape) -> Self {
        if let Some(rect) = shape.as_rect() {
            Self::Rect(rect)
        } else if let Some(rr) = shape.as_rounded_rect() {
            Self::RoundedRect(rr)
        } else {
            Self::Path(shape.into_path(0.1))
        }
    }

    #[inline]
    pub(crate) fn write_to_scratch(&self, scratch: &mut BezPath) {
        scratch.truncate(0);
        match self {
            Self::Rect(r) => scratch.extend(r.path_elements(0.1)),
            Self::RoundedRect(rr) => scratch.extend(rr.path_elements(0.1)),
            Self::Path(p) => scratch.extend(p.elements().iter().copied()),
        }
    }
}

/// Owned glyph paint style stored inside `UiDisplayOp::DrawGlyphs`.
#[cfg(feature = "gpu-wgpu")]
#[derive(Debug, Clone)]
pub enum RecordedGlyphStyle {
    Fill(Fill),
    Stroke(Stroke),
}

/// Immutable retained subtree chunk shared via `Arc` between `SubtreeDisplayCache` and
/// `UiDisplayList` so replaying unchanged DOM subtrees is an O(1) pointer clone on the main thread.
#[cfg(feature = "gpu-wgpu")]
#[derive(Debug)]
pub struct UiSubtreeChunk {
    pub(crate) ops: Vec<UiDisplayOp>,
    pub(crate) glyphs: Vec<glifo::Glyph>,
    pub(crate) norm_coords: Vec<NormalizedCoord>,
}

/// Compact `Send` display-list operation recorded on the UI thread and replayed into
/// `vello_gpu::Scene` on the dedicated UI raster worker thread.
#[cfg(feature = "gpu-wgpu")]
#[derive(Debug, Clone)]
pub enum UiDisplayOp {
    SubtreeChunk(Arc<UiSubtreeChunk>, (f64, f64)),
    PushLayer {
        fill: Fill,
        blend: BlendMode,
        alpha: f32,
        transform: Affine,
        clip: RecordedShape,
        filter: Option<VelloFilter>,
        backdrop: Option<VelloFilter>,
    },
    PushClip {
        fill: Fill,
        transform: Affine,
        clip: RecordedShape,
    },
    PopLayer,
    PopClip,
    Stroke {
        style: Stroke,
        transform: Affine,
        paint: PaintType,
        brush_transform: Option<Affine>,
        shape: RecordedShape,
    },
    Fill {
        fill: Fill,
        transform: Affine,
        paint: PaintType,
        brush_transform: Option<Affine>,
        shape: RecordedShape,
    },
    DrawGlyphs {
        font: FontData,
        font_size: f32,
        hint: bool,
        coords_start: u32,
        coords_len: u32,
        embolden: vello_common::kurbo::Vec2,
        style: RecordedGlyphStyle,
        paint: PaintType,
        brush_alpha: f32,
        transform: Affine,
        glyph_transform: Option<Affine>,
        glyphs_start: u32,
        glyphs_len: u32,
    },
    BoxShadow {
        transform: Affine,
        rect: Rect,
        color: Color,
        radius: f32,
        std_dev: f32,
    },
}

/// Thread-safe (`Send`) UI display list produced on the JS/DOM thread with zero Vello strip
/// generation or glyph-atlas work. Replayed into `vello_gpu::Scene` on a background worker.
#[cfg(feature = "gpu-wgpu")]
pub struct UiDisplayList {
    pub width: u32,
    pub height: u32,
    pub ops: Vec<UiDisplayOp>,
    pub glyphs: Vec<glifo::Glyph>,
    pub norm_coords: Vec<NormalizedCoord>,
    pub has_vello_backdrop_filter: bool,
    pub images: DirectGpuImages,
}

#[cfg(feature = "gpu-wgpu")]
impl UiDisplayList {
    pub(crate) fn replay_ops(
        ops: &[UiDisplayOp],
        glyphs_buf: &[glifo::Glyph],
        norm_coords_buf: &[NormalizedCoord],
        scene: &mut Scene,
        resources: &mut vello_gpu::Resources,
        path_scratch: &mut BezPath,
        offset: (f64, f64),
    ) {
        let has_offset = offset.0 != 0.0 || offset.1 != 0.0;
        let offset_xf = Affine::translate(offset);
        for op in ops {
            match op {
                UiDisplayOp::SubtreeChunk(chunk, child_off) => {
                    Self::replay_ops(
                        &chunk.ops,
                        &chunk.glyphs,
                        &chunk.norm_coords,
                        scene,
                        resources,
                        path_scratch,
                        (offset.0 + child_off.0, offset.1 + child_off.1),
                    );
                }
                UiDisplayOp::PushLayer {
                    fill,
                    blend,
                    alpha,
                    transform,
                    clip,
                    filter,
                    backdrop,
                } => {
                    let xf = if has_offset {
                        offset_xf * *transform
                    } else {
                        *transform
                    };
                    scene.set_transform(xf);
                    scene.set_fill_rule(*fill);
                    if let Some(backdrop) = backdrop {
                        clip.write_to_scratch(path_scratch);
                        scene.push_clip_path(path_scratch);
                        scene.push_backdrop_layer(
                            path_scratch,
                            *blend,
                            *alpha,
                            filter.clone(),
                            backdrop.clone(),
                        );
                    } else {
                        match clip {
                            RecordedShape::Rect(r) => scene.push_clip_rect(r),
                            RecordedShape::RoundedRect(rr) => {
                                path_scratch.truncate(0);
                                path_scratch.extend(rr.path_elements(0.1));
                                scene.push_clip_path(path_scratch);
                            }
                            RecordedShape::Path(p) => scene.push_clip_path(p),
                        }
                        scene.push_layer(None, Some(*blend), Some(*alpha), None, filter.clone());
                    }
                }
                UiDisplayOp::PushClip {
                    fill,
                    transform,
                    clip,
                } => {
                    let xf = if has_offset {
                        offset_xf * *transform
                    } else {
                        *transform
                    };
                    scene.set_transform(xf);
                    scene.set_fill_rule(*fill);
                    match clip {
                        RecordedShape::Rect(r) => scene.push_clip_rect(r),
                        RecordedShape::RoundedRect(rr) => {
                            path_scratch.truncate(0);
                            path_scratch.extend(rr.path_elements(0.1));
                            scene.push_clip_path(path_scratch);
                        }
                        RecordedShape::Path(p) => scene.push_clip_path(p),
                    }
                }
                UiDisplayOp::PopLayer => {
                    scene.pop_layer();
                    scene.pop_clip();
                }
                UiDisplayOp::PopClip => {
                    scene.pop_clip();
                }
                UiDisplayOp::Stroke {
                    style,
                    transform,
                    paint,
                    brush_transform,
                    shape,
                } => {
                    let xf = if has_offset {
                        offset_xf * *transform
                    } else {
                        *transform
                    };
                    scene.set_transform(xf);
                    scene.set_stroke(style.clone());
                    scene.set_paint(paint.clone());
                    scene.set_paint_transform(brush_transform.unwrap_or(Affine::IDENTITY));
                    match shape {
                        RecordedShape::Rect(r) => scene.stroke_rect(r),
                        RecordedShape::RoundedRect(rr) => {
                            path_scratch.truncate(0);
                            path_scratch.extend(rr.path_elements(0.1));
                            scene.stroke_path(path_scratch);
                        }
                        RecordedShape::Path(p) => scene.stroke_path(p),
                    }
                }
                UiDisplayOp::Fill {
                    fill,
                    transform,
                    paint,
                    brush_transform,
                    shape,
                } => {
                    let xf = if has_offset {
                        offset_xf * *transform
                    } else {
                        *transform
                    };
                    scene.set_transform(xf);
                    scene.set_fill_rule(*fill);
                    scene.set_paint(paint.clone());
                    scene.set_paint_transform(brush_transform.unwrap_or(Affine::IDENTITY));
                    match shape {
                        RecordedShape::Rect(r) => scene.fill_rect(r),
                        RecordedShape::RoundedRect(rr) => {
                            path_scratch.truncate(0);
                            path_scratch.extend(rr.path_elements(0.1));
                            scene.fill_path(path_scratch);
                        }
                        RecordedShape::Path(p) => scene.fill_path(p),
                    }
                }
                UiDisplayOp::DrawGlyphs {
                    font,
                    font_size,
                    hint,
                    coords_start,
                    coords_len,
                    embolden,
                    style,
                    paint,
                    brush_alpha,
                    transform,
                    glyph_transform,
                    glyphs_start,
                    glyphs_len,
                } => {
                    let xf = if has_offset {
                        offset_xf * *transform
                    } else {
                        *transform
                    };
                    scene.set_paint(paint.clone());
                    scene.reset_paint_transform();
                    scene.set_transform(xf);
                    if *brush_alpha != 1.0 {
                        scene.push_opacity_layer(*brush_alpha);
                    }
                    let c0 = *coords_start as usize;
                    let c1 = c0 + (*coords_len as usize);
                    let g0 = *glyphs_start as usize;
                    let g1 = g0 + (*glyphs_len as usize);
                    let coords = &norm_coords_buf[c0..c1];
                    let glyphs = &glyphs_buf[g0..g1];
                    let _ = match style {
                        RecordedGlyphStyle::Fill(fill) => {
                            scene.set_fill_rule(*fill);
                            scene
                                .glyph_run(resources, font)
                                .font_size(*font_size)
                                .hint(*hint)
                                .normalized_coords(coords)
                                .font_embolden(FontEmbolden::new(Diagonal2::new(
                                    embolden.x, embolden.y,
                                )))
                                .glyph_transform(glyph_transform.unwrap_or_default())
                                .fill_glyphs(glyphs.iter().copied())
                        }
                        RecordedGlyphStyle::Stroke(stroke) => {
                            scene.set_stroke(stroke.clone());
                            scene
                                .glyph_run(resources, font)
                                .font_size(*font_size)
                                .hint(*hint)
                                .normalized_coords(coords)
                                .glyph_transform(glyph_transform.unwrap_or_default())
                                .stroke_glyphs(glyphs.iter().copied())
                        }
                    };
                    if *brush_alpha != 1.0 {
                        scene.pop_layer();
                    }
                }
                UiDisplayOp::BoxShadow {
                    transform,
                    rect,
                    color,
                    radius,
                    std_dev,
                } => {
                    let xf = if has_offset {
                        offset_xf * *transform
                    } else {
                        *transform
                    };
                    scene.set_transform(xf);
                    scene.set_paint(PaintType::Solid(*color));
                    scene.reset_paint_transform();
                    scene.fill_blurred_rounded_rect(rect, *radius, *std_dev, false);
                }
            }
        }
    }

    /// Replays all recorded display ops into `scene` and `resources` on a background thread.
    pub fn replay_into(&self, scene: &mut Scene, resources: &mut vello_gpu::Resources) {
        scene.reset_and_resize(self.width as u16, self.height as u16);
        let mut path_scratch = BezPath::new();
        Self::replay_ops(
            &self.ops,
            &self.glyphs,
            &self.norm_coords,
            scene,
            resources,
            &mut path_scratch,
            (0.0, 0.0),
        );
        if scene.has_backdrop_filter() {
            scene.prepend_backdrop_image(vello_gpu::FRAME_BACKDROP_TEXTURE);
        }
    }
}

/// Cached display-list slice for an unchanged DOM element subtree.
#[cfg(feature = "gpu-wgpu")]
struct CachedSubtree {
    key: blitz_paint::SubtreeCacheKey,
    backdrop: bool,
    chunk: Arc<UiSubtreeChunk>,
    images: Vec<(u32, u64, u32, u32)>,
    canvas_textures: Vec<u32>,
    backdrop_blur_rects: Vec<DirectGpuBackdropBlurRect>,
    painted_rects: Vec<Rect>,
    has_vello_backdrop_filter: bool,
    subtree_fp: u64,
}

/// Fast deterministic integer hasher for `node_id` (`u64`) and image `id` (`u32`) tables in
/// `SubtreeDisplayCache` and `DisplayListRecorder`, avoiding per-lookup SipHash overhead.
#[cfg(feature = "gpu-wgpu")]
#[derive(Default)]
struct FastIntHasher(u64);

#[cfg(feature = "gpu-wgpu")]
impl std::hash::Hasher for FastIntHasher {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 = self.0.wrapping_mul(0x517cc1b727220a95).wrapping_add(u64::from(b));
        }
    }
    #[inline]
    fn write_u32(&mut self, i: u32) {
        self.0 = u64::from(i).wrapping_mul(0x517cc1b727220a95);
    }
    #[inline]
    fn write_u64(&mut self, i: u64) {
        self.0 = i.wrapping_mul(0x517cc1b727220a95);
    }
}

#[cfg(feature = "gpu-wgpu")]
type FastIntBuildHasher = std::hash::BuildHasherDefault<FastIntHasher>;

#[cfg(feature = "gpu-wgpu")]
fn empty_subtree_chunk() -> Arc<UiSubtreeChunk> {
    static EMPTY: std::sync::OnceLock<Arc<UiSubtreeChunk>> = std::sync::OnceLock::new();
    Arc::clone(EMPTY.get_or_init(|| {
        Arc::new(UiSubtreeChunk {
            ops: Vec::new(),
            glyphs: Vec::new(),
            norm_coords: Vec::new(),
        })
    }))
}

#[cfg(feature = "gpu-wgpu")]
#[derive(Default)]
struct RecorderScratch {
    checkpoints: Vec<SubtreeCheckpoint>,
    op_fps: Vec<u64>,
    emitted_ids: std::collections::HashSet<u32, FastIntBuildHasher>,
    painted_rects: Vec<Rect>,
    layers: Vec<LayerKind>,
    clip_stack: Vec<Option<Rect>>,
}

/// Persistent per-document cache of recorded element subtrees, keyed by `node_id` and
/// validated by `SubtreeCacheKey` (`paint_version`, layout box, scroll, transform, clip).
#[cfg(feature = "gpu-wgpu")]
#[derive(Default)]
pub struct SubtreeDisplayCache {
    entries: std::collections::HashMap<u64, CachedSubtree, FastIntBuildHasher>,
    /// Adaptive high-churn tracker: `node_id -> (last_paint_version, consecutive_changing_frames)`.
    /// Subtrees whose `paint_version` changes every frame (e.g. `<body>`, `#ui`, `.hud`) skip
    /// chunk splitting & cloning while churning and re-enable caching as soon as they stabilize.
    churn: std::collections::HashMap<u64, (u64, u8), FastIntBuildHasher>,
    scratch: RecorderScratch,
    pub hits: u64,
    pub misses: u64,
}

#[cfg(feature = "gpu-wgpu")]
impl SubtreeDisplayCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.churn.clear();
    }
}

#[cfg(feature = "gpu-wgpu")]
struct SubtreeCheckpoint {
    ops_len: usize,
    glyphs_len: usize,
    coords_len: usize,
    images_len: usize,
    canvases_len: usize,
    blur_len: usize,
    painted_len: usize,
    layers_len: usize,
    op_fps_len: usize,
    had_vello_backdrop: bool,
}

/// Lightweight main-thread `PaintScene` recorder that emits a `UiDisplayList` without running
/// Vello CPU strip generation or glyph atlas preparation on the JS thread, reusing cached
/// display-list slices for unchanged DOM subtrees.
#[cfg(feature = "gpu-wgpu")]
pub struct DisplayListRecorder<'a> {
    cache: &'a mut DirectGpuImageCache,
    subtree_cache: Option<&'a mut SubtreeDisplayCache>,
    sub_doc_depth: u32,
    checkpoints: Vec<SubtreeCheckpoint>,
    width: u32,
    height: u32,
    ops: Vec<UiDisplayOp>,
    op_fps: Vec<u64>,
    glyphs: Vec<glifo::Glyph>,
    norm_coords: Vec<NormalizedCoord>,
    images: Vec<DirectGpuImage>,
    emitted_ids: std::collections::HashSet<u32, FastIntBuildHasher>,
    canvas_textures: Vec<u32>,
    backdrop_blur_rects: Vec<DirectGpuBackdropBlurRect>,
    painted_rects: Vec<Rect>,
    painted_bounds: Option<Rect>,
    layers: Vec<LayerKind>,
    clip_stack: Vec<Option<Rect>>,
    viewport_rect: Rect,
    backdrop: bool,
    has_vello_backdrop_filter: bool,
    fingerprint: u64,
}

#[cfg(feature = "gpu-wgpu")]
impl<'a> DisplayListRecorder<'a> {
    pub fn new(
        cache: &'a mut DirectGpuImageCache,
        mut subtree_cache: Option<&'a mut SubtreeDisplayCache>,
        width: u32,
        height: u32,
        backdrop: bool,
    ) -> Self {
        let mut fingerprint = 0xCBF29CE484222325u64;
        fp_mix(&mut fingerprint, (u64::from(width) << 32) | u64::from(height));
        fp_mix(&mut fingerprint, u64::from(backdrop));
        let mut scratch = subtree_cache
            .as_deref_mut()
            .map(|sc| std::mem::take(&mut sc.scratch))
            .unwrap_or_default();
        scratch.checkpoints.clear();
        scratch.op_fps.clear();
        scratch.emitted_ids.clear();
        scratch.painted_rects.clear();
        scratch.layers.clear();
        scratch.clip_stack.clear();
        Self {
            cache,
            subtree_cache,
            sub_doc_depth: 0,
            checkpoints: scratch.checkpoints,
            width,
            height,
            ops: Vec::with_capacity(128),
            op_fps: scratch.op_fps,
            glyphs: Vec::with_capacity(256),
            norm_coords: Vec::new(),
            images: Vec::new(),
            emitted_ids: scratch.emitted_ids,
            canvas_textures: Vec::new(),
            backdrop_blur_rects: Vec::new(),
            painted_rects: scratch.painted_rects,
            painted_bounds: None,
            layers: scratch.layers,
            clip_stack: scratch.clip_stack,
            viewport_rect: Rect::new(0.0, 0.0, f64::from(width), f64::from(height)),
            backdrop,
            has_vello_backdrop_filter: false,
            fingerprint,
        }
    }

    #[inline]
    fn record_op_fp(&mut self, fp_before: u64) {
        let delta = self.fingerprint ^ fp_before;
        self.op_fps.push(delta);
    }

    pub fn finish(mut self) -> UiDisplayList {
        while let Some(kind) = self.layers.pop() {
            match kind {
                LayerKind::Layer => self.ops.push(UiDisplayOp::PopLayer),
                LayerKind::Clip => self.ops.push(UiDisplayOp::PopClip),
            }
        }
        self.clip_stack.clear();
        if self.has_vello_backdrop_filter {
            fp_mix(&mut self.fingerprint, 0xBD01);
        }
        for br in &self.backdrop_blur_rects {
            fp_mix(&mut self.fingerprint, 0xBD02);
            for v in [
                br.x0,
                br.y0,
                br.x1,
                br.y1,
                br.clip_x0,
                br.clip_y0,
                br.clip_x1,
                br.clip_y1,
                br.radii[0],
                br.radii[1],
                br.radii[2],
                br.radii[3],
                br.std_deviation,
                br.opacity,
            ] {
                fp_mix(&mut self.fingerprint, u64::from(v.to_bits()));
            }
            for row in &br.color_matrix_rows {
                for &v in row {
                    fp_mix(&mut self.fingerprint, u64::from(v.to_bits()));
                }
            }
        }
        if let Some(sc) = self.subtree_cache {
            sc.scratch = RecorderScratch {
                checkpoints: self.checkpoints,
                op_fps: self.op_fps,
                emitted_ids: self.emitted_ids,
                painted_rects: self.painted_rects,
                layers: self.layers,
                clip_stack: self.clip_stack,
            };
        }
        UiDisplayList {
            width: self.width,
            height: self.height,
            ops: self.ops,
            glyphs: self.glyphs,
            norm_coords: self.norm_coords,
            has_vello_backdrop_filter: self.has_vello_backdrop_filter,
            images: DirectGpuImages {
                bitmaps: self.images,
                canvas_textures: self.canvas_textures,
                backdrop_blur_rects: self.backdrop_blur_rects,
                fingerprint: self.fingerprint,
            },
        }
    }

    fn push_clip_entry(&mut self, entry: Option<Rect>) {
        let next = match (self.current_ancestor_clip(), entry) {
            (Some(cur), Some(r)) => Some(cur.intersect(r)),
            _ => None,
        };
        self.clip_stack.push(next);
    }

    #[inline]
    fn current_ancestor_clip(&self) -> Option<Rect> {
        match self.clip_stack.last() {
            Some(entry) => *entry,
            None => Some(self.viewport_rect),
        }
    }

    #[inline]
    fn record_painted_bounds(&mut self, transform: Affine, local_bbox: Rect) {
        if !self.backdrop || (local_bbox.width() <= 0.0 && local_bbox.height() <= 0.0) {
            return;
        }
        let screen = transform_bbox(transform, local_bbox);
        let clip = self.current_ancestor_clip().unwrap_or(self.viewport_rect);
        let visible = screen.intersect(clip);
        if visible.width() > 0.5 && visible.height() > 0.5 {
            if let Some(last) = self.painted_rects.last() {
                if last.x0 <= visible.x0
                    && last.y0 <= visible.y0
                    && last.x1 >= visible.x1
                    && last.y1 >= visible.y1
                {
                    return;
                }
            }
            self.painted_rects.push(visible);
            self.painted_bounds = Some(match self.painted_bounds {
                Some(b) => b.union(visible),
                None => visible,
            });
        }
    }

    fn has_overlapping_prior_ui(&self, region: Rect) -> bool {
        let Some(bounds) = self.painted_bounds else {
            return false;
        };
        let b_inter = bounds.intersect(region);
        if b_inter.width() <= 0.5 || b_inter.height() <= 0.5 {
            return false;
        }
        self.painted_rects.iter().any(|prior| {
            let inter = prior.intersect(region);
            inter.width() > 0.5 && inter.height() > 0.5
        })
    }

    fn try_decouple_backdrop_blur(
        &mut self,
        blend: BlendMode,
        alpha: f32,
        transform: Affine,
        clip: &impl Shape,
        filter: &Option<Arc<Filter>>,
        backdrop_filter: &Filter,
    ) -> bool {
        if !self.backdrop || filter.is_some() || blend != BlendMode::default() || alpha <= 0.0 {
            return false;
        }
        let Some(ancestor_clip) = self.current_ancestor_clip() else {
            return false;
        };
        let Some((std_dev_local, color_matrix_rows)) =
            extract_decoupled_backdrop_filter(backdrop_filter)
        else {
            return false;
        };
        let Some((local_rect, local_radii)) = extract_axis_aligned_rounded_rect(clip) else {
            return false;
        };
        let Some((screen_rect, scale)) = transform_axis_aligned_rect(transform, local_rect) else {
            return false;
        };
        let visible = screen_rect.intersect(ancestor_clip);
        if visible.width() <= 0.5 || visible.height() <= 0.5 {
            return true;
        }
        if self.has_overlapping_prior_ui(visible) {
            return false;
        }
        let max_r = (0.5 * screen_rect.width().min(screen_rect.height())) as f32;
        let radii = [
            (local_radii[0] * scale).clamp(0.0, max_r),
            (local_radii[1] * scale).clamp(0.0, max_r),
            (local_radii[2] * scale).clamp(0.0, max_r),
            (local_radii[3] * scale).clamp(0.0, max_r),
        ];
        self.backdrop_blur_rects.push(DirectGpuBackdropBlurRect {
            x0: screen_rect.x0 as f32,
            y0: screen_rect.y0 as f32,
            x1: screen_rect.x1 as f32,
            y1: screen_rect.y1 as f32,
            clip_x0: visible.x0 as f32,
            clip_y0: visible.y0 as f32,
            clip_x1: visible.x1 as f32,
            clip_y1: visible.y1 as f32,
            radii,
            std_deviation: (std_dev_local * scale).max(0.25),
            opacity: alpha.clamp(0.0, 1.0),
            color_matrix_rows,
        });
        true
    }

    fn paint_ref(&mut self, paint: PaintRef<'_>) -> PaintType {
        match paint {
            Paint::Solid(color) => PaintType::Solid(color),
            Paint::Gradient(gradient) => PaintType::Gradient(gradient.clone()),
            Paint::Image(image) => {
                let src = image.image;
                let key = src.data.id();
                let (id_num, already_uploaded) = self.cache.resolve(key, src.width, src.height);
                if self.emitted_ids.insert(id_num) {
                    if already_uploaded {
                        self.images.push(DirectGpuImage {
                            id: id_num,
                            blob_id: key,
                            width: src.width,
                            height: src.height,
                            rgba: Vec::new(),
                        });
                    } else if let ImageSource::Pixmap(pixmap) =
                        ImageSource::from_peniko_image_data(src)
                    {
                        self.images.push(DirectGpuImage {
                            id: id_num,
                            blob_id: key,
                            width: src.width,
                            height: src.height,
                            rgba: pixmap.data_as_u8_slice().to_vec(),
                        });
                    } else {
                        return PaintType::Solid(Color::TRANSPARENT);
                    }
                }
                PaintType::Image(ImageBrush {
                    image: ImageSource::external_texture(
                        vello_common::TextureId(u64::from(id_num)),
                        RectU16::new(0, 0, src.width as u16, src.height as u16),
                        true,
                    ),
                    sampler: image.sampler,
                })
            }
            Paint::Custom(custom) => {
                let Some(texture) = custom.downcast_ref::<blitz_paint::CanvasTexture>() else {
                    return PaintType::Solid(Color::TRANSPARENT);
                };
                let id = texture.id as u32;
                if !self.canvas_textures.contains(&id) {
                    self.canvas_textures.push(id);
                }
                PaintType::Image(ImageBrush {
                    image: ImageSource::external_texture(
                        vello_common::TextureId((1u64 << 32) | texture.id),
                        RectU16::new(0, 0, texture.width as u16, texture.height as u16),
                        true,
                    ),
                    sampler: Default::default(),
                })
            }
            Paint::Resource(_) => PaintType::Solid(Color::TRANSPARENT),
        }
    }
}

#[cfg(feature = "gpu-wgpu")]
impl blitz_paint::SubtreeCacheHook for DisplayListRecorder<'_> {
    #[inline]
    fn subtree_cache_enabled(&self) -> bool {
        self.subtree_cache.is_some() && self.sub_doc_depth == 0
    }

    fn enter_sub_document(&mut self) {
        self.sub_doc_depth = self.sub_doc_depth.saturating_add(1);
    }

    fn exit_sub_document(&mut self) {
        self.sub_doc_depth = self.sub_doc_depth.saturating_sub(1);
    }

    fn try_replay_subtree(&mut self, key: &blitz_paint::SubtreeCacheKey) -> bool {
        let Some(cache) = self.subtree_cache.as_deref_mut() else {
            return false;
        };
        let Some(entry) = cache.entries.get(&key.node_id) else {
            cache.misses = cache.misses.saturating_add(1);
            return false;
        };
        let exact = entry.key == *key && entry.backdrop == self.backdrop;
        let offset = if exact {
            (0.0, 0.0)
        } else {
            let compatible_base = entry.backdrop == self.backdrop
                && entry.key.paint_version == key.paint_version
                && entry.key.layout_bits == key.layout_bits
                && entry.key.scroll_bits == key.scroll_bits
                && entry.key.transform_bits[0..4] == key.transform_bits[0..4]
                && !entry.chunk.ops.is_empty()
                && entry.backdrop_blur_rects.is_empty()
                && !entry.has_vello_backdrop_filter;
            if !compatible_base {
                cache.misses = cache.misses.saturating_add(1);
                return false;
            }
            let dx = f64::from_bits(key.transform_bits[4])
                - f64::from_bits(entry.key.transform_bits[4]);
            let dy = f64::from_bits(key.transform_bits[5])
                - f64::from_bits(entry.key.transform_bits[5]);
            if !dx.is_finite() || !dy.is_finite() {
                cache.misses = cache.misses.saturating_add(1);
                return false;
            }
            let old_clip = Rect::new(
                f64::from_bits(entry.key.clip_bits[0]),
                f64::from_bits(entry.key.clip_bits[1]),
                f64::from_bits(entry.key.clip_bits[2]),
                f64::from_bits(entry.key.clip_bits[3]),
            );
            let cur_clip = Rect::new(
                f64::from_bits(key.clip_bits[0]),
                f64::from_bits(key.clip_bits[1]),
                f64::from_bits(key.clip_bits[2]),
                f64::from_bits(key.clip_bits[3]),
            );
            let old_b = Rect::new(
                f64::from_bits(entry.key.bounds_bits[0]),
                f64::from_bits(entry.key.bounds_bits[1]),
                f64::from_bits(entry.key.bounds_bits[2]),
                f64::from_bits(entry.key.bounds_bits[3]),
            );
            let cur_b = Rect::new(
                f64::from_bits(key.bounds_bits[0]),
                f64::from_bits(key.bounds_bits[1]),
                f64::from_bits(key.bounds_bits[2]),
                f64::from_bits(key.bounds_bits[3]),
            );
            let old_unclipped = old_b.x0 >= old_clip.x0
                && old_b.y0 >= old_clip.y0
                && old_b.x1 <= old_clip.x1
                && old_b.y1 <= old_clip.y1;
            let cur_unclipped = cur_b.x0 >= cur_clip.x0
                && cur_b.y0 >= cur_clip.y0
                && cur_b.x1 <= cur_clip.x1
                && cur_b.y1 <= cur_clip.y1;
            let bounds_shifted = (old_b.x0 + dx - cur_b.x0).abs() <= 1e-3
                && (old_b.y0 + dy - cur_b.y0).abs() <= 1e-3
                && (old_b.x1 + dx - cur_b.x1).abs() <= 1e-3
                && (old_b.y1 + dy - cur_b.y1).abs() <= 1e-3;
            if !(old_unclipped && cur_unclipped && bounds_shifted) {
                cache.misses = cache.misses.saturating_add(1);
                return false;
            }
            (dx, dy)
        };
        // Respect CSS Filter Effects overlap rule: if a prior UI primitive now overlaps
        // any cached decoupled backdrop-blur rect, fall back to a fresh paint.
        if !entry.backdrop_blur_rects.is_empty() && !self.painted_rects.is_empty() {
            if let Some(bounds) = self.painted_bounds {
                for br in &entry.backdrop_blur_rects {
                    let region = Rect::new(
                        f64::from(br.clip_x0),
                        f64::from(br.clip_y0),
                        f64::from(br.clip_x1),
                        f64::from(br.clip_y1),
                    );
                    let b_inter = bounds.intersect(region);
                    if b_inter.width() > 0.5
                        && b_inter.height() > 0.5
                        && self.painted_rects.iter().any(|prior| {
                            let inter = prior.intersect(region);
                            inter.width() > 0.5 && inter.height() > 0.5
                        })
                    {
                        cache.misses = cache.misses.saturating_add(1);
                        return false;
                    }
                }
            }
        }
        cache.hits = cache.hits.saturating_add(1);
        if !entry.chunk.ops.is_empty() {
            self.ops
                .push(UiDisplayOp::SubtreeChunk(Arc::clone(&entry.chunk), offset));
        }
        for &(id, blob_id, width, height) in &entry.images {
            if self.emitted_ids.insert(id) {
                self.images.push(DirectGpuImage {
                    id,
                    blob_id,
                    width,
                    height,
                    rgba: Vec::new(),
                });
            }
        }
        for &cid in &entry.canvas_textures {
            if !self.canvas_textures.contains(&cid) {
                self.canvas_textures.push(cid);
            }
        }
        self.backdrop_blur_rects
            .extend_from_slice(&entry.backdrop_blur_rects);
        if self.backdrop {
            let off_vec = vello_common::kurbo::Vec2::new(offset.0, offset.1);
            if offset.0 == 0.0 && offset.1 == 0.0 {
                for &r in &entry.painted_rects {
                    self.painted_bounds = Some(match self.painted_bounds {
                        Some(b) => b.union(r),
                        None => r,
                    });
                }
                self.painted_rects.extend_from_slice(&entry.painted_rects);
            } else {
                for &r in &entry.painted_rects {
                    let sr = r + off_vec;
                    self.painted_bounds = Some(match self.painted_bounds {
                        Some(b) => b.union(sr),
                        None => sr,
                    });
                    self.painted_rects.push(sr);
                }
            }
        }
        self.has_vello_backdrop_filter |= entry.has_vello_backdrop_filter;
        let mut fp = entry.subtree_fp;
        if offset.0 != 0.0 || offset.1 != 0.0 {
            fp_mix(&mut fp, offset.0.to_bits());
            fp_mix(&mut fp, offset.1.to_bits());
        }
        fp_mix(&mut self.fingerprint, fp);
        self.op_fps.push(fp);
        true
    }

    fn begin_subtree(&mut self) -> usize {
        let idx = self.checkpoints.len();
        self.checkpoints.push(SubtreeCheckpoint {
            ops_len: self.ops.len(),
            glyphs_len: self.glyphs.len(),
            coords_len: self.norm_coords.len(),
            images_len: self.images.len(),
            canvases_len: self.canvas_textures.len(),
            blur_len: self.backdrop_blur_rects.len(),
            painted_len: self.painted_rects.len(),
            layers_len: self.layers.len(),
            op_fps_len: self.op_fps.len(),
            had_vello_backdrop: self.has_vello_backdrop_filter,
        });
        idx
    }

    fn end_subtree(&mut self, checkpoint: usize, key: blitz_paint::SubtreeCacheKey) {
        let Some(cp) = self.checkpoints.pop() else {
            return;
        };
        debug_assert_eq!(self.checkpoints.len(), checkpoint);
        if self.layers.len() != cp.layers_len {
            return;
        }
        let Some(cache) = self.subtree_cache.as_deref_mut() else {
            return;
        };
        let skip_store = {
            let entry = cache.churn.entry(key.node_id).or_insert((key.paint_version, 0));
            if entry.0 != key.paint_version {
                entry.0 = key.paint_version;
                entry.1 = entry.1.saturating_add(1);
                entry.1 >= 2
            } else {
                entry.1 = 0;
                false
            }
        };
        if skip_store {
            cache.entries.remove(&key.node_id);
            return;
        }
        let blur_slice = &self.backdrop_blur_rects[cp.blur_len..];
        let chunk = if self.ops.len() == cp.ops_len {
            empty_subtree_chunk()
        } else {
            // Move recorded ops/glyphs/coords into an immutable Arc chunk (zero clone even on miss!)
            // and replace the slice in `self.ops` with a single O(1) `SubtreeChunk` pointer.
            let glyph_base = cp.glyphs_len as u32;
            let coord_base = cp.coords_len as u32;
            let mut ops = self.ops.split_off(cp.ops_len);
            for op in &mut ops {
                if let UiDisplayOp::DrawGlyphs {
                    coords_start,
                    glyphs_start,
                    ..
                } = op
                {
                    *coords_start -= coord_base;
                    *glyphs_start -= glyph_base;
                }
            }
            let glyphs = self.glyphs.split_off(cp.glyphs_len);
            let norm_coords = self.norm_coords.split_off(cp.coords_len);
            let chunk = Arc::new(UiSubtreeChunk {
                ops,
                glyphs,
                norm_coords,
            });
            self.ops
                .push(UiDisplayOp::SubtreeChunk(Arc::clone(&chunk), (0.0, 0.0)));
            chunk
        };
        let mut subtree_fp = 0x9E3779B97F4A7C15u64;
        for &delta in &self.op_fps[cp.op_fps_len..] {
            fp_mix(&mut subtree_fp, delta);
        }
        let images = self.images[cp.images_len..]
            .iter()
            .map(|im| (im.id, im.blob_id, im.width, im.height))
            .collect();
        if cache.entries.len() >= 2048 && !cache.entries.contains_key(&key.node_id) {
            cache.entries.clear();
        }
        cache.entries.insert(
            key.node_id,
            CachedSubtree {
                key,
                backdrop: self.backdrop,
                chunk,
                images,
                canvas_textures: self.canvas_textures[cp.canvases_len..].to_vec(),
                backdrop_blur_rects: blur_slice.to_vec(),
                painted_rects: self.painted_rects[cp.painted_len..].to_vec(),
                has_vello_backdrop_filter: self.has_vello_backdrop_filter && !cp.had_vello_backdrop,
                subtree_fp,
            },
        );
    }
}

#[cfg(feature = "gpu-wgpu")]
impl RenderContext for DisplayListRecorder<'_> {}

#[cfg(feature = "gpu-wgpu")]
impl PaintScene for DisplayListRecorder<'_> {
    fn reset(&mut self) {
        self.ops.clear();
        self.op_fps.clear();
        self.glyphs.clear();
        self.norm_coords.clear();
        self.layers.clear();
        self.clip_stack.clear();
        self.backdrop_blur_rects.clear();
        self.painted_rects.clear();
        self.painted_bounds = None;
        self.has_vello_backdrop_filter = false;
    }

    fn push_layer(
        &mut self,
        fill: Fill,
        blend: impl Into<BlendMode>,
        alpha: f32,
        transform: Affine,
        clip: &impl Shape,
        filter: Option<Arc<Filter>>,
        backdrop_filter: Option<Arc<Filter>>,
    ) {
        let fp_before = self.fingerprint;
        let blend: BlendMode = blend.into();
        fp_mix(&mut self.fingerprint, 0x01);
        fp_mix(
            &mut self.fingerprint,
            ((blend.mix as u64) << 8) | (blend.compose as u64),
        );
        fp_mix(&mut self.fingerprint, u64::from(alpha.to_bits()));
        fp_affine(&mut self.fingerprint, transform);
        fp_rect(&mut self.fingerprint, clip.bounding_box());
        if filter.is_some() {
            fp_mix(&mut self.fingerprint, 0xF1);
        }
        let decoupled = backdrop_filter.as_deref().is_some_and(|bf| {
            self.try_decouple_backdrop_blur(blend, alpha, transform, clip, &filter, bf)
        });
        let clip_entry = extract_axis_aligned_clip_rect(transform, clip);
        let recorded_clip = RecordedShape::from_shape(clip);
        if decoupled {
            if alpha < 1.0 {
                self.ops.push(UiDisplayOp::PushLayer {
                    fill,
                    blend,
                    alpha,
                    transform,
                    clip: recorded_clip,
                    filter: None,
                    backdrop: None,
                });
                self.layers.push(LayerKind::Layer);
            } else {
                self.ops.push(UiDisplayOp::PushClip {
                    fill,
                    transform,
                    clip: recorded_clip,
                });
                self.layers.push(LayerKind::Clip);
            }
            self.record_op_fp(fp_before);
            self.push_clip_entry(clip_entry);
            return;
        }
        let vello_filter = filter
            .as_deref()
            .and_then(|f| convert_filter(f).ok().flatten());
        let backdrop = if self.backdrop {
            backdrop_filter
                .as_deref()
                .and_then(|f| convert_filter(f).ok().flatten())
        } else {
            None
        };
        if backdrop.is_some() {
            self.has_vello_backdrop_filter = true;
        }
        self.ops.push(UiDisplayOp::PushLayer {
            fill,
            blend,
            alpha,
            transform,
            clip: recorded_clip,
            filter: vello_filter,
            backdrop,
        });
        self.record_op_fp(fp_before);
        self.layers.push(LayerKind::Layer);
        self.push_clip_entry(clip_entry);
    }

    fn push_clip_layer(&mut self, fill: Fill, transform: Affine, clip: &impl Shape) {
        let fp_before = self.fingerprint;
        fp_mix(&mut self.fingerprint, 0x02);
        fp_affine(&mut self.fingerprint, transform);
        fp_rect(&mut self.fingerprint, clip.bounding_box());
        let clip_entry = extract_axis_aligned_clip_rect(transform, clip);
        self.ops.push(UiDisplayOp::PushClip {
            fill,
            transform,
            clip: RecordedShape::from_shape(clip),
        });
        self.record_op_fp(fp_before);
        self.layers.push(LayerKind::Clip);
        self.push_clip_entry(clip_entry);
    }

    fn pop_layer(&mut self) {
        let fp_before = self.fingerprint;
        fp_mix(&mut self.fingerprint, 0x03);
        let _ = self.clip_stack.pop();
        match self.layers.pop() {
            Some(LayerKind::Layer) => self.ops.push(UiDisplayOp::PopLayer),
            Some(LayerKind::Clip) => self.ops.push(UiDisplayOp::PopClip),
            None => {}
        }
        self.record_op_fp(fp_before);
    }

    fn stroke<'a>(
        &mut self,
        style: &Stroke,
        transform: Affine,
        paint: impl Into<PaintRef<'a>>,
        brush_transform: Option<Affine>,
        shape: &impl Shape,
    ) {
        let fp_before = self.fingerprint;
        let p = paint.into();
        fp_mix(&mut self.fingerprint, 0x04);
        fp_mix(&mut self.fingerprint, style.width.to_bits());
        fp_affine(&mut self.fingerprint, transform);
        fp_paint_ref(&mut self.fingerprint, &p);
        if let Some(bt) = brush_transform {
            fp_affine(&mut self.fingerprint, bt);
        }
        let shape_bbox = shape.bounding_box();
        fp_rect(&mut self.fingerprint, shape_bbox);
        if paint_ref_is_visible(&p) && style.width > 0.0 {
            let pad = 0.5 * style.width;
            self.record_painted_bounds(transform, shape_bbox.inflate(pad, pad));
        }
        let paint = self.paint_ref(p);
        self.ops.push(UiDisplayOp::Stroke {
            style: style.clone(),
            transform,
            paint,
            brush_transform,
            shape: RecordedShape::from_shape(shape),
        });
        self.record_op_fp(fp_before);
    }

    fn fill<'a>(
        &mut self,
        fill: Fill,
        transform: Affine,
        paint: impl Into<PaintRef<'a>>,
        brush_transform: Option<Affine>,
        shape: &impl Shape,
    ) {
        let fp_before = self.fingerprint;
        let p = paint.into();
        fp_mix(&mut self.fingerprint, 0x05);
        fp_affine(&mut self.fingerprint, transform);
        fp_paint_ref(&mut self.fingerprint, &p);
        if let Some(bt) = brush_transform {
            fp_affine(&mut self.fingerprint, bt);
        }
        let shape_bbox = shape.bounding_box();
        fp_rect(&mut self.fingerprint, shape_bbox);
        if paint_ref_is_visible(&p) {
            self.record_painted_bounds(transform, shape_bbox);
        }
        let paint = self.paint_ref(p);
        self.ops.push(UiDisplayOp::Fill {
            fill,
            transform,
            paint,
            brush_transform,
            shape: RecordedShape::from_shape(shape),
        });
        self.record_op_fp(fp_before);
    }

    fn draw_glyphs<'a, 's: 'a>(
        &'a mut self,
        font: &'a FontData,
        font_size: f32,
        hint: bool,
        normalized_coords: &'a [NormalizedCoord],
        embolden: vello_common::kurbo::Vec2,
        style: impl Into<StyleRef<'a>>,
        paint: impl Into<PaintRef<'a>>,
        brush_alpha: f32,
        transform: Affine,
        glyph_transform: Option<Affine>,
        glyphs: impl Iterator<Item = Glyph> + Clone,
    ) {
        let fp_before = self.fingerprint;
        let p = paint.into();
        fp_mix(&mut self.fingerprint, 0x06);
        fp_mix(&mut self.fingerprint, font.data.id());
        fp_mix(&mut self.fingerprint, u64::from(font_size.to_bits()));
        fp_mix(&mut self.fingerprint, u64::from(brush_alpha.to_bits()));
        fp_affine(&mut self.fingerprint, transform);
        fp_paint_ref(&mut self.fingerprint, &p);
        if let Some(gt) = glyph_transform {
            fp_affine(&mut self.fingerprint, gt);
        }
        let mut gx0 = f64::INFINITY;
        let mut gy0 = f64::INFINITY;
        let mut gx1 = f64::NEG_INFINITY;
        let mut gy1 = f64::NEG_INFINITY;
        let font_size_f64 = f64::from(font_size);
        let descender = font_size_f64 * 0.35;
        let glyphs_start = self.glyphs.len() as u32;
        for g in glyphs {
            fp_mix(&mut self.fingerprint, u64::from(g.id));
            fp_mix(
                &mut self.fingerprint,
                (u64::from(g.x.to_bits()) << 32) | u64::from(g.y.to_bits()),
            );
            let gx = f64::from(g.x);
            let gy = f64::from(g.y);
            gx0 = gx0.min(gx);
            gy0 = gy0.min(gy - font_size_f64);
            gx1 = gx1.max(gx + font_size_f64);
            gy1 = gy1.max(gy + descender);
            self.glyphs.push(glifo::Glyph {
                id: g.id,
                x: g.x,
                y: g.y,
            });
        }
        let glyphs_len = (self.glyphs.len() as u32) - glyphs_start;
        if brush_alpha > 0.0 && paint_ref_is_visible(&p) && gx0.is_finite() {
            self.record_painted_bounds(transform, Rect::new(gx0, gy0, gx1, gy1));
        }
        let coords_start = self.norm_coords.len() as u32;
        self.norm_coords.extend_from_slice(normalized_coords);
        let coords_len = (self.norm_coords.len() as u32) - coords_start;
        let paint = self.paint_ref(p);
        let style = match style.into() {
            StyleRef::Fill(fill) => RecordedGlyphStyle::Fill(fill),
            StyleRef::Stroke(stroke) => RecordedGlyphStyle::Stroke(stroke.clone()),
        };
        self.ops.push(UiDisplayOp::DrawGlyphs {
            font: font.clone(),
            font_size,
            hint,
            coords_start,
            coords_len,
            embolden,
            style,
            paint,
            brush_alpha,
            transform,
            glyph_transform,
            glyphs_start,
            glyphs_len,
        });
        self.record_op_fp(fp_before);
    }

    fn draw_box_shadow(
        &mut self,
        transform: Affine,
        rect: Rect,
        color: Color,
        radius: f64,
        std_dev: f64,
    ) {
        let fp_before = self.fingerprint;
        fp_mix(&mut self.fingerprint, 0x07);
        fp_affine(&mut self.fingerprint, transform);
        fp_rect(&mut self.fingerprint, rect);
        for ch in color.components {
            fp_mix(&mut self.fingerprint, u64::from(ch.to_bits()));
        }
        fp_mix(&mut self.fingerprint, radius.to_bits());
        fp_mix(&mut self.fingerprint, std_dev.to_bits());
        if color.components[3] > 0.0 {
            let pad = (std_dev * 3.0).max(0.0);
            self.record_painted_bounds(transform, rect.inflate(pad, pad));
        }
        self.ops.push(UiDisplayOp::BoxShadow {
            transform,
            rect,
            color,
            radius: radius as f32,
            std_dev: std_dev as f32,
        });
        self.record_op_fp(fp_before);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::UiDocument;
    use vello_gpu::portable::Pass;

    #[test]
    fn combines_safe_brightness_and_alpha_attenuation() {
        let filter = Filter::linear_list([
            FilterEffect::brightness(0.0),
            FilterEffect::opacity(0.8),
        ].into_iter());
        let Some(FilterPrimitive::ColorMatrix { matrix }) = combine_attenuation_filters(&filter) else {
            panic!("expected a combined color matrix");
        };
        assert_eq!([matrix[0], matrix[6], matrix[12], matrix[18]], [0.0, 0.0, 0.0, 0.8]);

        let clamped_chain = Filter::linear_list([
            FilterEffect::brightness(2.0),
            FilterEffect::brightness(0.5),
        ].into_iter());
        assert!(combine_attenuation_filters(&clamped_chain).is_none());

        // `filter: grayscale(1) brightness(0.58)` (used on tactical maps) stays inside [0, 1]^4
        // after grayscale, so it composes into a single exact 4x5 ColorMatrix.
        let map_chain = Filter::linear_list([
            FilterEffect::grayscale(1.0),
            FilterEffect::brightness(0.58),
        ].into_iter());
        let Some(FilterPrimitive::ColorMatrix { matrix: m }) = combine_attenuation_filters(&map_chain) else {
            panic!("expected grayscale(1) brightness(0.58) to combine into a single ColorMatrix");
        };
        assert!((m[0] - 0.2126 * 0.58).abs() < 1e-3, "r0={}", m[0]);
        assert!((m[1] - 0.7152 * 0.58).abs() < 1e-3, "g0={}", m[1]);
        assert!((m[2] - 0.0722 * 0.58).abs() < 1e-3, "b0={}", m[2]);
        assert!((m[18] - 1.0).abs() < 1e-4, "a={}", m[18]);
    }

    #[test]
    fn gpu_prepares_admitted_layers_masks_and_filters_without_cpu_raster() {
        let html = r#"<style>body{margin:0}.group{position:absolute;left:8px;top:8px;width:72px;height:72px;opacity:.6;overflow:hidden;border-radius:9px;transform:rotate(3deg)}.child{width:60px;height:60px;background:linear-gradient(blue,red);filter:brightness(.5);mask-image:linear-gradient(black,transparent)}.blur{position:absolute;left:40px;top:50px;width:20px;height:20px;background:green;filter:blur(2px)}</style><div class=group><div class=child></div></div><div class=blur></div>"#;
        let mut document = UiDocument::new(html, 100, 100, 1.0, vec![]).unwrap();
        let frame = document.prepare_gpu().unwrap();
        assert_eq!((frame.width, frame.height), (100, 100));
        assert!(
            frame
                .passes
                .iter()
                .any(|pass| matches!(pass, Pass::Filter { .. }))
        );
        assert!(
            frame
                .passes
                .iter()
                .any(|pass| matches!(pass, Pass::Blend { .. }))
        );
        assert!(matches!(document.painter, Some(crate::Painter::Gpu(_))));
        let exists = |target: u32| {
            target == 0
                || (target == 1 && frame.scratch)
                || (target >= 2
                    && ((target - 2) / 2) < frame.layer_pages[((target - 2) % 2) as usize] as u32)
        };
        for pass in &frame.passes {
            match pass {
                Pass::Strip {
                    target,
                    child,
                    instances,
                    ..
                } => {
                    assert!(exists(*target));
                    assert!(child.is_none_or(|child| exists(child) && child != *target));
                    assert_eq!(instances.len() % 24, 0);
                }
                Pass::Clear { target, instances } => {
                    assert!(exists(*target));
                    assert_eq!(instances.len() % 28, 0);
                }
                Pass::Blend {
                    even,
                    odd,
                    instances,
                } => {
                    assert!(frame.scratch && exists(*even) && exists(*odd));
                    assert_eq!(instances.len() % 32, 0);
                }
                Pass::Copy {
                    target,
                    source,
                    instances,
                } => {
                    assert!(exists(*target) && exists(*source) && target != source);
                    assert_eq!(instances.len() % 16, 0);
                }
                Pass::Filter {
                    target,
                    source,
                    instances,
                } => {
                    assert!(exists(*target) && exists(*source) && target != source);
                    assert!(*target >= 2 && *source >= 2);
                    assert_eq!(instances.len() % 36, 0);
                }
            }
        }
    }

    #[test]
    fn gpu_rejects_unportable_custom_paint_instead_of_returning_partial_output() {
        let mut painter = GpuPainter::new(20, 20).unwrap();
        painter.begin(20, 20);
        let custom: Paint = Paint::Custom(Arc::new(42_u32));
        painter.fill(
            Fill::NonZero,
            Affine::IDENTITY,
            &custom,
            None,
            &Rect::new(0., 0., 20., 20.),
        );
        assert!(painter.finish().unwrap_err().starts_with("ui-gpu-paint:"));
    }

    #[test]
    fn cpu_color_matrix_is_a_recoverable_error_while_gpu_prepares_it() {
        let mut document = UiDocument::new(
            "<div style='width:20px;height:20px;background:red;filter:brightness(.5)'></div>",
            32,
            32,
            1.0,
            vec![],
        )
        .unwrap();
        assert!(
            document
                .paint()
                .unwrap_err()
                .starts_with("ui-cpu-unsupported-filter:")
        );
        assert!(
            document
                .prepare_gpu()
                .unwrap()
                .passes
                .iter()
                .any(|pass| matches!(pass, Pass::Filter { .. }))
        );
        let node = document.query(document.root(), "div").unwrap()[0];
        document
            .set_attribute(
                node,
                "style",
                Some("width:20px;height:20px;background:red".into()),
            )
            .unwrap();
        assert_eq!(document.paint().unwrap().len(), 32 * 32 * 4);
    }

    #[cfg(feature = "gpu-wgpu")]
    #[test]
    fn direct_gpu_painter_preserves_blend_mode_for_css_mask_image() {
        let mut scene = Scene::new(120, 40);
        let mut layers = Vec::new();
        let mut path_scratch = vello_common::kurbo::BezPath::new();
        let rect = Rect::new(0.0, 0.0, 120.0, 28.0);
        push_direct_gpu_layer(
            &mut scene,
            &mut layers,
            &mut path_scratch,
            Fill::NonZero,
            BlendMode::default(),
            1.0,
            Affine::IDENTITY,
            &rect,
            None,
            None,
        );
        scene.set_paint(PaintType::Solid(Color::WHITE));
        scene.fill_path(&rect.into_path(0.1));
        push_direct_gpu_layer(
            &mut scene,
            &mut layers,
            &mut path_scratch,
            Fill::NonZero,
            BlendMode::from(vello_common::peniko::Compose::DestIn),
            1.0,
            Affine::IDENTITY,
            &rect,
            None,
            None,
        );
        scene.set_paint(PaintType::Solid(Color::BLACK));
        scene.fill_path(&rect.into_path(0.1));
        while let Some(kind) = layers.pop() {
            match kind {
                LayerKind::Layer => {
                    scene.pop_layer();
                    scene.pop_clip();
                }
                LayerKind::Clip => scene.pop_clip(),
            }
        }
        let mut prep = Preparation::new(4096).unwrap();
        prep.begin();
        let frame = prep.prepare(&mut scene).unwrap();
        assert!(
            frame
                .passes
                .iter()
                .any(|pass| matches!(pass, Pass::Blend { .. })),
            "expected Pass::Blend for CSS mask-image DestIn layer in DirectGpuPainter"
        );
    }

    #[cfg(feature = "gpu-wgpu")]
    #[test]
    fn direct_gpu_painter_decouples_rounded_backdrop_blur_and_keeps_exotic_fallback() {
        let html = r#"<style>
            body { margin: 0; overflow: hidden; }
            .hud {
                position: absolute;
                left: 16px;
                top: 20px;
                width: 140px;
                height: 44px;
                border-radius: 12px;
                background: rgba(16, 20, 28, 0.55);
                backdrop-filter: blur(8px) saturate(1.25);
            }
            .pill {
                position: absolute;
                left: 200px;
                top: 20px;
                width: 40px;
                height: 40px;
                border-radius: 50%;
                background: rgba(255, 255, 255, 0.12);
                backdrop-filter: blur(6px);
            }
        </style><div class="hud"></div><div class="pill"></div>"#;
        let mut document = UiDocument::new(html, 320, 120, 1.0, vec![]).unwrap();
        let mut scene = Scene::new(320, 120);
        let mut prep = Preparation::new(4096).unwrap();
        let images = document
            .paint_vello_gpu(&mut scene, &mut prep.resources, true)
            .unwrap()
            .expect("initial paint should produce DirectGpuImages");
        assert!(
            !scene.has_backdrop_filter(),
            "standard rounded/circular backdrop-filter blur must decouple from Vello scene"
        );
        assert_eq!(images.backdrop_blur_rects.len(), 2);
        let hud = &images.backdrop_blur_rects[0];
        assert!((hud.x0 - 16.0).abs() < 0.5 && (hud.y0 - 20.0).abs() < 0.5);
        assert!((hud.x1 - 156.0).abs() < 0.5 && (hud.y1 - 64.0).abs() < 0.5);
        assert!((hud.radii[0] - 12.0).abs() < 1.0);
        assert!((hud.std_deviation - 8.0).abs() < 0.1);
        let pill = &images.backdrop_blur_rects[1];
        assert!((pill.radii[0] - 20.0).abs() < 1.0 && (pill.radii[2] - 20.0).abs() < 1.0);

        // Rotated backdrop-filter must conservatively stay on Vello's native backdrop path.
        let exotic_html = r#"<style>
            body { margin: 0; }
            .rot {
                position: absolute;
                left: 20px;
                top: 20px;
                width: 80px;
                height: 40px;
                transform: rotate(15deg);
                backdrop-filter: blur(6px);
            }
        </style><div class="rot"></div>"#;
        let mut exotic_doc = UiDocument::new(exotic_html, 200, 120, 1.0, vec![]).unwrap();
        let mut exotic_scene = Scene::new(200, 120);
        let mut exotic_prep = Preparation::new(4096).unwrap();
        let exotic_images = exotic_doc
            .paint_vello_gpu(&mut exotic_scene, &mut exotic_prep.resources, true)
            .unwrap()
            .expect("exotic paint should produce DirectGpuImages");
        assert!(
            exotic_scene.has_backdrop_filter(),
            "rotated backdrop-filter must retain Vello backdrop fallback"
        );
        assert!(exotic_images.backdrop_blur_rects.is_empty());

        // Overlapping DOM panel with backdrop-filter must retain Vello's native backdrop path so
        // earlier-painted DOM siblings underneath are properly blurred per CSS Filter Effects L2.
        let layered_html = r#"<style>
            body { margin: 0; overflow: hidden; }
            .underlay {
                position: absolute;
                inset: 0;
                background: #cf0032;
            }
            .overlay {
                position: absolute;
                inset: 0;
                background: rgba(16, 16, 20, 0.35);
                backdrop-filter: blur(12px);
            }
        </style><div class="underlay"></div><div class="overlay"></div>"#;
        let mut layered_doc = UiDocument::new(layered_html, 320, 120, 1.0, vec![]).unwrap();
        let mut layered_scene = Scene::new(320, 120);
        let mut layered_prep = Preparation::new(4096).unwrap();
        let layered_images = layered_doc
            .paint_vello_gpu(&mut layered_scene, &mut layered_prep.resources, true)
            .unwrap()
            .expect("layered paint should produce DirectGpuImages");
        assert!(
            layered_scene.has_backdrop_filter(),
            "backdrop-filter overlapping earlier UI elements must stay on Vello's native backdrop path"
        );
        assert!(
            layered_images.backdrop_blur_rects.is_empty(),
            "overlapping DOM backdrop-filter must not be decoupled to 3D-only blur pass"
        );
    }
}
