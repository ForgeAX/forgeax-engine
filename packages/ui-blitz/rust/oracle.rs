//! Dual-track Golden Reference Differential Oracle configuration and DOM/layout/style snapshot
//! comparator for `UiDocument`.

use crate::UiDocument;
#[cfg(feature = "gpu-wgpu")]
use crate::{gpu, UiPaintProfile};
#[cfg(feature = "gpu-wgpu")]
use blitz_paint::paint_scene;
use blitz_traits::node_id::NodeId;
use serde::{Deserialize, Serialize};

/// Canonical CSS computed properties verified on every visible element in Oracle Mode.
pub const ORACLE_VERIFIED_STYLE_PROPS: &[&str] = &[
    "display",
    "visibility",
    "opacity",
    "position",
    "top",
    "right",
    "bottom",
    "left",
    "width",
    "height",
    "margin-top",
    "margin-left",
    "padding-top",
    "padding-left",
    "border-top-width",
    "border-top-left-radius",
    "color",
    "background-color",
    "transform",
    "overflow-x",
    "overflow-y",
    "z-index",
    "font-size",
    "font-weight",
];

/// Controls Candidate (production incremental pipeline) vs Golden Reference (non-incremental,
/// uncached full-tree cascade/layout/display-list pipeline) execution on `UiDocument`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UiOracleConfig {
    /// Forces `incremental_layout = false`, clears persistent `SelectorCaches` and Taffy
    /// per-node caches, marks root `RestyleHint::restyle_subtree()`, and runs `mark_all_damaged()`
    /// before every `resolve()`.
    pub force_full_restyle_and_layout: bool,
    /// Disables `needs_clock_tick` idle short-circuiting and Stylo keyframe plateau pruning.
    pub disable_animation_plateau_skip: bool,
    /// Forces eager `style` attribute string serialization on `set_style` mutations.
    pub disable_lazy_style_attr_serialization: bool,
    /// Disables `SubtreeDisplayCache`, `paint_scene_with_cache`, and identical
    /// `last_vello_fingerprint` frame skipping.
    pub disable_subtree_display_cache: bool,
    /// Disables `DamageRect` spatial clipping during display-list recording/replay.
    pub disable_damage_rect_clipping: bool,
    /// Disables Phase 3/4 L2-B 512x512 Sparse Tile Cache + L3 Property-Tree GPU Compositor.
    pub disable_l2b_l3_compositor: bool,
}

impl UiOracleConfig {
    /// Production pipeline with all active incremental and caching optimizations enabled.
    #[inline]
    pub const fn candidate() -> Self {
        Self {
            force_full_restyle_and_layout: false,
            disable_animation_plateau_skip: false,
            disable_lazy_style_attr_serialization: false,
            disable_subtree_display_cache: false,
            disable_damage_rect_clipping: false,
            disable_l2b_l3_compositor: false,
        }
    }

    /// Golden Reference pipeline disabling all incremental invalidation, plateau skipping,
    /// lazy serialization, subtree display-list caching, and damage clipping.
    #[inline]
    pub const fn golden_reference() -> Self {
        Self {
            force_full_restyle_and_layout: true,
            disable_animation_plateau_skip: true,
            disable_lazy_style_attr_serialization: true,
            disable_subtree_display_cache: true,
            disable_damage_rect_clipping: true,
            disable_l2b_l3_compositor: true,
        }
    }

    /// Resolves `FORGEAX_UI_ORACLE_MODE=golden|candidate` from the environment.
    pub fn from_env() -> Self {
        match std::env::var("FORGEAX_UI_ORACLE_MODE") {
            Ok(val) if val.eq_ignore_ascii_case("golden") || val == "1" => Self::golden_reference(),
            _ => Self::candidate(),
        }
    }

    #[inline]
    pub const fn is_golden_any(&self) -> bool {
        self.force_full_restyle_and_layout
            || self.disable_animation_plateau_skip
            || self.disable_lazy_style_attr_serialization
            || self.disable_subtree_display_cache
            || self.disable_damage_rect_clipping
            || self.disable_l2b_l3_compositor
    }
}

