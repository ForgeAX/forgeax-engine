//! Sparse linear solvers, 2-RoSy line fields, and discrete differential operators.

pub mod line_field;
pub mod sparse;
pub mod sparse_full;

pub use sparse::{build_cotangent_laplacian, solve_pcg, solve_pcg_warm, CsrMatrix, TripletList};
