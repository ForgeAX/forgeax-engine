//! WebRender-style 512x512 Sparse Tile Picture Cache (L2-B) and Property-Tree / Single-Authority
//! Z-Order GPU Compositor (L3) for `WgpuKernelExecutor`.
//!
//! Eliminates fullscreen `2560x1440` Vello re-rasterization, allocates 0 VRAM for empty/transparent
//! HUD tiles, runs pure `transform`/`opacity`/`scroll` animations with 0 Vello rasterization, and
//! composites `<canvas>`, `backdrop-filter: blur(...)`, sparse vector tiles, and promoted vector
//! layers in exact CSS Stacking Context Z-order.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::mpsc;

use crate::executor::executor_vello_ui::VELLO_DYNAMIC_TEXTURE_BIT;
use crate::types::NativeKernelError;
use crate::ui_backdrop_blur::{UiBackdropBlurPass, UiBackdropBlurRect};

#[path = "ui_tile_ink.rs"]
mod tile_ink;
use tile_ink::TileInk;

/// Side length in physical pixels of each sparse Picture Cache tile.
pub const UI_TILE_SIZE: u32 = 512;

/// Flat `TransformTree` node (`0` is always the root identity transform).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UiTransformNode {
    pub parent: u32,
    pub dom_node_id: u64,
    pub scroll_id: u32,
    /// Local 2D affine `[a, b, c, d, e, f]` (`x' = a*x + c*y + e`, `y' = b*x + d*y + f`).
    pub local: [f32; 6],
    /// Pre-local translation (e.g. promoted vector layer local origin `(lx0, ly0)`).
    pub pre_translate: [f32; 2],
    /// Post-local translation in parent space (e.g. layout box origin `(box_x, box_y)`).
    pub post_translate: [f32; 2],
    /// Resolved root-to-node 2D affine `[a, b, c, d, e, f]`.
    pub world: [f32; 6],
}

impl UiTransformNode {
    pub const IDENTITY_AFFINE: [f32; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

    pub fn root() -> Self {
        Self {
            parent: 0,
            dom_node_id: 0,
            scroll_id: 0,
            local: Self::IDENTITY_AFFINE,
            pre_translate: [0.0, 0.0],
            post_translate: [0.0, 0.0],
            world: Self::IDENTITY_AFFINE,
        }
    }
}

/// Flat `ClipTree` node (`0` is always the root viewport clip).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UiClipNode {
    pub parent: u32,
    pub transform_id: u32,
    /// Local clip rect `[x0, y0, x1, y1]` in `transform_id` space.
    pub local_rect: [f32; 4],
    /// Local corner radii `[tl, tr, br, bl]` in pixels.
    pub radii: [f32; 4],
    /// Resolved screen-space AABB clip `[x0, y0, x1, y1]`.
    pub screen_clip: [f32; 4],
    /// Active screen-space rounded clip box `[x0, y0, x1, y1]` + `rounded_radii` (0 if none).
    pub rounded_box: [f32; 4],
    pub rounded_radii: [f32; 4],
}

impl UiClipNode {
    pub fn root(width: u32, height: u32) -> Self {
        let r = [0.0, 0.0, width as f32, height as f32];
        Self {
            parent: 0,
            transform_id: 0,
            local_rect: r,
            radii: [0.0; 4],
            screen_clip: r,
            rounded_box: r,
            rounded_radii: [0.0; 4],
        }
    }
}

/// Flat `EffectTree` node (`0` is always the root `opacity = 1.0` node).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UiEffectNode {
    pub parent: u32,
    pub dom_node_id: u64,
    pub opacity: f32,
    pub world_opacity: f32,
    pub blend_mode: u8,
    pub has_backdrop_blur: bool,
    pub backdrop_sigma: f32,
}

impl UiEffectNode {
    pub fn root() -> Self {
        Self {
            parent: 0,
            dom_node_id: 0,
            opacity: 1.0,
            world_opacity: 1.0,
            blend_mode: 0,
            has_backdrop_blur: false,
            backdrop_sigma: 0.0,
        }
    }
}

/// Flat `ScrollTree` node (`0` is always the root zero-scroll node).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UiScrollNode {
    pub parent: u32,
    pub dom_node_id: u64,
    pub scroll_offset: [f32; 2],
    pub scroll_bounds: [f32; 4],
}

impl UiScrollNode {
    pub fn root() -> Self {
        Self {
            parent: 0,
            dom_node_id: 0,
            scroll_offset: [0.0, 0.0],
            scroll_bounds: [0.0, 0.0, 0.0, 0.0],
        }
    }
}

/// The 4 flat compositor Property Trees shared between UI recording and GPU compositing.
#[derive(Debug, Clone, PartialEq)]
pub struct UiPropertyTrees {
    pub transforms: Vec<UiTransformNode>,
    pub clips: Vec<UiClipNode>,
    pub effects: Vec<UiEffectNode>,
    pub scrolls: Vec<UiScrollNode>,
}

impl UiPropertyTrees {
    pub fn new_with_roots(width: u32, height: u32) -> Self {
        Self {
            transforms: vec![UiTransformNode::root()],
            clips: vec![UiClipNode::root(width, height)],
            effects: vec![UiEffectNode::root()],
            scrolls: vec![UiScrollNode::root()],
        }
    }

    #[inline]
    pub fn mul_affine(lhs: [f32; 6], rhs: [f32; 6]) -> [f32; 6] {
        [
            lhs[0] * rhs[0] + lhs[2] * rhs[1],
            lhs[1] * rhs[0] + lhs[3] * rhs[1],
            lhs[0] * rhs[2] + lhs[2] * rhs[3],
            lhs[1] * rhs[2] + lhs[3] * rhs[3],
            lhs[0] * rhs[4] + lhs[2] * rhs[5] + lhs[4],
            lhs[1] * rhs[4] + lhs[3] * rhs[5] + lhs[5],
        ]
    }

    #[inline]
    pub fn translate_affine(tx: f32, ty: f32) -> [f32; 6] {
        [1.0, 0.0, 0.0, 1.0, tx, ty]
    }

    #[inline]
    pub fn transform_rect_bbox(m: [f32; 6], r: [f32; 4]) -> [f32; 4] {
        let pts = [
            (r[0], r[1]),
            (r[2], r[1]),
            (r[0], r[3]),
            (r[2], r[3]),
        ];
        let mut x0 = f32::INFINITY;
        let mut y0 = f32::INFINITY;
        let mut x1 = f32::NEG_INFINITY;
        let mut y1 = f32::NEG_INFINITY;
        for (px, py) in pts {
            let sx = m[0] * px + m[2] * py + m[4];
            let sy = m[1] * px + m[3] * py + m[5];
            x0 = x0.min(sx);
            y0 = y0.min(sy);
            x1 = x1.max(sx);
            y1 = y1.max(sy);
        }
        if x0.is_finite() && y0.is_finite() && x1.is_finite() && y1.is_finite() {
            [x0, y0, x1, y1]
        } else {
            [0.0; 4]
        }
    }

    /// Resolves world matrices, screen clips, and world opacities in a single linear forward pass.
    pub fn resolve(&mut self) {
        if self.scrolls.is_empty() {
            self.scrolls.push(UiScrollNode::root());
        }
        if self.transforms.is_empty() {
            self.transforms.push(UiTransformNode::root());
        }
        self.transforms[0].world = self.transforms[0].local;
        for i in 1..self.transforms.len() {
            let node = self.transforms[i];
            let parent_idx = (node.parent as usize).min(i - 1);
            let parent_world = self.transforms[parent_idx].world;
            let scroll = self
                .scrolls
                .get(node.scroll_id as usize)
                .map_or([0.0, 0.0], |s| s.scroll_offset);
            let post = Self::translate_affine(
                node.post_translate[0] - scroll[0],
                node.post_translate[1] - scroll[1],
            );
            let pre = Self::translate_affine(node.pre_translate[0], node.pre_translate[1]);
            let world = Self::mul_affine(
                parent_world,
                Self::mul_affine(post, Self::mul_affine(node.local, pre)),
            );
            self.transforms[i].world = world;
        }

        if !self.clips.is_empty() {
            let r0 = self.clips[0].local_rect;
            self.clips[0].screen_clip = r0;
            self.clips[0].rounded_box = r0;
            for i in 1..self.clips.len() {
                let c = self.clips[i];
                let parent_idx = (c.parent as usize).min(i - 1);
                let parent_clip = self.clips[parent_idx];
                let xf = self
                    .transforms
                    .get(c.transform_id as usize)
                    .map_or(UiTransformNode::IDENTITY_AFFINE, |t| t.world);
                let mapped = Self::transform_rect_bbox(xf, c.local_rect);
                let inter = [
                    mapped[0].max(parent_clip.screen_clip[0]),
                    mapped[1].max(parent_clip.screen_clip[1]),
                    mapped[2].min(parent_clip.screen_clip[2]),
                    mapped[3].min(parent_clip.screen_clip[3]),
                ];
                self.clips[i].screen_clip = inter;
                let has_own_radii = c.radii.iter().any(|&r| r > 0.25);
                let is_axis_aligned = xf[1].abs() <= 1e-4 && xf[2].abs() <= 1e-4 && xf[0] > 0.0 && xf[3] > 0.0;
                if has_own_radii && is_axis_aligned {
                    let scale = 0.5 * (xf[0].abs() + xf[3].abs());
                    self.clips[i].rounded_box = mapped;
                    self.clips[i].rounded_radii = [
                        c.radii[0] * scale,
                        c.radii[1] * scale,
                        c.radii[2] * scale,
                        c.radii[3] * scale,
                    ];
                } else {
                    self.clips[i].rounded_box = parent_clip.rounded_box;
                    self.clips[i].rounded_radii = parent_clip.rounded_radii;
                }
            }
        }

        if !self.effects.is_empty() {
            self.effects[0].world_opacity = self.effects[0].opacity.clamp(0.0, 1.0);
            for i in 1..self.effects.len() {
                let e = self.effects[i];
                let parent_idx = (e.parent as usize).min(i - 1);
                let parent_op = self.effects[parent_idx].world_opacity;
                self.effects[i].world_opacity = (parent_op * e.opacity).clamp(0.0, 1.0);
            }
        }
    }
}

