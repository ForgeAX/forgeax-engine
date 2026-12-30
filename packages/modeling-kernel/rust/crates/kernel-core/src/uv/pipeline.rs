//! Single-authority UV pipeline contract directly on `EditMesh`:
//! - Explicit metric UV scale units (`UvScale::MetersPerUv` vs `UvScale::UvPerMeter`)
//! - Right-handed generic box UV projection (`BoxUvOptions` / `project_box_uv_ex`)
//! - Authoritative seam marking (`mark_seams`, preserving sharp/crease bits)
//! - Explicit unwrap strategies (`PlanarFast` vs `Conformal` vs `AutoChart`, zero silent fallback)
//! - Non-overlapping `uv1` lightmap generation with mip padding (`lightmap_uv_full`)
//! - Patch-domain UV generation from `CornerChannelKind::Domain` (`uv_from_patch_mesh`)

use std::collections::{HashSet, VecDeque};

use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::geom::{cross, dot, length, newell, sub, Vec3};
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, NONE};
use crate::ops::bevel_full::BevelError;
use crate::uv::chart_full::{run_chart_mesh_full, ChartJobParams};
use crate::uv::ops::uv_overlap_pairs;
use crate::uv::pack_full::{
    run_pack_mesh_full, PackJobParams, PackMethod, PackOrient, PackStack,
};
use crate::uv::sparse_full::WorkBudget;
use crate::uv::unwrap_full::{run_unwrap_mesh_full, PinMode, UnwrapJobParams, UnwrapMethod};
use crate::uv::{auto_uv, SeamSource};

/// Canonical internal metric UV scale unit shared across projection helpers and diagnostics.
pub const CANONICAL_UV_SCALE_UNIT: &str = "metersPerUv";

/// Smallest mip side (in texels) kept free of cross-island bleed by default padding.
pub const PROTECT_TEXELS: usize = 128;

/// Maximum integer UDIM/material cell coordinate accepted by `uv_from_patch_mesh`.
const MAX_PATCH_CELL: i32 = 1024;
const PATCH_DOMAIN_MATCH_EPS: f64 = 1e-6;
const PATCH_DEGENERATE_DET: f64 = 1e-12;

/// Closed ABI discriminator for metric UV scale units.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum UvScaleUnit {
    /// Physical meters covered by one UV tile (`uv = pos_meters / meters_per_uv`).
    MetersPerUv = 0,
    /// UV tiles repeated per physical meter (`uv = pos_meters * uv_per_meter`).
    UvPerMeter = 1,
}

impl UvScaleUnit {
    pub const fn from_u8(code: u8) -> Option<Self> {
        match code {
            0 => Some(Self::MetersPerUv),
            1 => Some(Self::UvPerMeter),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MetersPerUv => "metersPerUv",
            Self::UvPerMeter => "uvPerMeter",
        }
    }
}

/// Explicit metric UV scale value carrying its physical unit so meters-per-UV and
/// UV-per-meter can never be silently inverted across callers or ABI boundaries.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum UvScale {
    /// Physical meters covered by one UV tile (`uv = pos_meters / value`).
    MetersPerUv(f64),
    /// UV tiles repeated per physical meter (`uv = pos_meters * value`).
    UvPerMeter(f64),
}

impl UvScale {
    pub fn from_unit_code(unit_code: u8, value: f64) -> Result<Self, KernelError> {
        let unit = UvScaleUnit::from_u8(unit_code).ok_or_else(|| {
            KernelError::invalid_value("scaleUnit", "expected 0 (metersPerUv) or 1 (uvPerMeter)")
        })?;
        let scale = match unit {
            UvScaleUnit::MetersPerUv => Self::MetersPerUv(value),
            UvScaleUnit::UvPerMeter => Self::UvPerMeter(value),
        };
        let _ = scale.meters_per_uv()?;
        Ok(scale)
    }

    pub fn unit(self) -> UvScaleUnit {
        match self {
            Self::MetersPerUv(_) => UvScaleUnit::MetersPerUv,
            Self::UvPerMeter(_) => UvScaleUnit::UvPerMeter,
        }
    }

    /// Convert to canonical meters-per-UV, rejecting non-finite, non-positive, or overflowing reciprocals.
    pub fn meters_per_uv(self) -> Result<f64, KernelError> {
        match self {
            Self::MetersPerUv(v) => {
                if !v.is_finite() || v <= 0.0 {
                    return Err(KernelError::invalid_value(
                        "metersPerUv",
                        "scale must be finite and > 0",
                    ));
                }
                Ok(v)
            }
            Self::UvPerMeter(v) => {
                if !v.is_finite() || v <= 0.0 {
                    return Err(KernelError::invalid_value(
                        "uvPerMeter",
                        "scale must be finite and > 0",
                    ));
                }
                let inv = 1.0 / v;
                if !inv.is_finite() || inv <= 0.0 {
                    return Err(KernelError::invalid_value(
                        "uvPerMeter",
                        "reciprocal scale is out of representable range",
                    ));
                }
                Ok(inv)
            }
        }
    }

