//! Compact 9-direction semantic bitmask selector (`DIR_*`) for solid editing ops.
//!
//! Coordinate convention matches the Engine standard: Y-up, `+Z` is front.
//! Empty matches always return `KernelErrorCode::SelectionEmpty` (never silent "all").

use crate::error::KernelError;
use crate::mesh::geom::{dot, face_normal, length, normalize, sub};
use crate::mesh::{EditMesh, EDGE_SHARP, NONE};

pub const DIR_TOP: u16 = 1 << 0; // +Y
pub const DIR_BOTTOM: u16 = 1 << 1; // -Y
pub const DIR_LEFT: u16 = 1 << 2; // -X
pub const DIR_RIGHT: u16 = 1 << 3; // +X
pub const DIR_FRONT: u16 = 1 << 4; // +Z
pub const DIR_BACK: u16 = 1 << 5; // -Z
pub const DIR_SIDES: u16 = 1 << 6; // |n.y| <= sin(angle_deg)
pub const DIR_VERTICAL: u16 = 1 << 7; // edges: |dir.y| >= cos(angle_deg); faces: |n.y| >= cos(angle_deg)
pub const DIR_ALL: u16 = 1 << 8; // all alive faces/edges
pub const DIR_SHARP_ONLY: u16 = 1 << 9; // edges: dihedral >= dihedral_deg OR EDGE_SHARP

const DIR_KNOWN_MASK: u16 = DIR_TOP
    | DIR_BOTTOM
    | DIR_LEFT
    | DIR_RIGHT
    | DIR_FRONT
    | DIR_BACK
    | DIR_SIDES
    | DIR_VERTICAL
    | DIR_ALL
    | DIR_SHARP_ONLY;

const DIR_FACE_BITS: u16 =
    DIR_TOP | DIR_BOTTOM | DIR_LEFT | DIR_RIGHT | DIR_FRONT | DIR_BACK | DIR_SIDES | DIR_VERTICAL;

fn validate_mask_and_angle(dir_mask: u16, angle_deg: f64) -> Result<(f64, f64), KernelError> {
    if (dir_mask & !DIR_KNOWN_MASK) != 0 {
        return Err(KernelError::invalid_value(
            "dirMask",
            "unknown direction bit(s)",
        ));
    }
    if (dir_mask & (DIR_FACE_BITS | DIR_ALL)) == 0 {
        return Err(KernelError::invalid_value(
            "dirMask",
            "at least one direction bit must be set",
        ));
    }
    if !angle_deg.is_finite() || angle_deg <= 0.0 || angle_deg > 180.0 {
        return Err(KernelError::invalid_value(
            "angleDeg",
            "must be finite and within (0, 180]",
        ));
    }
    let rad = angle_deg.to_radians();
    Ok((rad.cos(), rad.sin()))
}

#[inline]
fn normal_matches(n: [f64; 3], mask: u16, cos_tol: f64, sin_tol: f64) -> bool {
    if (mask & DIR_ALL) != 0 {
        return true;
    }
    if (mask & DIR_TOP) != 0 && n[1] >= cos_tol {
        return true;
    }
    if (mask & DIR_BOTTOM) != 0 && n[1] <= -cos_tol {
        return true;
    }
    if (mask & DIR_LEFT) != 0 && n[0] <= -cos_tol {
        return true;
    }
    if (mask & DIR_RIGHT) != 0 && n[0] >= cos_tol {
        return true;
    }
    if (mask & DIR_FRONT) != 0 && n[2] >= cos_tol {
        return true;
    }
    if (mask & DIR_BACK) != 0 && n[2] <= -cos_tol {
        return true;
    }
    if (mask & DIR_SIDES) != 0 && n[1].abs() <= sin_tol {
        return true;
    }
    if (mask & DIR_VERTICAL) != 0 && n[1].abs() >= cos_tol {
        return true;
    }
    false
}