/// Unique key identifying a 512x512 tile within a Z-ordered `TileSlice`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct UiTileKey {
    pub slice_id: u32,
    pub tx: u16,
    pub ty: u16,
}

/// Non-empty sparse tile entry active in the current frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UiActiveTile {
    pub key: UiTileKey,
    pub width: u16,
    pub height: u16,
}

/// Promoted vector layer active in the current frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UiActiveVectorLayer {
    pub layer_id: u64,
    pub width: u16,
    pub height: u16,
}

/// Destination target of a Vello dirty rasterization job.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UiRasterTarget {
    Tile {
        key: UiTileKey,
        width: u16,
        height: u16,
        /// Optional integer-snapped sub-tile dirty rectangle `[x0, y0, x1, y1]` in tile-local px.
        partial_rect: Option<[u16; 4]>,
        /// Content coverage in the source render target, before an optional atlas copy.
        ink: Option<[u16; 4]>,
    },
    VectorLayer {
        layer_id: u64,
        width: u16,
        height: u16,
    },
}

/// Blit region from a batch-packed Vello atlas scratch render into an individual sparse tile or
/// promoted vector layer texture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UiRasterAtlasCopy {
    pub target: UiRasterTarget,
    pub atlas_src_x: u32,
    pub atlas_src_y: u32,
    pub dst_x: u32,
    pub dst_y: u32,
    pub copy_w: u32,
    pub copy_h: u32,
}

/// Execution strategy for the dirty Vello raster workload of a compositor frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UiRasterBatchPlan {
    /// Zero dirty tiles and zero dirty vector layers (e.g. pure `transform`/`opacity`/`scroll`!).
    None,
    /// Single dirty tile or single dirty vector layer without filter apron: renders directly into
    /// the destination texture view with zero intermediate blit.
    DirectSingle { target: UiRasterTarget },
    /// Multiple dirty tiles/layers or cross-tile foreground `filter: blur` apron: renders once into
    /// a transient scratch texture and copies each inner patch into its owning sparse texture.
    BatchAtlas {
        batch_width: u16,
        batch_height: u16,
        copies: Vec<UiRasterAtlasCopy>,
    },
}

/// Single-authority CSS Stacking Context Z-ordered compositor operation.
#[derive(Debug, Clone, PartialEq)]
pub enum UiCompositorOp {
    DrawTileSlice {
        slice_id: u32,
        transform_id: u32,
        clip_id: u32,
        effect_id: u32,
    },
    DrawPromotedCanvas {
        tagged_tex_id: u32,
        local_rect: [f32; 4],
        radii: [f32; 4],
        transform_id: u32,
        clip_id: u32,
        effect_id: u32,
        straight_alpha: bool,
    },
    BackdropBlur {
        rects: Vec<UiBackdropBlurRect>,
        clip_id: u32,
        effect_id: u32,
    },
    DrawVectorLayer {
        layer_id: u64,
        local_rect: [f32; 4],
        radii: [f32; 4],
        transform_id: u32,
        clip_id: u32,
        effect_id: u32,
    },
}

/// Complete retained L2-B / L3 compositor plan for a UI viewport.
#[derive(Debug, Clone)]
pub struct UiCompositorPlan {
    pub ui_width: u32,
    pub ui_height: u32,
    pub scale_bits: u64,
    pub compositor_epoch: u64,
    pub full_invalidate: bool,
    pub trees: UiPropertyTrees,
    pub ops: Vec<UiCompositorOp>,
    pub active_tiles: Vec<UiActiveTile>,
    pub active_vector_layers: Vec<UiActiveVectorLayer>,
}

/// Queued Vello dirty tile/layer raster batch paired with its updated `UiCompositorPlan`.
pub struct PendingUiCompositorRaster {
    pub tex_id: u32,
    pub plan: UiCompositorPlan,
    pub raster: UiRasterBatchPlan,
    pub scene: vello_gpu::Scene,
    pub resources: vello_gpu::Resources,
    pub ext_images: Vec<(u32, u64, u32, u32, Vec<u8>)>,
    pub canvas_textures: Vec<u32>,
    pub recycle_tx: mpsc::Sender<(vello_gpu::Scene, vello_gpu::Resources)>,
}

struct GpuCompositorTex {
    // The host keeps its layout until all pooled textures are released. The view
    // lives with this texture. Only the sampler can change between draws.
    last_binding: Option<(wgpu::Sampler, wgpu::BindGroup)>,
    ink: TileInk,
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    width: u32,
    height: u32,
    bytes: u64,
}

impl GpuCompositorTex {
    fn new(device: &wgpu::Device, width: u32, height: u32, label: &'static str) -> Self {
        let w = width.max(1);
        let h = height.max(1);
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let bytes = u64::from(w).saturating_mul(u64::from(h)).saturating_mul(4);
        Self {
            last_binding: None,
            ink: TileInk([0, 0, w as u16, h as u16]),
            texture,
            view,
            width: w,
            height: h,
            bytes,
        }
    }

    fn binding(
        &mut self,
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        sampler: &wgpu::Sampler,
        label: &'static str,
    ) -> wgpu::BindGroup {
        if let Some((old, bg)) = &self.last_binding {
            if old == sampler {
                return bg.clone();
            }
        }
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some(label),
            layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&self.view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(sampler),
                },
            ],
        });
        self.last_binding = Some((sampler.clone(), bg.clone()));
        bg
    }

    fn destroy(self) {
        self.texture.destroy();
    }
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct CompositorQuadInstance {
    affine_row0: [f32; 4],
    affine_row1: [f32; 4],
    local_rect: [f32; 4],
    uv_rect: [f32; 4],
    radii: [f32; 4],
    clip_box: [f32; 4],
    clip_radii: [f32; 4],
    params: [f32; 4],
}

impl CompositorQuadInstance {
    const STRIDE: u64 = 128;

    fn is_plain(&self, width: u32, height: u32) -> bool {
        self.params[..3] == [1.0, 0.0, 0.0]
            && self.radii == [0.0; 4]
            && self.clip_radii == [0.0; 4]
            && self.clip_box[0] <= 0.0
            && self.clip_box[1] <= 0.0
            && self.clip_box[2] >= width as f32
            && self.clip_box[3] >= height as f32
    }

    fn write_le_bytes(&self, out: &mut Vec<u8>) {
        for group in [
            self.affine_row0,
            self.affine_row1,
            self.local_rect,
            self.uv_rect,
            self.radii,
            self.clip_box,
            self.clip_radii,
            self.params,
        ] {
            for v in group {
                out.extend_from_slice(&v.to_le_bytes());
            }
        }
    }
}

const WGSL_UI_COMPOSITOR_QUAD: &str = r#"
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;

struct InstanceIn {
  @location(0) affine_row0: vec4<f32>,
  @location(1) affine_row1: vec4<f32>,
  @location(2) local_rect: vec4<f32>,
  @location(3) uv_rect: vec4<f32>,
};

struct MaskIn {
  @location(4) radii: vec4<f32>,
  @location(5) clip_box: vec4<f32>,
  @location(6) clip_radii: vec4<f32>,
  @location(7) params: vec4<f32>,
};

struct RectOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) local_pos: vec2<f32>,
  @location(2) local_size: vec2<f32>,
  @location(3) radii: vec4<f32>,
  @location(4) clip_box: vec4<f32>,
  @location(5) clip_radii: vec4<f32>,
  @location(6) params: vec3<f32>,
};

fn sd_rounded_box_4(p_center: vec2<f32>, half_ext: vec2<f32>, radii_tl_tr_br_bl: vec4<f32>) -> f32 {
  var r: f32 = radii_tl_tr_br_bl.x;
  if (p_center.x > 0.0 && p_center.y <= 0.0) {
    r = radii_tl_tr_br_bl.y;
  } else if (p_center.x > 0.0 && p_center.y > 0.0) {
    r = radii_tl_tr_br_bl.z;
  } else if (p_center.x <= 0.0 && p_center.y > 0.0) {
    r = radii_tl_tr_br_bl.w;
  }
  let r_clamped = min(r, min(half_ext.x, half_ext.y));
  let q = abs(p_center) - (half_ext - vec2<f32>(r_clamped));
  return length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0) - r_clamped;
}

fn corner(v_idx: u32) -> vec2<f32> {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0)
  );
  return corners[v_idx];
}