    /// Convert to UV-tiles-per-meter, rejecting non-finite, non-positive, or overflowing reciprocals.
    pub fn uv_per_meter(self) -> Result<f64, KernelError> {
        match self {
            Self::UvPerMeter(v) => {
                if !v.is_finite() || v <= 0.0 {
                    return Err(KernelError::invalid_value(
                        "uvPerMeter",
                        "scale must be finite and > 0",
                    ));
                }
                Ok(v)
            }
            Self::MetersPerUv(v) => {
                if !v.is_finite() || v <= 0.0 {
                    return Err(KernelError::invalid_value(
                        "metersPerUv",
                        "scale must be finite and > 0",
                    ));
                }
                let inv = 1.0 / v;
                if !inv.is_finite() || inv <= 0.0 {
                    return Err(KernelError::invalid_value(
                        "metersPerUv",
                        "reciprocal scale is out of representable range",
                    ));
                }
                Ok(inv)
            }
        }
    }
}

/// Island spacing expressed either in texels or mip levels (`2^(k + 1)` texels).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UvPaddingSpec {
    Texels(usize),
    Mips(u8),
}

/// Largest mip level `k` such that `resolution / 2^(k + 1) >= 128` (capped at 10).
pub fn default_protect_mip(resolution: usize) -> usize {
    let mut k = 0usize;
    while k < 10 && resolution / (1usize << (k + 1)) >= PROTECT_TEXELS {
        k += 1;
    }
    k
}

/// Resolve texel padding for a `UvPaddingSpec` (`Mips(k)` gives `2^(k + 1)` for `k in 0..=10`).
pub fn padding_texels(padding: UvPaddingSpec) -> Result<usize, KernelError> {
    match padding {
        UvPaddingSpec::Texels(px) => Ok(px),
        UvPaddingSpec::Mips(k) => {
            if k > 10 {
                return Err(KernelError::invalid_value(
                    "padding",
                    "mip protection level must be in [0, 10]",
                ));
            }
            Ok(1usize << (k + 1))
        }
    }
}

fn bevel_err_to_kernel(err: BevelError) -> KernelError {
    KernelError::new(
        KernelErrorCode::from_modeling_code(err.code),
        "uv",
        format!("{} {}", err.message, err.detail_json),
    )
}

fn validate_uv_channel(channel: CornerChannelKind) -> Result<(), KernelError> {
    match channel {
        CornerChannelKind::Uv0
        | CornerChannelKind::Uv1
        | CornerChannelKind::Uv2
        | CornerChannelKind::Uv3
        | CornerChannelKind::Uv4
        | CornerChannelKind::Uv5
        | CornerChannelKind::Uv6
        | CornerChannelKind::Uv7 => Ok(()),
        _ => Err(KernelError::invalid_value(
            "channel",
            "expected UV channel uv0..uv7",
        )),
    }
}

/// Authoritative seam marking on `mesh`. Validates every edge ID is in range and alive,
/// toggling only `EDGE_SEAM` so `EDGE_SHARP` and crease bits stay intact. Returns count changed.
pub fn mark_seams(mesh: &mut EditMesh, edges: &[i32], marked: bool) -> Result<usize, KernelError> {
    for &e in edges {
        if !mesh.is_edge_alive(e) {
            return Err(KernelError::invalid_value(
                "edges",
                format!("edge {e} is out of range or dead"),
            ));
        }
    }
    let mut changed = 0usize;
    for &e in edges {
        let idx = e as usize;
        let before = mesh.e_flags[idx];
        let after = if marked {
            before | EDGE_SEAM
        } else {
            before & !EDGE_SEAM
        };
        if after != before {
            mesh.e_flags[idx] = after;
            changed += 1;
        }
    }
    Ok(changed)
}

// ---- F08: Generic Box UV Projection -------------------------------------------------------

/// Preferred local axis aligned to projected V on faces parallel to that axis.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum BoxUvAlignAxis {
    /// Standard upright box projection (`V` along `+Y` on vertical faces).
    None = 0,
    /// Align `V` to the longest AABB axis of the projected faces.
    Longest = 1,
    X = 2,
    Y = 3,
    Z = 4,
}

/// Anchor origin for generic box UV projection.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum BoxUvOrigin {
    /// Project relative to world `[0, 0, 0]` so adjacent aligned parts tile continuously.
    Origin,
    /// Anchor each face to the local AABB minimum along positive axes (maximum along negated axes)
    /// so projected un-offset UVs start at `(0, 0)` and stay non-negative.
    AabbMin,
    /// Project relative to an explicit `[x, y, z]` origin point.
    Point([f64; 3]),
}

/// Options for `project_box_uv_ex`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BoxUvOptions {
    /// Per-axis metric scale `[u_scale, v_scale]` with explicit units.
    pub scale: [UvScale; 2],
    /// `[u_offset, v_offset]` added after scaling.
    pub offset: [f64; 2],
    pub align_axis: BoxUvAlignAxis,
    pub origin: BoxUvOrigin,
    pub channel: CornerChannelKind,
}

impl Default for BoxUvOptions {
    fn default() -> Self {
        Self {
            scale: [UvScale::MetersPerUv(1.0), UvScale::MetersPerUv(1.0)],
            offset: [0.0, 0.0],
            align_axis: BoxUvAlignAxis::None,
            origin: BoxUvOrigin::Origin,
            channel: CornerChannelKind::Uv0,
        }
    }
}

