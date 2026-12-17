//! Operation counters for the exact B-Rep stage: how many times each costly primitive ran,
//! independent of the host clock and heap. A count is a pure function of the inputs, so a
//! regression bound on it is stable on a loaded machine. Nothing is counted outside `count_ops`.

use std::cell::{Cell, RefCell};

/// Exact 10 operation counters matching `@forgeax/engine-modeling`'s `src/brep/ops.ts`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct OpCounts {
    /// Segment pairs of a planar region the ring precondition examined
    /// (one per inner iteration, so an early exit counts only what ran).
    pub segment_pairs: u64,
    /// Segment-segment gap computations (the intersection call) that survived the box test.
    pub segment_gaps: u64,
    pub surface_evals: u64,
    pub curve_evals: u64,
    /// Integrand evaluations of the composite Gauss-Legendre rule.
    pub quadrature_evals: u64,
    /// Planar faces that need the general triangulator
    /// (a convex outline without holes takes a fan).
    pub triangulations: u64,
    /// Outline and hole points handed to those triangulations.
    pub triangulation_points: u64,
    /// `ShapeAssembler::vertex` calls.
    pub vertex_calls: u64,
    /// Welded-vertex candidates a vertex call compared
    /// (the spatial-hash bucket entries it visited).
    pub vertex_probes: u64,
    /// Numbers visited by the finite-value scan of structural validation.
    pub finite_checks: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpKind {
    SegmentPairs,
    SegmentGaps,
    SurfaceEvals,
    CurveEvals,
    QuadratureEvals,
    Triangulations,
    TriangulationPoints,
    VertexCalls,
    VertexProbes,
    FiniteChecks,
}

pub const OP_KINDS: [OpKind; 10] = [
    OpKind::SegmentPairs,
    OpKind::SegmentGaps,
    OpKind::SurfaceEvals,
    OpKind::CurveEvals,
    OpKind::QuadratureEvals,
    OpKind::Triangulations,
    OpKind::TriangulationPoints,
    OpKind::VertexCalls,
    OpKind::VertexProbes,
    OpKind::FiniteChecks,
];

impl OpKind {
    /// Exact camelCase key matching `src/brep/ops.ts`.
    pub const fn as_str(self) -> &'static str {
        match self {
            OpKind::SegmentPairs => "segmentPairs",
            OpKind::SegmentGaps => "segmentGaps",
            OpKind::SurfaceEvals => "surfaceEvals",
            OpKind::CurveEvals => "curveEvals",
            OpKind::QuadratureEvals => "quadratureEvals",
            OpKind::Triangulations => "triangulations",
            OpKind::TriangulationPoints => "triangulationPoints",
            OpKind::VertexCalls => "vertexCalls",
            OpKind::VertexProbes => "vertexProbes",
            OpKind::FiniteChecks => "finiteChecks",
        }
    }
}

impl OpCounts {
    #[inline]
    pub const fn get(&self, kind: OpKind) -> u64 {
        match kind {
            OpKind::SegmentPairs => self.segment_pairs,
            OpKind::SegmentGaps => self.segment_gaps,
            OpKind::SurfaceEvals => self.surface_evals,
            OpKind::CurveEvals => self.curve_evals,
            OpKind::QuadratureEvals => self.quadrature_evals,
            OpKind::Triangulations => self.triangulations,
            OpKind::TriangulationPoints => self.triangulation_points,
            OpKind::VertexCalls => self.vertex_calls,
            OpKind::VertexProbes => self.vertex_probes,
            OpKind::FiniteChecks => self.finite_checks,
        }
    }

    #[inline]
    pub fn add_kind(&mut self, kind: OpKind, n: u64) {
        match kind {
            OpKind::SegmentPairs => self.segment_pairs += n,
            OpKind::SegmentGaps => self.segment_gaps += n,
            OpKind::SurfaceEvals => self.surface_evals += n,
            OpKind::CurveEvals => self.curve_evals += n,
            OpKind::QuadratureEvals => self.quadrature_evals += n,
            OpKind::Triangulations => self.triangulations += n,
            OpKind::TriangulationPoints => self.triangulation_points += n,
            OpKind::VertexCalls => self.vertex_calls += n,
            OpKind::VertexProbes => self.vertex_probes += n,
            OpKind::FiniteChecks => self.finite_checks += n,
        }
    }

    #[inline]
    pub fn accumulate(&mut self, other: &OpCounts) {
        self.segment_pairs += other.segment_pairs;
        self.segment_gaps += other.segment_gaps;
        self.surface_evals += other.surface_evals;
        self.curve_evals += other.curve_evals;
        self.quadrature_evals += other.quadrature_evals;
        self.triangulations += other.triangulations;
        self.triangulation_points += other.triangulation_points;
        self.vertex_calls += other.vertex_calls;
        self.vertex_probes += other.vertex_probes;
        self.finite_checks += other.finite_checks;
    }

    /// Serializes counts as a deterministic JSON object with exact TS `OpCounts` keys.
    pub fn to_json(&self) -> String {
        format!(
            "{{\"segmentPairs\":{},\"segmentGaps\":{},\"surfaceEvals\":{},\"curveEvals\":{},\"quadratureEvals\":{},\"triangulations\":{},\"triangulationPoints\":{},\"vertexCalls\":{},\"vertexProbes\":{},\"finiteChecks\":{}}}",
            self.segment_pairs,
            self.segment_gaps,
            self.surface_evals,
            self.curve_evals,
            self.quadrature_evals,
            self.triangulations,
            self.triangulation_points,
            self.vertex_calls,
            self.vertex_probes,
            self.finite_checks,
        )
    }
}

