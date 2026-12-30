//! Surface Cache multi-view distance, clip-sphere culling, card visibility,
//! mip descriptor, and virtual UV expansion helpers in SI meters.

use super::{
    distance_point_to_box, SurfaceCacheScalabilityConfig, SC_CARD_CLIP_SPHERE_GUARD_BAND_FRACTION,
    SC_CARD_MAX_DIST_M, SC_CARD_MAX_RES_TEXELS, SC_DEFAULT_ATLAS_SIZE,
    SC_FAR_FIELD_CARD_MAX_DIST_M, SC_FAR_FIELD_TEXEL_DENSITY_PER_M, SC_MAX_RES_LEVEL,
    SC_MAX_TEXEL_DENSITY_PER_M, SC_MAX_VIEWS, SC_MIN_CARD_RESOLUTION, SC_MIN_RES_LEVEL,
    SC_MIN_VIEWER_DIST_M, SC_NUM_DISTANCE_BUCKETS, SC_PHYSICAL_PAGE_SIZE, SC_SUB_ALLOC_RES_LEVEL,
    SC_TEXEL_DENSITY_SCALE, SC_VIRTUAL_PAGE_SIZE,
};

/// Near-field priority radius in SI meters; cards within this radius share bucket `0`.
const SC_DISTANCE_BIN_NEAR_ZONE_M: f32 = 10.0;

/// Maps a viewer distance in SI meters into a monotonic logarithmic priority bucket
/// in `0..SC_NUM_DISTANCE_BUCKETS`. Cards within `10.0 m` share bucket `0`; distances beyond
/// `10.0 m` expand logarithmically (`floor(1 + 1.5 * log2(1 + excess_m))`) across the remaining
/// buckets through `[10 m, 1000+ m]`.
#[inline]
pub fn get_mesh_card_distance_bin(distance_m: f32) -> usize {
    if !distance_m.is_finite() {
        return SC_NUM_DISTANCE_BUCKETS - 1;
    }
    if distance_m <= SC_DISTANCE_BIN_NEAR_ZONE_M {
        return 0;
    }
    let excess_m = distance_m - SC_DISTANCE_BIN_NEAR_ZONE_M;
    let bin = (1.0 + (1.0 + excess_m).log2() * 1.5).floor() as usize;
    bin.min(SC_NUM_DISTANCE_BUCKETS - 1)
}

/// Resolution scaling factor derived from the configured physical atlas size relative to
/// the 4096-texel default atlas.
#[inline]
pub fn surface_cache_resolution_scale(atlas_size: u32) -> f32 {
    (atlas_size as f32 / SC_DEFAULT_ATLAS_SIZE as f32).clamp(0.25, 1.0)
}

/// Multi-view minimum distance across the primary view and up to `SC_MAX_VIEWS - 1`
/// additional view origins. Zero overhead on single-view scenes.
#[inline]
pub fn min_distance_views_to_box(
    primary: [f32; 3],
    extra_views: &[[f32; 3]],
    bmin: [f32; 3],
    bmax: [f32; 3],
) -> f32 {
    let mut best = distance_point_to_box(primary, bmin, bmax);
    if extra_views.is_empty() {
        return best;
    }
    for &cam in extra_views.iter().take(SC_MAX_VIEWS.saturating_sub(1)) {
        let d = distance_point_to_box(cam, bmin, bmax);
        if d < best {
            best = d;
        }
    }
    best
}

/// Evaluates clip-sphere stepped card resolution with guard-band hysteresis to prevent
/// rapid mip ping-ponging across clip-sphere shell boundaries.
#[inline]
fn compute_clip_sphere_desired_resolution(
    viewer_dist_m: f32,
    max_extent_m: f32,
    texel_density_scale: f32,
    clip_radius: f32,
    was_visible: bool,
    prev_res_level: u32,
) -> f32 {
    let guard_band = clip_radius * (2.0 * SC_CARD_CLIP_SPHERE_GUARD_BAND_FRACTION).clamp(0.0, 1.0);
    let base_density = (texel_density_scale / (0.5 * clip_radius)).min(SC_MAX_TEXEL_DENSITY_PER_M);
    let eval_radius = |r: f32| -> f32 {
        let inv_r = 1.0 / r.max(1e-3);
        let level = (viewer_dist_m * inv_r).max(1.0).log2().ceil();
        (-level).exp2() * base_density * max_extent_m
    };
    if was_visible && prev_res_level > 0 {
        let min_res = eval_radius((clip_radius - guard_band).max(1e-3));
        let max_res = eval_radius(clip_radius + 2.0 * guard_band);
        let cur_res = (1u32 << prev_res_level.min(20)) as f32;
        cur_res.clamp(min_res.min(max_res), min_res.max(max_res))
    } else {
        eval_radius(clip_radius)
    }
}