/// Diagnostic summary returned by `project_box_uv_ex`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BoxUvReport {
    pub projected_faces: usize,
    pub degenerate_faces: usize,
    pub scale_meters_per_uv: [f64; 2],
    pub resolved_align_axis: BoxUvAlignAxis,
}

// Face indices: 0=+X, 1=-X, 2=+Y, 3=-Y, 4=+Z, 5=-Z.
// Each entry is [u_axis, u_sign, v_axis, v_sign] with strictly right-handed basis
// (dP/du x dP/dv = +face_normal), matching historical projectBoxUvs and UvProjection (Y).
type FaceBasis = (usize, f64, usize, f64);

const FACE_BASIS_Y: [FaceBasis; 6] = [
    (2, -1.0, 1, 1.0), // +X: u=-z, v=+y
    (2, 1.0, 1, 1.0),  // -X: u=+z, v=+y
    (0, 1.0, 2, -1.0), // +Y: u=+x, v=-z
    (0, 1.0, 2, 1.0),  // -Y: u=+x, v=+z
    (0, 1.0, 1, 1.0),  // +Z: u=+x, v=+y
    (0, -1.0, 1, 1.0), // -Z: u=-x, v=+y
];

const FACE_BASIS_X: [FaceBasis; 6] = [
    (2, -1.0, 1, 1.0), // +X cap: u=-z, v=+y
    (2, 1.0, 1, 1.0),  // -X cap: u=+z, v=+y
    (2, 1.0, 0, 1.0),  // +Y: u=+z, v=+x
    (2, -1.0, 0, 1.0), // -Y: u=-z, v=+x
    (1, -1.0, 0, 1.0), // +Z: u=-y, v=+x
    (1, 1.0, 0, 1.0),  // -Z: u=+y, v=+x
];

const FACE_BASIS_Z: [FaceBasis; 6] = [
    (1, 1.0, 2, 1.0),  // +X: u=+y, v=+z
    (1, -1.0, 2, 1.0), // -X: u=-y, v=+z
    (0, -1.0, 2, 1.0), // +Y: u=-x, v=+z
    (0, 1.0, 2, 1.0),  // -Y: u=+x, v=+z
    (0, 1.0, 1, 1.0),  // +Z cap: u=+x, v=+y
    (0, -1.0, 1, 1.0), // -Z cap: u=-x, v=+y
];

fn dominant_face_index(normal: Vec3) -> usize {
    let ax = normal[0].abs();
    let ay = normal[1].abs();
    let az = normal[2].abs();
    if ax >= ay && ax >= az {
        if normal[0] >= 0.0 {
            0
        } else {
            1
        }
    } else if ay >= ax && ay >= az {
        if normal[1] >= 0.0 {
            2
        } else {
            3
        }
    } else if normal[2] >= 0.0 {
        4
    } else {
        5
    }
}

/// Project box UVs with dual-axis explicit-unit scale, offset, align axis, and origin anchor.
/// Writes directly into `options.channel` without mutating any other attribute or topology flag.
pub fn project_box_uv_ex(
    mesh: &mut EditMesh,
    faces: &[i32],
    options: &BoxUvOptions,
) -> Result<BoxUvReport, KernelError> {
    validate_uv_channel(options.channel)?;
    let uv_per_m = [
        options.scale[0].uv_per_meter()?,
        options.scale[1].uv_per_meter()?,
    ];
    let meters_per_uv = [
        options.scale[0].meters_per_uv()?,
        options.scale[1].meters_per_uv()?,
    ];
    if !options.offset[0].is_finite() || !options.offset[1].is_finite() {
        return Err(KernelError::invalid_value(
            "offset",
            "box UV offset must be finite",
        ));
    }
    if let BoxUvOrigin::Point(pt) = options.origin {
        if !pt.iter().all(|v| v.is_finite()) {
            return Err(KernelError::invalid_value(
                "origin",
                "box UV origin must be finite",
            ));
        }
    }
    if faces.is_empty() {
        return Err(KernelError::selection_empty("faces", "no faces selected"));
    }

    let mut min_p = [f64::INFINITY; 3];
    let mut max_p = [f64::NEG_INFINITY; 3];
    let mut alive_faces = 0usize;
    for &f in faces {
        if !mesh.is_face_alive(f) {
            return Err(KernelError::invalid_value(
                "faces",
                format!("face {f} is out of range or dead"),
            ));
        }
        alive_faces += 1;
        for h in mesh.face_halves(f) {
            let p = mesh.position(mesh.h_vert[h as usize]);
            for a in 0..3 {
                min_p[a] = min_p[a].min(p[a]);
                max_p[a] = max_p[a].max(p[a]);
            }
        }
    }

    let resolved_align_axis = match options.align_axis {
        BoxUvAlignAxis::None | BoxUvAlignAxis::Y => BoxUvAlignAxis::Y,
        BoxUvAlignAxis::X => BoxUvAlignAxis::X,
        BoxUvAlignAxis::Z => BoxUvAlignAxis::Z,
        BoxUvAlignAxis::Longest => {
            let ex = max_p[0] - min_p[0];
            let ey = max_p[1] - min_p[1];
            let ez = max_p[2] - min_p[2];
            if ey >= ex && ey >= ez {
                BoxUvAlignAxis::Y
            } else if ex >= ez {
                BoxUvAlignAxis::X
            } else {
                BoxUvAlignAxis::Z
            }
        }
    };
    let table = match resolved_align_axis {
        BoxUvAlignAxis::X => &FACE_BASIS_X,
        BoxUvAlignAxis::Z => &FACE_BASIS_Z,
        _ => &FACE_BASIS_Y,
    };

    let mut degenerate_faces = 0usize;
    for &f in faces {
        let halves = mesh.face_halves(f);
        let pts: Vec<Vec3> = halves
            .iter()
            .map(|&h| mesh.position(mesh.h_vert[h as usize]))
            .collect();
        let n_raw = newell(&pts);
        let n_len = length(n_raw);
        let normal = if n_len > 1e-18 {
            [n_raw[0] / n_len, n_raw[1] / n_len, n_raw[2] / n_len]
        } else {
            degenerate_faces += 1;
            [0.0, 1.0, 0.0]
        };
        let (ua, us, va, vs) = table[dominant_face_index(normal)];
        let (anchor_u, anchor_v) = match options.origin {
            BoxUvOrigin::Origin => (0.0, 0.0),
            BoxUvOrigin::Point(pt) => (pt[ua], pt[va]),
            BoxUvOrigin::AabbMin => (
                if us > 0.0 { min_p[ua] } else { max_p[ua] },
                if vs > 0.0 { min_p[va] } else { max_p[va] },
            ),
        };
        for (i, &h) in halves.iter().enumerate() {
            let p = pts[i];
            let u = us * (p[ua] - anchor_u) * uv_per_m[0] + options.offset[0];
            let v = vs * (p[va] - anchor_v) * uv_per_m[1] + options.offset[1];
            mesh.set_corner(options.channel, h, &[u as f32, v as f32]);
        }
    }

    Ok(BoxUvReport {
        projected_faces: alive_faces,
        degenerate_faces,
        scale_meters_per_uv: meters_per_uv,
        resolved_align_axis,
    })
}

