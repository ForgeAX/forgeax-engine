//! UE 5.9.0 Ray Tracing TLAS instance culling policy and pure AABB / batch-member predicates.

#[cfg(not(target_arch = "wasm32"))]
use forgeax_render_kernel_core::scene::{InstanceBatch, RetainedRenderScene};

/// UE 5.9.0 `RayTracing::ECullingMode` (`r.RayTracing.Culling`).
pub const RT_CULL_MODE_DISABLED: u8 = 0;
pub const RT_CULL_MODE_BEHIND_CAMERA: u8 = 1;
pub const RT_CULL_MODE_DISTANCE_AND_SOLID_ANGLE: u8 = 2;
pub const RT_CULL_MODE_DISTANCE_OR_SOLID_ANGLE: u8 = 3;

/// UE 5.9.0 `r.RayTracing.Culling.Radius = 30000 cm` (300.0 m).
pub const DEFAULT_RT_CULL_MAX_DISTANCE: f32 = 300.0;
/// UE 5.9.0 `r.RayTracing.Culling.Angle = 1.0 deg` (~0.017453292 rad).
pub const DEFAULT_RT_CULL_MIN_SOLID_ANGLE_RAD: f32 = std::f32::consts::PI / 180.0;
/// UE 5.9.0 `Lumen::GetFarFieldMaxTraceDistance()` default (10,000.0 m).
pub const DEFAULT_RT_FAR_FIELD_MAX_DISTANCE: f32 = 10_000.0;

/// UE 5.9.0 `r.RayTracing.Scene.BuildMode = 0`: prefer fast TLAS build (`@0..@2`).
pub const TLAS_BUILD_MODE_FAST_BUILD: u32 = 0;
/// UE 5.9.0 `r.RayTracing.Scene.BuildMode = 1`: prefer fast TLAS trace (`@3/Ultra`).
pub const TLAS_BUILD_MODE_FAST_TRACE: u32 = 1;

/// UE 5.9.0 `r.RayTracing.DynamicGeometry.PriorityBasedUpdate.MaxFramesSinceLastUpdate = 60`.
pub const DYNAMIC_BLAS_MAX_FRAMES_SINCE_LAST_UPDATE: u32 = 60;
/// UE 5.9.0 `r.RayTracing.DynamicGeometry.PriorityBasedUpdate.LastUpdateWeight = 0.01`.
pub const DYNAMIC_BLAS_LAST_UPDATE_WEIGHT: f32 = 0.01;
/// UE 5.9.0 `LUMEN_MAX_VIEWS - 1 = 3` additional camera origins for multi-view TLAS culling.
pub const RT_MAX_EXTRA_VIEWS: usize = 3;

/// Optional camera-centered distance and solid-angle TLAS culling policy aligned with
/// UE 5.9.0 `RayTracingInstanceCulling.cpp` (`r.RayTracing.Culling = 3`) and multi-view
/// `RayTracingScene.cpp` (`LUMEN_MAX_VIEWS = 4`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SceneRtCullConfig {
    pub camera_pos: [f32; 3],
    /// Additional active view origins (up to `RT_MAX_EXTRA_VIEWS = 3`) for stereo / split-screen
    /// multi-view TLAS culling: an instance is retained if ANY active view keeps it.
    pub extra_camera_positions: [[f32; 3]; RT_MAX_EXTRA_VIEWS],
    /// Number of active entries in `extra_camera_positions` (`0..=3`).
    pub extra_camera_count: u8,
    /// Maximum world distance from `camera_pos` for NearField TLAS (`0.0` disables distance culling).
    pub max_distance: f32,
    /// Minimum projected angular radius in radians (`r^2 / dist^2 < tan^2(angle)`; `0.0` disables).
    pub min_solid_angle_rad: f32,
    /// Maximum world distance from `camera_pos` for FarField TLAS (`0.0` disables FarField culling).
    pub far_field_max_distance: f32,
    /// UE 5.9.0 `r.RayTracing.Culling.UseDistanceToBox` (`true` = AABB distance, `false` = sphere).
    pub use_distance_to_box: bool,
    /// UE 5.9.0 `r.RayTracing.Culling.PerInstance` (`true` = per-instance culling for `instance_batches`).
    pub per_instance_culling: bool,
    /// UE 5.9.0 `r.RayTracing.Culling` mode (`0`=off, `1`=behind, `2`=dist&angle, `3`=dist|angle).
    pub culling_mode: u8,
    /// Optional camera forward direction for `RT_CULL_MODE_BEHIND_CAMERA` (`culling_mode == 1`).
    pub view_dir: [f32; 3],
    /// Optional dynamic BLAS / RT skinning primitive update cap (`0` = unlimited).
    pub max_dynamic_blas_updates_per_frame: u32,
    /// Whether RT skeletal mesh skinning is enabled (`r.RayTracing.Geometry.SkeletalMeshes`).
    pub rt_skinning_enabled: bool,
    /// UE 5.9.0 `r.RayTracing.Scene.BuildMode` (`0` = `PREFER_FAST_BUILD`, `1` = `PREFER_FAST_TRACE`).
    pub tlas_build_mode: u32,
}