/// Snapshot of a single node's Taffy `final_layout` geometry.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct UiNodeLayoutSnapshot {
    pub location: [f32; 2],
    pub size: [f32; 2],
    pub scrollable_overflow: [f32; 4],
    pub scroll_size: [f32; 2],
    pub border: [f32; 4],
    pub padding: [f32; 4],
    pub margin: [f32; 4],
}

/// Snapshot of a visible DOM node's layout, physical paint bounds, client bounding rect,
/// and canonical computed CSS style values.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UiNodeOracleSnapshot {
    pub dom_path: String,
    pub is_element: bool,
    pub effectively_visible: bool,
    pub final_layout: UiNodeLayoutSnapshot,
    pub paint_bounds: [f64; 4],
    pub client_bounding_rect: [f64; 4],
    pub computed_styles: Vec<(String, String)>,
}

/// Complete frame snapshot of all visible nodes in a `UiDocument`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UiDocumentOracleSnapshot {
    pub viewport: [u32; 2],
    pub scale: f32,
    pub visible_nodes: Vec<UiNodeOracleSnapshot>,
}

/// Structured mismatch entry when Candidate and Golden Reference diverge in geometry or style.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UiGeometryStyleMismatch {
    pub dom_path: String,
    pub field: String,
    pub candidate: String,
    pub golden: String,
}

impl std::fmt::Display for UiGeometryStyleMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "[{}] {}: candidate={} vs golden={}",
            self.dom_path, self.field, self.candidate, self.golden
        )
    }
}

#[inline]
fn approx_eq_f32(a: f32, b: f32, eps: f32) -> bool {
    (a - b).abs() <= eps
}

#[inline]
fn approx_eq_f64(a: f64, b: f64, eps: f64) -> bool {
    (a - b).abs() <= eps
}

/// Compares Candidate vs Golden Reference document snapshots and returns `Ok(())` on 0-deviation
/// parity or a detailed list of geometry/computed-style mismatches.
pub fn compare_oracle_snapshots(
    candidate: &UiDocumentOracleSnapshot,
    golden: &UiDocumentOracleSnapshot,
    layout_eps: f64,
) -> Result<(), Vec<UiGeometryStyleMismatch>> {
    let mut errs = Vec::new();
    if candidate.viewport != golden.viewport || (candidate.scale - golden.scale).abs() > 1e-5 {
        errs.push(UiGeometryStyleMismatch {
            dom_path: "<viewport>".to_owned(),
            field: "viewport/scale".to_owned(),
            candidate: format!("{:?} @ {}", candidate.viewport, candidate.scale),
            golden: format!("{:?} @ {}", golden.viewport, golden.scale),
        });
    }
    if candidate.visible_nodes.len() != golden.visible_nodes.len() {
        errs.push(UiGeometryStyleMismatch {
            dom_path: "<document>".to_owned(),
            field: "visible_nodes.len".to_owned(),
            candidate: candidate.visible_nodes.len().to_string(),
            golden: golden.visible_nodes.len().to_string(),
        });
    }

    let eps32 = layout_eps as f32;
    let count = candidate.visible_nodes.len().min(golden.visible_nodes.len());
    for i in 0..count {
        let c = &candidate.visible_nodes[i];
        let g = &golden.visible_nodes[i];
        if c.dom_path != g.dom_path {
            errs.push(UiGeometryStyleMismatch {
                dom_path: format!("index[{i}]"),
                field: "dom_path".to_owned(),
                candidate: c.dom_path.clone(),
                golden: g.dom_path.clone(),
            });
            continue;
        }
        if c.effectively_visible != g.effectively_visible {
            errs.push(UiGeometryStyleMismatch {
                dom_path: c.dom_path.clone(),
                field: "effectively_visible".to_owned(),
                candidate: c.effectively_visible.to_string(),
                golden: g.effectively_visible.to_string(),
            });
        }
        check_f32_slice(&mut errs, &c.dom_path, "final_layout.location", &c.final_layout.location, &g.final_layout.location, eps32);
        check_f32_slice(&mut errs, &c.dom_path, "final_layout.size", &c.final_layout.size, &g.final_layout.size, eps32);
        check_f32_slice(&mut errs, &c.dom_path, "final_layout.scrollable_overflow", &c.final_layout.scrollable_overflow, &g.final_layout.scrollable_overflow, eps32);
        check_f32_slice(&mut errs, &c.dom_path, "final_layout.scroll_size", &c.final_layout.scroll_size, &g.final_layout.scroll_size, eps32);
        check_f32_slice(&mut errs, &c.dom_path, "final_layout.border", &c.final_layout.border, &g.final_layout.border, eps32);
        check_f32_slice(&mut errs, &c.dom_path, "final_layout.padding", &c.final_layout.padding, &g.final_layout.padding, eps32);
        check_f64_slice(&mut errs, &c.dom_path, "paint_bounds", &c.paint_bounds, &g.paint_bounds, layout_eps);
        check_f64_slice(&mut errs, &c.dom_path, "client_bounding_rect", &c.client_bounding_rect, &g.client_bounding_rect, layout_eps);

        let style_len = c.computed_styles.len().min(g.computed_styles.len());
        for s_idx in 0..style_len {
            let (ref cp, ref cv) = c.computed_styles[s_idx];
            let (ref gp, ref gv) = g.computed_styles[s_idx];
            if cp != gp || cv != gv {
                errs.push(UiGeometryStyleMismatch {
                    dom_path: c.dom_path.clone(),
                    field: format!("getComputedStyle({cp})"),
                    candidate: cv.clone(),
                    golden: format!("({gp}) {gv}"),
                });
            }
        }
    }

    if errs.is_empty() {
        Ok(())
    } else {
        Err(errs)
    }
}