/// Distant-layer (`FarField`) per-card visibility & constant texel-density ResLevel evaluation
/// using an explicit `SurfaceCacheScalabilityConfig`.
#[inline]
pub fn evaluate_far_field_card_visibility_and_res_level_scaled(
    max_extent_m: f32,
    viewer_dist_m: f32,
    atlas_size: u32,
    scalability: SurfaceCacheScalabilityConfig,
) -> (bool, u32) {
    if viewer_dist_m > SC_FAR_FIELD_CARD_MAX_DIST_M {
        return (false, SC_MIN_RES_LEVEL);
    }
    let res_scale = surface_cache_resolution_scale(atlas_size);
    let max_card_res = ((scalability.card_max_resolution as f32 * res_scale)
        .round()
        .max(1.0) as u32)
        .min(atlas_size)
        .min(64)
        .max(SC_MIN_CARD_RESOLUTION);
    let ff_texels = (2.0 * max_extent_m * SC_FAR_FIELD_TEXEL_DENSITY_PER_M * res_scale)
        .clamp(SC_MIN_CARD_RESOLUTION as f32, max_card_res as f32);
    let snapped = (ff_texels.round().max(SC_MIN_CARD_RESOLUTION as f32) as u32)
        .next_power_of_two()
        .clamp(SC_MIN_CARD_RESOLUTION, max_card_res);
    let res_level = (31 - snapped.leading_zeros()).clamp(SC_MIN_RES_LEVEL, SC_SUB_ALLOC_RES_LEVEL);
    (true, res_level)
}

/// Distant-layer (`FarField`) per-card visibility & constant texel-density ResLevel evaluation:
/// applies `SC_FAR_FIELD_TEXEL_DENSITY_PER_M` (`0.1 tex/m`) uniformly across
/// `[0, SC_FAR_FIELD_CARD_MAX_DIST_M]` (`[0, 400 m]`).
#[inline]
pub fn evaluate_far_field_card_visibility_and_res_level(
    max_extent_m: f32,
    viewer_dist_m: f32,
    atlas_size: u32,
) -> (bool, u32) {
    evaluate_far_field_card_visibility_and_res_level_scaled(
        max_extent_m,
        viewer_dist_m,
        atlas_size,
        SurfaceCacheScalabilityConfig::default(),
    )
}

/// Per-card visibility & locked ResLevel evaluation with explicit `SurfaceCacheScalabilityConfig`
/// (including clip-sphere stepping when `card_clip_sphere_radius > 0.0`).
#[inline]
pub fn evaluate_card_visibility_and_res_level_scaled(
    max_extent_m: f32,
    viewer_dist_m: f32,
    atlas_size: u32,
    is_emissive_light_source: bool,
    scalability: SurfaceCacheScalabilityConfig,
    was_visible: bool,
    prev_res_level: u32,
) -> (bool, u32) {
    let res_scale = surface_cache_resolution_scale(atlas_size);
    let max_card_res = ((scalability.card_max_resolution as f32 * res_scale)
        .round()
        .max(1.0) as u32)
        .min(atlas_size)
        .max(SC_MIN_CARD_RESOLUTION);
    let texel_density_scale = scalability.card_texel_density_scale * res_scale;
    let projected = if scalability.card_clip_sphere_radius > 0.0 {
        compute_clip_sphere_desired_resolution(
            viewer_dist_m.max(SC_MIN_VIEWER_DIST_M),
            max_extent_m,
            texel_density_scale,
            scalability.card_clip_sphere_radius,
            was_visible,
            prev_res_level,
        )
    } else {
        (texel_density_scale * max_extent_m / viewer_dist_m.max(SC_MIN_VIEWER_DIST_M))
            .min(SC_MAX_TEXEL_DENSITY_PER_M * max_extent_m)
    };
    let trunc_res = (projected.max(0.0).trunc() as u32).min(max_card_res);
    let max_snapped_res = if trunc_res == 0 {
        0
    } else {
        trunc_res.next_power_of_two().min(max_card_res)
    };
    let min_res = if is_emissive_light_source {
        1
    } else {
        ((scalability.card_min_resolution as f32 * res_scale).round() as u32).clamp(1, 1024)
    };
    let is_visible = viewer_dist_m < SC_CARD_MAX_DIST_M && max_snapped_res >= min_res;
    let res_level = (31 - max_snapped_res.max(SC_MIN_CARD_RESOLUTION).leading_zeros())
        .clamp(SC_MIN_RES_LEVEL, SC_MAX_RES_LEVEL);
    (is_visible, res_level)
}