// ---- Explicit UV Unwrap / Auto-Chart Pipeline ---------------------------------------------

/// Explicit UV unwrap strategy so fast planar projection, strict conformal solving,
/// and automatic charting + unwrapping can never mask one another.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum UnwrapStrategy {
    /// Fast normal-deviation chart growth + planar projection + skyline packing.
    PlanarFast {
        max_normal_deviation_deg: f64,
        respect_sharp: bool,
        allow_rotate: bool,
    },
    /// Strict conformal/geodesic/rectify unwrap with zero silent fallback to `auto_uv` or `expmap`.
    /// When `require_slim_accept` is true alongside `refine_slim`, any rejected/unavailable SLIM
    /// refinement fails closed with a structured `KernelError`.
    Conformal {
        method: UnwrapMethod,
        pins: PinMode,
        seams: SeamSource,
        refine_slim: bool,
        require_slim_accept: bool,
        tolerance: f64,
        max_iterations: Option<usize>,
    },
    /// Automatic distortion-bounded charting + seam cutting (temporary, restored on exit)
    /// + conformal unwrap + optional SLIM refinement + optional packing.
    AutoChart {
        max_charts: usize,
        max_distortion: f64,
        max_normal_deviation_deg: f64,
        respect_sharp: bool,
        method: UnwrapMethod,
        refine_slim: bool,
        tolerance: f64,
        max_iterations: Option<usize>,
    },
}

/// Structured outcome of `unwrap_uv_pipeline`.
#[derive(Debug, Clone, PartialEq)]
pub struct UvPipelineReport {
    pub strategy: &'static str,
    pub islands: usize,
    pub packed: bool,
    pub slim_accepted: usize,
    pub slim_rejected: usize,
    pub slim_unavailable: usize,
    pub fallbacks: usize,
    pub texels_per_meter: f64,
    pub overlaps: usize,
    pub metrics_json: String,
    pub work_spent: f64,
}

fn default_pack_params(
    resolution: usize,
    padding: usize,
    method: PackMethod,
    rotate: bool,
    snap: bool,
    stack: PackStack,
) -> PackJobParams {
    PackJobParams {
        resolution,
        padding,
        rotate,
        normalize: true,
        method,
        rotate_step: 90,
        stack,
        mirror_tolerance: None,
        orient: PackOrient::Straight,
        snap,
        groups: None,
        fill: None,
        tiles: None,
        priority: None,
        density: None,
    }
}

