//! First-class Rust HTML5 Canvas2D rasterizer backed by `vello_cpu` + `kurbo` + `peniko` + `parley`.
//! Single authority for both UI `<canvas>` elements (zero-copy `Arc<Vec<u8>>` into Blitz `UiDocument`)
//! and offscreen procedural textures (e.g. Three.js `CanvasTexture`), eliminating external native
//! canvas packages and PNG/base64 round-trips across all platforms.

use parley::{FontContext, Layout, LayoutContext, PositionedLayoutItem, StyleProperty};
use std::f64::consts::TAU;
use std::sync::{Arc, Mutex, OnceLock};
use vello_common::kurbo::{Affine, Arc as KurboArc, BezPath, Cap, Join, Point, Rect, RoundedRect, Shape, Stroke, Vec2};
use vello_common::paint::{ImageSource, PaintType};
use vello_common::peniko::{
    BlendMode, Color, ColorStop, ColorStops, Compose, Extend, Fill, Gradient, GradientKind,
    ImageBrush, ImageQuality, ImageSampler, LinearGradientPosition, Mix,
    RadialGradientPosition,
};
use vello_common::pixmap::Pixmap;
use vello_cpu::{
    RasterizerSettings, RenderContext, RenderMode, RenderSettings, Resources, TargetInit,
};

fn shared_font_ctx() -> &'static Mutex<FontContext> {
    static CTX: OnceLock<Mutex<FontContext>> = OnceLock::new();
    CTX.get_or_init(|| Mutex::new(FontContext::default()))
}

struct SharedFontCache {
    by_key: std::collections::HashMap<(usize, u64), Arc<Vec<u8>>>,
    canvas_registered: std::collections::HashSet<(usize, u64)>,
}

fn shared_font_cache() -> &'static Mutex<SharedFontCache> {
    static CACHE: OnceLock<Mutex<SharedFontCache>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(SharedFontCache {
            by_key: std::collections::HashMap::new(),
            canvas_registered: std::collections::HashSet::new(),
        })
    })
}

fn font_content_key(bytes: &[u8]) -> (usize, u64) {
    let mut hash = 0xCBF29CE484222325u64;
    for &b in bytes {
        hash = (hash ^ u64::from(b)).wrapping_mul(0x100000001B3);
    }
    (bytes.len(), hash)
}

/// `AsRef<[u8]>` wrapper around a shared `Arc<Vec<u8>>` font buffer for zero-copy `Bytes::from_owner`.
#[derive(Clone)]
pub struct SharedFontBytes(pub Arc<Vec<u8>>);

impl AsRef<[u8]> for SharedFontBytes {
    #[inline]
    fn as_ref(&self) -> &[u8] {
        self.0.as_slice()
    }
}

/// Interns raw or decoded font bytes by `(len, content_hash)` so identical fonts shared between
/// Blitz `@font-face`, `UiDocument::add_font`, and Canvas2D occupy a single `Arc<Vec<u8>>`.
pub fn intern_shared_font_bytes(mut bytes: Vec<u8>) -> Arc<Vec<u8>> {
    let key = font_content_key(&bytes);
    if let Ok(mut cache) = shared_font_cache().lock() {
        if let Some(existing) = cache.by_key.get(&key) {
            if existing.as_slice() == bytes.as_slice() {
                return existing.clone();
            }
        }
        bytes.shrink_to_fit();
        let arc = Arc::new(bytes);
        cache.by_key.insert(key, arc.clone());
        return arc;
    }
    bytes.shrink_to_fit();
    Arc::new(bytes)
}

/// Register already-decoded shared font bytes into the Canvas2D font registry without cloning.
pub fn register_canvas_font_shared(decoded: Arc<Vec<u8>>) {
    if decoded.is_empty() {
        return;
    }
    let key = font_content_key(&decoded);
    if let Ok(mut cache) = shared_font_cache().lock() {
        if !cache.canvas_registered.insert(key) {
            return;
        }
    }
    if let Ok(mut ctx) = shared_font_ctx().lock() {
        use parley::fontique::{Blob, GenericFamily};
        let registered = ctx.collection.register_fonts(Blob::new(decoded), None);
        let family_ids: Vec<_> = registered.into_iter().map(|(id, _)| id).collect();
        if !family_ids.is_empty() {
            for generic in [
                GenericFamily::SansSerif,
                GenericFamily::Serif,
                GenericFamily::Monospace,
                GenericFamily::SystemUi,
            ] {
                ctx.collection
                    .append_generic_families(generic, family_ids.iter().copied());
            }
        }
    }
}

/// Register raw/compressed font bytes from a borrowed slice into the shared Canvas2D font
/// registry without cloning if the payload has already been registered.
pub fn register_canvas_font_slice(bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    let raw_key = font_content_key(bytes);
    if let Ok(cache) = shared_font_cache().lock() {
        if cache.canvas_registered.contains(&raw_key) {
            return;
        }
    }
    let decoded = blitz_dom::decode_font_bytes(bytes).into_owned();
    let shared = intern_shared_font_bytes(decoded);
    register_canvas_font_shared(shared);
    if let Ok(mut cache) = shared_font_cache().lock() {
        cache.canvas_registered.insert(raw_key);
    }
}

/// Register font bytes into the shared Canvas2D font registry (e.g. Inter, Saira, CJK system font).
pub fn register_canvas_font(bytes: Vec<u8>) {
    if bytes.is_empty() {
        return;
    }
    let decoded = match blitz_dom::decode_font_bytes(&bytes) {
        std::borrow::Cow::Borrowed(_) => bytes,
        std::borrow::Cow::Owned(v) => v,
    };
    let shared = intern_shared_font_bytes(decoded);
    register_canvas_font_shared(shared);
}

#[derive(Clone, Debug)]
enum CanvasPaint {
    Solid(Color),
    Linear {
        x0: f32,
        y0: f32,
        x1: f32,
        y1: f32,
        stops: Vec<(f32, Color)>,
    },
    Radial {
        x0: f32,
        y0: f32,
        r0: f32,
        x1: f32,
        y1: f32,
        r1: f32,
        stops: Vec<(f32, Color)>,
    },
}

