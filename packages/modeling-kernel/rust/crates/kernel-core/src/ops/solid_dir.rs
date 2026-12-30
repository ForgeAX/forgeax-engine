//! Compact 9-direction semantic bitmask shorthand (`DIR_*`) compiled directly into `SelectorNode`.
//!
//! Coordinate convention matches the Engine standard: Y-up, `+Z` is front.
//! There is no separate direction interpreter: `resolve_dir_faces` and `resolve_dir_edges`
//! compile `dir_mask` to the unified declarative selector AST and evaluate through `crate::selector`.
//! Empty matches always return `KernelErrorCode::SelectionEmpty` (never silent "all").

use crate::error::KernelError;
use crate::mesh::EditMesh;
use crate::selector::{resolve_selector, Cardinality, Domain, Inclusion, SelectorNode};

pub const DIR_TOP: u16 = 1 << 0; // +Y
pub const DIR_BOTTOM: u16 = 1 << 1; // -Y
pub const DIR_LEFT: u16 = 1 << 2; // -X
pub const DIR_RIGHT: u16 = 1 << 3; // +X
pub const DIR_FRONT: u16 = 1 << 4; // +Z
pub const DIR_BACK: u16 = 1 << 5; // -Z
pub const DIR_SIDES: u16 = 1 << 6; // |n.y| <= sin(angle_deg)
pub const DIR_VERTICAL: u16 = 1 << 7; // edges: |dir.y| >= cos(angle_deg); faces: |n.y| >= cos(angle_deg)
pub const DIR_ALL: u16 = 1 << 8; // all alive faces/edges
pub const DIR_SHARP_ONLY: u16 = 1 << 9; // edges: dihedral >= dihedral_deg OR EDGE_SHARP OR boundary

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

fn validate_mask_and_angle(dir_mask: u16, angle_deg: f64) -> Result<(), KernelError> {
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
    Ok(())
}

fn or_chain(domain: Domain, nodes: Vec<SelectorNode>) -> SelectorNode {
    let mut iter = nodes.into_iter();
    let first = iter.next().expect("non-empty selector node list");
    iter.fold(first, |a, b| SelectorNode::Or {
        domain,
        a: Box::new(a),
        b: Box::new(b),
    })
}

fn collect_face_nodes(mask: u16, angle_deg: f64) -> Vec<SelectorNode> {
    let mut nodes = Vec::new();
    // Signed axis IDs in geom::signed_axis_vector: 0=+X, 1=-X, 2=+Y, 3=-Y, 4=+Z, 5=-Z.
    for (bit, axis) in [
        (DIR_TOP, 2u8),
        (DIR_BOTTOM, 3u8),
        (DIR_LEFT, 1u8),
        (DIR_RIGHT, 0u8),
        (DIR_FRONT, 4u8),
        (DIR_BACK, 5u8),
    ] {
        if (mask & bit) != 0 {
            nodes.push(SelectorNode::Facing {
                axis,
                degrees: angle_deg,
            });
        }
    }
    if (mask & DIR_SIDES) != 0 {
        nodes.push(SelectorNode::NormalBand {
            axis: 1,
            degrees: angle_deg,
        });
    }
    if (mask & DIR_VERTICAL) != 0 {
        nodes.push(SelectorNode::NormalAxis {
            axis: 1,
            degrees: angle_deg,
        });
    }
    nodes
}

/// Compile a `DIR_*` face bitmask shorthand into a unified `SelectorNode` AST.
pub fn compile_dir_faces_selector(
    dir_mask: u16,
    angle_deg: f64,
) -> Result<SelectorNode, KernelError> {
    validate_mask_and_angle(dir_mask, angle_deg)?;
    if (dir_mask & DIR_ALL) != 0 {
        return Ok(SelectorNode::All(Domain::Face));
    }
    Ok(or_chain(Domain::Face, collect_face_nodes(dir_mask, angle_deg)))
}

/// Compile a `DIR_*` edge bitmask shorthand into a unified `SelectorNode` AST.
///
/// - For directional face bits (`DIR_TOP`..`DIR_SIDES`), an edge matches when **at least one**
///   incident face matches (`ToEdges { include: Touching, src }`).
/// - For `DIR_VERTICAL`, an edge matches when its unit direction satisfies `|dir.y| >= cos(angle_deg)`.
/// - When `DIR_SHARP_ONLY` is set, the selector is intersected with `SharpOrDihedral { degrees: dihedral_deg }`.
pub fn compile_dir_edges_selector(
    dir_mask: u16,
    angle_deg: f64,
    dihedral_deg: f64,
) -> Result<SelectorNode, KernelError> {
    validate_mask_and_angle(dir_mask, angle_deg)?;
    let sharp_only = (dir_mask & DIR_SHARP_ONLY) != 0;
    if sharp_only && (!dihedral_deg.is_finite() || !(0.0..=180.0).contains(&dihedral_deg)) {
        return Err(KernelError::invalid_value(
            "dihedralDeg",
            "must be finite and within [0, 180]",
        ));
    }
    let base = if (dir_mask & DIR_ALL) != 0 {
        SelectorNode::All(Domain::Edge)
    } else {
        let mut edge_nodes = Vec::new();
        let face_bits = dir_mask & (DIR_FACE_BITS & !DIR_VERTICAL);
        if face_bits != 0 {
            let face_sel = or_chain(Domain::Face, collect_face_nodes(face_bits, angle_deg));
            edge_nodes.push(SelectorNode::ToEdges {
                include: Inclusion::Touching,
                src: Box::new(face_sel),
            });
        }
        if (dir_mask & DIR_VERTICAL) != 0 {
            edge_nodes.push(SelectorNode::Parallel {
                axis: 1,
                degrees: angle_deg,
            });
        }
        or_chain(Domain::Edge, edge_nodes)
    };
    if sharp_only {
        Ok(SelectorNode::And {
            domain: Domain::Edge,
            a: Box::new(base),
            b: Box::new(SelectorNode::SharpOrDihedral {
                degrees: dihedral_deg,
            }),
        })
    } else {
        Ok(base)
    }
}

/// Select all alive faces matching `dir_mask` within `angle_deg` via the unified selector VM.
pub fn resolve_dir_faces(
    mesh: &EditMesh,
    dir_mask: u16,
    angle_deg: f64,
) -> Result<Vec<i32>, KernelError> {
    let node = compile_dir_faces_selector(dir_mask, angle_deg)?;
    resolve_selector(mesh, &node, Cardinality::NonEmpty)
}

/// Select alive edges matching `dir_mask` via the unified selector VM.
pub fn resolve_dir_edges(
    mesh: &EditMesh,
    dir_mask: u16,
    angle_deg: f64,
    dihedral_deg: f64,
) -> Result<Vec<i32>, KernelError> {
    let node = compile_dir_edges_selector(dir_mask, angle_deg, dihedral_deg)?;
    resolve_selector(mesh, &node, Cardinality::NonEmpty)
}