/// Per-card visibility & locked ResLevel evaluation using default scalability parameters.
/// Returns `(is_visible, res_level)`.
#[inline]
pub fn evaluate_card_visibility_and_res_level(
    max_extent_m: f32,
    viewer_dist_m: f32,
    atlas_size: u32,
    is_emissive_light_source: bool,
) -> (bool, u32) {
    evaluate_card_visibility_and_res_level_scaled(
        max_extent_m,
        viewer_dist_m,
        atlas_size,
        is_emissive_light_source,
        SurfaceCacheScalabilityConfig::default(),
        false,
        0,
    )
}

/// Computes target power-of-two mip level from card half-extent in meters, viewer distance in
/// meters, and physical atlas size.
pub fn compute_target_res_level(max_extent_m: f32, viewer_dist_m: f32, atlas_size: u32) -> u32 {
    let max_card_res = SC_CARD_MAX_RES_TEXELS
        .min(atlas_size)
        .max(SC_MIN_CARD_RESOLUTION);
    let projected = (SC_TEXEL_DENSITY_SCALE * max_extent_m
        / viewer_dist_m.max(SC_MIN_VIEWER_DIST_M))
    .min(SC_MAX_TEXEL_DENSITY_PER_M * max_extent_m);
    let snapped = (projected.trunc().max(SC_MIN_CARD_RESOLUTION as f32) as u32)
        .min(max_card_res)
        .next_power_of_two()
        .clamp(SC_MIN_CARD_RESOLUTION, max_card_res);
    (31 - snapped.leading_zeros()).clamp(SC_MIN_RES_LEVEL, SC_MAX_RES_LEVEL)
}

/// Computes per-axis mip-level bias `(bias_x, bias_y)` from card XY aspect ratio so non-square
/// cards allocate proportionally fewer texels along their shorter axis.
pub fn compute_res_level_xy_bias(extent_x: f32, extent_y: f32) -> (u32, u32) {
    let ex = extent_x.max(1e-4);
    let ey = extent_y.max(1e-4);
    let aspect = ex / ey;
    if aspect >= 1.0 {
        let r = aspect.round().max(1.0) as u32;
        (0, (31 - r.leading_zeros()).min(8))
    } else {
        let r = (1.0 / aspect).round().max(1.0) as u32;
        ((31 - r.leading_zeros()).min(8), 0)
    }
}

/// Resolves a card's `(res_level_x, res_level_y, size_in_pages_x, size_in_pages_y, page_w, page_h)`
/// descriptor for the two-tier physical atlas (`8..128` sub-page bins vs `128x128` full page grids).
pub fn compute_mip_desc(
    res_level: u32,
    bias_x: u32,
    bias_y: u32,
) -> (u32, u32, u32, u32, u32, u32) {
    let mut rx = res_level
        .saturating_sub(bias_x)
        .clamp(SC_MIN_RES_LEVEL, SC_MAX_RES_LEVEL);
    let mut ry = res_level
        .saturating_sub(bias_y)
        .clamp(SC_MIN_RES_LEVEL, SC_MAX_RES_LEVEL);
    if rx > SC_SUB_ALLOC_RES_LEVEL || ry > SC_SUB_ALLOC_RES_LEVEL {
        rx = rx.max(SC_SUB_ALLOC_RES_LEVEL);
        ry = ry.max(SC_SUB_ALLOC_RES_LEVEL);
        let px = 1u32 << (rx - SC_SUB_ALLOC_RES_LEVEL);
        let py = 1u32 << (ry - SC_SUB_ALLOC_RES_LEVEL);
        (rx, ry, px, py, SC_PHYSICAL_PAGE_SIZE, SC_PHYSICAL_PAGE_SIZE)
    } else {
        (rx, ry, 1, 1, 1u32 << rx, 1u32 << ry)
    }
}