fn parse_usize_metric(json: &str, key: &str) -> usize {
    let needle = format!("\"{key}\":");
    let Some(pos) = json.find(&needle) else {
        return 0;
    };
    let rest = &json[pos + needle.len()..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<usize>().unwrap_or(0)
}

/// Execute an explicit UV unwrap strategy directly on `mesh` without silently masking failures.
/// Always preserves the caller's original `e_flags` (authored seams, sharp edges, crease bits).
pub fn unwrap_uv_pipeline(
    mesh: &mut EditMesh,
    faces: &[i32],
    channel: CornerChannelKind,
    strategy: &UnwrapStrategy,
    pack_params: Option<&PackJobParams>,
    work: &mut WorkBudget,
) -> Result<UvPipelineReport, KernelError> {
    validate_uv_channel(channel)?;
    if faces.is_empty() {
        return Err(KernelError::selection_empty("faces", "no faces selected"));
    }
    let all_faces = faces.len() == mesh.face_count();
    match *strategy {
        UnwrapStrategy::PlanarFast {
            max_normal_deviation_deg,
            respect_sharp,
            allow_rotate,
        } => {
            let (resolution, padding_px) = match pack_params {
                Some(p) => (p.resolution as u32, p.padding as f64),
                None => {
                    let res = 1024usize;
                    let pad = padding_texels(UvPaddingSpec::Mips(default_protect_mip(res) as u8))?;
                    (res as u32, pad as f64)
                }
            };
            let islands = auto_uv(
                mesh,
                faces,
                max_normal_deviation_deg,
                respect_sharp,
                resolution,
                padding_px,
                allow_rotate,
                channel,
            )?;
            let overlaps = uv_overlap_pairs(mesh, faces, channel).len();
            Ok(UvPipelineReport {
                strategy: "planar-fast",
                islands,
                packed: true,
                slim_accepted: 0,
                slim_rejected: 0,
                slim_unavailable: 0,
                fallbacks: 0,
                texels_per_meter: 0.0,
                overlaps,
                metrics_json: format!(
                    "{{\"strategy\":\"planar-fast\",\"islands\":{islands},\"overlaps\":{overlaps}}}"
                ),
                work_spent: work.units,
            })
        }
        UnwrapStrategy::Conformal {
            method,
            pins,
            seams,
            refine_slim,
            require_slim_accept,
            tolerance,
            max_iterations,
        } => {
            let saved_flags = mesh.e_flags.clone();
            if seams == SeamSource::Sharp {
                for fl in &mut mesh.e_flags {
                    if (*fl & (EDGE_SEAM | EDGE_SHARP)) != 0 {
                        *fl |= EDGE_SEAM;
                    }
                }
            }
            let params = UnwrapJobParams {
                method,
                pins,
                tolerance,
                max_iterations,
                start_expmap: false,
                refine_slim,
            };
            let faces_opt = if all_faces { None } else { Some(faces) };
            let unwrap_res = run_unwrap_mesh_full(mesh, faces_opt, channel, &params, work);
            mesh.e_flags = saved_flags;
            let out = unwrap_res.map_err(bevel_err_to_kernel)?;
            let slim_accepted = parse_usize_metric(&out.metrics_json, "refined");
            let slim_rejected = parse_usize_metric(&out.metrics_json, "refineRejected");
            let slim_unavailable = parse_usize_metric(&out.metrics_json, "refineUnavailable");
            if refine_slim && require_slim_accept && (slim_rejected > 0 || slim_unavailable > 0) {
                return Err(KernelError::precondition(
                    "refine",
                    format!(
                        "SLIM refinement did not accept every island (accepted={slim_accepted}, rejected={slim_rejected}, unavailable={slim_unavailable})"
                    ),
                ));
            }
            let mut packed = false;
            let mut texels_per_meter = 0.0;
            let mut metrics_json = out.metrics_json;
            let mut work_spent = out.work_spent;
            if let Some(p) = pack_params {
                let pack_out = run_pack_mesh_full(mesh, faces_opt, channel, p, work)
                    .map_err(bevel_err_to_kernel)?;
                packed = true;
                texels_per_meter = pack_out.texels_per_meter;
                work_spent = pack_out.work_spent;
                metrics_json = pack_out.metrics_json;
            }
            let overlaps = uv_overlap_pairs(mesh, faces, channel).len();
            Ok(UvPipelineReport {
                strategy: "conformal",
                islands: out.islands.len(),
                packed,
                slim_accepted,
                slim_rejected,
                slim_unavailable,
                fallbacks: 0,
                texels_per_meter,
                overlaps,
                metrics_json,
                work_spent,
            })
        }
        UnwrapStrategy::AutoChart {
            max_charts,
            max_distortion,
            max_normal_deviation_deg,
            respect_sharp,
            method,
            refine_slim,
            tolerance,
            max_iterations,
        } => {
            if !all_faces {
                return Err(KernelError::precondition(
                    "faces",
                    "auto-chart strategy currently requires the full alive face set",
                ));
            }
            let saved_flags = mesh.e_flags.clone();
            let chart_params = ChartJobParams {
                max_charts,
                max_distortion,
                max_normal_deviation: max_normal_deviation_deg,
            };
            let pipeline_res = (|| -> Result<UvPipelineReport, BevelError> {
                if respect_sharp {
                    for fl in &mut mesh.e_flags {
                        if (*fl & (EDGE_SEAM | EDGE_SHARP)) != 0 {
                            *fl |= EDGE_SEAM;
                        }
                    }
                }
                let charted = run_chart_mesh_full(mesh, &chart_params, work)?;
                for (e, &cut) in charted.cuts.iter().enumerate() {
                    if cut != 0 && e < mesh.e_flags.len() {
                        mesh.e_flags[e] |= EDGE_SEAM;
                    }
                }
                let unwrap_params = UnwrapJobParams {
                    method,
                    pins: PinMode::Boundary,
                    tolerance,
                    max_iterations,
                    start_expmap: true,
                    refine_slim,
                };
                let unwrapped = run_unwrap_mesh_full(mesh, None, channel, &unwrap_params, work)?;
                let slim_accepted = parse_usize_metric(&unwrapped.metrics_json, "refined");
                let slim_rejected = parse_usize_metric(&unwrapped.metrics_json, "refineRejected");
                let slim_unavailable =
                    parse_usize_metric(&unwrapped.metrics_json, "refineUnavailable");
                let fallbacks = parse_usize_metric(&unwrapped.metrics_json, "fallbacks");
                let mut packed = false;
                let mut texels_per_meter = 0.0;
                let mut metrics_json = unwrapped.metrics_json;
                let mut work_spent = unwrapped.work_spent;
                if let Some(p) = pack_params {
                    let pack_out = run_pack_mesh_full(mesh, None, channel, p, work)?;
                    packed = true;
                    texels_per_meter = pack_out.texels_per_meter;
                    work_spent = pack_out.work_spent;
                    metrics_json = pack_out.metrics_json;
                }
                let overlaps = uv_overlap_pairs(mesh, faces, channel).len();
                Ok(UvPipelineReport {
                    strategy: "auto-chart",
                    islands: unwrapped.islands.len(),
                    packed,
                    slim_accepted,
                    slim_rejected,
                    slim_unavailable,
                    fallbacks,
                    texels_per_meter,
                    overlaps,
                    metrics_json,
                    work_spent,
                })
            })();
            mesh.e_flags = saved_flags;
            pipeline_res.map_err(bevel_err_to_kernel)
        }
    }
}

// ---- U07: Non-overlapping Lightmap UV1 ----------------------------------------------------

/// Options for `lightmap_uv_full`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LightmapOptionsFull {
    pub resolution: usize,
    /// Explicit padding, or `None` to derive `default_protect_mip(resolution)` (`2^(k+1)` texels).
    pub padding: Option<UvPaddingSpec>,
    pub method: PackMethod,
    pub allow_rotate: bool,
    pub snap: bool,
}