fn rect_vertex(c: vec2<f32>, inst: InstanceIn) -> RectOut {
  let lx = mix(inst.local_rect.x, inst.local_rect.z, c.x);
  let ly = mix(inst.local_rect.y, inst.local_rect.w, c.y);
  let sx = inst.affine_row0.x * lx + inst.affine_row0.y * ly + inst.affine_row0.z;
  let sy = inst.affine_row1.x * lx + inst.affine_row1.y * ly + inst.affine_row1.z;
  let ndc_x = sx * inst.affine_row0.w - 1.0;
  let ndc_y = 1.0 - sy * inst.affine_row1.w;

  var o: RectOut;
  o.pos = vec4<f32>(ndc_x, ndc_y, 0.0, 1.0);
  o.uv = vec2<f32>(
    mix(inst.uv_rect.x, inst.uv_rect.z, c.x),
    mix(inst.uv_rect.y, inst.uv_rect.w, c.y)
  );
  return o;
}

@vertex
fn vs_rect(@builtin(vertex_index) v_idx: u32, inst: InstanceIn) -> RectOut {
  return rect_vertex(corner(v_idx), inst);
}

fn visible_color(rgb: vec3<f32>, alpha: f32, scale: f32) -> vec4<f32> {
  if (alpha <= 0.00001 && all(rgb <= vec3<f32>(0.00001))) {
    discard;
  }
  return vec4<f32>(rgb * scale, alpha);
}

@fragment
fn fs_rect(in: RectOut) -> @location(0) vec4<f32> {
  let texel = textureSample(t_src, s_src, in.uv);
  return visible_color(texel.rgb, texel.a, 1.0);
}

@vertex
fn vs_main(@builtin(vertex_index) v_idx: u32, inst: InstanceIn, mask: MaskIn) -> VsOut {
  let c = corner(v_idx);
  let rect = rect_vertex(c, inst);
  var o: VsOut;
  o.pos = rect.pos;
  o.uv = rect.uv;
  o.local_size = max(inst.local_rect.zw - inst.local_rect.xy, vec2<f32>(0.0));
  o.local_pos = c * o.local_size;
  o.radii = mask.radii;
  o.clip_box = mask.clip_box;
  o.clip_radii = mask.clip_radii;
  o.params = mask.params.xyz;
  return o;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  if (in.pos.x < in.clip_box.x || in.pos.x > in.clip_box.z ||
      in.pos.y < in.clip_box.y || in.pos.y > in.clip_box.w) {
    discard;
  }

  var mask = 1.0;
  let max_local_r = max(max(in.radii.x, in.radii.y), max(in.radii.z, in.radii.w));
  if (max_local_r > 0.0) {
    let half_ext = in.local_size * 0.5;
    let dist = sd_rounded_box_4(in.local_pos - half_ext, half_ext, in.radii);
    mask = mask * saturate(0.5 - dist);
  }

  let max_clip_r = max(max(in.clip_radii.x, in.clip_radii.y), max(in.clip_radii.z, in.clip_radii.w));
  if (max_clip_r > 0.0) {
    let clip_half = max((in.clip_box.zw - in.clip_box.xy) * 0.5, vec2<f32>(0.0));
    let clip_center = (in.clip_box.xy + in.clip_box.zw) * 0.5;
    let cdist = sd_rounded_box_4(in.pos.xy - clip_center, clip_half, in.clip_radii);
    mask = mask * saturate(0.5 - cdist);
  }

  let eff = in.params.x * mask;
  if (eff <= 0.0001) {
    discard;
  }

  let texel = textureSample(t_src, s_src, in.uv);
  if (in.params.z > 0.5) {
    return vec4<f32>(texel.rgb, 1.0);
  }
  let is_straight = in.params.y > 0.5;
  let premul_rgb = select(texel.rgb, texel.rgb * texel.a, is_straight);
  let out_a = texel.a * eff;
  return visible_color(premul_rgb, out_a, eff);
}
"#;

// Each uninterrupted stage uses one pipeline. A mixed stage keeps the general
// shader so changing clip state never splits a pass or reorders translucent quads.
#[derive(Clone)]
pub(crate) struct QuadDraws {
    items: Vec<(wgpu::BindGroup, u32, u32)>,
    plain: bool,
}

enum ScheduledStage {
    Quads(QuadDraws),
    Blur(Vec<UiBackdropBlurRect>),
}

/// Persistent GPU host state for L2-B 512x512 Sparse Tile Pool and L3 Unified Compositor.
#[derive(Default)]
pub struct UiCompositorHost {
    tiles: HashMap<UiTileKey, GpuCompositorTex>,
    vector_layers: HashMap<u64, GpuCompositorTex>,
    batch_scratch: Option<GpuCompositorTex>,
    viewport_key: Option<(u32, u32, u64)>,
    last_synced_epoch: Option<u64>,
    retained_plan: Option<(u32, UiCompositorPlan)>,
    retained_standalone_composite_epoch: Option<u64>,
    pending_rasters: VecDeque<PendingUiCompositorRaster>,
    shader_module: Option<wgpu::ShaderModule>,
    bgl: Option<wgpu::BindGroupLayout>,
    linear_sampler: Option<wgpu::Sampler>,
    nearest_sampler: Option<wgpu::Sampler>,
    pipelines: HashMap<(wgpu::TextureFormat, bool), wgpu::RenderPipeline>,
    instance_buf: Option<wgpu::Buffer>,
    instance_cap_bytes: u64,
    instance_scratch: Vec<u8>,
}

impl UiCompositorHost {
    pub fn tile_vram_bytes(&self) -> u64 {
        self.tiles.values().map(|t| t.bytes).sum()
    }

    pub fn layer_vram_bytes(&self) -> u64 {
        self.vector_layers.values().map(|t| t.bytes).sum()
    }

    pub fn scratch_vram_bytes(&self) -> u64 {
        self.batch_scratch.as_ref().map_or(0, |t| t.bytes) + self.instance_cap_bytes
    }

    pub fn total_vram_bytes(&self) -> u64 {
        self.tile_vram_bytes()
            .saturating_add(self.layer_vram_bytes())
            .saturating_add(self.scratch_vram_bytes())
    }

    pub fn active_tile_count(&self) -> usize {
        self.tiles.len()
    }

    pub fn active_layer_count(&self) -> usize {
        self.vector_layers.len()
    }

    pub fn compositor_epoch(&self) -> u64 {
        self.retained_plan
            .as_ref()
            .map_or(0, |(_, p)| p.compositor_epoch)
    }

    pub fn target_dimensions_for(&self, tex_id: u32) -> Option<(u32, u32)> {
        for p in self.pending_rasters.iter().rev() {
            if p.tex_id == tex_id {
                return Some((p.plan.ui_width.max(1), p.plan.ui_height.max(1)));
            }
        }
        if let Some((id, ref plan)) = self.retained_plan {
            if id == tex_id {
                return Some((plan.ui_width.max(1), plan.ui_height.max(1)));
            }
        }
        None
    }

    pub fn has_work_for(&self, tex_id: u32) -> bool {
        self.pending_rasters.iter().any(|p| p.tex_id == tex_id)
            || self.retained_plan.as_ref().is_some_and(|(id, _)| *id == tex_id)
    }

    /// Enqueues a dirty tile/layer raster batch. If the new batch carries `full_invalidate`,
    /// any older un-encoded partial batches for the same `tex_id` are superseded and recycled immediately.
    pub fn queue_raster(&mut self, mut pending: PendingUiCompositorRaster) {
        if pending.plan.full_invalidate {
            let mut preserved_uploads: Vec<(u32, u64, u32, u32, Vec<u8>)> = Vec::new();
            let mut kept = VecDeque::with_capacity(self.pending_rasters.len() + 1);
            while let Some(old) = self.pending_rasters.pop_front() {
                if old.tex_id == pending.tex_id {
                    for img in old.ext_images {
                        if !img.4.is_empty() {
                            preserved_uploads.push(img);
                        }
                    }
                    let _ = old.recycle_tx.send((old.scene, old.resources));
                } else {
                    kept.push_back(old);
                }
            }
            if !preserved_uploads.is_empty() {
                preserved_uploads.extend(pending.ext_images);
                pending.ext_images = preserved_uploads;
            }
            self.pending_rasters = kept;
        }
        self.pending_rasters.push_back(pending);
    }

    /// Applies a 0-Vello-raster `CompositorOnly` update (`transform` / `opacity` / `scroll` only).
    /// If an earlier raster batch is still queued awaiting encode, updates the latest queued batch's
    /// compositor plan in place so no dirty tile pixels are ever dropped!
    pub fn queue_compositor_only_update(&mut self, tex_id: u32, mut plan: UiCompositorPlan) {
        plan.trees.resolve();
        if let Some(back) = self
            .pending_rasters
            .iter_mut()
            .rev()
            .find(|p| p.tex_id == tex_id)
        {
            back.plan.trees = plan.trees;
            back.plan.ops = plan.ops;
            back.plan.compositor_epoch = plan.compositor_epoch;
            back.plan.active_tiles = plan.active_tiles;
            back.plan.active_vector_layers = plan.active_vector_layers;
        } else {
            self.retained_plan = Some((tex_id, plan));
            self.retained_standalone_composite_epoch = None;
        }
    }