impl CanvasPaint {
    fn to_vello(&self, alpha_mul: f32) -> PaintType {
        let a = alpha_mul.clamp(0.0, 1.0);
        match self {
            CanvasPaint::Solid(c) => {
                if (a - 1.0).abs() < 1e-5 {
                    PaintType::Solid(*c)
                } else {
                    PaintType::Solid(c.multiply_alpha(a))
                }
            }
            CanvasPaint::Linear {
                x0,
                y0,
                x1,
                y1,
                stops,
            } => {
                let mut cs = ColorStops::new();
                for &(off, c) in stops {
                    cs.push(ColorStop {
                        offset: off.clamp(0.0, 1.0),
                        color: c.multiply_alpha(a).into(),
                    });
                }
                if cs.is_empty() {
                    return PaintType::Solid(Color::TRANSPARENT);
                }
                PaintType::Gradient(Gradient {
                    kind: GradientKind::Linear(LinearGradientPosition {
                        start: Point::new(f64::from(*x0), f64::from(*y0)),
                        end: Point::new(f64::from(*x1), f64::from(*y1)),
                    }),
                    extend: Extend::Pad,
                    stops: cs,
                    ..Default::default()
                })
            }
            CanvasPaint::Radial {
                x0,
                y0,
                r0,
                x1,
                y1,
                r1,
                stops,
            } => {
                let mut cs = ColorStops::new();
                for &(off, c) in stops {
                    cs.push(ColorStop {
                        offset: off.clamp(0.0, 1.0),
                        color: c.multiply_alpha(a).into(),
                    });
                }
                if cs.is_empty() {
                    return PaintType::Solid(Color::TRANSPARENT);
                }
                PaintType::Gradient(Gradient {
                    kind: GradientKind::Radial(RadialGradientPosition {
                        start_center: Point::new(f64::from(*x0), f64::from(*y0)),
                        start_radius: r0.max(0.0),
                        end_center: Point::new(f64::from(*x1), f64::from(*y1)),
                        end_radius: r1.max(0.0001),
                    }),
                    extend: Extend::Pad,
                    stops: cs,
                    ..Default::default()
                })
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TextAlign {
    Start,
    Left,
    Center,
    Right,
    End,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TextBaseline {
    Top,
    Hanging,
    Middle,
    Alphabetic,
    Ideographic,
    Bottom,
}

#[derive(Clone)]
struct CanvasState {
    transform: Affine,
    fill_paint: CanvasPaint,
    stroke_paint: CanvasPaint,
    line_width: f64,
    line_cap: Cap,
    line_join: Join,
    miter_limit: f64,
    dash_pattern: Vec<f64>,
    dash_offset: f64,
    global_alpha: f32,
    blend_mode: BlendMode,
    font_size: f32,
    font_weight: f32,
    font_family: String,
    text_align: TextAlign,
    text_baseline: TextBaseline,
    clip_count: usize,
}

impl Default for CanvasState {
    fn default() -> Self {
        Self {
            transform: Affine::IDENTITY,
            fill_paint: CanvasPaint::Solid(Color::BLACK),
            stroke_paint: CanvasPaint::Solid(Color::BLACK),
            line_width: 1.0,
            line_cap: Cap::Butt,
            line_join: Join::Miter,
            miter_limit: 10.0,
            dash_pattern: Vec::new(),
            dash_offset: 0.0,
            global_alpha: 1.0,
            blend_mode: BlendMode::default(),
            font_size: 10.0,
            font_weight: 400.0,
            font_family: "sans-serif".to_owned(),
            text_align: TextAlign::Start,
            text_baseline: TextBaseline::Alphabetic,
            clip_count: 0,
        }
    }
}

impl CanvasState {
    fn stroke_style(&self) -> Stroke {
        let mut s = Stroke::new(self.line_width.max(0.0))
            .with_caps(self.line_cap)
            .with_join(self.line_join)
            .with_miter_limit(self.miter_limit);
        if !self.dash_pattern.is_empty() {
            s = s.with_dashes(self.dash_offset, self.dash_pattern.clone());
        }
        s
    }
}

pub struct Canvas2D {
    width: u16,
    height: u16,
    pixmap: Pixmap,
    ctx: RenderContext,
    resources: Resources,
    path: BezPath,
    path_has_point: bool,
    path_last: Point,
    path_stack: Vec<(BezPath, Point, bool)>,
    state: CanvasState,
    stack: Vec<CanvasState>,
    has_pending: bool,
    clear_before_flush: bool,
    revision: u64,
    cached_straight: Option<(u64, Arc<Vec<u8>>)>,
    layout_ctx: LayoutContext<[u8; 4]>,
}

impl Canvas2D {
    fn single_thread_render_settings() -> RenderSettings {
        RenderSettings {
            // Use the single-threaded dispatcher per Canvas2D instance.
            // `RenderSettings::default()` spawns a dedicated rayon ThreadPool
            // (up to 8 OS threads + per-thread scratch buffers) for EVERY
            // RenderContext, so procedural scenes holding 500+ CanvasTextures
            // exhaust the OS thread limit (~4096 on macOS) and panic.
            num_threads: 0,
            ..RenderSettings::default()
        }
    }

    pub fn new(width: u32, height: u32) -> Self {
        let w = width.clamp(1, 4096) as u16;
        let h = height.clamp(1, 4096) as u16;
        let settings = Self::single_thread_render_settings();
        Self {
            width: w,
            height: h,
            pixmap: Pixmap::new(w, h),
            ctx: RenderContext::new_with(w, h, settings),
            resources: Resources::new(),
            path: BezPath::new(),
            path_has_point: false,
            path_last: Point::ZERO,
            path_stack: Vec::new(),
            state: CanvasState::default(),
            stack: Vec::new(),
            has_pending: false,
            clear_before_flush: true,
            revision: 1,
            cached_straight: None,
            layout_ctx: LayoutContext::new(),
        }
    }

    pub fn width(&self) -> u32 {
        u32::from(self.width)
    }

    pub fn height(&self) -> u32 {
        u32::from(self.height)
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn resize(&mut self, width: u32, height: u32) {
        let prev_area = u32::from(self.width) * u32::from(self.height);
        let w = width.clamp(1, 4096) as u16;
        let h = height.clamp(1, 4096) as u16;
        let next_area = u32::from(w) * u32::from(h);
        self.width = w;
        self.height = h;
        self.pixmap = Pixmap::new(w, h);
        if (w <= 1 && h <= 1) || next_area.saturating_mul(4) <= prev_area {
            // Rebuilding the rasterizer on substantial shrink (including the
            // `canvas.width = 0` release idiom) drops retained tile/strip scratch capacity.
            self.ctx = RenderContext::new_with(w, h, Self::single_thread_render_settings());
            self.resources = Resources::new();
            self.path = BezPath::new();
            self.path_stack = Vec::new();
            self.stack = Vec::new();
        } else {
            self.ctx.reset_and_resize(w, h);
            self.path.truncate(0);
            self.path_stack.clear();
            self.stack.clear();
        }
        self.path_has_point = false;
        self.state = CanvasState::default();
        self.has_pending = false;
        self.clear_before_flush = true;
        self.bump_revision();
    }

    #[inline]
    fn bump_revision(&mut self) {
        self.revision = self.revision.wrapping_add(1).max(1);
        self.cached_straight = None;
    }

    fn flush(&mut self) {
        if !self.has_pending && !self.clear_before_flush {
            return;
        }
        // Pop any active clips before rendering; re-pushing happens only within a flush batch.
        // Wait: `vello_cpu::RenderContext::pop_clip` allows pending clips, while layers must be balanced.
        self.ctx.flush();
        let target_init = if self.clear_before_flush {
            TargetInit::Clear(Color::TRANSPARENT)
        } else {
            TargetInit::SrcOver
        };
        let settings = RasterizerSettings {
            render_mode: RenderMode::OptimizeSpeed,
            target_init,
            offset: (0, 0),
            ..RasterizerSettings::default()
        };
        self.ctx
            .render_with(self.pixmap.as_mut(), &mut self.resources, settings);
        self.ctx.reset();
        self.has_pending = false;
        self.clear_before_flush = false;
    }

    pub fn save(&mut self) {
        let mut snap = self.state.clone();
        snap.clip_count = 0;
        self.stack.push(self.state.clone());
        // Track clips pushed after this save separately so restore() pops only them.
        self.state.clip_count = 0;
        let _ = snap;
    }

    pub fn restore(&mut self) {
        if let Some(prev) = self.stack.pop() {
            for _ in 0..self.state.clip_count {
                self.ctx.pop_clip();
            }
            self.state = prev;
        }
    }

    pub fn set_transform(&mut self, a: f64, b: f64, c: f64, d: f64, e: f64, f: f64) {
        if a.is_finite()
            && b.is_finite()
            && c.is_finite()
            && d.is_finite()
            && e.is_finite()
            && f.is_finite()
        {
            self.state.transform = Affine::new([a, b, c, d, e, f]);
        }
    }

    pub fn reset_transform(&mut self) {
        self.state.transform = Affine::IDENTITY;
    }

    pub fn transform(&mut self, a: f64, b: f64, c: f64, d: f64, e: f64, f: f64) {
        if a.is_finite()
            && b.is_finite()
            && c.is_finite()
            && d.is_finite()
            && e.is_finite()
            && f.is_finite()
        {
            self.state.transform *= Affine::new([a, b, c, d, e, f]);
        }
    }

    pub fn translate(&mut self, x: f64, y: f64) {
        if x.is_finite() && y.is_finite() {
            self.state.transform *= Affine::translate(Vec2::new(x, y));
        }
    }

    pub fn rotate(&mut self, angle: f64) {
        if angle.is_finite() {
            self.state.transform *= Affine::rotate(angle);
        }
    }

    pub fn scale(&mut self, sx: f64, sy: f64) {
        if sx.is_finite() && sy.is_finite() {
            self.state.transform *= Affine::scale_non_uniform(sx, sy);
        }
    }

    pub fn set_global_alpha(&mut self, alpha: f64) {
        if alpha.is_finite() && (0.0..=1.0).contains(&alpha) {
            self.state.global_alpha = alpha as f32;
        }
    }

    pub fn set_global_composite_operation(&mut self, op: &str) {
        self.state.blend_mode = parse_composite_op(op);
    }

    pub fn set_fill_color_css(&mut self, css: &str) {
        if let Some(c) = parse_css_color(css) {
            self.state.fill_paint = CanvasPaint::Solid(c);
        }
    }

    pub fn set_stroke_color_css(&mut self, css: &str) {
        if let Some(c) = parse_css_color(css) {
            self.state.stroke_paint = CanvasPaint::Solid(c);
        }
    }

    pub fn set_fill_linear_gradient(
        &mut self,
        x0: f64,
        y0: f64,
        x1: f64,
        y1: f64,
        offsets: &[f64],
        colors: &[String],
    ) {
        let stops = parse_gradient_stops(offsets, colors);
        self.state.fill_paint = CanvasPaint::Linear {
            x0: x0 as f32,
            y0: y0 as f32,
            x1: x1 as f32,
            y1: y1 as f32,
            stops,
        };
    }

    pub fn set_stroke_linear_gradient(
        &mut self,
        x0: f64,
        y0: f64,
        x1: f64,
        y1: f64,
        offsets: &[f64],
        colors: &[String],
    ) {
        let stops = parse_gradient_stops(offsets, colors);
        self.state.stroke_paint = CanvasPaint::Linear {
            x0: x0 as f32,
            y0: y0 as f32,
            x1: x1 as f32,
            y1: y1 as f32,
            stops,
        };
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_fill_radial_gradient(
        &mut self,
        x0: f64,
        y0: f64,
        r0: f64,
        x1: f64,
        y1: f64,
        r1: f64,
        offsets: &[f64],
        colors: &[String],
    ) {
        let stops = parse_gradient_stops(offsets, colors);
        self.state.fill_paint = CanvasPaint::Radial {
            x0: x0 as f32,
            y0: y0 as f32,
            r0: r0 as f32,
            x1: x1 as f32,
            y1: y1 as f32,
            r1: r1 as f32,
            stops,
        };
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_stroke_radial_gradient(
        &mut self,
        x0: f64,
        y0: f64,
        r0: f64,
        x1: f64,
        y1: f64,
        r1: f64,
        offsets: &[f64],
        colors: &[String],
    ) {
        let stops = parse_gradient_stops(offsets, colors);
        self.state.stroke_paint = CanvasPaint::Radial {
            x0: x0 as f32,
            y0: y0 as f32,
            r0: r0 as f32,
            x1: x1 as f32,
            y1: y1 as f32,
            r1: r1 as f32,
            stops,
        };
    }

    pub fn set_line_width(&mut self, w: f64) {
        if w.is_finite() && w > 0.0 {
            self.state.line_width = w;
        }
    }

    pub fn set_line_cap(&mut self, cap: &str) {
        self.state.line_cap = match cap {
            "round" => Cap::Round,
            "square" => Cap::Square,
            _ => Cap::Butt,
        };
    }

    pub fn set_line_join(&mut self, join: &str) {
        self.state.line_join = match join {
            "round" => Join::Round,
            "bevel" => Join::Bevel,
            _ => Join::Miter,
        };
    }

    pub fn set_miter_limit(&mut self, limit: f64) {
        if limit.is_finite() && limit > 0.0 {
            self.state.miter_limit = limit;
        }
    }

    pub fn set_line_dash(&mut self, dashes: &[f64]) {
        if dashes.iter().all(|d| d.is_finite() && *d >= 0.0) {
            if dashes.len() % 2 == 1 {
                let mut doubled = Vec::with_capacity(dashes.len() * 2);
                doubled.extend_from_slice(dashes);
                doubled.extend_from_slice(dashes);
                self.state.dash_pattern = doubled;
            } else {
                self.state.dash_pattern = dashes.to_vec();
            }
        }
    }

    pub fn set_line_dash_offset(&mut self, offset: f64) {
        if offset.is_finite() {
            self.state.dash_offset = offset;
        }
    }

    pub fn set_font(&mut self, font: &str) {
        let (size, weight, family) = parse_css_font(font);
        self.state.font_size = size;
        self.state.font_weight = weight;
        self.state.font_family = family;
    }

    pub fn set_text_align(&mut self, align: &str) {
        self.state.text_align = match align {
            "left" => TextAlign::Left,
            "right" => TextAlign::Right,
            "center" => TextAlign::Center,
            "end" => TextAlign::End,
            _ => TextAlign::Start,
        };
    }

    pub fn set_text_baseline(&mut self, baseline: &str) {
        self.state.text_baseline = match baseline {
            "top" => TextBaseline::Top,
            "hanging" => TextBaseline::Hanging,
            "middle" => TextBaseline::Middle,
            "ideographic" => TextBaseline::Ideographic,
            "bottom" => TextBaseline::Bottom,
            _ => TextBaseline::Alphabetic,
        };
    }

    // ---- Path building (points are stored in device/canvas space per HTML5 Canvas spec) ----

    pub fn begin_path(&mut self) {
        self.path.truncate(0);
        self.path_has_point = false;
    }

    pub fn push_path(&mut self) {
        let saved = std::mem::take(&mut self.path);
        self.path_stack
            .push((saved, self.path_last, self.path_has_point));
        self.path_last = Point::ZERO;
        self.path_has_point = false;
    }

    pub fn pop_path(&mut self) {
        if let Some((saved, last, has_point)) = self.path_stack.pop() {
            self.path = saved;
            self.path_last = last;
            self.path_has_point = has_point;
        }
    }

    pub fn close_path(&mut self) {
        if self.path_has_point {
            self.path.close_path();
        }
    }

    pub fn move_to(&mut self, x: f64, y: f64) {
        if x.is_finite() && y.is_finite() {
            let p = self.state.transform * Point::new(x, y);
            self.path.move_to(p);
            self.path_last = p;
            self.path_has_point = true;
        }
    }

    pub fn line_to(&mut self, x: f64, y: f64) {
        if x.is_finite() && y.is_finite() {
            let p = self.state.transform * Point::new(x, y);
            if self.path_has_point {
                self.path.line_to(p);
            } else {
                self.path.move_to(p);
                self.path_has_point = true;
            }
            self.path_last = p;
        }
    }

    pub fn quadratic_curve_to(&mut self, cpx: f64, cpy: f64, x: f64, y: f64) {
        if cpx.is_finite() && cpy.is_finite() && x.is_finite() && y.is_finite() {
            let cp = self.state.transform * Point::new(cpx, cpy);
            let p = self.state.transform * Point::new(x, y);
            if !self.path_has_point {
                self.path.move_to(cp);
                self.path_has_point = true;
            }
            self.path.quad_to(cp, p);
            self.path_last = p;
        }
    }

    pub fn bezier_curve_to(&mut self, cp1x: f64, cp1y: f64, cp2x: f64, cp2y: f64, x: f64, y: f64) {
        if cp1x.is_finite()
            && cp1y.is_finite()
            && cp2x.is_finite()
            && cp2y.is_finite()
            && x.is_finite()
            && y.is_finite()
        {
            let cp1 = self.state.transform * Point::new(cp1x, cp1y);
            let cp2 = self.state.transform * Point::new(cp2x, cp2y);
            let p = self.state.transform * Point::new(x, y);
            if !self.path_has_point {
                self.path.move_to(cp1);
                self.path_has_point = true;
            }
            self.path.curve_to(cp1, cp2, p);
            self.path_last = p;
        }
    }

    pub fn rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        if x.is_finite() && y.is_finite() && w.is_finite() && h.is_finite() {
            let t = self.state.transform;
            let p0 = t * Point::new(x, y);
            let p1 = t * Point::new(x + w, y);
            let p2 = t * Point::new(x + w, y + h);
            let p3 = t * Point::new(x, y + h);
            self.path.move_to(p0);
            self.path.line_to(p1);
            self.path.line_to(p2);
            self.path.line_to(p3);
            self.path.close_path();
            self.path_last = p0;
            self.path_has_point = true;
        }
    }

    pub fn round_rect(&mut self, x: f64, y: f64, w: f64, h: f64, radius: f64) {
        if x.is_finite() && y.is_finite() && w.is_finite() && h.is_finite() {
            let r = radius.max(0.0).min(w.abs() * 0.5).min(h.abs() * 0.5);
            let rr = RoundedRect::new(x, y, x + w, y + h, r);
            let mut local = rr.into_path(0.1);
            local.apply_affine(self.state.transform);
            for el in local.elements() {
                self.path.push(*el);
            }
            self.path_last = self.state.transform * Point::new(x, y);
            self.path_has_point = true;
        }
    }

    pub fn arc(&mut self, cx: f64, cy: f64, radius: f64, start: f64, end: f64, ccw: bool) {
        self.ellipse(cx, cy, radius, radius, 0.0, start, end, ccw);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn ellipse(
        &mut self,
        cx: f64,
        cy: f64,
        rx: f64,
        ry: f64,
        rotation: f64,
        start: f64,
        end: f64,
        ccw: bool,
    ) {
        if !cx.is_finite()
            || !cy.is_finite()
            || !rx.is_finite()
            || !ry.is_finite()
            || rx < 0.0
            || ry < 0.0
            || !start.is_finite()
            || !end.is_finite()
            || !rotation.is_finite()
        {
            return;
        }
        let mut sweep = end - start;
        if ccw {
            if sweep <= -TAU {
                sweep = -TAU;
            } else {
                while sweep >= 0.0 {
                    sweep -= TAU;
                }
                if sweep <= -TAU {
                    sweep = -TAU;
                }
            }
        } else if sweep >= TAU {
            sweep = TAU;
        } else {
            while sweep <= 0.0 {
                sweep += TAU;
            }
            if sweep >= TAU {
                sweep = TAU;
            }
        }
        if (end - start).abs() < 1e-12 {
            sweep = 0.0;
        }
        let arc = KurboArc::new(Point::new(cx, cy), Vec2::new(rx, ry), start, sweep, rotation);
        let (sin_r, cos_r) = rotation.sin_cos();
        let (sin_s, cos_s) = start.sin_cos();
        let start_pt = Point::new(
            cx + cos_r * (rx * cos_s) - sin_r * (ry * sin_s),
            cy + sin_r * (rx * cos_s) + cos_r * (ry * sin_s),
        );
        let mut local = BezPath::new();
        let mut first = true;
        arc.to_cubic_beziers(0.1, |p1, p2, p3| {
            if first {
                local.move_to(start_pt);
                first = false;
            }
            local.curve_to(p1, p2, p3);
        });
        if first {
            local.move_to(start_pt);
        }
        local.apply_affine(self.state.transform);
        let mut is_start = true;
        for el in local.elements() {
            match *el {
                vello_common::kurbo::PathEl::MoveTo(p) if is_start => {
                    is_start = false;
                    if self.path_has_point {
                        self.path.line_to(p);
                    } else {
                        self.path.move_to(p);
                        self.path_has_point = true;
                    }
                    self.path_last = p;
                }
                other => {
                    self.path.push(other);
                    if let Some(ep) = other.end_point() {
                        self.path_last = ep;
                    }
                }
            }
        }
    }

    pub fn arc_to(&mut self, x1: f64, y1: f64, x2: f64, y2: f64, radius: f64) {
        if !x1.is_finite()
            || !y1.is_finite()
            || !x2.is_finite()
            || !y2.is_finite()
            || !radius.is_finite()
            || radius < 0.0
        {
            return;
        }
        let inv = self.state.transform.inverse();
        let p0 = if self.path_has_point {
            inv * self.path_last
        } else {
            self.move_to(x1, y1);
            return;
        };
        let p1 = Point::new(x1, y1);
        let p2 = Point::new(x2, y2);
        let v1 = p0 - p1;
        let v2 = p2 - p1;
        let len1 = v1.hypot();
        let len2 = v2.hypot();
        if len1 < 1e-9 || len2 < 1e-9 || radius < 1e-9 {
            self.line_to(x1, y1);
            return;
        }
        let u1 = v1 / len1;
        let u2 = v2 / len2;
        let cross = u1.x * u2.y - u1.y * u2.x;
        if cross.abs() < 1e-9 {
            self.line_to(x1, y1);
            return;
        }
        let dot = (u1.x * u2.x + u1.y * u2.y).clamp(-1.0, 1.0);
        let half_angle = dot.acos() * 0.5;
        let tangent_dist = radius / half_angle.tan();
        let t1 = p1 + u1 * tangent_dist;
        let t2 = p1 + u2 * tangent_dist;
        let bisector = u1 + u2;
        let blen = bisector.hypot();
        let center = p1 + (bisector / blen) * (radius / half_angle.sin());
        let a1 = (t1.y - center.y).atan2(t1.x - center.x);
        let a2 = (t2.y - center.y).atan2(t2.x - center.x);
        let ccw = cross > 0.0;
        self.line_to(t1.x, t1.y);
        self.arc(center.x, center.y, radius, a1, a2, ccw);
    }

    // ---- Drawing operations ----

    pub fn clear_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() || w == 0.0 || h == 0.0
        {
            return;
        }
        let no_clips = self.state.clip_count == 0 && self.stack.iter().all(|s| s.clip_count == 0);
        let c = self.state.transform.as_coeffs();
        let axis_aligned = c[1].abs() <= 1e-6 && c[2].abs() <= 1e-6;
        if no_clips && axis_aligned {
            let x0 = x.min(x + w);
            let x1 = x.max(x + w);
            let y0 = y.min(y + h);
            let y1 = y.max(y + h);
            let p0 = self.state.transform * Point::new(x0, y0);
            let p1 = self.state.transform * Point::new(x1, y1);
            let dx0 = p0.x.min(p1.x);
            let dx1 = p0.x.max(p1.x);
            let dy0 = p0.y.min(p1.y);
            let dy1 = p0.y.max(p1.y);
            let canvas_w = f64::from(self.width);
            let canvas_h = f64::from(self.height);
            // Allow 0.51 device-pixel tolerance for DPR-scaled canvases whose physical buffer was
            // rounded via `Math.round(cssW * dpr)` before `setTransform(dpr, 0, 0, dpr, 0, 0)`.
            if dx0 <= 0.5 && dy0 <= 0.5 && dx1 >= canvas_w - 0.51 && dy1 >= canvas_h - 0.51 {
                self.ctx.reset();
                self.has_pending = false;
                self.clear_before_flush = true;
                self.bump_revision();
                return;
            }
            // Partial axis-aligned clear: flush pending vector draws into `self.pixmap` first,
            // then zero the cleared pixel rectangle directly so `TargetInit::SrcOver` on later
            // flushes never resurrects pre-existing pixels.
            self.flush();
            let ix0 = (dx0.floor().max(0.0) as usize).min(usize::from(self.width));
            let ix1 = (dx1.ceil().max(0.0) as usize).min(usize::from(self.width));
            let iy0 = (dy0.floor().max(0.0) as usize).min(usize::from(self.height));
            let iy1 = (dy1.ceil().max(0.0) as usize).min(usize::from(self.height));
            if ix1 > ix0 && iy1 > iy0 {
                let stride = usize::from(self.width) * 4;
                let dst = self.pixmap.data_as_u8_slice_mut();
                for row in iy0..iy1 {
                    let start = row * stride + ix0 * 4;
                    let end = row * stride + ix1 * 4;
                    dst[start..end].fill(0);
                }
            }
            self.bump_revision();
            return;
        }
        let rect = Rect::new(x, y, x + w, y + h);
        self.ctx.set_transform(self.state.transform);
        self.ctx.set_paint(PaintType::Solid(Color::TRANSPARENT));
        self.ctx.set_blend_mode(BlendMode::new(Mix::Normal, Compose::Clear));
        self.ctx.fill_rect(&rect);
        self.ctx.set_blend_mode(BlendMode::default());
        self.has_pending = true;
        self.bump_revision();
    }

    pub fn fill_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() || w == 0.0 || h == 0.0
        {
            return;
        }
        let rect = Rect::new(x, y, x + w, y + h);
        let paint = self.state.fill_paint.to_vello(self.state.global_alpha);
        self.ctx.set_transform(self.state.transform);
        self.ctx.set_paint(paint);
        self.ctx.reset_paint_transform();
        self.ctx.set_blend_mode(self.state.blend_mode);
        self.ctx.fill_rect(&rect);
        self.ctx.set_blend_mode(BlendMode::default());
        self.has_pending = true;
        self.bump_revision();
    }

    pub fn stroke_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() {
            return;
        }
        let rect = Rect::new(x, y, x + w, y + h);
        let paint = self.state.stroke_paint.to_vello(self.state.global_alpha);
        self.ctx.set_transform(self.state.transform);
        self.ctx.set_stroke(self.state.stroke_style());
        self.ctx.set_paint(paint);
        self.ctx.reset_paint_transform();
        self.ctx.set_blend_mode(self.state.blend_mode);
        self.ctx.stroke_rect(&rect);
        self.ctx.set_blend_mode(BlendMode::default());
        self.has_pending = true;
        self.bump_revision();
    }

    pub fn fill(&mut self, even_odd: bool) {
        if self.path.is_empty() {
            return;
        }
        let paint = self.state.fill_paint.to_vello(self.state.global_alpha);
        self.ctx.set_transform(Affine::IDENTITY);
        self.ctx.set_fill_rule(if even_odd { Fill::EvenOdd } else { Fill::NonZero });
        self.ctx.set_paint(paint);
        self.ctx.set_paint_transform(self.state.transform);
        self.ctx.set_blend_mode(self.state.blend_mode);
        self.ctx.fill_path(&self.path);
        self.ctx.reset_paint_transform();
        self.ctx.set_blend_mode(BlendMode::default());
        self.has_pending = true;
        self.bump_revision();
    }

    pub fn stroke(&mut self) {
        if self.path.is_empty() {
            return;
        }
        // Path points are stored in device space; transform back to user space so stroke width
        // scales identically to HTML5 Canvas2D under non-unit scale transforms.
        let mut user_path = self.path.clone();
        user_path.apply_affine(self.state.transform.inverse());
        let paint = self.state.stroke_paint.to_vello(self.state.global_alpha);
        self.ctx.set_transform(self.state.transform);
        self.ctx.set_stroke(self.state.stroke_style());
        self.ctx.set_paint(paint);
        self.ctx.reset_paint_transform();
        self.ctx.set_blend_mode(self.state.blend_mode);
        self.ctx.stroke_path(&user_path);
        self.ctx.set_blend_mode(BlendMode::default());
        self.has_pending = true;
        self.bump_revision();
    }

    pub fn clip(&mut self, even_odd: bool) {
        if self.path.is_empty() {
            return;
        }
        self.ctx.set_transform(Affine::IDENTITY);
        self.ctx.set_fill_rule(if even_odd { Fill::EvenOdd } else { Fill::NonZero });
        self.ctx.push_clip_path(&self.path);
        self.state.clip_count += 1;
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_image_canvas(
        &mut self,
        src: &mut Canvas2D,
        sx: f64,
        sy: f64,
        sw: f64,
        sh: f64,
        dx: f64,
        dy: f64,
        dw: f64,
        dh: f64,
    ) {
        src.flush();
        let src_w = u32::from(src.width);
        let src_h = u32::from(src.height);
        self.draw_image_pixels(
            src.pixmap.data_as_u8_slice(),
            src_w,
            src_h,
            true,
            sx,
            sy,
            sw,
            sh,
            dx,
            dy,
            dw,
            dh,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_image_rgba(
        &mut self,
        straight_rgba: &[u8],
        img_w: u32,
        img_h: u32,
        sx: f64,
        sy: f64,
        sw: f64,
        sh: f64,
        dx: f64,
        dy: f64,
        dw: f64,
        dh: f64,
    ) {
        self.draw_image_pixels(
            straight_rgba,
            img_w,
            img_h,
            false,
            sx,
            sy,
            sw,
            sh,
            dx,
            dy,
            dw,
            dh,
        );
    }

    /// Computes the integer pixel sub-rectangle `[u0..u1, v0..v1]` inside a `(sub_w, sub_h)`
    /// source region that can influence any pixel of the destination canvas `(canvas_w, canvas_h)`
    /// under `total_xform = state.transform * paint_xform`.
    ///
    /// Returns `None` when the transformed destination quad is completely outside the canvas.
    /// Falls back to the full `[0..sub_w, 0..sub_h]` when `total_xform` is singular/non-invertible.
    fn clip_visible_source_subrect(
        total_xform: Affine,
        canvas_w: u16,
        canvas_h: u16,
        sub_w: u16,
        sub_h: u16,
    ) -> Option<(u32, u32, u32, u32)> {
        let full_w = u32::from(sub_w);
        let full_h = u32::from(sub_h);
        let det = total_xform.determinant();
        if !det.is_finite() || det.abs() <= 1e-12 {
            return Some((0, 0, full_w, full_h));
        }
        let inv = total_xform.inverse();
        let w_f = f64::from(canvas_w);
        let h_f = f64::from(canvas_h);
        // Expand canvas bounds by 1px to cover edge anti-aliasing, then inverse-project
        // all 4 corners to handle arbitrary rotation, shear, and negative/mirrored scales.
        let corners = [
            inv * Point::new(-1.0, -1.0),
            inv * Point::new(w_f + 1.0, -1.0),
            inv * Point::new(-1.0, h_f + 1.0),
            inv * Point::new(w_f + 1.0, h_f + 1.0),
        ];
        let mut min_u = f64::INFINITY;
        let mut max_u = f64::NEG_INFINITY;
        let mut min_v = f64::INFINITY;
        let mut max_v = f64::NEG_INFINITY;
        for pt in corners {
            if !pt.x.is_finite() || !pt.y.is_finite() {
                return Some((0, 0, full_w, full_h));
            }
            min_u = min_u.min(pt.x);
            max_u = max_u.max(pt.x);
            min_v = min_v.min(pt.y);
            max_v = max_v.max(pt.y);
        }
        let sub_w_f = f64::from(sub_w);
        let sub_h_f = f64::from(sub_h);
        if max_u < 0.0 || min_u > sub_w_f || max_v < 0.0 || min_v > sub_h_f {
            return None;
        }
        // Keep a 2px source margin for ImageQuality::Medium bilinear filter taps.
        const FILTER_MARGIN: f64 = 2.0;
        let u0 = (min_u - FILTER_MARGIN).floor().clamp(0.0, sub_w_f) as u32;
        let v0 = (min_v - FILTER_MARGIN).floor().clamp(0.0, sub_h_f) as u32;
        let u1 = (max_u + FILTER_MARGIN).ceil().clamp(0.0, sub_w_f) as u32;
        let v1 = (max_v + FILTER_MARGIN).ceil().clamp(0.0, sub_h_f) as u32;
        if u1 <= u0 || v1 <= v0 {
            return None;
        }
        Some((u0, v0, u1, v1))
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_image_pixels(
        &mut self,
        pixels: &[u8],
        img_w: u32,
        img_h: u32,
        is_premul: bool,
        sx: f64,
        sy: f64,
        sw: f64,
        sh: f64,
        dx: f64,
        dy: f64,
        dw: f64,
        dh: f64,
    ) {
        if img_w == 0
            || img_h == 0
            || !sw.is_finite()
            || !sh.is_finite()
            || !dw.is_finite()
            || !dh.is_finite()
            || sw.abs() < 1e-6
            || sh.abs() < 1e-6
            || dw.abs() < 1e-6
            || dh.abs() < 1e-6
        {
            return;
        }
        let cw = img_w.min(4096) as u16;
        let ch = img_h.min(4096) as u16;
        let expected = (img_w as usize).saturating_mul(img_h as usize).saturating_mul(4);
        if pixels.len() < expected {
            return;
        }
        // Crop source sub-rect if needed so edges never bleed outside (sx, sy, sw, sh).
        let sx_i = sx.floor().clamp(0.0, f64::from(cw)) as u32;
        let sy_i = sy.floor().clamp(0.0, f64::from(ch)) as u32;
        let ex_i = (sx + sw).ceil().clamp(0.0, f64::from(cw)) as u32;
        let ey_i = (sy + sh).ceil().clamp(0.0, f64::from(ch)) as u32;
        if ex_i <= sx_i || ey_i <= sy_i {
            return;
        }
        let sub_w = (ex_i - sx_i) as u16;
        let sub_h = (ey_i - sy_i) as u16;

        let scale_x = dw / f64::from(sub_w);
        let scale_y = dh / f64::from(sub_h);
        let base_paint_xform = Affine::translate(Vec2::new(dx, dy))
            * Affine::scale_non_uniform(scale_x, scale_y);
        let total_xform = self.state.transform * base_paint_xform;
        let Some((u0, v0, u1, v1)) =
            Self::clip_visible_source_subrect(total_xform, self.width, self.height, sub_w, sub_h)
        else {
            return;
        };

        let crop_x = (sx_i + u0) as usize;
        let crop_y = (sy_i + v0) as usize;
        let crop_w = (u1 - u0) as u16;
        let crop_h = (v1 - v0) as u16;
        let mut sub_pixmap = Pixmap::new(crop_w, crop_h);
        let sub = sub_pixmap.data_as_u8_slice_mut();
        let src_stride = (img_w as usize) * 4;
        let dst_stride = usize::from(crop_w) * 4;

        if is_premul {
            if crop_x == 0 && crop_y == 0 && u32::from(crop_w) == img_w && u32::from(crop_h) == img_h {
                sub.copy_from_slice(&pixels[..sub.len()]);
            } else {
                for row in 0..usize::from(crop_h) {
                    let s_off = (crop_y + row) * src_stride + crop_x * 4;
                    let d_off = row * dst_stride;
                    sub[d_off..d_off + dst_stride]
                        .copy_from_slice(&pixels[s_off..s_off + dst_stride]);
                }
            }
        } else {
            for row in 0..usize::from(crop_h) {
                let s_off = (crop_y + row) * src_stride + crop_x * 4;
                let d_off = row * dst_stride;
                let src_row = &pixels[s_off..s_off + dst_stride];
                let dst_row = &mut sub[d_off..d_off + dst_stride];
                for (dst_px, src_px) in dst_row.chunks_exact_mut(4).zip(src_row.chunks_exact(4)) {
                    let a = src_px[3];
                    if a == 255 {
                        dst_px.copy_from_slice(src_px);
                    } else if a == 0 {
                        dst_px.fill(0);
                    } else {
                        let a16 = u16::from(a);
                        dst_px[0] = ((u16::from(src_px[0]) * a16 + 127) / 255) as u8;
                        dst_px[1] = ((u16::from(src_px[1]) * a16 + 127) / 255) as u8;
                        dst_px[2] = ((u16::from(src_px[2]) * a16 + 127) / 255) as u8;
                        dst_px[3] = a;
                    }
                }
            }
        }

        let paint_xform = Affine::translate(Vec2::new(
            dx + f64::from(u0) * scale_x,
            dy + f64::from(v0) * scale_y,
        )) * Affine::scale_non_uniform(scale_x, scale_y);
        let brush = ImageBrush {
            image: ImageSource::Pixmap(Arc::new(sub_pixmap)),
            sampler: ImageSampler {
                x_extend: Extend::Pad,
                y_extend: Extend::Pad,
                quality: ImageQuality::Medium,
                alpha: self.state.global_alpha,
            },
        };
        let dst_rect = Rect::new(dx, dy, dx + dw, dy + dh);
        self.ctx.set_transform(self.state.transform);
        self.ctx.set_paint(PaintType::Image(brush));
        self.ctx.set_paint_transform(paint_xform);
        self.ctx.set_blend_mode(self.state.blend_mode);
        self.ctx.fill_rect(&dst_rect);
        self.ctx.reset_paint_transform();
        self.ctx.set_blend_mode(BlendMode::default());
        self.has_pending = true;
        self.bump_revision();
    }

    // ---- Text rendering via parley + vello_cpu::RenderContext::glyph_run ----

    fn build_text_layout(&mut self, text: &str) -> Layout<[u8; 4]> {
        let Ok(mut font_ctx) = shared_font_ctx().lock() else {
            return Layout::new();
        };
        let mut builder = self.layout_ctx.ranged_builder(&mut font_ctx, text, 1.0, true);
        builder.push_default(StyleProperty::FontFamily(parley::FontFamily::Source(
            std::borrow::Cow::Borrowed(self.state.font_family.as_str()),
        )));
        builder.push_default(StyleProperty::FontSize(self.state.font_size));
        builder.push_default(StyleProperty::FontWeight(parley::FontWeight::new(
            self.state.font_weight,
        )));
        let mut layout = builder.build(text);
        layout.break_all_lines(None);
        layout
    }

    pub fn measure_text(&mut self, text: &str) -> f64 {
        if text.is_empty() {
            return 0.0;
        }
        let layout = self.build_text_layout(text);
        f64::from(layout.width())
    }

    pub fn fill_text(&mut self, text: &str, x: f64, y: f64, max_width: Option<f64>) {
        self.draw_text_impl(text, x, y, max_width, false);
    }

    pub fn stroke_text(&mut self, text: &str, x: f64, y: f64, max_width: Option<f64>) {
        self.draw_text_impl(text, x, y, max_width, true);
    }

    fn draw_text_impl(&mut self, text: &str, x: f64, y: f64, max_width: Option<f64>, is_stroke: bool) {
        if text.is_empty() || !x.is_finite() || !y.is_finite() {
            return;
        }
        let layout = self.build_text_layout(text);
        let total_w = f64::from(layout.width());
        let scale_x = match max_width {
            Some(mw) if mw.is_finite() && mw > 0.0 && total_w > mw => mw / total_w,
            _ => 1.0,
        };
        let dx = match self.state.text_align {
            TextAlign::Center => -total_w * scale_x * 0.5,
            TextAlign::Right | TextAlign::End => -total_w * scale_x,
            TextAlign::Left | TextAlign::Start => 0.0,
        };
        let paint = if is_stroke {
            self.state.stroke_paint.to_vello(self.state.global_alpha)
        } else {
            self.state.fill_paint.to_vello(self.state.global_alpha)
        };
        self.ctx.set_paint(paint);
        self.ctx.reset_paint_transform();
        self.ctx.set_blend_mode(self.state.blend_mode);
        if is_stroke {
            self.ctx.set_stroke(self.state.stroke_style());
        }

        for line in layout.lines() {
            let metrics = line.metrics();
            let baseline_y = f64::from(metrics.baseline);
            let line_h = f64::from(metrics.line_height);
            let dy = match self.state.text_baseline {
                TextBaseline::Top | TextBaseline::Hanging => 0.0,
                TextBaseline::Middle => -line_h * 0.5,
                TextBaseline::Bottom | TextBaseline::Ideographic => -line_h,
                TextBaseline::Alphabetic => -baseline_y,
            };
            let base_xform = self.state.transform
                * Affine::translate(Vec2::new(x + dx, y + dy))
                * Affine::scale_non_uniform(scale_x, 1.0);
            self.ctx.set_transform(base_xform);

            for item in line.items() {
                let PositionedLayoutItem::GlyphRun(glyph_run) = item else {
                    continue;
                };
                let run = glyph_run.run();
                let font = run.font();
                let font_size = run.font_size();
                let mut gx = glyph_run.offset();
                let gy = glyph_run.baseline();
                let glyphs: Vec<vello_cpu::Glyph> = glyph_run
                    .glyphs()
                    .map(|g| {
                        let out = vello_cpu::Glyph {
                            id: g.id as u32,
                            x: gx + g.x,
                            y: gy - g.y,
                        };
                        gx += g.advance;
                        out
                    })
                    .collect();
                let norm_coords: Vec<i16> = run
                    .normalized_coords()
                    .iter()
                    .map(|c| c.to_bits())
                    .collect();
                let run_builder = self
                    .ctx
                    .glyph_run(&mut self.resources, font)
                    .font_size(font_size)
                    .normalized_coords(&norm_coords);
                if is_stroke {
                    let _ = run_builder.stroke_glyphs(glyphs.into_iter());
                } else {
                    let _ = run_builder.fill_glyphs(glyphs.into_iter());
                }
            }
        }
        self.ctx.set_blend_mode(BlendMode::default());
        self.has_pending = true;
        self.bump_revision();
    }

    // ---- Pixel export & direct zero-copy Blitz snapshot ----

    /// Flushes pending 2D vector commands and returns premultiplied RGBA8 pixels directly
    /// for GPU `DynamicTexture` upload (skipping CPU un-premultiply overhead).
    pub fn snapshot_premultiplied_rgba(&mut self) -> (u32, u32, u64, Vec<u8>) {
        self.flush();
        (
            u32::from(self.width),
            u32::from(self.height),
            self.revision,
            self.pixmap.data_as_u8_slice().to_vec(),
        )
    }

    #[inline]
    fn unpremultiply_pixel(dst: &mut [u8], src: &[u8]) {
        let a = src[3];
        if a == 0 {
            dst[0] = 0;
            dst[1] = 0;
            dst[2] = 0;
            dst[3] = 0;
        } else if a == 255 {
            dst.copy_from_slice(src);
        } else {
            let a32 = u32::from(a);
            dst[0] = ((u32::from(src[0]) * 255 + (a32 >> 1)) / a32).min(255) as u8;
            dst[1] = ((u32::from(src[1]) * 255 + (a32 >> 1)) / a32).min(255) as u8;
            dst[2] = ((u32::from(src[2]) * 255 + (a32 >> 1)) / a32).min(255) as u8;
            dst[3] = a;
        }
    }

    pub fn snapshot_straight_rgba_arc(&mut self) -> (u32, u32, u64, Arc<Vec<u8>>) {
        self.flush();
        if let Some((rev, ref arc)) = self.cached_straight {
            if rev == self.revision {
                return (u32::from(self.width), u32::from(self.height), rev, Arc::clone(arc));
            }
        }
        let premul = self.pixmap.data_as_u8_slice();
        let mut straight = vec![0u8; premul.len()];
        for (dst, src) in straight.chunks_exact_mut(4).zip(premul.chunks_exact(4)) {
            Self::unpremultiply_pixel(dst, src);
        }
        let arc = Arc::new(straight);
        self.cached_straight = Some((self.revision, Arc::clone(&arc)));
        (u32::from(self.width), u32::from(self.height), self.revision, arc)
    }

    pub fn get_image_data(&mut self, sx: i32, sy: i32, sw: u32, sh: u32) -> Vec<u8> {
        self.flush();
        let w = u32::from(self.width);
        let h = u32::from(self.height);
        let sw = sw.max(1);
        let sh = sh.max(1);
        // Reuse `cached_straight` only if Blitz UI already materialized it for this revision.
        // Never populate `cached_straight` from `get_image_data`, because one-shot readbacks
        // (e.g. `THREE.CanvasTexture` uploads) would otherwise retain a permanent duplicate
        // RGBA8 buffer for every procedural canvas.
        if let Some((rev, ref full)) = self.cached_straight {
            if rev == self.revision {
                if sx == 0 && sy == 0 && sw == w && sh == h {
                    return (**full).clone();
                }
                let mut out = vec![0u8; (sw as usize) * (sh as usize) * 4];
                for row in 0..sh as i32 {
                    let src_y = sy + row;
                    if src_y < 0 || src_y >= h as i32 {
                        continue;
                    }
                    for col in 0..sw as i32 {
                        let src_x = sx + col;
                        if src_x < 0 || src_x >= w as i32 {
                            continue;
                        }
                        let s_idx = ((src_y as usize) * (w as usize) + (src_x as usize)) * 4;
                        let d_idx = ((row as usize) * (sw as usize) + (col as usize)) * 4;
                        out[d_idx..d_idx + 4].copy_from_slice(&full[s_idx..s_idx + 4]);
                    }
                }
                return out;
            }
        }
        let premul = self.pixmap.data_as_u8_slice();
        if sx == 0 && sy == 0 && sw == w && sh == h {
            let mut out = vec![0u8; premul.len()];
            for (dst, src) in out.chunks_exact_mut(4).zip(premul.chunks_exact(4)) {
                Self::unpremultiply_pixel(dst, src);
            }
            return out;
        }
        let mut out = vec![0u8; (sw as usize) * (sh as usize) * 4];
        for row in 0..sh as i32 {
            let src_y = sy + row;
            if src_y < 0 || src_y >= h as i32 {
                continue;
            }
            for col in 0..sw as i32 {
                let src_x = sx + col;
                if src_x < 0 || src_x >= w as i32 {
                    continue;
                }
                let s_idx = ((src_y as usize) * (w as usize) + (src_x as usize)) * 4;
                let d_idx = ((row as usize) * (sw as usize) + (col as usize)) * 4;
                Self::unpremultiply_pixel(&mut out[d_idx..d_idx + 4], &premul[s_idx..s_idx + 4]);
            }
        }
        out
    }

    pub fn put_image_data(&mut self, rgba: &[u8], w: u32, h: u32, dx: i32, dy: i32) {
        self.flush();
        let cw = i32::from(self.width);
        let ch = i32::from(self.height);
        let expected = (w as usize).saturating_mul(h as usize).saturating_mul(4);
        if w == 0 || h == 0 || rgba.len() < expected {
            return;
        }
        let dst = self.pixmap.data_as_u8_slice_mut();
        for row in 0..h as i32 {
            let ty = dy + row;
            if ty < 0 || ty >= ch {
                continue;
            }
            for col in 0..w as i32 {
                let tx = dx + col;
                if tx < 0 || tx >= cw {
                    continue;
                }
                let s = ((row as usize) * (w as usize) + (col as usize)) * 4;
                let d = ((ty as usize) * (cw as usize) + (tx as usize)) * 4;
                let a = u16::from(rgba[s + 3]);
                dst[d] = ((u16::from(rgba[s]) * a + 127) / 255) as u8;
                dst[d + 1] = ((u16::from(rgba[s + 1]) * a + 127) / 255) as u8;
                dst[d + 2] = ((u16::from(rgba[s + 2]) * a + 127) / 255) as u8;
                dst[d + 3] = rgba[s + 3];
            }
        }
        self.bump_revision();
    }
}

fn parse_gradient_stops(offsets: &[f64], colors: &[String]) -> Vec<(f32, Color)> {
    let mut stops: Vec<(f32, Color)> = offsets
        .iter()
        .zip(colors.iter())
        .filter_map(|(&off, css)| {
            if !off.is_finite() {
                return None;
            }
            let c = parse_css_color(css)?;
            Some((off.clamp(0.0, 1.0) as f32, c))
        })
        .collect();
    stops.sort_by(|a, b| a.0.total_cmp(&b.0));
    stops
}

fn parse_composite_op(op: &str) -> BlendMode {
    match op {
        "lighter" => BlendMode::new(Mix::Normal, Compose::Plus),
        "copy" => BlendMode::new(Mix::Normal, Compose::Copy),
        "source-in" => BlendMode::new(Mix::Normal, Compose::SrcIn),
        "source-out" => BlendMode::new(Mix::Normal, Compose::SrcOut),
        "source-atop" => BlendMode::new(Mix::Normal, Compose::SrcAtop),
        "destination-over" => BlendMode::new(Mix::Normal, Compose::DestOver),
        "destination-in" => BlendMode::new(Mix::Normal, Compose::DestIn),
        "destination-out" => BlendMode::new(Mix::Normal, Compose::DestOut),
        "destination-atop" => BlendMode::new(Mix::Normal, Compose::DestAtop),
        "xor" => BlendMode::new(Mix::Normal, Compose::Xor),
        "multiply" => BlendMode::new(Mix::Multiply, Compose::SrcOver),
        "screen" => BlendMode::new(Mix::Screen, Compose::SrcOver),
        "overlay" => BlendMode::new(Mix::Overlay, Compose::SrcOver),
        "darken" => BlendMode::new(Mix::Darken, Compose::SrcOver),
        "lighten" => BlendMode::new(Mix::Lighten, Compose::SrcOver),
        "color-dodge" => BlendMode::new(Mix::ColorDodge, Compose::SrcOver),
        "color-burn" => BlendMode::new(Mix::ColorBurn, Compose::SrcOver),
        "hard-light" => BlendMode::new(Mix::HardLight, Compose::SrcOver),
        "soft-light" => BlendMode::new(Mix::SoftLight, Compose::SrcOver),
        "difference" => BlendMode::new(Mix::Difference, Compose::SrcOver),
        "exclusion" => BlendMode::new(Mix::Exclusion, Compose::SrcOver),
        "hue" => BlendMode::new(Mix::Hue, Compose::SrcOver),
        "saturation" => BlendMode::new(Mix::Saturation, Compose::SrcOver),
        "color" => BlendMode::new(Mix::Color, Compose::SrcOver),
        "luminosity" => BlendMode::new(Mix::Luminosity, Compose::SrcOver),
        _ => BlendMode::default(),
    }
}

fn parse_css_font(font: &str) -> (f32, f32, String) {
    let mut size = 10.0f32;
    let mut weight = 400.0f32;
    let mut family = "sans-serif".to_owned();
    let lower = font.to_ascii_lowercase();
    if lower.contains("bold") {
        weight = 700.0;
    }
    for tok in font.split_whitespace() {
        let t = tok.trim_end_matches(',');
        if let Ok(w) = t.parse::<u16>() {
            if (100..=900).contains(&w) {
                weight = f32::from(w);
            }
        }
        let tl = t.to_ascii_lowercase();
        let size_tok = tl.split('/').next().unwrap_or(&tl);
        if let Some(px) = size_tok.strip_suffix("px").and_then(|s| s.parse::<f32>().ok()) {
            if px.is_finite() && px > 0.0 {
                size = px;
            }
        } else if let Some(pt) = size_tok.strip_suffix("pt").and_then(|s| s.parse::<f32>().ok()) {
            if pt.is_finite() && pt > 0.0 {
                size = pt * 1.3333334;
            }
        } else if let Some(rem) = size_tok.strip_suffix("rem").and_then(|s| s.parse::<f32>().ok()) {
            if rem.is_finite() && rem > 0.0 {
                size = rem * 16.0;
            }
        }
    }
    if lower.contains("mono") || lower.contains("courier") || lower.contains("consolas") {
        family = "monospace".to_owned();
    } else if lower.contains("serif") && !lower.contains("sans-serif") {
        family = "serif".to_owned();
    }
    (size, weight, family)
}

/// Parses CSS color strings (#hex, rgb/rgba, hsl/hsla, named colors) into `peniko::Color`.
pub fn parse_css_color(input: &str) -> Option<Color> {
    let s = input.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(hex) = s.strip_prefix('#') {
        let bytes = hex.as_bytes();
        let hex_digit = |b: u8| -> Option<u8> {
            match b {
                b'0'..=b'9' => Some(b - b'0'),
                b'a'..=b'f' => Some(b - b'a' + 10),
                b'A'..=b'F' => Some(b - b'A' + 10),
                _ => None,
            }
        };
        let pair = |a: u8, b: u8| Some((hex_digit(a)? << 4) | hex_digit(b)?);
        let dup = |a: u8| {
            let v = hex_digit(a)?;
            Some((v << 4) | v)
        };
        return match bytes.len() {
            3 => Some(Color::from_rgba8(dup(bytes[0])?, dup(bytes[1])?, dup(bytes[2])?, 255)),
            4 => Some(Color::from_rgba8(
                dup(bytes[0])?,
                dup(bytes[1])?,
                dup(bytes[2])?,
                dup(bytes[3])?,
            )),
            6 => Some(Color::from_rgba8(
                pair(bytes[0], bytes[1])?,
                pair(bytes[2], bytes[3])?,
                pair(bytes[4], bytes[5])?,
                255,
            )),
            8 => Some(Color::from_rgba8(
                pair(bytes[0], bytes[1])?,
                pair(bytes[2], bytes[3])?,
                pair(bytes[4], bytes[5])?,
                pair(bytes[6], bytes[7])?,
            )),
            _ => None,
        };
    }

    let lower = s.to_ascii_lowercase();
    if let Some(inner) = lower
        .strip_prefix("rgba(")
        .or_else(|| lower.strip_prefix("rgb("))
        .and_then(|rest| rest.strip_suffix(')'))
    {
        let parts: Vec<&str> = inner
            .split(|c: char| c == ',' || c == '/' || c.is_whitespace())
            .filter(|t| !t.is_empty())
            .collect();
        if parts.len() >= 3 {
            let parse_ch = |t: &str| -> Option<u8> {
                if let Some(pct) = t.strip_suffix('%') {
                    let v = pct.parse::<f32>().ok()?;
                    Some((v.clamp(0.0, 100.0) * 2.55).round() as u8)
                } else {
                    let v = t.parse::<f32>().ok()?;
                    Some(v.clamp(0.0, 255.0).round() as u8)
                }
            };
            let parse_a = |t: &str| -> Option<u8> {
                if let Some(pct) = t.strip_suffix('%') {
                    let v = pct.parse::<f32>().ok()?;
                    Some((v.clamp(0.0, 100.0) * 2.55).round() as u8)
                } else {
                    let v = t.parse::<f32>().ok()?;
                    Some((v.clamp(0.0, 1.0) * 255.0).round() as u8)
                }
            };
            let r = parse_ch(parts[0])?;
            let g = parse_ch(parts[1])?;
            let b = parse_ch(parts[2])?;
            let a = if parts.len() >= 4 { parse_a(parts[3])? } else { 255 };
            return Some(Color::from_rgba8(r, g, b, a));
        }
    }

    if let Some(inner) = lower
        .strip_prefix("hsla(")
        .or_else(|| lower.strip_prefix("hsl("))
        .and_then(|rest| rest.strip_suffix(')'))
    {
        let parts: Vec<&str> = inner
            .split(|c: char| c == ',' || c == '/' || c.is_whitespace())
            .filter(|t| !t.is_empty())
            .collect();
        if parts.len() >= 3 {
            let h = parts[0]
                .trim_end_matches("deg")
                .parse::<f32>()
                .ok()?
                .rem_euclid(360.0);
            let sat = parts[1].trim_end_matches('%').parse::<f32>().ok()?.clamp(0.0, 100.0) / 100.0;
            let light = parts[2].trim_end_matches('%').parse::<f32>().ok()?.clamp(0.0, 100.0) / 100.0;
            let alpha = if parts.len() >= 4 {
                if let Some(pct) = parts[3].strip_suffix('%') {
                    pct.parse::<f32>().ok()?.clamp(0.0, 100.0) / 100.0
                } else {
                    parts[3].parse::<f32>().ok()?.clamp(0.0, 1.0)
                }
            } else {
                1.0
            };
            let (r, g, b) = hsl_to_rgb(h, sat, light);
            return Some(Color::from_rgba8(
                (r * 255.0).round() as u8,
                (g * 255.0).round() as u8,
                (b * 255.0).round() as u8,
                (alpha * 255.0).round() as u8,
            ));
        }
    }

    match lower.as_str() {
        "transparent" => Some(Color::TRANSPARENT),
        "black" => Some(Color::BLACK),
        "white" => Some(Color::WHITE),
        "red" => Some(Color::from_rgba8(255, 0, 0, 255)),
        "green" => Some(Color::from_rgba8(0, 128, 0, 255)),
        "lime" => Some(Color::from_rgba8(0, 255, 0, 255)),
        "blue" => Some(Color::from_rgba8(0, 0, 255, 255)),
        "yellow" => Some(Color::from_rgba8(255, 255, 0, 255)),
        "cyan" | "aqua" => Some(Color::from_rgba8(0, 255, 255, 255)),
        "magenta" | "fuchsia" => Some(Color::from_rgba8(255, 0, 255, 255)),
        "orange" => Some(Color::from_rgba8(255, 165, 0, 255)),
        "gold" => Some(Color::from_rgba8(255, 215, 0, 255)),
        "gray" | "grey" => Some(Color::from_rgba8(128, 128, 128, 255)),
        "silver" => Some(Color::from_rgba8(192, 192, 192, 255)),
        "darkgray" | "darkgrey" => Some(Color::from_rgba8(169, 169, 169, 255)),
        "lightgray" | "lightgrey" => Some(Color::from_rgba8(211, 211, 211, 255)),
        "navy" => Some(Color::from_rgba8(0, 0, 128, 255)),
        "teal" => Some(Color::from_rgba8(0, 128, 128, 255)),
        "purple" => Some(Color::from_rgba8(128, 0, 128, 255)),
        "pink" => Some(Color::from_rgba8(255, 192, 203, 255)),
        "brown" => Some(Color::from_rgba8(165, 42, 42, 255)),
        "maroon" => Some(Color::from_rgba8(128, 0, 0, 255)),
        "olive" => Some(Color::from_rgba8(128, 128, 0, 255)),
        _ => None,
    }
}

fn hsl_to_rgb(h: f32, s: f32, l: f32) -> (f32, f32, f32) {
    if s <= 0.0 {
        return (l, l, l);
    }
    let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
    let p = 2.0 * l - q;
    let hk = h / 360.0;
    let chan = |mut t: f32| -> f32 {
        if t < 0.0 {
            t += 1.0;
        }
        if t > 1.0 {
            t -= 1.0;
        }
        if t < 1.0 / 6.0 {
            p + (q - p) * 6.0 * t
        } else if t < 0.5 {
            q
        } else if t < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - t) * 6.0
        } else {
            p
        }
    };
    (chan(hk + 1.0 / 3.0), chan(hk), chan(hk - 1.0 / 3.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canvas2d_draws_rect_circle_and_blits_into_another_canvas() {
        let mut src = Canvas2D::new(32, 32);
        src.set_fill_color_css("#ff0000");
        src.fill_rect(0.0, 0.0, 32.0, 32.0);
        let px = src.get_image_data(16, 16, 1, 1);
        assert_eq!(px, vec![255, 0, 0, 255]);

        let mut dst = Canvas2D::new(64, 64);
        dst.set_fill_color_css("rgba(0, 0, 255, 1)");
        dst.fill_rect(0.0, 0.0, 64.0, 64.0);
        dst.draw_image_canvas(&mut src, 0.0, 0.0, 32.0, 32.0, 16.0, 16.0, 32.0, 32.0);
        let center = dst.get_image_data(32, 32, 1, 1);
        let corner = dst.get_image_data(4, 4, 1, 1);
        assert_eq!(center, vec![255, 0, 0, 255]);
        assert_eq!(corner, vec![0, 0, 255, 255]);
    }

    #[test]
    fn canvas2d_arc_and_stroke_render_non_empty() {
        let mut cv = Canvas2D::new(64, 64);
        cv.begin_path();
        cv.arc(32.0, 32.0, 16.0, 0.0, TAU, false);
        cv.set_fill_color_css("#00ff00");
        cv.fill(false);
        let mid = cv.get_image_data(32, 32, 1, 1);
        assert_eq!(mid[1], 255);
        assert_eq!(mid[3], 255);
    }

    #[test]
    fn canvas2d_many_instances_use_single_threaded_dispatcher_without_thread_exhaustion() {
        let mut canvases: Vec<Canvas2D> = (0..600).map(|_| Canvas2D::new(32, 32)).collect();
        for cv in &canvases {
            assert_eq!(cv.ctx.render_settings().num_threads, 0);
        }
        let last = canvases.last_mut().expect("non-empty canvas batch");
        last.set_fill_color_css("#336699");
        last.fill_rect(0.0, 0.0, 32.0, 32.0);
        assert_eq!(last.get_image_data(16, 16, 1, 1), vec![0x33, 0x66, 0x99, 255]);
    }

    /// Reference unclipped full-image draw matching the legacy `draw_image_rgba` path.
    #[allow(clippy::too_many_arguments)]
    fn draw_image_rgba_unclipped_ref(
        cv: &mut Canvas2D,
        straight_rgba: &[u8],
        img_w: u32,
        img_h: u32,
        sx: f64,
        sy: f64,
        sw: f64,
        sh: f64,
        dx: f64,
        dy: f64,
        dw: f64,
        dh: f64,
    ) {
        let expected = (img_w as usize) * (img_h as usize) * 4;
        let mut premul = vec![0u8; expected];
        for (dst, src) in premul.chunks_exact_mut(4).zip(straight_rgba[..expected].chunks_exact(4)) {
            let a = u16::from(src[3]);
            dst[0] = ((u16::from(src[0]) * a + 127) / 255) as u8;
            dst[1] = ((u16::from(src[1]) * a + 127) / 255) as u8;
            dst[2] = ((u16::from(src[2]) * a + 127) / 255) as u8;
            dst[3] = src[3];
        }
        let sx_i = sx.floor().clamp(0.0, f64::from(img_w)) as u32;
        let sy_i = sy.floor().clamp(0.0, f64::from(img_h)) as u32;
        let ex_i = (sx + sw).ceil().clamp(0.0, f64::from(img_w)) as u32;
        let ey_i = (sy + sh).ceil().clamp(0.0, f64::from(img_h)) as u32;
        let sub_w = (ex_i - sx_i) as u16;
        let sub_h = (ey_i - sy_i) as u16;
        let mut sub_pixmap = Pixmap::new(sub_w, sub_h);
        let sub = sub_pixmap.data_as_u8_slice_mut();
        let src_stride = (img_w as usize) * 4;
        let dst_stride = usize::from(sub_w) * 4;
        for row in 0..usize::from(sub_h) {
            let s_off = (sy_i as usize + row) * src_stride + (sx_i as usize) * 4;
            let d_off = row * dst_stride;
            sub[d_off..d_off + dst_stride].copy_from_slice(&premul[s_off..s_off + dst_stride]);
        }
        let scale_x = dw / f64::from(sub_w);
        let scale_y = dh / f64::from(sub_h);
        let paint_xform = Affine::translate(Vec2::new(dx, dy))
            * Affine::scale_non_uniform(scale_x, scale_y);
        let brush = ImageBrush {
            image: ImageSource::Pixmap(Arc::new(sub_pixmap)),
            sampler: ImageSampler {
                x_extend: Extend::Pad,
                y_extend: Extend::Pad,
                quality: ImageQuality::Medium,
                alpha: cv.state.global_alpha,
            },
        };
        let dst_rect = Rect::new(dx, dy, dx + dw, dy + dh);
        cv.ctx.set_transform(cv.state.transform);
        cv.ctx.set_paint(PaintType::Image(brush));
        cv.ctx.set_paint_transform(paint_xform);
        cv.ctx.set_blend_mode(cv.state.blend_mode);
        cv.ctx.fill_rect(&dst_rect);
        cv.ctx.reset_paint_transform();
        cv.ctx.set_blend_mode(BlendMode::default());
        cv.has_pending = true;
        cv.bump_revision();
    }

    fn make_pattern_rgba(w: u32, h: u32, with_alpha: bool) -> Vec<u8> {
        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
        for y in 0..h {
            for x in 0..w {
                let off = ((y * w + x) * 4) as usize;
                buf[off] = ((x * 7 + y * 3) & 255) as u8;
                buf[off + 1] = ((x * 5 + y * 11) & 255) as u8;
                buf[off + 2] = (((x ^ y) * 13) & 255) as u8;
                buf[off + 3] = if with_alpha {
                    match (x / 8 + y / 8) % 4 {
                        0 => 0,
                        1 => 85,
                        2 => 180,
                        _ => 255,
                    }
                } else {
                    255
                };
            }
        }
        buf
    }

    fn assert_canvas_pixels_close(a: &[u8], b: &[u8], max_diff: u8, label: &str) {
        assert_eq!(a.len(), b.len(), "{label}: buffer length mismatch");
        let mut worst = 0u8;
        let mut mismatches = 0usize;
        for (i, (&pa, &pb)) in a.iter().zip(b.iter()).enumerate() {
            let d = pa.abs_diff(pb);
            if d > worst {
                worst = d;
            }
            if d > max_diff {
                mismatches += 1;
                if mismatches <= 5 {
                    eprintln!("{label}: mismatch at byte {i}: clipped={pa} ref={pb} diff={d}");
                }
            }
        }
        assert_eq!(
            mismatches, 0,
            "{label}: {mismatches} channel mismatches > {max_diff} (worst={worst})"
        );
    }

    #[test]
    fn draw_image_clipped_matches_unclipped_for_rotated_scaled_and_mirrored_transforms() {
        let img_w = 512u32;
        let img_h = 512u32;
        let opaque = make_pattern_rgba(img_w, img_h, false);
        let alpha = make_pattern_rgba(img_w, img_h, true);

        // 1. Opaque fast-path: rotated + translated + scaled large minimap drawn into 64x64 viewport
        let mut fast = Canvas2D::new(64, 64);
        let mut ref_cv = Canvas2D::new(64, 64);
        for cv in [&mut fast, &mut ref_cv] {
            cv.set_fill_color_css("#19373f");
            cv.fill_rect(0.0, 0.0, 64.0, 64.0);
            cv.translate(32.0, 32.0);
            cv.rotate(0.73);
            cv.translate(-260.0, -210.0);
        }
        fast.draw_image_rgba(&opaque, img_w, img_h, 0.0, 0.0, 512.0, 512.0, 0.0, 0.0, 640.0, 640.0);
        draw_image_rgba_unclipped_ref(
            &mut ref_cv, &opaque, img_w, img_h, 0.0, 0.0, 512.0, 512.0, 0.0, 0.0, 640.0, 640.0,
        );
        assert_canvas_pixels_close(
            &fast.get_image_data(0, 0, 64, 64),
            &ref_cv.get_image_data(0, 0, 64, 64),
            1,
            "rotated_scaled_opaque",
        );

        // 2. Non-opaque RGBA source with negative scale (flipX + flipZ) & rotation (tests 2px bilinear border)
        let mut fast_a = Canvas2D::new(64, 64);
        let mut ref_a = Canvas2D::new(64, 64);
        for cv in [&mut fast_a, &mut ref_a] {
            cv.set_fill_color_css("#224466");
            cv.fill_rect(0.0, 0.0, 64.0, 64.0);
            cv.translate(32.0, 32.0);
            cv.rotate(-1.15);
            cv.scale(-1.0, 1.0);
            cv.translate(-180.0, -220.0);
        }
        fast_a.draw_image_rgba(&alpha, img_w, img_h, 32.0, 48.0, 400.0, 360.0, 10.0, 12.0, 500.0, 450.0);
        draw_image_rgba_unclipped_ref(
            &mut ref_a, &alpha, img_w, img_h, 32.0, 48.0, 400.0, 360.0, 10.0, 12.0, 500.0, 450.0,
        );
        assert_canvas_pixels_close(
            &fast_a.get_image_data(0, 0, 64, 64),
            &ref_a.get_image_data(0, 0, 64, 64),
            1,
            "mirrored_rotated_alpha_subrect",
        );

        // 3. FlipY negative scale (compare rendered premultiplied pixmap directly so
        // 1-LSB f32 interpolation rounding at low alpha isn't amplified 3x by un-premultiplication)
        let mut fast_fy = Canvas2D::new(64, 64);
        let mut ref_fy = Canvas2D::new(64, 64);
        for cv in [&mut fast_fy, &mut ref_fy] {
            cv.translate(32.0, 32.0);
            cv.scale(1.0, -1.0);
            cv.translate(-120.0, -140.0);
        }
        fast_fy.draw_image_rgba(&alpha, img_w, img_h, 0.0, 0.0, 512.0, 512.0, 0.0, 0.0, 300.0, 300.0);
        draw_image_rgba_unclipped_ref(
            &mut ref_fy, &alpha, img_w, img_h, 0.0, 0.0, 512.0, 512.0, 0.0, 0.0, 300.0, 300.0,
        );
        fast_fy.flush();
        ref_fy.flush();
        assert_canvas_pixels_close(
            fast_fy.pixmap.data_as_u8_slice(),
            ref_fy.pixmap.data_as_u8_slice(),
            1,
            "flip_y_alpha_premul",
        );

        // 4. draw_image_canvas without full-canvas clone matches unclipped draw
        let mut src_cv = Canvas2D::new(256, 256);
        src_cv.set_fill_color_css("#cc5522");
        src_cv.fill_rect(0.0, 0.0, 256.0, 256.0);
        src_cv.set_fill_color_css("rgba(40, 220, 180, 0.6)");
        src_cv.fill_rect(80.0, 80.0, 96.0, 96.0);
        let mut dst_cv = Canvas2D::new(64, 64);
        dst_cv.translate(32.0, 32.0);
        dst_cv.rotate(0.4);
        dst_cv.translate(-128.0, -128.0);
        dst_cv.draw_image_canvas(&mut src_cv, 0.0, 0.0, 256.0, 256.0, 0.0, 0.0, 256.0, 256.0);
        let center_px = dst_cv.get_image_data(32, 32, 1, 1);
        assert!(center_px[1] > 120 && center_px[3] == 255, "expected blended teal center, got {center_px:?}");
    }

    #[test]
    fn draw_image_handles_off_canvas_and_singular_transforms_safely() {
        let img = make_pattern_rgba(256, 256, true);
        let mut cv = Canvas2D::new(64, 64);
        cv.set_fill_color_css("#112233");
        cv.fill_rect(0.0, 0.0, 64.0, 64.0);
        let before = cv.get_image_data(0, 0, 64, 64);

        // Completely off-canvas target should early-return without modifying canvas
        cv.draw_image_rgba(&img, 256, 256, 0.0, 0.0, 256.0, 256.0, 500.0, 500.0, 128.0, 128.0);
        assert_eq!(cv.get_image_data(0, 0, 64, 64), before);

        // Singular transform (zero X scale) must not panic or produce NaN
        cv.save();
        cv.scale(0.0, 1.0);
        cv.draw_image_rgba(&img, 256, 256, 0.0, 0.0, 256.0, 256.0, 0.0, 0.0, 128.0, 128.0);
        cv.restore();
        assert_eq!(cv.get_image_data(0, 0, 64, 64), before);
    }

    #[test]
    fn hsl_composite_operations_blend_correctly() {
        // 1. "saturation" with #000 over a colorful destination must desaturate to grayscale
        //    (preserving luminance, zero chroma) rather than painting opaque black (SrcOver).
        //    Matches mobile minimap desaturation (`globalCompositeOperation = "saturation"`).
        let mut cv = Canvas2D::new(16, 16);
        cv.set_fill_color_css("#61adb5"); // cyan water (R=97, G=173, B=181)
        cv.fill_rect(0.0, 0.0, 16.0, 16.0);
        cv.set_global_composite_operation("saturation");
        cv.set_fill_color_css("#000000");
        cv.fill_rect(0.0, 0.0, 16.0, 16.0);
        let sat_px = cv.get_image_data(8, 8, 1, 1);
        assert_eq!(sat_px[3], 255, "alpha must remain opaque");
        assert!(
            sat_px[0] > 120 && sat_px[0] < 180,
            "saturation(#000) over #61adb5 must preserve luminance (~151), got {sat_px:?}"
        );
        assert!(
            (i32::from(sat_px[0]) - i32::from(sat_px[1])).abs() <= 2
                && (i32::from(sat_px[1]) - i32::from(sat_px[2])).abs() <= 2,
            "saturation(#000) must produce neutral gray (R≈G≈B), got {sat_px:?}"
        );

        // 2. "hue" replaces hue while keeping destination saturation & luminance.
        let mut cv_hue = Canvas2D::new(16, 16);
        cv_hue.set_fill_color_css("#20b030"); // green
        cv_hue.fill_rect(0.0, 0.0, 16.0, 16.0);
        cv_hue.set_global_composite_operation("hue");
        cv_hue.set_fill_color_css("#ff0000"); // red hue
        cv_hue.fill_rect(0.0, 0.0, 16.0, 16.0);
        let hue_px = cv_hue.get_image_data(8, 8, 1, 1);
        assert!(
            hue_px[0] > hue_px[1] + 40 && hue_px[0] > hue_px[2] + 40,
            "hue(#ff0000) over green must shift hue to red, got {hue_px:?}"
        );

        // 3. "color" preserves destination luminance while taking source hue & saturation.
        let mut cv_col = Canvas2D::new(16, 16);
        cv_col.set_fill_color_css("#b0b0b0"); // light gray
        cv_col.fill_rect(0.0, 0.0, 16.0, 16.0);
        cv_col.set_global_composite_operation("color");
        cv_col.set_fill_color_css("#0000ff"); // saturated blue
        cv_col.fill_rect(0.0, 0.0, 16.0, 16.0);
        let col_px = cv_col.get_image_data(8, 8, 1, 1);
        assert!(
            col_px[2] > col_px[0] + 40 && col_px[0] > 80,
            "color(#0000ff) over light gray must yield light blue preserving luma, got {col_px:?}"
        );

        // 4. "luminosity" preserves destination hue & saturation while taking source luminance.
        let mut cv_lum = Canvas2D::new(16, 16);
        cv_lum.set_fill_color_css("#203090"); // dark blue
        cv_lum.fill_rect(0.0, 0.0, 16.0, 16.0);
        cv_lum.set_global_composite_operation("luminosity");
        cv_lum.set_fill_color_css("#d0d0d0"); // bright gray
        cv_lum.fill_rect(0.0, 0.0, 16.0, 16.0);
        let lum_px = cv_lum.get_image_data(8, 8, 1, 1);
        assert!(
            lum_px[2] > lum_px[0] + 30 && lum_px[0] > 140,
            "luminosity(#d0d0d0) over dark blue must brighten while keeping blue chroma, got {lum_px:?}"
        );
    }

    #[test]
    fn get_image_data_does_not_cache_duplicate_rgba_and_shrink_resize_clears_state() {
        let mut cv = Canvas2D::new(64, 64);
        cv.set_fill_color_css("rgba(200, 100, 50, 0.5)");
        cv.fill_rect(0.0, 0.0, 64.0, 64.0);
        let px = cv.get_image_data(0, 0, 64, 64);
        assert_eq!(px.len(), 64 * 64 * 4);
        assert!(
            cv.cached_straight.is_none(),
            "one-shot get_image_data must not permanently retain a duplicate straight-RGBA buffer"
        );
        // Pixel unpremultiplication matches snapshot_straight_rgba_arc
        let (_, _, _, snap) = cv.snapshot_straight_rgba_arc();
        assert_eq!(px.as_slice(), snap.as_slice());
        assert!(cv.cached_straight.is_some());

        // Shrinking to 1x1 drops both pixmap and cached_straight
        cv.resize(0, 0);
        assert_eq!(cv.width(), 1);
        assert_eq!(cv.height(), 1);
        assert_eq!(cv.pixmap.data_as_u8_slice().len(), 4);
        assert!(cv.cached_straight.is_none());
    }

    #[test]
    fn fill_text_uses_at_font_face_fonts_and_parses_line_height_shorthand() {
        let (sz, wt, fam) = parse_css_font("800 15.5px/1.2 \"Oswald\", sans-serif");
        assert!((sz - 15.5).abs() < 1e-4, "size={sz}");
        assert!((wt - 800.0).abs() < 1e-4, "weight={wt}");
        assert_eq!(fam, "sans-serif");

        // Loading a font solely via CSS @font-face resource_response must register it for Canvas2D.
        let ttf = include_bytes!(
            "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
        )
        .to_vec();
        let mut doc = crate::UiDocument::with_resources(
            "<style>@font-face{font-family:Compass;src:url(compass.ttf)}</style><div>x</div>",
            120,
            60,
            1.0,
            Vec::new(),
            None,
            Some("https://example.test/".into()),
        )
        .unwrap();
        let reqs = doc.resource_requests();
        assert_eq!(reqs.len(), 1);
        doc.resource_response(reqs[0], ttf).unwrap();

        let mut cv = Canvas2D::new(240, 48);
        cv.set_transform(1.0, 0.0, 0.0, 1.0, 0.0, 0.0);
        cv.clear_rect(0.0, 0.0, 240.0, 48.0);
        cv.set_text_align("center");
        cv.set_text_baseline("bottom");
        cv.set_font("800 15.0px/1 \"Oswald\", \"Noto Sans SC\", sans-serif");
        cv.set_fill_color_css("#f4f1ec");
        let w = cv.measure_text("180");
        assert!(w > 10.0, "expected positive text width, got {w}");
        cv.fill_text("180", 120.0, 24.0, None);
        let px = cv.get_image_data(0, 0, 240, 48);
        let non_zero = px.chunks_exact(4).filter(|c| c[3] > 0).count();
        assert!(non_zero > 20, "expected visible glyphs, got {non_zero}");
    }

    #[test]
    fn single_side_rounded_border_and_dark_scheme_button_render_correctly() {
        let ttf = include_bytes!(
            "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
        )
        .to_vec();
        // 1. border-inline-start with border-radius > border-width must paint the gold accent edge.
        let mut doc = crate::UiDocument::new(
            "<style>body{margin:0;background:#000}.tip{position:absolute;left:10px;top:10px;width:200px;height:40px;border-inline-start:3px solid var(--rn-quest-gold, #ffd100);border-radius:4px;background:rgba(8,8,8,0.9);}</style><div class='tip'>hi</div>",
            240,
            80,
            1.0,
            ttf.clone(),
        )
        .unwrap();
        let pixels = doc.paint().unwrap();
        let yellow_px = pixels
            .chunks_exact(4)
            .filter(|c| c[0] > 200 && c[1] > 160 && c[2] < 40)
            .count();
        assert!(
            yellow_px >= 90,
            "single-side rounded border-inline-start must paint gold pixels, got {yellow_px}"
        );

        // 2. Unstyled <button> under `color-scheme: dark` must use dark UA surface instead of #EFEFEF.
        let mut dark_doc = crate::UiDocument::new(
            "<style>html,body{margin:0;color-scheme:dark;background:#000}button{position:absolute;left:10px;top:10px;width:80px;height:32px;}</style><button>Spray</button>",
            120,
            60,
            1.0,
            ttf,
        )
        .unwrap();
        let dark_px = dark_doc.paint().unwrap();
        // Sample inside button background near corner (14, 14) away from centered label text.
        let idx = (14 * 120 + 14) * 4;
        assert!(
            dark_px[idx] < 100 && dark_px[idx + 1] < 100 && dark_px[idx + 2] < 100,
            "dark color-scheme button background must be dark, got {:?}",
            &dark_px[idx..idx + 4]
        );
    }

    #[test]
    fn clear_rect_erases_previous_frames_under_dpr_scale_and_partial_subrects() {
        // 1. DPR-scaled canvas with Math.round physical buffer (e.g. compass at 1.5x DPR: 100.3 * 1.5 = 150.45 -> 151)
        let mut cv = Canvas2D::new(151, 60);
        cv.save();
        cv.set_transform(1.5, 0.0, 0.0, 1.5, 0.0, 0.0);
        cv.clear_rect(0.0, 0.0, 100.3, 40.0);
        cv.set_fill_color_css("#ffffff");
        cv.fill_rect(10.0, 10.0, 20.0, 20.0);
        cv.restore();
        let (_, _, _, frame1) = cv.snapshot_premultiplied_rgba();
        assert_eq!(frame1[(20 * 151 + 20) * 4 + 3], 255);

        // Next frame clears at DPR transform and draws elsewhere: previous frame pixels must be 0.
        cv.save();
        cv.set_transform(1.5, 0.0, 0.0, 1.5, 0.0, 0.0);
        cv.clear_rect(0.0, 0.0, 100.3, 40.0);
        cv.set_fill_color_css("#ff0000");
        cv.fill_rect(60.0, 10.0, 20.0, 20.0);
        cv.restore();
        let (_, _, _, frame2) = cv.snapshot_premultiplied_rgba();
        assert_eq!(
            &frame2[(20 * 151 + 20) * 4..(20 * 151 + 20) * 4 + 4],
            &[0, 0, 0, 0],
            "DPR-scaled full clear_rect must erase prior frame pixels instead of smearing"
        );
        assert_eq!(frame2[(20 * 151 + 100) * 4 + 3], 255);

        // 2. Partial axis-aligned clear_rect must erase only the sub-rect from already-flushed pixels.
        cv.clear_rect(65.0, 15.0, 10.0, 10.0); // transform is identity after restore()
        // Re-apply 1.5x transform and clear a sub-rect inside the red box [60..80] -> device [90..120]
        cv.save();
        cv.set_transform(1.5, 0.0, 0.0, 1.5, 0.0, 0.0);
        cv.clear_rect(65.0, 15.0, 10.0, 10.0); // device [97..113) x [22..38)
        cv.restore();
        let (_, _, _, frame3) = cv.snapshot_premultiplied_rgba();
        assert_eq!(
            &frame3[(28 * 151 + 105) * 4..(28 * 151 + 105) * 4 + 4],
            &[0, 0, 0, 0],
            "partial clear_rect must erase flushed pixels inside cleared sub-rect"
        );
        assert_eq!(
            frame3[(18 * 151 + 92) * 4 + 3],
            255,
            "pixels outside partial clear_rect must stay intact"
        );
    }
}