/// Outcome of `lightmap_uv_full`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LightmapReport {
    pub islands: usize,
    pub resolution: usize,
    pub padding_texels: usize,
    pub texels_per_meter: f64,
    pub overlaps: usize,
    pub work_spent: f64,
}

/// Generate non-overlapping lightmap UVs in `CornerChannelKind::Uv1` from existing `uv0` islands.
/// Never stacks congruent or mirrored islands and fails closed if any exact UV overlap remains.
pub fn lightmap_uv_full(
    mesh: &mut EditMesh,
    options: &LightmapOptionsFull,
    work: &mut WorkBudget,
) -> Result<LightmapReport, KernelError> {
    if options.resolution < 16 || options.resolution > 16384 {
        return Err(KernelError::invalid_value(
            "resolution",
            "resolution must be in [16, 16384]",
        ));
    }
    let padding_spec = options
        .padding
        .unwrap_or_else(|| UvPaddingSpec::Mips(default_protect_mip(options.resolution) as u8));
    let pad_px = padding_texels(padding_spec)?;
    if pad_px * 4 >= options.resolution {
        return Err(KernelError::invalid_value(
            "padding",
            "padding must be strictly less than resolution / 4",
        ));
    }
    let faces = mesh.faces();
    if faces.is_empty() {
        return Err(KernelError::selection_empty("faces", "no alive faces"));
    }
    let mut copies: Vec<(i32, [f32; 2])> = Vec::new();
    for &f in &faces {
        for h in mesh.face_halves(f) {
            let uv0 = mesh.corner(CornerChannelKind::Uv0, h).ok_or_else(|| {
                KernelError::precondition(
                    "uv0",
                    format!("face {f} is missing uv0 required to build lightmap uv1"),
                )
            })?;
            copies.push((h, [uv0[0], uv0[1]]));
        }
    }
    for (h, uv) in copies {
        mesh.set_corner(CornerChannelKind::Uv1, h, &uv);
    }
    let pack_params = default_pack_params(
        options.resolution,
        pad_px,
        options.method,
        options.allow_rotate,
        options.snap,
        PackStack::None,
    );
    let packed = run_pack_mesh_full(mesh, None, CornerChannelKind::Uv1, &pack_params, work)
        .map_err(bevel_err_to_kernel)?;
    let overlaps = uv_overlap_pairs(mesh, &faces, CornerChannelKind::Uv1).len();
    if overlaps > 0 {
        return Err(KernelError::precondition(
            "uv1",
            format!("lightmap uv1 retains {overlaps} overlapping face pair(s); add seams to flatten self-overlapping islands before lightmapping"),
        ));
    }
    Ok(LightmapReport {
        islands: packed.placements.len(),
        resolution: options.resolution,
        padding_texels: pad_px,
        texels_per_meter: packed.texels_per_meter,
        overlaps: 0,
        work_spent: packed.work_spent,
    })
}

// ---- U07: Patch-Domain UV Generation (`uv.fromPatch`) -------------------------------------

/// Patch UV coordinate scaling mode matching TS `uv.fromPatch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PatchUvMode {
    Intrinsic,
    ConformalScaled,
}