impl Default for SceneRtCullConfig {
    fn default() -> Self {
        Self {
            camera_pos: [0.0; 3],
            extra_camera_positions: [[0.0; 3]; RT_MAX_EXTRA_VIEWS],
            extra_camera_count: 0,
            max_distance: 0.0,
            min_solid_angle_rad: 0.0,
            far_field_max_distance: 0.0,
            use_distance_to_box: true,
            per_instance_culling: true,
            culling_mode: RT_CULL_MODE_DISTANCE_OR_SOLID_ANGLE,
            view_dir: [0.0; 3],
            max_dynamic_blas_updates_per_frame: 0,
            rt_skinning_enabled: true,
            tlas_build_mode: TLAS_BUILD_MODE_FAST_BUILD,
        }
    }
}

/// Resolves `wgpu::AccelerationStructureFlags` from UE 5.9.0 `r.RayTracing.Scene.BuildMode`.
#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub fn tlas_build_flags(tlas_build_mode: u32) -> wgpu::AccelerationStructureFlags {
    if tlas_build_mode == TLAS_BUILD_MODE_FAST_TRACE {
        wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE
    } else {
        wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD
    }
}

/// Priority-scheduling descriptor for a dirty dynamic BLAS update (skinned, WPO, or raw-VB).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DynamicBlasCandidate {
    /// Squared distance from the camera to the instance bounds (or world origin).
    pub world_dist_sq: f32,
    /// Bounding radius in meters (used as size tie-breaker alongside camera proximity).
    pub approx_radius: f32,
    /// Number of consecutive frames this dirty dynamic instance was deferred by the budget.
    pub frames_since_last_update: u32,
    /// Triangle / primitive count consumed against `max_dynamic_blas_updates_per_frame`.
    pub primitive_count: u32,
    /// Initial unbuilt BLAS must always build so TLAS never binds an unbuilt handle.
    pub must_build: bool,
}

/// Computes UE 5.9.0-aligned dynamic BLAS update priority score:
/// `score = size_or_proximity + frames_since_last_update * 0.01` (higher = higher priority).
#[inline]
pub fn compute_dynamic_blas_priority_score(
    candidate: DynamicBlasCandidate,
    max_distance: f32,
) -> f32 {
    let radius_m = if max_distance > 1.0 && max_distance.is_finite() {
        max_distance
    } else {
        DEFAULT_RT_CULL_MAX_DISTANCE
    };
    let inv_max_dist_sq = 1.0 / (radius_m * radius_m);
    let dist_norm = (candidate.world_dist_sq.max(0.0) * inv_max_dist_sq).clamp(0.0, 1.0);
    let proximity = 1.0 - dist_norm;
    let r = candidate.approx_radius.max(0.0);
    let size_bonus = if r.is_finite() {
        (r / (r + 1.0)) * 0.25
    } else {
        0.0
    };
    let age_bonus = (candidate.frames_since_last_update as f32) * DYNAMIC_BLAS_LAST_UPDATE_WEIGHT;
    proximity + size_bonus + age_bonus
}