    pub fn retire_for_texture(&mut self, tex_id: u32) {
        let mut kept = VecDeque::new();
        while let Some(p) = self.pending_rasters.pop_front() {
            if p.tex_id == tex_id {
                let _ = p.recycle_tx.send((p.scene, p.resources));
            } else {
                kept.push_back(p);
            }
        }
        self.pending_rasters = kept;
        if self.retained_plan.as_ref().is_some_and(|(id, _)| *id == tex_id) {
            self.retained_plan = None;
            self.retained_standalone_composite_epoch = None;
            self.clear_tiles_and_layers();
        }
    }

    pub fn clear_tiles_and_layers(&mut self) {
        for (_, t) in self.tiles.drain() {
            t.destroy();
        }
        for (_, l) in self.vector_layers.drain() {
            l.destroy();
        }
        self.viewport_key = None;
        self.last_synced_epoch = None;
    }

    pub fn trim_transient(&mut self) -> u64 {
        let mut freed = 0u64;
        if let Some(s) = self.batch_scratch.take() {
            freed = freed.saturating_add(s.bytes);
            s.destroy();
        }
        if let Some(buf) = self.instance_buf.take() {
            freed = freed.saturating_add(self.instance_cap_bytes);
            buf.destroy();
            self.instance_cap_bytes = 0;
        }
        self.pipelines.clear();
        self.shader_module = None;
        freed
    }

    pub fn clear_and_destroy(&mut self) {
        while let Some(p) = self.pending_rasters.pop_front() {
            let _ = p.recycle_tx.send((p.scene, p.resources));
        }
        self.clear_tiles_and_layers();
        let _ = self.trim_transient();
        self.bgl = None;
        self.linear_sampler = None;
        self.nearest_sampler = None;
        self.retained_plan = None;
        self.retained_standalone_composite_epoch = None;
    }

    fn sync_pools_for_plan(&mut self, device: &wgpu::Device, plan: &UiCompositorPlan) {
        let vp_key = (plan.ui_width, plan.ui_height, plan.scale_bits);
        let is_new_epoch = self.last_synced_epoch != Some(plan.compositor_epoch);
        if (plan.full_invalidate && is_new_epoch) || self.viewport_key != Some(vp_key) {
            self.clear_tiles_and_layers();
            self.viewport_key = Some(vp_key);
        }
        self.last_synced_epoch = Some(plan.compositor_epoch);

        // Reclaim any sparse tiles that are now completely transparent/empty (0 VRAM for empty tiles,
        // and guaranteed 0 ghosting when an element moves out of an old tile!).
        let live_tile_keys: HashSet<UiTileKey> = plan.active_tiles.iter().map(|t| t.key).collect();
        self.tiles.retain(|k, tex| {
            if live_tile_keys.contains(k) {
                true
            } else {
                tex.texture.destroy();
                false
            }
        });

        for active in &plan.active_tiles {
            let w = u32::from(active.width.max(1));
            let h = u32::from(active.height.max(1));
            let needs_alloc = match self.tiles.get(&active.key) {
                Some(existing) => existing.width != w || existing.height != h,
                None => true,
            };
            if needs_alloc {
                if let Some(old) = self.tiles.remove(&active.key) {
                    old.destroy();
                }
                self.tiles.insert(
                    active.key,
                    GpuCompositorTex::new(device, w, h, "kernel.ui-compositor.sparse-tile"),
                );
            }
        }

        // Immediately reclaim GPU textures for any demoted, hidden, or removed VectorLayers!
        let live_layer_ids: HashSet<u64> =
            plan.active_vector_layers.iter().map(|l| l.layer_id).collect();
        self.vector_layers.retain(|id, tex| {
            if live_layer_ids.contains(id) {
                true
            } else {
                tex.texture.destroy();
                false
            }
        });

        for active in &plan.active_vector_layers {
            let w = u32::from(active.width.max(1));
            let h = u32::from(active.height.max(1));
            let needs_alloc = match self.vector_layers.get(&active.layer_id) {
                Some(existing) => existing.width != w || existing.height != h,
                None => true,
            };
            if needs_alloc {
                if let Some(old) = self.vector_layers.remove(&active.layer_id) {
                    old.destroy();
                }
                self.vector_layers.insert(
                    active.layer_id,
                    GpuCompositorTex::new(device, w, h, "kernel.ui-compositor.vector-layer"),
                );
            }
        }
    }