/// Summary returned by `uv_from_patch_mesh`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FromPatchReport {
    pub groups: usize,
    pub patched_faces: usize,
    pub skipped_groups: usize,
    pub period: f64,
    pub density_spread: f64,
}

struct PatchDomainGroup {
    faces: Vec<i32>,
    area: f64,
    lu: f64,
    lv: f64,
    min_uv: [f64; 2],
    max_uv: [f64; 2],
}

fn domain_st(mesh: &EditMesh, h: i32) -> Option<[f64; 2]> {
    let val = mesh.corner(CornerChannelKind::Domain, h)?;
    let off = if val.len() == 3 { 1 } else { 0 };
    if val.len() < off + 2 {
        return None;
    }
    Some([val[off] as f64, val[off + 1] as f64])
}

fn same_domain_corner(mesh: &EditMesh, ha: i32, hb: i32) -> bool {
    let (Some(a), Some(b)) = (
        mesh.corner(CornerChannelKind::Domain, ha),
        mesh.corner(CornerChannelKind::Domain, hb),
    ) else {
        return false;
    };
    if a.len() != b.len() {
        return false;
    }
    a.iter()
        .zip(b.iter())
        .all(|(&x, &y)| ((x as f64) - (y as f64)).abs() <= PATCH_DOMAIN_MATCH_EPS)
}

fn build_patch_domain_groups(mesh: &EditMesh, faces: &[i32]) -> Vec<Vec<i32>> {
    let face_set: HashSet<i32> = faces.iter().copied().collect();
    let mut visited: HashSet<i32> = HashSet::with_capacity(faces.len());
    let mut groups = Vec::new();
    for &seed in faces {
        if !visited.insert(seed) {
            continue;
        }
        let mut comp = vec![seed];
        let mut queue = VecDeque::new();
        queue.push_back(seed);
        while let Some(f) = queue.pop_front() {
            for h in mesh.face_halves(f) {
                let t = h ^ 1;
                let other = mesh.h_face[t as usize];
                if other == NONE || visited.contains(&other) || !face_set.contains(&other) {
                    continue;
                }
                let nh = mesh.h_next[h as usize];
                let nt = mesh.h_next[t as usize];
                if nh != NONE
                    && nt != NONE
                    && same_domain_corner(mesh, h, nt)
                    && same_domain_corner(mesh, nh, t)
                {
                    visited.insert(other);
                    comp.push(other);
                    queue.push_back(other);
                }
            }
        }
        groups.push(comp);
    }
    groups
}

fn measure_patch_group(mesh: &EditMesh, faces: Vec<i32>) -> PatchDomainGroup {
    let mut area = 0.0;
    let mut su = 0.0;
    let mut sv = 0.0;
    let mut min_uv = [f64::INFINITY; 2];
    let mut max_uv = [f64::NEG_INFINITY; 2];
    for &f in &faces {
        let halves = mesh.face_halves(f);
        if halves.len() < 3 {
            continue;
        }
        let p0 = mesh.position(mesh.h_vert[halves[0] as usize]);
        let Some(st0) = domain_st(mesh, halves[0]) else {
            continue;
        };
        for &h in &halves {
            if let Some(st) = domain_st(mesh, h) {
                min_uv[0] = min_uv[0].min(st[0]);
                min_uv[1] = min_uv[1].min(st[1]);
                max_uv[0] = max_uv[0].max(st[0]);
                max_uv[1] = max_uv[1].max(st[1]);
            }
        }
        for k in 1..(halves.len() - 1) {
            let pk = mesh.position(mesh.h_vert[halves[k] as usize]);
            let pk1 = mesh.position(mesh.h_vert[halves[k + 1] as usize]);
            let (Some(stk), Some(stk1)) =
                (domain_st(mesh, halves[k]), domain_st(mesh, halves[k + 1]))
            else {
                continue;
            };
            let e1 = sub(pk, p0);
            let e2 = sub(pk1, p0);
            let a = length(cross(e1, e2)) * 0.5;
            let ds1 = stk[0] - st0[0];
            let dt1 = stk[1] - st0[1];
            let ds2 = stk1[0] - st0[0];
            let dt2 = stk1[1] - st0[1];
            let det = ds1 * dt2 - dt1 * ds2;
            if det.abs() < PATCH_DEGENERATE_DET || a == 0.0 {
                continue;
            }
            let ps = [
                (e1[0] * dt2 - e2[0] * dt1) / det,
                (e1[1] * dt2 - e2[1] * dt1) / det,
                (e1[2] * dt2 - e2[2] * dt1) / det,
            ];
            let pt = [
                (e2[0] * ds1 - e1[0] * ds2) / det,
                (e2[1] * ds1 - e1[1] * ds2) / det,
                (e2[2] * ds1 - e1[2] * ds2) / det,
            ];
            area += a;
            su += a * dot(ps, ps);
            sv += a * dot(pt, pt);
        }
    }
    let (lu, lv) = if area > 0.0 {
        ((su / area).sqrt(), (sv / area).sqrt())
    } else {
        (0.0, 0.0)
    };
    PatchDomainGroup {
        faces,
        area,
        lu,
        lv,
        min_uv,
        max_uv,
    }
}