/// Select all alive faces matching `dir_mask` within `angle_deg`.
pub fn resolve_dir_faces(
    mesh: &EditMesh,
    dir_mask: u16,
    angle_deg: f64,
) -> Result<Vec<i32>, KernelError> {
    let (cos_tol, sin_tol) = validate_mask_and_angle(dir_mask, angle_deg)?;
    let faces = mesh.faces();
    if (dir_mask & DIR_ALL) != 0 {
        if faces.is_empty() {
            return Err(KernelError::selection_empty("faces", "mesh has no faces"));
        }
        return Ok(faces);
    }
    let mut out = Vec::new();
    for f in faces {
        let n = face_normal(mesh, f);
        if dot(n, n) < 0.5 {
            continue;
        }
        if normal_matches(n, dir_mask, cos_tol, sin_tol) {
            out.push(f);
        }
    }
    if out.is_empty() {
        return Err(KernelError::selection_empty(
            "dirMask",
            "no faces match semantic direction mask",
        ));
    }
    Ok(out)
}

/// Select alive edges matching `dir_mask`.
///
/// - For directional face bits (`DIR_TOP`..`DIR_SIDES`), an edge matches when **at least one**
///   incident face matches (so `DIR_TOP` selects a box's top rim edges).
/// - For `DIR_VERTICAL`, an edge matches when its unit direction satisfies `|dir.y| >= cos(angle_deg)`.
/// - When `DIR_SHARP_ONLY` is set, edges must also be flagged `EDGE_SHARP` or have dihedral angle
///   `>= dihedral_deg` (boundary edges pass as sharp).
pub fn resolve_dir_edges(
    mesh: &EditMesh,
    dir_mask: u16,
    angle_deg: f64,
    dihedral_deg: f64,
) -> Result<Vec<i32>, KernelError> {
    let (cos_tol, sin_tol) = validate_mask_and_angle(dir_mask, angle_deg)?;
    let sharp_only = (dir_mask & DIR_SHARP_ONLY) != 0;
    if sharp_only && (!dihedral_deg.is_finite() || !(0.0..=180.0).contains(&dihedral_deg)) {
        return Err(KernelError::invalid_value(
            "dihedralDeg",
            "must be finite and within [0, 180]",
        ));
    }
    let cos_dihedral = dihedral_deg.to_radians().cos();
    let face_bits = dir_mask & (DIR_FACE_BITS & !DIR_VERTICAL);
    let want_all = (dir_mask & DIR_ALL) != 0;
    let want_vert = (dir_mask & DIR_VERTICAL) != 0;

    let mut out = Vec::new();
    for e in mesh.edges() {
        let h0 = (e * 2) as usize;
        let h1 = h0 + 1;
        let f0 = mesh.h_face[h0];
        let f1 = mesh.h_face[h1];
        if f0 == NONE && f1 == NONE {
            continue;
        }
        let n0 = if f0 != NONE {
            Some(face_normal(mesh, f0))
        } else {
            None
        };
        let n1 = if f1 != NONE {
            Some(face_normal(mesh, f1))
        } else {
            None
        };

        if sharp_only && (mesh.e_flags[e as usize] & EDGE_SHARP) == 0 {
            match (n0, n1) {
                (Some(a), Some(b)) => {
                    if dot(a, a) > 0.5 && dot(b, b) > 0.5 && dot(a, b) > cos_dihedral {
                        continue;
                    }
                }
                _ => {
                    // Boundary edges remain eligible under sharp filter.
                }
            }
        }

        let matched = if want_all {
            true
        } else {
            let face_match = face_bits != 0
                && (n0.is_some_and(|n| dot(n, n) > 0.5 && normal_matches(n, face_bits, cos_tol, sin_tol))
                    || n1.is_some_and(|n| dot(n, n) > 0.5 && normal_matches(n, face_bits, cos_tol, sin_tol)));
            let vert_match = if want_vert {
                let pa = mesh.position(mesh.h_vert[h0]);
                let pb = mesh.position(mesh.h_vert[h1]);
                let d = sub(pb, pa);
                let l = length(d);
                l > 0.0 && (normalize(d)[1]).abs() >= cos_tol
            } else {
                false
            };
            face_match || vert_match
        };

        if matched {
            out.push(e);
        }
    }
    if out.is_empty() {
        return Err(KernelError::selection_empty(
            "dirMask",
            "no edges match semantic direction mask",
        ));
    }
    Ok(out)
}