    fn ensure_bindings(&mut self, device: &wgpu::Device) {
        if self.bgl.is_none() {
            self.bgl = Some(
                device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                    label: Some("kernel.ui-compositor.bgl"),
                    entries: &[
                        wgpu::BindGroupLayoutEntry {
                            binding: 0,
                            visibility: wgpu::ShaderStages::FRAGMENT,
                            ty: wgpu::BindingType::Texture {
                                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                                view_dimension: wgpu::TextureViewDimension::D2,
                                multisampled: false,
                            },
                            count: None,
                        },
                        wgpu::BindGroupLayoutEntry {
                            binding: 1,
                            visibility: wgpu::ShaderStages::FRAGMENT,
                            ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                            count: None,
                        },
                    ],
                }),
            );
        }
        if self.linear_sampler.is_none() {
            self.linear_sampler = Some(device.create_sampler(&wgpu::SamplerDescriptor {
                label: Some("kernel.ui-compositor.linear-sampler"),
                address_mode_u: wgpu::AddressMode::ClampToEdge,
                address_mode_v: wgpu::AddressMode::ClampToEdge,
                address_mode_w: wgpu::AddressMode::ClampToEdge,
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                mipmap_filter: wgpu::MipmapFilterMode::Nearest,
                ..Default::default()
            }));
        }
        if self.nearest_sampler.is_none() {
            self.nearest_sampler = Some(device.create_sampler(&wgpu::SamplerDescriptor {
                label: Some("kernel.ui-compositor.nearest-sampler"),
                address_mode_u: wgpu::AddressMode::ClampToEdge,
                address_mode_v: wgpu::AddressMode::ClampToEdge,
                address_mode_w: wgpu::AddressMode::ClampToEdge,
                mag_filter: wgpu::FilterMode::Nearest,
                min_filter: wgpu::FilterMode::Nearest,
                mipmap_filter: wgpu::MipmapFilterMode::Nearest,
                ..Default::default()
            }));
        }
    }

    fn ensure_pipeline(
        &mut self,
        device: &wgpu::Device,
        target_format: wgpu::TextureFormat,
        plain: bool,
    ) {
        if self.pipelines.contains_key(&(target_format, plain)) {
            return;
        }
        let module = self.shader_module.get_or_insert_with(|| {
            device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("kernel.ui-compositor.shader"),
                source: wgpu::ShaderSource::Wgsl(WGSL_UI_COMPOSITOR_QUAD.into()),
            })
        });
        let bgl = self.bgl.as_ref().unwrap();
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.ui-compositor.pipeline-layout"),
            bind_group_layouts: &[Some(bgl)],
            immediate_size: 0,
        });
        const ATTRS: [wgpu::VertexAttribute; 8] = [
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 0,
                shader_location: 0,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 16,
                shader_location: 1,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 32,
                shader_location: 2,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 48,
                shader_location: 3,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 64,
                shader_location: 4,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 80,
                shader_location: 5,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 96,
                shader_location: 6,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 112,
                shader_location: 7,
            },
        ];
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(if plain {
                "kernel.ui-compositor.rect"
            } else {
                "kernel.ui-compositor.pso"
            }),
            layout: Some(&layout),
            vertex: wgpu::VertexState {
                module,
                entry_point: Some(if plain { "vs_rect" } else { "vs_main" }),
                compilation_options: Default::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: CompositorQuadInstance::STRIDE,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: if plain { &ATTRS[..4] } else { &ATTRS },
                })],
            },
            fragment: Some(wgpu::FragmentState {
                module,
                entry_point: Some(if plain { "fs_rect" } else { "fs_main" }),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: target_format,
                    blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleList,
                ..Default::default()
            },
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });
        self.pipelines.insert((target_format, plain), pipeline);
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_single_raster_batch(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        renderer: &mut vello_gpu::Renderer,
        ext_textures: &mut HashMap<u32, (wgpu::Texture, wgpu::TextureView, u32, u32, u64)>,
        dynamic_textures: &HashMap<u32, crate::executor::executor_types::NativeTex>,
        static_textures: &HashMap<u32, crate::executor::executor_types::NativeTex>,
        mut batch: PendingUiCompositorRaster,
    ) -> Result<(bool, UiCompositorPlan), NativeKernelError> {
        batch.plan.trees.resolve();
        self.sync_pools_for_plan(device, &batch.plan);

        let mut ran_vello_raster = false;
        if !matches!(batch.raster, UiRasterBatchPlan::None) {
            let mut bindings = vello_gpu::TextureBindings::new();
            for &tagged in &batch.canvas_textures {
                let tex_opt = if (tagged & VELLO_DYNAMIC_TEXTURE_BIT) != 0 {
                    dynamic_textures.get(&(tagged & !VELLO_DYNAMIC_TEXTURE_BIT))
                } else {
                    static_textures.get(&tagged)
                };
                if let Some(tex) = tex_opt {
                    bindings.insert(
                        vello_common::TextureId((1u64 << 32) | u64::from(tagged)),
                        tex.view.clone(),
                    );
                }
            }
            for (img_id, blob_id, iw, ih, rgba) in &batch.ext_images {
                let iw = (*iw).max(1);
                let ih = (*ih).max(1);
                let mut need_upload = true;
                let recreate = match ext_textures.get(img_id) {
                    Some((_, _, ew, eh, eblob)) => {
                        if *ew == iw && *eh == ih {
                            if *eblob == *blob_id && *blob_id != 0 {
                                need_upload = false;
                            }
                            false
                        } else {
                            true
                        }
                    }
                    None => true,
                };
                if recreate {
                    let t = device.create_texture(&wgpu::TextureDescriptor {
                        label: Some("vello-gpu.ext-image"),
                        size: wgpu::Extent3d {
                            width: iw,
                            height: ih,
                            depth_or_array_layers: 1,
                        },
                        mip_level_count: 1,
                        sample_count: 1,
                        dimension: wgpu::TextureDimension::D2,
                        format: wgpu::TextureFormat::Rgba8Unorm,
                        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                        view_formats: &[],
                    });
                    let v = t.create_view(&wgpu::TextureViewDescriptor::default());
                    if let Some((old_t, ..)) = ext_textures.insert(*img_id, (t, v, iw, ih, 0)) {
                        old_t.destroy();
                    }
                    need_upload = true;
                }
                if let Some((t, v, _, _, stored_blob)) = ext_textures.get_mut(img_id) {
                    if need_upload && !rgba.is_empty() {
                        queue.write_texture(
                            wgpu::TexelCopyTextureInfo {
                                texture: t,
                                mip_level: 0,
                                origin: wgpu::Origin3d::ZERO,
                                aspect: wgpu::TextureAspect::All,
                            },
                            rgba,
                            wgpu::TexelCopyBufferLayout {
                                offset: 0,
                                bytes_per_row: Some(iw * 4),
                                rows_per_image: Some(ih),
                            },
                            wgpu::Extent3d {
                                width: iw,
                                height: ih,
                                depth_or_array_layers: 1,
                            },
                        );
                        *stored_blob = *blob_id;
                    }
                    bindings.insert(vello_common::TextureId(u64::from(*img_id)), v.clone());
                }
            }

            match &batch.raster {
                UiRasterBatchPlan::None => {}
                UiRasterBatchPlan::DirectSingle { target } => {
                    let (target_view, render_size, partial_rect) = match target {
                        UiRasterTarget::Tile {
                            key,
                            width,
                            height,
                            partial_rect,
                            ..
                        } => {
                            let Some(tile) = self.tiles.get(key) else {
                                let _ = batch.recycle_tx.send((batch.scene, batch.resources));
                                return Ok((false, batch.plan));
                            };
                            (
                                &tile.view,
                                vello_gpu::RenderSize {
                                    width: (*width).max(1),
                                    height: (*height).max(1),
                                },
                                *partial_rect,
                            )
                        }
                        UiRasterTarget::VectorLayer {
                            layer_id,
                            width,
                            height,
                        } => {
                            let Some(layer) = self.vector_layers.get(layer_id) else {
                                let _ = batch.recycle_tx.send((batch.scene, batch.resources));
                                return Ok((false, batch.plan));
                            };
                            (
                                &layer.view,
                                vello_gpu::RenderSize {
                                    width: (*width).max(1),
                                    height: (*height).max(1),
                                },
                                None,
                            )
                        }
                    };
                    let rect_storage;
                    let init = if let Some([x0, y0, x1, y1]) = partial_rect {
                        rect_storage = [vello_common::geometry::RectU16::new(x0, y0, x1, y1)];
                        vello_gpu::TargetInit::Clear(vello_gpu::ClearSettings::Rects {
                            color: vello_common::color::AlphaColor::TRANSPARENT,
                            rects: &rect_storage,
                        })
                    } else {
                        vello_gpu::TargetInit::Clear(vello_gpu::ClearSettings::default())
                    };
                    renderer
                        .render(
                            &batch.scene,
                            &mut batch.resources,
                            device,
                            queue,
                            encoder,
                            &render_size,
                            target_view,
                            None,
                            &bindings,
                            init,
                        )
                        .map_err(|e| {
                            NativeKernelError::CoreError(format!(
                                "vello_gpu tile/layer render error: {e:?}"
                            ))
                        })?;
                    if let UiRasterTarget::Tile {
                        key,
                        ink,
                        partial_rect,
                        ..
                    } = target
                    {
                        if let Some(tile) = self.tiles.get_mut(key) {
                            tile.ink.update(
                                *ink,
                                *partial_rect,
                                [0, 0],
                                [0, 0],
                                [tile.width, tile.height],
                            );
                        }
                    }
                    ran_vello_raster = true;
                }
                UiRasterBatchPlan::BatchAtlas {
                    batch_width,
                    batch_height,
                    copies,
                } => {
                    let bw = u32::from((*batch_width).max(1));
                    let bh = u32::from((*batch_height).max(1));
                    let recreate_scratch = match self.batch_scratch.as_ref() {
                        Some(s) => s.width != bw || s.height != bh,
                        None => true,
                    };
                    if recreate_scratch {
                        if let Some(old) = self.batch_scratch.take() {
                            old.destroy();
                        }
                        self.batch_scratch = Some(GpuCompositorTex::new(
                            device,
                            bw,
                            bh,
                            "kernel.ui-compositor.batch-scratch",
                        ));
                    }
                    let scratch = self.batch_scratch.as_ref().unwrap();
                    let render_size = vello_gpu::RenderSize {
                        width: bw as u16,
                        height: bh as u16,
                    };
                    renderer
                        .render(
                            &batch.scene,
                            &mut batch.resources,
                            device,
                            queue,
                            encoder,
                            &render_size,
                            &scratch.view,
                            None,
                            &bindings,
                            vello_gpu::TargetInit::Clear(vello_gpu::ClearSettings::default()),
                        )
                        .map_err(|e| {
                            NativeKernelError::CoreError(format!(
                                "vello_gpu batch atlas render error: {e:?}"
                            ))
                        })?;
                    for c in copies {
                        if c.copy_w == 0 || c.copy_h == 0 {
                            continue;
                        }
                        let dst_tex_opt = match c.target {
                            UiRasterTarget::Tile {
                                key,
                                ink,
                                partial_rect,
                                ..
                            } => self.tiles.get_mut(&key).map(|t| {
                                t.ink.update(
                                    ink,
                                    partial_rect,
                                    [c.atlas_src_x, c.atlas_src_y],
                                    [c.dst_x, c.dst_y],
                                    [t.width, t.height],
                                );
                                &t.texture
                            }),
                            UiRasterTarget::VectorLayer { layer_id, .. } => {
                                self.vector_layers.get(&layer_id).map(|t| &t.texture)
                            }
                        };
                        if let Some(dst_tex) = dst_tex_opt {
                            encoder.copy_texture_to_texture(
                                wgpu::TexelCopyTextureInfo {
                                    texture: &scratch.texture,
                                    mip_level: 0,
                                    origin: wgpu::Origin3d {
                                        x: c.atlas_src_x,
                                        y: c.atlas_src_y,
                                        z: 0,
                                    },
                                    aspect: wgpu::TextureAspect::All,
                                },
                                wgpu::TexelCopyTextureInfo {
                                    texture: dst_tex,
                                    mip_level: 0,
                                    origin: wgpu::Origin3d {
                                        x: c.dst_x,
                                        y: c.dst_y,
                                        z: 0,
                                    },
                                    aspect: wgpu::TextureAspect::All,
                                },
                                wgpu::Extent3d {
                                    width: c.copy_w,
                                    height: c.copy_h,
                                    depth_or_array_layers: 1,
                                },
                            );
                        }
                    }
                    ran_vello_raster = true;
                }
            }
        }

        let plan = batch.plan;
        let _ = batch.recycle_tx.send((batch.scene, batch.resources));
        Ok((ran_vello_raster, plan))
    }

    /// Executes any queued tile/layer Vello raster batches for `output_tex_id` and composites the
    /// retained Z-ordered `UiCompositorOp` stream onto `source_target` (or `output_tex_id` when
    /// `source_target` is `None` in standalone headless tests).
    ///
    /// Returns `(did_gpu_work, vello_raster_increments)`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn encode_pass(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        renderer: &mut vello_gpu::Renderer,
        ext_textures: &mut HashMap<u32, (wgpu::Texture, wgpu::TextureView, u32, u32, u64)>,
        dynamic_textures: &HashMap<u32, crate::executor::executor_types::NativeTex>,
        static_textures: &HashMap<u32, crate::executor::executor_types::NativeTex>,
        ui_backdrop_blur: &mut UiBackdropBlurPass,
        mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
        mut deferred_textures: Option<&mut Vec<wgpu::Texture>>,
        output_tex_id: u32,
        source_target: Option<&wgpu::Texture>,
        bg_scene_view: Option<&wgpu::TextureView>,
    ) -> Result<(bool, u64), NativeKernelError> {
        let mut matching = Vec::new();
        let mut remaining = VecDeque::new();
        while let Some(item) = self.pending_rasters.pop_front() {
            if item.tex_id == output_tex_id {
                matching.push(item);
            } else {
                remaining.push_back(item);
            }
        }
        self.pending_rasters = remaining;

        let mut vello_rasters = 0u64;
        if !matching.is_empty() {
            let last_idx = matching.len() - 1;
            for (idx, item) in matching.into_iter().enumerate() {
                if idx < last_idx {
                    // Flush earlier coalesced incremental batches in their own encoder so
                    // `vello_gpu`'s single-submit per-frame strip/instance arenas never alias.
                    let mut pre_enc = device.create_command_encoder(
                        &wgpu::CommandEncoderDescriptor {
                            label: Some("kernel.ui-compositor.pre-raster"),
                        },
                    );
                    let (did_raster, plan) = self.encode_single_raster_batch(
                        device,
                        queue,
                        &mut pre_enc,
                        renderer,
                        ext_textures,
                        dynamic_textures,
                        static_textures,
                        item,
                    )?;
                    queue.submit(std::iter::once(pre_enc.finish()));
                    if did_raster {
                        vello_rasters += 1;
                    }
                    self.retained_plan = Some((output_tex_id, plan));
                    self.retained_standalone_composite_epoch = None;
                } else {
                    let (did_raster, plan) = self.encode_single_raster_batch(
                        device,
                        queue,
                        encoder,
                        renderer,
                        ext_textures,
                        dynamic_textures,
                        static_textures,
                        item,
                    )?;
                    if did_raster {
                        vello_rasters += 1;
                    }
                    self.retained_plan = Some((output_tex_id, plan));
                    self.retained_standalone_composite_epoch = None;
                }
            }
        }

        let Some((retained_id, ref plan)) = self.retained_plan else {
            if let (Some(src), Some(bg_view)) = (source_target, bg_scene_view) {
                self.encode_background_only(device, queue, encoder, src, bg_view);
                return Ok((true, vello_rasters));
            }
            return Ok((vello_rasters > 0, vello_rasters));
        };
        if retained_id != output_tex_id {
            if let (Some(src), Some(bg_view)) = (source_target, bg_scene_view) {
                self.encode_background_only(device, queue, encoder, src, bg_view);
                return Ok((true, vello_rasters));
            }
            return Ok((vello_rasters > 0, vello_rasters));
        }
        let plan_snapshot = plan.clone();

        // Sync pools in case a `CompositorOnly` update adjusted active sets without a raster batch.
        self.sync_pools_for_plan(device, &plan_snapshot);

        // Choose composite destination: `source_target` (3D framebuffer / swapchain) when provided,
        // or standalone `dynamic_textures[output_tex_id]` when `source_target` is `None`.
        // When `bg_scene_view` is supplied (Plan A TBDR on-chip fusion), we clear the swapchain
        // (`LoadOp::Clear(BLACK)` -> zero full-res swapchain DRAM Load!) and emit the stretched 3D
        // scene as Draw #0 inside the very same swapchain RenderPass before all Vello UI quads.
        let (target_tex, clear_first, clear_color) = if let Some(src) = source_target {
            if bg_scene_view.is_some() {
                (src, true, wgpu::Color::BLACK)
            } else {
                (src, false, wgpu::Color::TRANSPARENT)
            }
        } else {
            if self.retained_standalone_composite_epoch == Some(plan_snapshot.compositor_epoch)
                && vello_rasters == 0
            {
                return Ok((false, 0));
            }
            let Some(standalone) = dynamic_textures.get(&output_tex_id) else {
                return Ok((vello_rasters > 0, vello_rasters));
            };
            (&standalone.texture, true, wgpu::Color::TRANSPARENT)
        };

        let stages = self.prepare_stages(
            device,
            queue,
            &plan_snapshot,
            target_tex,
            dynamic_textures,
            static_textures,
            bg_scene_view,
            source_target.is_some(),
        );
        let target_fmt = target_tex.format();
        let target_view = target_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let mut did_composite_work = vello_rasters > 0;
        let mut cleared_standalone = false;

        if clear_first && stages.is_empty() {
            let _rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("kernel.ui-compositor.clear-empty"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            did_composite_work = true;
            cleared_standalone = true;
        }

        // Pre-stage all Z-interleaved `BackdropBlur` slices once into disjoint uniform/instance
        // offsets so multiple frosted-glass layers encode into the single frame `CommandEncoder`
        // without mid-frame `queue.submit(prev_enc.finish())` flushes or per-stage cache thrashing.
        let prepared_blur = {
            let blur_stage_slices: Vec<&[UiBackdropBlurRect]> = stages
                .iter()
                .filter_map(|s| match s {
                    ScheduledStage::Blur(rects) => Some(rects.as_slice()),
                    ScheduledStage::Quads(_) => None,
                })
                .collect();
            if blur_stage_slices.is_empty() {
                None
            } else {
                ui_backdrop_blur.prepare_stages(
                    device,
                    queue,
                    deferred_buffers.as_deref_mut(),
                    deferred_textures.as_deref_mut(),
                    target_tex,
                    &target_view,
                    plan_snapshot.ui_width,
                    plan_snapshot.ui_height,
                    &blur_stage_slices,
                )
            }
        };

        let mut blur_stage_idx = 0usize;
        for stage in stages {
            match stage {
                ScheduledStage::Quads(draws) => {
                    if draws.items.is_empty() {
                        continue;
                    }
                    let load = if clear_first && !cleared_standalone {
                        cleared_standalone = true;
                        wgpu::LoadOp::Clear(clear_color)
                    } else {
                        wgpu::LoadOp::Load
                    };
                    let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                        label: Some("kernel.ui-compositor.quads"),
                        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                            view: &target_view,
                            depth_slice: None,
                            resolve_target: None,
                            ops: wgpu::Operations {
                                load,
                                store: wgpu::StoreOp::Store,
                            },
                        })],
                        ..Default::default()
                    });
                    self.draw_quads(&mut rp, target_fmt, draws);
                    did_composite_work = true;
                }
                ScheduledStage::Blur(_blur_rects) => {
                    if clear_first && !cleared_standalone {
                        let _rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                            label: Some("kernel.ui-compositor.pre-blur-clear"),
                            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                                view: &target_view,
                                depth_slice: None,
                                resolve_target: None,
                                ops: wgpu::Operations {
                                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                                    store: wgpu::StoreOp::Store,
                                },
                            })],
                            ..Default::default()
                        });
                        cleared_standalone = true;
                    }
                    let stage_idx = blur_stage_idx;
                    blur_stage_idx += 1;
                    if let Some(ref prepared) = prepared_blur {
                        if ui_backdrop_blur.encode_prepared_stage(
                            encoder,
                            target_tex,
                            &target_view,
                            prepared,
                            stage_idx,
                        ) {
                            did_composite_work = true;
                        }
                    }
                }
            }
        }

        if source_target.is_none() {
            self.retained_standalone_composite_epoch = Some(plan_snapshot.compositor_epoch);
        }

        Ok((did_composite_work, vello_rasters))
    }

    /// Only retained, compositor-owned textures can be sampled inside the final scene pass.
    /// Raster updates, promoted canvases and backdrop reads keep their normal command boundary.
    pub(crate) fn prepare_overlay(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        output: u32,
        target: &wgpu::Texture,
        dynamic_textures: &HashMap<u32, crate::executor::executor_types::NativeTex>,
        static_textures: &HashMap<u32, crate::executor::executor_types::NativeTex>,
    ) -> Option<QuadDraws> {
        let (id, plan) = self.retained_plan.as_ref()?;
        if *id != output
            || self.pending_rasters.iter().any(|item| item.tex_id == output)
            || plan.ops.is_empty()
            || !plan.ops.iter().all(|op| {
                matches!(
                    op,
                    UiCompositorOp::DrawTileSlice { .. } | UiCompositorOp::DrawVectorLayer { .. }
                )
            })
        {
            return None;
        }
        // Borrow the current plan without cloning its property trees on every overlay.
        let retained = self.retained_plan.take()?;
        self.sync_pools_for_plan(device, &retained.1);
        let mut stages = self.prepare_stages(
            device,
            queue,
            &retained.1,
            target,
            dynamic_textures,
            static_textures,
            None,
            true,
        );
        self.retained_plan = Some(retained);
        match stages.pop()? {
            ScheduledStage::Quads(draws) if stages.is_empty() => Some(draws),
            _ => None,
        }
    }

    pub(crate) fn draw_quads(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        format: wgpu::TextureFormat,
        draws: QuadDraws,
    ) {
        let vb = self.instance_buf.as_ref().expect("prepared UI instances");
        let pso = &self.pipelines[&(format, draws.plain)];
        pass.set_pipeline(pso);
        pass.set_vertex_buffer(0, vb.slice(0..self.instance_scratch.len() as u64));
        for (bg, start, end) in draws.items {
            pass.set_bind_group(0, &bg, &[]);
            pass.draw(0..6, start..end);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn prepare_stages(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        plan_snapshot: &UiCompositorPlan,
        target_tex: &wgpu::Texture,
        dynamic_textures: &HashMap<u32, crate::executor::executor_types::NativeTex>,
        static_textures: &HashMap<u32, crate::executor::executor_types::NativeTex>,
        bg_scene_view: Option<&wgpu::TextureView>,
        has_backdrop: bool,
    ) -> Vec<ScheduledStage> {
        let target_w = target_tex.width().max(1);
        let target_h = target_tex.height().max(1);
        let target_fmt = target_tex.format();
        self.ensure_bindings(device);

        let ui_w = plan_snapshot.ui_width.max(1) as f32;
        let ui_h = plan_snapshot.ui_height.max(1) as f32;
        let sx = (target_w as f32) / ui_w;
        let sy = (target_h as f32) / ui_h;
        let is_exact_1to1 = (sx - 1.0).abs() <= 1e-4 && (sy - 1.0).abs() <= 1e-4;
        let inv_target_w_x2 = 2.0 / (target_w as f32);
        let inv_target_h_x2 = 2.0 / (target_h as f32);

        let viewport_scale_xf = [sx, 0.0, 0.0, sy, 0.0, 0.0];
        let bgl = self.bgl.as_ref().unwrap();
        let linear_smp = self.linear_sampler.as_ref().unwrap();
        let nearest_smp = self.nearest_sampler.as_ref().unwrap();

        self.instance_scratch.clear();
        let mut instance_count: u32 = 0;
        let mut stages: Vec<ScheduledStage> = Vec::new();

        let push_quad_draw = |stages: &mut Vec<ScheduledStage>,
                              scratch: &mut Vec<u8>,
                              inst_counter: &mut u32,
                              bg: wgpu::BindGroup,
                              inst: CompositorQuadInstance| {
            let start = *inst_counter;
            inst.write_le_bytes(scratch);
            *inst_counter += 1;
            match stages.last_mut() {
                Some(ScheduledStage::Quads(draws)) => {
                    draws.plain = draws.plain && inst.is_plain(target_w, target_h);
                    draws.items.push((bg, start, start + 1));
                }
                _ => {
                    stages.push(ScheduledStage::Quads(QuadDraws {
                        items: vec![(bg, start, start + 1)],
                        plain: inst.is_plain(target_w, target_h),
                    }));
                }
            }
        };

        // Prepend fused 3D scene upscale as Draw #0 inside the swapchain RenderPass.
        if let Some(bg_view) = bg_scene_view {
            let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("kernel.ui-compositor.scene-bg"),
                layout: bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(bg_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(linear_smp),
                    },
                ],
            });
            let tw = target_w as f32;
            let th = target_h as f32;
            push_quad_draw(
                &mut stages,
                &mut self.instance_scratch,
                &mut instance_count,
                bg,
                CompositorQuadInstance {
                    affine_row0: [1.0, 0.0, 0.0, inv_target_w_x2],
                    affine_row1: [0.0, 1.0, 0.0, inv_target_h_x2],
                    local_rect: [0.0, 0.0, tw, th],
                    uv_rect: [0.0, 0.0, 1.0, 1.0],
                    radii: [0.0; 4],
                    clip_box: [0.0, 0.0, tw, th],
                    clip_radii: [0.0; 4],
                    params: [1.0, 0.0, 1.0, 0.0],
                },
            );
        }

        // Pre-index active tiles by `slice_id` in deterministic `(ty, tx)` order.
        let mut tiles_by_slice: HashMap<u32, Vec<UiActiveTile>> = HashMap::new();
        for t in &plan_snapshot.active_tiles {
            tiles_by_slice.entry(t.key.slice_id).or_default().push(*t);
        }
        for list in tiles_by_slice.values_mut() {
            list.sort_by_key(|t| (t.key.ty, t.key.tx));
        }

        let resolve_clip_and_opacity = |clip_id: u32, effect_id: u32| -> ([f32; 4], [f32; 4], f32) {
            let clip = plan_snapshot
                .trees
                .clips
                .get(clip_id as usize)
                .copied()
                .unwrap_or_else(|| UiClipNode::root(plan_snapshot.ui_width, plan_snapshot.ui_height));
            let effect_op = plan_snapshot
                .trees
                .effects
                .get(effect_id as usize)
                .map_or(1.0, |e| e.world_opacity);
            let raw_sc = [
                clip.screen_clip[0] * sx,
                clip.screen_clip[1] * sy,
                clip.screen_clip[2] * sx,
                clip.screen_clip[3] * sy,
            ];
            let sc = [
                raw_sc[0].max(0.0),
                raw_sc[1].max(0.0),
                raw_sc[2].min(target_w as f32),
                raw_sc[3].min(target_h as f32),
            ];
            let has_round = clip.rounded_radii.iter().any(|&r| r > 0.25);
            if has_round {
                if sc[2] <= sc[0] || sc[3] <= sc[1] {
                    return (sc, [0.0; 4], 0.0);
                }
                let rb = [
                    clip.rounded_box[0] * sx,
                    clip.rounded_box[1] * sy,
                    clip.rounded_box[2] * sx,
                    clip.rounded_box[3] * sy,
                ];
                let scale_avg = 0.5 * (sx + sy);
                let mut rr = [
                    clip.rounded_radii[0] * scale_avg,
                    clip.rounded_radii[1] * scale_avg,
                    clip.rounded_radii[2] * scale_avg,
                    clip.rounded_radii[3] * scale_avg,
                ];
                // Intersect with ancestor DOM AABB clip (`raw_sc`), NOT the viewport (`[0,0,target_w,target_h]`),
                // because the GPU render pass viewport clips off-screen pixels automatically without
                // inventing fake rounded corners at the screen edge!
                let eff_box = [
                    rb[0].max(raw_sc[0]),
                    rb[1].max(raw_sc[1]),
                    rb[2].min(raw_sc[2]),
                    rb[3].min(raw_sc[3]),
                ];
                if eff_box[0] > rb[0] + rr[0].max(rr[3]) {
                    rr[0] = 0.0;
                    rr[3] = 0.0;
                }
                if eff_box[2] < rb[2] - rr[1].max(rr[2]) {
                    rr[1] = 0.0;
                    rr[2] = 0.0;
                }
                if eff_box[1] > rb[1] + rr[0].max(rr[1]) {
                    rr[0] = 0.0;
                    rr[1] = 0.0;
                }
                if eff_box[3] < rb[3] - rr[2].max(rr[3]) {
                    rr[2] = 0.0;
                    rr[3] = 0.0;
                }
                (eff_box, rr, effect_op)
            } else {
                (sc, [0.0; 4], effect_op)
            }
        };

        for op in &plan_snapshot.ops {
            match op {
                UiCompositorOp::DrawTileSlice {
                    slice_id,
                    transform_id,
                    clip_id,
                    effect_id,
                } => {
                    let Some(slice_tiles) = tiles_by_slice.get(slice_id) else {
                        continue;
                    };
                    let (clip_box, clip_radii, opacity) =
                        resolve_clip_and_opacity(*clip_id, *effect_id);
                    if opacity <= 0.0001
                        || clip_box[2] <= clip_box[0]
                        || clip_box[3] <= clip_box[1]
                    {
                        continue;
                    }
                    let base_xf = plan_snapshot
                        .trees
                        .transforms
                        .get(*transform_id as usize)
                        .map_or(UiTransformNode::IDENTITY_AFFINE, |t| t.world);
                    let xf = UiPropertyTrees::mul_affine(viewport_scale_xf, base_xf);
                    let mut xf = xf;
                    let is_unrotated = xf[1].abs() <= 1e-5
                        && xf[2].abs() <= 1e-5
                        && (xf[0] - 1.0).abs() <= 1e-4
                        && (xf[3] - 1.0).abs() <= 1e-4
                        && (xf[4] - xf[4].round()).abs() <= 1e-3
                        && (xf[5] - xf[5].round()).abs() <= 1e-3;
                    if is_exact_1to1 && is_unrotated {
                        xf[4] = xf[4].round();
                        xf[5] = xf[5].round();
                    }
                    let smp = if is_exact_1to1 && is_unrotated {
                        nearest_smp
                    } else {
                        linear_smp
                    };

                    for active_tile in slice_tiles {
                        let Some(gpu_tile) = self.tiles.get_mut(&active_tile.key) else {
                            continue;
                        };
                        let Some((local_rect, uv_rect)) = gpu_tile.ink.quad(active_tile) else {
                            continue;
                        };
                        let screen_est = UiPropertyTrees::transform_rect_bbox(xf, local_rect);
                        if screen_est[2] <= clip_box[0]
                            || screen_est[0] >= clip_box[2]
                            || screen_est[3] <= clip_box[1]
                            || screen_est[1] >= clip_box[3]
                        {
                            continue;
                        }
                        let bg =
                            gpu_tile.binding(device, bgl, smp, "kernel.ui-compositor.tile-bg");
                        push_quad_draw(
                            &mut stages,
                            &mut self.instance_scratch,
                            &mut instance_count,
                            bg,
                            CompositorQuadInstance {
                                affine_row0: [xf[0], xf[2], xf[4], inv_target_w_x2],
                                affine_row1: [xf[1], xf[3], xf[5], inv_target_h_x2],
                                local_rect,
                                uv_rect,
                                radii: [0.0; 4],
                                clip_box,
                                clip_radii,
                                params: [opacity, 0.0, 0.0, 0.0],
                            },
                        );
                    }
                }
                UiCompositorOp::DrawPromotedCanvas {
                    tagged_tex_id,
                    local_rect,
                    radii,
                    transform_id,
                    clip_id,
                    effect_id,
                    straight_alpha,
                } => {
                    let tex_opt = if (*tagged_tex_id & VELLO_DYNAMIC_TEXTURE_BIT) != 0 {
                        dynamic_textures.get(&(*tagged_tex_id & !VELLO_DYNAMIC_TEXTURE_BIT))
                    } else {
                        static_textures.get(tagged_tex_id)
                    };
                    let Some(canvas_tex) = tex_opt else {
                        continue;
                    };
                    let (clip_box, clip_radii, opacity) =
                        resolve_clip_and_opacity(*clip_id, *effect_id);
                    if opacity <= 0.0001
                        || clip_box[2] <= clip_box[0]
                        || clip_box[3] <= clip_box[1]
                    {
                        continue;
                    }
                    let base_xf = plan_snapshot
                        .trees
                        .transforms
                        .get(*transform_id as usize)
                        .map_or(UiTransformNode::IDENTITY_AFFINE, |t| t.world);
                    let xf = UiPropertyTrees::mul_affine(viewport_scale_xf, base_xf);
                    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("kernel.ui-compositor.canvas-bg"),
                        layout: bgl,
                        entries: &[
                            wgpu::BindGroupEntry {
                                binding: 0,
                                resource: wgpu::BindingResource::TextureView(&canvas_tex.view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 1,
                                resource: wgpu::BindingResource::Sampler(linear_smp),
                            },
                        ],
                    });
                    push_quad_draw(
                        &mut stages,
                        &mut self.instance_scratch,
                        &mut instance_count,
                        bg,
                        CompositorQuadInstance {
                            affine_row0: [xf[0], xf[2], xf[4], inv_target_w_x2],
                            affine_row1: [xf[1], xf[3], xf[5], inv_target_h_x2],
                            local_rect: *local_rect,
                            uv_rect: [0.0, 0.0, 1.0, 1.0],
                            radii: *radii,
                            clip_box,
                            clip_radii,
                            params: [opacity, if *straight_alpha { 1.0 } else { 0.0 }, 0.0, 0.0],
                        },
                    );
                }
                UiCompositorOp::DrawVectorLayer {
                    layer_id,
                    local_rect,
                    radii,
                    transform_id,
                    clip_id,
                    effect_id,
                } => {
                    let Some(layer_tex) = self.vector_layers.get_mut(layer_id) else {
                        continue;
                    };
                    let (clip_box, clip_radii, opacity) =
                        resolve_clip_and_opacity(*clip_id, *effect_id);
                    if opacity <= 0.0001
                        || clip_box[2] <= clip_box[0]
                        || clip_box[3] <= clip_box[1]
                    {
                        continue;
                    }
                    let base_xf = plan_snapshot
                        .trees
                        .transforms
                        .get(*transform_id as usize)
                        .map_or(UiTransformNode::IDENTITY_AFFINE, |t| t.world);
                    let xf = UiPropertyTrees::mul_affine(viewport_scale_xf, base_xf);
                    let mut xf = xf;
                    let is_unrotated = xf[1].abs() <= 1e-5
                        && xf[2].abs() <= 1e-5
                        && (xf[0] - 1.0).abs() <= 1e-4
                        && (xf[3] - 1.0).abs() <= 1e-4
                        && (xf[4] - xf[4].round()).abs() <= 1e-3
                        && (xf[5] - xf[5].round()).abs() <= 1e-3;
                    if is_exact_1to1 && is_unrotated {
                        xf[4] = xf[4].round();
                        xf[5] = xf[5].round();
                    }
                    let smp = if is_exact_1to1 && is_unrotated {
                        nearest_smp
                    } else {
                        linear_smp
                    };
                    let bg =
                        layer_tex.binding(device, bgl, smp, "kernel.ui-compositor.layer-bg");
                    push_quad_draw(
                        &mut stages,
                        &mut self.instance_scratch,
                        &mut instance_count,
                        bg,
                        CompositorQuadInstance {
                            affine_row0: [xf[0], xf[2], xf[4], inv_target_w_x2],
                            affine_row1: [xf[1], xf[3], xf[5], inv_target_h_x2],
                            local_rect: *local_rect,
                            uv_rect: [0.0, 0.0, 1.0, 1.0],
                            radii: *radii,
                            clip_box,
                            clip_radii,
                            params: [opacity, 0.0, 0.0, 0.0],
                        },
                    );
                }
                UiCompositorOp::BackdropBlur {
                    rects,
                    clip_id,
                    effect_id,
                } => {
                    if rects.is_empty() || !has_backdrop {
                        continue;
                    }
                    let (_, _, opacity_mul) = resolve_clip_and_opacity(*clip_id, *effect_id);
                    if opacity_mul <= 0.0001 {
                        continue;
                    }
                    let clip = plan_snapshot
                        .trees
                        .clips
                        .get(*clip_id as usize)
                        .map(|c| c.screen_clip)
                        .unwrap_or([
                            0.0,
                            0.0,
                            plan_snapshot.ui_width as f32,
                            plan_snapshot.ui_height as f32,
                        ]);
                    let mut adjusted = Vec::with_capacity(rects.len());
                    for r in rects {
                        let cx0 = r.clip_x0.max(clip[0]);
                        let cy0 = r.clip_y0.max(clip[1]);
                        let cx1 = r.clip_x1.min(clip[2]);
                        let cy1 = r.clip_y1.min(clip[3]);
                        if cx1 - cx0 > 0.5 && cy1 - cy0 > 0.5 {
                            let mut item = r.clone();
                            item.clip_x0 = cx0;
                            item.clip_y0 = cy0;
                            item.clip_x1 = cx1;
                            item.clip_y1 = cy1;
                            item.opacity = (item.opacity * opacity_mul).clamp(0.0, 1.0);
                            adjusted.push(item);
                        }
                    }
                    if !adjusted.is_empty() {
                        match stages.last_mut() {
                            Some(ScheduledStage::Blur(existing)) => existing.extend(adjusted),
                            _ => stages.push(ScheduledStage::Blur(adjusted)),
                        }
                    }
                }
            }
        }

        let needed_bytes = self.instance_scratch.len() as u64;
        if needed_bytes > 0 {
            if self.instance_buf.is_none() || self.instance_cap_bytes < needed_bytes {
                if let Some(old) = self.instance_buf.take() {
                    old.destroy();
                }
                let cap = needed_bytes.next_power_of_two().max(1024);
                self.instance_buf = Some(device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("kernel.ui-compositor.instances"),
                    size: cap,
                    usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }));
                self.instance_cap_bytes = cap;
            }
            queue.write_buffer(
                self.instance_buf.as_ref().unwrap(),
                0,
                &self.instance_scratch,
            );
        }

        for stage in &stages {
            if let ScheduledStage::Quads(draws) = stage {
                self.ensure_pipeline(device, target_fmt, draws.plain);
            }
        }
        stages
    }

    /// Fallback single-quad blit used when a fused 3D background is supplied before any
    /// `UiCompositorPlan` has been uploaded (e.g. frame 0 before UI mounts).
    pub fn encode_background_only(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        target_tex: &wgpu::Texture,
        bg_scene_view: &wgpu::TextureView,
    ) {
        let target_w = target_tex.width().max(1);
        let target_h = target_tex.height().max(1);
        let target_fmt = target_tex.format();
        self.ensure_bindings(device);
        self.ensure_pipeline(device, target_fmt, false);
        let bgl = self.bgl.as_ref().unwrap();
        let linear_smp = self.linear_sampler.as_ref().unwrap();
        let Some(pso) = self.pipelines.get(&(target_fmt, false)) else {
            return;
        };
        let tw = target_w as f32;
        let th = target_h as f32;
        self.instance_scratch.clear();
        CompositorQuadInstance {
            affine_row0: [1.0, 0.0, 0.0, 2.0 / tw],
            affine_row1: [0.0, 1.0, 0.0, 2.0 / th],
            local_rect: [0.0, 0.0, tw, th],
            uv_rect: [0.0, 0.0, 1.0, 1.0],
            radii: [0.0; 4],
            clip_box: [0.0, 0.0, tw, th],
            clip_radii: [0.0; 4],
            params: [1.0, 0.0, 1.0, 0.0],
        }
        .write_le_bytes(&mut self.instance_scratch);
        let needed_bytes = self.instance_scratch.len() as u64;
        if self.instance_buf.is_none() || self.instance_cap_bytes < needed_bytes {
            if let Some(old) = self.instance_buf.take() {
                old.destroy();
            }
            let cap = needed_bytes.next_power_of_two().max(1024);
            self.instance_buf = Some(device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.ui-compositor.instances"),
                size: cap,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }));
            self.instance_cap_bytes = cap;
        }
        queue.write_buffer(
            self.instance_buf.as_ref().unwrap(),
            0,
            &self.instance_scratch,
        );
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.ui-compositor.scene-bg-only"),
            layout: bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(bg_scene_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(linear_smp),
                },
            ],
        });
        let target_view = target_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("kernel.ui-compositor.scene-bg-only"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &target_view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                    store: wgpu::StoreOp::Store,
                },
            })],
            ..Default::default()
        });
        rp.set_pipeline(pso);
        rp.set_vertex_buffer(0, self.instance_buf.as_ref().unwrap().slice(0..needed_bytes));
        rp.set_bind_group(0, &bg, &[]);
        rp.draw(0..6, 0..1);
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[path = "__tests__/ui_compositor.rs"]
mod tests;
