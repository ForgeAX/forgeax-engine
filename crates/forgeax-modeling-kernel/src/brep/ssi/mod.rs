//! Surface-surface intersection (SSI) solver for analytic & NURBS faces,
//! matching `@forgeax/engine-modeling`'s `src/brep/ssi/*`.

pub mod hull;
pub mod implicit;
pub mod intersect_faces;
pub mod linalg;
pub mod march_fit;
pub mod nurbs_nurbs;
pub mod side;
pub mod types;

pub use intersect_faces::{intersect_faces, trace_all};
pub use march_fit::SSI_BOUND_SAFETY;
pub use types::{
    ParamBox, SsiBranch, SsiEnd, SsiFace, SsiIssue, SsiOptions, SsiReason, SsiResult, SsiStats,
    SsiStatus,
};