/// Selects which dirty dynamic BLAS candidates execute this frame under UE 5.9.0
/// `r.RayTracing.DynamicGeometry.MaxUpdatePrimitivesPerFrame` (`budget == 0` = unlimited).
///
/// - Unbuilt BLASes (`must_build`) and starved entries (`frames_since_last_update >= 60`)
///   are always forced to update so no dynamic instance can starve or bind an unbuilt BLAS.
/// - Remaining refit candidates are sorted descending by priority score and admitted until
///   the frame's triangle/primitive budget is exhausted.
pub fn select_dynamic_blas_updates(
    candidates: &[DynamicBlasCandidate],
    budget: u32,
    max_distance: f32,
) -> Vec<bool> {
    if candidates.is_empty() {
        return Vec::new();
    }
    if budget == 0 {
        return vec![true; candidates.len()];
    }
    let mut order: Vec<(usize, bool, f32)> = candidates
        .iter()
        .enumerate()
        .map(|(idx, &c)| {
            let forced = c.must_build
                || c.frames_since_last_update >= DYNAMIC_BLAS_MAX_FRAMES_SINCE_LAST_UPDATE;
            let score = compute_dynamic_blas_priority_score(c, max_distance);
            (idx, forced, score)
        })
        .collect();
    order.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| b.2.total_cmp(&a.2))
            .then_with(|| a.0.cmp(&b.0))
    });

    let mut admitted = vec![false; candidates.len()];
    let mut used_primitives: u32 = 0;
    for (idx, forced, _) in order {
        let prims = candidates[idx].primitive_count;
        if forced {
            admitted[idx] = true;
            used_primitives = used_primitives.saturating_add(prims);
        } else if used_primitives < budget && used_primitives.saturating_add(prims) <= budget {
            admitted[idx] = true;
            used_primitives = used_primitives.saturating_add(prims);
        }
    }
    admitted
}

impl SceneRtCullConfig {
    /// Returns UE 5.9.0 `r.RayTracing.Culling = 3` runtime defaults centered on `camera_pos`.
    pub fn ue5_default(camera_pos: [f32; 3]) -> Self {
        Self {
            camera_pos,
            max_distance: DEFAULT_RT_CULL_MAX_DISTANCE,
            min_solid_angle_rad: DEFAULT_RT_CULL_MIN_SOLID_ANGLE_RAD,
            far_field_max_distance: DEFAULT_RT_FAR_FIELD_MAX_DISTANCE,
            ..Self::default()
        }
    }

    /// Populates up to `RT_MAX_EXTRA_VIEWS` (3) additional active camera origins for multi-view
    /// TLAS culling (`LUMEN_MAX_VIEWS = 4`), zeroing unused slots for deterministic `PartialEq`.
    pub fn set_extra_camera_positions(&mut self, positions: &[[f32; 3]]) {
        self.extra_camera_positions = [[0.0; 3]; RT_MAX_EXTRA_VIEWS];
        let mut count = 0usize;
        for &pos in positions.iter().take(RT_MAX_EXTRA_VIEWS) {
            if pos[0].is_finite() && pos[1].is_finite() && pos[2].is_finite() {
                self.extra_camera_positions[count] = pos;
                count += 1;
            }
        }
        self.extra_camera_count = count as u8;
    }

    /// Returns the active slice of additional camera origins (`0..=3`).
    #[inline]
    pub fn active_extra_camera_positions(&self) -> &[[f32; 3]] {
        let n = (self.extra_camera_count as usize).min(RT_MAX_EXTRA_VIEWS);
        &self.extra_camera_positions[..n]
    }
}