/// Computes a virtual page's normalized card UV rectangle with interior 0.5-texel border
/// expansion (`SC_PHYSICAL_PAGE_SIZE - SC_VIRTUAL_PAGE_SIZE = 1` texel gutter) for seamless bilinear filtering.
pub fn compute_card_uv_rect(px: u32, py: u32, pages_x: u32, pages_y: u32) -> [f32; 4] {
    let ux = 1.0 / (pages_x.max(1) as f32);
    let uy = 1.0 / (pages_y.max(1) as f32);
    let border_u = 0.5
        * ((SC_PHYSICAL_PAGE_SIZE - SC_VIRTUAL_PAGE_SIZE) as f32)
        * (ux / SC_PHYSICAL_PAGE_SIZE as f32);
    let border_v = 0.5
        * ((SC_PHYSICAL_PAGE_SIZE - SC_VIRTUAL_PAGE_SIZE) as f32)
        * (uy / SC_PHYSICAL_PAGE_SIZE as f32);
    let mut min_u = px as f32 * ux;
    let mut max_u = (px + 1) as f32 * ux;
    let mut min_v = py as f32 * uy;
    let mut max_v = (py + 1) as f32 * uy;
    if px > 0 {
        min_u -= border_u;
    }
    if px + 1 < pages_x {
        max_u += border_u;
    }
    if py > 0 {
        min_v -= border_v;
    }
    if py + 1 < pages_y {
        max_v += border_v;
    }
    [min_u, min_v, max_u, max_v]
}

#[cfg(test)]
mod p0_round2_tests {
    use super::super::SurfaceCacheState;
    use super::*;

    #[test]
    fn multi_view_min_distance_respects_all_views_up_to_sc_max_views() {
        let bmin = [98.0, -1.0, -1.0];
        let bmax = [102.0, 1.0, 1.0];
        let primary = [0.0, 0.0, 0.0];
        assert!((min_distance_views_to_box(primary, &[], bmin, bmax) - 98.0).abs() < 1e-4);
        let extra = [[104.0, 0.0, 0.0]];
        assert!((min_distance_views_to_box(primary, &extra, bmin, bmax) - 2.0).abs() < 1e-4);
        let five_views = [
            [50.0, 0.0, 0.0],
            [60.0, 0.0, 0.0],
            [70.0, 0.0, 0.0],
            [100.0, 0.0, 0.0],
        ];
        assert!((min_distance_views_to_box(primary, &five_views, bmin, bmax) - 28.0).abs() < 1e-4);
    }

    #[test]
    fn scalability_config_controls_density_min_max_res_clip_sphere_and_skeletal_flag() {
        let low = SurfaceCacheScalabilityConfig {
            card_texel_density_scale: 50.0,
            card_min_resolution: 2,
            card_max_resolution: 256,
            card_clip_sphere_radius: 25.0,
            skeletal_mesh_cards: false,
        };
        let high = SurfaceCacheScalabilityConfig::default();

        let (vis_near_low, res_near_low) =
            evaluate_card_visibility_and_res_level_scaled(4.0, 2.0, 4096, false, low, false, 0);
        let (vis_mid_low, res_mid_low) =
            evaluate_card_visibility_and_res_level_scaled(4.0, 20.0, 4096, false, low, false, 0);
        assert!(vis_near_low && vis_mid_low);
        assert_eq!(res_near_low, res_mid_low);

        let (_, res_low_cap) =
            evaluate_card_visibility_and_res_level_scaled(30.0, 1.0, 4096, false, low, false, 0);
        let (_, res_high_cap) =
            evaluate_card_visibility_and_res_level_scaled(30.0, 1.0, 4096, false, high, false, 0);
        assert!(res_low_cap <= 8);
        assert_eq!(res_high_cap, 9);

        let mut state = SurfaceCacheState::new();
        assert!(state.should_generate_skeletal_mesh_cards());
        state.set_scalability_config(low);
        assert!(!state.should_generate_skeletal_mesh_cards());
        assert_eq!(state.scalability_config(), low);
        state.set_extra_camera_positions(&[
            [1.0, 2.0, 3.0],
            [4.0, 5.0, 6.0],
            [7.0, 8.0, 9.0],
            [10.0, 11.0, 12.0],
        ]);
        assert_eq!(state.extra_camera_positions().len(), SC_MAX_VIEWS - 1);
    }
}