/// Generate UV coordinates directly on `mesh` from `CornerChannelKind::Domain`.
pub fn uv_from_patch_mesh(
    mesh: &mut EditMesh,
    faces: &[i32],
    channel: CornerChannelKind,
    mode: PatchUvMode,
    zone: [i32; 2],
    period_opt: Option<f64>,
) -> Result<FromPatchReport, KernelError> {
    if channel != CornerChannelKind::Uv0 && channel != CornerChannelKind::Uv1 {
        return Err(KernelError::invalid_value(
            "channel",
            "uv.fromPatch writes uv0 or uv1",
        ));
    }
    if zone[0].abs() > MAX_PATCH_CELL || zone[1].abs() > MAX_PATCH_CELL {
        return Err(KernelError::invalid_value(
            "zone",
            format!("zone cell coordinates must stay within +-{MAX_PATCH_CELL}"),
        ));
    }
    if let Some(p) = period_opt {
        if mode == PatchUvMode::Intrinsic {
            return Err(KernelError::invalid_value(
                "period",
                "period applies to conformalScaled mode only",
            ));
        }
        if !p.is_finite() || p <= 0.0 {
            return Err(KernelError::invalid_value(
                "period",
                "period must be a finite positive number of meters",
            ));
        }
    }
    if faces.is_empty() {
        return Ok(FromPatchReport {
            groups: 0,
            patched_faces: 0,
            skipped_groups: 0,
            period: 1.0,
            density_spread: 1.0,
        });
    }
    for &f in faces {
        if !mesh.is_face_alive(f) {
            return Err(KernelError::invalid_value(
                "faces",
                format!("face {f} is out of range or dead"),
            ));
        }
        for h in mesh.face_halves(f) {
            if domain_st(mesh, h).is_none() {
                return Err(KernelError::precondition(
                    "domain",
                    format!("face {f} is missing patch domain coordinates"),
                ));
            }
        }
    }
    let raw_groups = build_patch_domain_groups(mesh, faces);
    let groups: Vec<PatchDomainGroup> = raw_groups
        .into_iter()
        .map(|list| measure_patch_group(mesh, list))
        .collect();
    let total_groups = groups.len();
    let live: Vec<PatchDomainGroup> = groups
        .into_iter()
        .filter(|g| g.lu > 0.0 && g.lv > 0.0)
        .collect();
    let skipped_groups = total_groups - live.len();
    let period = match mode {
        PatchUvMode::Intrinsic => 1.0,
        PatchUvMode::ConformalScaled => period_opt.unwrap_or_else(|| {
            if live.is_empty() {
                1.0
            } else {
                live.iter()
                    .map(|g| {
                        ((g.max_uv[0] - g.min_uv[0]) * g.lu)
                            .max((g.max_uv[1] - g.min_uv[1]) * g.lv)
                    })
                    .fold(0.0f64, f64::max)
            }
        }),
    };

    let mut writes: Vec<(i32, [f32; 2])> = Vec::new();
    for g in &live {
        for &f in &g.faces {
            for h in mesh.face_halves(f) {
                let st = domain_st(mesh, h).unwrap();
                let u = match mode {
                    PatchUvMode::Intrinsic => st[0],
                    PatchUvMode::ConformalScaled => ((st[0] - g.min_uv[0]) * g.lu) / period,
                };
                let v = match mode {
                    PatchUvMode::Intrinsic => st[1],
                    PatchUvMode::ConformalScaled => ((st[1] - g.min_uv[1]) * g.lv) / period,
                };
                let fu = (zone[0] as f64 + u) as f32;
                let fv = (zone[1] as f64 + v) as f32;
                if !fu.is_finite() || !fv.is_finite() {
                    return Err(KernelError::invalid_value(
                        "period",
                        "uv.fromPatch would write non-finite UV coordinates",
                    ));
                }
                writes.push((h, [fu, fv]));
            }
        }
    }
    for (h, uv) in writes {
        mesh.set_corner(channel, h, &uv);
    }

    let mut min_d = f64::INFINITY;
    let mut max_d = 0.0f64;
    let mut patched_faces = 0usize;
    for g in &live {
        patched_faces += g.faces.len();
        let mut uv_area = 0.0;
        for &f in &g.faces {
            let halves = mesh.face_halves(f);
            let a = mesh.corner(channel, halves[0]).unwrap();
            for k in 1..(halves.len().saturating_sub(1)) {
                let b = mesh.corner(channel, halves[k]).unwrap();
                let c = mesh.corner(channel, halves[k + 1]).unwrap();
                uv_area += 0.5
                    * (((b[0] - a[0]) as f64) * ((c[1] - a[1]) as f64)
                        - ((c[0] - a[0]) as f64) * ((b[1] - a[1]) as f64))
                        .abs();
            }
        }
        if g.area > 0.0 {
            let d = (uv_area / g.area).sqrt();
            min_d = min_d.min(d);
            max_d = max_d.max(d);
        }
    }
    let density_spread = if min_d.is_finite() && min_d > 0.0 {
        max_d / min_d
    } else {
        1.0
    };

    Ok(FromPatchReport {
        groups: live.len(),
        patched_faces,
        skipped_groups,
        period,
        density_spread,
    })
}