/// Computes minimum squared distance from `p` to the primary view and any active extra views.
#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub(crate) fn min_point_dist_sq_views(p: [f32; 3], cfg: &SceneRtCullConfig) -> f32 {
    let dx0 = p[0] - cfg.camera_pos[0];
    let dy0 = p[1] - cfg.camera_pos[1];
    let dz0 = p[2] - cfg.camera_pos[2];
    let mut best = dx0 * dx0 + dy0 * dy0 + dz0 * dz0;
    for &cam in cfg.active_extra_camera_positions() {
        let dx = p[0] - cam[0];
        let dy = p[1] - cam[1];
        let dz = p[2] - cam[2];
        let d2 = dx * dx + dy * dy + dz * dz;
        if d2 < best {
            best = d2;
        }
    }
    best
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub(crate) fn is_tlas_cull_active(cfg: &SceneRtCullConfig) -> bool {
    cfg.culling_mode != RT_CULL_MODE_DISABLED
        && (cfg.max_distance > 0.0
            || cfg.min_solid_angle_rad > 0.0
            || cfg.far_field_max_distance > 0.0)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn distance_point_to_aabb_sq(p: [f32; 3], bmin: [f32; 3], bmax: [f32; 3]) -> f32 {
    let mut d2 = 0.0f32;
    for i in 0..3 {
        let lo = bmin[i].min(bmax[i]);
        let hi = bmin[i].max(bmax[i]);
        let c = p[i].clamp(lo, hi);
        let d = p[i] - c;
        d2 += d * d;
    }
    d2
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn transform_aabb(
    local_min: [f32; 3],
    local_max: [f32; 3],
    world: &[f32; 16],
) -> ([f32; 3], [f32; 3]) {
    let mut wmin = [world[12], world[13], world[14]];
    let mut wmax = wmin;
    for col in 0..3 {
        let lo = local_min[col];
        let hi = local_max[col];
        let base = col * 4;
        for row in 0..3 {
            let m = world[base + row];
            let a = m * lo;
            let b = m * hi;
            wmin[row] += a.min(b);
            wmax[row] += a.max(b);
        }
    }
    (wmin, wmax)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn aabb_camera_distance_sq_from(
    cam_pos: [f32; 3],
    bmin: [f32; 3],
    bmax: [f32; 3],
    center_dist_sq: f32,
    radius: f32,
    cfg: &SceneRtCullConfig,
) -> f32 {
    if cfg.use_distance_to_box {
        distance_point_to_aabb_sq(cam_pos, bmin, bmax)
    } else {
        let d = (center_dist_sq.sqrt() - radius).max(0.0);
        d * d
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
#[allow(clippy::too_many_arguments)]
fn passes_aabb_tlas_cull_for_view(
    bmin: [f32; 3],
    bmax: [f32; 3],
    cx: f32,
    cy: f32,
    cz: f32,
    radius_sq: f32,
    radius: f32,
    cam_pos: [f32; 3],
    check_primary_view_dir: bool,
    cfg: &SceneRtCullConfig,
) -> bool {
    let dx = cx - cam_pos[0];
    let dy = cy - cam_pos[1];
    let dz = cz - cam_pos[2];
    if check_primary_view_dir && cfg.culling_mode == RT_CULL_MODE_BEHIND_CAMERA {
        let vd = cfg.view_dir;
        let vlen2 = vd[0] * vd[0] + vd[1] * vd[1] + vd[2] * vd[2];
        if vlen2 > 1e-8 {
            let inv_vlen = vlen2.sqrt().recip();
            let dot = (vd[0] * dx + vd[1] * dy + vd[2] * dz) * inv_vlen;
            if dot >= -radius {
                return true;
            }
        }
    }
    let center_dist_sq = dx * dx + dy * dy + dz * dz;
    let dist_sq = aabb_camera_distance_sq_from(cam_pos, bmin, bmax, center_dist_sq, radius, cfg);
    let far_enough =
        cfg.max_distance > 0.0 && dist_sq > cfg.max_distance * cfg.max_distance;
    let angle_small = if cfg.min_solid_angle_rad > 0.0 && center_dist_sq > radius_sq {
        let clamped_rad = cfg.min_solid_angle_rad.min(89.99_f32.to_radians());
        let ratio = clamped_rad.tan();
        radius_sq < (ratio * ratio) * center_dist_sq
    } else {
        false
    };
    if cfg.culling_mode >= RT_CULL_MODE_DISTANCE_OR_SOLID_ANGLE {
        !(far_enough || angle_small)
    } else {
        !(far_enough && angle_small)
    }
}

/// Evaluates UE 5.9.0 `RayTracing::ShouldCullBounds` for a NearField world AABB across the
/// primary view and up to `RT_MAX_EXTRA_VIEWS` additional views (`LUMEN_MAX_VIEWS = 4`).
/// Returns `true` if ANY active view keeps the AABB in the NearField TLAS.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn passes_aabb_tlas_cull(
    bmin: [f32; 3],
    bmax: [f32; 3],
    cfg: &SceneRtCullConfig,
) -> bool {
    if cfg.culling_mode == RT_CULL_MODE_DISABLED
        || (cfg.max_distance <= 0.0 && cfg.min_solid_angle_rad <= 0.0)
    {
        return true;
    }
    let cx = 0.5 * (bmin[0] + bmax[0]);
    let cy = 0.5 * (bmin[1] + bmax[1]);
    let cz = 0.5 * (bmin[2] + bmax[2]);
    let hx = 0.5 * (bmax[0] - bmin[0]).abs();
    let hy = 0.5 * (bmax[1] - bmin[1]).abs();
    let hz = 0.5 * (bmax[2] - bmin[2]).abs();
    let radius_sq = hx * hx + hy * hy + hz * hz;
    let radius = radius_sq.sqrt();
    if !radius.is_finite() {
        return true;
    }
    if passes_aabb_tlas_cull_for_view(
        bmin,
        bmax,
        cx,
        cy,
        cz,
        radius_sq,
        radius,
        cfg.camera_pos,
        true,
        cfg,
    ) {
        return true;
    }
    for &extra_cam in cfg.active_extra_camera_positions() {
        if passes_aabb_tlas_cull_for_view(
            bmin, bmax, cx, cy, cz, radius_sq, radius, extra_cam, false, cfg,
        ) {
            return true;
        }
    }
    false
}

/// Evaluates UE 5.9.0 `RayTracing::CullBounds` for a FarField world AABB (`FarFieldCullingRadius`)
/// across all active views (`LUMEN_MAX_VIEWS = 4`).
/// Returns `true` if ANY active view keeps the AABB in the FarField TLAS.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn passes_far_field_aabb_cull(
    bmin: [f32; 3],
    bmax: [f32; 3],
    cfg: &SceneRtCullConfig,
) -> bool {
    if cfg.culling_mode == RT_CULL_MODE_DISABLED || cfg.far_field_max_distance <= 0.0 {
        return true;
    }
    let cx = 0.5 * (bmin[0] + bmax[0]);
    let cy = 0.5 * (bmin[1] + bmax[1]);
    let cz = 0.5 * (bmin[2] + bmax[2]);
    let hx = 0.5 * (bmax[0] - bmin[0]).abs();
    let hy = 0.5 * (bmax[1] - bmin[1]).abs();
    let hz = 0.5 * (bmax[2] - bmin[2]).abs();
    let radius = (hx * hx + hy * hy + hz * hz).sqrt();
    if !radius.is_finite() {
        return true;
    }
    let max_d2 = cfg.far_field_max_distance * cfg.far_field_max_distance;
    let check_cam = |cam_pos: [f32; 3]| -> bool {
        let dx = cx - cam_pos[0];
        let dy = cy - cam_pos[1];
        let dz = cz - cam_pos[2];
        let center_dist_sq = dx * dx + dy * dy + dz * dz;
        let dist_sq =
            aabb_camera_distance_sq_from(cam_pos, bmin, bmax, center_dist_sq, radius, cfg);
        dist_sq <= max_d2
    };
    if check_cam(cfg.camera_pos) {
        return true;
    }
    for &extra_cam in cfg.active_extra_camera_positions() {
        if check_cam(extra_cam) {
            return true;
        }
    }
    false
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn passes_tlas_cull(
    scene: &RetainedRenderScene,
    row: usize,
    cfg: &SceneRtCullConfig,
) -> bool {
    if cfg.culling_mode == RT_CULL_MODE_DISABLED
        || row >= scene.world_aabb_min.len()
        || row >= scene.world_aabb_max.len()
    {
        return true;
    }
    passes_aabb_tlas_cull(scene.world_aabb_min[row], scene.world_aabb_max[row], cfg)
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn passes_far_field_tlas_cull(
    scene: &RetainedRenderScene,
    row: usize,
    cfg: &SceneRtCullConfig,
) -> bool {
    if cfg.culling_mode == RT_CULL_MODE_DISABLED
        || cfg.far_field_max_distance <= 0.0
        || row >= scene.world_aabb_min.len()
        || row >= scene.world_aabb_max.len()
    {
        return true;
    }
    passes_far_field_aabb_cull(scene.world_aabb_min[row], scene.world_aabb_max[row], cfg)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub(crate) fn batch_member_local_aabb(
    scene: &RetainedRenderScene,
    row: usize,
    batch: &InstanceBatch,
) -> ([f32; 3], [f32; 3]) {
    if let Some(mb) = batch.member_bounds {
        ([mb[0], mb[1], mb[2]], [mb[3], mb[4], mb[5]])
    } else {
        (scene.local_aabb_min[row], scene.local_aabb_max[row])
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub(crate) fn member_passes_tlas_cull(
    local_min: [f32; 3],
    local_max: [f32; 3],
    world: &[f32; 16],
    cfg: &SceneRtCullConfig,
    is_far_field: bool,
) -> bool {
    if !cfg.per_instance_culling || !is_tlas_cull_active(cfg) {
        return true;
    }
    let (wmin, wmax) = transform_aabb(local_min, local_max, world);
    if is_far_field {
        passes_far_field_aabb_cull(wmin, wmax, cfg)
    } else {
        passes_aabb_tlas_cull(wmin, wmax, cfg)
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn count_passing_batch_members(
    scene: &RetainedRenderScene,
    row: usize,
    root: &[f32; 16],
    batch: &InstanceBatch,
    cfg: &SceneRtCullConfig,
    is_far_field: bool,
) -> usize {
    if !cfg.per_instance_culling || !is_tlas_cull_active(cfg) {
        return batch.matrices.len();
    }
    let (lmin, lmax) = batch_member_local_aabb(scene, row, batch);
    crate::scene_gpu::batch_worlds(root, batch)
        .filter(|world| member_passes_tlas_cull(lmin, lmax, world, cfg, is_far_field))
        .count()
}

#[cfg(test)]
mod p0_round2_tests {
    use super::*;

    #[test]
    fn dynamic_blas_budget_zero_is_unlimited() {
        let candidates = [
            DynamicBlasCandidate {
                world_dist_sq: 400.0,
                approx_radius: 1.0,
                frames_since_last_update: 0,
                primitive_count: 5000,
                must_build: false,
            },
            DynamicBlasCandidate {
                world_dist_sq: 10000.0,
                approx_radius: 0.5,
                frames_since_last_update: 0,
                primitive_count: 5000,
                must_build: false,
            },
        ];
        assert_eq!(select_dynamic_blas_updates(&candidates, 0, 300.0), vec![true, true]);
    }

    #[test]
    fn dynamic_blas_throttling_prioritizes_proximity_age_and_forces_starved_entries() {
        let candidates = [
            // Far & young (lowest priority)
            DynamicBlasCandidate {
                world_dist_sq: 200.0 * 200.0,
                approx_radius: 1.0,
                frames_since_last_update: 0,
                primitive_count: 600,
                must_build: false,
            },
            // Near & young (higher proximity score than index 0)
            DynamicBlasCandidate {
                world_dist_sq: 4.0,
                approx_radius: 2.0,
                frames_since_last_update: 0,
                primitive_count: 600,
                must_build: false,
            },
            // Far & starved (>= 60 frames) -> MUST be forced even if budget is tight!
            DynamicBlasCandidate {
                world_dist_sq: 250.0 * 250.0,
                approx_radius: 1.0,
                frames_since_last_update: DYNAMIC_BLAS_MAX_FRAMES_SINCE_LAST_UPDATE,
                primitive_count: 600,
                must_build: false,
            },
        ];
        // Budget = 1000: index 2 is forced (600 prims used), remaining budget = 400 -> neither 600-prim
        // candidate fits without exceeding 1000.
        assert_eq!(
            select_dynamic_blas_updates(&candidates, 1000, 300.0),
            vec![false, false, true]
        );
        // Budget = 1200: index 2 forced (600) + index 1 nearer (600) = 1200; index 0 skipped!
        assert_eq!(
            select_dynamic_blas_updates(&candidates, 1200, 300.0),
            vec![false, true, true]
        );

        // Age bonus (`frames_since_last_update * 0.01`) eventually promotes a deferred far mesh.
        let mut aging = [
            DynamicBlasCandidate {
                world_dist_sq: 200.0 * 200.0,
                approx_radius: 1.0,
                frames_since_last_update: 55, // +0.55 age score
                primitive_count: 500,
                must_build: false,
            },
            DynamicBlasCandidate {
                world_dist_sq: 10.0 * 10.0,
                approx_radius: 1.0,
                frames_since_last_update: 0,
                primitive_count: 500,
                must_build: false,
            },
        ];
        // At 55 frames age, aging[0] outscores aging[1] (~0.555 + 0.125 + 0.55 = 1.23 vs ~0.998 + 0.125 = 1.123).
        assert_eq!(select_dynamic_blas_updates(&aging, 600, 300.0), vec![true, false]);
        aging[0].frames_since_last_update = 0;
        assert_eq!(select_dynamic_blas_updates(&aging, 600, 300.0), vec![false, true]);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn tlas_build_mode_maps_to_wgpu_acceleration_flags() {
        assert_eq!(
            tlas_build_flags(TLAS_BUILD_MODE_FAST_BUILD),
            wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD
        );
        assert_eq!(
            tlas_build_flags(TLAS_BUILD_MODE_FAST_TRACE),
            wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE
        );
        assert_eq!(
            SceneRtCullConfig::default().tlas_build_mode,
            TLAS_BUILD_MODE_FAST_BUILD
        );
    }
}