fn check_f32_slice(
    errs: &mut Vec<UiGeometryStyleMismatch>,
    dom_path: &str,
    field: &str,
    cand: &[f32],
    gold: &[f32],
    eps: f32,
) {
    if cand.len() != gold.len() || cand.iter().zip(gold.iter()).any(|(&a, &b)| !approx_eq_f32(a, b, eps)) {
        errs.push(UiGeometryStyleMismatch {
            dom_path: dom_path.to_owned(),
            field: field.to_owned(),
            candidate: format!("{cand:?}"),
            golden: format!("{gold:?}"),
        });
    }
}

fn check_f64_slice(
    errs: &mut Vec<UiGeometryStyleMismatch>,
    dom_path: &str,
    field: &str,
    cand: &[f64],
    gold: &[f64],
    eps: f64,
) {
    if cand.len() != gold.len() || cand.iter().zip(gold.iter()).any(|(&a, &b)| !approx_eq_f64(a, b, eps)) {
        errs.push(UiGeometryStyleMismatch {
            dom_path: dom_path.to_owned(),
            field: field.to_owned(),
            candidate: format!("{cand:?}"),
            golden: format!("{gold:?}"),
        });
    }
}

impl UiDocument {
    /// Returns the active Differential Oracle configuration for this document.
    #[inline]
    pub fn oracle_config(&self) -> UiOracleConfig {
        self.oracle_config
    }

    /// Returns the exact per-phase microsecond breakdown of the most recent `resolve` pass:
    /// `[style, damage, construct, deferred, layout, transform, paint_tree]`.
    #[inline]
    pub fn last_frame_resolve_phases_us(&self) -> [u32; 7] {
        self.document.last_resolve_phases_us()
    }

    /// Updates the Differential Oracle configuration for this document.
    pub fn set_oracle_config(&mut self, config: UiOracleConfig) {
        self.oracle_config = config;
        self.document
            .set_incremental_layout(!config.force_full_restyle_and_layout);
        #[cfg(feature = "gpu-wgpu")]
        self.set_l2b_compositor_enabled(!config.disable_l2b_l3_compositor);
        if config.is_golden_any() {
            #[cfg(feature = "gpu-wgpu")]
            {
                self.subtree_cache.clear();
            self.compositor_state.clear_subtree_caches();
                self.last_vello_fingerprint = None;
            }
            self.dirty = true;
            self.layout_resolved = false;
        }
    }

    #[inline]
    pub(crate) fn apply_oracle_pre_resolve(&mut self) {
        if self.oracle_config.force_full_restyle_and_layout {
            self.document.invalidate_all_for_oracle();
            self.dirty = true;
        } else {
            self.document.set_incremental_layout(true);
        }
        #[cfg(feature = "gpu-wgpu")]
        if self.oracle_config.disable_subtree_display_cache {
            self.subtree_cache.clear();
            self.compositor_state.clear_subtree_caches();
            self.last_vello_fingerprint = None;
        }
    }