thread_local! {
    static DEPTH: Cell<usize> = const { Cell::new(0) };
    static STACK: RefCell<Vec<OpCounts>> = const { RefCell::new(Vec::new()) };
}

/// Records `n` operations of `kind` if currently inside a `count_ops` scope.
/// Outside `count_ops`, exits after a single thread-local `Cell` check.
#[inline]
pub fn tally(kind: OpKind, n: u64) {
    if DEPTH.with(Cell::get) == 0 {
        return;
    }
    STACK.with(|stack| {
        if let Some(top) = stack.borrow_mut().last_mut() {
            top.add_kind(kind, n);
        }
    });
}

#[inline]
pub fn tally_one(kind: OpKind) {
    tally(kind, 1);
}

#[inline]
pub fn bump_segment_pairs(n: u64) {
    tally(OpKind::SegmentPairs, n);
}

#[inline]
pub fn bump_segment_gaps(n: u64) {
    tally(OpKind::SegmentGaps, n);
}

#[inline]
pub fn bump_surface_evals(n: u64) {
    tally(OpKind::SurfaceEvals, n);
}

#[inline]
pub fn bump_curve_evals(n: u64) {
    tally(OpKind::CurveEvals, n);
}

#[inline]
pub fn bump_quadrature_evals(n: u64) {
    tally(OpKind::QuadratureEvals, n);
}

#[inline]
pub fn bump_triangulations(n: u64) {
    tally(OpKind::Triangulations, n);
}

#[inline]
pub fn bump_triangulation_points(n: u64) {
    tally(OpKind::TriangulationPoints, n);
}

#[inline]
pub fn bump_vertex_calls(n: u64) {
    tally(OpKind::VertexCalls, n);
}

#[inline]
pub fn bump_vertex_probes(n: u64) {
    tally(OpKind::VertexProbes, n);
}

#[inline]
pub fn bump_finite_checks(n: u64) {
    tally(OpKind::FiniteChecks, n);
}

struct ScopeGuard {
    committed: bool,
}

impl Drop for ScopeGuard {
    fn drop(&mut self) {
        if !self.committed {
            DEPTH.with(|d| d.set(d.get().saturating_sub(1)));
            STACK.with(|stack| {
                stack.borrow_mut().pop();
            });
        }
    }
}

/// Runs `run` and returns `(value, counts)` with the operations it performed;
/// a nested call counts into both the inner and outer scopes.
pub fn count_ops<T, F: FnOnce() -> T>(run: F) -> (T, OpCounts) {
    STACK.with(|stack| stack.borrow_mut().push(OpCounts::default()));
    DEPTH.with(|d| d.set(d.get() + 1));
    let mut guard = ScopeGuard { committed: false };
    let value = run();
    guard.committed = true;
    DEPTH.with(|d| d.set(d.get() - 1));
    let counts = STACK.with(|stack| {
        let mut s = stack.borrow_mut();
        let counts = s.pop().unwrap_or_default();
        if let Some(outer) = s.last_mut() {
            outer.accumulate(&counts);
        }
        counts
    });
    (value, counts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_nothing_outside_scope_and_nests_into_outer() {
        tally(OpKind::SurfaceEvals, 5);
        let ((inner_val, inner_counts), outer_counts) = count_ops(|| {
            tally(OpKind::SurfaceEvals, 2);
            count_ops(|| {
                tally(OpKind::SurfaceEvals, 3);
                7
            })
        });
        assert_eq!(inner_val, 7);
        assert_eq!(inner_counts.surface_evals, 3);
        assert_eq!(outer_counts.surface_evals, 5);
    }

    #[test]
    fn all_ten_counters_and_bump_helpers_work() {
        let (_, counts) = count_ops(|| {
            bump_segment_pairs(1);
            bump_segment_gaps(2);
            bump_surface_evals(3);
            bump_curve_evals(4);
            bump_quadrature_evals(5);
            bump_triangulations(6);
            bump_triangulation_points(7);
            bump_vertex_calls(8);
            bump_vertex_probes(9);
            bump_finite_checks(10);
        });
        for (idx, kind) in OP_KINDS.iter().enumerate() {
            assert_eq!(counts.get(*kind), (idx as u64) + 1);
        }
        assert_eq!(
            counts.to_json(),
            "{\"segmentPairs\":1,\"segmentGaps\":2,\"surfaceEvals\":3,\"curveEvals\":4,\"quadratureEvals\":5,\"triangulations\":6,\"triangulationPoints\":7,\"vertexCalls\":8,\"vertexProbes\":9,\"finiteChecks\":10}"
        );
    }

    #[test]
    fn unwind_restores_outer_scope_without_committing_inner() {
        let (_, outer) = count_ops(|| {
            bump_curve_evals(2);
            let res = std::panic::catch_unwind(|| {
                let _ = count_ops(|| {
                    bump_curve_evals(100);
                    panic!("simulated failure");
                });
            });
            assert!(res.is_err());
            bump_curve_evals(3);
        });
        assert_eq!(outer.curve_evals, 5);
        // Outside count_ops, depth must be back to 0.
        assert_eq!(DEPTH.with(Cell::get), 0);
    }
}
