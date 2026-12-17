//! Solid clearance, touching, interference, and containment classification,
//! matching `@forgeax/engine-modeling`'s `src/brep/query/clearance.ts`.

use crate::brep::query::distance::{
    closed_shells, shape_distance_with_pieces, shape_pieces, signed_distance_with_pieces, Contact,
};
use crate::brep::query::pair_search::SearchOptions;
use crate::brep::query::pieces::{Foot, Piece};
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape};
use crate::brep::vec::P3;
use crate::ops::bevel_full::BevelError;

/// `Clear`: the solids are apart by `gap > touch`.
/// `Touching`: the surfaces meet within the shapes' tolerance and no sampled boundary point of either lies inside the other.
/// `Interfering`: a sampled boundary point of one lies strictly inside the other, `depth` deep.
/// `Contained`: one solid lies wholly inside the other with `gap` between the surfaces.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClearanceKind {
    Clear,
    Touching,
    Interfering,
    Contained,
}

impl ClearanceKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Clear => "clear",
            Self::Touching => "touching",
            Self::Interfering => "interfering",
            Self::Contained => "contained",
        }
    }
}

/// Which solid's sampled boundary attained the deepest interference.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClearanceOwner {
    A,
    B,
}

impl ClearanceOwner {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::A => "a",
            Self::B => "b",
        }
    }
}

/// The sampled boundary point that attains `depth`, with the shape whose surface it lies on.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DeepestSample {
    pub point: P3,
    pub of: ClearanceOwner,
}

/// Minimum distance / interference classification between two closed solids.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Clearance {
    pub kind: ClearanceKind,
    /// Minimum surface-to-surface distance (witness points `point_a`, `point_b`); `0.0` when surfaces meet.
    pub gap: f64,
    /// `gap` lies in `[gap - error_bound, gap]`.
    pub error_bound: f64,
    pub point_a: P3,
    pub point_b: P3,
    pub foot_a: Foot,
    pub foot_b: Foot,
    /// Lower bound of how far the sampled boundary reaches into the other solid (`0.0` unless `Interfering`);
    /// a certificate that the overlap is at least this deep, not the minimum translation distance.
    pub depth: f64,
    pub deepest: Option<DeepestSample>,
    pub samples: usize,
}

/// Options for [`clearance_between`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ClearanceOptions {
    pub search: SearchOptions,
    /// Piece-split levels used to sample each boundary (default `3`).
    pub sample_depth: Option<usize>,
}

fn unresolved<T>(reason: &str, expected: &str) -> Result<T, BevelError> {
    brep_fail(
        BrepDetailCode::TolExceeded,
        expected,
        Some(&format!("\"reason\":\"{reason}\"")),
    )
}

/// Points on the surface of a shape: the valid centres of every piece after `depth` splits.
fn boundary_samples(roots: &[Piece], depth: usize) -> Vec<P3> {
    let mut out = Vec::new();
    let mut level: Vec<Piece> = roots.to_vec();
    for d in 0.. {
        for piece in &level {
            if piece.valid {
                out.push(piece.point);
            }
        }
        if d == depth {
            break;
        }
        let mut next = Vec::new();
        for piece in &level {
            if let Some(kids) = piece.split() {
                next.extend(kids);
            }
        }
        if next.is_empty() {
            break;
        }
        level = next;
    }
    out
}

struct Reach {
    depth: f64,
    point: Option<P3>,
    samples: usize,
    failed: usize,
}

/// The deepest sampled point of `of_roots` that lies strictly inside `into` (a certified depth), if any.
fn reach_into(
    of_roots: &[Piece],
    into: &BrepShape,
    into_pieces: &[Piece],
    margin: f64,
    depth: usize,
) -> Reach {
    let pts = boundary_samples(of_roots, depth);
    let mut best = 0.0_f64;
    let mut at: Option<P3> = None;
    let mut failed = 0usize;
    for &p in &pts {
        match signed_distance_with_pieces(into, into_pieces, p, SearchOptions::default()) {
            Ok(s) => {
                let certified = -s.value - s.error_bound;
                if certified > margin && certified > best {
                    best = certified;
                    at = Some(p);
                }
            }
            Err(_) => {
                failed += 1;
            }
        }
    }
    Reach {
        depth: best,
        point: at,
        samples: pts.len(),
        failed,
    }
}

/// Minimum distance between two closed solids with witness points, and whether they are clear,
/// touching, interfering, or nested. The distance comes from the pair search; touching versus
/// interfering is decided with signed distance at sampled boundary points. Fails closed
/// (`model-partial`, reason `clearance-unresolved`) when the answer is "touching" but some sample
/// could not be signed, or a solid is open.
pub fn clearance_between(
    a: &BrepShape,
    b: &BrepShape,
    options: ClearanceOptions,
) -> Result<Clearance, BevelError> {
    if !closed_shells(a) || !closed_shells(b) {
        return unresolved("clearance-open-shape", "two closed solids");
    }
    let pa = shape_pieces(a)?;
    let pb = shape_pieces(b)?;
    let v = shape_distance_with_pieces(a, &pa, b, &pb, options.search)?;
    let gap = match v.contact {
        Contact::Separate => v.distance,
        Contact::Contact { gap } => gap,
        Contact::Containment { clearance, .. } => clearance,
    };
    match v.contact {
        Contact::Separate => {
            return Ok(Clearance {
                kind: ClearanceKind::Clear,
                gap,
                error_bound: v.error_bound,
                point_a: v.point_a,
                point_b: v.point_b,
                foot_a: v.foot_a,
                foot_b: v.foot_b,
                depth: 0.0,
                deepest: None,
                samples: 0,
            });
        }
        Contact::Containment { .. } => {
            return Ok(Clearance {
                kind: ClearanceKind::Contained,
                gap,
                error_bound: v.error_bound,
                point_a: v.point_a,
                point_b: v.point_b,
                foot_a: v.foot_a,
                foot_b: v.foot_b,
                depth: 0.0,
                deepest: None,
                samples: 0,
            });
        }
        Contact::Contact { .. } => {}
    }

    let level = options.sample_depth.unwrap_or(3);
    let margin = a.tol + b.tol;
    let ab = reach_into(&pa, b, &pb, margin, level);
    let ba = reach_into(&pb, a, &pa, margin, level);
    let samples = ab.samples + ba.samples;
    let (deeper, best) = if ab.depth >= ba.depth {
        (ClearanceOwner::A, &ab)
    } else {
        (ClearanceOwner::B, &ba)
    };
    if let Some(pt) = best.point {
        return Ok(Clearance {
            kind: ClearanceKind::Interfering,
            gap: 0.0,
            error_bound: v.error_bound,
            point_a: v.point_a,
            point_b: v.point_b,
            foot_a: v.foot_a,
            foot_b: v.foot_b,
            depth: best.depth,
            deepest: Some(DeepestSample {
                point: pt,
                of: deeper,
            }),
            samples,
        });
    }
    if ab.failed + ba.failed > 0 {
        return unresolved("clearance-unresolved", "every boundary sample signed");
    }
    Ok(Clearance {
        kind: ClearanceKind::Touching,
        gap,
        error_bound: v.error_bound,
        point_a: v.point_a,
        point_b: v.point_b,
        foot_a: v.foot_a,
        foot_b: v.foot_b,
        depth: 0.0,
        deepest: None,
        samples,
    })
}