    /// Resolves pending styles/layout and collects a deterministic preorder snapshot of all
    /// non-`display:none` nodes (preserving traversal through `visibility: hidden` containers so
    /// `visibility: visible` descendants are captured and verified).
    pub fn collect_visible_oracle_snapshot(&mut self) -> UiDocumentOracleSnapshot {
        if self.oracle_config.force_full_restyle_and_layout {
            self.layout_resolved = false;
        }
        self.resolve();
        let viewport = self.document.get_viewport();
        let (vw, vh) = viewport.window_size;
        let scale = viewport.scale();
        let scale_f64 = f64::from(scale);
        let doc_el_id = NodeId::from_u64(self.document_element());
        let mut visible_nodes = Vec::new();
        self.collect_node_snapshot_recursive(
            doc_el_id,
            "html".to_owned(),
            true,
            scale_f64,
            &mut visible_nodes,
        );
        UiDocumentOracleSnapshot {
            viewport: [vw, vh],
            scale,
            visible_nodes,
        }
    }

    fn collect_node_snapshot_recursive(
        &self,
        node_id: NodeId,
        dom_path: String,
        parent_visible: bool,
        scale: f64,
        out: &mut Vec<UiNodeOracleSnapshot>,
    ) {
        let Some(node) = self.document.get_node(node_id) else {
            return;
        };
        let is_element = node.element_data().is_some();
        let is_text = node.text_data().is_some();
        if !is_element && !is_text {
            return;
        }
        if is_text && node.is_whitespace_node() {
            return;
        }

        let mut computed_styles = Vec::new();
        let mut effectively_visible = parent_visible;
        if is_element {
            let tag = node
                .element_data()
                .map(|el| el.name.local.as_ref())
                .unwrap_or("");
            if matches!(tag, "head" | "style" | "script" | "meta" | "link" | "title" | "template") {
                return;
            }
            let display_val = self.document.resolved_style_value(node_id, "display");
            if display_val == "none" {
                // `display: none` culls the entire flattened subtree from layout & paint.
                return;
            }
            let vis_val = self.document.resolved_style_value(node_id, "visibility");
            effectively_visible = match vis_val.as_str() {
                "visible" => true,
                "hidden" | "collapse" => false,
                _ => parent_visible,
            };
            computed_styles.reserve(ORACLE_VERIFIED_STYLE_PROPS.len());
            for &prop in ORACLE_VERIFIED_STYLE_PROPS {
                let val = self.document.resolved_style_value(node_id, prop);
                computed_styles.push((prop.to_owned(), val));
            }
        }

        let (final_layout, paint_bounds) = if is_element {
            let fl = node.final_layout();
            let snap = UiNodeLayoutSnapshot {
                location: [fl.location.x, fl.location.y],
                size: [fl.size.width, fl.size.height],
                scrollable_overflow: [
                    fl.scrollable_overflow_rect.top,
                    fl.scrollable_overflow_rect.right,
                    fl.scrollable_overflow_rect.bottom,
                    fl.scrollable_overflow_rect.left,
                ],
                scroll_size: [fl.scroll_width(), fl.scroll_height()],
                border: [fl.border.top, fl.border.right, fl.border.bottom, fl.border.left],
                padding: [fl.padding.top, fl.padding.right, fl.padding.bottom, fl.padding.left],
                margin: [fl.margin.top, fl.margin.right, fl.margin.bottom, fl.margin.left],
            };
            let pb = node.paint_bounds(scale);
            (snap, [pb.x0, pb.y0, pb.x1, pb.y1])
        } else {
            (
                UiNodeLayoutSnapshot {
                    location: [0.0; 2],
                    size: [0.0; 2],
                    scrollable_overflow: [0.0; 4],
                    scroll_size: [0.0; 2],
                    border: [0.0; 4],
                    padding: [0.0; 4],
                    margin: [0.0; 4],
                },
                [0.0; 4],
            )
        };
        let client_bounding_rect = if is_element {
            self.document
                .get_client_bounding_rect(node_id)
                .map(|r| [r.x, r.y, r.width, r.height])
                .unwrap_or([0.0; 4])
        } else {
            [0.0; 4]
        };

        let children: Vec<NodeId> = node.children.iter().copied().collect();
        // Record this node if it is visible itself; still recurse into children even when
        // `visibility: hidden` because a child may specify `visibility: visible`!
        if effectively_visible {
            out.push(UiNodeOracleSnapshot {
                dom_path: dom_path.clone(),
                is_element,
                effectively_visible,
                final_layout,
                paint_bounds,
                client_bounding_rect,
                computed_styles,
            });
        }

        for (idx, child_id) in children.into_iter().enumerate() {
            let child_label = self.format_child_dom_label(child_id, idx);
            let child_path = format!("{dom_path} > {child_label}");
            self.collect_node_snapshot_recursive(
                child_id,
                child_path,
                effectively_visible,
                scale,
                out,
            );
        }
    }

