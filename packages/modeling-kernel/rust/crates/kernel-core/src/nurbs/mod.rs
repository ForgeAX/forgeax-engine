//! Shared geometric NURBS curves, surfaces, knot/degree algebra, fitting, fairing,
//! patch matching, offsetting, and rail/birail sweeping (Piegl & Tiller).

pub mod algebra;
pub mod basis;
pub mod construct;
pub mod eval;
pub mod fit;
pub mod match_patch;
pub mod offset;
pub mod sweep;
pub mod types;