    fn format_child_dom_label(&self, node_id: NodeId, idx: usize) -> String {
        let Some(node) = self.document.get_node(node_id) else {
            return format!("unknown[{idx}]");
        };
        if let Some(el) = node.element_data() {
            let tag: &str = el.name.local.as_ref();
            let id_suffix = el
                .id
                .as_ref()
                .map(|a| -> &str { a.as_ref() })
                .filter(|s| !s.is_empty())
                .map(|s| format!("#{s}"))
                .unwrap_or_default();
            format!("{tag}{id_suffix}[{idx}]")
        } else if node.text_data().is_some() {
            format!("#text[{idx}]")
        } else {
            format!("#node[{idx}]")
        }
    }

    /// Golden Reference GPU scene encoder: forces full non-incremental Stylo cascade + Taffy
    /// relayout, clears `SubtreeDisplayCache` / `DirectGpuImageCache` / `last_vello_fingerprint`,
    /// and encodes directly via uncached `blitz_paint::paint_scene` every single frame.
    #[cfg(feature = "gpu-wgpu")]
    pub fn paint_golden_vello_gpu(
        &mut self,
        scene: &mut vello_gpu::Scene,
        resources: &mut vello_gpu::Resources,
        backdrop: bool,
    ) -> Result<gpu::DirectGpuImages, String> {
        let prev_cfg = self.oracle_config;
        self.oracle_config = UiOracleConfig::golden_reference();
        self.gpu_image_cache.clear();
        self.subtree_cache.clear();
            self.compositor_state.clear_subtree_caches();
        self.last_vello_fingerprint = None;

        #[cfg(not(target_arch = "wasm32"))]
        let t0 = std::time::Instant::now();
        if !self.layout_resolved {
            self.dirty = true;
            self.resolve();
        }
        #[cfg(not(target_arch = "wasm32"))]
        let resolve_us = t0.elapsed().as_micros() as u64;
        #[cfg(target_arch = "wasm32")]
        let resolve_us = 0u64;

        #[cfg(not(target_arch = "wasm32"))]
        let t1 = std::time::Instant::now();
        let viewport = self.document.get_viewport();
        let (width, height) = viewport.window_size;
        let scale = f64::from(viewport.scale());
        let mut painter = gpu::DirectGpuPainter::new(
            scene,
            resources,
            &mut self.gpu_image_cache,
            width,
            height,
            backdrop,
        );
        paint_scene(&mut painter, &mut self.document, scale, width, height, 0, 0);
        let images = painter.finish();
        #[cfg(not(target_arch = "wasm32"))]
        let paint_scene_us = t1.elapsed().as_micros() as u64;
        #[cfg(target_arch = "wasm32")]
        let paint_scene_us = 0u64;
        let uploaded_image_bytes: u64 = images.bitmaps.iter().map(|im| im.rgba.len() as u64).sum();

        self.paint_profile = UiPaintProfile {
            resolve_us,
            last_resolve_us: self.paint_profile.last_resolve_us,
            resolve_phases_us: self.paint_profile.resolve_phases_us,
            stylo_phases_us: self.paint_profile.stylo_phases_us,
            paint_scene_us,
            uploaded_image_bytes,
            image_count: (images.bitmaps.len() + images.canvas_textures.len()) as u32,
            paint_attempts: self.paint_profile.paint_attempts.saturating_add(1),
            dirty_paints: self.paint_profile.dirty_paints.saturating_add(1),
        };
        self.dirty = false;
        self.layout_resolved = true;
        self.oracle_config = prev_cfg;
        Ok(images)
    }
}
